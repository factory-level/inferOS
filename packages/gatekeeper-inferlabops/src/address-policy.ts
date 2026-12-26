import { scopeAllows } from "@gadgets/mcp-shared/scope";
import {
  type AddressActor, type AddressAuthority, type AddressContext, type AddressOperationSpec,
  type AddressScope, reference, sameScope, sequence, utc,
} from "./address-catalog";

export type AddressReason =
  | "permitted" | "unregistered" | "unsupported" | "invalid_input" | "unavailable"
  | "invalid_context" | "session" | "scope" | "expired" | "revoked" | "stale_connection"
  | "stale_grant" | "stale_binding" | "grant_owner" | "explicit_deny" | "principal_grant"
  | "connection_grant" | "delegation" | "task" | "service_grant" | "read_only" | "actor"
  | "source_veto" | "source_error" | "authority_error" | "invalid_result" | "cancelled";

export type AddressReceipt = AddressScope & Readonly<{
  decisionId: string;
  callId: string;
  taskId?: string;
  turnId: string;
  runId?: string;
  parentRunId?: string;
  parentCallId?: string;
  principalId: string;
  actor: AddressActor;
  connectionId: string;
  generation: number;
  bindingGeneration?: number;
  grantGeneration?: number;
  provider: string;
  operation: string;
  transport: "api" | "mcp";
  effect: string;
  target: string;
  decision: "allow" | "deny";
  source: "allow" | "deny" | "not-reached" | "error";
  reason: AddressReason;
  at: string;
  readAt: string;
  revision?: string;
}>;

export type AddressResult<T> =
  | { ok: true; value: T; receipt: AddressReceipt }
  | { ok: false; error: boolean; receipt: AddressReceipt };

/** Source adapters may use this when their own final execution check vetoes a call. */
export class AddressSourceDenied extends Error {
  constructor() { super("Source access denied."); }
}

export function validContext(ctx: AddressContext): boolean {
  return ctx.environment === "local" && ["human", "agent", "service", "wiki"].includes(ctx.actor)
    && [ctx.companyId, ctx.spaceId, ctx.principalId, ctx.connectionId, ctx.turnId].every(reference)
    && typeof ctx.sessionId === "string" && ctx.sessionId.length > 0
    && [ctx.runId, ctx.callId, ctx.parentRunId, ctx.parentCallId, ctx.taskId]
      .every(id => id === undefined || reference(id))
    && sequence(ctx.generation) && (ctx.bindingGeneration === undefined || sequence(ctx.bindingGeneration))
    && (ctx.grantGeneration === undefined || sequence(ctx.grantGeneration))
    && (ctx.mode === undefined || ctx.mode === "ask" || ctx.mode === "interactive");
}

/** Never authorize from a caller's cached list of handles. Even an acquired connection can be revoked. */
export function identityDenial(
  ctx: AddressContext, auth: AddressAuthority | null, now: number,
): AddressReason | undefined {
  if (!validContext(ctx)) return "invalid_context";
  if (!auth || ctx.sessionId !== auth.sessionId || ctx.principalId !== auth.principalId
      || ctx.actor !== auth.actor) return "session";
  if (!sameScope(ctx, auth)) return "scope";
  if (auth.active !== true) return "revoked";
  if (!utc(auth.expiresAt) || Date.parse(auth.expiresAt) <= now) return "expired";
  if (auth.connectionId !== ctx.connectionId || auth.generation !== ctx.generation) return "stale_connection";
  if (!reference(auth.grantOwnerId) || ctx.principalId !== auth.grantOwnerId) {
    return "grant_owner";
  }
  if (!sequence(auth.grantGeneration)
      || (ctx.grantGeneration !== undefined && ctx.grantGeneration !== auth.grantGeneration)) return "stale_grant";
  if (ctx.actor === "agent") {
    if (!sequence(ctx.bindingGeneration) || ctx.bindingGeneration !== auth.bindingGeneration) return "stale_binding";
    if (!reference(ctx.taskId) || ctx.taskId !== auth.taskId) return "task";
  }
}

function holds(grants: readonly string[] | undefined, name: string): boolean {
  return Array.isArray(grants) && grants.includes(name);
}

export function operationDenial(
  ctx: AddressContext, auth: AddressAuthority, name: string, spec: AddressOperationSpec,
): AddressReason | undefined {
  const read = spec.effect === "read" || spec.effect === "discover";
  // A human Ask may only start the personal runtime and delegate reads. No confirmation,
  // proposal, notification, business change or privileged management can run as an Ask.
  const start = ctx.actor === "human" && (name === "personal.prepare" || name === "agent.investigate");
  if (!read && !start && (ctx.actor === "agent" || ctx.mode === "ask"
      || (ctx.actor === "human" && ctx.taskId !== undefined))) return "read_only";
  if (!spec.actors.includes(ctx.actor)) return "actor";
  if (auth.denies !== undefined && (!Array.isArray(auth.denies) || auth.denies.includes(name))) return "explicit_deny";
  if (!holds(auth.grants, name)) return "principal_grant";
  if (!holds(auth.connectionGrants, name)) return "connection_grant";
  if (ctx.actor === "agent") {
    if (!holds(auth.delegatedGrants, name)) return "delegation";
    if (!holds(auth.taskGrants, name)) return "task";
  } else if (ctx.actor !== "human" && !holds(auth.serviceGrants, name)) return "service_grant";
}

/** Convert explicitly allowed operations to an exact tool scope. An empty list grants nothing. */
export function allowsMcp(
  ctx: AddressContext, auth: AddressAuthority, catalog: ReadonlyMap<string, AddressOperationSpec>, tool: string,
): boolean {
  const tools: string[] = [];
  for (const [name, spec] of catalog) {
    if (spec.tool && !operationDenial(ctx, auth, name, spec)) tools.push(spec.tool.name);
  }
  return scopeAllows({ tools }, tool, false);
}

const id = (value: unknown) => reference(value) ? value : "invalid";

/** Construct the private trace by projection. No session ID, request, result or thrown value. */
export function receiptFor(
  ctx: AddressContext, name: string, spec: AddressOperationSpec | undefined, transport: "api" | "mcp",
  reason: AddressReason, source: AddressReceipt["source"], now: number, grantGeneration?: number,
  sourceRevision?: string, targetId?: string, readAt = now,
): AddressReceipt {
  const at = new Date(now).toISOString();
  return Object.freeze({
    decisionId: crypto.randomUUID(), callId: reference(ctx.callId) ? ctx.callId : crypto.randomUUID(),
    companyId: id(ctx.companyId), spaceId: id(ctx.spaceId), environment: ctx.environment,
    principalId: id(ctx.principalId), actor: ctx.actor, turnId: id(ctx.turnId),
    connectionId: id(ctx.connectionId), generation: ctx.generation,
    ...(sequence(ctx.bindingGeneration) && { bindingGeneration: ctx.bindingGeneration }),
    ...(sequence(grantGeneration) && { grantGeneration }),
    ...(reference(ctx.taskId) && { taskId: ctx.taskId }),
    ...(reference(ctx.runId) && { runId: ctx.runId }),
    ...(reference(ctx.parentRunId) && { parentRunId: ctx.parentRunId }),
    ...(reference(ctx.parentCallId) && { parentCallId: ctx.parentCallId }),
    operation: spec ? name : "unregistered", provider: spec?.provider ?? "unknown",
    target: targetId ?? spec?.tool?.name ?? (spec ? name : "unregistered"),
    effect: spec?.effect ?? "unknown", transport,
    decision: reason === "permitted" ? "allow" : "deny", source, reason, at, readAt: new Date(readAt).toISOString(),
    ...(sourceRevision !== undefined && reason === "permitted" && { revision: sourceRevision }),
  });
}
