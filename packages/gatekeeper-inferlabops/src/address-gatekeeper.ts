import { formatSubresourceId } from "@gadgets/gatekeeper-kit/subresource-ids";
import type { ObservationDescription } from "@gadgets/workshop-shared/gatekeeper";
import {
  ADDRESS_OPERATIONS, type AddressAuthority, type AddressContext, type AddressOperation,
  type AddressOperationSpec, type AddressRevision, type MaybePromise, isObject, reference, revision, sameScope,
} from "./address-catalog";
import {
  AddressSourceDenied, type AddressReason, type AddressReceipt, type AddressResult,
  allowsMcp, identityDenial, operationDenial, receiptFor, validContext,
} from "./address-policy";
import {
  type AddressMcp, handleAddressMcp, invokeAddressMcp, requestBody, validToolInput, wireValue,
} from "./address-mcp";
import { compareTraffic, registryFor, type AddressObservedCall, type AddressRegistry } from "./address-registry";

export type AddressCall = Readonly<{
  callId: string;
  operation: string;
  /** Recheck in the source transaction before committing a change. */
  assertCurrent(): Promise<void>;
}>;

export type AddressSourceResult<T> = { value: T; revision: AddressRevision; targetId?: string };
export type AddressAdapter<I, O> = {
  /** Resource-specific permission with this caller's own credentials. Never an app owner's. */
  authorize(ctx: AddressContext, input: I): MaybePromise<boolean>;
  execute(ctx: AddressContext, input: I, call: AddressCall): MaybePromise<AddressSourceResult<O>>;
  /** Optional source-side discovery veto for a whole tool, independent of resource-level checks. */
  visible?(ctx: AddressContext): MaybePromise<boolean>;
};

/** Private observer for actual attempts. Never receives input, an exception or a response body. */
export type AddressHandlerEvent = Readonly<Pick<AddressReceipt,
  "companyId" | "spaceId" | "environment" | "principalId" | "actor" | "callId" | "turnId" |
  "connectionId" | "generation" | "bindingGeneration" | "taskId" | "grantGeneration" |
  "operation" | "transport" | "at"
> & (
  | { stage: "checking" | "authorized" | "entered" | "returned" }
  | { stage: "verified"; target?: string; revision: string; readAt: string }
  | { stage: "terminal"; disposition: "before-dispatch" | "source" | "handler" | "after-return";
      outcome: "allowed" | "denied" | "error"; decisionId: string }
)>;

export type AddressGatekeeperOptions = {
  resolve(ctx: AddressContext): MaybePromise<AddressAuthority | null>;
  record(receipt: AddressReceipt): MaybePromise<void>;
  /** Synchronous audit only. No session, no access to the live result and no capability. */
  observeHandler?(event: AddressHandlerEvent): void;
  /** Supply the reading session's ApprovalQueue when serving a native Gadget observation. */
  authorizeObservation?(ctx: AddressContext, observation: ObservationDescription & { subresources: string[] }): MaybePromise<void>;
  now?: () => number;
};

export type AddressInventoryRow = {
  operation: string;
  provider: string;
  transport: "api" | "mcp";
  tool?: string;
  effect: string;
  enabled: boolean;
  disabledReason?: string;
  available: boolean;
  companyId: string;
  spaceId: string;
  environment: "local";
  principalId: string;
  actor: AddressContext["actor"];
  delegatorId?: string;
  taskId?: string;
  generation: number;
  connectionId: string;
  bindingGeneration?: number;
  grantGeneration?: number;
  grantOwner: string | null;
  expiresAt: string | null;
  roles: readonly string[];
  approvals: boolean;
  /** Still subject to the target's own ACL. Inventory never executes a data read. */
  reason: AddressReason;
};

type Access = { auth: AddressAuthority; reason?: undefined } |
  { auth?: undefined; reason: AddressReason; grantGeneration?: number };
type Disposition = Extract<AddressHandlerEvent, { stage: "terminal" }>["disposition"];
type Handler = AddressAdapter<unknown, unknown>;
type Route = { name: string; spec: AddressOperationSpec; handler: Handler };
type Wire = AddressOperationSpec["transport"];

class Refusal extends Error {
  constructor(readonly reason: AddressReason) { super("Access denied."); }
}

const trustedCall = (ctx: AddressContext): AddressContext =>
  Object.freeze({ ...ctx, callId: ctx.callId ?? crypto.randomUUID() });

// The JSON mount accepts only operation inputs. The server owns all authority and trace fields.
const reserved = new Set([
  "actor", "principalId", "companyId", "spaceId", "environment", "sessionId", "connectionId",
  "grantOwnerId", "grantGeneration", "bindingGeneration", "taskId", "delegatedGrants", "taskGrants",
  "serviceGrants", "connectionGrants", "grants", "denies", "mode", "turnId", "runId", "callId",
  "parentRunId", "parentCallId", "transport", "effect", "__proto__", "prototype", "constructor",
]);

/** Server-only registry. Callers get scoped invoke functions, never the registration surface. */
export class AddressGatekeeper {
  readonly #specs = new Map<string, AddressOperationSpec>(Object.entries(ADDRESS_OPERATIONS));
  readonly #handlers = new Map<string, Handler>();
  readonly #tools = new Map<string, string>();
  readonly #options: AddressGatekeeperOptions;
  readonly #now: () => number;
  readonly #issued = new WeakMap<AddressReceipt, { ctx: AddressContext; input: unknown }>();

  constructor(options: AddressGatekeeperOptions) {
    this.#options = Object.freeze({ ...options });
    this.#now = options.now ?? Date.now;
    for (const [name, spec] of this.#specs) if (spec.tool) this.#tools.set(spec.tool.name, name);
  }

  /** An extra API read must be declared explicitly. A new provider inherits no grants. */
  registerRead<I, O>(name: string, provider: string, adapter: AddressAdapter<I, O>) {
    if (!/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*\.read$/.test(name) || name.length > 128
        || !reference(provider) || this.#specs.has(name) || name.startsWith("crm.")) {
      throw new Error("Invalid additional read.");
    }
    const binding = this.#install(name, adapter);
    this.#specs.set(name, { provider, transport: "api", effect: "read", actors: ["human", "agent", "service"] });
    return binding;
  }

  register<I = Record<string, unknown>, O = unknown>(name: AddressOperation, adapter: AddressAdapter<I, O>) {
    if (!Object.hasOwn(ADDRESS_OPERATIONS, name)) throw new Error("Operation is not in the catalog.");
    return this.#install(name, adapter);
  }

  #install<I, O>(name: string, adapter: AddressAdapter<I, O>) {
    if (this.#handlers.has(name) || typeof adapter.authorize !== "function" || typeof adapter.execute !== "function") {
      throw new Error("Invalid or duplicate registration.");
    }
    this.#handlers.set(name, Object.freeze({
      authorize: adapter.authorize.bind(adapter),
      execute: adapter.execute.bind(adapter),
      visible: adapter.visible?.bind(adapter),
    }));
    return Object.freeze({ invoke: (ctx: AddressContext, input: I) => this.invoke<O>(ctx, name, input) });
  }

  #route(name: string): Route | undefined {
    const spec = this.#specs.get(name);
    const handler = this.#handlers.get(name);
    if (spec && handler) return { name, spec, handler };
  }

  async #access(ctx: AddressContext, name: string, spec: AddressOperationSpec): Promise<Access> {
    try {
      if (!validContext(ctx)) return { reason: "invalid_context" };
      const auth = await this.#options.resolve(ctx);
      const denied = identityDenial(ctx, auth, this.#now());
      if (denied || !auth) return { reason: denied ?? "session" };
      const reason = operationDenial(ctx, auth, name, spec);
      if (reason) return { reason, grantGeneration: auth.grantGeneration };
      if (spec.tool && !allowsMcp(ctx, auth, this.#specs, spec.tool.name)) {
        return { reason: "connection_grant", grantGeneration: auth.grantGeneration };
      }
      return { auth: { ...auth } };
    } catch {
      return { reason: "authority_error" };
    }
  }

  /** Central entitlement for a source callback. Does not mint a binding or confer resource access. */
  async permits(ctx: AddressContext, name: string): Promise<boolean> {
    const spec = this.#specs.get(name);
    return !!spec && !!(await this.#access(Object.freeze({ ...ctx }), name, spec)).auth;
  }

  /**
   * An explicit list or search request can be refused before the host knows
   * which resources it needs. Record that refusal on the actual request. A
   * clear preflight grants nothing. The host must still invoke each source.
   * Keep permits() and can() quiet for capability probes and filtering.
   */
  async preflightRead(context: AddressContext, name: AddressOperation) {
    const spec = this.#specs.get(name);
    if (spec?.transport !== "api" || (spec.effect !== "read" && spec.effect !== "discover")) {
      throw new TypeError("Expected a registered API read or discovery operation.");
    }
    const ctx = trustedCall(context);
    if (!this.#route(name)) return this.#deny(ctx, name, "api", "unregistered");
    const access = await this.#access(ctx, name, spec);
    if (!access.auth) return this.#deny(ctx, name, "api", access.reason, "not-reached", access.grantGeneration);
  }

  /** Filter before ranking. Always make a new call through invoke() for the selected operation. */
  async can(ctx: AddressContext, name: string, input: unknown): Promise<boolean> {
    const route = this.#route(name);
    if (!route || (route.spec.tool && !validToolInput(route.spec.tool.name, input))) return false;
    const who = Object.freeze({ ...ctx });
    const { auth } = await this.#access(who, name, route.spec);
    if (!auth || auth.available === false) return false;
    try {
      if (route.handler.visible && await route.handler.visible(who) !== true) return false;
      if (await route.handler.authorize(who, structuredClone(input)) !== true) return false;
      const current = await this.#access(who, name, route.spec);
      return current.auth?.grantGeneration === auth.grantGeneration && current.auth.available !== false;
    } catch {
      return false;
    }
  }

  async #deny(
    ctx: AddressContext, name: string, wire: Wire, reason: AddressReason,
    source: AddressReceipt["source"] = "not-reached", grantGeneration?: number,
    disposition: Disposition = "before-dispatch",
  ): Promise<Extract<AddressResult<never>, { ok: false }>> {
    const receipt = receiptFor(ctx, name, this.#specs.get(name), wire, reason, source, this.#now(),
      grantGeneration ?? ctx.grantGeneration);
    const error = ["authority_error", "source_error", "invalid_result", "cancelled"].includes(reason);
    await this.#record(receipt, disposition, error);
    return { ok: false, error, receipt };
  }

  async #record(receipt: AddressReceipt, disposition: Disposition, error = false) {
    // An audit sink may retain its copy indefinitely. It must never hold the live receipt
    // that indexes ephemeral source arguments for a handoff check.
    try {
      await this.#options.record(Object.freeze({ ...receipt }));
      if (this.#options.observeHandler) {
        const { companyId, spaceId, environment, principalId, actor, callId, turnId, connectionId,
          generation, bindingGeneration, taskId, grantGeneration, operation, transport, decisionId } = receipt;
        this.#options.observeHandler(Object.freeze({
          companyId, spaceId, environment, principalId, actor, callId, turnId, connectionId, generation,
          bindingGeneration, taskId, grantGeneration, operation, transport, decisionId, disposition,
          stage: "terminal", outcome: error ? "error" : receipt.decision === "allow" ? "allowed" : "denied",
          at: new Date(this.#now()).toISOString(),
        }));
      }
    }
    catch { throw new Error("Decision recording failed."); }
  }

  async #dispatch(ctx: AddressContext, name: string, wire: Wire, input: unknown,
                  json = wire === "mcp"): Promise<AddressResult<unknown>> {
    const route = this.#route(name);
    if (!route) return this.#deny(ctx, name, wire, "unregistered");
    const { spec, handler } = route;
    if (spec.transport !== wire) return this.#deny(ctx, name, wire, "unsupported");
    if (spec.tool && !validToolInput(spec.tool.name, input)) return this.#deny(ctx, name, wire, "invalid_input");
    const initial = await this.#access(ctx, name, spec);
    if (!initial.auth) return this.#deny(ctx, name, wire, initial.reason, "not-reached", initial.grantGeneration);
    const generation = initial.auth.grantGeneration;
    let disposition: Disposition = "source";
    const observe = (details: { stage: "checking" | "authorized" | "entered" | "returned" } |
        { stage: "verified"; target?: string; revision: string; readAt: string }) => {
      if (!this.#options.observeHandler) return;
      const { companyId, spaceId, environment, principalId, actor, turnId, connectionId, taskId, bindingGeneration } = ctx;
      this.#options.observeHandler(Object.freeze({
        companyId, spaceId, environment, principalId, actor, turnId, connectionId, taskId, bindingGeneration,
        generation: ctx.generation, grantGeneration: generation, callId: ctx.callId!, operation: name,
        transport: wire, at: new Date(this.#now()).toISOString(), ...details,
      }));
    };
    let source: AddressReceipt["source"] = "not-reached";
    const recheck = async () => {
      const access = await this.#access(ctx, name, spec);
      if (!access.auth) throw new Refusal(access.reason);
      if (access.auth.grantGeneration !== generation) throw new Refusal("stale_grant");
    };
    const authorize = async () => {
      observe({ stage: "checking" });
      if (await handler.authorize(ctx, structuredClone(input)) !== true) throw new AddressSourceDenied();
      source = "allow";
      observe({ stage: "authorized" });
    };
    const assertCurrent = async () => { await recheck(); await authorize(); await recheck(); };
    let result: AddressSourceResult<unknown>;
    let readAt: number;
    try {
      await authorize();
      await recheck();
      const args = structuredClone(input);
      observe({ stage: "entered" });
      disposition = "handler";
      result = await handler.execute(ctx, args, Object.freeze({
        operation: name, callId: ctx.callId!, assertCurrent,
      }));
      readAt = this.#now();
      disposition = "after-return";
      observe({ stage: "returned" });
      if (!result || result.value === undefined || !revision(result.revision)
          || (result.targetId !== undefined && !reference(result.targetId))) throw new Refusal("invalid_result");
      if (json) {
        try { result = { ...result, value: wireValue(result.value, wire === "mcp") }; }
        catch { throw new Refusal("invalid_result"); }
      }
      await assertCurrent();
      if (this.#options.authorizeObservation) {
        // Private per-person disclosure. Another viewer must re-run with their own connection.
        const fragments = [
          { name: "tenant", id: ctx.companyId }, { name: "workspace", id: ctx.spaceId },
          { name: "principal", id: ctx.principalId }, { name: "connection", id: ctx.connectionId },
          { name: "operation", id: name },
        ];
        if (result.targetId) fragments.push({ name: "resource", id: result.targetId });
        await this.#options.authorizeObservation(ctx, {
          title: name, description: spec.provider, containsRestrictedData: true,
          subresources: [formatSubresourceId({ fragments })],
        });
        await assertCurrent();
      }
      observe({ stage: "verified", revision: String(result.revision), target: result.targetId,
        readAt: new Date(readAt).toISOString() });
    } catch (cause) {
      if (cause instanceof Refusal) return this.#deny(ctx, name, wire, cause.reason, source, generation, disposition);
      if (cause instanceof AddressSourceDenied) return this.#deny(ctx, name, wire, "source_veto", "deny", generation, disposition);
      return this.#deny(ctx, name, wire, "source_error", "error", generation, disposition);
    }
    const receipt = receiptFor(ctx, name, spec, wire, "permitted", "allow", this.#now(),
      generation, String(result.revision), result.targetId, readAt);
    await this.#record(receipt, disposition);
    this.#issued.set(receipt, { ctx, input });
    return { ok: true, value: result.value, receipt };
  }

  #mcp(ctx: AddressContext): AddressMcp {
    return {
      list: async () => {
        const tools = [];
        for (const [tool, name] of this.#tools) {
          const route = this.#route(name);
          if (!route?.spec.tool) continue;
          const { auth } = await this.#access(ctx, name, route.spec);
          if (!auth || auth.available === false || !allowsMcp(ctx, auth, this.#specs, tool)) continue;
          if (route.handler.visible) {
            try {
              if (await route.handler.visible(ctx) !== true) continue;
            } catch { continue; }
            const fresh = await this.#access(ctx, name, route.spec);
            if (!fresh.auth || fresh.auth.available === false || fresh.auth.grantGeneration !== auth.grantGeneration) continue;
          }
          tools.push(route.spec.tool);
        }
        return tools;
      },
      call: (tool, input) => this.#dispatch(ctx, this.#tools.get(tool) ?? "", "mcp", input),
    };
  }

  /** Native server API. The CRM branch uses the MCP wire handler, never the API dispatcher. */
  async invoke<T = unknown>(context: AddressContext, name: string, input: unknown): Promise<AddressResult<T>> {
    const ctx = trustedCall(context);
    const tool = this.#specs.get(name)?.tool;
    let args: unknown;
    try { args = structuredClone(input); }
    catch { return this.#deny(ctx, name, tool ? "mcp" : "api", "invalid_input"); }
    if (tool && !validToolInput(tool.name, args)) return this.#deny(ctx, name, "mcp", "invalid_input");
    const result = tool ? await invokeAddressMcp(ctx, tool.name, args, this.#mcp(ctx))
      : await this.#dispatch(ctx, name, "api", args);
    return result as AddressResult<T>;
  }

  /** Bridge for a trusted host mounting an authenticated, stateless /mcp endpoint. */
  async handleMcp(context: AddressContext, request: Request): Promise<Response> {
    const ctx = trustedCall(context);
    return handleAddressMcp(ctx, request, this.#mcp(ctx));
  }

  /** Explicit JSON API mount. Unknown routes, MCP aliases and caller-selected scope are refused. */
  async handleApi(context: AddressContext, request: Request): Promise<Response> {
    const ctx = trustedCall(context);
    const url = new URL(request.url);
    const match = /^\/api\/address\/operations\/([a-z][a-z0-9.-]{0,127})$/.exec(url.pathname);
    if (!match || url.search) return new Response(null, { status: 404 });
    const body = await requestBody(request, ctx);
    if (body instanceof Response) return body;
    if (!isObject(body.data)) return new Response(null, { status: 400 });
    const name = match[1]!;
    const result = Object.keys(body.data).some(key => reserved.has(key))
      ? await this.#deny(ctx, name, "api", "invalid_input")
      : await this.#dispatch(ctx, name, "api", body.data, true);
    const headers = { "cache-control": "no-store" };
    if (!result.ok) return new Response(null, { status: result.error ? 503 : 403, headers });
    return Response.json({ value: result.value, decisionId: result.receipt.decisionId }, { headers });
  }

  /** Never trust a reconstructed receipt or use an old success to grant access to a cached value. */
  async current(ctx: AddressContext, receipt: AddressReceipt): Promise<boolean> {
    const issued = this.#issued.get(receipt);
    if (!issued || !validContext(ctx) || !sameScope(ctx, issued.ctx) || ctx.principalId !== issued.ctx.principalId
        || ctx.actor !== issued.ctx.actor || ctx.sessionId !== issued.ctx.sessionId
        || ctx.connectionId !== issued.ctx.connectionId || ctx.generation !== issued.ctx.generation
        || ctx.bindingGeneration !== issued.ctx.bindingGeneration || ctx.taskId !== issued.ctx.taskId
        || (ctx.mode ?? "interactive") !== (issued.ctx.mode ?? "interactive")
        || ctx.turnId !== issued.ctx.turnId
        || (ctx.grantGeneration !== undefined && ctx.grantGeneration !== receipt.grantGeneration)
        || (ctx.runId !== undefined && issued.ctx.runId !== undefined && ctx.runId !== issued.ctx.runId)) return false;
    const route = this.#route(receipt.operation);
    if (!route) return false;
    const live = async () => {
      const fresh = await this.#access(issued.ctx, route.name, route.spec);
      return !!fresh.auth && fresh.auth.grantGeneration === receipt.grantGeneration;
    };
    try {
      return await live() && await route.handler.authorize(issued.ctx, structuredClone(issued.input)) === true
        && await live();
    } catch { return false; }
  }

  /** Authorized server diagnostics, scoped to the reviewer's company, Space and environment. */
  async inventory(context: AddressContext, subjects: readonly AddressContext[] = [context]): Promise<AddressInventoryRow[]> {
    const ctx = Object.freeze({ ...context });
    const reviewer = await this.#options.resolve(ctx);
    if (identityDenial(ctx, reviewer, this.#now()) || ctx.actor !== "human" || reviewer?.reviewer !== true) {
      throw new Error("Inventory denied.");
    }
    const generation = reviewer.grantGeneration;
    const rows: AddressInventoryRow[] = [];
    for (const subject of subjects) {
      const who = Object.freeze({ ...subject });
      if (!sameScope(ctx, who) || !validContext(who)) throw new Error("Inventory denied.");
      const auth = await this.#options.resolve(who);
      const denied = identityDenial(who, auth, this.#now());
      const attested = auth && ["expired", "revoked", "stale_grant", "stale_binding", "task", undefined].includes(denied)
        && auth.connectionId === who.connectionId && auth.generation === who.generation && reference(auth.grantOwnerId)
        && auth.grantOwnerId === who.principalId;
      for (const [operation, spec] of this.#specs) {
        const enabled = this.#handlers.has(operation);
        const reason = denied ?? (!enabled || !auth ? "unregistered" :
          operationDenial(who, auth, operation, spec) ?? "permitted");
        rows.push({
          provider: spec.provider, transport: spec.transport, operation, effect: spec.effect, tool: spec.tool?.name,
          enabled, ...(!enabled && { disabledReason: "missing_adapter" }),
          available: enabled && !denied && auth?.available !== false, reason,
          companyId: who.companyId, spaceId: who.spaceId, environment: who.environment,
          principalId: who.principalId, actor: who.actor, taskId: who.taskId, generation: who.generation,
          ...(who.actor === "agent" && { delegatorId: who.principalId }),
          connectionId: who.connectionId, bindingGeneration: who.bindingGeneration,
          grantGeneration: denied ? undefined : auth?.grantGeneration,
          grantOwner: attested ? auth.grantOwnerId : null, expiresAt: attested ? auth.expiresAt : null,
          approvals: spec.effect === "approve" || operation === "knowledge.publish",
          roles: reason === "permitted" ? [...new Set([who.actor, ...(auth?.roles ?? []).filter(reference)])] : [],
        });
      }
    }
    const latest = await this.#options.resolve(ctx);
    if (identityDenial(ctx, latest, this.#now()) || latest?.reviewer !== true || latest.grantGeneration !== generation) {
      throw new Error("Inventory denied.");
    }
    return rows;
  }

  /** One row per connection and registered effect, including disabled operations. */
  async registry(context: AddressContext, subjects: readonly AddressContext[] = [context]): Promise<AddressRegistry> {
    const ctx = Object.freeze({ ...context });
    return registryFor(ctx, await this.inventory(ctx, subjects), this.#now());
  }

  async reconcile(context: AddressContext, subjects: readonly AddressContext[],
                  observed: readonly AddressObservedCall[], decisions: readonly AddressReceipt[]) {
    return compareTraffic(await this.registry(context, subjects), observed, decisions);
  }
}

export function createAddressGatekeeper(options: AddressGatekeeperOptions): AddressGatekeeper {
  return new AddressGatekeeper(options);
}
