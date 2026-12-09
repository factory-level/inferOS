// InferLab event ingress and native Gadget Hooks (FAC-236). InferOps (dispatch, FAC-234) delivers
// each committed event, signed, to `POST <BASE_URL>/events/<key>`; a Gadget subscribed through its
// Project binding (`ProjectSession.subscribe`) receives it through the Workshop's own Hook machinery
// (`ApprovalQueue.bindHook`, `HookController`, `HookInitiator`), as every push-driven gatekeeper does.
//
// - Ingress, in this order, each failure a refusal: the destination key names a configured
//   destination (its own secret); the body is at most MAX_EVENT_BYTES; the `v1` signature over the
//   RAW bytes and their timestamp matches, in constant time, within TOLERANCE_SECONDS; only then is
//   the body parsed and checked against FAC-234's envelope and the event inside it:
//   `inferlab.committed-event` v1 for a Location's review request, v2 for a business change (FAC-408);
//   and its scope is the destination's (this deployment's company, the destination's one workspace,
//   this InferLab's issuer, this key).
// - Acknowledged (202) once the deployment's one ProjectEventDriver has durably recorded it: a
//   checkpoint row on the event id and one queued delivery per enabled hook that may watch it, in
//   one transaction. Not when a hook has run: the kit's queue delivers from the driver's alarm and
//   retries. The same event id again (InferOps retries on a timeout) is acknowledged and changes
//   nothing, so a hook fires once.
// - A hook's scope is its binding's (the Project facet's props), captured when it subscribed. The
//   event's own tenant and workspace only select hooks whose binding already has them.
// - A hook receives only the types it subscribed to: the review request unless it asked for more.
//   A business change reaches the hooks of its own Project only; one with no Project (a CRM deal or
//   lead) is recorded and acknowledged, and no Project hook watches it.
// - At delivery the binding's facet re-reads with the connected person's own token
//   (`ProjectEventDeliveryImpl` in worker.ts): a Location they can't read now, or of another
//   Project, is never delivered; nor is a business change whose event they can't read now
//   (`GET /dispatch/events/:id`) or whose Project they can't read. A disabled or deleted hook gets no firing (the Workshop refuses
//   `startHook()`, and disabling drops its queued deliveries); disconnecting drops its hooks.

import { DurableObject, WorkerEntrypoint, type RpcStub, type RpcTarget } from "cloudflare:workers";
import { validateRpc } from "capnweb-validate";
import { HookRegistry, type HookCapabilities, type HookDelivery } from "@gadgets/gatekeeper-kit/hook-registry";
import { ResponseTooLargeError, readBytesCapped } from "@gadgets/gatekeeper-kit/response-body";
import { createLogger } from "@gadgets/observability/logger";
import type {
  HookController, HookDescription, HookInitiator, HookTargetMetadata,
} from "@gadgets/workshop-shared/gatekeeper";
import { VENDOR_ID } from "./account";
import { ISSUER_PATTERN, ISSUER_MAX_LENGTH, readConfig, readDestinationsState, receivesEventsFor } from "./config";
import type { SpaceHookType } from "./space-connection";
import type { ProjectBusinessEventType, ProjectEventHook, ProjectEventType } from "./types";

type EventLogFields = { vendorId: string; reason: string; destinationKey: string; eventId: string; duplicate: boolean; hookKey: string };
const logger = createLogger<EventLogFields>({ component: "gatekeeper.inferlabops.events", vendorId: VENDOR_ID });

/** The headers FAC-234 sends (inferops `domain/ts/dispatch/shared/signature.ts`). */
export const SIGNATURE_HEADER = "x-inferlab-signature";
export const DELIVERY_HEADER = "x-inferlab-delivery";
/** How far a delivery's timestamp may be from this clock, either way: dispatch's default. */
export const TOLERANCE_SECONDS = 300;
/** The largest delivery accepted. A committed event is reference-only, well under a kilobyte. */
export const MAX_EVENT_BYTES = 16 * 1024;
/** How long an accepted event id is remembered: far longer than the signature window replays need. */
export const CHECKPOINT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** Why a delivery was refused, logged with the destination key and never with the body. */
export type IngressRefusal =
  | "receiver_off" | "unavailable" | "unknown_destination" | "too_large" | "signature" | "unreadable" | "schema"
  | "scope";

// ── The contract (`inferlab.committed-event` v1) ───────────────────────────────────────────────

/**
 * The patterns of `scripts/inferlab-contracts/schemas/inferlab.committed-event.v1.schema.json`,
 * copied exactly; a test compares them with the pinned schema so the two can't drift.
 */
export const CONTRACT_PATTERNS = {
  uuid: "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$",
  occurredAt: "^(?:(?:\\d\\d[2468][048]|\\d\\d[13579][26]|\\d\\d0[48]|[02468][048]00|[13579][26]00)-02-29|\\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\\d|30)|(?:02)-(?:0[1-9]|1\\d|2[0-8])))T(?:(?:[01]\\d|2[0-3]):[0-5]\\d(?::[0-5]\\d(?:\\.\\d+)?)?(?:Z))$",
  resourceId: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$",
  revision: "^\\d+$",
  subject: "^[\\x21-\\x7e]{1,255}$",
  causationKey: "^[A-Za-z0-9_-]{8,128}$",
} as const;

const UUID = new RegExp(CONTRACT_PATTERNS.uuid);
const OCCURRED_AT = new RegExp(CONTRACT_PATTERNS.occurredAt);
const RESOURCE_ID = new RegExp(CONTRACT_PATTERNS.resourceId);
const REVISION = new RegExp(CONTRACT_PATTERNS.revision);
const SUBJECT = new RegExp(CONTRACT_PATTERNS.subject);
const CAUSATION_KEY = new RegExp(CONTRACT_PATTERNS.causationKey);

/** The event types v1 defines; a consumer refuses any other (a new type is a new major). */
export const EVENT_TYPES: readonly ProjectEventType[] = ["project.location.review_requested"];
const RESOURCE_KINDS = ["project/project", "project/location", "knowledge/page", "inferos/gadget", "inferos/blueprint"];

/**
 * The business types `inferlab.committed-event` v2 adds (FAC-408), each with the one resource kind
 * it is about (inferops `EVENT_RESOURCE_KIND_BY_TYPE`). The review request still arrives as v1.
 */
export const BUSINESS_EVENT_KINDS = {
  "project.project.created": "project/project",
  "project.work_item.created": "project/issue",
  "project.work_item.state_changed": "project/issue",
  "project.gate.passed": "project/gate-record",
  "project.gate.failed": "project/gate-record",
  "invoice.invoice.paid": "invoice/invoice",
  "invoice.invoice.overdue": "invoice/invoice",
  "crm.deal.stage_changed": "crm/deal",
  "crm.lead.proposed": "crm/proposal",
} as const;

/**
 * The types `inferlab.committed-event` v3 adds that InferOps delivers (FAC-409), with their kinds. A
 * v2 type still arrives as v2; only these arrive as v3. v3's `review.reply.drafted` isn't here:
 * InferOps publishes it from FAC-406, and until then it is a contract seam with no delivery.
 */
export const BUSINESS_EVENT_KINDS_V3 = {
  "project.gate.approval_requested": "project/gate-record",
} as const;
export type BusinessEventType = keyof typeof BUSINESS_EVENT_KINDS | keyof typeof BUSINESS_EVENT_KINDS_V3;

/**
 * What a Project hook may subscribe to: the review request, and the business types about a Project.
 *
 * FAC-408 D-13: the CRM types are left out on purpose, and an invoice event reaches a hook only when
 * it names the hook's Project. A deal or a lead has no Project, and a hook here is bound to one
 * Project, the only authority this gatekeeper has. Those events are accepted and acknowledged, and
 * no hook receives them, until a Space-scoped hook binding exists (the follow-up D-13 names). The
 * connection test pins this list.
 */
export const PROJECT_HOOK_TYPES: readonly (ProjectEventType | ProjectBusinessEventType)[] = [
  ...EVENT_TYPES, "project.project.created", "project.work_item.created", "project.work_item.state_changed",
  "project.gate.passed", "project.gate.failed", "invoice.invoice.paid", "invoice.invoice.overdue",
  "project.gate.approval_requested",
];

/** v2's `data`: flat camelCase keys, each a short string, a number, a boolean or null. */
const DATA_KEY = /^[a-z][A-Za-z0-9]{0,63}$/;
const MAX_DATA_STRING = 256;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const matches = (value: unknown, pattern: RegExp): value is string =>
  typeof value === "string" && pattern.test(value);

/** Whether `value` is a stable subject (`inferlab.stable-subject` v1). */
function isSubject(value: unknown): boolean {
  if (!isObject(value)) return false;
  const { issuer, subject } = value;
  return typeof issuer === "string" && issuer.length <= ISSUER_MAX_LENGTH && ISSUER_PATTERN.test(issuer)
    && matches(subject, SUBJECT);
}

/** The event's actor (`EventActorSchema`): a user or service account with its subject, or system. */
function isActor(value: unknown): boolean {
  if (!isObject(value)) return false;
  if (value.type === "system") return true;
  return (value.type === "user" || value.type === "service_account") && isSubject(value.subject);
}

/**
 * Whether `value` is an `inferlab.committed-event` v1, every required field as the contract states
 * it, and internally consistent (its resource is its tenant's: `eventIsConsistent`).
 */
export function isCommittedEvent(value: unknown): boolean {
  if (!isObject(value)) return false;
  const r = value.resource;
  return value.v === 1
    && matches(value.eventId, UUID)
    && typeof value.type === "string" && (EVENT_TYPES as readonly string[]).includes(value.type)
    && matches(value.occurredAt, OCCURRED_AT)
    && matches(value.tenantId, UUID)
    && matches(value.workspaceId, UUID)
    && isObject(r) && r.v === 1 && matches(r.tenantId, UUID)
    && typeof r.kind === "string" && RESOURCE_KINDS.includes(r.kind) && matches(r.id, RESOURCE_ID)
    && matches(value.resourceRevision, REVISION)
    && isActor(value.actor)
    && matches(value.causationKey, CAUSATION_KEY)
    && r.tenantId === value.tenantId;
}

/** A v2 event's `data`. */
export type EventData = Record<string, string | number | boolean | null>;

/** Whether `value` is v2's `data`: an object of flat camelCase keys with short scalar values. */
export function isEventData(value: unknown): value is EventData {
  if (!isObject(value)) return false;
  return Object.entries(value).every(([key, v]) => DATA_KEY.test(key) && (
    v === null || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))
    || (typeof v === "string" && v.length <= MAX_DATA_STRING)));
}

/**
 * Whether `value` is an `inferlab.committed-event` v2 of a business type, every required field as the
 * contract states it, and internally consistent: its resource is its tenant's, and of the one kind
 * its type is about.
 */
export function isCommittedEventV2(value: unknown): boolean {
  return isBusinessEventOf(value, 2, BUSINESS_EVENT_KINDS);
}

/**
 * Whether `value` is an `inferlab.committed-event` v3 of a type only v3 has (FAC-409), as
 * {@link isCommittedEventV2} checks v2. A v2 type sent as v3 is refused: InferOps sends it as v2.
 */
export function isCommittedEventV3(value: unknown): boolean {
  return isBusinessEventOf(value, 3, BUSINESS_EVENT_KINDS_V3);
}

/** Whether `value` is a business event InferOps delivers: a v2 type as v2, or a v3 type as v3. */
export const isCommittedBusinessEvent = (value: unknown): boolean =>
  isCommittedEventV2(value) || isCommittedEventV3(value);

function isBusinessEventOf(value: unknown, v: 2 | 3, kinds: Readonly<Record<string, string>>): boolean {
  if (!isObject(value)) return false;
  const r = value.resource;
  const kind = typeof value.type === "string" && Object.hasOwn(kinds, value.type) ? kinds[value.type] : undefined;
  return value.v === v
    && matches(value.eventId, UUID)
    && kind !== undefined
    && Number.isSafeInteger(value.dataVersion) && (value.dataVersion as number) >= 1
    && matches(value.occurredAt, OCCURRED_AT)
    && matches(value.tenantId, UUID)
    && matches(value.workspaceId, UUID)
    && isObject(r) && matches(r.tenantId, UUID) && r.kind === kind && matches(r.id, RESOURCE_ID)
    && matches(value.resourceRevision, REVISION)
    && isActor(value.actor)
    && matches(value.causationKey, CAUSATION_KEY)
    && isEventData(value.data)
    && r.tenantId === value.tenantId;
}

// ── Ingress ────────────────────────────────────────────────────────────────────────────────────

/** An accepted review request (v1) as the driver keeps it: what a hook needs, reference-only. */
export type LocationEvent = {
  eventId: string;
  type: ProjectEventType;
  occurredAt: string;
  /** Lowercased, as the binding's props are. */
  tenantId: string;
  workspaceId: string;
  locationId: string;
  revision: string;
};

/** An accepted business change (v2 or v3) as the driver keeps it: ids, states and dates, never names. */
export type BusinessEvent = {
  eventId: string;
  type: BusinessEventType;
  occurredAt: string;
  /** Lowercased, as the binding's props are. */
  tenantId: string;
  workspaceId: string;
  resource: { kind: string; id: string };
  /** The Project it is about, lowercased; null when it has none (CRM). */
  projectId: string | null;
  revision: string;
  dataVersion: number;
  data: EventData;
};

/** An accepted event. A row stored before FAC-408 is a LocationEvent, which has `locationId`. */
export type StoredEvent = LocationEvent | BusinessEvent;

/** Whether `event` is a business change rather than a review request. */
export const isBusinessEvent = (event: StoredEvent): event is BusinessEvent => !("locationId" in event);

/**
 * The Project a business change is about: the Project itself when one was created, else its
 * `data.projectId` (work items, gates, and an invoice linked to one). Null when it names none.
 */
export function businessProjectId(type: BusinessEventType, resourceId: string, data: EventData): string | null {
  if (type === "project.project.created") return UUID.test(resourceId) ? resourceId.toLowerCase() : null;
  const projectId = data.projectId;
  return typeof projectId === "string" && UUID.test(projectId) ? projectId.toLowerCase() : null;
}

const encoder = new TextEncoder();

/**
 * Whether `header` holds a `v1` signature of `t=<timestamp>` over `<timestamp>.` followed by the
 * exact `body` bytes, under `secret`, with the timestamp within TOLERANCE_SECONDS of `nowSeconds`.
 * Every candidate is compared, in constant time, so the timing names none.
 */
export async function verifySignature(secret: string, header: string | null, body: Uint8Array,
                                      nowSeconds: number): Promise<boolean> {
  if (!header) return false;
  let timestamp: string | undefined;
  const candidates: string[] = [];
  for (const pair of header.split(",")) {
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (name === "t" && timestamp === undefined) timestamp = value;
    else if (name === "v1") candidates.push(value);
  }
  if (timestamp === undefined || !/^\d{1,12}$/.test(timestamp) || candidates.length === 0) return false;
  if (Math.abs(nowSeconds - Number(timestamp)) > TOLERANCE_SECONDS) return false;
  const prefix = encoder.encode(`${timestamp}.`);
  const message = new Uint8Array(prefix.length + body.length);
  message.set(prefix);
  message.set(body, prefix.length);
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" },
    false, ["sign"]);
  const expected = new Uint8Array(await crypto.subtle.sign("HMAC", key, message));
  let matched = false;
  for (const candidate of candidates) {
    if (!/^[0-9a-f]{64}$/.test(candidate)) continue;
    const given = Uint8Array.from(candidate.match(/../g)!, byte => parseInt(byte, 16));
    matched = crypto.subtle.timingSafeEqual(expected, given) || matched;
  }
  return matched;
}

/**
 * FAC-234's envelope (inferops `CallbackEnvelope`), checked against what this destination is: the
 * event itself, and every scope field equal to this deployment's and this destination's. The
 * payload never chooses a scope; it only fails to match one.
 */
export function parseEnvelope(value: unknown, expected: {
  key: string; issuer: string; tenantId: string; workspaceId: string; deliveryId: string | null;
}): StoredEvent | { refused: "schema" | "scope" } {
  const business = isObject(value) && isObject(value.event) && (value.event.v === 2 || value.event.v === 3);
  if (!isObject(value) || value.v !== 1 || typeof value.issuer !== "string" || typeof value.destination !== "string"
      || !matches(value.tenantId, UUID) || !matches(value.workspaceId, UUID)
      || !(business ? isCommittedBusinessEvent(value.event) : isCommittedEvent(value.event))) {
    return { refused: "schema" };
  }
  const event = value.event as Record<string, unknown> & { resource: Record<string, unknown> };
  const tenantId = (value.tenantId as string).toLowerCase();
  const workspaceId = (value.workspaceId as string).toLowerCase();
  const inScope = value.issuer === expected.issuer && value.destination === expected.key
    && tenantId === expected.tenantId && workspaceId === expected.workspaceId
    && (event.tenantId as string).toLowerCase() === tenantId
    && (event.workspaceId as string).toLowerCase() === workspaceId;
  if (!inScope) return { refused: "scope" };
  // The delivery header names the event; a mismatch is a request nobody signed as such.
  if (expected.deliveryId !== event.eventId) return { refused: "schema" };
  if (business) {
    const type = event.type as BusinessEventType;
    const data = event.data as EventData;
    const id = event.resource.id as string;
    return {
      eventId: (event.eventId as string).toLowerCase(), type, occurredAt: event.occurredAt as string, tenantId,
      // A CRM id is case-sensitive (inferops `CrmIdSchema`), so it stays verbatim; others are UUIDs.
      workspaceId, resource: { kind: event.resource.kind as string,
        id: UUID.test(id) && !(event.resource.kind as string).startsWith("crm/") ? id.toLowerCase() : id },
      projectId: businessProjectId(type, id, data), revision: event.resourceRevision as string,
      dataVersion: event.dataVersion as number, data,
    };
  }
  // The one v1 type is about a Location; anything else under it is not one this hook can describe.
  if (event.resource.kind !== "project/location" || !UUID.test(event.resource.id as string)) {
    return { refused: "schema" };
  }
  return {
    eventId: (event.eventId as string).toLowerCase(),
    type: event.type as ProjectEventType,
    occurredAt: event.occurredAt as string,
    tenantId,
    workspaceId,
    locationId: (event.resource.id as string).toLowerCase(),
    revision: event.resourceRevision as string,
  };
}

const refusal = (status: number, reason: IngressRefusal, key: string | null) => {
  logger.warn("refused an InferLab event delivery", {
    event: "events.ingress.refused", reason, ...(key !== null ? { destinationKey: key } : {}),
  });
  return new Response(null, { status });
};

/** The deployment's one driver. */
export const eventDriver = (exports: Cloudflare.Exports) => exports.ProjectEventDriver.getByName("events");

/**
 * One delivery to `POST <BASE_URL>/events/<key>`. 202 once recorded (a duplicate included); 503 while
 * the receiver is off (its connection settings are, or `INFERLAB_EVENT_DESTINATIONS` is set but
 * invalid) or can't record it, which the sender retries; 404 for a key no valid configuration names;
 * 413 too large; 401 a bad signature or timestamp; 400 not the contract; 403 not this destination's
 * scope. Nothing is read from the body before its signature is checked.
 */
export async function handleEventDelivery(request: Request, env: Cloudflare.Env, exports: Cloudflare.Exports,
                                          key: string, nowMs = Date.now()): Promise<Response> {
  const config = readConfig(env);
  const destinations = readDestinationsState(env);
  // Off by a misconfiguration (a bad rotation, say): retryable, so no committed event is lost.
  if ("off" in config || destinations.state === "invalid") return refusal(503, "receiver_off", null);
  const destination = destinations.state === "ok" ? destinations.destinations.get(key) : undefined;
  if (!destination) return refusal(404, "unknown_destination", null);
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_EVENT_BYTES) return refusal(413, "too_large", key);
  let body: Uint8Array;
  try {
    body = await readBytesCapped(request, MAX_EVENT_BYTES);
  } catch (error) {
    if (error instanceof ResponseTooLargeError) return refusal(413, "too_large", key);
    throw error;
  }
  if (!await verifySignature(destination.secret, request.headers.get(SIGNATURE_HEADER), body, Math.floor(nowMs / 1000))) {
    return refusal(401, "signature", key);
  }
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(body));
  } catch {
    return refusal(400, "unreadable", key);
  }
  const parsed = parseEnvelope(payload, {
    key, issuer: config.origin, tenantId: config.tenantId, workspaceId: destination.workspaceId,
    deliveryId: request.headers.get(DELIVERY_HEADER)?.toLowerCase() ?? null,
  });
  if ("refused" in parsed) return refusal(parsed.refused === "scope" ? 403 : 400, parsed.refused, key);
  let duplicate: boolean;
  try {
    ({ duplicate } = await eventDriver(exports).ingest(parsed));
  } catch (error) {
    // Not acknowledged: the sender retries with the same event id, and the retry reconciles.
    logger.error("could not record an InferLab event", {
      event: "events.ingress.unrecorded", destinationKey: key, eventId: parsed.eventId, error,
    });
    return new Response(null, { status: 503 });
  }
  logger.info("accepted an InferLab event", {
    event: "events.ingress.accepted", destinationKey: key, eventId: parsed.eventId, duplicate,
  });
  return Response.json({ accepted: true, duplicate }, { status: 202 });
}

// ── Hooks ──────────────────────────────────────────────────────────────────────────────────────

export type ProjectEventHookTarget = RpcTarget & ProjectEventHook;

/** What a hook's delivery stub reaches: its binding's facet, narrowed to delivering. */
export type ProjectEventDelivery = HookDelivery<ProjectEventHookTarget, StoredEvent>;

/**
 * What the driver selects a hook's events by: its binding's own scope, captured when it subscribed;
 * and the connection it was bound through, whose disconnecting drops it. `workspaceId` is the
 * binding's InferLab Space, under the name stored registrations and the InferOps event contract
 * still use (FAC-330).
 */
export type EventRegistration = {
  accountId: string; tenantId: string; workspaceId: string; projectId: string;
  types: (ProjectEventType | ProjectBusinessEventType | SpaceHookType)[];
  /**
   * A Space Hook (FAC-408 D-13): bound through a Space connection, matched by Space and type with
   * no Project (its `projectId` is empty). Absent on every Project hook, and on those stored before.
   */
  scope?: "space";
  /** A Space Hook's connection, whose own token re-reads each delivery. */
  connectionId?: string;
  /**
   * The InferLab Space of the InferOS workspace the hook delivers into, when it was enabled
   * (FAC-438). Events go only to hooks whose workspace is in the event's Space. Absent on hooks
   * stored before this field existed, which therefore get no events until bound again.
   */
  linkedSpaceId?: string;
};

/** Everything a hook needs once enabled, captured when the facet binds it. */
export type ProjectEventHookProps = EventRegistration & { key: string; delivery: RpcStub<ProjectEventDelivery> };

/** Refused when a hook is subscribed where no destination delivers its Space's events. */
export const EVENTS_NOT_CONFIGURED = "This deployment receives no InferOps events for this Space.";
/** Marks a hook key already logged as holding events (`events.delivery.unlinked`). */
const HELD_PREFIX = "held:";
/** Refused when a hook's InferOS workspace is not in the Space its binding watches. */
export const workspaceNotInSpace = (bindingSpaceId: string, workspaceSpaceId: string | null): string =>
  workspaceSpaceId === null
    ? `This workspace is in no InferLab Space; this binding watches Space ${bindingSpaceId}. Put the workspace in that Space first.`
    : `This workspace is in InferLab Space ${workspaceSpaceId}; this binding watches Space ${bindingSpaceId}.`;
const DISCONNECTED = "This InferLab operations connection has been disconnected.";

/** What each hook type is, in the words the approval prompt uses. */
const TYPE_WORDS: Record<ProjectEventType | ProjectBusinessEventType, string> = {
  "project.location.review_requested": "a review is requested for a Location",
  "project.project.created": "the Project is created",
  "project.work_item.created": "a work item is created",
  "project.work_item.state_changed": "a work item changes State",
  "project.gate.passed": "a gate passes",
  "project.gate.failed": "a gate fails",
  "invoice.invoice.paid": "an invoice of the Project is paid",
  "invoice.invoice.overdue": "an invoice of the Project becomes overdue",
  "project.gate.approval_requested": "an approval is asked for on a gate",
};

/** How the Workshop asks the user to approve a hook: by ids and types only, as descriptions are public. */
export const eventHookDescription = (projectId: string,
    types: readonly (ProjectEventType | ProjectBusinessEventType)[] = EVENT_TYPES): HookDescription => ({
  title: `Watch InferOps Project ${projectId}`,
  description: `Call this hook when ${types.map(t => TYPE_WORDS[t]).join(", or when ")} in this Project, ` +
    "for what the connected person can read, letting it read the Project as them.",
});

/**
 * The hook's controller: a loopback entrypoint, not the facet, since the facet may be deleted in
 * the same turn as the Workshop fires the unawaited `disable()`.
 */
@validateRpc()
export class ProjectEventHookController extends WorkerEntrypoint<Cloudflare.Env, ProjectEventHookProps>
    implements HookController<ProjectEventHookTarget> {
  async enable(initiator: Fetcher<HookInitiator<ProjectEventHookTarget>>, target: HookTargetMetadata): Promise<void> {
    const { key, delivery, ...registration } = this.ctx.props;
    const spaceId = registration.workspaceId;
    if (!receivesEventsFor(this.env, spaceId)) throw new Error(EVENTS_NOT_CONFIGURED);
    // Events for a Space reach only a workspace in that Space: the link the workspace holds, never
    // which Space a person has active.
    if (target.spaceId !== spaceId) throw new Error(workspaceNotInSpace(spaceId, target.spaceId));
    await eventDriver(this.ctx.exports).register(key, { ...registration, linkedSpaceId: target.spaceId }, {
      // @ts-expect-error Worker RPC's mapped types can't relate a stub taking an ApprovalQueue to itself.
      delivery,
      initiator,
    });
  }

  async disable(): Promise<void> {
    await eventDriver(this.ctx.exports).unregister(this.ctx.props.key);
  }
}

const CHECKPOINT_PREFIX = "seen:";
const forgottenKey = (accountId: string) => `forgotten:${accountId}`;

type Capabilities = HookCapabilities<ProjectEventHookTarget, StoredEvent>;

/**
 * The deployment's one driver (`eventDriver`). Its storage: `seen:{eventId}` (the receiver
 * checkpoint, the time accepted), the registry's `reg:`/`caps:` per enabled hook and its queue's
 * rows, and `forgotten:` per disconnected connection.
 */
export class ProjectEventDriver extends DurableObject<Cloudflare.Env> {
  #hooks = new HookRegistry<ProjectEventHookTarget, StoredEvent, EventRegistration>(this.ctx.storage.kv, () => {
    logger.warn("dropped an InferLab event after repeated delivery failures", { event: "events.delivery.dropped" });
  }, (key, registration, event, spaceId) => {
    // Checked again at delivery, against the registration as stored now and the workspace's link at
    // this firing: a message queued before an upgrade or a move is never delivered to another Space.
    if (delivers(registration, event) && spaceId === event.workspaceId) return true;
    this.#heldOnce(key, registration, spaceId);
    return false;
  });
  /** Logs once per hook key (stored, `held:{key}`) that its events are held, however many arrive. */
  #heldOnce(key: string, registration: EventRegistration, spaceId?: string | null): void {
    if (this.ctx.storage.kv.get(HELD_PREFIX + key) !== undefined) return;
    this.ctx.storage.kv.put(HELD_PREFIX + key, true);
    const workspace = spaceId === undefined ? "" : `, workspace in ${spaceId ?? "no Space"}`;
    logger.warn("held InferLab events from a hook whose workspace is not in their Space", {
      event: "events.delivery.unlinked", hookKey: key,
      reason: `binding Space ${registration.workspaceId}, hook linked to ${registration.linkedSpaceId ?? "nothing"}${workspace}`,
    });
  }

  /** Enable hook `key`, unless its connection was disconnected before or while it was approved. */
  async register(key: string, registration: EventRegistration, capabilities: Capabilities): Promise<void> {
    if (this.ctx.storage.kv.get(forgottenKey(registration.accountId)) !== undefined) throw new Error(DISCONNECTED);
    this.ctx.storage.transactionSync(() => this.#hooks.set(key, registration, capabilities));
  }

  /** Disable hook `key`: forget it and end its queued deliveries. */
  async unregister(key: string): Promise<void> {
    this.#hooks.remove(key);
    this.ctx.storage.kv.delete(HELD_PREFIX + key);
    await this.#reconcileAlarm();
  }

  /**
   * The enabled Space Hooks of `accountId` on Space `workspaceId`, with the Space connection each
   * was bound through (FAC-408): the configurator compares it with the Space's current connection.
   * Ids and types only.
   */
  async spaceHooks(accountId: string, workspaceId: string)
      : Promise<{ key: string; types: string[]; connectionId: string | null }[]> {
    return this.#hooks.entries()
      .filter(([, r]) => r.scope === "space" && r.accountId === accountId && r.workspaceId === workspaceId)
      .map(([key, r]) => ({ key, types: [...r.types], connectionId: r.connectionId ?? null }));
  }

  /** Drop every hook of connection `accountId`, and refuse any it enables from now on. */
  async forgetAccount(accountId: string): Promise<void> {
    this.ctx.storage.kv.put(forgottenKey(accountId), Date.now());
    for (const [key, registration] of this.#hooks.entries()) {
      if (registration.accountId === accountId) this.#hooks.remove(key);
    }
    await this.#reconcileAlarm();
  }

  /**
   * Record `event` once: its checkpoint and one queued delivery per enabled hook that may watch it,
   * in one transaction, before the delivery is acknowledged. A known event id records nothing. Either
   * way the alarm is then reconciled from what is stored, so a retry of an event whose alarm was lost
   * after its commit (an interrupted object, a failed `setAlarm`) still gets it delivered.
   */
  async ingest(event: StoredEvent): Promise<{ duplicate: boolean }> {
    const now = Date.now();
    const checkpoint = CHECKPOINT_PREFIX + event.eventId;
    const queued = this.ctx.storage.transactionSync(() => {
      if (this.ctx.storage.kv.get(checkpoint) !== undefined) return null;
      this.ctx.storage.kv.put(checkpoint, now);
      const watching = this.#hooks.entries().filter(([key, registration]) => {
        if (!watches(registration, event)) return false;
        if (delivers(registration, event)) return true;
        this.#heldOnce(key, registration);
        return false;
      });
      for (const [key] of watching) this.#hooks.enqueue(key, event.eventId, event, now);
      return watching.length;
    });
    await this.#reconcileAlarm();
    return { duplicate: queued === null };
  }

  /** Deliver what is due, forget old checkpoints, and re-arm while work remains, even after a failure. */
  async alarm(): Promise<void> {
    try {
      await this.#hooks.run(Date.now());
      this.#forgetOldCheckpoints(Date.now());
    } finally {
      await this.#reconcileAlarm();
    }
  }

  #forgetOldCheckpoints(now: number): void {
    for (const [name, at] of this.ctx.storage.kv.list<number>({ prefix: CHECKPOINT_PREFIX })) {
      if (at < now - CHECKPOINT_RETENTION_MS) this.ctx.storage.kv.delete(name);
    }
  }

  /**
   * Set the alarm from what is stored: the next queued delivery, else a later sweep while any
   * checkpoint remains, else none. An alarm already set no later than that is kept (it runs and
   * reconciles again), so this only ever brings one forward or adds a missing one.
   */
  async #reconcileAlarm(): Promise<void> {
    const hasCheckpoints = this.ctx.storage.kv.list({ prefix: CHECKPOINT_PREFIX, limit: 1 })[Symbol.iterator]().next().done === false;
    const wanted = this.#hooks.nextDue() ?? (hasCheckpoints ? Date.now() + CHECKPOINT_RETENTION_MS : undefined);
    const current = await this.ctx.storage.getAlarm();
    if (wanted === undefined) {
      if (current !== null) await this.ctx.storage.deleteAlarm();
    } else if (current === null || current > wanted) {
      await this.ctx.storage.setAlarm(wanted);
    }
  }
}

/**
 * Whether a hook may watch `event`: its binding's company and workspace, a type it asked for, and,
 * for a business change, its binding's own Project. A review request's Project is checked when it
 * is delivered, by re-reading the Location.
 */
export function watches(registration: EventRegistration, event: StoredEvent): boolean {
  if (registration.tenantId !== event.tenantId || registration.workspaceId !== event.workspaceId
      || !(registration.types as string[]).includes(event.type)) return false;
  // A Space Hook: any business change of its Space and types, with or without a Project (D-13).
  if (registration.scope === "space") return isBusinessEvent(event);
  return !isBusinessEvent(event) || event.projectId === registration.projectId;
}

/**
 * Whether a hook that watches `event` gets it: only when the InferOS workspace it delivers into was
 * in the event's Space when the hook was enabled (FAC-438). A hook stored without that link gets
 * nothing.
 */
export function delivers(registration: EventRegistration, event: StoredEvent): boolean {
  return watches(registration, event) && registration.linkedSpaceId === event.workspaceId;
}

const SPACE_TYPE_WORDS: Record<SpaceHookType, string> = {
  "invoice.invoice.paid": "an invoice is paid",
  "invoice.invoice.overdue": "an invoice becomes overdue",
  "crm.deal.stage_changed": "a CRM deal changes stage",
};

/** How the Workshop asks the user to approve a Space Hook: by ids and types only. */
export const spaceHookDescription = (spaceId: string, types: readonly SpaceHookType[]): HookDescription => ({
  title: `Watch InferOps Space ${spaceId}`,
  description: `Call this hook when ${types.map(t => SPACE_TYPE_WORDS[t]).join(", or when ")} in this Space, ` +
    "for what the Space connection can read, letting it read the Space through that connection.",
});

/** Drop the hooks of connection `accountId`, which is disconnecting (`OperationsUser.revoke()`). */
export async function forgetEventHooks(exports: Cloudflare.Exports, accountId: string): Promise<void> {
  await eventDriver(exports).forgetAccount(accountId);
}
