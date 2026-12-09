/**
 * InferLab operations: one InferOps Project you were given, and its Locations. Everything you
 * read and request here happens as the person who connected it, with exactly their own InferOps
 * access: what they can't see, you can't see.
 */
import type { RpcStub, RpcTarget } from "cloudflare:workers";

/** A record's revision: a decimal string. Pass the one you read back when you change the record. */
export type Revision = string;

/** Where a record lives: its company, kind and id. Two records are the same only if all three match. */
export interface ResourceRef {
  v: 1;
  tenantId: string;
  kind: "project/project" | "project/location";
  id: string;
}

/** The Project this connection was given. */
export interface Project {
  ref: ResourceRef;
  /** Short key, such as `PROOF`. */
  key: string;
  name: string;
  revision: Revision;
}

/** A Location of the Project. */
export interface Location {
  ref: ResourceRef;
  /** The Project it belongs to. */
  project: ResourceRef;
  name: string;
  /** `none`: no review asked for. `requested`: a review is waiting. */
  review: { status: "none" | "requested" };
  revision: Revision;
}

/** One page of Locations, in a stable order. Pass `nextCursor` back to get the next page. */
export interface LocationPage {
  items: Location[];
  /** Absent on the last page. */
  nextCursor?: string;
}

/**
 * Errors are thrown as `Error` with one of these `name`s:
 * - `NotFound`: the record doesn't exist, or the connected person can't see it. The two are the
 *   same answer on purpose.
 * - `Forbidden`: the connected person may not do this (for example, an observer requesting a review).
 * - `StaleRevision`: the Location changed since you read it. Read it again and retry.
 * - `Conflict`: a review is already waiting for this Location.
 * - `IdempotencyConflict`: InferOps already used this request's key for a different request, so it
 *   changed nothing.
 * - `ConnectionExpired`: the connection was revoked or expired; the person must reconnect.
 */
export type InferLabOperationsErrorName =
  | "NotFound"
  | "Forbidden"
  | "StaleRevision"
  | "Conflict"
  | "IdempotencyConflict"
  | "ConnectionExpired";

/** Durable outcome of one review intent on this connection. */
export type ReviewRequest = {
  id: string;
  locationId: string;
  expectedRevision: Revision;
  createdAt: string;
  result:
    | { status: "pending" }
    | { status: "rejected" }
    | { status: "unknown" }
    | { status: "committed"; receipt: ReviewCommitReceipt };
};

/** The authoritative source receipt for a committed review request. */
export interface ReviewCommitReceipt {
  v: 1;
  operation: "location.review.request";
  idempotencyKey: string;
  at: string;
  status: "committed";
  resource: ResourceRef;
  revision: Revision;
  eventId: string;
}

/** The source's recorded human decision, distinct from submitting a review request. */
export interface LocationReviewDecision {
  outcome: "approved" | "rejected";
  decisionReason: string;
  reviewedRevision: Revision;
  reviewerId: string;
  requestEventId: string;
  receipt: {
    v: 1;
    operation: "location.review.decide";
    status: "recorded";
    idempotencyKey: string;
    at: string;
    resource: ResourceRef;
    revision: Revision;
    decisionId: string;
  };
}

/** One Project, as the connected person sees it. */
export interface ProjectSession extends RpcTarget {
  /** The Project, read now. */
  getProject(): Promise<Project>;

  /**
   * The Project's Locations, `limit` per page (1 to 100, default 50).
   * Pass the previous page's `nextCursor` to continue.
   */
  listLocations(options?: { cursor?: string; limit?: number }): Promise<LocationPage>;

  /** One Location of this Project, read now. `NotFound` if it isn't in this Project. */
  getLocation(locationId: string): Promise<Location>;

  /** Latest recorded human decision for this Project's Location, or null when none exists.
   * The decision applies to reviewedRevision; later record changes do not update that decision. */
  getLocationReviewDecision(locationId: string): Promise<LocationReviewDecision | null>;

  /**
   * Ask for a review of one Location of this Project. Pass the `revision` you read. Reading the
   * Location afterwards shows its review status as `requested`. Asking again for the same Location
   * while a review is waiting is a `Conflict`; a changed Location is a `StaleRevision`.
   */
  requestReview(locationId: string, expectedRevision: Revision): Promise<void>;

  /** Request a review with a stable UUID intent. Identical retries return the same request;
   * reusing the intent for different input throws IdempotencyConflict. Pending is not completed. */
  requestReviewWithReceipt(locationId: string, expectedRevision: Revision, intentId: string): Promise<ReviewRequest>;

  /** Read this connection's current request outcome with current source access. Unknown is not success. */
  getReviewRequest(intentId: string): Promise<ReviewRequest>;


  /**
   * Have `hook.receiveEvent()` called with each committed InferOps event of `types` in this Project.
   * Without `types`, only a review being requested for one of its Locations (a `ProjectEvent`); name
   * any of the `ProjectBusinessEventType`s to also receive those changes (a `ProjectBusinessEvent`).
   * Each event is checked when it arrives: it reaches the hook only if the person who connected this
   * Project can read it now (the Location, or the event and the Project), so a revoked grant or
   * connection stops delivery at once.
   *
   * The hook starts disabled, and nothing is delivered until the user enables it. Every call
   * creates a distinct hook, so subscribe once. An event is delivered once, even when InferOps
   * sends it again. Throws if this deployment receives no InferOps events for this Space, or if
   * `types` is empty or names a type this method doesn't list.
   *
   * `hook` must be a persistent stub that restores through a Gadget's `[restore]()` method: inside
   * the Gadget, create it with `this.ctx.restore(params)`. The Gadget's `[restore]()` receives those
   * `params` for every delivery.
   *
   * @example
   * // server.js
   * import { DurableObject, RpcTarget, restore } from "cloudflare:workers";
   * export class Gadget extends DurableObject {
   *   async [restore](params) {
   *     if (params.type === "reviews") return new Reviews(this.env);
   *     throw new TypeError(`Unknown restore type: ${params.type}`);
   *   }
   *   async watch() {
   *     await this.env.INFEROPS_PROJECT.subscribe(await this.ctx.restore({ type: "reviews" }));
   *   }
   * }
   * class Reviews extends RpcTarget {
   *   constructor(env) { super(); this.env = env; }
   *   async receiveEvent(event) {
   *     // Read more as the person, through event.project; raise attention with event.eventId.
   *   }
   * }
   */
  subscribe(hook: RpcStub<ProjectEventHook>, types?: (ProjectEventType | ProjectBusinessEventType)[]): Promise<void>;
}

/** What happened: today, only a review being requested for a Location. */
export type ProjectEventType = "project.location.review_requested";

/** One committed InferOps event on a Location of the Project, as the hook receives it. */
export interface ProjectEvent {
  /** InferOps' id for the event: the same on every delivery of it. Cite it when raising attention. */
  eventId: string;
  type: ProjectEventType;
  /** When it was committed (ISO 8601, UTC). */
  occurredAt: string;
  /**
   * The InferLab Space it was committed in, under its contract name (FAC-330): the audience Space
   * to raise attention for (`env.ATTENTION.raise({audience: {workspaceId, ...}})`).
   */
  workspaceId: string;
  /** The Location, read when the event arrived, as the connected person sees it. */
  location: Location;
  /** The Location's revision the change produced. The Location as read may be newer. */
  revision: Revision;
  /** The Project, as the connected person: read more, or request reviews, from here. */
  project: ProjectSession;
}

/**
 * A business change in the Project, delivered only to a hook that subscribed to its type:
 * - `project.project.created`: the Project was created;
 * - `project.work_item.created`, `project.work_item.state_changed`: a work item was created or moved
 *   to another State;
 * - `project.gate.passed`, `project.gate.failed`: a gate on a work item or the Project was checked;
 * - `invoice.invoice.paid`, `invoice.invoice.overdue`: an invoice linked to the Project was paid, or
 *   passed its due date unpaid.
 */
export type ProjectBusinessEventType =
  | "project.project.created"
  | "project.work_item.created"
  | "project.work_item.state_changed"
  | "project.gate.passed"
  | "project.gate.failed"
  | "invoice.invoice.paid"
  | "invoice.invoice.overdue"
  /** FAC-409: someone, a person or an agent, asked for the approval an approval gate needs. */
  | "project.gate.approval_requested";

/** One committed business change in the Project, as the hook receives it. */
export interface ProjectBusinessEvent {
  /** InferOps' id for the event: the same on every delivery of it. Cite it when raising attention. */
  eventId: string;
  type: ProjectBusinessEventType;
  /** When it was committed (ISO 8601, UTC). */
  occurredAt: string;
  /** The InferLab Space it was committed in, under its contract name (FAC-330). */
  workspaceId: string;
  /**
   * The record it is about: `kind` is `project/project`, `project/issue` (a work item),
   * `project/gate-record` (one gate check) or `invoice/invoice`.
   */
  resource: { kind: string; id: string };
  /** The record's revision the change produced. */
  revision: Revision;
  /** The version of `data`'s shape for this type; a new field or meaning comes with a new version. */
  dataVersion: number;
  /**
   * What changed, as ids, states, dates and counts: never a name, an email or an amount. For example
   * `project.work_item.state_changed` has `projectId`, `fromStateId`, `fromGroup`, `toStateId` and
   * `toGroup`; `invoice.invoice.overdue` has `dueDate`, `projectId` and `workItemId`. Read the record
   * itself through `project` when you need more.
   */
  data: Record<string, string | number | boolean | null>;
  /** The Project, as the connected person: read more from here. */
  project: ProjectSession;
}

/** What a Gadget implements to receive this Project's events (see `ProjectSession.subscribe`). */
export interface ProjectEventHook extends RpcTarget {
  receiveEvent(event: ProjectEvent | ProjectBusinessEvent): Promise<void>;
}

// ── A Space, read-only (FAC-408 D-13) ──────────────────────────────────────────────────────────

/** An InferOps record as InferOps answered it: JSON, read-only. Fields follow InferOps' own API. */
export type InferOpsRecord = { readonly [key: string]: unknown };

/**
 * One InferOps Space, read with the Space connection the person confirmed in InferLab
 * (`inferops://<company>.<space>/space`). It reads only these, in this Space, and nothing else:
 * InferOps refuses anything else with the connection's token. When the connection is revoked in
 * InferLab, or the person loses the right to hold it, every call answers `ConnectionExpired` or
 * `Forbidden`: connect the Space again from the Workshop.
 *
 * Only the person who connected the Space uses it: it is not shared with collaborators.
 */
export interface SpaceSession extends RpcTarget {
  /** The Space's business summary (InferOps `GET /metrics/business-summary`). */
  getBusinessSummary(): Promise<InferOpsRecord>;
  /** The Space's invoices (InferOps `GET /invoices`). */
  listInvoices(): Promise<InferOpsRecord>;
  /** One invoice (InferOps `GET /invoices/:id`). `NotFound` when it isn't this Space's. */
  getInvoice(invoiceId: string): Promise<InferOpsRecord>;
  /** One CRM deal (InferOps `GET /crm/deals/:id`). `NotFound` when it isn't this Space's. */
  getDeal(dealId: string): Promise<InferOpsRecord>;
  /**
   * Bind `hook` to this Space's invoice and deal events. `types` narrows them; without it, all of
   * `SpaceHookType`. Every event of this Space and type reaches it, with no Project needed: an
   * invoice with no Project, or a deal, arrives too. At delivery the event and its record are read
   * again with the connection; anything InferOps refuses then is dropped, never delivered.
   */
  subscribe(hook: RpcStub<SpaceEventHook>, types?: SpaceHookType[]): Promise<void>;
}

/** What a Space Hook may watch. */
export type SpaceHookType = "invoice.invoice.paid" | "invoice.invoice.overdue" | "crm.deal.stage_changed";

/** One committed change in the Space, as a Space Hook receives it. */
export interface SpaceEvent {
  /** InferOps' id for the event: the same on every delivery of it. */
  eventId: string;
  type: SpaceHookType;
  /** When it was committed (ISO 8601, UTC). */
  occurredAt: string;
  /** The InferOps Space it was committed in. */
  workspaceId: string;
  /**
   * The company the Space belongs to: the `tenantId` of an attention target about `resource`
   * (`env.ATTENTION`, intent v2). Always the connection's own company.
   */
  tenantId: string;
  /** The record it is about: `invoice/invoice` or `crm/deal`. */
  resource: { kind: string; id: string };
  revision: Revision;
  dataVersion: number;
  /** What changed, as ids, states and dates (see `ProjectBusinessEvent.data`). */
  data: Record<string, string | number | boolean | null>;
  /** The record as InferOps answered it at delivery, with the Space connection. */
  record: InferOpsRecord;
  /** The Space, through the same connection: read more from here. */
  space: SpaceSession;
}

/** What a Gadget implements to receive a Space's events (see `SpaceSession.subscribe`). */
export interface SpaceEventHook extends RpcTarget {
  receiveEvent(event: SpaceEvent): Promise<void>;
}
