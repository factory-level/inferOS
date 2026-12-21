# InferOS discovery fixture

An ephemeral InferOS for the InferOps discovery suites (FAC-477 to FAC-481). It runs the real
Workshop, the real InferLab sign-in gatekeeper and the real InferLab operations gatekeeper on workerd, under wrangler's
`createTestHarness`, the same way `src/harness.ts` boots them for this package's own suites. A
token-guarded `/__fixture/*` surface seeds and changes native state. The InferOps suites call
the Workshop's production discovery endpoints (`/api/discovery-authority/v1`,
`/api/discovery-bindings/v1`) and its Cap'n Web API.

This is test code only. Nothing here is imported by a production package, and the control
surface exists only in the Worker this directory builds.

## Prerequisites

Everything comes from the checkout; nothing is copied in from elsewhere.

1. `pnpm install` at the repository root (Node 24, pnpm as `packageManager` pins).
2. Without `--prebuilt`, `start.ts` builds what a clean checkout lacks, in order:
   - `packages/typed-storage/dist` (`tsc`), which the Workshop imports;
   - `packages/workshop-backend/src/generated/bundled-blueprints.ts`
     (`node scripts/build-bundled-blueprints.ts`, as `test:integration` runs it);
   - the Workshop's validated Worker (`pnpm run build:worker`);
   - the sign-in gatekeeper's validated Worker (`capnweb-validate build`);
   - the operations gatekeeper's configurator UI modules (`vp run build:configurator`) and its
     validated Worker (`capnweb-validate build`).

   `--prebuilt` skips those and refuses to start, listing what is missing, if any output is absent.
3. For `--frontend` (the FAC-479 browser run) only: Playwright's Chromium for workshop-frontend,
   `pnpm --filter @gadgets/workshop-frontend exec playwright install chromium`.

Running `workshop-backend`'s own vitest suites also needs `packages/typed-storage/dist`.

## Run it

From `packages/integration-tests`:

```sh
node discovery-fixture/start.ts                 # rebuilds the validated Workers first
node discovery-fixture/start.ts --prebuilt      # reuses .wrangler/validate builds
node discovery-fixture/start.ts --frontend      # also serves the InferOS frontend (FAC-479 browser run)
node discovery-fixture/start.ts --dir /some/dir --keep
```

It prints the fixture directory and `DISCOVERY_FIXTURE_READY`, then runs until SIGINT or SIGTERM.
On exit it stops workerd (and Vite) and removes the directory unless `--keep` is given.

In InferOps, `bun scripts/discovery-native-suites.mjs --inferos <this checkout>` starts this
fixture, gives each suite its own disposable database, runs the suites, prints pass/fail counts
and stops everything. See InferOps `docs/agent/architecture/discovery-native-fixture.md`.

## The fixture directory

The InferOps suites read it through `FAC477_NATIVE_FIXTURE`, `FAC480_NATIVE_FIXTURE`,
`FAC478_NATIVE_FIXTURE` and `FAC478_COMPANION_NATIVE_FIXTURE` (all the same directory).

| File | What it is |
| --- | --- |
| `origin` | The Workshop's origin, `http://127.0.0.1:<port>` |
| `control-token` | The bearer for `/__fixture/*` (mode 0600, new on every start) |
| `client.mjs` | `callNative(origin, token, method, args)` and `useNativeApp(origin, token, workspaceId, gadgetId)` over the Workshop's own Cap'n Web API |
| `browser.mjs` | The FAC-479 real-browser pilot (Playwright, needs `--frontend`) |
| `frontend-origin` | The InferOS frontend's origin, with `--frontend` |
| `browser-input.json` | Written by the keyword suite's browser test for `browser.mjs` (mode 0600); `browser-failure.png` lands beside it on a failure (kept only with `--keep`) |
| `work-manifest.json` | Written by the companion suite itself |

## Control surface

Every call is `POST <origin>/__fixture/<action>` with `authorization: Bearer <control-token>` and
a JSON body. A missing or wrong token, or another method, gets 404. A failed action returns 500
with the error message.

### `seed`

Body: `{subject, spaceId, secret, config}`, where `config` is the Workshop's `DISCOVERY_AUTHORITY`
and `secret` its `DISCOVERY_AUTHORITY_SECRET`. Each seed replaces both and creates fresh objects:

- The person's Workshop account, keyed on the InferLab subject `{config.viewerIssuer, subject}`
  as a gatekeeper sign-in keys it (`subjectAccountName`).
- A scratch workspace in InferLab Space `spaceId`, with two permanent gadgets created through
  `Overseer.createGadget`: "Site handover" and "Unselected scratch app". The workspace is
  marked active, so both appear in the person's Outputs.
- An independent uploaded Blueprint (`User.importBlueprint`), in no workspace.
- A second workspace that publishes a Blueprint (`propagateBlueprint`), as a gadget's Publish
  does. The fixture seeds a synthetic PNG in its screenshot R2 key, for the production screenshot
  route and authorized chat preview tests; it is not evidence of a live app UI.

Both gatekeepers are configured with `config.viewerIssuer` as `INFERLAB_AUTH_ORIGIN` and
`config.tenantId` as `INFEROPS_COMPANY`. The operations gatekeeper also gets `config.ownerKey` as
`INFERLAB_DISCOVERY_OWNER` and a fixture `INFERLAB_OPERATIONS_SECRET`; the sign-in gatekeeper has
no discovery setting, because signing in grants nothing.

Returns `{gadgetKey, blueprintKey, containerKey, gadgetId, sourceBlueprintKey, sourceContainerKey}`:
the "Site handover" locator, the uploaded Blueprint, the scratch workspace id, the gadget id, the
published Blueprint and the workspace that publishes it.

### `sign-in`

Body: `{subject, refreshToken, withoutBacking?, backingSubject?}`. Returns exactly `{token}`, a
Workshop session token (`<account>:<secret>`).

The session is backed by a kept InferLab sign-in holding `refreshToken`, an InferOps refresh
token the test opened. The gatekeeper's test-only `DiscoveryFixtureSignIn.mint` puts it into a
fresh `SignInAttempt` and returns the same `InferLabAccount` an authorization-code exchange
would. From there it is all production code: session checks refresh and rotate the token
against InferOps, and sign-out ends it. The session only says who the person is: the discovery
editor needs their operations connection (`connect-operations`) as well.
`withoutBacking` opens a session with no backing. `backingSubject` backs it with another
person's subject.

### `connect-operations`

Body: `{subject, refreshToken, connectionSubject?}`. Returns `{accountId}`, the Workshop's
connected-account id. It replaces any operations connection the person had connected before.

Connects the person's InferLab operations connection (FAC-235), which the discovery editor sends
every request over (`User.discoveryEditor`, review H2 on inferOS#549). `refreshToken` is an
InferOps refresh token the test opened as an operations connection: an InferOS child session with
`operations_connection` (FAC-435), as the connect's code exchange with the operations secret opens
one. The operations gatekeeper's test-only `DiscoveryFixtureOperations.mintConnection` installs it
in a fresh `OperationsAccount` with an already expired access token, so the first use refreshes it
against InferOps, and the Workshop keeps the `OperationsUser` it returns as a connected account of
vendor `inferlabops`. `connectionSubject` connects another person's subject; the Workshop refuses
discovery with it. A sign-in session's refresh token here is refused by InferOps, which accepts
discovery only from an InferOS operations connection.

### `control`

One or more of these keys per body, applied in this order:

| Key | Effect |
| --- | --- |
| `role: "use" \| "build" \| "none"` | Hands the scratch workspace to a steward account and gives the person that grant: use of "Site handover" only, build of the workspace, or nothing |
| `restoreOwner: true` | Makes the person the owner again and removes their collaborator grant |
| `reader: {subject, role}` | Creates that person's account if needed and grants them `use` (of "Site handover"), `build`, or removes the grant with `none`. The current owner is the sharer |
| `spaceId` | Moves the scratch workspace to that Space (a new Space binding version) |
| `revision` | Sets "Site handover"'s head commit, as a commit would |
| `blueprintLifecycle: true` | Removes the uploaded Blueprint from the library (owner deletion) and uploads it again with the same id |
| `sourceTransition` | Drives the published Blueprint in its workspace (below) |
| `ownerDeletion` | Drives the owner's deletion of the published Blueprint (below) |
| `origin: "template" \| "imported" \| "agent-created" \| "agent-pending"` | Creates a new app in the scratch workspace through `createGadget`, then leaves that origin's trace on its record (a template's upstream, an import's upstream, none, or an unaccepted agent app). Returns `{ok, gadgetKey}`. Needs the person to own the workspace |
| `removeApp: "<gadgetKey>"` | Deletes an app made with `origin` through the real Workshop API (the seeded "Site handover" is refused). InferOS records a `deleted` signal in its outbox, which the fixture does not relay: a test that needs it posts the owner's signed signal to InferOps itself |
| `missingWorkspace: true` | Returns `{ok, containerKey}`: a well-formed workspace ID that was never created, the same native state as a workspace wiped after deletion. An entry rebound to `<containerKey>.1` has no source |

`sourceTransition`:

| Step | Effect |
| --- | --- |
| `dirty` | Republishes and holds the publication at its KV write |
| `retire` | Retires the publication and holds it at its KV delete |
| `resume` | Releases a held `dirty` or `retire` and waits for it |
| `fail-dirty` | Republishes with the KV write failing once; the publication stays dirty |
| `fail-retire` | Retires with the KV delete failing once; the publication stays retiring |
| `retry` | Finishes a retiring publication, otherwise publishes the current record again |
| `republish` | Publishes again: a new version, or the same id after deletion. Fails (500) while owner deletion holds the fence |

`ownerDeletion` (`User.deleteOwnedBlueprint` of the published Blueprint):

| Step | Effect |
| --- | --- |
| `pause` | Starts the deletion and holds it at its KV delete |
| `resume` | Releases it and waits |
| `fail` | Runs it with the KV delete failing once; the deletion stays pending |
| `retry` | Runs the deletion again |

Holding or failing a KV write or delete is the same isolation the unit suites use
(`__tests__/discovery-authority.test.ts`), applied to the real local KV binding.

## Limits

- The seed and the control state live in the Worker isolate's memory. A workerd restart forgets
  them: restart the fixture and seed again. Durable Object storage persists only while the
  fixture runs.
- One seeded person per fixture at a time. A suite's seed replaces the previous suite's state,
  so run the suites one after another.
- Gadgets have no code and no bindings, and Gadget execution is off. `useNativeApp` opens the
  workspace and the app through the Workshop's sharing checks and reads the app's UI bundle. It
  does not run the app.
- The sign-in and the operations connect skip InferOps' `/authorize` page and code exchange.
  Those are covered by gatekeeper-inferlab's `__tests__/inferlab-sign-in.test.ts` and
  gatekeeper-inferlabops's `__tests__/connection.test.ts`.
- These files are not in this package's `tsc` project. Wrangler bundles the three entries, and
  Node strips the launcher's types.

### Saved chat references and native approval

The native chat integration can launch the real Workshop frontend and Chromium against its
workerd harness. From the InferOS repository root, after the integration worker prerequisites:

```sh
INFEROS_DISCOVERY_CHAT_BROWSER=1 pnpm exec vitest run --root packages/integration-tests __tests__/workshop-discovery-reference.test.ts
```

Set `INFEROS_DISCOVERY_CHAT_SCREENSHOT` to an absolute `.png` path to retain the final view,
its `-pending.png` approval view, and a `-failure.png` view if the browser fails. The fixture starts
and stops Vite on a free loopback port. Session credentials travel over the child process's stdin.

The scripted model reads discovery through the actual InferLab MCP gatekeeper and saves the
reference in native chat. The browser loads that saved chat, renders its labelled summary,
uses Open through the resolver, and approves a separately requested program action through the
native approval tray. The parent asserts that the exact program call runs once after approval.

The central MCP service, browser preview/resolver responses and model are synthetic. Browser
bootstrap receives the already-completed native test login; central browser SSO is not exercised.
The real frontend, native chat persistence, gatekeeper and approval queue run unchanged. External
browser requests are blocked. This check is distinct from connected InferOps search acceptance.

The optional connected widget test is orchestrated by InferOps's `chat` suite with
`FAC486_INFEROS_CHECKOUT=<this checkout>` and its Work browser build. It supplies
`INFEROS_DISCOVERY_CENTRAL_ORIGIN`, `INFEROS_DISCOVERY_CENTRAL_QUERY` and synthetic
`INFEROS_DISCOVERY_FIXTURE_SCOPE` IDs. The central origin must be loopback. The test reads the real
central MCP search result and preview/open APIs, then opens the actual template details page and
selects a live synthetic record. Native OAuth/bootstrap and model/catalog data remain fixtures.
See the canonical InferOps `docs/agent/architecture/discovery-native-fixture.md` for the command.
