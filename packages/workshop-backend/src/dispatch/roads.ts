import type { RoadEdge, RoadNetwork, RoadSeed, RoutePreview, Segment, WorkshopCommand } from "@gadgets/workshop-shared/dispatch";
import { discoveryDigest } from "../discovery-wire";
import { check, requireGrant, type WorkshopContext, type WorkshopDependencies } from "./contract";
import type { WorkshopStore } from "./store";
import { request, roadEdit, roadQuery, roadSeed } from "./validation";

type Read = Omit<Extract<WorkshopCommand, {action: "roads"}>, "action">;
type Edit = Omit<Extract<WorkshopCommand, {action: "editRoad"}>, "action">;

function snapshot(seed: RoadSeed, revision: number): RoadNetwork {
  const data = {...roadSeed(seed), crs: "EPSG:4326" as const, revision};
  return {
    ...data, open: {networkId: data.networkId, revision},
    digest: discoveryDigest(JSON.stringify(data)), readAt: new Date().toISOString(),
  };
}

const active = (edge: RoadEdge, at: number) =>
  (!edge.activeFrom || at >= Date.parse(edge.activeFrom)) &&
  (!edge.activeUntil || at < Date.parse(edge.activeUntil));

/** Recheck after the final async grant. Route geometry can only describe this scoped source. */
export function verifyRoute(store: WorkshopStore, ctx: WorkshopContext, route: RoutePreview) {
  const row = store.latest(ctx, "road", route.networkId);
  check(row?.revision === route.roadRevision, "STALE");
  const edges = new Map(row.seed.edges.map(edge => [edge.id, edge]));
  const start = Date.parse(route.departure);
  const resolve = (line: Segment, closed: boolean) => {
    const edge = edges.get(line.id);
    check(edge && edge.closed === closed && edge.name === line.name &&
      JSON.stringify(edge.points) === JSON.stringify(line.points), "INVALID_ROUTE");
    return edge;
  };
  const path = ({segments, durationMinutes}: Pick<RoutePreview, "segments" | "durationMinutes">) => {
    const lines = segments.map(line => resolve(line, false));
    let node = lines[0].from;
    let minutes = 0;
    const visited = new Set([node]);
    for (const edge of lines) {
      check(edge.from === node && !visited.has(edge.to) && active(edge, start + minutes * 60_000), "INVALID_ROUTE");
      node = edge.to;
      visited.add(node);
      minutes += edge.minutes;
    }
    check(node === route.locationId && minutes === durationMinutes, "INVALID_ROUTE");
    return lines[0].from;
  };
  const origin = path(route);
  if (route.alternate) {
    check(path(route.alternate) === origin &&
      route.alternate.segments.some((line, index) => route.segments[index]?.id !== line.id), "INVALID_ROUTE");
  }
  const closures = row.seed.edges.filter(edge => edge.closed && active(edge, start));
  check(closures.length === route.closures.length, "INVALID_ROUTE");
  for (const line of route.closures) check(active(resolve(line, true), start), "INVALID_ROUTE");
}

/** Native directed network. The graph is a source in its own right, independent of any Gadget. */
export function roadSource(deps: WorkshopDependencies, store: WorkshopStore) {
  return {
    async installRoads(ctx: WorkshopContext, data: RoadSeed): Promise<RoadNetwork> {
      const seed = roadSeed(data);
      await requireGrant(deps, ctx, "roads.edit", seed.networkId);
      return store.write(() => {
        check(!store.latest(ctx, "road", seed.networkId), "CONFLICT");
        store.append(ctx, "road", seed.networkId, {seed, revision: 1, ownerId: ctx.principalId});
        return snapshot(seed, 1);
      });
    },

    async roads(ctx: WorkshopContext, query: Read): Promise<RoadNetwork> {
      const {networkId, revision} = request(roadQuery, query);
      await requireGrant(deps, ctx, "roads.read", networkId);
      const row = store.latest(ctx, "road", networkId);
      check(row, "NOT_FOUND");
      check(revision === undefined || row.revision === revision, "STALE");
      return snapshot(row.seed, row.revision);
    },

    async editRoad(ctx: WorkshopContext, edit: Edit): Promise<RoadNetwork> {
      const {networkId, edgeId, revision, closed} = request(roadEdit, edit);
      await requireGrant(deps, ctx, "roads.read", networkId);
      await requireGrant(deps, ctx, "roads.edit", networkId);
      return store.write(() => {
        const row = store.latest(ctx, "road", networkId);
        check(row && row.ownerId === ctx.principalId, "FORBIDDEN");
        check(revision === row.revision, "CONFLICT");
        const edge = row.seed.edges.find(candidate => candidate.id === edgeId);
        check(edge, "NOT_FOUND");
        if (edge.closed === closed) return snapshot(row.seed, revision);
        edge.closed = closed;
        row.revision++;
        const result = snapshot(row.seed, row.revision);
        store.append(ctx, "road", networkId, row);
        store.intent(ctx, "roads.changed", networkId, row.revision, row.revision, result.digest);
        return result;
      });
    },
  };
}
