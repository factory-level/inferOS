---
title: InferOS platform baseline
design: https://github.com/factory-level/inferops/blob/develop/docs/human/architecture/inferos/platform-pillars.md
covers:
  - packages/workshop-backend
  - packages/workshop-frontend
  - packages/workshop-shared
  - packages/router
updated: 2026-12-21
---

# InferOS platform baseline

## Overview

InferOS is a Cloudflare Workers application with a browser SPA and sandboxed Gadgets. This page describes the native mechanisms every pillar builds on, separately from the [intended pillars](https://github.com/factory-level/inferops/blob/develop/docs/human/architecture/inferos/platform-pillars.md). Each topic page records what its pillar has implemented; the [implementation roadmap](../wiki/implementation-roadmap.md) tracks merged work against the MVP walkthrough in [#1](https://github.com/factory-level/inferos/issues/1).

## Components

| Path | Responsibility |
| --- | --- |
| `packages/router` | Public assets and path routing to backend/gatekeepers |
| `packages/workshop-frontend` | Client-side React application and sandboxed iframe hosting |
| `packages/workshop-shared` | Cap’n Web and gatekeeper contracts |
| `packages/workshop-backend` | Kernel, native agents, persistent state and capability issuance |
| `packages/gatekeeper-*` | Configured external-service Workers; gatekeeper-kit is a library |
| `custom-gatekeepers/gatekeeper-*` | This fork's own gatekeepers, currently `gatekeeper-inferops` |

## Data and Control Flow

The browser connects to the kernel over persistent Cap’n Web RPC. Gadgets execute within sandbox boundaries and use explicitly granted bindings. Gatekeepers mediate external data and actions; observed reads and approval queues are existing mechanisms. Blueprint artifacts carry code and required bindings, not credentials or live state. Admin policy controls offered resources and auto-provisioning, while sign-in policy stays in environment configuration.

InferOps is a separate transactional application. InferOS reaches it only through the fork's InferOps gatekeeper, with each person's own InferLab session ([InferOps gatekeeper](inferops-gatekeeper.md)), and shows boards through the Kanban blueprint and the canvas ([InferOps canvas](inferops-canvas.md)) and the operate session ([Operate mode](operate-mode.md)). AI Trader's registry is reusable evidence, not installed code. See the paired topic documents for inspected paths and gaps.

### Chat Markdown rendering

Every chat surface that shows agent- or tool-originated text renders it through `MarkdownMessage` (`packages/workshop-frontend/src/features/chat/messages/MarkdownMessage.tsx`): assistant messages and their reasoning (`ThinkingTraceRow`), action and observation descriptions (approval cards and `ToolGroupRow`), compaction summaries, and the provisional streamed text and reasoning. User messages use it too. It renders with `react-markdown` and `remark-gfm` under `skipHtml`, so raw HTML (`<img>`, `<picture>`/`<source>`, `srcset`, inline `style` with `url()`, `<video poster>`) never reaches the DOM, and no override emits a `style` attribute.

Such Markdown makes no network request without an operator click. A Markdown image (inline or reference-style) never becomes an `<img>`: an `img` override renders an inert placeholder with the alt text and, for an http(s) URL, the URL's hostname. Only an http(s) URL, checked by `safeExternalUrl`, also makes the placeholder a link that opens the image in a new tab with `rel="noopener noreferrer"`; the image is never loaded into the page, even after the click. A `data:`, `javascript:`, relative or other non-http(s) URL leaves a placeholder with no action. An image inside a link stays inert, so the enclosing link (itself filtered by `safeExternalUrl`) remains the only action. `features/chat/messages/MarkdownMessage.test.tsx` and `ChatInterface.imageEgress.test.tsx` check each surface (including an operate console tool's framed output and error and the reply after them) against spies on `fetch`, `Image`, the `src`/`srcset` setters and `setAttribute`.

The InferMind Wiki widget (`WikiMarkdown`) also uses `skipHtml` and renders an image as its alt text only ([InferOps canvas](inferops-canvas.md)). The top-bar notice and announcement banner render admin-configured Markdown, not agent or tool text.

### Cross-origin opener policy

Every Workshop document is served with `Cross-Origin-Opener-Policy: same-origin`. The owner decided this on 2026-10-09 for MVP-26. Gadget frames on operate and canvas pages run with `sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"` (`GadgetUI.tsx`) so that a Gadget's `target="_blank"` links work. Without this policy, a popup a frame opened kept `opener.top` and could post to the Workshop page and its other frames. Under `same-origin` the Workshop sits in a browsing context group of its own. A popup opened from a cross-origin frame (a sandboxed Gadget's opaque origin) is placed in another group: `window.open()` returns `null`, the popup's `opener` is `null`, and no reference between them survives. `same-origin-allow-popups` keeps those references, so it does not help here. A Gadget's `target="_blank"` links still open.

The header reaches documents by three routes:

- **Static-asset navigations** (the app shell, every client route through the single-page-application fallback, and assets) take it from `packages/workshop-frontend/public/_headers` (`/*`). Vite copies that file into `dist/`, and Workers Static Assets applies it. Under single-page-application handling no asset path is a 404, so a missing path gets the shell with the header.
- **Worker-served documents** come from the router (`packages/router/src/index.ts`): the `/gatekeeper/*` connect and error pages (including gatekeeper-kit's handoff page), `/extensions/*` pages, the router's own 404s, and in dev whatever the backend serves when there is no `ASSETS` binding. The router sets the header on any `text/html` or `application/xhtml+xml` response it returns, and replaces whatever policy the serving Worker chose, because the page shares the Workshop's origin. RPC, WebSocket upgrades, JSON and bodiless redirects pass through unchanged. Asset responses already carry the header and are not rewritten.
- **The Vite dev and preview servers** set it through `server.headers` and `preview.headers` in `packages/workshop-frontend/vite.config.ts`.

Nothing in the repository reads `window.opener`. Connect and sign-in popups are disowned before they are navigated (`openDisownedPopup` in `connectHandoff.ts`), and gatekeeper-kit's connect pages carry no opener or message transport. Both flows complete under the policy: the nonce is kept in the popup's own sessionStorage, and the handoff page still closes itself. The tab can see two differences. Its popup handle reads `closed` as soon as the popup leaves the Workshop origin; `OAuthButtons` already treats that as "not necessarily cancelled". And `openConnectWindow` can no longer close a stale connect popup, so a second connect click opens a new popup beside the first. Popup names are fresh per flow, so the first was never reused, and in Chromium 153 its close was already ignored. See [the connect handoff](../connect-handoff.md#why-not-postmessage-an-opener-or-a-broadcastchannel).

Verification: `router.test.ts` covers the router rewrite; `vite.config.test.ts` covers the dev and preview config and the `_headers` rule; and `router-parity.test.ts` runs the production router over real HTTP with a fixture `_headers` that must equal the shipped one. That run checks the shell, deep links, the fallback for a missing asset, the router's 404s, the gatekeeper's invalid-link page and handoff page, and `/api`. `pnpm run-local` serves `dist/` through the same Wrangler asset worker. `scripts/preview/smoke.ts` checks the header on a deployed instance (`opener-policy`). The popup behaviour was checked in Chromium 153 only (Playwright, outside the repository, which has no browser tests). Firefox and WebKit are unverified: the connect flow relies on the popup's sessionStorage surviving the browsing-context-group switch, which has not been checked there, and who runs that check is not yet decided.

### InferEval capture

Agent work can record InferEval operational evidence (`operational-event.v1`) through the shared `@inferlab/infereval-capture` package (FAC-451), so the same workload is measured the same way as in InferOps. `packages/workshop-backend/src/infereval-capture.ts` binds the package's ports once per isolate (`workshopCapture(env)`); the agent loop and the Overseer call its `CaptureRun`, `Capture.model` and `Capture.attempt`. The plan, inventory and gaps are in [the capture binding plan](../infereval-capture-binding.md).

- **What is recorded.** Each agent turn is one run (`runId` = the turn's `captureRunId`, `episodeId` = `<workspace>:<chat>`): the offered tool catalog, every model step and compaction (`capturedHandle` wraps the turn's `ModelHandle.stream`), every tool call and its result, error or rejection (pi's `tool_execution_*` events, beside the existing trace spans), and the approval request of each action the turn queues, keyed by the action id and the call that queued it. The decision on that action comes later, usually in another request, so it is recorded as a new epoch of the same run (`overseer.action.decision`): the approval decision with who decided it (`decided_by`: a person, an auto-approval rule, or the system for an expiry), then `action.committed`; `action.unknown` when the apply could not say whether it took effect; `tool.error` (or `tool.denied` for a permission or policy refusal) keyed by the action when it certainly did not. Outside the turn, each one-shot helper's request (binding name, thread and gadget title) and each call of an AI model binding is its own model epoch (`Capture.model`, whose completion mapper carries the same measurements; a binding's session reports them through `runMeasured`, and the gadget still sees only the text); each hook firing, scheduled delivery, system or workflow run and personal workflow advance is one `Capture.attempt`; an observation is `tool.authorized` in the agent's turn or the run's attempt that made it, and a gadget's observation made outside any run for an outside client that relayed its run and call (`ObservationDescription.origin`, an unverified join label) is a run of its own under the gatekeeper's verified scope, linked by `origin_run_id`/`origin_call_id`; and an Operate console command's approval is recorded in the console's workspace, linked to the agent's turn and call by `origin_run_id`/`origin_call_id`. Reverts are not recorded: nothing in the kernel calls a gatekeeper's `revertAction`. No provider message or prompt text beyond the package's own payload rules is added.
- **Model measurements.** Every model call records the model requested and the one that answered, pi's usage and a price receipt from pi's own pricing (`piPrice`): pi's cost as a billed SDK estimate; on the ChatGPT plan a null amount with pi's API-rate estimate beside it, since plan usage is never spend; `unavailable` only for a model pi has no rates for.
- **Who it is attributed to.** A run is captured only when the connections it can reach (a chat's bindings, a gadget's visible bindings, or an Operate command's own connection) resolve to exactly one company and Space through connections whose gatekeeper verified them (`captureScope` on `getGatekeeperClassFor`, stored on the connection record) — today only the InferOps gatekeeper reports one. No verified connection, or two Spaces, leaves the run unmapped and nothing is recorded. The person is named only through the initiator's own connection, so runs no person started name none.
- **Policy.** Whether and how much to record is the provider's answer: `remotePolicy` over the verifying connection's `readCapturePolicy` relay, cached in the `BLUEPRINTS` KV under the reserved `.infereval-policy/` prefix. Any failure, timeout or malformed answer is "off".
- **Where it goes.** Into the deployment's own spool, `InferEvalSpoolDurableObject` (`src/infereval-spool.ts`), one per deployment: each final event as the collector encoded it, refused past the configured per-event and total byte bounds (64 MiB at most) and deleted at its retention, capped by the configured hours. Nothing is uploaded off the account; an admin exports a run's or a time window's events, at most 1000 at a time as JSONL, through `AdminApi.exportInferEvalCapture`.
- **Default off.** Nothing is installed unless `INFEREVAL_CAPTURE` holds a valid collector configuration whose scopes admit the run. Every capture call is fail-open for the agent: a capture failure never changes a turn.
- **Tests.** `__tests__/infereval-conformance.test.ts` runs the package's canonical workload through `runAgent` with the real Overseer and pi's faux model, and checks it with the package's `assertConformance`; the canonical tool is offered through `runAgent`'s test-only `extraTools`, which no production caller passes (`infereval-capture.test.ts` checks the callers). The same file covers the real `executeCode` path, approval and decision epochs, and unmapped scopes; `infereval-capture-sites.test.ts` covers each other site group, each with its unmapped case; `infereval-spool.test.ts` covers the spool's byte bounds, retention and bounded export.

### Changes to upstream frontend files

This fork changes some Cloudflare OS files in place, which an upstream merge has to carry over:

- `packages/workshop-frontend/src/FeatureFlagsContext.tsx`: while a replacement authenticated stub reloads the UI feature flags, the provider keeps the flags it last loaded when the stub is for the same account, so a reconnect does not switch flag-gated surfaces off and on (unmounting the Operate shell and closing an open host board). For another or an unknown account it uses the defaults at once, as upstream does for every replacement. Upstream always used the defaults until the new stub answered.
- `packages/workshop-frontend/src/useAuth.ts`, `AuthContext.tsx`, `ProtectedRoute.tsx` and `routes/__root.tsx`: `useAuth` returns `accountKey`, an opaque object that is the same while the stub is re-authenticated with the same token and null without one (CF Access), and `AuthProvider` exposes it to the flags provider.

See *Reconnect* under [InferOps canvas](inferops-canvas.md#host-rendered-board) for why.

## Configuration

`INFEREVAL_CAPTURE` (backend, unset by default) is the InferEval collector's JSON configuration; unset or invalid leaves capture off (see [InferEval capture](#infereval-capture)). Worker cloudflare.config.ts files generate committed wrangler.jsonc files. Router/backend service bindings and deployment input metadata determine installability. The development runner uses Wrangler/workerd; see [local development](local-development.md).

## Divergences from Design

Partly implemented, all without live acceptance: the InferOps gatekeeper (per-person accounts, governed reads and writes), the canvas and Kanban, attributed board activity, the operate session, local lifecycle commands, and ChatGPT plan usage through a local companion only. Not implemented: a Cloudflare-hosted ChatGPT connection, reusable authoring qualification, the complete consuming-repository skill suite, wrapper topology and cloud parity, and the InferMind Wiki host. The research wiki is a documented decision aid, not implemented vertical functionality. InferEval capture covers agent turns and their actions only: one-shot model helpers, gadget model bindings, hook and scheduled runs, and observations are not routed yet, and there is no production sink ([capture binding plan](../infereval-capture-binding.md)).

## Open Questions

Follow-up, not yet done: the host page's only CSP is `frame-src srcdoc:` (`packages/workshop-frontend/index.html`), so nothing but the chat Markdown placeholder stops a future code path from loading an arbitrary image. An `img-src` policy would need these origins, inventoried on 2026-10-09 by grepping `packages/workshop-frontend/src` for `<img`, `srcSet` and CSS `url(`:

- Person and account avatars from sign-in providers and the deployment: `components/Avatar.tsx:33`, `components/PersonAvatar.tsx:72`, `components/UserMenu.tsx:27`, `Activity.tsx:849`, `SettingsPage.tsx:396`, `gatekeeper-modal/AccountChooser.tsx:27`, and the local onboarding preview at `OnboardingWizard.tsx:418`.
- Vendor and gatekeeper logos and icons, whose URLs gatekeepers declare: `BlueprintLandingPage.tsx:1263`, `components/BlueprintCard.tsx:66`, `components/auth/OAuthButtons.tsx:161`, `components/ConnectConnectorModal.tsx:190` and `:217`, `GatekeeperModal.tsx:982`, `:1061` and `:1098`, `AdminPage.tsx:887` and `:941`, `components/GatekeeperIcon.tsx:32`, `gatekeeper-modal/AccountChooser.tsx:29`, `routes/gatekeepers.tsx:68`, `features/chat/messages/CapsuleMention.tsx:14`, and the CSS `url()` logos and icon masks in `components/AppShell/SidebarGatekeeperApps.tsx:10` and `features/chat/composer/inline-items/ComposerMirror.tsx:18`.
- Blueprint screenshots and previews, same-origin or `blob:`: `BlueprintLandingPage.tsx:1168` and `:1196`, `BlueprintModal.tsx:390`, `BlueprintsPage.tsx:168`, `components/BlueprintPreviewImage.tsx:22`.
- Chat attachments as `blob:` object URLs: `features/chat/attachments/ChatAttachmentThumbnail.tsx:31`, `features/chat/attachments/AttachmentPreviewModal.tsx:95`, `features/chat/composer/attachments/ComposerAttachmentTray.tsx:23`.
- The deployment's site logo: `components/SiteLogo.tsx:24`.

Vendor logos and avatars come from third-party hosts that are not known at build time, so the policy's shape (an allowlist, a same-origin image proxy, or `data:`/`blob:` plus the deployment origin) is undecided.

The opener policy in deployments built by the release pipeline is also an open question:

- Deployments built by the release pipeline ship `_headers` as an ordinary asset in the router's asset manifest (`scripts/release/manifest-lib.ts` carries only `not_found_handling` and `run_worker_first`). Whether the deploy service turns it into header rules, as `wrangler deploy` does, is unverified. Until it does, `smoke.ts`'s `opener-policy` check is the way to confirm a deployed instance. If it does not, the fallback is to route document navigations through the router with `run_worker_first` patterns so `withOpenerPolicy` sets the header; that costs a Worker invocation per navigation and needs an owner decision before it is adopted.

See each [draft pillar](https://github.com/factory-level/inferops/blob/develop/docs/human/architecture/inferos/platform-pillars.md) and the [roadmap](../wiki/implementation-roadmap.md).

The consumer bootstrap, parser and skills are described in [consumer configuration](consumer-configuration.md); applied profiles and styling ([#35](https://github.com/factory-level/inferos/issues/35)) are still outstanding.
