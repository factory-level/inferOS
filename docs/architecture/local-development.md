---
title: Cloudflare-like local development
design: https://github.com/factory-level/inferops/blob/develop/docs/human/architecture/inferos/local-development.md
covers:
  - scripts/run-dev-server.ts
  - scripts/gatekeeper-dev-secrets.ts
  - scripts/check-gatekeeper-dev-secrets.ts
  - scripts/run-local.ts
  - scripts/relay-termination.ts
  - scripts/vp
  - scripts/dev
  - packages/workshop-backend/scripts/dev-setup.ts
  - packages/workshop-backend/scripts/dev-verify.ts
  - packages/workshop-backend/scripts/dev-workshop.ts
  - scripts/local
  - scripts/proof
  - packages/workshop-shared/src/password-salt.ts
  - scripts/dev-server-config.ts
  - scripts/dev-gatekeepers.ts
  - scripts/wt
  - scripts/worktree-env.ts
  - scripts/worktree-env.test.ts
  - scripts/vp/concurrency.ts
  - packages/workshop-frontend/vite.config.ts
  - cloudflare.config.ts
  - scripts/worker-config.ts
  - scripts/worker-dirs.ts
  - scripts/consumer/gatekeepers.ts
  - custom-gatekeepers
  - packages/router
  - packages/integration-tests
  - scripts/preview/smoke.ts
  - scripts/preview/smoke.test.ts
  - scripts/check-fast.ts
  - scripts/check-fast.test.ts
  - scripts/check-full.ts
updated: 2026-12-18
---

# Cloudflare-like local development

## Overview

The in-repo stack as of `main` at `4a4504c`: `pnpm dev-server`/`pnpm run-local` start every Worker under one Wrangler process, `pnpm dev:setup` and `pnpm dev:mock-model` prepare a test-ready Workshop ([#42](https://github.com/factory-level/inferos/pull/42)), and `pnpm local` is a machine-readable lifecycle for this checkout ([#95](https://github.com/factory-level/inferos/pull/95)). Wrapper-owned gatekeepers are discovered for local development ([#9](https://github.com/factory-level/inferos/issues/9), see [wrapper topology](#wrapper-topology)). For local-to-cloud parity ([#11](https://github.com/factory-level/inferos/issues/11)), the production router's request path is exercised in workerd and an opt-in smoke recipe checks a deployed instance (see [router-path parity](#router-path-parity)); wrapper-aware cloud packaging is not implemented. Two persistent cloud stages (`pnpm stage:deploy dev|prod`) deploy this checkout to custom domains behind Cloudflare Access (see [stage deploy](stage-deploy.md)). Proposed work is recorded in the [design](https://github.com/factory-level/inferops/blob/develop/docs/human/architecture/inferos/local-development.md), not asserted as implemented here.

## Components

| Path | Responsibility |
| --- | --- |
| `scripts/run-dev-server.ts` | Discovers configured workers, generates dev wiring, builds gatekeeper UIs and starts Wrangler/watchers. Its header comment lists every flag. `--no-ui-watchers` (also through `pnpm local start -- --no-ui-watchers`) skips the per-gatekeeper configurator and app UI watcher processes, each of which holds an inotify instance, for machines near `fs.inotify.max_user_instances`; the UIs are still built once at startup. `--gatekeepers a,b` narrows which gatekeeper Workers run (see [fewer Workers](#fewer-workers)). |
| `scripts/dev-gatekeepers.ts` | The one gatekeeper discovery and `--gatekeepers`/`INFEROS_DEV_GATEKEEPERS` selection rule, shared by the dev server and `pnpm local status`. |
| `scripts/wt/` | `pnpm wt new\|ls\|rm\|ports\|doctor`: worktrees under `.worktrees/` with a port block, an overlay, a seeded vp cache and linked secrets (see [parallel worktrees](#parallel-worktrees)). |
| `scripts/worktree-env.ts` | Reads a worktree's `.env.worktree` overlay for the dev server, `pnpm local`, `vp run` concurrency and Vite's dev port. |
| `scripts/run-local.ts` | Convenience local install/build/run flow. |
| `scripts/vp/run.ts`, `scripts/vp/own-output.ts`, `scripts/vp/concurrency.ts` | The root `pnpm build`/`test`/`clean` runner: `vp run` with a machine-derived concurrency limit, its output captured to temp files and tailed, and termination relayed through `scripts/relay-termination.ts`. |
| `scripts/local/lifecycle.ts`, `scripts/local/stack.ts` | `pnpm local <command>`: status, start, stop, seed, verify, reset and logs for this checkout's stack, with JSON reports and stable exit codes. |
| `scripts/local/coding.ts`, `scripts/local/runner.ts` | `pnpm local runner start\|status\|stop` and `pnpm local coding doctor`: the InferOps coding runner for a wrapper (see [local coding workflows](local-coding-workflows.md#runner-lifecycle)). |
| `scripts/proof/recovery-rehearsal.ts`, `scripts/proof/rehearsal-operator.ts`, `scripts/proof/rehearsal-summary.ts` | FAC-141's recovery rehearsal: `node scripts/proof/recovery-rehearsal.ts --worktree <abs path>` restores the pinned InferOps backend's database and a dedicated worktree's `.wrangler/state` together from a quiesced pair, then each on its own, and checks both skew directions against the acme ENG board. It refuses the main checkout, a running worktree or one with uncommitted or untracked files, credentials in the shell or in the target's `.env`, `.dev.vars` or `.env.worktree`, a Postgres admin URL that isn't localhost or carries `host=`/`hostaddr=`, a server whose `system_identifier` differs from the inferops Compose project's postgres container's (found by `docker compose -p inferops ps -q postgres`, exactly one, its project and service labels checked, never named by the environment; so a localhost tunnel to another server is refused, as is an unreadable identity), a target the `pnpm wt` registry doesn't hold exactly once or whose port settings disagree with its registered port, and any database but `inferos_<registered port>`, never `up`'s report. `INFEROPS_COMPOSE_PROJECT` and `INFEROPS_COMPOSE_SERVICE` (`scripts/local/inferops.ts`) name the project and service both `inferops up` and the rehearsal use. It always stops what it started. Every guard runs before `inferops up`, and `up`'s reported database must match the derived one before anything touches it. `rehearse` takes its commands injected, so the offline test spies on them. The operator signs in through the Workshop's dev scripts, so it is type-checked with them (`workshop-backend/tsconfig.operator.json`); its pure helpers (`rehearsal-summary.ts`) and the offline test stay in `scripts/tsconfig.json` (see [backup and recovery](../wiki/backup-and-recovery.md)). |
| `scripts/local/inferops.ts` | `pnpm local inferops up\|status\|down\|verify\|env\|logs` and `pnpm local start --inferops`: the test InferOps backend this checkout develops against (see [InferOps test backend](#inferops-test-backend)). |
| `scripts/local/factory.ts`, `scripts/local/access-emulator.ts` | `pnpm local factory up\|status\|doctor\|down\|stage-smoke`: the software factory's sandboxes around this stack and that backend, and the local Cloudflare Access emulator (see [software factory](factory.md)). |
| `packages/workshop-backend/scripts/dev-setup.ts` | `pnpm dev:setup`: prepares a running local Workshop (account, onboarding, mock model, InferOps, demo screen). |
| `packages/workshop-backend/scripts/dev-verify.ts` | `pnpm dev:verify`: readiness over the authenticated RPC, reported as what an agent sees (InferOps account, board read, approval queue). |
| `packages/workshop-backend/scripts/dev-workshop.ts` | What the two operator scripts share: local-only URL check, the browser's password hash, the RPC connection, and finding the seeded workspace and board connection. |
| `scripts/dev/scripted-model.ts` | `pnpm dev:mock-model [--scenario kanban\|operate-read\|delegate\|delegate-lifecycle]`: a scripted, credential-free stand-in model for local agent flows, listening on 127.0.0.1 only. |
| `scripts/worker-config.ts` | Shared canonical Worker configuration factory. |
| `scripts/worker-dirs.ts` | Worker discovery roots: this checkout's `packages/` and `custom-gatekeepers/`, plus a wrapper's `gatekeepers/` when a consumer root is passed. |
| `scripts/consumer/gatekeepers.ts` | Validates, generates and drift-checks a wrapper's own gatekeepers for local development. |
| `packages/router` | Public routing and frontend assets/backend fallback. |
| `packages/integration-tests` | Real Workers and RPC test harness with external network interception; optionally boots the production router as the primary Worker. |
| `scripts/check-fast.ts`, `scripts/check-full.ts` | `pnpm check:fast` and `pnpm check:full`, the two check tiers of the agent iteration loop (see [check tiers](#check-tiers)). |
| `scripts/preview/smoke.ts` | Opt-in, read-only smoke check of a deployed instance's public origin (app shell and its opener policy, `/api` handshake, gatekeeper routes, OAuth redirect origins). |

## Data and Control Flow

The repository already has multi-worker Wrangler development and a Vite frontend. Discovery requires a wrangler.jsonc, so gatekeeper-kit is not a Worker. The dev runner scans this repository’s `packages/` and `custom-gatekeepers/` (the fork’s own gatekeepers), both listed once in `scripts/worker-dirs.ts`, which config generation, worker types, the release manifest and previews also use; a package name present in both is rejected. A wrapper's own `gatekeepers/` directory is a third root only when a caller passes the wrapper explicitly (see [wrapper topology](#wrapper-topology)); nothing infers one from the working directory. The integration harness exercises real RPC and Workers, but is not a consuming-repository bootstrap product. `run-local` assigns frontend assets to the public router, deriving the ASSETS binding, SPA fallback and worker-first paths from the generated production router configuration, and the backend receives no second assets configuration. Normal Vite development (`pnpm dev-server` plus `pnpm dev-client`) still serves the frontend on its separate port.

Before starting Wrangler, `run-dev-server.ts` also resolves the InferOps switches and optional local integrations described under [Configuration](#configuration), and records its pid for `pnpm local stop`.

## Root task runner output

`pnpm build`, `pnpm test` and `pnpm clean` run `vp run` through `scripts/vp/run.ts`, which gives vp a regular temp file for stdout and another for stderr whenever this process's streams are not TTYs (always in CI), and tails them into the real ones with Node streams (`scripts/vp/own-output.ts`). vp aborts the run with "Failed to forward task process output: Resource temporarily unavailable (os error 11)" when a write to a full, non-blocking stdout pipe returns EAGAIN, which happened in CI when GitHub's log reader fell behind a multi-MB burst (workshop-backend's vitest stderr). O_NONBLOCK belongs to the shared open file description, and any Node process holding it sets it: with inherited stdio that was `pnpm` and the wrapper, and even a pipe of vp's own is handed by vp to every `cache: false` task (`build:bundled-blueprints`, `build:browser-runtime`, `clean:error-reporting-artifacts`), so no pipe can be kept blocking for vp. A write to a regular file never returns EAGAIN, whatever the flag says; the tail polls every 50ms and awaits `drain`, so a slow reader slows only the tail. The files sit in a fresh 0700 `mkdtemp` directory under `os.tmpdir()`, are created 0600, and are unlinked as soon as vp has them open, so no exit path leaves them behind. Each stream's order is exact, but a stdout line and a stderr line written close together may appear in either order, and a reader that goes away no longer stops vp with EPIPE. A stream that is a TTY is still inherited, which keeps vp's colours and progress locally and cannot hit the bug, since Node makes a TTY stdout blocking. Exit codes and SIGINT/SIGTERM handling are unchanged (`relayTermination`), except that the wrapper first drains each file up to its size as `fstat` reports it when vp exits, dropping anything written later: a descendant still writing to them can neither keep it alive nor add to the output, a reader that accepts nothing for 30s is given up on, and a second signal exits at once. `scripts/vp/own-output.test.ts` reproduces the uncached-task case (a Node child flipping O_NONBLOCK inside vp's tree during an 8 MiB burst to a reader stalled for 6s), plus a slow-reader burst, the signal paths, a detached grandchild idling or writing continuously, and the drain bounds.

## Wrapper topology

A consumer wrapper ([consumer configuration](consumer-configuration.md)) runs the pinned submodule's dev server with `--consumer-root <wrapper>`. Besides the extension Workers, that root contributes the wrapper's own gatekeepers, without any file in the pinned checkout changing:

- **Discovery.** `workerPackageDirs(root, { consumerRoot })` adds each child of `<wrapper>/gatekeepers/` (`consumerGatekeeperDirs`). Without `consumerRoot` the result is exactly the pinned checkout's packages, so the release manifest, worker types, `configs:check` and previews are unchanged. The `gatekeepers/` directory, each child and each child's `wrangler.jsonc`/`cloudflare.config.ts` must not be symbolic links, and every child must resolve inside `gatekeepers/`. A child holding a Worker config must be named `gatekeeper-<lowercase-slug>`, the form the router maps back from its `GATEKEEPER_<NAME>` binding; any child whose name a pinned package already uses is rejected. A child with neither config file is a library and never runs, the same `wrangler.jsonc` rule as in-repo.
- **Switch.** `scripts/consumer/gatekeepers.ts` loads them only while the wrapper's `features.customCloudflareCode` is on; off, the directory is inert (nothing read, validated or imported), as the extension manifest is.
- **Manifest gate.** Discovery finds candidates; `readConsumerGatekeepers` decides which load, reading data only. A candidate loads when `inferos.config.json` lists its slug under `gatekeepers` with `enabled: true`, its `connection.json` validates against the package schema and names the same id, and it lists the pin's gatekeeper API level. Anything else is refused with a reason (unlisted and disabled as notices; missing, invalid, mismatched or incompatible contracts, and listed slugs with no directory, as errors), its `cloudflare.config.ts` is never imported and its config never generated. See [consumer configuration](consumer-configuration.md#consumer-workers).
- **Config generation.** Each accepted gatekeeper's `wrangler.jsonc` is generated in the wrapper from its `cloudflare.config.ts` by the same `renderWorkerConfig` the pinned checkout uses (`syncWorkerConfigs` in `generate-worker-configs.ts`). The rendered Worker name must equal the directory name, the entrypoint must stay inside the directory, and remote bindings are refused. `prepareConsumerGatekeepers` regenerates them when the dev server starts, the wrapper's `pnpm gatekeepers:generate` writes them, and `pnpm gatekeepers:check` exits 1 naming each file that differs from its source. `node scripts/generate-worker-configs.ts --check --consumer-root <wrapper>` checks the pinned and wrapper configs together; it is a config-drift tool and applies no manifest gate, so it renders every wrapper gatekeeper with a Worker config. At startup the dev server also writes a `wrangler.dev.jsonc` beside each one (its build directory and `BASE_URL`, absolute and port-specific); new wrappers' `.gitignore` excludes it, while the committed `wrangler.jsonc` stays tracked.
- **Wiring.** `run-dev-server.ts` appends the accepted ones to the gatekeeper list (and prints a warning per refused one), so each gets a dev config, a `GatekeeperVendor` binding on the backend, a router binding and a `BASE_URL` of `http://<host>/gatekeeper/<slug>` (`gatekeeperBaseUrl`) like any pinned gatekeeper. `<host>` is the backend host, or `DEV_PUBLIC_HOST` when a proxy fronts the stack (the factory's Access emulator sets it with `PUBLIC_BASE_URL`, so OAuth callbacks and connect hand-offs return through the proxy). `getDevRouterConfig` (`dev-server-config.ts`) builds the router's dev config from the committed `dev-router`, every gatekeeper, the extension Workers and, in run-local, the production router's assets; it rejects two bindings with one name. Frontend assets, `/api`, `/gatekeeper/<slug>/*` and `/extensions/<id>` therefore share one origin, and an absent optional part (no extensions, no wrapper gatekeepers) contributes no binding, so its route answers 404 or falls through to the assets.
- **Isolation.** A wrapper's `pnpm dev` passes its own `local.port` (`devLaunchArgs` in `runtime.ts`), and Wrangler runs from the wrapper's own submodule, so its state is `<wrapper>/inferos/.wrangler/state`. Two wrappers therefore share neither port, state, generated configs nor gatekeepers, even when their gatekeepers have the same name.

`scripts/consumer/gatekeepers.test.ts` covers these rules with temporary wrappers: an absent directory and a library-only one, pinned discovery unchanged without a consumer root, generation into the wrapper, drift (never generated, source changed, hand edit, no TypeScript source) through the check CLI, name collisions and non-round-tripping names, symbolic links and an escaping entrypoint, the disabled switch, the manifest gate (unlisted, disabled, no contract, an invalid one, one carrying a credential value, a mismatched id, an incompatible or undeclared API level, a listed slug with no directory, and a valid one bound beside refused ones, with refused configs that throw if imported), a `workers/` Worker that is gatekeeper-named, holds a valid contract and is listed as a gatekeeper yet is never discovered as one, routing through the real `packages/router` handler with recording stubs for every binding of the generated dev router config, absent optional bindings, and two wrappers side by side.

## Package access

The workspace installs `@factory-level/infereval-capture` privately from GitHub Packages, so an
install needs a `read:packages` token in the user npmrc (see
[Install the private @factory-level package](../wiki/package-access.md)). `run-local.ts` and
`wt new` call `assertPackageAccess` (`scripts/package-access.ts`) before `pnpm install
--frozen-lockfile`. It asks pnpm for `//npm.pkg.github.com/:_authToken` without printing it, and
stops with the setup steps when that is unset or names an unset `NODE_AUTH_TOKEN`.

## Preparing a local instance

`pnpm dev:setup` drives a running local Workshop over the same Cap'n Web API the browser uses, so neither a person nor an agent clicks through signup, onboarding and settings before testing. It signs in as `dev`/`devpassword` (the `VITE_DEV_AUTO_LOGIN` defaults; `--user`/`--password` override), creating the account on first run. The password hash is derived exactly as the browser derives it (Argon2id over `SERVICE_SALT` plus the username, via Node's `crypto.argon2Sync`), so the same credentials work on the login page; `SERVICE_SALT` lives in its own import-free `password-salt.ts` so Node tooling can import it. It then marks onboarding complete and, on request:

- `--mock-model [url]` registers the scripted model as an Ollama model (default `http://localhost:11434`), marked `mock` (re-marking an existing registration), and makes it the preferred model. The mark makes an install into a space that is not test-only refuse it (see [Operate mode](operate-mode.md#pinned-installs-and-upgrades)). `pnpm dev:mock-model` serves it: it answers in the OpenAI-compatible format, under the same model id for every scenario. By default (`--scenario kanban`) it plays the agent's side of "add an InferOps Kanban to this canvas", choosing each step from the conversation so far. `--scenario operate-read` plays an Operate chat that reads the user's page: for each question it calls `operatePage` once and replies, labelled `[mock model]`, with the board that read returned (`board.boardRef`), or no board. It never reuses an earlier turn's read, and a widget shown full-page is not the page's board.
  - `--scenario delegate` plays a FAC-147 delegate's first turn: one `findWidgets` search, then a reply, labelled `[mock delegate]`, from what it returned.
  - `--scenario delegate-lifecycle` plays a FAC-147 delegate through its lifecycle (`nextLifecycleReply`), choosing each step from the conversation so far:
    - **the write:** one `createIssue` through the delegate's own InferOps binding (`env.INFEROPS_…`, named in its prompt), in one `executeCode` call marked `// fac147:write`. The title is `--issue-title` (default `FAC-147 delegate effect`), and the write queues for the person's approval. A conversation that already holds the write's result never writes again; one whose write call has no result yet (its turn was cut off) is asked for it again.
    - **the hold point:** with `--hold-before-write`, the reply that makes the write is held until `POST /scenario/release`. `GET /scenario/state` says whether the hold is armed, how many requests wait on it, and how many replies of each step (`write`, `read`, `finished`) it has sent, counts only. Releasing disarms it for good, so a write asked for again after a restart isn't held.
    - **the revoke window:** after the write, `--reads` (default 20) `describeBinding` reads of that binding, each answered after `--read-ms` (default 1000).
    - **the end:** a reply, labelled `[mock delegate]`, that it proposed the change and finished, or that the write wasn't proposed, or that a read after it was refused.
    - **anything it doesn't script** (no InferOps binding, `executeCode` or `describeBinding` not offered) is answered 500 with `unscripted request, …`, and logged so, never guessed.
    - Its options are refused with any other scenario.
  - An unknown scenario or option exits 2. It logs only the scenario and each reply's kind. Every action it triggers runs through the real Workshop and gatekeepers.
- `--inferops` opts into the auto-provisioned InferOps gatekeeper (mock data).
- `--screen <templateId>` ensures an "InferOps Canvas demo" workspace with a screen from that catalog template, and reports its URL.

Every step is idempotent. The JSON report includes the session token, which a browser (or a browser-driving agent) adopts with `localStorage.setItem("authToken", token)`. The command refuses any host but localhost or 127.0.0.1.

To read an Operate page through the real UI with no model credentials:

1. Run `pnpm canvas init` once, if there is no `inferos.canvas.json`.
2. Start the stack with `INFEROPS_ENABLED=true pnpm local start`, and the model with `pnpm dev:mock-model --scenario operate-read`.
3. Run `pnpm dev:setup --mock-model --console`. It creates the mock DEMO board connection and the published "Operations lead" console. The report's `browserLogin` carries the session token, so keep it out of logs.
4. At `/inferops-canvas`, ask the Operate chat "What is on my page?". It reads the page and answers that it shows no board.
5. Open "Operations lead" and its Board screen, then the board card's **Open** (the session's `openBoard`; the URL gains `?board=…`). Ask again: it answers that the page shows the DEMO board.

This is the Workshop's Cap'n Web Operate chat, not an AG-UI client. The model and the InferOps data are mocks, and the browser is driven by hand.

## Lifecycle commands

`pnpm local <command>` (`scripts/local/lifecycle.ts`) is the machine-readable lifecycle of this checkout's stack. Every command takes `--json` (one JSON object on stdout; without it a headline precedes the same object, pretty-printed) and, except `factory`, `--port N`, resolved by the dev server's own rules (`getDevServerConfig`: `--port`, else `VITE_BACKEND_HOST`, else 8787; `factory` follows the worktree overlay only). Exit codes are 0 for a passed check, 1 for a failed one and 2 for a usage error. pnpm appends its own `ELIFECYCLE` line to stdout on a non-zero exit, so a consumer parses stdout's first line or runs `node scripts/local/lifecycle.ts` directly. The same commands, with the same text, work in the main checkout and in every `pnpm wt` worktree.

| Command | What it does | Fails (exit 1) when |
| --- | --- | --- |
| `help [inferops\|factory]` (also `--help`, `-h`, anywhere in the arguments) | Prints the usage and a "How the stack boots" section: the port and where a worktree's comes from, the state directories, how the test InferOps backend is found and what it shares with the sibling inferops repository (its Compose project `inferops` and network `inferlab`, the per-stack database `inferos_<port>`), the factory sandbox and its credential guard, and how worktrees stay disjoint. `help inferops` adds the backend's own usage (`BACKEND_USAGE` in `scripts/local/inferops.ts`), `help factory` the factory's (`FACTORY_USAGE`). The text alone goes to stdout (exit 0); with `--json` the report carries it as `usage`. Nothing is read or started. | Never; `help <other>` is a usage error. |
| `status` | Probes the port and decides whose listener it is: `stack` is `running` only when this checkout's dev-server record is alive and was written for that port, `port-in-use-by-other` when something answers without such a record (an unrelated server on 8787 accepts the connection just the same), and `not-running` otherwise. Only `running` probes every configured Worker through the router (`/`, `/api`, `/gatekeeper/<name>`: any answer is `up`, including a 500 an RPC-only gatekeeper throws for lack of a `fetch()`; a 502/503/504 from the dev proxy is `error`; no answer is `down`). Reports the recorded dev server, the InferOps mode (`mock`, or `live` when `INFEROPS_BASE_URL` is set in the shell, `.dev.vars` or `.env`, naming only which of `INFEROPS_API_TOKEN`/`INFEROPS_WORKSPACE_ID`/`INFEROPS_WORKSPACE_SLUG` are missing, never a value), the state directory and the Wrangler log directory. | Nothing listens, the listener is `port-in-use-by-other` (reported with an `error` naming the port, and never probed), a Worker is not `up`, or a live connection is incomplete. |
| `start [--inferops [--stopgap]] [-- flags]` | Checks the port on both loopback families (`assertLocalPortAvailable`) and then runs `scripts/run-local.ts --port N` in the foreground with the flags after `--`. It is a thin wrapper: the stack is run-local and run-dev-server. `--inferops` first runs `inferops up` (adopting a running backend), then starts the stack with the sign-in wiring (`INFERLAB_AUTH_ORIGIN` at the backend, `inferops` in `AUTH_GATEKEEPERS`, `INFEROPS_ENABLED=true`), or with `--stopgap` the four connection variables and a freshly minted acme owner bearer; the record keeps which (see [InferOps test backend](#inferops-test-backend)). | The port is busy (naming this checkout's own dev server when its record owns it); with `--inferops`, the backend did not come up, the shell (or `.env.worktree`/`.dev.vars`/`.env`) already wires the gatekeeper, or sign-in was asked of a revision without the stub persona sign-in. |
| `stop` | Sends SIGTERM to the pid in `.wrangler/local/dev-server.json`, which `run-dev-server.ts` writes at startup and removes on exit, and waits up to 30 s for it to be gone; the dev server's own handlers tear down Wrangler and the watchers. | The process survives the wait, or something listens that this checkout did not record (it is never signalled). |
| `seed [--screen ID] [--no-approval]` | Runs `dev-setup.ts --mock-model --inferops [--screen ID]` (the screen is the explicit id, else the first screen in `inferos.canvas.json`, else skipped), then `dev-verify.ts --ensure-board [--approval-scenario]`. The session token is dropped from the report. While a backend started by `start --inferops` runs, the wiring it recorded decides the InferOps part: under sign-in `--inferops` is left out (no account can be auto-provisioned beside an auth origin; the report says so) and under the stopgap the board bound is `inferops://acme.operations/project/board/ENG`, not the mock DEMO board. | Nothing listens, the listener is not this checkout's (`stack: "port-in-use-by-other"`, no operator runs), or either operator fails; the report names the step. |
| `verify [--board URL]` | Runs `dev-verify.ts` and passes its report through. | The stack is not this checkout's running one (as for `seed`), or any readiness step fails. |
| `reset --yes` | Deletes `.wrangler/state` (Wrangler's Durable Object, KV, R2 and cache state; the dev server starts Wrangler from the repo root, so every Worker's state lives there) and the dev-server record, plus a stopped test backend's record and log under `.inferops/` (never its database or checkout; a running backend keeps both). | `--yes` is missing, or the recorded dev server is still running. |
| `runner start\|status\|stop [--consumer-root DIR] [--once]` | The local InferOps coding runner of a wrapper, detached and recorded in `.inferos/state/runner/` ([local coding workflows](local-coding-workflows.md#runner-lifecycle)). | Start: refused (flag off, settings missing, not ready). Status: not running, not ready or paused. Stop: it survives 30 s. |
| `coding doctor [--consumer-root DIR]` | Whether that runner may start: flag, allowlist, settings, child environment, CLI version, Codex sign-in, pause file. | Any check fails. |
| `factory up <sandbox>\|status\|doctor [sandbox]\|down\|stage-smoke [--inferops-connect] [--inferops-dir DIR] [--inferops-image REF] [--access-emulator] [--stage-url URL] [--timeout S]` | The software factory's sandboxes (`scripts/local/factory.ts`, parsed by itself before the rest of `lifecycle.ts`): this stack plus, by default, the pinned test backend below (`--inferops-dir` a checkout's own `bun run dev up`, `--inferops-image` a prebuilt API image), floci-gcp, tool images or smoke credentials by name ([software factory](factory.md)). State in `.factory/sandbox.json`, logs in `.factory/logs/`. | `up`: a credential is present, a port is foreign, or a service is not healthy before `--timeout`. `doctor`/`status`: any check FAILs. `down`: a started process survives. |
| `logs [--lines N]` | Reports Wrangler's log directory (`WRANGLER_LOG_PATH`, else `logs/` under its global config directory, which is per user, not per checkout) and the newest file's tail. The terminal running `start` holds the request log. | Never. |
| `inferops up [--dir DIR] [--rev SHA] [--fresh] [--timeout S] [--allow-local-config]` | Runs the pinned InferOps API from source beside this stack: see [InferOps test backend](#inferops-test-backend). | A credential is set in the shell, a stranger holds the port, the checkout cannot be resolved or installed, Postgres cannot be reached or started, a database step fails (the report names it), or the API is not ready within `--timeout` (default 180 s; it is stopped again). |
| `inferops status` | The backend's ownership (`running`, `not-running`, `port-in-use-by-other`, by its record and port like the stack's), its pid, revision, database, checkout and `/health/ready`. | Anything but a running, healthy backend of this checkout. |
| `inferops down [--purge]` | SIGTERM to the recorded process group (only while its command line still names the recorded checkout), SIGKILL after 30 s; removes the record. `--purge` also drops this stack's `inferos_<port>` database and removes every managed worktree under `.inferops/`, record or not. The database and checkout otherwise survive, so the next `up` reuses them. | The process survives the wait, a stranger holds the port (never signalled; a stale record is still removed), or the recorded database is not an `inferos_<port>` one. |
| `inferops verify` | Headless proof against the API, without InferOS: `/health/ready`; the acme `ENG` board read with an `owner` bearer from `POST /auth/inferlab-login` (the stopgap path); and the `GROK` board read through the stub SSO dance InferOS's gatekeeper runs in a browser (`GET /authorize` with this stack's `redirect_uri`, the CSRF cookie, `POST /authorize/persona` as `grokbot-owner`, the PKCE exchange at `POST /auth/token`), which fails here, not in the browser, when `auth.sso.inferosOrigins` or the callback path is wrong. A revision without persona sign-in reports that path skipped. | The backend is not running, or a step fails (the report names `health`, `stopgap` or `sign-in`). |
| `inferops env [--stopgap]` | Prints the wiring as `export` lines, and nothing else without `--json`, so `eval "$(pnpm -s local inferops env)"` takes it: the sign-in variables, or with `--stopgap` the four connection variables with a freshly minted owner bearer plus the `INFEROPS_LIVE_*` set the opt-in `inferops-live.test.ts` reads. | The backend is not running, or the bearer cannot be minted. |
| `inferops logs [--lines N]` | The tail of `.inferops/logs/inferops.log`: every database step's output and the API's own log. | Never. |

A generated wrapper's `pnpm local` runs this operator from its pinned submodule, with the wrapper's `local.port`; `start` adds `--consumer-root <wrapper>` after the wrapper's own startup refusals, and `seed` defaults `--screen` to the wrapper's first screen template, and `runner`/`coding` get `--consumer-root <wrapper>` ([consumer configuration](consumer-configuration.md#data-and-control-flow), [walkthrough](../wiki/consumer-bootstrap.md#wrapper-pnpm-local)).

`stack.ts` holds the inspection: port probing, Worker discovery through the same `dev-gatekeepers.ts` helper `run-dev-server.ts` uses (every `gatekeeper-*` package with a `wrangler.jsonc`, the fork's own gatekeepers filtered by `inferos.canvas.json`, narrowed to the gatekeepers a `--gatekeepers` server recorded starting), the record file and the ownership rule built on it (`stackOwnership`), the state directory and the log location. `lifecycle.ts` takes its process, network and subprocess access as an injectable `LifecycleDeps`, so `scripts/local/lifecycle.test.ts` covers usage errors, the status JSON shape, a stopped and a degraded stack, an occupied port, a listener this checkout did not start (a real socket with no record, and with a record for another port), repeated seeding, failure attribution, reset boundaries, stop, record ownership and log tailing without a running Workshop. The CLI's printing and exit code (`main`) are tested in process against a fixture root, so a worktree's own `.env.worktree` cannot decide the result.

## Fewer Workers

Wrangler's multi-Worker dev session restarts every Worker it runs on any change, so the edit-to-live time of a backend edit grows with the number of gatekeepers. `pnpm dev-server --gatekeepers a,b` (or `INFEROS_DEV_GATEKEEPERS=a,b`; the flag wins) starts only the named gatekeepers. Names may drop the `gatekeeper-` prefix, `none` starts none, and a name that matches no discovered gatekeeper stops startup with the list of available ones. The selection applies after discovery and the canvas filter, to pinned, custom and wrapper gatekeepers alike (`selectDevGatekeepers`). The router and backend always run. A gatekeeper left out runs no Worker, gets no `GatekeeperVendor` binding on the backend and no binding on the dev router (both are built from the one selected list), and starts no UI watcher; its route then falls through like any unbound gatekeeper's. Without the flag or variable, nothing changes.

The dev server writes the selection into its `.wrangler/local/dev-server.json` record, and `pnpm local status` probes only those Workers, so a deliberately absent gatekeeper is not reported as down. `scripts/dev-gatekeepers.test.ts` covers parsing, selection, discovery and that `run-dev-server.ts` discovers through the helper; `lifecycle.test.ts` covers the narrowed status.

## Parallel worktrees

`pnpm wt` (`scripts/wt/wt.ts`) makes a worktree runnable beside the main checkout and other worktrees. The [wiki page](../wiki/local-development.md) is the how-to; this is what it does.

- **Location.** `wt new <name>` adds `<main checkout>/.worktrees/<name>`. The main checkout is the directory holding the shared `.git`, found with `git rev-parse --git-common-dir`, so `wt` works from any worktree. `/.worktrees/` is in `.gitignore`. Before that entry existed, `.worktrees/` was ignored only through `info/exclude`, and the main checkout's `build:app:dev` fingerprints recorded directory reads under `.worktrees/*` (most likely Tailwind's source scan, which honours `.gitignore` but not `info/exclude`). Those tasks then missed whenever any nested worktree changed, and their entries could not hit in a worktree. With `--from origin/<branch>` that branch is fetched first. A new branch is created with `--no-track`; an existing local branch is checked out as is.
- **Registry.** `scripts/wt/registry.ts` keeps `$XDG_CONFIG_HOME/inferos/worktrees.json` (default `~/.config`), per user and shared by every clone, since ports are machine-wide. Each mutation holds an `O_EXCL` lock file (`worktrees.json.lock`, retried with jittered backoff). The lock is reclaimed when its pid is dead or it is older than 60 s. A reclaim first renames the lock to a name unique to the reclaimer, and deletes it only if it is the file judged stale (same inode and nanosecond mtime; inode numbers alone are reused); a live lock moved by mistake is linked back. A holder releases only its own lock. Writes go to an fsynced temp file that is renamed over the registry, and the directory is then fsynced. `registry.test.ts` covers these cases:
  - a waiter landing between the judgement and the rename;
  - a release after the lock was replaced;
  - eight processes contending for a stale lock;
  - six processes appending at once without losing an entry.
- **Ports.** `allocatePortBlock` (`layout.ts`) takes the first block of 10 from 8800 (up to 9199, short of Node's 9229 inspector port) that no entry holds and in which no port accepts a connection on `127.0.0.1` or `::1`. It skips any block holding a port whose last two digits are 00, 01, 02, 80 or 90 (`clashesWithInferOps`): InferOps shifts 8080/8000/8001/8090 and 3000–3002 by `offset × 100` per worktree, so its offsets 8–11 would otherwise land in this range. That leaves 28 blocks, from 8810. Base is the backend, base + 1 is Vite, base + 2 is Wrangler's inspector, and the rest are spares. Allocation happens under the lock right after `git worktree add`, before the slow steps, so concurrent `wt new` runs cannot collide.
- **Overlay.** `.env.worktree` (gitignored; on an older branch `wt new` adds it to `info/exclude`) holds `VITE_BACKEND_HOST`, `DEV_CLIENT_PORT`, `DEV_INSPECTOR_PORT` and `VP_RUN_CONCURRENCY_LIMIT`. `worktree-env.ts` defines the precedence: the shell, then `.env.worktree`, then `.dev.vars`, then `.env`. `run-dev-server.ts` loads it ahead of its `.dev.vars`/`.env` loading. `localEnv` (`stack.ts`) lists it first. `pnpm local`'s default environment fills it in, so `status`/`stop` find the worktree's port. `run-local.ts` reads it for the URL it prints. `vpRunEnv` (`vp/concurrency.ts`) takes `VP_RUN_CONCURRENCY_LIMIT` from it ahead of the root `.env` and names the file in its note. The frontend's `vite.config.ts` calls `devClientServerOptions` only for `vite serve` in `development` mode. That gives `server.port` from `DEV_CLIENT_PORT` with `strictPort`, and copies `VITE_BACKEND_HOST` into the process environment so `import.meta.env` sees it. Builds and vitest never read the overlay, because a build would inline a `VITE_*` value its task fingerprint does not include. The dev server derives the default `PUBLIC_BASE_URL` from `DEV_CLIENT_PORT` (3000 without it), so connect hand-offs target the worktree's own Vite. The overlay does not set `PUBLIC_BASE_URL`, which keeps `run-local`'s router-origin default intact. The concurrency value is the machine's limit (`defaultConcurrencyLimit`) divided by the number of live entries, at least 2. Live entries are those git still lists, at a path inside `.worktrees/` (`liveEntries`). Every live overlay is rewritten on each `new`/`rm`, and a stale or tampered entry gets neither a share nor a write. `DEV_CLIENT_PORT` must be an integer from 1024 to 65535.
- **Inspector port.** With `DEV_INSPECTOR_PORT` set, `run-dev-server.ts` passes `--inspector-port <p>` to `wrangler dev` (`inspectorPortArgs`, `worktree-env.ts`). It must be an integer from 1024 to 65535, and without the variable nothing is passed.
  - **Why.** Without the flag, Wrangler resolves the port with `memoizeGetPort(9229, "127.0.0.1")`: it probes for the first free port from 9229 and binds it later in the inspector proxy's workerd.
  - **The race.** Two dev servers started together from two worktrees can both probe 9229 as free. One then fails with `bind(): Address already in use (os error 98)`.
  - **Measurement.** Five paired starts reproduced it once in ten servers. In the successful rounds the two servers held 9229 and 9230; in the failed round only one workerd held 9229.
  - **Other ports.** Wrangler's and miniflare's other listeners are kernel-assigned (port 0), so they cannot collide.
  - **Doctor.** `wt doctor` warns about an overlay written before this variable existed, or one whose value is not base + 2 of its block (`checkOverlay`, `layout.ts`). The value is compared as `inspectorPortArgs` reads it, as decimal digits after trimming, so `08832` matches 8832 while `0x2280` still warns, and the next `wt new`/`rm` rewrites it. `wt ports` probes the inspector port with the backend and Vite ones.
  - **Dev registry.** Every worktree's `wrangler dev` shares Wrangler's default dev registry, `~/.config/.wrangler/registry`, with the same Worker names. This does not cross-wire worktrees. A service binding to a Worker started by the same `wrangler dev` resolves inside that process, and the dev server only generates bindings to the Workers it starts (`--gatekeepers` drops the binding with the Worker). Registration is first-come: miniflare skips a name another live instance holds, and an instance removes only its own entries. Checked on 2026-10-11 with wrangler 4.138: worktree A ran every gatekeeper and B ran `--gatekeepers inferops`. The registry's 19 entries all named A's instance, but B's request to `/gatekeeper/inferops/oauth` was served by B's own gatekeeper, and `/gatekeeper/github/oauth` through B got B's backend 404, not A's gatekeeper. A standalone Worker bound to `gatekeeper-github` did reach A's. So the risk appears only when some config binds a Worker its own `wrangler dev` does not run: a service binding, a Durable Object with a `script_name`, or a queue binding whose target is not in that process, for example a wrapper's custom Worker bound to a gatekeeper that `--gatekeepers` left out. Such a binding resolves through the registry to whichever instance holds the name. A skipped name is not given up: miniflare (5.20260921.1-alpha, under wrangler 4.138) refreshes its own entries every 10 s (`WORKER_HEARTBEAT_MS`), treats an entry untouched for 90 s as stale (`WORKER_STALE_MS`), and retries a skipped registration when the holder's entry would go stale, so a second instance takes the name over within about 90 s after the first stops (the retry is timed from the holder's last heartbeat). `WRANGLER_REGISTRY_PATH` (honoured by `getRegistryPath` in wrangler's `cli.js`) would isolate a worktree's registry, but it is not set.
- **Secrets.** The main checkout's root `.env` and `.dev.vars` are symlinked (absolute targets) when present and ignored by the worktree's branch. `packages/workshop-backend/.dev.vars` is not linked, because `installDevVarsSecrets` refuses a symlink and appends per-run secrets to that file.
- **Cache seeding.** `seedTaskCache` (`cache.ts`) copies `node_modules/.vite/task-cache/<version>/`, skipping `db_open.lock` and `last-summary.json`. It copies `cache.db` through `node:sqlite`'s online `backup()`, then the archives. It never overwrites an existing cache. No seeded entry hits yet: vp fingerprints the pnpm `node_modules/.bin/*` shim a task runs through, and pnpm writes the checkout's absolute path into each shim. So every entry misses on the shim being "modified", even when it was seeded from a checkout at the same commit. A trial that excluded `**/node_modules/.bin/**` from `@gadgets/typed-storage#build`'s cache input got a seeded hit (see Open Questions). The pre-flight builds then run through `pnpm exec vp run --cache` with the worktree's concurrency share. Their list is `DEV_PREFLIGHT_VP_BUILDS` in `dev-server-config.ts`, the same constant `run-dev-server.ts` uses, plus `@gadgets/typed-storage#build` and the bundled-blueprints generator. `wt new` prints the hit counts it parsed (`parseVpStatistics`).
- **Removal.** `scripts/wt/safety.ts` holds the guards, and `wt rm` applies them before acting:
  - **Name.** The name must pass `validWorktreeName`: one segment of letters, digits, `.`, `_` and `-`, not starting with a dot and without `..`. So `/`, `\`, absolute paths and empty names never get further.
  - **Containment.** `containedWorktreePath` requires the path's realpath'd parent to equal `realpath(main)/.worktrees`, and refuses a symlink outright. This is checked for the name-derived path and for any registry entry, which must also name that same directory. A symlinked `.worktrees/`, a link inside it, or a hand-edited `entry.path` cannot redirect the removal.
  - **Listed by git.** The path must be one `git worktree list --porcelain` reports. An unregistered `.worktrees/` child needs `--force`. A registered path git does not list only loses its registration; nothing is deleted.
  - **Work at risk.** Without `--force` it also refuses uncommitted changes (`git status --porcelain`), commits no remote has (`git rev-list HEAD --not --remotes`), and ignored local state the removal would delete (`precious`, over `git ls-files --others --ignored --directory`). Local state means `.wrangler/` children other than `tmp`, `validate` and `local` (so `state/` with its D1/KV/DO data), a real rather than symlinked root `.env`/`.dev.vars`, and any other ignored path outside `node_modules`, `dist`, `dist-app`, `generated`, `*.tsbuildinfo`, `wrangler.dev.jsonc`, `.run-local-stamp` and `.env.worktree`.
  - **How it deletes.** The only deletion is `git worktree remove [--force] <path>`. Nothing in `wt` deletes recursively.
  - **Tests.** `scripts/wt/wt.test.ts` runs these refusals against a throwaway clone with a sibling worktree as the target: `..`, `../..`, `../<sibling>`, an absolute path, `a/b`, `a\b`, an empty name, a dotted name, a symlink in `.worktrees/`, a symlinked `.worktrees/`, a registry entry pointing outside or at another child, and the overlay write a tampered entry must not get.
- **Doctor.** `wt doctor` compares the registry with `git worktree list` (a tampered entry counts as stale), flags `.worktrees/` entries `wt` did not create, checks each overlay against its registry block and each secrets link against its target, warns on secrets readable by other users and reports duplicate blocks. It is read-only apart from `--fix`, which edits only the registry. `--build` runs `vp run --cache @gadgets/typed-storage#build` in the current checkout only, never in another worktree, and reads `vp run --last-details` for hit or miss.

## InferOps test backend

InferOS features are developed against a real InferOps, not the gatekeeper's demo data, and the
backend to develop against is the one the gatekeeper is pinned to: `scripts/local/inferops.ts`
runs the InferOps API from source at `compatibility.provider.revision` in
`custom-gatekeepers/gatekeeper-inferops/connection.json` (the same revision
`scripts/consumer/project-board.schema.json` was generated from). Moving that pin is a contract
step (regenerate the schema in the same change); `--rev <sha>` or `--dir <checkout>` run another
revision for cross-repo work, and the report records which.

- **Checkout.** By default a detached git worktree of the sibling inferops repository
  (`INFEROPS_REPO`, else `inferops` beside this repository's main checkout) at the pin, under this
  checkout's gitignored `.inferops/checkout-<sha12>/`, created once and installed once with
  `bun install --frozen-lockfile --ignore-scripts` (`--ignore-scripts` keeps inferops' `prepare`
  from installing git hooks into the developer's own clone). A revision the sibling does not have
  is fetched first. That worktree has no `config/local.json` and is never edited, so nothing in it
  can carry a credential; inferops' own worktree discovery ignores it (no offset recorded).
  `--dir` runs an existing checkout as it is, whose `config/local.json` then applies; a checkout
  holding `config/gcp-credentials.json` is refused unless `--allow-local-config` says so knowingly.
- **Shared with inferops, owned by this stack.** The backend's Postgres is inferops' own local one:
  `up` checks `pg_isready` on `INFEROPS_PG_ADMIN_URL` (default `postgres://postgres:postgres@localhost:5432/postgres`,
  loopback only) and, when nothing answers, runs `docker network create inferlab` and
  `docker compose -p inferops -f <sibling>/docker/compose.dev.yml up -d postgres`: the same Compose
  project name and network inferops' `bun run dev up` uses, so whichever repository starts the
  container first, both act on one. This repository never stops it. Inside it the backend owns
  only `inferos_<port>` (beside inferops' `inferlab_<offset>` databases), and on disk only
  `.inferops/` (record, log, the revision stamp `db-<database>.json`, the managed checkouts), so a
  `pnpm wt` worktree on another port block has its own backend, database and state without touching
  the main checkout's. `pnpm local help` prints this in brief.
- **No bootstrap, no credential.** The API boots with `NODE_CONFIG_ENV=factory`, an inferops
  config environment that has no secret layer, so inferops runs its stub auth on `config/default.js`
  and decrypts nothing (`lib/ts/backend/config/secret-layer.ts` reports the layer `absent`, which
  is allowed off Cloud Run). The child environment is the shell minus what pnpm injects, a fixed
  list of names inferops' turbo `globalEnv` reads (`NODE_ENV`, `AUTH_MODE`, `WORKTREE_OFFSET`,
  `API_PORT`, `DATABASE_URL`, `DB_SCHEMA`, `PGBOSS_SCHEMA`, `LOG_LEVEL`, `CONFIG_AUDIT`,
  `NODE_CONFIG*`, `GCP_KMS_KEY`), every name the checkout's own
  `config/custom-environment-variables.json` maps into its cascade, and
  `GOOGLE_APPLICATION_CREDENTIALS` (`HOME` stays, so gcloud's well-known ADC file is reachable in
  principle; nothing in the `factory` cascade asks for it). Before anything starts, a credential guard refuses a shell
  holding cloud, deploy or model-provider credentials, by name only (the same names as the coding
  runner's guard plus the cloud ones draft #286 listed).
- **Ports and database.** The API listens on this stack's port + 10000 (8787 → 18787; a
  `pnpm wt` block port 88xx → 188xx, which keeps the block's last two digits, so it never meets an
  inferops worktree's `8080|8000|8001|8090|8081|30xx + offset × 100` bands nor inferops' own InferOS
  sidecar at `8787 + offset × 100`). The database is `inferos_<stack port>` on the shared local
  Postgres (`postgres://postgres:postgres@localhost:5432`, the inferops compose stack;
  `INFEROPS_PG_ADMIN_URL` overrides; the password travels to `psql` as `PGPASSWORD`, never in
  argv), beside inferops' `inferlab_<offset>` databases. When nothing listens there, `up` starts the
  `postgres` service of the **sibling repository's** `docker/compose.dev.yml` (`INFEROPS_REPO`, else
  `inferops` beside the main checkout) under inferops' compose project name, so the container is the
  one inferops' own `platform:up` would start, with its bind mounts in that repository; it never
  runs compose from the removable managed worktree, and refuses with the `bun run dev up` remedy when
  that file is missing. One backend per stack port; a stranger on the backend port is reported as
  `port-in-use-by-other` and never signalled, and a recorded pid whose command line no longer names
  the recorded checkout (a pid reused after a reboot) is a stale record, never signalled either. The
  only databases ever dropped match `inferos_<port>`.
- **What `up` does.** Guard, resolve the checkout, ensure Postgres, then: reuse the database when
  it exists and was prepared at this revision (recorded in `.inferops/db-<name>.json`), else, or
  with `--fresh`, `DROP DATABASE … WITH (FORCE)`, `CREATE DATABASE`, `init-db.sql`; always
  `migrate`, `seed` (acme persona matrix, the `ENG` board) and `seed:reserved` with throwaway keys
  (the reserved tenants, among them grokbot's `GROK` board), run directly with `bun` from the
  migration package as its own scripts name them (no turbo: no daemon, no prefixes). Every step is
  bounded (15 min) and appended to `.inferops/logs/inferops.log`; the first failure stops `up`
  before the API starts. The API is `bun <shared-api>/src/main.ts` in its own process group with
  `API_PORT`, `DATABASE_URL`, `VERSION=inferos-local` and `NODE_CONFIG={"auth":{"sso":
  {"inferosOrigins":["http://localhost:<stack port>","http://127.0.0.1:<stack port>"]}}}`, which
  registers this stack as the `inferos` SSO client's redirect origin in both loopback spellings
  (the gatekeeper builds its `redirect_uri` from `VITE_BACKEND_HOST`). Readiness is `GET /health/ready` answering 200, polled
  every 2 s; only then is `.inferops/backend.json` (0600; pid, ports, database, checkout,
  revision, log, later the wiring) written. An `up` while the backend runs adopts it, unless
  `--fresh`, another `--rev` or another `--dir` was asked for, which needs `down` first. A fresh
  rebuild forgets the old stamp before it drops the database, so an interrupted rebuild is redone.
- **Two wirings, exclusive.** The gatekeeper auto-provisions an account only while no auth origin
  is configured, so per-person sign-in and the stopgap connection cannot be set together.
  `start --inferops` (default) sets `INFERLAB_AUTH_ORIGIN` to the backend and adds `inferops` to
  `AUTH_GATEKEEPERS`; the API endpoint derives from the origin, so `INFEROPS_BASE_URL` stays
  unset (set, `status` would call the stack misconfigured). In the browser, "Continue with
  InferOps" opens the backend's stub `/authorize` page, which lists the reserved sign-in personas:
  `grokbot-owner`, `grokbot-power`, `grokbot-operate` and the canary, internal and load seats. None
  of them holds the acme workspace, so the board a signed-in person reaches is
  `inferops://grokbot.operations/project/board/GROK`. `start --inferops --stopgap` instead mints an
  acme `owner` bearer (`POST /auth/inferlab-login`) and sets
  `INFEROPS_BASE_URL`, `INFEROPS_API_TOKEN`, `INFEROPS_WORKSPACE_ID` (`…0011`) and
  `INFEROPS_WORKSPACE_SLUG=operations`: the ambient account then reads
  `inferops://acme.operations/project/board/ENG` headless (`pnpm local seed`, `pnpm local verify
  --board …`, `dev-verify.ts`). Sign-in needs a revision at or after inferops `3cf153566`
  (#2445, stub-mode reserved-persona sign-in on the central SSO page); an older `--rev` is refused
  for sign-in with that floor named, and works with `--stopgap`. The bearer reaches the gatekeeper
  the way every stopgap token does: `run-dev-server.ts` parks it, mode 0600, in
  `custom-gatekeepers/gatekeeper-inferops/.dev.vars` for the run and removes it on exit; after a
  crash it can stay there, and because that file wins over a generated value, `start --inferops`
  reports it (`existingWiring` reads that file too) instead of silently running on a stale bearer.
  `stop` and a plain `start` forget the recorded wiring; without one, `seed` follows the shell's own
  variables.
- **The live suite.** `eval "$(pnpm -s local inferops env --stopgap)"` (`-s`: pnpm 10 prints a
  script banner on stdout that `eval` would run) exports `INFEROPS_LIVE_*`
  (acme, `ENG`, the `CPOL` and `CODE` projects the suite names, the `knowledge` Wiki workspace), so
  `pnpm --filter @gadgets/integration-tests test:run -- inferops-live` runs against this backend.
  The bearer is a 24 h stub-auth token; `env` prints it and writes nothing itself.
- **Beside inferops' own sandboxes.** inferops has the inverse: `bun run dev inferos --path` makes
  its `bun run dev up` start an InferOS checkout beside its fleet. An inferops worktree (its API at
  `8080 + offset × 100`, database `inferlab_<offset>`, sidecar InferOS at `8787 + offset × 100`) and
  an InferOS worktree with its test backend run on one machine at once without sharing a port, a
  database or a checkout. Neither direction has a CI proof: it would need both repositories
  checked out.

Checked on 2026-11-01 from this checkout (port 8787) against the sibling inferops at the pin
`3dae0f50d`, in a shell reduced to `PATH`, `HOME` and `LANG`: the first `pnpm local inferops up`
took 15.6 s end to end (migrate 6.8 s, seed 0.7 s, reserved seed 2.3 s, API ready about 1 s after
launch; the managed worktree and its `bun install` were already in place from an earlier spike, which
added about 50 s once), and the next `up` after `down` reused the database in 10.1 s (migrate
1.0 s). `inferops verify` read `ENG` (5 states, 6 issues) by bearer and `GROK` (5 states, 4
issues) through the PKCE persona sign-in. `pnpm local start --inferops -- --no-ui-watchers` came up
with all 19 Workers; in a fresh browser context the login page's "Continue with InferOps" opened
`http://localhost:18787/authorize` listing the eight reserved personas, Grokbot Owner returned
through `/connect/handoff` with an account, and the setup page's InferOps connect completed
against the same backend without a second prompt. `pnpm local status` showed the backend row
(`sign-in`, healthy). With `eval "$(pnpm -s local inferops env --stopgap)"`, `inferops-live.test.ts`
ran against the backend: on the bare seeds 11 of its 15 tests pass and 1 is skipped, with `k` and
`l` failing on "Apply an intake's pillars first (pillar.apply)", the prerequisite the suite's own
header names. Met through the InferOps CLI against the backend (`INFEROPS_ENDPOINT` at the API,
`inferops login --persona owner`; `inferops intake apply --file
scripts/consumer/fixtures/intake/acme-field-ops.json --schema-version 1 --synthetic true
--capabilities kanban --capabilities wiki` in `operations`; then in `knowledge` (`…0012`)
`inferops pillar apply` with `{pillars:[{key,title}…]}` from that answer and its `intakeSha256`,
`inferops page create --slug field-service-sop --title … --parent-id <the field-service Master>`,
`inferops pillar add --pillar field-service --document-id <page>`, and `inferops page edit <page>
--expected-version 1 --body …`), `k` and `l` pass. Step `m` failed on every run with "No InferOps
project ENG is available on acme.operations" although the backend answered every project list with
200: carrying the gatekeeper's view in the error showed the stopgap workspace was `knowledge` at that
point, because step j restarts the gatekeeper with the InferMind workspace for the Wiki steps and
nothing restored the project workspace, so the board binding fell through to the mock. Step m now
restores it first (this change); the suite then passes 14 of 15 with step i skipped. With a
repository enrolled in `operations` (`inferops repo create --slug live-suite --git-url
https://github.com/factory-level/inferos.git --default-base-ref main`, its id exported as
`INFEROPS_LIVE_REPO_ID`) step i runs too, and after its stale-dispatch expectation was aligned with
the gatekeeper's post-#188 apply outcomes ("InferOps refused it (STALE_REVISION)") the suite passes
15 of 15. The suite's header still says per-person connect
cannot complete against a stub-auth InferOps (ADR 0012); since inferops #2445 it can, as the browser
check above shows. `pnpm local stop` and `inferops down` left 8787 and 18787 free.
Both directions then ran at once on this machine: this stack and its backend (8787, 18787,
`inferos_8787`) beside an inferops worktree at offset 15 (`bun run dev up --docker`: API 9580,
worker 9590, database `inferlab_15`) whose launcher started a second InferOS checkout as its sidecar
on 10287 with the stopgap wiring. `inferops sandbox status` in that worktree showed its `inferos`
row `ok` with session `stopgap`/`live` against 9580; `pnpm local status --port 10287` in that
checkout showed 19/19 Workers and `pnpm local seed` there connected the account as "InferOps
(localhost:9580)"; here, `pnpm local status` kept its backend row and `inferops verify` still read
`ENG` and `GROK` from 18787. No port, database or checkout was shared. Ctrl+C on the inferops
launcher stopped its fleet and sidecar in 14 s and `stop` + `inferops down` here freed the rest.

Checked on 2026-11-01 from a `pnpm wt new help-check` worktree of this branch (port block 8810,
`.env.worktree` `VITE_BACKEND_HOST=localhost:8810`), in a shell without the agent's
credential-looking names: `pnpm local help` was byte-identical to the main checkout's;
`pnpm local inferops up` was ready after 101 s at `http://localhost:18810` with database
`inferos_8810` at `3dae0f50d`; `inferops status` and `inferops verify` (health, stopgap `ENG`,
sign-in `GROK`) exited 0; `inferops down --purge` left 18810 free, dropped `inferos_8810` and left
only `.inferops/logs/`. The same worktree then served as the sidecar of an inferops worktree
(offset 15) through `bun run dev inferos --path`, which the inferops architecture page records.

The dependency on inferops is a contract, not a code import: its `migration/package.json` scripts
`migrate`, `seed` and `seed:reserved` (and the keys the reserved seed reads), the `init-db.sql`
bootstrap, the `@inferlab/shared-api` workspace's `src/main.ts`, `API_PORT`/`DATABASE_URL`/`NODE_CONFIG`
in its cascade, the `factory` environment having no secret layer, `/health/ready`,
`/auth/inferlab-login` and the central SSO routes. Both the current and the pre-rename layout
(`apps/_shared-api`, `db/init-db.sql`) are found. `scripts/local/inferops.test.ts` runs the
commands against fakes and `verify` against an in-process stand-in for those routes;
`INFEROPS_BACKEND_LIVE=1 node --test scripts/local/inferops.live.test.ts` is the repeatable local
proof against the real sibling repository (its own stack port, 8797 by default, so a developer's
8787 stack is never touched; up, status, adoption, verify, env, down; about 16 s once the managed
worktree exists). It is skipped without the flag and is what to run before claiming the backend
works on a machine.

## Readiness as an agent sees it

`pnpm dev:verify` (`dev-verify.ts`) treats an open port as nothing: readiness is an authenticated RPC plus a board read through a gatekeeper connection. It signs in as the same local user (`login` only; it never creates an account), confirms the InferOps account among the connected accounts, opens the `InferOps Canvas demo` workspace, finds the connection to the board URL (default `inferops://demo.local/project/board/DEMO`), opens a session on it, reads the board (which the gatekeeper records as an observation) and lists the pending actions. The report's `agentView` is what an agent would find: `inferops` (connected, account id, display name, `mock` for the demo host or `live` otherwise), `board` (connection id, `suggestedBindingName` `INFEROPS_BOARD`, `tsType`, project, host, state and issue counts) and `approvalQueue` (reachable, pending count). A failed step is reported as `{ ok: false, step, error }` with the hint to run `pnpm local seed`.

The connection is found through the native action log rather than a file: every read through a connection is recorded as an observation carrying the connection's id and resource URL, so `findConnectionByResourceUrl` pages `listActions` until it meets one. That keeps the lookup in the state a reset clears, and makes seeding idempotent. With `--ensure-board` (what `seed` passes) a missing workspace or connection is created; with `--approval-scenario` one issue move is proposed through the session (the first issue that has a later state in its own workflow) only while no move from that connection is pending, so the approval queue holds exactly one synthetic action to review, repeatably. The mock data source keeps each account's demo board in a Durable Object, so seeded boards and pending moves survive restarts and go away with `reset`.

`packages/integration-tests/__tests__/local-lifecycle-verify.test.ts` runs both operator scripts as subprocesses against the real Workshop and the real InferOps gatekeeper (mock data) under `createTestHarness` with the `NetworkInterceptor` installed: verify fails closed before seeding (naming `signIn`, `inferops`, `workspace`), seeding twice finds the same connection and leaves one pending move, the token and password never reach the output, and the escape list is empty, which is what "an offline fixture run makes no external request" means here. The gatekeeper is validated into its own `.wrangler` by the `build:inferops-gatekeeper` task (after its configurator UI is built) before the suite starts, the same way the fixture gatekeeper is.

## Router-path parity

`startHarness({ router: {} })` (`packages/integration-tests/src/harness.ts`) boots `packages/router` from its checked-in `wrangler.jsonc` as the harness's primary Worker, ahead of the Workshop and the gatekeepers, so the harness URL is the deployment's public origin. The router keeps its production assets stanza (SPA fallback and worker-first paths) with `assets.directory` pointed at `fixtures/router-assets`, a stand-in for the frontend build (a shell, one asset, and a copy of the frontend's `_headers`, which the suite requires to match the shipped file); it binds `WORKSHOP_BACKEND` and one `GATEKEEPER_<binding>` per gatekeeper to the gatekeeper's default export, the bindings the deploy service adds. Without the option the Workshop stays primary, so other suites are unchanged. The router is a Worker input of the suite (`src/worker-inputs.ts`), so watch mode reruns on a router change.

`__tests__/router-parity.test.ts` sends every request to that origin over real HTTP: static assets and the SPA fallback, `Cross-Origin-Opener-Policy: same-origin` on Workshop documents ([platform baseline](platform-pillars.md#cross-origin-opener-policy)), `/api` worker-first, the gatekeeper and unbound gatekeeper routes, the Cap'n Web WebSocket, the InferOps gatekeeper's InferLab sign-in legs (asserting the provider `redirect_uri` is on the public origin), a board read recorded as an observation, one approval applied once, a restart of all three Workers via `server.update` with Durable Object state kept, and a reconnect. Reloads wait with `settled()` and retry side-effect-free phases with `overFreshConnection()`, now exported from `src/rpc-client.ts` and shared with `inferops-isolation.test.ts`, because a WebSocket opened just after a reload can be dropped.

`scripts/preview/smoke.ts` is the cloud half: given a deployed base URL and an optional Access service token (`CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET`), it checks the app shell and SPA fallback, their `Cross-Origin-Opener-Policy: same-origin` header (`opener-policy`), a `/api` WebSocket handshake (upgraded or auth-challenged, never 404 or 5xx), each gatekeeper route answering from a gatekeeper rather than the shell, and, for connect URLs passed with `--connect-url`, the provider `redirect_uri` origin. It only sends GETs and closes the handshake at once, prints a JSON report and exits 0, 1 or 2. Its checks are pure classifiers over a response, which `smoke.test.ts` drives against a local fake server under `node --test`. The [parity wiki](../wiki/local-cloud-parity.md) holds the matrix, the recorded runtime versions and the recipe.

## Check tiers

`pnpm check:fast` is the per-change check. Its input is one of:

- the files changed since the branch's merge-base with `origin/main` (or `--base <ref>`), including staged, unstaged and untracked files;
- with `--uncommitted`, only the working-tree changes against HEAD;
- the paths given, where a directory stands for every non-ignored file in it.

Diffs use `--no-renames`, so a rename checks both the old and the new path's package. A base whose merge-base cannot be found, a `--base` with no value and an unknown option exit 2 rather than reporting no changes.

Each file maps to a check:

- **A workspace package's file** runs that package's `vp run -F <package> --cache build` type-check. That is the per-package step `pnpm lint` runs through `types:check`. Type-checks running at the same time share one `vp run` concurrency budget (`vpRunEnv`'s `concurrentRuns`).
- **Tests:** for each `vitest run` in the package's `test:run` script, with that segment's arguments, checks run after the script's other `&&` segments (the codegen in workshop-backend, the prebuild in integration-tests):
  - Changed test files run directly.
  - Other changed files run `vitest related --passWithNoTests`. If that finds no test file, the config runs in full instead: fixtures, Worker `main` modules and files read at runtime have no static import edge, so "no related tests" proves nothing.
  - A deleted non-test file, or a changed vitest or Vite config, runs every config in full.
  - `vitest related` follows static imports only, so a test reached only through a vitest config's `main` or a file read at runtime can be missed even when some related tests run; the footer it always prints and `pnpm check:full` cover that.
- **A package whose tests aren't vitest, or that has tests but no `test:run`,** gets the type-check only, and its files are listed as not checked.
- **Any `scripts/**` file** runs every `scripts/` `node --test` suite, plus `pnpm types:scripts` for TypeScript.
- **`scripts/consumer/*`, `scripts/dev-server-config.ts`, any `env.d.ts`, settings sources and the configuration reference** run `scripts/consumer/settings.test.ts`, which compares the generated configuration reference with its source.
- **`docs/**`, and a package's own docs** (`*.md` and `README*` at the package root, files under its `docs/`) run `pnpm docs:check`. A package's docs are never a source change, so they never run its configs in full. The `docs/` rule is by path alone: anything under a package's `docs/` counts as documentation, so a `.ts` file placed there would be misclassified and its tests never run. Deeper Markdown is not exempt, because some of it is runtime content (a blueprint's `files/README.md` is bundled into its Gadget), and neither is `wrangler.jsonc`, whose `main`, bindings and flags change what runs.

Packages run in parallel. Within a package, the prelude runs first and the checks then run side by side. That is safe because the backend's codegen scripts rewrite their output only when it changed, so the type-check's second run of them writes nothing.

Failed steps print their full output, every step prints its time, and any failure exits non-zero. A `NOT CHECKED` list then names everything the run did not verify:

- files outside every package check (root configs, the lockfile, skills);
- deleted test suites;
- changed test files that no config ran;
- packages without vitest tests or a `build` task.

When that list is not empty, the verdict says so. The last line always says that dependent packages and full suites are left to `pnpm check:full`.

`pnpm check:full` runs `pnpm lint`, `pnpm docs:check`, every `scripts/` suite (tracked or new) and `pnpm test` in order, stops at the first failure, and prints a timing summary. Every step gets `VP_RUN_CONCURRENCY_LIMIT` from `vpRunEnv({ cap: 4 })`: a value from the shell, `.env.worktree` or `.env` is used as set, and otherwise the machine default is capped at 4, CI's effective value. Other commands keep the whole-machine default. It is the once-per-hand-off run. CI remains the final gate.

Measured on 2026-10-11 on a shared 14-core machine:

- **A workshop-backend test file:** a one-file change takes about 17 s. Most of that is the three-program type-check, which runs in parallel with the test.
- **`src/sharing.ts`:** a change takes about 73 s, because `vitest related` reaches 17 unit and 4 integration files that load the backend.

## Failed-test diagnostics in CI

When the CI Test step fails, the job's last step, `node scripts/vp/last-run-report.ts --since "$RUNNER_TEMP/test-step-started"`, prints that same run's evidence. It runs only after a Test failure. The step before Test touches the marker file.

- **Task outcomes.** One line per task from vp's `last-summary.json`, which vp writes after every run, failed ones included. Each line gives the outcome kind and exit code, so a watchdog's 124 is separated from the siblings it took down when vp cancelled them. vp cancels a run's other tasks with SIGKILL once one fails, so they report 137, the same code an OOM kill gives; when another failure is present the report says so in a `note:` line, and that other failure is the cause. A run whose only failures are 137 gets no note. Commands, read paths, environment and error messages are never printed.
- **Integration phases.** The tail of `packages/integration-tests/node_modules/.vite/integration-phases.jsonl`, with the phases still open when it stopped, the longest gaps between events, and the gap from the last event to the end of the run. `src/phase-log.ts`, a setup file, appends the suite-start, test-start, test-end and suite-end timestamps per worker pid. It writes them to that file only: the idle watchdog resets on any output, so printing them would change which silences it catches. `__tests__/phase-log.test.ts` guards that.
- **Integration shards.** The integration suite's `test` task (`packages/integration-tests/vite.config.ts`) runs three sequential `vitest run --shard=i/3` commands, each under its own 900 s watchdog cap; whole, the suite took 583-890 s on hosted runners against that cap. Each prints every test as it finishes (`--reporter=verbose`), so a healthy silence is bounded by the 120 s test and hook timeouts, and the idle bound is 180 s. The phase log is rewritten by each shard's global setup, so after a failure it holds the failing shard's phases.
- **Same run only.** A summary or phase log older than the marker came from an earlier invocation, such as Build, and is withheld.
- **No change to the job's result.** The report always exits 0, so the job keeps the Test step's status and gains no second failure. It changes no command, timeout, concurrency, permission or trigger.

## Persistent stages

Two long-lived cloud instances, deployed with `pnpm stage:deploy dev|prod`, are described in [stage deploy](stage-deploy.md).

## Configuration

cloudflare.config.ts is authoritative; pnpm configs:generate emits wrangler.jsonc. The default frontend and backend ports are 3000 and 8787; a `pnpm wt` worktree's own come from its `.env.worktree` (see [parallel worktrees](#parallel-worktrees)). That overlay, then a root `.dev.vars`, then a root `.env`, fill variables the shell has not set. Remote Workers AI requires account access. See the [settings](../wiki/configuration-reference.md) and [parity](../wiki/local-cloud-parity.md) wiki pages.

The dev server resolves these before it writes the per-Worker dev configs:

- **InferOps integration.** `resolveInferOpsEnabled` (`scripts/dev-server-config.ts`) takes a version 2 wrapper's `INFEROPS_ENABLED` capability, else the shell's `INFEROPS_ENABLED` (default on), and passes `"true"` or `"false"` to the gatekeeper, which enforces it ([#103](https://github.com/factory-level/inferos/pull/103)). A wrapper that turns the capability on while `inferos.canvas.json` leaves the gatekeeper out stops startup. `INFEROPS_BASE_URL`, and the local-development stopgap `INFEROPS_API_TOKEN` (as a hidden secret, below), `INFEROPS_WORKSPACE_ID` and `INFEROPS_WORKSPACE_SLUG`, pass through from the shell to the gatekeeper; without a base URL the gatekeeper serves its built-in demo data. `MOCK_INFEROPS_SYNTHETIC_ISSUES` passes through the same way and adds a large synthetic `PERF` board to that demo data for performance runs (see [InferOps gatekeeper](inferops-gatekeeper.md)).
- **Sign in with InferLab.** A wrapper's `INFEROPS_AUTH` (or version 1 `features.inferlabLogin`) adds `inferops` to `AUTH_GATEKEEPERS` and sets `INFERLAB_AUTH_ORIGIN`; in-repo, both come from the shell. An inconsistent combination stops startup. Details are in [consumer configuration](consumer-configuration.md#inferops-backed-sign-in).
- **Gatekeeper credentials stay out of Wrangler's output.** Wrangler prints a worker's `vars` in full in its startup bindings table, so `run-dev-server.ts` moves `CLIENT_SECRET`, `INFEROPS_API_TOKEN` and `MCP_PORTAL_TOKEN` out of each generated gatekeeper config (`splitGatekeeperSecrets`, `scripts/gatekeeper-dev-secrets.ts`). It writes them instead to that gatekeeper's gitignored `.dev.vars`, which Wrangler loads as secrets and lists as `(hidden)`. A key the gatekeeper's own `.dev.vars` already sets keeps the developer's value (`withoutLocalOverrides`), as it did when the generated value was a plain var that file overrode, so a local `CLIENT_ID`/`CLIENT_SECRET` pair stays matched. `installDevVarsSecrets` (`scripts/local-secrets.ts`) appends to an existing file without overwriting it, protects it (0600), refuses a symlink, and removes only its own addition on exit or interruption, keeping edits made meanwhile. `dotenvQuoted` writes each value in a form Wrangler's bundled dotenv parser reads back exactly, and refuses, before anything is written, a value no form can hold: a carriage return, or `'`, a backtick and `"` or `\` together. `gatekeeper-dev-secrets.test.ts` covers the split, round-trips through a copy of that parser, the refusals, the local override and an interrupted run, with synthetic sentinels. `pnpm check:dev-secrets` (`scripts/check-gatekeeper-dev-secrets.ts`) starts Wrangler on a minimal two-worker fixture with sentinel values, never a real credential. It checks that the gatekeeper worker receives every secret, that each is listed as hidden, and that no sentinel appears in the output.
- **ChatGPT plan usage.** `ENABLE_OPENAI_ASSISTANT_PLUGIN=true` starts the local Bun companion and wires it to the backend; `ANTHROPIC_API_KEY` enables managed local API-key models. Both write their secrets to the backend's `.dev.vars` and remove them on exit ([#40](https://github.com/factory-level/inferos/pull/40)). See [ChatGPT connection](chatgpt-connection.md).
- The backend always runs with `DEV` set, so UI flags resolve to their `dev` values.

## Divergences from Design

- Wrapper gatekeepers are discovered for local development only. The release manifest does not package them (cloud parity, [#11](https://github.com/factory-level/inferos/issues/11)), the gatekeeper UI pre-flight (`vp run build:configurator`/`build:app:dev`) covers only workspace packages, and a wrapper gatekeeper's dependencies must resolve from the wrapper, since it is not a package of the pinned workspace. A reviewed topology parity contract remains planned.
- A generated wrapper exposes `pnpm local` by delegating to the pinned operator (see [consumer configuration](consumer-configuration.md#data-and-control-flow)), which runs from the submodule: `status` lists the Workers the pinned checkout would bind rather than the wrapper's custom Workers and gatekeepers, and `status` reads InferOps connection variables from the shell and the submodule's local env files, not the wrapper's.
- `stop` relies on the dev server's record file; a stack started by other means (or before this change) is reported but never signalled. For the same reason `status`, `seed` and `verify` treat such a stack as `port-in-use-by-other`: ownership is the record's live pid and port, not an identifying endpoint, so a reused pid could still pass for this checkout's server. Startup-failure cleanup remains the dev server's own responsibility (its pre-flight and signal handlers), not a lifecycle command.
- The cloud smoke recipe has not been run against a Cloudflare deployment, and no CI job runs it; Cloudflare Access, real OAuth provider registration and deployed bindings remain unproven. A wrapper's own gatekeeper is not booted by the router-parity suite (it needs a generated wrapper and its build); its routing rests on the same `GATEKEEPER_<NAME>` rule and on `scripts/consumer/gatekeepers.test.ts`.
- Offline interception of external traffic is enforced in the integration harness, where Worker subrequests pass through Node. `pnpm local verify` against a running Wrangler cannot intercept the Workers' own traffic; it reports the configured mode instead.
- `seed` creates the demo canvas screen only when `inferos.canvas.json` declares one; the synthetic board itself comes from the InferOps gatekeeper's mock data, which is the "mock business operations" the MVP note on #10 excludes from the final walkthrough.
- The factory `dev` sandbox (`scripts/local/factory.ts`, [software factory](factory.md)) runs this test backend by default and wires InferOS to it with the same sign-in wiring; its checkout and image modes remain opt-in for a bootstrapped checkout or a prebuilt image. The `local-inferops-backend` skill is the runbook agents follow for the backend alone, `factory-sandboxes` for the sandbox around it.
- The test InferOps backend is the API alone: no InferOps web clients and no pg-boss worker. The gatekeeper's routes (board, issues, transitions, approvals, Wiki) complete without the worker; Operate cards, webhook delivery and the email lane do not run there. `pnpm local inferops verify` proves the API as the gatekeeper calls it, not the browser flow end to end; the browser step stays a person's check.

## Open Questions

- Watch: `packages/gatekeeper-google`'s `vitest run -c vitest.worker.config.ts` segment goes silent for 19–27 s at a time, and the silences have been growing across runs. It still runs under `with-timeout.ts`'s default 60 s idle bound. This is an observation only; nothing has been changed. If the gap keeps growing, that segment needs the object form of `TestCommand` with a higher idle bound, or a look at what it waits on.

- Whether the shared vp task inputs (`scripts/vitest-task-vite-config.ts` and the per-package `cache.input` lists) should exclude `**/node_modules/.bin/**`. pnpm's shims embed the checkout's absolute path, which makes every task entry checkout-specific and defeats `pnpm wt`'s cache seeding. The shims' targets under `node_modules/.pnpm` are still tracked as reads.

- Choose the wrapper configuration schema after comparing the upstream starter contract with this fork.
- Whether wrapper gatekeepers should stay behind `features.customCloudflareCode`, which the design describes only for the extension manifest, or get their own switch.
- Cloud auth and real binding parity still need proof: whether the smoke recipe should become a gated CI job against disposable previews.

## Evidence

See [source ledger](../wiki/research-sources.md) for sibling repository revisions and official references.
