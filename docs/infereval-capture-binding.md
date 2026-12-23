# InferEval capture binding for InferOS

Status: binding plan (FAC-451 follow-up, phase 1), with the coordinator's decisions of
2026-12-17 on the sink, the policy and the Space mapping. Phase 2 is under way: see
[Phase 2 status](#phase-2-status) for what is implemented, against the published package
`@factory-level/infereval-capture@0.1.0`; [InferOS platform baseline](architecture/platform-pillars.md#infereval-capture)
describes the implementation.
It maps every place an InferOS agent calls a model, runs a tool or waits on an approval onto
the portable capture package `@inferlab/infereval-capture`. Its source is
`lib/ts/infereval-capture` on inferops branch `calv-io-n/infereval-capture-adapter`, and
its contract is in inferops `docs/agent/architecture/infereval-collection.md`. Line numbers
below are from `main` at `f761ca63`.

The aim is that the same workload is measured the same way in InferOS as in InferOps. The
package gives one `CapturePort` per app (`createCaptureAdapter({ app: 'inferos', runtime })`)
and two ports: PolicyPort, bound with `configureCapturePolicy`, and SinkPort, a `CaptureSink`
behind `createCaptureCollector`, installed with `configureOperationalCollection`.

## What exists today

InferOS has no InferEval capture and no `operational-event.v1` producer. What measures agent
runs today:

| Mechanism | Where | What it records | Relation to capture |
| --- | --- | --- | --- |
| Workers trace spans | `packages/workshop-backend/src/agent-tracing.ts` | `invoke_agent` per turn, `chat` per model request, `execute_tool` per tool call, `tool_approval` on requested, approved and denied. Token counts only; never prompts, responses or tool data. | Kept. It feeds Cloudflare's Agents dashboard, not InferEval. Its four hook points are the capture chokepoints too (below). |
| Logger and metrics | `@gadgets/observability` | Lifecycle logs, `METRICS` usage rows | Kept. Not evidence. |
| Chat transcript | Overseer chat storage (`commitAgentStep`) | Messages, tool calls, change rows, usage and cost | Kept. It is product state, not capture. |
| Offline eval harness | `packages/workshop-evals` (`transcript.ts`, `trajectory-markdown.ts`) | Converts Workshop chat history to `vitest-evals` trajectories after a run | Not deleted in phase 2: it scores eval tasks and reads stored history, not live runs. It can later read captured events instead. |

So phase 2 deletes no capture code, because there is none. The "bespoke" code to remove is
whatever ad hoc logging phase 2 would otherwise add. The trace spans stay because they serve
a different consumer.

## Runtimes

- **Workers** (`workshop-backend`: the `Overseer` Durable Object per workspace, the `User`
  DO, the `/api` entry, gadget and run-scoped loader workers). Every model call and every
  agent tool call runs here.
- **Workers** (gatekeepers: `packages/gatekeeper-*`, `custom-gatekeepers/gatekeeper-*`).
  They carry out observations and actions, but the Overseer authorizes and decides each one.
- **Bun** (`assistant-plugins/openai`, local only and off by default). The ChatGPT plan
  companion is a transport: `responses.ts` `PlanUsageResponsesClient` streams the same
  Responses request the Workshop's model handle builds. It is not an agent.
- **Node**: tests and `workshop-evals` only. No production agent runs on Node.

## Inventory

### Model calls

Every model request goes through one function: the `stream` of the `ModelHandle` that
`makeHandle` builds in `packages/workshop-backend/src/ai-models.ts` (`traceChat` at :398).
This includes requests on the ChatGPT plan route, which `streamFn` forwards to the Bun
companion through `openai-plugin.ts` `openAiBridgeRequest`. The callers:

| # | Site | Function | Kind |
| --- | --- | --- | --- |
| M1 | `agent.ts` `runAgentPass` (pi agent loop, `turn_start`/`turn_end`) | each step's streamed chat request | agent turn |
| M2 | `agent.ts:3255` | compaction summary (`completeText`) | inside an agent turn |
| M3 | `overseer.ts:10945` `generateBindingName` | quick-model one-shot | product helper |
| M4 | `overseer.ts:11780` `generateThreadTitle` | one-shot | product helper |
| M5 | `overseer.ts:11830` `generateGadgetTitle` | one-shot | product helper |
| M6 | `ai-models.ts` `LanguageModelBindingImpl.run` (:815) | `env.<AI model binding>.run()` from gadget code | gadget model call |
| M7 | `assistant-plugins/openai/src/responses.ts` `PlanUsageResponsesClient` (Bun) | wire transport for M1–M6 on the plan route | transport only |

### Agent runs, turns and tool calls

| # | Site | Function | Notes |
| --- | --- | --- | --- |
| R1 | `overseer.ts:10295` `#runAgentTurnWithContext`, wrapped in `traceAgentTurn` (:10318), calling `runAgent` (`agent.ts:1659`) | one agent turn of a chat | Includes user turns, callback-initiated turns (`callbackInitiated`), spawned and delegate agents (`spawnAgent` :16324, `spawnCallableAgent` :16373) and the Operate agent, whose chat lives in the person's Operate session workspace. |
| R2 | `overseer.ts:3218` `#resumeAgent` | a turn restarted after the DO restarted, or resumed after an awaited decision | A new producer epoch of the same run. |
| T1 | `agent.ts:3341` tool table; `traceTool` at :4395 | every tool the model may call: `executeCode` (:4015), file, canvas, gadget, worktree, binding and connection tools | `catalog.offered` comes from this table. |
| T2 | `agent.ts:4475` `tool_execution_end` with `traceRejectedToolCall` | a call pi rejected before running: bad arguments or an unknown tool | |
| T3 | `executeCode` env, gatekeeper sessions (`overseer.ts:5062`) | the agent's code calling gatekeeper bindings (`getSession`, `getAgentCatalog`) | These are nested calls inside T1's `executeCode`. |

### Observations, actions and approvals (the Overseer is the chokepoint)

Gatekeepers (MCP `tools.ts`, `gatekeeper-cloudflare`'s `#observe`, `gatekeeper-inferops`,
and the others) never decide on their own. They call the Overseer, which records:

| # | Site | Function | Event |
| --- | --- | --- | --- |
| A1 | `overseer.ts:8482` `authorizeObservation` | a read recorded as an observation | authorized read |
| A2 | `overseer.ts:8772` `submitAction` and the queue path around :8940 | an action queued, with `traceAgentActionApproval(record, "requested")` when no auto-approval rule applies | proposal plus approval request |
| A3 | `overseer.ts:7015`/`:7221` `applyPendingAction` (`traceAgentActionApproval` "approved" :7427) | a person or an auto-approval rule (`AutoApprovalDrainer`) approves, then applies | decision plus commit or unknown outcome |
| A4 | `overseer.ts:7050` `rejectPendingAction` (`"denied"` :19045) | rejection | decision: denied |
| A5 | gatekeeper `revertAction` | undo of an applied action | undo |
| A6 | `overseer.ts:15010` `#requestConsoleCommand` | a command the Operate agent asked for on a person's behalf (`from: "operateAgent"`), always decided by hand | proposal plus approval |
| A7 | `operate-agui-approval.ts` `handleOperateApproval` | the AG-UI decision endpoint for A6 | decision |

### Runs that are not agent turns

These are executions with gatekeeper effects but no model call of their own. A gadget that
calls `env.<AI model binding>` inside one of them reaches M6.

| # | Site | Function |
| --- | --- | --- |
| H1 | `overseer.ts:16194` `startHook` | a hook firing: gatekeeper event, schedule or request |
| H2 | `packages/gatekeeper-scheduler/src/schedule-driver.ts:293` `alarm` | scheduled task delivery into H1 |
| H3 | `overseer.ts:7737` `runAssignedDelivery`, `:7772` `runQueuedWorkflowRuns` (`system-run.ts`) | an admitted, assigned workflow run as a service account (`from: "systemRun"`) |
| H4 | `overseer.ts:14424` `#runApprovedPersonalWorkflow` | an approved personal workflow run |
| H5 | `overseer.ts:15448` `forgeRestoreStubForBinding` | a restored callback stub |
| H6 | `overseer.ts:3089` `runAlarmTasks` | the alarm that advances runs, delegates and reports |

## Mapping to the adapter

One port for the whole Workshop: `inferosCapture = createCaptureAdapter({ app: 'inferos',
runtime: 'workshop' })`, in a new `packages/workshop-backend/src/infereval-capture.ts`. Call
sites name an entrypoint, never an app. The entrypoint names follow the inferops table
("Overseer/Gadget/Blueprint/Gatekeeper/Hook/restore/scheduled").

| Site | Adapter call | Events |
| --- | --- | --- |
| R1 | `source(scope, 'overseer.agent.turn', native)`, then `run(source, runId)` once per turn | `input.prepared` (the user message), `context.prepared` (system prompt digest, bindings), `catalog.offered` (T1's tool names and schemas), then per-step events, `run.terminal`, `capture.seal` |
| R2 | `run(source, runId)` again: a new epoch of the same run | `run.resumed` first. Seal the old epoch with `run.terminal` `interrupted` or `paused` if it was still open. |
| M1 | inside R1's session: `emit('model.request')` before the stream, `emit('model.response')` at `stream.result()` | Not `port.model()`: see gap 1. The correlation is `model_request_id` plus `step_id` = pi turn index. |
| M2 | the same as M1, operation `compaction` | |
| M3–M5 | `port.model(source, 'classification', request, invoke)` with source `overseer.helper.<name>` | Its own short epoch. They are product helpers, not agent work, so they are listed as optional. |
| M6 | `port.model(source, ...)` with source `gadget.model-binding`. When a run is open (H1–H4, or R1 through `executeCode`), it carries `parent_call_id`. | Its own epoch, linked by native ids: `gadget_id`, and `hook_id`/`delivery_id` when present. |
| M7 | none | Captured on the Workers side as M1–M6. Capturing in Bun too would count every call twice. |
| T1 | inside R1's session: `tool.requested` (the `tool_execution_start` arguments), `tool.dispatched` (when `execute` starts, the same point as `executed.add`), `tool.result` or `tool.error` | `call_id` = pi `toolCallId`, the native id; none is invented. |
| T2 | `tool.requested` then `tool.error` (`rejected`) or `tool.denied` | |
| T3 | `native.event` `{type: 'gatekeeper.session'}` with `parent_call_id` = the `executeCode` call id | Only identity metadata, so nothing nested is reconstructed. |
| A1 | `tool.authorized` under the caller's open session, with `parent_call_id` | An agent caller (`from: "agent"`) uses its chat's open R1 session. Other callers use their H-run's session. Without one, use `native.event`, opened as a one-event epoch. |
| A2/A6 | `proposal.created` + `approval.requested`, `action_id` = the Overseer's `ActionRecord.id` | Auto-approved actions emit `proposal.created` followed directly by A3's decision with `decided_by: 'rule'`. |
| A3 | `approval.decided` (approved; `auto_approved`), then `action.committed`, or `action.unknown` for a refusal or apply attempt whose outcome is unknown | Usually after the proposing turn has ended. It is a new epoch carrying `origin_run_id` and `origin_call_id` (gap A). |
| A4 | `approval.decided` (denied) | as A3 |
| A5 | `action.undo` | as A3 |
| A7 | as A3/A4, through the console workspace's port | |
| H1/H2 | `attempt({ scope, jobId: deliveryId }, 'overseer.hook', runId, native)` | `run.admitted`, `native.event` (`hook.delivered`), one terminal, then seal. `attempt()` already guarantees exactly one terminal. |
| H3 | `attempt(..., 'overseer.system-run', ...)`, principal = the service account, `native.credential_ref` omitted | |
| H4 | `attempt(..., 'overseer.personal-workflow', ...)` | |
| H5 | `native.event` (`restore.forged`) under the owning run | |
| H6 | none | Bookkeeping only. It advances runs whose own sites emit. |

Every policy read goes through the adapter (`source`/`prepare`), so each one is behind its
capacity bound and 100 ms deadline. No site calls the PolicyPort directly.

## Ports

### SinkPort

A Worker has no filesystem, so the inferops local directory sink cannot be used. The plan:

- **Production sink: a spool Durable Object.** `InferEvalSpool`, one SQLite-backed instance
  per deployment, with bounded per-event and total quotas and retention hours from the
  collector config. `write` appends the final `wire` string. `admit` checks the quota.
  `status` reports its counters. Export is admin-only: an `AdminApi` method that returns at
  most 1000 events for a run or a time window as JSON. The output is in the format
  `bun run infereval:collection inspect` already reads. Nothing is uploaded off the account.
  This adds a DO class and a migration in `workshop-backend`, so it lands in its own
  kernel PR.
- **Test sink: an in-memory sink.** It appends events to an array, for the conformance test
  and unit tests.
- Rejected: R2 objects, because listing and quota are harder and evidence would land in a
  bucket by default. Also rejected: posting to InferOps through `gatekeeper-inferops`,
  because that is remote upload, which the contract keeps out of scope, and it adds a
  network dependency to every turn.

### PolicyPort

`readPolicy(scope, 'inferos')` returns `{mode, revision}`. The effective policy is InferOps'
`evaluation.capture` app setting (locked company value, Space override, company value,
default). InferOS is one of the sibling apps whose declaration is "stored, not enforced".
The binding uses the package's `remotePolicy`, so the cache, the deadline and the fail-closed
behaviour are the package's own and not reimplemented here:

- Its remote read is `gatekeeper-inferops`'s system-credential read of the effective
  `evaluation.capture` for app `inferos` in the deployment's company, through the gatekeeper's
  service binding. The cache is KV.
- An unbound gatekeeper, a timeout or an error gives `off`, and the business operation goes
  ahead.
- It is not an `AdminConfig` field. A deployment admin must not be able to switch on capture
  that the company policy has not approved, just as auth config stays out of `AdminConfig`.

### Where they are installed

Workers have no process start. The first time an isolate gets `env`, it runs
`installInferEvalCapture(env)`, idempotently, from the `/api` entry's `fetch` and from the
`Overseer` and `User` DO constructors. The call:

1. Parses `INFEREVAL_CAPTURE` (a JSON env var, the collector config, the same shape as
   inferops `operationalCollection`). If it is unset or invalid, it installs nothing. Every
   site is then a no-op (`operationalCaptureAllowed` is false), which is the default.
2. Calls `configureOperationalCollection(createCaptureCollector(config, host =>
   spoolSink(env, host)))`.
3. Binds the PolicyPort: `remotePolicy` over the `gatekeeper-inferops` read, cached in KV.

`INFEREVAL_CAPTURE` is deploy-time operator config. Like `INFEROPS_COMPANY`, it is a
deployment var, never a request field. Gatekeepers install nothing, because they emit
nothing (see A1–A7).

## Scope identity mapping

The package's `CaptureScope` is `{ tenantId, spaceId?, principal?: { id } }` plus optional
authorization fields. In InferOS:

| Contract field | InferOS source | Verification |
| --- | --- | --- |
| `company_id` (`tenantId`) | the company of the binding person's InferLab session (`identity().tenantId`, lowercased), reported by `gatekeeper-inferops` as `captureScope.companyId` | InferOps issued the session, and the gatekeeper admits it only when `INFEROPS_COMPANY` does (`companyAdmits`); a malformed setting reports no scope. As implemented this replaces the earlier plan to take the company from `INFEROPS_COMPANY` alone, which left `unset`/`internal` deployments with no company; the collector's configured scopes still decide which companies are recorded. |
| `space_id` (`spaceId`) | the InferOps Space (InferOps workspace id) that the run's `gatekeeper-inferops` binding is bound to. When a person binds an `inferops://<tenant>.<workspace>/...` resource, the gatekeeper resolves the slug against that person's own workspaces and puts the verified `workspaceId` in the capability's props (`resources.ts`, `inferops.ts`). | Verified, never inferred: the id comes from the gatekeeper's resolution, not from a URL label or a request. Phase 2 needs the gatekeeper to report the bound `workspaceId` to the Overseer through its binding description. A run whose bindings name exactly one Space gets that Space. A run with no InferOps binding, or with bindings in more than one Space, is unmapped, so nothing is captured (the same rule inferAgent uses). |
| `principal_id` | the InferLab user id (`identity().userId`) of the connection the turn's initiator made, reported as `captureScope.principalId` | Taken only from a connection the initiator made themselves (`resolveRunScope`); a run that uses only other people's connections has no principal. For H3 the principal would be the assigned service account's credential reference, never a person. |
| `mapping` | `partial` (what `centralCaptureSource` sets) | |
| `episode_id` | `<workspaceId>:<chatId>` for chats. For H-runs, `hook:<hookId>` or the workflow run id. | Native ids. See gap 2. |
| `run_id` | the turn's `captureRunId`, minted when the turn starts and kept on its active-agent record, so a restart resumes the same run | Native. |
| `native` | `workspace_id` (Overseer DO id), `chat_id`, `gadget_id`, `hook_id`, `delivery_id`, `action_id`, `model_id` | Never session tokens, emails or credential refs. The collector drops credential-named keys anyway. |
| `source.app` / `runtime` | `inferos` / `workshop` | |

## Gaps in the package's API

These are what this app needs from `@inferlab/infereval-capture` and cannot do cleanly
today. Decision (2026-12-17): gaps 1–6 are fixed in the package before it is published, not
worked around in InferOS. Gap 7 becomes injectable instances plus documentation.

1. **No in-run model observation.** `port.model()` opens its own epoch with a fresh random
   run id, emits an empty `catalog.offered` and seals itself. An agent turn's model calls
   (M1, M2) must be `model.request`/`model.response` inside the turn's session, under the
   turn's run id and with the real catalog offered once. Ask: `CaptureSession.model(...)`,
   or a `port.model(session, ...)` overload, that emits into an open session and accepts an
   operation beyond `structured-draft | classification | embedding` (`chat`, `compaction`).
2. **The episode is forced to equal the run.** `collector.start` sets `episodeId = runId`.
   InferOS has a native episode (the chat) separate from its runs (turns). Ask: an optional
   `episodeId` on `run()`/`start()`.
3. **A fixed `payload_schema`.** Every event gets `${runtime}.observation.v1`. The contract
   says each payload carries its native schema version. Ask: an optional per-emit
   `payload_schema`.
4. **No canonical payload shapes for tool and approval kinds.** The adapter has typed helpers
   for model calls and worker attempts only. If each app writes its own `tool.requested`,
   `approval.decided` and `action.committed` payloads, the same workload will not be measured
   the same way. Ask: `tool(...)` and `approval(...)` helpers, or shared payload schemas for
   those kinds, so the conformance fixture can compare payloads and not only kinds.
5. **Usage field names.** `modelUsage` reads `inputTokens`/`input_tokens` and the like. pi
   reports `input`, `output`, `cacheRead`, `cacheWrite`, so every InferOS response would say
   `unreported`. Ask: accept pi's names, or let the caller pass a usage observation.
6. **It ships TypeScript source.** `exports` points at `./backend/index.ts`, whose relative
   imports end in `.ts`. InferOS's tsconfigs do not set `allowImportingTsExtensions`, and
   type-checking someone else's source under InferOS's strict tsgo settings is fragile. Ask:
   publish built `.js` plus `.d.ts` (`scripts/build.ts` already emits `dist`), and make
   `zod` a peer dependency so one zod 4 instance validates.
7. **The singletons are process-wide.** The collector, the policy reader and the guard's
   eight slots are module globals. On Workers, one isolate can host several Overseer DOs, so
   they share one collector and one guard. That is acceptable, because the sink routes by
   event and not by DO, but it should be documented as a contract property. Also, the
   design doc's note that a test leaving a read pending holds its slot for the whole process
   applies per vitest worker here.

## What does not fit the adapter

- **A. An approval decided after its turn.** InferOS suspends a turn on `awaitDecision` and
  decides actions later (A3/A4), often in another request. `ActionRecord` keeps the caller's
  `chatId` but not the `executeCode` call id that submitted the action, so `origin_call_id`
  cannot be filled. Phase 2 records the submitting tool call id on the action, as an app
  change, the same way inferops added `chatbot_proposal.origin_call_id`. Older records carry
  the `approval_origin_call` gap.
- **B. Tracing span lifetime.** Spans end when the DO invocation that opened them returns.
  Capture does not depend on that, because the collector queue is drained with
  `ctx.waitUntil(flush())` at the end of each turn and decision.
- **C. Gatekeeper-internal calls.** An MCP server's own tool execution, or a provider HTTP
  call inside a gatekeeper, is not an agent step. The evidence is the Overseer's
  authorization and decision (A1–A5), not the gatekeeper's wire.
- **D. Product one-shots (M3–M5).** They are model calls but not agent work. They are
  captured under their own `overseer.helper.*` entrypoints, so a reader can exclude them.
- **E. The Bun companion (M7).** It holds the OAuth tokens and is the only place that sees
  the provider wire. It emits nothing, which keeps a second producer out of every turn.
  `provider_wire_request`/`provider_wire_response` stay listed as missing.
- **F. Workspace kinds and the canvas or Operate surfaces.** They change only the tool
  table. The capture is the same R1/T1 path.

## Phase 2 outline

1. Install the package and add `src/infereval-capture.ts`: the port, `installInferEvalCapture`,
   the policy reader and the sink. The spool DO and its migration go in a separate kernel
   PR.
2. Hook R1/R2, M1/M2 and T1/T2 at the existing tracing chokepoints (`traceAgentTurn`,
   `traceChat`, `traceTool`, `traceRejectedToolCall`). Hook A1–A7 at `authorizeObservation`,
   the action queue, `applyPendingAction`, `rejectPendingAction` and revert. Hook H1–H5 at
   their entry functions.
3. Keep everything off by default: with `INFEREVAL_CAPTURE` unset nothing is installed. Keep
   it fail closed: an unbound, slow or failing policy read gives `off`. A sink failure is
   counted loss, never a business failure.
4. Conformance test: run the shared fixture's workload through `Overseer` (the real
   `#runAgentTurn` entry) with a fake model handle and the in-memory sink. Assert that each
   event parses with `OperationalEventSchema` (operational-event.v1) and that the kind and
   correlation sequence matches the fixture's canonical sequence.

## Phase 2 status

Implemented against `@factory-level/infereval-capture@0.1.0` (built from inferops `develop` at
`90c7a135f`, the same code as snapshot `acff0a456`), installed from GitHub Packages under the
alias `@inferlab/infereval-capture`. The package is private, so building from source needs a
`read:packages` token: see [Install the private @factory-level package](wiki/package-access.md).
The agent turn, its tools and its actions are PR #560; every other site is the stacked PR on
`calv-io-n/infereval-capture-sites`.

- **Model measurements.** Every model call, in a turn or one-shot, records the model requested
  and the one that answered, pi's usage as pi reports it (its 1-hour cache-write split
  included), the finish reason, and a price receipt from pi's own pricing (`piPrice`):
  pi's cost, `sdk_estimate`, `billed`, signed `pi-ai/<provider>/<model>`. One-shot helpers pass
  it through `Capture.model`'s completion mapper; a model binding's session reports it to the
  Overseer through `runMeasured`, while the gadget still sees only `run`. A ChatGPT plan call is
  never spend: its amount is null and pi's API-rate estimate goes in `estimate_usd`. Only a
  model pi has no rates for (Ollama, an uncatalogued id, or a plan model the catalog does not
  know) records `unavailable`.

- **Ports, bound once.** `workshopCapture(env)` (`src/infereval-capture.ts`) installs the
  capture per isolate when `INFEREVAL_CAPTURE` holds a valid collector configuration and a sink
  exists. The policy is `remotePolicy` over `readCapturePolicy` with a KV cache.
- **Sink (own PR).** `InferEvalSpoolDurableObject` (`src/infereval-spool.ts`, migration `v6`),
  one per deployment, reached through `ctx.exports`: `spoolSink` appends each final event's
  encoded line. It refuses an event over `max_event_bytes` or one that would pass `max_bytes`
  (never above a 64 MiB ceiling), which the collector counts as a loss, and deletes events at
  their `retention_until`, capped at `retention_hours`, on every write and export and by an
  alarm. The only way out is `AdminApi.exportInferEvalCapture({runId} | {since, until},
  limit?)`: at most 1000 events as JSONL, the format `infereval:collection inspect` reads.
- **Gatekeeper API (own commit).** `captureScope` on `getGatekeeperClassFor` and
  `readCapturePolicy` on `GatekeeperUser`, both optional; `gatekeeper-inferops` implements
  them. The InferOps endpoint `GET /evaluation/capture-policy` is an InferOps follow-up.
- **One scope rule for every site.** The Overseer resolves a site's source from the verified
  connections it can reach (`#captureSourceFor`): a chat's bindings for a turn, a helper or an
  agent's model binding; a gadget's visible bindings for its own model binding, a hook firing
  or a workflow run; the command's own connection for an Operate console command. Exactly one
  company and Space, or nothing is recorded. A principal is named only for a person's turn.

| # | Site | Adapter call | Where |
| --- | --- | --- | --- |
| R1/R2 | agent turn, callback turn, restart resume | `session` (new epoch on resume) | `openTurnCapture` |
| M1/M2 | agent steps, compaction | `run.model` | `capturedHandle` |
| M3–M5 | binding name, thread title, gadget title | `Capture.model`, `overseer.helper.<name>` | `#oneShotHandle`, `oneShotHandle` |
| M6 | a gadget's or an agent's AI model binding | `Capture.model`, `gadget.model-binding` | `openGatekeeperSession`, `CapturedModelBinding` |
| M7 | the Bun plan-route transport | none | captured as M1–M6; capturing it too would count twice |
| T1–T3 | tool called, result, error, rejection | `run.tool.*` | `agent.ts` tool events |
| H1/H2 | hook firing, including a scheduled task's delivery | `attempt`, `overseer.hook` | `makeHookFiringCallback`, `captureHookFiring` |
| H3 | assigned system run and requested workflow run | `attempt`, `overseer.system-run` / `overseer.workflow-run`, `run_id` = the run's id | `#executeWorkflowRun` |
| H4 | personal workflow run | `attempt` per advance, terminal = the run's state | `overseer.personal-workflow` |
| H5/H6 | restored callback stub, alarm bookkeeping | none | no model or tool decision of their own |
| A1 | observation | `tool.authorized` in the agent's turn (with `parent_call_id`) or the run's attempt | `#captureObservation` |
| A1b | an outside client's call through a gadget (F5), such as inferAgent's bridge | `session` of its own, `overseer.gadget_client`: `tool.authorized` with `origin_run_id`/`origin_call_id` from `ObservationDescription.origin` | `#captureClientCall` |
| A2–A4 | an agent's action: request, decision, outcome | `approval.requested`/`answered` (`decided_by`), `action.committed`/`unknown`, `tool.error`/`tool.denied` | `#captureActionRequest`, `captureActionDecision` |
| A5 | revert | none | nothing in the kernel calls a gatekeeper's `revertAction`, so there is no undo to record; `run.action.undone` waits for one |
| A6/A7 | Operate console command and its decision | `approval.requested` in the console workspace, linked by `origin_run_id`/`origin_call_id` to the agent's turn (or the personal workflow run), then A3/A4 | `#captureCommandRequest` |

- **Not captured:** observations by a person or a gadget's page, and actions queued by a person
  or by gadget code outside a captured run: no agent decision is being measured there. The
  exception is an observation a gadget made outside any run that relays an outside client's run
  and call (A1b).
- **Relayed origins are labels, not authority.** A gatekeeper copies the client's
  `{runId, callId}` into `ObservationDescription.origin`; the Overseer drops malformed labels
  (`originLabels`) and records the call as a run of its own under the gatekeeper's verified
  scope and policy, joined to the client only by `origin_run_id`/`origin_call_id`. A label can't
  widen the scope, pick a policy or join an inferOS run, and each call is its own run, so
  concurrent clients never share one.
- **Decided by rule.** An auto-approved action's decision says `decided_by: {kind: "rule"}`; an
  expiry says `system`.
- **Tests.** `__tests__/infereval-conformance.test.ts` runs `CANONICAL_WORKLOAD` through
  `runAgent` with the real Overseer, pi's faux model and the kit's fake tool, offered through the
  test-only `extraTools` option, and passes `assertConformance(events, {profile: 'agent'})`
  unchanged; it also covers the real `executeCode` path, action decisions and outcomes, and that
  two Spaces or none capture nothing. `__tests__/infereval-capture-sites.test.ts` covers each
  other site group on a real Overseer with a fake provider at `fetch`: the helpers, a model
  binding, hook and workflow attempts, observations, an outside client's relayed call (including
  concurrent clients and labels that can't change the scope) and an Operate console command, each
  with its no-Space case.
- **Local InferEval runs.** `__tests__/infereval-worker.test.ts` also runs authored cases that InferEval
  (inferops `bun run infereval run --app inferos`) hands out over loopback, and returns each turn's
  evidence with the first request as the model received it. Capture records only that request's size, so a
  production capture still can't be replayed. `INFEREVAL_BROKER` turns this on; a suite run does one
  built-in case instead.
