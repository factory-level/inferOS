// InferEval operational capture (FAC-451): the Workshop's one binding of the portable capture core,
// `@inferlab/infereval-capture`, so an agent run is measured exactly as InferOps measures it. See
// docs/infereval-capture-binding.md for the inventory of sites and how each maps here.
//
// Off by default and fail-closed throughout. Nothing is installed unless the deployment sets
// INFEREVAL_CAPTURE and provides a sink. A run then records only when (1) its chat's bindings name
// exactly one verified InferOps company and Space (`GatekeeperCaptureScope`), (2) the collector's
// allowlist admits that scope, and (3) the provider's policy, read through the connection's own
// account (`GatekeeperUser.readCapturePolicy`), answers something other than `off`. Each of those
// failing leaves capture off and the business operation untouched: evidence never changes a result.

import { type AssistantMessage, calculateCost, type Context, type Message, type Model, type ModelCostRates,
  type Usage } from "@earendil-works/pi-ai";
import { exports, RpcTarget } from "cloudflare:workers";
import { validateRpc } from "capnweb-validate";
import {
  type Capture,
  type CaptureCollectorConfig,
  type CaptureAttempt,
  type CaptureRun,
  type ModelCompletion,
  createCapture,
  createCaptureCollector,
  remotePolicy,
} from "@inferlab/infereval-capture";
import type { PriceReceipt } from "@inferlab/infereval-capture/shared";
import type { GatekeeperCaptureScope, ObservationOrigin } from "@gadgets/workshop-shared/gatekeeper";
import { z } from "zod";
import type { LanguageModelBinding } from "./ai-model-binding";
import type { LanguageModelBindingImpl, ModelHandle } from "./ai-models";
import { spoolSink } from "./infereval-spool";
import { createWorkshopLogger } from "./observability";

const logger = createWorkshopLogger("workshop.infereval-capture");

/** A prepared capture source: who a run is attributed to and under which policy. */
export type CaptureSource = Awaited<ReturnType<Capture["source"]>>;

/** The app and runtime every Workshop source names. */
export const CAPTURE_APP = "inferos";
export const CAPTURE_RUNTIME = "workshop";

const id = z.string().min(1).max(512);

// The deployment's collector configuration: operator config, never a request field. Its scope
// allowlist only narrows what may be captured; it grants nothing.
const CollectorConfigSchema = z.object({
  enabled: z.literal(true),
  payload: z.enum(["metadata", "filtered"]),
  revision: id,
  retention_hours: z.number().int().positive().max(24 * 90),
  max_bytes: z.number().int().positive(),
  max_event_bytes: z.number().int().positive(),
  max_queue: z.number().int().positive().max(1024),
  scopes: z.array(z.object({app: z.literal(CAPTURE_APP), company_id: id, space_id: id}).strict()),
}).strict();

/** Parses INFEREVAL_CAPTURE; undefined (capture off) when it is unset or invalid. */
export function parseCaptureConfig(raw: string | undefined): CaptureCollectorConfig | undefined {
  if (!raw?.trim()) return undefined;
  try {
    let parsed = CollectorConfigSchema.safeParse(JSON.parse(raw));
    if (parsed.success) return parsed.data;
  } catch {
    // Reported below, like a schema failure.
  }
  logger.error("INFEREVAL_CAPTURE is invalid; capture stays off", {
    event: "infereval.config.invalid",
  });
  return undefined;
}

/**
 * Who a run's policy is read through: the person and account behind one of its verified
 * connections. The read uses that account's own credential.
 */
export type CapturePolicyAccount = {userId: string; accountId: number};

/** A run's capture scope, resolved from its verified connections (see `resolveRunScope`). */
export type RunCaptureScope = {
  companyId: string;
  spaceId: string;
  principalId?: string;
  policyAccount: CapturePolicyAccount;
};

/** One verified connection a run can use: its scope and the account that made it. */
export type ScopedConnection = {
  captureScope: GatekeeperCaptureScope;
  connectedBy: CapturePolicyAccount;
};

/**
 * The single company and Space among a run's verified connections, or undefined when there is
 * none or more than one (then nothing is captured: a run is never attributed by guesswork). The
 * principal is the one a connection made by the run's own initiator reports; without one (or for a
 * run no person started), none.
 */
export function resolveRunScope(connections: readonly ScopedConnection[],
    initiatorUserId: string | undefined)
    : RunCaptureScope | undefined {
  let spaces = new Set(connections.map(({captureScope: {companyId, spaceId}}) =>
      JSON.stringify([companyId, spaceId])));
  if (spaces.size !== 1) return undefined;
  let own = initiatorUserId === undefined ? undefined : connections.find(connection =>
      connection.connectedBy.userId === initiatorUserId && connection.captureScope.principalId);
  let chosen = own ?? connections[0]!;
  return {
    companyId: chosen.captureScope.companyId,
    spaceId: chosen.captureScope.spaceId,
    ...(own ? {principalId: own.captureScope.principalId} : {}),
    policyAccount: chosen.connectedBy,
  };
}

/** The scope the core reads policy under: its BasisAuth fields plus the read itself. */
export type WorkshopPolicyScope = {
  tenantId: string;
  spaceId: string;
  principal?: {id: string};
  readPolicy(app: string): Promise<{status: number; body: string}>;
};

/** Builds the scope the core takes from a run's resolved scope and its policy relay. */
export function policyScope(scope: RunCaptureScope,
    read: (account: CapturePolicyAccount, app: string, spaceId: string)
        => Promise<{status: number; body: string}>): WorkshopPolicyScope {
  return {
    tenantId: scope.companyId,
    spaceId: scope.spaceId,
    ...(scope.principalId ? {principal: {id: scope.principalId}} : {}),
    readPolicy: app => read(scope.policyAccount, app, scope.spaceId),
  };
}

/**
 * Where capture policy answers are cached in the BLUEPRINTS KV, beside the admin configuration and
 * reserved like it (`isReservedBlueprintKey`), so a warm read is one KV get and fits the core's
 * deadline. Only well-formed 200 answers are cached; failures never are, so a fixed provider is
 * seen as soon as the core's own cache lapses.
 */
export const CAPTURE_POLICY_KEY_PREFIX = ".infereval-policy/";
const POLICY_KV_TTL_SECONDS = 60;

function policyKey(scope: WorkshopPolicyScope, app: string): string {
  return `${CAPTURE_POLICY_KEY_PREFIX}${encodeURIComponent(scope.tenantId)}/` +
      `${encodeURIComponent(scope.spaceId)}/${app}`;
}

const PolicyAnswerSchema = z.object({mode: z.enum(["off", "metadata", "filtered"]), revision: id});

/**
 * The PolicyPort: the package's `remotePolicy` (its cache, deadline, capacity and fail-closed
 * answers are canonical) over the connection's `readCapturePolicy` relay, behind a KV cache.
 */
export function workshopPolicy(kv: KVNamespace) {
  return remotePolicy<WorkshopPolicyScope>({
    key: (scope, app) => policyKey(scope, app),
    async fetch(scope, app) {
      let key = policyKey(scope, app);
      let cached = await kv.get(key);
      if (cached !== null) return new Response(cached, {status: 200});
      let {status, body} = await scope.readPolicy(app);
      if (status === 200 && PolicyAnswerSchema.safeParse(safeJson(body)).success) {
        await kv.put(key, body, {expirationTtl: POLICY_KV_TTL_SECONDS});
      }
      return new Response(body, {status});
    },
  });
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}


// One instance per isolate: every Durable Object and request in it shares the collector and the
// policy guard, which bound the isolate's capture work as a whole. `null` once installation found
// capture off, so the configuration is parsed once.
let installed: Capture | null | undefined;

/**
 * The Workshop's capture instance, installed on first use from `env` (the Worker's composition
 * root: there is no process start). Undefined when capture is off.
 */
export function workshopCapture(env: Cloudflare.Env): Capture | undefined {
  if (installed === undefined) installed = install(env);
  return installed ?? undefined;
}

function install(env: Cloudflare.Env): Capture | null {
  let config = parseCaptureConfig(env.INFEREVAL_CAPTURE);
  if (!config) return null;
  // The deployment's own spool (infereval-spool.ts): evidence stays in its account.
  let sink = spoolSink(exports.InferEvalSpoolDurableObject, config);
  return createCapture<WorkshopPolicyScope>({
    app: CAPTURE_APP,
    runtime: CAPTURE_RUNTIME,
    collector: createCaptureCollector(config, sink),
    policy: workshopPolicy(env.BLUEPRINTS),
  });
}

/** Tests only: installs `capture` as the isolate's instance (undefined resets to the env's). */
export function setWorkshopCaptureForTests(capture: Capture | undefined): void {
  installed = capture;
}

/**
 * One agent turn's open capture: the run, and the tool call that is executing, so an action the
 * call submits names the call that made it.
 */
export type TurnCapture = {
  run: CaptureRun;
  scope: RunCaptureScope;
  currentCallId?: string;
};

/**
 * The agent turn and call a request another workspace serves came from (an Operate agent's console
 * command, a personal workflow's step): a link for its evidence, never authority, and never its
 * scope, which the serving workspace resolves from its own verified connections.
 */
export type CaptureOriginLink = {runId: string; callId?: string};

/** What an action submitted during a turn records, so its later decision joins the same run. */
export type ActionCaptureOrigin = {
  runId: string;
  episodeId: string;
  callId?: string;
  scope: RunCaptureScope;
};

// The input a model request adds since the model last answered: the user's message or the tool
// results it is answering. Earlier messages were recorded by the requests that saw them first.
function newInput(messages: readonly Message[]): unknown[] {
  let start = messages.findLastIndex(message => message.role === "assistant") + 1;
  return messages.slice(start).filter(message => message.role !== ("system" as string))
      .map(message => {
        if (message.role === "user") {
          return {role: "user", content: typeof message.content === "string"
              ? message.content
              : message.content.map(part => part.type === "text" ? part.text : `[${part.type}]`).join("")};
        }
        if (message.role === "toolResult") {
          return {role: "tool", call_id: message.toolCallId, name: message.toolName,
                  is_error: message.isError,
                  content: message.content.map(part => part.type === "text" ? part.text : `[${part.type}]`)
                      .join("")};
        }
        return {role: message.role};
      });
}

/** The observable output of one assistant message: its text and the tool calls it made. */
export function assistantOutput(message: AssistantMessage) {
  return {
    text: message.content.filter(block => block.type === "text").map(block => block.text).join(""),
    tool_calls: message.content.flatMap(block => block.type === "toolCall"
        ? [{call_id: block.id, name: block.name, arguments: block.arguments}]
        : []),
  };
}

function modelFailure(message: AssistantMessage): Error {
  // Only the name reaches evidence: provider error text can quote the request back.
  let error = new Error("model request failed");
  error.name = message.stopReason === "aborted" ? "AbortError" : "ModelError";
  return error;
}

const unpriced = (rates: ModelCostRates) =>
  !rates.input && !rates.output && !rates.cacheRead && !rates.cacheWrite;

/**
 * The price receipt of one answered request, from pi's own pricing (its catalog rates, which pi
 * applies to the provider's reported usage): an SDK estimate, billed. A ChatGPT plan call is never
 * spend: its amount is null, with pi's API-rate estimate beside it when the catalog knows the
 * model. A model pi has no rates for (Ollama, an uncatalogued id) has no price.
 */
export function piPrice(handle: ModelHandle, model: Model<any>, message: AssistantMessage): PriceReceipt {
  let pricing_signature = `pi-ai/${message.provider}/${message.model}`;
  if (handle.planBilling) {
    let rates = handle.planBilling.rates;
    if (!rates || unpriced(rates)) return {amount_usd: null, source: "unavailable", billing: "plan_estimate"};
    let usage: Usage = {...message.usage, cost: {...message.usage.cost}};
    let estimate = calculateCost({...model, cost: rates}, usage).total;
    return {amount_usd: null, source: "sdk_estimate", billing: "plan_estimate", estimate_usd: estimate, pricing_signature};
  }
  if (unpriced(model.cost)) return {amount_usd: null, source: "unavailable"};
  return {amount_usd: message.usage.cost.total, source: "sdk_estimate", billing: "billed", pricing_signature};
}


/**
 * What one answered pi request measured, as the package records it: its output, usage, finish
 * reason, the model that answered and pi's price (`piPrice`).
 */
export function piCompletion(handle: ModelHandle, model: Model<any>, message: AssistantMessage): ModelCompletion {
  return {
    output: assistantOutput(message),
    usage: message.usage,
    finish_reason: message.stopReason,
    answered: {provider: message.provider, model: message.model},
    price: piPrice(handle, model, message),
  };
}

/**
 * Wraps a handle's `stream` so each request it makes is recorded on `run` as one model call. The
 * wrapper inherits the handle (so `lastResponse` and `planError`, which the handle sets on itself,
 * read through), and observes `result()` without consuming the stream the caller reads.
 */
// What a model request records: never the system prompt itself, only its size.
function modelRequest(model: {id: string, provider: string}, context: Context, purpose?: string) {
  return {
    model: model.id,
    provider: model.provider,
    ...(purpose ? {purpose} : {}),
    ...(context.systemPrompt !== undefined ? {system_prompt_chars: context.systemPrompt.length} : {}),
    message_count: context.messages.length,
    input: newInput(context.messages),
  };
}

/**
 * A one-shot product helper's model handle (a title, a binding name): each request it makes is its
 * own canonical model epoch under `source` (`Capture.model`). The request itself is unchanged, and
 * a capture failure never fails it.
 */
export function oneShotHandle(handle: ModelHandle, capture: Capture, source: CaptureSource,
    purpose: string): ModelHandle {
  if (!capture.allowed(source) || source.capture_policy?.mode === "off") return handle;
  let wrapped: ModelHandle = Object.create(handle);
  wrapped.stream = (model, context: Context, options) => {
    let stream = handle.stream(model, context, options);
    void capture.model(source, "chat", () => modelRequest(model, context, purpose), async () => {
      let message = await stream.result();
      if (message.stopReason === "error" || message.stopReason === "aborted") throw modelFailure(message);
      return message;
    }, {
      requested: {provider: model.provider, model: model.id},
      completion: message => piCompletion(handle, model, message),
    }).catch(() => {});
    return stream;
  };
  return wrapped;
}

/**
 * A gadget's AI model binding (`LanguageModelBinding`), each `run` observed as one canonical model
 * epoch under the source `sourceFor` resolves for its caller, when it resolves one, with the model
 * session's own measurement (`runMeasured`: models, usage and pi's price). The gadget still sees
 * only the text. A capture failure never fails the call.
 */
@validateRpc()
export class CapturedModelBinding extends RpcTarget implements LanguageModelBinding {
  constructor(private inner: Pick<LanguageModelBindingImpl, "run" | "runMeasured">,
      private model: {id: string, provider: string},
      private sourceFor: () => Promise<{capture: Capture, source: CaptureSource} | undefined>) {
    super();
  }

  [Symbol.dispose](): void {
    (this.inner as Partial<Disposable>)[Symbol.dispose]?.();
  }

  async run(options: {prompt: string, systemPrompt?: string}): Promise<string> {
    let observed = await this.sourceFor().catch(() => undefined);
    if (!observed) return await this.inner.run(options);
    let context: Context = {
      ...(options.systemPrompt !== undefined ? {systemPrompt: options.systemPrompt} : {}),
      messages: [{role: "user", content: options.prompt, timestamp: Date.now()}],
    };
    return await observed.capture.model(observed.source, "chat",
        () => modelRequest(this.model, context, "gadget-binding"),
        () => this.inner.runMeasured(options),
        {requested: {provider: this.model.provider, model: this.model.id}, completion: measured => measured.completion})
        .then(measured => measured.text);
  }
}

/**
 * Runs `invoke` as one worker attempt (a hook firing, a workflow run): `native.event` `started`,
 * then exactly one terminal, `statusOf` its result (default `completed`) or `failed`, and the seal.
 * Without an attempt it only invokes. The result is `invoke`'s own; capture never changes it.
 */
export async function inAttempt<T>(attempt: CaptureAttempt | undefined, started: Record<string, unknown>,
    invoke: () => Promise<T>, statusOf: (result: T) => string = () => "completed"): Promise<T> {
  if (!attempt) return await invoke();
  attempt.emit("native.event", started);
  try {
    let result = await invoke();
    attempt.finish(statusOf(result));
    return result;
  } catch (error) {
    attempt.fail(error, "failed");
    throw error;
  } finally {
    attempt.seal();
  }
}

export function capturedHandle(handle: ModelHandle, run: CaptureRun,
    operation: "agent-step" | "chat", purpose?: string): ModelHandle {
  if (!run.recording) return handle;
  let wrapped: ModelHandle = Object.create(handle);
  wrapped.stream = (model, context: Context, options) => {
    let observation = run.model(operation, modelRequest(model, context, purpose),
        {requested: {provider: model.provider, model: model.id}});
    let stream = handle.stream(model, context, options);
    void stream.result().then(message => {
      if (message.stopReason === "error" || message.stopReason === "aborted") {
        observation.failed(modelFailure(message));
      } else {
        observation.completed(piCompletion(handle, model, message));
      }
    }, error => observation.failed(error));
    return stream;
  };
  return wrapped;
}

/** A connection's stored capture claim, when its gatekeeper verified one. */
export function scopedConnection(captureScope: GatekeeperCaptureScope | undefined, userId: string,
    accountId: number): ScopedConnection | undefined {
  return captureScope ? {captureScope, connectedBy: {userId, accountId}} : undefined;
}

const ORIGIN_LABEL = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * An observation's relayed origin, when both labels are well formed. They are a client's own ids,
 * relayed by gadget code, so they only ever join evidence: anything else is dropped.
 */
export function originLabels(origin: ObservationOrigin | undefined): ObservationOrigin | undefined {
  return origin && ORIGIN_LABEL.test(origin.runId) && ORIGIN_LABEL.test(origin.callId)
      ? {runId: origin.runId, callId: origin.callId} : undefined;
}
