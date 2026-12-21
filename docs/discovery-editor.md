# Native discovery authoring

FAC-482 exposes **Manage discovery** in the desktop Gadget editor and its mobile action menu. Outputs retains its own app cards and action menu: it is not a shared search catalog. Use **Manage entries** inside discovery to search current authorized stored selections in the trusted destination Space. Unavailable proof fails the page rather than returning partial private metadata.

The original kept InferLab person sign-in supplies authority. The native anchor supplies the current Space and source instance; neither the browser nor an ambient OperationsAccount can choose them. The native bridge calls the configured durable Ops owner. It never opens observers, configures providers or calls app business methods to preview a target. Native read-only users cannot manage entries; destination edit, publish and remove permissions are independent current checks. Controls reflect the latest management projection, not an authorization cache.

## Author workflow

1. Choose the current app or an independently owned published/uploaded Blueprint template. Root targets only are supported, with empty parameters: the pilot is root-only by decision (FAC-482 task 6), and subview or deep-link destinations are out of scope until a supported subview schema is defined. An installed instance never selects its template, parent or siblings.
2. For an unbound template, explicitly bind its observed version to the current Space, then refresh choices. Binding needs native ownership, current destination configuration build and knowledge write authority. It is not selection or publication. Index submission/removal additionally need knowledge publication authority. An observed version is a CAS token, never a grant.
3. Review the canonical target, owner label (or honest unavailable label), Space, environment/branch, source revision/binding and effective-audience summary. The summary describes the current intersection; it does not enumerate members or edit sharing.
4. Author title, purpose, aliases, example queries and optional independently readable procedure references. **Save draft** persists all fields outside the native preview. Unavailable saved references stay visible as opaque references until explicitly removed; their private labels are not inferred.
5. Compare metadata against requested and indexed snapshots. Source changes require review and an explicit save. **Save & index** / **Update index** saves if needed and submits only the returned exact revision, digest and generation. A queued request is not readiness. The editor shows separate keyword and semantic states, and while the request is queued it checks status by itself (after 1 s, then backing off to 30 s, for about two minutes), so the status line moves from indexing to keyword ready without a reload. A failed check counts as one attempt and the backoff continues. A delivery can apply while a reply is being read, which InferOps answers 409 because the entry changed mid-read; the bridge reads again, at most twice, and only for reads, since a write's 409 is its compare-and-swap refusal and is never resent. A check only adopts publication status for the same saved revision and watermark; if the draft changed elsewhere it stops and shows that version for review (step 6).
6. **Load current state** shows new publication status in place when the saved draft is unchanged. When the draft revision or watermark moved, it preserves local edits and displays the current server version. Explicitly reload server fields or keep the reviewed local fields on the new base revision, then save. A conflict never silently replaces another author's work.
7. **Retry requested revision N** retries that exact immutable request while keeping any newer private draft. **Remove from search** advances withdrawal state and keeps the native app/template intact.
8. **Show activity** on a saved entry reads its audit trail from InferOps' `discovery.history`, newest first, 20 events a page: the action (saved, save rejected, requested indexing, indexed, indexing failed, invalidated, removed), whether a person, service account or InferOps acted, the person's display name, the time, the revision and the sanitized failure reason. The bridge reads the entry's management projection first, so only a current editor sees the trail, and it drops the recorded definitions and bindings. InferOps records only the InferLab principal ID, which is the subject of that person's InferOS account under the sign-in's issuer, so the Workshop names people from its own user directory (`UserDirectoryDurableObject.namesOf`, exact IDs only, at most 20), and only while the admin allows user search, the same rule as the collaborator search. A person with no InferOS profile, a service account and InferOps' own work keep their label (service accounts with a short ID).
9. **Search this Space** (the editor's Test search) is described below.
10. **Manage entries** lists saved entries in the Space. An entry whose app or workspace InferOS has signalled as gone (deleted, unlinked or moved to another Space, through the FAC-480 outbox) cannot be managed: InferOps lists it, as **Source missing** with its title, status and revisions only, to someone allowed to remove entries from search in this Space, and to nobody else. Its one action, **Remove from search**, sends the `remove` action, a withdrawal by the listed generation; once removed it leaves the list, and the rest of the list keeps working. An entry with no target and no recorded signal is not shown, because a reader without access to a live app also gets no target; InferOps refuses to remove it too (inferops `docs/agent/architecture/discovery-management.md`, "Source-missing entries"). Before FAC-482, one such entry made the whole list fail with a 503, because the native inventory treated a workspace that no longer exists as an outage; `getDiscoveryGadgets` now answers that it has no target.

## Search this Space

The Test search runs InferOps' shared `discovery.search` (`GET /knowledge/discovery-search` with `kinds=app,blueprint` and `host=inferos`), the same read every other search surface uses. It never asks for preview mode: the bridge sends no `preview` and no `owner` parameter, and refuses a reply that says it was a preview.

Why not preview: in InferOps, preview mode reads a *branch* owner and refuses a Space that has none (`DISCOVERY_PREVIEW_REFUSED`). Preview is a Work concept: a Work console tests a branch preview before deploy (FAC-483). An InferOS owner is always a stable owner (`branch: null`), and an InferOS author tests after **Save & index** into the intended Space. So the honest answer is the shared one: the page shows exactly what people with access to the Space find, and says so. It is not a private preview, and saved drafts and unindexed edits never appear.

Each hit shows its rank in the shared answer (other sources' hits keep their places, so ranks can skip), the matched entry's title and purpose, whether it is an installed app or a Blueprint template, why it matched (title, alias, keywords, meaning) and the indexed revision it matched (`target.revision`). For the entry open in the editor, the hit also compares the indexed revision with the saved draft revision, so an author sees when the index is behind the draft. The answer's match mode is stated: `keyword` with its reason (the pilot runs keyword-only until an embedding model is approved, so it says "semantic search is not configured") or `semantic`. A partial answer, or entries that did not answer, are named. The parser is forward-compatible (FAC-487 lane Y): an availability row it can't read, an unknown field, or a row naming an owner (`origin`, including one this build doesn't know) only marks the answer partial. The InferOS shell search reads availability the same way. InferOps sends `origin` rows to a `host=inferos` caller only when it asks with `owners=named`, which InferOS doesn't do yet, so neither side has to deploy first.

**Open** resolves the hit again through `discovery.open` under current authority and maps only an `inferops://…/inferos/gadget/<workspace>.<id>` or `…/inferos/blueprint/<id>` address to a native route. Withdrawn, revoked and missing hits get one message: "This result is no longer available to you." Arrival checks permission again and never installs a template. Searching and opening need only a use grant on the anchor app, like **Search this Space** in Outputs.

Validation: the editor shows its own field checks as written ("Enter a purpose of at most 2,000 characters."). When InferOps refuses the fields (HTTP 400 or 422), the editor says so and keeps the edits; the owner's response text is never relayed.

Pending apps: an agent's app that is not accepted yet is not a native source. Desktop hides **Manage discovery** for it and the mobile menu disables it.

Creation, import, code edits, native publication, rename, route edits, UI open, target/procedure preview and draft saves do not enroll or index anything. The only native editor submission path is the explicit action above; the former synchronous keyword-application call is removed. Actual delivery remains the owning Ops worker's responsibility.

## Shell search (⌘K)

The shell's command palette (⌘K or Ctrl+K, the rail's search button, or the search button in the phone top bar) searches the active Space as well as the person's own workspaces and Blueprints (FAC-487). Local lookup always runs first and is never replaced. Space results appear under **In &lt;Space&gt;**, in InferOps' rank order.

- **Connection.** `features/discovery/shellSearch.ts` calls InferOps directly from the browser on the person's own InferLab connection. That is the same origin (`customerApps.pod.inferlab`), cookie session and active Space (`x-space-id`) that the Space switcher uses. It does not go through the kernel or a gatekeeper. It sends `query`, `host=inferos` and `k=10`, and never `owner` or `preview`. InferOps derives every scope from the session. All kinds are asked for: InferOS apps and Blueprints, InferWork pages, forms, reports and workflows, handbook pages, and widgets.
- **Labels.** Each row shows the kind and where the result lives, such as "Form · InferWork", like InferWork's palette. It also shows the excerpt and any related procedure ("Procedure: …"). A keyword-only answer is labelled "Matched on words only". A partial answer says that results may be incomplete.
- **When it runs.** It runs only while the palette is open. It needs a confirmed sign-in, a configured InferLab origin and an active Space that InferOps holds. A legacy page-only `?space=` does not count. Without these, only local lookup runs.
  - `discovery.availability` is probed first. Nothing is searched until it answers. When it says the Space would not be served (`disabled`, `service_identity`), no Space group is shown.
  - A failed probe still searches, so that the failure is labelled.
  - Queries are debounced by 250 ms, and the last query wins.
- **Failure.** A refused, timed-out or malformed answer is never shown as an empty list. The palette says "Couldn't search &lt;Space&gt;. Showing only your own workspaces and Blueprints." and keeps local results usable. It shows no result from that request.
- **Scope changes.** A search session belongs to one person in one Space. Switching Space, signing out or closing the palette disposes the session. That aborts the request in flight and drops its results. A late answer is never shown.
- **Open.** Choosing a result asks `discovery.open` again, then `resource.resolve`, which builds the link from trusted origins. The link is checked once more against this page's origin and the origins the deployment names (`customerApps.pod` and the Space's Work and CRM links).
  - A native link stays in the app (`/open/gadget`, `/open/blueprint`), and that route checks access again.
  - A trusted other origin is a same-tab hand-off, so Back returns to InferOS.
  - Any other origin is refused with "That result opens on a site this InferOS doesn't trust, so it wasn't opened."
  - Withdrawn, revoked and hidden results all say "That result is no longer available to you."
  - A built-in widget has no place in InferOS, so the palette says to add it in InferLab.
- **No side effects.** Typing calls only the probe and the search. It makes no RPC beyond the palette's own listing, sets up no observer and opens no account prompt.

Tests: `features/discovery/shellSearch.test.ts` (transport, parsing, last-wins, open and origin checks) and `ShellSearch.browser.test.tsx` (keyboard, touch on a phone, Space switch, sign-out, failure, no Space, probe off).

## Contracts and lifecycle

`workshop-shared/src/discovery-editor.ts` defines strict authored actions and sanitized replies. The gatekeeper bridge uses management list/detail, target preview, independently readable procedures and the existing submissions/readiness/retry/withdraw endpoints. Readiness is the raw FAC-481 DTO. Management and readiness are correlated with a final management observation so a concurrently replaced request cannot decorate a stale entry. Errors never relay arbitrary upstream response text.

Native `choices` is a narrowly scoped, pure owner-local read, admitted through the existing original-session bridge and current anchor edit proof. It lists only current eligible owner publications/uploads, sorted by stable native ID, at most 20 visible choices per page, with a last-visible-ID cursor used opaquely by the UI and no total count. Saved third-party templates, retired/deleted/pending-deletion records and dirty/unpublished sources are excluded. Source-backed publications use pure current-schema Overseer verification and final owner epoch/version/publication rechecks. After supplemental choice reads, the bridge obtains fresh original-session destination/source edit admission, then repeats the anchor session/Space and owner-local checks before returning any choices; no migration or publication recovery is started. Every later bind/preview/save reauthorizes. The only authority response extension is optional nullable `owner_label`, clipped from the already-read owner profile.

Private UI state is keyed by API, confirmed principal, anchor, editor mode and explicit entry/target selection. Request generations prevent late success/error/finally and stale save-to-submit chaining. A changed Space/environment/branch response clears private state before a new selection; synchronous pending guards prevent duplicate clicks. Search this Space preserves unsaved metadata within the same editor scope.

## Who can use it

`workshop-backend/__tests__/discovery-editor-matrix.test.ts` checks every app origin (scratch, Blueprint template instance, imported upload, agent-created, agent-pending) against every native role (owner, a build collaborator who never opened the workspace, use, revoked). Manage discovery admits the owner and build collaborators of accepted apps; Search this Space also admits use grants; the owner inventory InferOps verifies selections with agrees; and no check writes native storage or adds the collaborator to the workspace. Revoking the grant refuses the collaborator at once.

## Boundaries

No arbitrary routes, parameters, source enumeration, delegated editor identity, ownership transfer, model-authored metadata or business execution are introduced. Template arrival navigates to its native landing page; it never installs automatically. Semantic readiness is not a claim about semantic search quality. Deployed wake behavior, the previously recorded paused native RPC runtime limitation, full builder ceremony, live-model relevance/cost/latency, pilot and production release remain separate evidence requirements. See [discovery authority](discovery-authority.md) and [lifecycle](discovery-authority-lifecycle.md).

The native management list requests two complete entries per page, keeping full draft/requested/indexed metadata plus authorized procedure labels under a 1 MiB response ceiling; oversized responses fail closed. Next-page cursors preserve access to later matches; there is no fixed prefix scan or hidden total count.

## References in agent chat

Agent answers can include a fenced `discovery` JSON block containing the shared search response.
The agent instructions direct it to an already-permitted InferLab MCP binding's `search_discovery`
tool; they do not provision a connection or grant a tool. The chat renderer validates the complete
bounded response using the shell search contract. Malformed blocks, executable fields and URL
fields remain code. This presentation is enabled only for agent answers, not ordinary user text.
Stored answers render the same references after reload.

Cards show title, purpose, source, fallback/partial-search status and an Open action. Blueprint
widget definitions say Open template. The viewer's confirmed session and current Space supply the
opener; the response never supplies a URL. Clicking rechecks `discovery.open` and `resource.resolve`
through the existing trusted-origin policy. A pending click is deduplicated. Changing identity or
Space disposes the session, aborts pending reads and prevents late navigation. No card executes a
program, installs a template or approves an action.

Unbound widget references open their preview/details page, with record selection when needed.
Native published templates retain their native destination. Headless programs open their trusted
application destination; a separately requested write uses the existing native approval queue.
Discovery itself does not request or approve execution. Canonical cross-product implementation
notes are in InferOps `docs/agent/architecture/discovery-palette.md`.

Agent reference cards request published Blueprint screenshots through the current Space's
`GET /knowledge/discovery-preview` read, using only the opaque target type and ID. InferOps
checks current discovery and native visibility before and after reading the registered screenshot.
Cards label these raster images **Published template preview**; they are not live app state.
When the authorized preview response confirms no published image, cards show a labelled visual
summary of purpose, inputs and capabilities. Unpublished details say **Not published**; declared
capabilities do not grant permission. Access refusals and service failures remain unavailable rather
than being presented as a summary. Registered widget examples are static previews, not live records.
Removing the card, switching Space or signing out aborts pending preview reads and drops late
answers. Preview data cannot authorize opening or execution.

The native integration fixture verifies an authenticated MCP discovery read, a persisted chat
reference, and a subsequent explicit program request held until native approval. Its central service
and model are scripted. It does not establish live-model tool selection or a complete connected
cross-product deployment journey.
