# Deploy a persistent stage

How to deploy and update the two persistent InferOS instances, each behind Cloudflare Access and connected to its own InferLab environment. Ported to this line from the archived `main` (`docs/wiki/stage-deploy.md` there) for FAC-296. What this line does differently is listed under [What changed from the archived stage deploy](#what-changed-from-the-archived-stage-deploy).

| Stage | Hostname | InferLab | Company (`inferops.company`) |
| --- | --- | --- | --- |
| `dev` | `https://dev-os.factorylevel.dev` | `auth.dev.inferlab.io` | Brightwire Electrical, `9b7d4aaf-ba34-4f12-b281-9cbc8356b77e` (FAC-297): one customer's instance |
| `prod` | `https://os.factorylevel.dev` | `auth.inferlab.io` | `internal`, so its deploy is still refused (below) |

The stages are declared in `scripts/stage/stages.ts`. Never change a stage's `workerPrefix` or `resourcePrefix` there: the next deploy would create a new, empty instance and abandon the old one.

## What a deploy is

`pnpm stage:deploy <stage>` runs `wrangler deploy` for each worker under a stable, prefixed name (`inferos-<stage>-<package>`), in three tiers:

1. **The stage's gatekeepers**, concurrently: `gatekeeper-inferlab` (InferLab sign-in), `gatekeeper-inferlabops` (InferOps data with the person's own InferLab session), `gatekeeper-context`, `gatekeeper-scheduler` and `gatekeeper-mcp`. The other gatekeepers need OAuth apps a stage doesn't configure, so they are neither deployed nor bound, and the Workshop doesn't offer them.
2. **`workshop-backend`**, which binds each gatekeeper by its stage worker name.
3. **`router`**, which binds the backend and every gatekeeper, and owns the stage's hostname as a custom domain.

Only two workers are reachable. The router has the stage's hostname. On `dev`, `gatekeeper-inferlab` also has the sign-in proxy's hostname (below). Every worker has `workers_dev: false` and `preview_urls: false`, and the deploy checks Wrangler reported no other URL.

The bindings, each gatekeeper's `BASE_URL` and the Context gatekeeper's `sharingDomain` are built by the same functions a per-PR preview uses (`scripts/preview/staging-config.ts`). A stage needs no preview ids: a service binding names a worker, and each tier only has to exist before the next binds it.

KV namespaces (`inferos-<stage>-<package>-<binding>`) are created when missing. The R2 bucket (`inferos-<stage>-<binding>`) and every Durable Object are kept across deploys, except the two classes the backend's lineage deletes once (see [The backend's Durable Object lineage](#the-backends-durable-object-lineage)).

## Before the first deploy

1. **Account.** The account holding the `factorylevel.dev` zone, on Workers Paid. Nothing may already use the stage hostname as a DNS record or another Worker's custom domain.
2. **Access application** for the hostname (Zero Trust, Access, Applications, Self-hosted), created **before** the first deploy so the hostname is never reachable without it, with an Allow policy for the people who may reach the stage. On `dev`, put the sign-in proxy's hostname `auth.dev-os.factorylevel.dev` in the **same** application: it serves InferLab's sign-in pages, including the persona picker. The deploy can't create the application. Afterwards it checks that an unauthenticated request to every stage hostname is redirected to Access, and fails loudly if not.
3. **InferLab registration.** In InferOps' config for that environment (`config/development.js` for `dev`, `config/production.js` for `prod`), the stage origin must be:
   - in `auth.sso.inferosOrigins`;
   - mapped in `auth.sso.inferosCompanies` to a **tenant id**.

   The callbacks are `<origin>/gatekeeper/inferlab/oauth` and `<origin>/gatekeeper/inferlabops/oauth`.
4. **The stage's company** in `scripts/stage/stages.ts` (`inferops.company`): that same tenant id. Both InferLab gatekeepers refuse `INFEROPS_COMPANY = "internal"`. A stage still naming `internal` plans, but its deploy is refused (see below).
5. **Wrangler login:** `pnpm exec wrangler login`.
6. **Inputs,** in the shell or in a gitignored `.stage-<stage>.vars` at the repository root (`KEY=value` lines; the shell wins):

   | Variable | Required | Purpose |
   | --- | --- | --- |
   | `CLOUDFLARE_ACCOUNT_ID` | yes | The account to deploy to. |
   | `STAGE_ADMINS` | yes | Comma-separated emails of the stage's admins (`/admin`). Uploaded as the backend's `ADMINS` secret. |
   | `CF_AI_GATEWAY`, `CF_AI_GATEWAY_ACCOUNT_ID`, `CF_AI_GATEWAY_PROVIDERS`, … | no | Server-managed models through AI Gateway (`resolveAiGateway` in `scripts/preview/staging-config.ts`). Uploaded as backend secrets. Unset, each user brings their own model keys. |
   | `STAGE_ADMIN_CONFIG_SEED` | no | The Models tab the stage starts with (which models it offers, `userModelsEnabled`, …), a JSON object of the backend's `ADMIN_CONFIG_SEED` fields. Uploaded as the backend's `ADMIN_CONFIG_SEED` secret. |
   | `INFEROPS_EDGE_SECRET_<STAGE>` (`_DEV`, `_PROD`) | no (yes for `dev` today) | The shared value InferLab's edge lets through, for **this** stage only: a dev value never deploys to prod. Dev InferLab's Cloud Armor admits only allow-listed addresses, so without it sign-in and every InferOps call from the stage get a 403. At least 32 characters of `A-Za-z0-9_-`, whose SHA-256 digest InferOps lists in that environment's `auth.inferosEdge.acceptedDigests` (InferOps `docs/agent/architecture/inferos-edge.md`). The Cloud Armor rule checks only the header's form; the InferOps API checks its value. Uploaded as the `INFEROPS_EDGE_SECRET` secret of `gatekeeper-inferlab` and `gatekeeper-inferlabops`, which send it as `x-inferos-edge`, to the InferLab origin only. A bare `INFEROPS_EDGE_SECRET` in the shell names no stage and stops the run. |

   No secret value is written into a config or printed. Each worker's secrets go up with its version (`--secrets-file`, a mode-600 file in a temporary directory, removed afterwards).

## Steps

1. **Rehearse with no network:** `pnpm stage:deploy dev --dry-run`.
   - It prints every worker, its var names, what it binds and the backend's secret names (never values). It also prints the KV namespaces and the bucket.
   - It writes nothing.
   - If the deploy would be refused, the plan ends with a `REFUSED` section saying why.
2. **Deploy:** `pnpm stage:deploy dev`.
   - It builds the workspace (the frontend in non-Access mode), creates any missing KV namespace and writes `wrangler.stage-dev.jsonc` beside each package (gitignored).
   - It deploys the three tiers, then checks the Access redirect on the stage hostname.
   - `dev` refuses a dirty tree unless `--allow-dirty`; `prod` always refuses one.
   - It refuses Durable Object migrations that delete, rename or move a class unless `--allow-destructive-migrations`, because `wrangler rollback` never undoes them. The one exception is the deletion a stage declares in its backend's lineage, allowed by name on `dev` only (below).
   - A worker deployed for the first time can fail right after "Uploaded" with 10007 "This Worker does not exist on your account" (below). That worker is retried, at most three attempts in all.
   - It prints a JSON deploy record: the InferOS commit and the config digest.
3. **Run the smoke by hand.** The deploy's last lines print it:
   1. Open the stage and pass Access.
   2. Choose **Use a different Google account** (the first time, or to change seat) and sign in as a seat of the stage's company. On `dev`, the sign-in page is served from `auth.dev-os.factorylevel.dev`. **Sign in with Google** reuses a live sign-in on that host without any page, and goes straight to Google when there is none.
   3. On **Gatekeepers**, connect **InferLab operations**. In a chat, set up the **InferOps Project** connection the agent asks for, with the company's Project address (`inferops://<tenant>.<workspace>/project/project/<id>`). The agent should name that Project. (The clean line renders no InferOps board inside InferOS: a Project reaches it only through this Gatekeeper, with the person's own InferOps access.)
   4. Open a chat. The model picker should show an agent, and a message should get an answer.

   A config that validates is not acceptance.
4. **Re-deploying** is the same command.

`pnpm stage:config <stage>` checks the Wrangler login reaches the account and lists which KV namespaces exist. When all exist, it writes the configs without deploying.

## The backend's Durable Object lineage

Cloudflare keeps a worker's Durable Objects across deploys, and records the last migration tag it applied. Each deploy must include that tag in its history, and every class the worker has must be exported or explicitly deleted.

Both stages' backends were last deployed from the archived `main`, whose history diverges from this line's at v4:

| Tag | Both lines | Archived `main` only | This line only |
| --- | --- | --- | --- |
| v0 | `UserDurableObject`, `OverseerDurableObject` | | |
| v1 | `AdminSettings` | | |
| v2 | `PendingLogin` | | |
| v3 | `UserDirectoryDurableObject` | | |
| v4 | | `SubjectPresenceDurableObject` | `AdminAuditDurableObject` |
| v5 | | `AuthoredWidgetBuildDurableObject` | |

Deploying this line's history onto dev-os failed on 2026-11-23. The published tag "v5" wasn't in it, so Wrangler tried to create `UserDurableObject` again (error 10074). Calvin decided to migrate in place, keeping the worker and its data.

**The rule:**

- **A stage names the lineage its deployed backend has** (`backendLineage` in `scripts/stage/stages.ts`; the history is in `scripts/stage/do-lineage.ts`). Its generated `wrangler.stage-<stage>.jsonc` carries that lineage's applied migrations, then one continuation:
  - v0 to v5, exactly as the archived line declared them. They are already applied on the stage, and are listed so the tags line up.
  - **v6:** `new_sqlite_classes` `AdminAuditDurableObject` (what this line's v4 adds), and `deleted_classes` `SubjectPresenceDurableObject` and `AuthoredWidgetBuildDurableObject`.
- **`packages/workshop-backend/wrangler.jsonc` is unchanged.** Previews and every fresh deployment keep this line's own history.
- **The lineage is checked against this line's history on every run, dry runs included:**
  - the two lines share v0 to v3, migration for migration;
  - after that, both only add classes;
  - v6 adds exactly this line's classes and deletes exactly the archived line's, and nothing else.

  So a new migration on this line stops the stage's deploy until the lineage declares its next step.
- **A stage with a lineage nobody has verified plans, but its deploy is refused.** "Verified" means someone read the deployed backend's published migration tag; `backendLineage.verified` says how.
  - `dev` is verified: on 2026-11-23 the manager's deploy reported the published tag "v5".
  - `prod` is not.

**The deletion.** v6 destroys the storage of the two deleted classes, and no rollback brings it back. This line neither exports nor binds either class:

- `SubjectPresenceDurableObject`: who was looking at an Operate subject.
- `AuthoredWidgetBuildDurableObject`: an authored widget's isolated build.

The class names are pinned in `do-lineage.ts` (`ARCHIVED_MAIN_DELETED_CLASSES`) and in its test. The deletion is allowed without `--allow-destructive-migrations` on the stages named in `LINEAGE_DELETION_STAGES`: `dev`, and `prod` since the owner's approval of 2026-12-16.

Every other delete, rename or transfer is still refused. That includes:
- a different set of classes;
- another package;
- the same lineage on another stage.

The dry run's "Durable Object migrations" section shows the plan, and the deploy prints the declared deletion before it starts.

**prod** names the same lineage and may apply the deletion, but its deploy stays refused while the lineage is unverified and its company is `internal`. The continuation would also work if prod's published tag is any earlier archived tag, since Wrangler applies only the migrations after the published one. A tag outside the lineage would not work. Read prod's tag before making it deployable.

## A worker's first deploy

With `--secrets-file`, a worker's first deploy can race its own creation. The upload creates the worker ("Uploaded …"), then the call that sets the version's secrets is answered 10007, "This Worker does not exist on your account". On 2026-11-23 this hit the two gatekeepers dev-os had never had, and a plain retry deployed both.

The deploy now retries that worker, waiting 5 s and then 15 s, with at most three attempts. It retries only when the output shows the upload happened and then a 10007: a worker that already existed is never answered 10007. Any other failure is not retried. Each retry uploads a new version with the same config and secrets.

## Rollback

`pnpm exec wrangler rollback --name inferos-<stage>-<package>` returns one worker to an earlier version. Roll the router, backend and gatekeepers back as one compatible set, then check the Access redirect. A rollback never undoes a Durable Object migration. After the backend's v6 (above), rolling it back to a version from the archived line is untested: that version exports the two classes v6 deleted.

## Signing in through dev InferLab's edge

Dev InferLab's edge (Cloud Armor) admits only allow-listed addresses and requests carrying the edge secret, so the clean line's two InferLab gatekeepers handle both cases (`@gadgets/gatekeeper-kit/inferlab-edge`):

- **The browser's sign-in pages: the dev sign-in proxy.** `INFERLAB_AUTHORIZE_ORIGIN` is `https://auth.dev-os.factorylevel.dev`, `gatekeeper-inferlab`'s second custom domain. Both gatekeepers send the browser's `/authorize` there, and the proxy forwards it to InferLab with the edge secret.
  - Only central-auth's browser legs are forwarded: `GET /authorize`, `POST /authorize/persona`, `GET /logout`, and Google's `POST /auth/oauth/sign-in/social` and `GET /auth/oauth/callback/google`.
  - The code, the subject and the session come from InferLab exactly as without the proxy.
  - InferLab answers on the proxy origin only because its `auth.sso.proxyOrigins` lists it, and the Google callback on that origin is registered on InferLab's Google client.
- **The server's calls: the edge secret.** The code exchange, refresh, logout and every InferOps API call go straight to `INFERLAB_AUTH_ORIGIN`, carrying the edge secret.
- **Production has no proxy, structurally.** A stage that deploys only from a clean tree (`prod`) is refused if it names a proxy origin. Its edge secret, if it ever needs one, is its own input, `INFEROPS_EDGE_SECRET_PROD`.

**Rotating the edge secret:** InferOps accepts two digests at once, so nothing is refused during a rotation. Add the new value's digest next to the old one in InferOps' `auth.inferosEdge.acceptedDigests` and deploy the InferOps API. Then set this stage's `INFEROPS_EDGE_SECRET_<STAGE>` to the new value and redeploy the stage. Last, remove the old digest and deploy the API again. The Cloud Armor rule doesn't change. The edge is open to the stage only while InferOps sets `waf:inferosEdgeHosts` for that environment (InferOps `docs/agent/architecture/inferos-edge.md`). Leaving the variable out of a later deploy doesn't delete it, because a deploy without it keeps the previous version's secret. Delete it with `pnpm exec wrangler secret delete INFEROPS_EDGE_SECRET --name inferos-dev-gatekeeper-inferlab`, and the same for `-inferlabops`.

## One Google sign-in (FAC-300)

The buttons read **Sign in with Google** and **Use a different Google account**, and name no product: `gatekeeper-inferlab` declares `signInLabel`, `chooseAccountLabel` and `keepsSignIn`.

- **The sign-in keeps its InferLab session.** The Workshop asks for it explicitly (`keepSignIn` in the connect options), so neither side of a deploy skew orphans a session: a Workshop that does not ask gets a transient sign-in, which ends its session at once as before, and a gatekeeper that cannot keep one is never asked. The refresh token stays in the attempt's own `SignInAttempt` object, which outlives the attempt for 30 days after the last confirmation, and is never handed to the Workshop. A sign-in the Workshop cannot use (signups closed, an untrusted issuer) is revoked, which ends that session. No new Durable Object class: the backend's and the gatekeeper's lineages are unchanged.
- **Sign-in and the InferOps connection stay two flows.** `gatekeeper-inferlabops` still connects with its own InferLab sign-in from the Gatekeepers page. Making one sign-in also connect InferOps would hand a session from one gatekeeper Worker to another and have the login callback persist an account of a second vendor, a new rendezvous the kernel doesn't have.
- **Prompts.** The main button asks InferLab for `prompt=none`. `login_required`, `interaction_required`, `consent_required` or `account_selection_required` re-key the attempt, once, to an interactive leg with no prompt, which goes straight to Google. **Use a different Google account**, and the first sign-in after a sign-out (the browser's `auth.chooseAccountNext`), ask for `prompt=select_account`. A popup needs a click, so a live sign-in is reused with one click, not on page load.
- **Session life.** Every Workshop session now expires 30 days after it was minted. A session the sign-in backs is re-checked against InferLab (a refresh, which rotates the token) at most every 5 minutes; each answer that it is live renews it for 30 days, but InferLab itself ends the session 30 days after the sign-in however often it is refreshed (`refreshTtl`, absolute) and after 7 days without a refresh (`idleTimeout`), and the next check then ends the Workshop session too, so in practice a person signs in again at least every 30 days, and after a week away; a refusal ends it, a check that fails is retried no sooner than a minute later, and the session ends anyway a day after its last confirmation. A late answer is applied only while the session still has the backing it asked about, so it never ends a fresh sign-in's session or revives a signed-out one.
- **Sign-out ends browser sign-ins everywhere.** Signing out of InferOS deletes the session and every other browser session of the account a sign-in through InferLab backs, then refreshes the kept session and posts `POST /auth/sign-out` with the token just rotated (5 s, raced at 6 s). The refresh comes first because InferLab answers a sign-out 204 even for a token it no longer knows: a kept session InferLab had already ended is reported as a failed sign-out, never as done. When the sign-out fails, the kept session alone is logged out, best effort, and forgotten. The sign-out ends every browser sign-in of the person, across every company: their central-auth sessions and the app sign-ins under them, so InferOps, InferMind, the console and InferWork are signed out too. It ends no connection: the InferOps operations account, Space connections and Gadget connection keys stay (FAC-435, below). The sign-in page warns when InferLab could not confirm it ("InferLab couldn't sign you out everywhere"), or when the server did not answer within about 8 seconds (naming no provider). Every open connection authenticated with an ended session is closed, and while a connection is open the user DO re-checks its session every minute, so a sign-out in another InferLab app closes an open InferOS tab within about six minutes.
- **dev-os.** Through the sign-in proxy the central-auth session lives on `auth.dev-os.factorylevel.dev`, apart from `auth.dev.inferlab.io`'s, so a sign-in to InferLab's other apps on dev is not reused by InferOS. A sign-out from either ends the person's browser sign-ins on both hosts, since `/auth/sign-out` ends every sign-in of the person. It leaves their connections (FAC-435). The frontend is built with `VITE_CF_ACCESS_MODE=false`, so the sign-out is the server's; Access's own session is untouched.
- **Blast radius.** Every sign-in now leaves a person-level InferLab refresh token in `gatekeeper-inferlab`, which before kept none. A compromised `gatekeeper-inferlab` reaches the InferLab session of everyone signed in to the stage, not only of those who connected InferOps.
- **A silent sign-in commits before it is confirmed.** A `prompt=none` sign-in completes with no page, and the Workshop mints its session and the gatekeeper keeps its InferLab session as soon as InferLab answers, before the popup's `confirmLogin` releases the token. An attempt nobody confirms leaves that session in the user's storage until it expires or a sign-out ends it, though no browser holds its token, and it creates the account when there is none and signups are open. This is the existing sign-in flow's behaviour for every vendor, now with a kept InferLab session behind it.
- **The InferOps connection stays, when it was made with the operations secret.** A sign-out ends sign-ins, never a connection (FAC-435), but InferLab treats the operations account as a connection only when its code exchange presented a matching operations secret; without one, the exchange is an ordinary sign-in and the next sign-out ends it. InferLab marks the operations account's session at the code exchange (it comes through `/gatekeeper/inferlabops/oauth` with the deployment's `INFERLAB_OPERATIONS_SECRET`, the value InferLab holds for this origin in `auth.sso.inferosOperationsSecrets`) and `/auth/sign-out` leaves it, with the person's Space connections and Gadget connection keys. They end only on purpose: disconnect, revoke, a lost grant, or expiry. Without the secret, or with a value InferLab doesn't hold, the account is an ordinary sign-in that the next sign-out ends. Set both sides on deploy, as `wrangler secret put INFERLAB_OPERATIONS_SECRET` for `gatekeeper-inferlabops`. An operations account connected before InferLab added the mark is ended by the next sign-out once; disconnecting and connecting again marks the new one.
- **Sessions from before this change.** A session minted before it (every InferLab sign-in so far, any password sign-in) has no backing, is never re-checked and is not ended by a sign-out elsewhere. It expires 30 days after it was created, so once this deploys, a session older than that is refused at its next use and its person signs in again. A native app's device session keeps its own expiry and is not ended by a browser's sign-out.
- **Needs** InferLab's `POST /auth/sign-out` and `prompt=none` on `/authorize`, both live on dev.

## The spend guard

`dev` declares `agents: { dailyTurnLimit: 40 }` (`scripts/stage/stages.ts`). The backend gets `ENABLE_CLOUDFLARE_LIMITS=true` and `DAILY_LLM_CALL_LIMIT=40`. That sets one counter per workspace owner per UTC day, reset at midnight UTC, with a limit of 40.

**What it counts** (each item is one call):
- **An agent turn,** counted before it starts (`overseer.ts`, `checkUsageAndBalance`). The model steps inside one turn are not counted separately: one turn is one call, however many steps it takes.
- **A Gadget's model-binding call,** made through a binding to one of the stage's own (gateway) models: `LanguageModelBinding.run` or `DecisionModelBinding.decide`. It's counted before the model is called (`ai-gateway-billing/limits/binding-charge.ts`), against the binding's workspace owner, recorded when the binding was made.

Once the day's 40 are used, a turn ends with the reason shown in the chat, and a binding call is refused with the same reason. A binding made before its owner was recorded is refused while the limit is on; bind the model again.

**What it doesn't count:**
- A model a user added with their own key: it costs the platform nothing.
- An agent turn of a user who connected their own funded Cloudflare account: it bills that account (the clean line's billing rule).
- The model steps within one turn, beyond the turn itself (above).
- Anything when `ENABLE_CLOUDFLARE_LIMITS` is off, as on `prod` and every non-stage deployment.

**Which models** the stage offers comes from `STAGE_ADMIN_CONFIG_SEED`, the Models tab it starts with. An admin can change that later in `/admin`. **None of this is a dollar bound:** that's the spend limit on the provider key the AI Gateway stores (the InferOS Anthropic key's is 60 USD a month). The archived stage's `MODEL_ALLOWLIST` and `DAILY_AGENT_TURN_LIMIT` have no reader on this line.

## What changed from the archived stage deploy

The clean line's gatekeepers and backend differ from the archived `main`, so these archived pieces have nothing to configure here, and dev-os depends on some of them:

- **The InferOps gatekeeper is two:** `gatekeeper-inferlab` and `gatekeeper-inferlabops`, in place of `gatekeeper-inferops`. Their Durable Objects are new, so nothing in the archived `inferos-dev-gatekeeper-inferops` carries over.
- **The sign-in proxy and the edge secret** are ported (above), served and sent by both InferLab gatekeepers.
- **No `internal` company.** `INFEROPS_COMPANY` must be a tenant id.
- **The spend guard** is the clean line's own daily limit (above), not `MODEL_ALLOWLIST` or `DAILY_AGENT_TURN_LIMIT`.
- **Not ported:**
  - `stage:delete`;
  - the automated smoke through an Access service token (a person runs it from the deploy's printed steps);
  - the InferOps pin and board-schema gate;
  - a company wrapper's deploy (`inferos:deploy`);
  - company storage.

## Limits

- No CI job deploys a stage, and two people deploying one stage at once are not prevented.
- A passing dry run proves the plan, not a deployed instance.
- Signing out of InferOS after already signing out in another InferLab app (within the Workshop's five-minute check) shows "InferLab couldn't sign you out everywhere", although the person is signed out everywhere: the kept session already ended, and the Workshop can't tell that apart from a session that died on its own (FAC-300).
- A slow InferLab can outlast the Workshop's 6-second wait for the sign-out everywhere (refresh first, then sign-out). The person then sees the warning while the gatekeeper may still finish the sign-out (FAC-300).
