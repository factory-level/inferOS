# Native discovery authoring

FAC-482 exposes **Manage discovery** in the desktop Gadget editor and its mobile action menu. Outputs retains its own app cards and action menu: it is not a shared search catalog. Use **Manage entries** inside discovery to search current authorized stored selections in the trusted destination Space. Unavailable proof fails the page rather than returning partial private metadata.

The original kept InferLab person sign-in supplies authority. The native anchor supplies the current Space and source instance; neither the browser nor an ambient OperationsAccount can choose them. The native bridge calls the configured durable Ops owner. It never opens observers, configures providers or calls app business methods to preview a target. Native read-only users cannot manage entries; destination edit, publish and remove permissions are independent current checks. Controls reflect the latest management projection, not an authorization cache.

## Author workflow

1. Choose the current app or an independently owned published/uploaded Blueprint template. Root targets only are supported, with empty parameters. An installed instance never selects its template, parent or siblings.
2. For an unbound template, explicitly bind its observed version to the current Space, then refresh choices. Binding needs native ownership, current destination configuration build and knowledge write authority. It is not selection or publication. Index submission/removal additionally need knowledge publication authority. An observed version is a CAS token, never a grant.
3. Review the canonical target, owner label (or honest unavailable label), Space, environment/branch, source revision/binding and effective-audience summary. The summary describes the current intersection; it does not enumerate members or edit sharing.
4. Author title, purpose, aliases, example queries and optional independently readable procedure references. **Save draft** persists all fields outside the native preview. Unavailable saved references stay visible as opaque references until explicitly removed; their private labels are not inferred.
5. Compare metadata against requested and indexed snapshots. Source changes require review and an explicit save. **Save & index** / **Update index** saves if needed and submits only the returned exact revision, digest and generation. A queued request is not readiness. The editor shows separate keyword and semantic states; **Test search** is keyword-only and never indexes.
6. **Load current state** preserves local edits and displays the current server version. Explicitly reload server fields or keep the reviewed local fields on the new base revision, then save. A conflict never silently replaces another author's work.
7. **Retry requested revision N** retries that exact immutable request while keeping any newer private draft. **Remove from search** advances withdrawal state and keeps the native app/template intact.
8. **Show activity** on a saved entry reads its audit trail from InferOps' `discovery.history`, newest first, 20 events a page: the action (saved, save rejected, requested indexing, indexed, indexing failed, invalidated, removed), whether a person, service account or InferOps acted, the principal ID (InferOps returns no display name), the time, the revision and the sanitized failure reason. The bridge reads the entry's management projection first, so only a current editor sees the trail, and it drops the recorded definitions and bindings.

Validation: the editor shows its own field checks as written ("Enter a purpose of at most 2,000 characters."). When InferOps refuses the fields (HTTP 400 or 422), the editor says so and keeps the edits; the owner's response text is never relayed.

Pending apps: an agent's app that is not accepted yet is not a native source. Desktop hides **Manage discovery** for it and the mobile menu disables it.

Creation, import, code edits, native publication, rename, route edits, UI open, target/procedure preview and draft saves do not enroll or index anything. The only native editor submission path is the explicit action above; the former synchronous keyword-application call is removed. Actual delivery remains the owning Ops worker's responsibility.

## Contracts and lifecycle

`workshop-shared/src/discovery-editor.ts` defines strict authored actions and sanitized replies. The gatekeeper bridge uses management list/detail, target preview, independently readable procedures and the existing submissions/readiness/retry/withdraw endpoints. Readiness is the raw FAC-481 DTO. Management and readiness are correlated with a final management observation so a concurrently replaced request cannot decorate a stale entry. Errors never relay arbitrary upstream response text.

Native `choices` is a narrowly scoped, pure owner-local read, admitted through the existing original-session bridge and current anchor edit proof. It lists only current eligible owner publications/uploads, sorted by stable native ID, at most 20 visible choices per page, with a last-visible-ID cursor used opaquely by the UI and no total count. Saved third-party templates, retired/deleted/pending-deletion records and dirty/unpublished sources are excluded. Source-backed publications use pure current-schema Overseer verification and final owner epoch/version/publication rechecks. After supplemental choice reads, the bridge obtains fresh original-session destination/source edit admission, then repeats the anchor session/Space and owner-local checks before returning any choices; no migration or publication recovery is started. Every later bind/preview/save reauthorizes. The only authority response extension is optional nullable `owner_label`, clipped from the already-read owner profile.

Private UI state is keyed by API, confirmed principal, anchor, editor mode and explicit entry/target selection. Request generations prevent late success/error/finally and stale save-to-submit chaining. A changed Space/environment/branch response clears private state before a new selection; synchronous pending guards prevent duplicate clicks. Test search preserves unsaved metadata within the same editor scope.

## Who can use it

`workshop-backend/__tests__/discovery-editor-matrix.test.ts` checks every app origin (scratch, Blueprint template instance, imported upload, agent-created, agent-pending) against every native role (owner, a build collaborator who never opened the workspace, use, revoked). Manage discovery admits the owner and build collaborators of accepted apps; Search this Space also admits use grants; the owner inventory InferOps verifies selections with agrees; and no check writes native storage or adds the collaborator to the workspace. Revoking the grant refuses the collaborator at once.

## Boundaries

No arbitrary routes, parameters, source enumeration, delegated editor identity, ownership transfer, model-authored metadata or business execution are introduced. Template arrival navigates to its native landing page; it never installs automatically. Semantic readiness is not a claim about semantic search quality. Deployed wake behavior, the previously recorded paused native RPC runtime limitation, full builder ceremony, live-model relevance/cost/latency, pilot and production release remain separate evidence requirements. See [discovery authority](discovery-authority.md) and [lifecycle](discovery-authority-lifecycle.md).

The native management list requests two complete entries per page, keeping full draft/requested/indexed metadata plus authorized procedure labels under a 1 MiB response ceiling; oversized responses fail closed. Next-page cursors preserve access to later matches; there is no fixed prefix scan or hidden total count.
