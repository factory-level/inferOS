import type {
  PreviewInput, RoutePreview, SavedPin, WorkshopRelease,
} from "@gadgets/workshop-shared/dispatch";

export type Scope = WorkshopRelease["audience"];

/** Trusted by construction at the server adapter. Browser commands cannot supply any of this. */
export type WorkshopContext = Scope & {
  principalId: string;
  sessionId: string;
  connectionId: string;
  generation: number;
  turnId: string;
  actor: "human" | "agent" | "service" | "wiki";
  taskId?: string;
  bindingGeneration?: number;
  parentCallId?: string;
  mode?: "ask" | "interactive";
};

export type WorkshopOperation = "workshop.author" | "workshop.publish" | "workshop.select" |
  "workshop.withdraw" | "workshop.read" | "roads.read" | "roads.edit";

export type SourceOperation = WorkshopOperation | "events.receive";

/** Synchronous SQLite statements, as supplied by Bun Database or Node DatabaseSync. */
export interface WorkshopDatabase {
  transactionSync?<T>(callback: () => T): T;
  exec(sql: string): unknown;
  prepare(sql: string): {
    run(...values: (string | number | null)[]): unknown;
    get(...values: (string | number)[]): unknown;
    all(...values: (string | number)[]): unknown[];
  };
}

/** All external reads run through the caller's Gatekeeper. Never substitute an owner context. */
export interface WorkshopDependencies {
  db: WorkshopDatabase;
  authorize(ctx: WorkshopContext, operation: SourceOperation, resourceId?: string): Promise<boolean>;
  complete(ctx: WorkshopContext, input: {system: string; prompt: string; schema: object}): Promise<unknown>;
  route(ctx: WorkshopContext, input: PreviewInput): Promise<RoutePreview>;
  pins(ctx: WorkshopContext): Promise<SavedPin[]>;
}

export type WorkshopIntent = {
  scope: Scope;
  type: "workshop.published" | "workshop.selected" | "workshop.withdrawn" | "roads.changed";
  digest: string;
  ref: {
    eventId: string;
    resourceId: string;
    revision: number;
    sequence: number;
    occurredAt: string;
    actorId: string;
    causationId: string;
    correlationId: string;
  };
};

/** Only safe codes can cross the transport. A failed provider never echoes its arguments. */
export class WorkshopError extends Error {
  constructor(readonly code:
    "INVALID_REQUEST" | "FORBIDDEN" | "NOT_FOUND" | "CONFLICT" | "INVALID_DRAFT" |
    "PREVIEW_REQUIRED" | "UNAVAILABLE" | "INVALID_ROUTE" | "STALE" | "WITHDRAWN") {
    super(code);
  }
}

export function check(condition: unknown, code: WorkshopError["code"]): asserts condition {
  if (!condition) throw new WorkshopError(code);
}

const ref = (value: unknown) => typeof value === "string" && value.trim() !== "" && value.length <= 256;
const generation = (value?: number) => Number.isSafeInteger(value) && Number(value) > 0;

/** Current source check, independent of the operation decision at the transport boundary. */
export async function requireGrant(deps: Pick<WorkshopDependencies,"authorize">, ctx: WorkshopContext,
  operation: SourceOperation, resourceId?: string): Promise<void> {
  check(ctx && ctx.environment === "local" && generation(ctx.generation) &&
    [ctx.principalId, ctx.companyId, ctx.spaceId, ctx.sessionId, ctx.connectionId, ctx.turnId].every(ref),
    "FORBIDDEN");
  if (ctx.actor === "agent") {
    check(ref(ctx.taskId) && generation(ctx.bindingGeneration), "FORBIDDEN");
  }
  switch (operation) {
    case "workshop.read":
      check(["human", "agent", "service", "wiki"].includes(ctx.actor), "FORBIDDEN");
      break;
    case "roads.read":
      check(["human", "agent", "service"].includes(ctx.actor), "FORBIDDEN");
      break;
    case "events.receive":
      check(ctx.actor === "service", "FORBIDDEN");
      break;
    default:
      check(ctx.actor === "human" && ctx.mode !== "ask", "FORBIDDEN");
  }
  check(await deps.authorize(ctx, operation, resourceId) === true, "FORBIDDEN");
}

export function audience({companyId, spaceId, environment}: Scope): Scope {
  return { companyId, spaceId, environment };
}
