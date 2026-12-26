import { z } from "zod";
import type {
  Point, PreviewInput, RoadSeed, RoutePreview, Segment, WorkshopCommand,
} from "@gadgets/workshop-shared/dispatch";
import { check, WorkshopError, type WorkshopOperation } from "./contract";

export const identifier = z.string().regex(/^[\w.-][\w.:-]{0,191}$/);
const count = z.int().nonnegative();
const revision = z.int().positive();
const text = z.string().trim().min(1).max(180).regex(/^[^<>\p{Cc}\p{Cf}]+$/u);
const label = text.refine(value => !value.includes("://"));
const timestamp = z.iso.datetime();
const point = z.tuple([z.number().min(-180).max(180), z.number().min(-90).max(90)]);
const lineSchema = z.array(point).min(2).max(256);
const duration = z.int().min(1).max(7 * 24 * 60);
const segment = z.strictObject({id: identifier, name: label, points: lineSchema});
const segmentList = z.array(segment).max(512);
const edge = segment.extend({
  from: identifier, to: identifier, minutes: duration.max(24 * 60),
  activeFrom: timestamp.nullable(), activeUntil: timestamp.nullable(), closed: z.boolean(),
});
const seed = z.strictObject({
  networkId: identifier, jurisdictionId: identifier, edges: z.array(edge).max(512),
});
const siteRevision = z.string().regex(/^(?:0|[1-9]\d{0,18})$/)
  .refine(value => value.length < 19 || value <= "9223372036854775807");
const savedPin = z.strictObject({id: identifier, revision: siteRevision, point});
export const pinList = z.array(savedPin.extend({label})).max(256);
const route = z.strictObject({
  originName: label, originPoint: point, locationId: identifier, locationRevision: siteRevision, locationName: label, point,
  visitId: identifier, visitRevision: revision, appointment: timestamp, name: label,
  departure: timestamp, arrival: timestamp, durationMinutes: duration, marginMinutes: z.int(),
  zone: z.string().min(1).max(80), segments: segmentList.min(1), closures: segmentList,
  alternate: z.strictObject({name: label, durationMinutes: duration, segments: segmentList.min(1)}).nullable(),
  roadRevision: revision, networkId: identifier, readAt: timestamp,
});

const departureTime = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const trip = {departure: departureTime, origin: label.optional()};
const preview = z.union([
  z.strictObject({...trip, address: label}),
  z.strictObject({...trip, point}),
  z.strictObject({...trip, savedPin}),
]);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const appId = identifier;
export const reference = z.strictObject({appId, widgetId: identifier, version: revision, digest, appDigest: digest});
export const appReference = reference.pick({appId: true, version: true, appDigest: true});
const enrollment = {ref: reference, target: z.enum(["app", "widget"]), generation: revision};
export const roadQuery = z.strictObject({networkId: identifier, revision: revision.optional()});
export const roadEdit = z.strictObject({networkId: identifier, revision, edgeId: identifier, closed: z.boolean()});
const command = z.discriminatedUnion("action", [
  z.strictObject({action: z.literal("list")}),
  z.strictObject({action: z.literal("create")}),
  z.strictObject({action: z.literal("state"), appId}),
  z.strictObject({action: z.literal("pins"), appId}),
  z.strictObject({action: z.literal("author"), appId, revision: count,
    prompt: z.string().trim().min(1).max(2400)}),
  z.strictObject({action: z.literal("discard"), appId, revision}),
  z.strictObject({action: z.literal("preview"), appId, revision, input: preview}),
  z.strictObject({action: z.literal("publish"), appId, revision, commitId: z.string().regex(/^[a-f0-9]{40}$/)}),
  z.strictObject({action: z.literal("select"), ...enrollment}),
  z.strictObject({action: z.literal("withdraw"), ...enrollment}),
  z.strictObject({action: z.literal("openApp"), ref: appReference}),
  z.strictObject({action: z.literal("open"), ref: reference}),
  z.strictObject({action: z.literal("readPins"), ref: reference}),
  z.strictObject({action: z.literal("run"), ref: reference, input: preview}),
  z.strictObject({action: z.literal("roads"), ...roadQuery.shape}),
  z.strictObject({action: z.literal("editRoad"), ...roadEdit.shape}),
]);

export function request<T>(schema: z.ZodType<T>, value: unknown, code: WorkshopError["code"] = "INVALID_REQUEST"): T {
  const result = schema.safeParse(value);
  check(result.success, code);
  return result.data;
}

export function parseCommand(body: unknown) {
  return request(command, body) satisfies WorkshopCommand;
}

/** Map exactly the fields permitted by the relevant registered source operation. */
export function workshopOperation(body: unknown): WorkshopOperation {
  switch (parseCommand(body).action) {
    case "roads": return "roads.read";
    case "editRoad": return "roads.edit";
    case "openApp":
    case "open":
    case "run":
    case "readPins": return "workshop.read";
    case "publish": return "workshop.publish";
    case "select": return "workshop.select";
    case "withdraw": return "workshop.withdraw";
    case "list":
    case "create":
    case "state":
    case "author":
    case "discard":
    case "pins":
    case "preview": return "workshop.author";
  }
}

const samePoint = (a: Point, b: Point) => a[0] === b[0] && a[1] === b[1];

function boundedLines(lines: Segment[], code: WorkshopError["code"]) {
  check(new Set(lines.map(line => line.id)).size === lines.length, code);
  check(lines.reduce((total, line) => total + line.points.length, 0) <= 8192, code);
  for (const {points} of lines) {
    check(points.some(p => !samePoint(p, points[0])), code);
  }
}

/** Edges sharing a node must agree on its point. Empty networks are valid, missing ones are not. */
export function roadSeed(value: unknown): RoadSeed {
  const network = request(seed, value);
  boundedLines(network.edges, "INVALID_REQUEST");
  const nodes = new Map<string, Point>();
  const endpoint = (id: string, coordinate: Point) => {
    const previous = nodes.get(id);
    check(!previous || samePoint(previous, coordinate), "INVALID_REQUEST");
    nodes.set(id, coordinate);
  };
  for (const {from, to, points, activeFrom, activeUntil} of network.edges) {
    check(from !== to && (!activeFrom || !activeUntil || Date.parse(activeFrom) < Date.parse(activeUntil)),
      "INVALID_REQUEST");
    endpoint(from, points[0]);
    endpoint(to, points[points.length - 1]);
  }
  return network;
}

export function validatedRoute(value: unknown, input: PreviewInput): RoutePreview {
  const result = request(route, value, "INVALID_ROUTE");
  const pin = input.savedPin;
  if (pin) check(result.locationId === pin.id && result.locationRevision === pin.revision &&
    samePoint(result.point, pin.point), "STALE");
  if (input.point) check(samePoint(result.point, input.point), "INVALID_ROUTE");
  const {segments, alternate, closures, arrival, appointment, departure, zone} = result;
  const fail = "INVALID_ROUTE";
  try {
    Intl.DateTimeFormat("en", {timeZone: zone});
  } catch {
    throw new WorkshopError(fail);
  }
  check(Date.parse(arrival) - Date.parse(departure) === result.durationMinutes * 60_000 &&
    Date.parse(appointment) - Date.parse(arrival) === result.marginMinutes * 60_000, fail);
  boundedLines(closures, fail);
  const closed = new Set(closures.map(s => s.id));
  const connected = (path: Segment[]) => {
    boundedLines(path, fail);
    let last = result.originPoint;
    for (const {id, points} of path) {
      check(!closed.has(id) && samePoint(points[0], last), fail);
      last = points[points.length - 1];
    }
    check(samePoint(last, result.point), fail);
  };
  connected(segments);
  if (alternate) {
    check(alternate.durationMinutes >= result.durationMinutes, fail);
    connected(alternate.segments);
  }
  return result;
}
