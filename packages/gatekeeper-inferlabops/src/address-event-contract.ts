import { readBytesCapped, ResponseTooLargeError } from "@gadgets/gatekeeper-kit/response-body";
import {
  type AddressRevision, type AddressScope, type MaybePromise,
  isObject, reference, revision, sequence, utc,
} from "./address-catalog";
import {
  DELIVERY_HEADER, EVENT_HEADER, MAX_EVENT_BYTES, SIGNATURE_HEADER, signEvent, verifySignature,
} from "./event-signature";

type Mode = "callback" | "paired" | "local";
function route(source: string, destination: string, mode: Mode, kind: string, effect: string) {
  return Object.freeze({ source, destination, mode, kind, effect, version: mode === "callback" ? 4 : 1 });
}

/** A route grants one committed transition and its permitted effect. No wildcard event consumers. */
export const ADDRESS_EVENTS = Object.freeze({
  "workshop.published": route("InferOS", "InferOps", "callback", "inferos/widget", "verify-release"),
  "workshop.selected": route("InferOS", "InferOps", "callback", "inferos/widget", "verify-selection"),
  "workshop.withdrawn": route("InferOS", "InferOps", "callback", "inferos/widget", "withdraw-release"),
  "roads.changed": route("InferOS", "InferOps", "callback", "inferos/roads", "invalidate-graph"),
  "project.visit.scheduled": route("InferOps", "InferOS", "callback", "project/visit", "refresh-preview"),
  "crm.primary.changed": route("InferCRM", "InferOps", "paired", "crm/company", "invalidate-primary"),
  "catalog.promoted": route("InferWork", "InferOps", "local", "work/entry", "index-selection"),
  "catalog.selected": route("InferWork", "InferOps", "local", "work/entry", "verify-selection"),
  "catalog.ready": route("InferWork", "InferOps", "local", "work/entry", "verify-readiness"),
  "catalog.withdrawn": route("InferWork", "InferOps", "local", "work/entry", "withdraw-entry"),
  "knowledge.published": route("InferMind", "InferOps", "local", "knowledge/section", "invalidate-section"),
  "knowledge.withdrawn": route("InferMind", "InferOps", "local", "knowledge/section", "withdraw-section"),
  "access.changed": route("InferOps", "InferOps", "local", "portal/principal", "recheck-access"),
  "visit.changed": route("InferOps", "InferOps", "local", "project/visit", "invalidate-visit"),
  "location.changed": route("InferOps", "InferOps", "local", "project/location", "invalidate-location"),
});
export type AddressEventType = keyof typeof ADDRESS_EVENTS;

export type AddressEventRoute = AddressScope & Readonly<{
  id: string;
  type: AddressEventType;
  connectionId: string;
  generation: number;
  enabled: boolean;
  expiresAt: string;
  /** Required for signed routes only. Never serialized into an event, status, or durable binding. */
  secret?: string;
  /** Paired provider identity, distinct from the connection and the company whose contact changed. */
  instanceId?: string;
  /** Registered issuer, defaulting to the product on the local in-process transport. */
  issuer?: string;
  /** Optionally constrain a subscription to exactly one approved resource. */
  resourceId?: string;
}>;
export type AddressEventBinding = Omit<AddressEventRoute, "secret">;
export type AddressEventRef = Readonly<{
  eventId: string;
  resourceId: string;
  revision: AddressRevision;
  sequence: number;
  occurredAt: string;
  actorId: string;
  causationId: string;
  correlationId: string;
}>;
export type AddressEvent = AddressEventRef & AddressScope & Readonly<{
  type: AddressEventType;
  routeId: string;
  connectionId: string;
  generation: number;
  kind: string;
  source: string;
  destination: string;
  version: number;
}>;

/** Codes are the only errors sent to the operator. Never put thrown messages in the ledger. */
export class AddressEventError extends Error {
  constructor(readonly reason: "unknown_route" | "wrong_transport" | "signature" | "schema" | "scope" |
    "inactive" | "conflict" | "permission" | "too_large" | "stale" | "superseded" | "unavailable" |
    "subscriber" | "duplicate" | "invalid_effect" | "unmatched" | "missing_event" | "busy") {
    super(reason);
  }
}

const fail = (reason: AddressEventError["reason"]): never => { throw new AddressEventError(reason); };

export function validateRoute(r: AddressEventRoute): void {
  if (!Object.hasOwn(ADDRESS_EVENTS, r.type) || typeof r.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(r.id)
      || r.environment !== "local" || ![r.companyId, r.spaceId, r.connectionId].every(reference)
      || !sequence(r.generation) || !utc(r.expiresAt) || typeof r.enabled !== "boolean"
      || (r.resourceId !== undefined && !reference(r.resourceId))
      || (r.issuer !== undefined && !reference(r.issuer)
        && !/^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/.test(r.issuer))) fail("schema");
  if (ADDRESS_EVENTS[r.type].mode !== "local"
      && (typeof r.secret !== "string" || r.secret.trim().length < 32 || r.secret.length > 512)) fail("schema");
  if (ADDRESS_EVENTS[r.type].mode === "paired" && !reference(r.instanceId)) fail("schema");
}

export function bindingOf(r: AddressEventRoute, enabled = r.enabled): AddressEventBinding {
  return Object.freeze({
    id: r.id, type: r.type, companyId: r.companyId, spaceId: r.spaceId, environment: r.environment,
    connectionId: r.connectionId, generation: r.generation, enabled, expiresAt: r.expiresAt,
    issuer: r.issuer ?? ADDRESS_EVENTS[r.type].source, ...(r.resourceId && { resourceId: r.resourceId }),
    ...(r.instanceId && { instanceId: r.instanceId }),
  });
}

export function bindingId(r: AddressEventRoute): string {
  return JSON.stringify([r.id, r.type, r.environment, r.companyId, r.spaceId, r.connectionId, r.generation,
    r.issuer ?? ADDRESS_EVENTS[r.type].source, r.resourceId ?? null, r.instanceId ?? null]);
}

function fields(value: unknown, names: string[]): value is Record<string, unknown> {
  return isObject(value) && Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
}

/** Canonical field order also makes a conflicting reuse of a committed id detectable. */
export function eventRef(input: unknown): AddressEventRef {
  if (!fields(input, ["eventId", "resourceId", "revision", "sequence", "occurredAt", "actorId",
    "causationId", "correlationId"])) return fail("schema");
  const { eventId, resourceId, revision: rev, sequence: seq, occurredAt, actorId, causationId, correlationId } = input;
  if (!reference(eventId) || !reference(resourceId) || !revision(rev) || !sequence(seq) || seq === 0
      || !utc(occurredAt) || !reference(actorId) || !reference(causationId) || !reference(correlationId)) {
    return fail("schema");
  }
  return Object.freeze({ eventId, resourceId, revision: rev, sequence: seq, occurredAt, actorId, causationId, correlationId });
}

export function addressed(r: AddressEventRoute, ref: AddressEventRef): AddressEvent {
  if (r.resourceId !== undefined && ref.resourceId !== r.resourceId) fail("scope");
  const spec = ADDRESS_EVENTS[r.type];
  return Object.freeze({
    ...ref, routeId: r.id, type: r.type, companyId: r.companyId, spaceId: r.spaceId, environment: r.environment,
    connectionId: r.connectionId, generation: r.generation, kind: spec.kind,
    source: spec.source, destination: spec.destination, version: spec.version,
  });
}

export type AddressSigner = (secret: string, rawBody: string, nowSeconds: number) => MaybePromise<string>;

function envelope(r: AddressEventRoute, ref: AddressEventRef, probe: boolean) {
  const spec = ADDRESS_EVENTS[r.type];
  return {
    v: 1, issuer: r.issuer ?? spec.source, destination: r.id, tenantId: r.companyId, workspaceId: r.spaceId,
    environment: r.environment, connectionId: r.connectionId, generation: r.generation,
    event: {
      v: 4, type: r.type, eventId: ref.eventId, occurredAt: ref.occurredAt, actorId: ref.actorId,
      resource: { kind: spec.kind, id: ref.resourceId }, resourceRevision: ref.revision, sequence: ref.sequence,
      causationId: ref.causationId, correlationId: ref.correlationId, probe,
    },
  };
}

/** On the Ops side supply dispatch's signInferlabPayload. OS reverse callbacks use Web Crypto. */
export async function signedRequest(
  r: AddressEventRoute, ref: AddressEventRef, now: number, probe: boolean, sign?: AddressSigner,
): Promise<Request> {
  if (ADDRESS_EVENTS[r.type].mode !== "callback" || !r.secret) return fail("wrong_transport");
  const raw = JSON.stringify(envelope(r, ref, probe));
  const seconds = Math.floor(now / 1000);
  const signature = sign ? await sign(r.secret, raw, seconds)
    : await signEvent(r.secret, new TextEncoder().encode(raw), seconds);
  return new Request("http://localhost/events/" + r.id, {
    method: "POST", redirect: "manual", body: raw,
    headers: { "content-type": "application/json", [DELIVERY_HEADER]: ref.eventId,
      [EVENT_HEADER]: r.type, [SIGNATURE_HEADER]: signature },
  });
}

/** Reject unknown fields, changed scope, mixed versions or a payload posted to another destination. */
export async function authenticate(
  r: AddressEventRoute, request: Request, now: number,
): Promise<{ ref: AddressEventRef; probe: boolean }> {
  if (ADDRESS_EVENTS[r.type].mode !== "callback" || !r.secret) return fail("wrong_transport");
  const url = new URL(request.url);
  if (url.pathname !== "/events/" + r.id || url.search || request.method !== "POST") fail("scope");
  if (request.headers.has("content-encoding")) fail("schema");
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") fail("schema");
  let bytes: Uint8Array;
  try { bytes = await readBytesCapped(request, MAX_EVENT_BYTES); }
  catch (error) { return fail(error instanceof ResponseTooLargeError ? "too_large" : "unavailable"); }
  const header = request.headers.get(SIGNATURE_HEADER);
  if (!header || header.length > 512 || !await verifySignature(r.secret, header, bytes, Math.floor(now / 1000))) {
    fail("signature");
  }
  let value: unknown;
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes)); }
  catch { return fail("schema"); }
  if (!fields(value, ["v", "issuer", "destination", "tenantId", "workspaceId", "environment", "connectionId",
    "generation", "event"]) || value.v !== 1) return fail("schema");
  const event = value.event;
  if (!fields(event, ["v", "type", "eventId", "occurredAt", "actorId", "resource", "resourceRevision", "sequence",
    "causationId", "correlationId", "probe"]) || event.v !== 4 || typeof event.probe !== "boolean"
      || !fields(event.resource, ["kind", "id"])) return fail("schema");
  const spec = ADDRESS_EVENTS[r.type];
  if (value.issuer !== (r.issuer ?? spec.source) || value.destination !== r.id || value.tenantId !== r.companyId
      || value.workspaceId !== r.spaceId || value.environment !== r.environment || value.connectionId !== r.connectionId
      || value.generation !== r.generation || event.type !== r.type || event.resource.kind !== spec.kind
      || request.headers.get(DELIVERY_HEADER) !== event.eventId || request.headers.get(EVENT_HEADER) !== r.type) {
    return fail("scope");
  }
  const ref = eventRef({ eventId: event.eventId, resourceId: event.resource.id, revision: event.resourceRevision,
    sequence: event.sequence, occurredAt: event.occurredAt, actorId: event.actorId,
    causationId: event.causationId, correlationId: event.correlationId });
  if (!event.probe) addressed(r, ref);
  return { ref, probe: event.probe };
}

/** Preserve the provider's signed bytes for its own independent pairing and committed-inbox check. */
export async function authenticateCrm(
  r: AddressEventRoute, request: Request, now: number,
): Promise<{ ref: AddressEventRef; original: Request }> {
  if (r.type !== "crm.primary.changed" || !r.secret || !r.instanceId) return fail("wrong_transport");
  const url = new URL(request.url);
  if (url.pathname !== "/crm/ingress/" + r.connectionId || url.search || request.method !== "POST") fail("scope");
  if (request.headers.has("content-encoding")) fail("schema");
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") fail("schema");
  const timestamp = request.headers.get("x-infercrm-timestamp");
  const signature = request.headers.get("x-infercrm-signature");
  if (!timestamp || !/^\d{1,12}$/.test(timestamp) || !signature || !/^v1=[0-9a-f]{64}$/.test(signature)) fail("signature");
  let bytes: Uint8Array;
  try { bytes = await readBytesCapped(request, MAX_EVENT_BYTES); }
  catch (error) { return fail(error instanceof ResponseTooLargeError ? "too_large" : "unavailable"); }
  if (!await verifySignature(r.secret, `t=${timestamp},${signature}`, bytes, Math.floor(now / 1000))) fail("signature");
  let payload: unknown;
  try { payload = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes)); }
  catch { return fail("schema"); }
  if (!fields(payload, ["id", "type", "occurredAt", "data"]) || payload.type !== "company.primary_contact_changed"
      || !fields(payload.data, ["version", "companyId", "relationshipRevision", "revision", "instanceId",
        "connectionId", "generation"]) || payload.data.version !== 1 || !utc(payload.data.revision)) return fail("schema");
  const { data } = payload;
  if (request.headers.get("x-infercrm-event") !== payload.type || request.headers.get("x-infercrm-delivery") !== payload.id
      || data.instanceId !== r.instanceId || data.connectionId !== r.connectionId || data.generation !== r.generation) {
    return fail("scope");
  }
  const ref = eventRef({ eventId: payload.id, resourceId: data.companyId, revision: data.revision,
    sequence: data.relationshipRevision, occurredAt: payload.occurredAt, actorId: r.instanceId,
    causationId: payload.id, correlationId: payload.id });
  addressed(r, ref);
  // Read the request once, with a hard limit. Cloning an unbounded stream before the cap
  // would also buffer its second branch and could block cancellation on oversized input.
  const original = new Request(url.href, {
    method: "POST", headers: request.headers, body: new Uint8Array(bytes), redirect: "manual",
  });
  return { ref, original };
}
