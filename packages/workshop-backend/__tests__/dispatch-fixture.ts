import { widgetReference, type RoadSeed, type RoutePreview, type WidgetDefinition,
  type WorkshopState } from "@gadgets/workshop-shared/dispatch";
import { createWorkshop, type WorkshopContext, type WorkshopDependencies } from "../src/dispatch/service";

export const testContext = (principalId: string, actor: WorkshopContext["actor"] = "human"): WorkshopContext => ({
  principalId, actor, companyId: "team", spaceId: "workspace", environment: "local",
  sessionId: "session-" + principalId, turnId: crypto.randomUUID(), connectionId: "source-" + principalId,
  generation: 1, ...(actor === "agent" ? {bindingGeneration: 2, taskId: crypto.randomUUID()} : {}),
});

export const seed: RoadSeed = {
  networkId: "region", jurisdictionId: "test",
  edges: [
    {id: "e1", name: "North", from: "yard", to: "pier", minutes: 6, closed: false,
      activeFrom: null, activeUntil: null, points: [[-75, 40], [-75, 41]]},
    {id: "e2", name: "South", from: "pier", to: "yard", minutes: 9, closed: false,
      activeFrom: null, activeUntil: "2027-06-01T00:00:00Z", points: [[-75, 41], [-75, 40]]},
  ],
};

export const preview: RoutePreview = {
  originName: "Depot", originPoint: [-75, 40], locationId: "pier", locationRevision: "17", locationName: "Port", point: [-75, 41],
  visitId: "appointment", visitRevision: 3, appointment: "2027-05-01T12:10:00Z", name: "North",
  departure: "2027-05-01T12:00:00Z", arrival: "2027-05-01T12:06:00Z", durationMinutes: 6,
  marginMinutes: 4, zone: "UTC", segments: [{id: "e1", name: "North", points: seed.edges[0].points}],
  closures: [], alternate: null, roadRevision: 1, networkId: "region", readAt: "2027-04-30T13:00:00Z",
};

export const definition: WidgetDefinition = {
  appTitle: "Delivery desk", title: "Arrival planner", purpose: "Compare a route with the next visit.",
  renderer: "route.v1", inputs: ["address", "savedPin", "departure"],
  reads: ["location.resolve", "visit.read", "roads.read", "route.compute", "map.tile"],
  layers: ["basemap", "route", "destination"], events: ["selectLocation"], result: "route.v1",
  layout: {margin: "inline", detour: "standard", marginLabel: "Timing", routeLabel: "Path", mapHeight: "tall"},
};

export const widgetResponse = (changes: Partial<WidgetDefinition> = {}) =>
  ({supported: true, definition: {...definition, ...changes}});

export function dispatchFixture(db: WorkshopDependencies["db"], builderId = "maker", viewerId = "reader") {
  const owner = testContext(builderId);
  const viewer = testContext(viewerId);
  const broker = testContext("delivery", "service");
  const readers = new Set([owner.principalId, broker.principalId]);
  const calls: WorkshopContext[] = [];
  const deps: WorkshopDependencies = {
    db,
    async authorize(ctx, op) {
      if (ctx.generation !== 1 || ctx.connectionId !== "source-" + ctx.principalId) return false;
      if (op === "events.receive") return ctx.principalId === broker.principalId;
      if (op === "workshop.read" || op === "roads.read") return readers.has(ctx.principalId);
      return ctx.principalId === owner.principalId;
    },
    async complete() { return widgetResponse(); },
    async route(ctx) {
      calls.push(ctx);
      return structuredClone(preview);
    },
    async pins() { return [{id: "pier", label: "Port", point: [-75, 41], revision: "17"}]; },
  };
  const service = createWorkshop(deps);
  const edit = async (body: object): Promise<WorkshopState> => {
    const result = await service.command(owner, body);
    if (!("turns" in result)) throw new Error("Expected editor state");
    return result;
  };
  const install = () => service.installRoads(owner, seed);
  const blank = () => edit({action: "create"});
  const author = (draft: WorkshopState, prompt = "Private request") => edit({
    action: "author", appId: draft.appId, revision: draft.revision, prompt,
  });
  const show = (draft: WorkshopState) => service.command(owner, {
    action: "preview", appId: draft.appId, revision: draft.revision, input: {address: "Test road", departure: "12:00"},
  });
  const publish = (draft: WorkshopState) => edit({
    action: "publish", appId: draft.appId, revision: draft.revision, commitId: draft.commitId,
  });
  const select = (draft: WorkshopState, target: "app" | "widget", action = "select") => edit({
    action, target, ref: widgetReference(draft.release!), generation: draft.release![target].generation,
  });
  const release = async () => {
    await install();
    const draft = await author(await blank());
    await show(draft);
    return select(await select(await publish(draft), "app"), "widget");
  };
  return {service, deps, owner, viewer, broker, readers, calls, edit, install, blank, author, show, publish, select, release};
}
