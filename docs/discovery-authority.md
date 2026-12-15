# Discovery source authority v1

This prerequisite exposes two internal POST routes: `/api/discovery-authority/v1` for pure current source decisions and `/api/discovery-bindings/v1` for explicit independent Blueprint binding. The FAC-478 extension adds pure discovery visibility and deliberate-open proof, without search delivery, indexing, application execution or discovery publication. Inventory returns selectable candidates only. Creation, draft changes, builds, deployment and these reads enqueue no discovery or embedding work.

The routes run before ordinary server bookkeeping. Native helpers bypass the lifecycle recovery barrier described in [discovery-authority-lifecycle.md](discovery-authority-lifecycle.md). They read current stored subjects, sharing, accepted Gadgets, Space/version and Blueprint ownership/binding state. They never call login, open, authorizeCollaborator, authorizeGadget, provider verification, observer setup or business APIs. Old workspace storage returns unavailable without migration. Expected native refusals cross Worker RPC as data, not logged exceptions.

## Explicit trust configuration

`DISCOVERY_AUTHORITY` is a JSON object or its JSON string with exact fields:

```json
{
  "issuer": "https://ops.example",
  "sourceIssuer": "https://os.example",
  "viewerIssuer": "https://identity.example",
  "sourceInstance": "os-instance",
  "proofOrigin": "https://ops.example",
  "ownerKey": "configured-owner",
  "audience": "discovery-authority",
  "bindingAudience": "discovery-binding",
  "proofAudience": "discovery-central-proof",
  "tenantId": "configured-tenant",
  "environment": "production",
  "branch": null,
  "spaceIds": ["configured-space"]
}
```

`DISCOVERY_AUTHORITY_SECRET` is a dedicated pairwise 32-byte random key in canonical base64url (43 characters). The three audiences must differ. Both endpoints require strict HS256 assertions signed by the configured Ops caller, exact body digest, audience and deployment tuple, a stable mapped viewer and a maximum 30-second lifetime. No ambient service grant, arbitrary-viewer minting API, portal credential forwarding, key lookup or remote key retrieval exists. Replacing the configured key immediately invalidates old assertions. No credentials are committed here.

Origins must be exact HTTPS origins without paths, credentials, query or fragment. Optional `allowLocal: true` permits HTTP only on literal localhost or 127.0.0.1 for isolated fixtures. The fixed proof callback is `/knowledge/discovery-authority-proofs/:ownerKey` at `proofOrigin`. OS signs this callback with its issuer and the proof audience. Ops must consume a one-use pending original authenticated session decision and reread live central grants/policy. The callback echoes the original jti and request digest with `allowed: true`; a stale signed assertion alone never grants access. Native source rights and central/destination rights are separate required checks. A revocation after the respective live check can race an already executing request; no proof is cached for later requests.

## Requests and native decisions

FAC-478 adds strict `visibility` and `open` actions with `identities`, an array of 1–20 exact
persisted root identities, each including its positive `binding_version`. They use the same
authenticated original-session proof transport; the Ops caller must use current read authority,
not edit/publish authority. Unknown fields, arbitrary URLs and unsupported parameters still deny.
Responses carry only identity, binding version and source revision, never authoring labels,
audience text or edit/publish booleans. Source revision must match the active indexed snapshot at
Ops. These receipts cannot be used to mutate a source or a Blueprint binding.

Gadget reads use current effective sharing and exact eligible Gadget membership; a use grant is
sufficient for its Gadget, whereas authoring remains build-only. Provider-backed collaborator
authority that needs observer/provider verification remains unavailable, including MCP accounts;
native owner proof does not require provider reads. Independent published/uploaded Blueprints
follow native public-template read policy plus the exact independent owner Space/epoch and E1/E2
publication/deletion fence. They are never installed. Ops separately enforces active-entry,
central grant, admission, trusted origin and delegation scope before creating a navigation link.
An assumed agent is mapped as its own subject, never its initiating person's subject; unsupported
project-bound delegation and ambient service credentials are refused by the Ops read owner.

This extension's strict wire addendum and exact test/runtime hashes are frozen under
`/tmp/fac478-visibility/`. Ordinary native open must still authorize the destination on arrival;
the proof endpoint does not run native open or grant a durable bearer capability.

The versioned integration contract is `authority-wire-contract-v3.md` (SHA256 `38539a5493b23642dc14c5b897ae33557b55d983128247d15688b852e8e29ad6`), frozen at `/tmp/fac477-source-integration/` for this implementation review. Its runtime redirect addendum has SHA256 `f3fd5315a5039f4a75fcc1fc6a739d8f7aaa2240912508d61ab16d3d1fc53ce4`.

Inventory requires explicit `gadget_keys` and `blueprint_keys`, at most 20 combined, unique within each family. Gadget keys are native `<64hex workspace DO id>.<nonnegative workpiece integer>` locators, including workpiece zero. Blueprint keys are independent 32hex IDs. Empty arrays mean empty. No workspace scan or raw-population threshold is used; browsing without locators remains deferred because the native registry has no permanent-only inventory index.

Other actions are `edit`, `submit`, `withdraw` with a selection and exact persisted immutable identity. Only new-entry `edit` may pass null identity. The supported target is app or Blueprint `root` with the approved empty parameter schema. Unknown properties, URLs, deep links and arbitrary parameter schemas are rejected. Identity comprises family (`inferos`), configured instance, native container, stable object key and complete root target. Current revisions and binding versions are returned separately.

Gadgets require current effective `build` via SharingManager and exact stored Space/version. Use/open rights cannot edit or publish. Build publication follows the native build interface's Blueprint creation permission; it is independent of destination publish rights. A native owner can select provider-backed or MCP-backed apps. A build collaborator whose workspace requires external observer verification receives unavailable: historical enrollment, provider exclusions or cached account state cannot establish current pure authority. An entitled first-time build collaborator with no external proof requirement can select without opening or enrollment.

Independent Blueprints require a native uploaded/published ownership record and an explicit owner binding to the entire destination tuple. Public KV metadata, title/author hints and source workspace Space never confer ownership or destination authority. Published records additionally require matching source publication generation and an authoritative owner-local ready fence, checked again synchronously with the owner binding/target decision. Retiring or dirty source records deny. The owner binding uses expected-version CAS with no await between recheck and write. The `bp.<owner DO id>.<random epoch>` container distinguishes owner/lifecycle/scope incarnations. Deletion retains a monotonic version tombstone; same-ID republication is unbound and cannot resurrect an old identity. Scope cycles also get new epochs.

### Source publication fence

The owning User stores each source Blueprint's exact workspace, monotonic publication generation, readiness and revision independently of its discovery binding. Before changing stored source state, every publication/update/retry/deletion calls `beginDiscoveryPublication`. Its synchronous owner write increments the retained generation and clears readiness; this is the invalidation linearization point. Retirement also retires the discovery binding before any source or external propagation writes. If this call fails or its response is lost, the source may remain unchanged, but owner authority stays denied; there is no optimistic rollback or cached proof.

Source propagation is serialized per Blueprint. After owner invalidation, the source stores the generation and dirty/retiring state, then propagates R2/User/KV. User metadata updates must carry the same generation. Successful publication stores local clean state first, then calls `finishDiscoveryPublication`; only the exact current owner generation with matching native metadata can become ready. A later invalidation wins over every delayed finish. Failure leaves authority denied. Explicit retry starts another generation, including after a lost begin/finish response when the local record happens to be clean. Ordinary metadata-only updates do not rebuild a release unless recovering a previously dirty publication.

Authority captures the ready owner generation, obtains the same generation from the clean source, then passes that evidence to the final synchronous User decision. The User rechecks readiness, generation, metadata, lifecycle epoch and scope at that boundary. An invalidation that wins first rejects both stale binding writes and stale target decisions even before its source-side dirty/retiring write. A decision that wins first is ordered before invalidation; its already computed response may arrive later. This is local linearizability at the owner, not a stale-source window or a distributed transaction across DOs/KV/R2/Ops.

Owner `deleteBlueprint`, `deleteOwnedBlueprint`, import and unversioned metadata updates invalidate outstanding source evidence too. Whole-workspace deletion with source records or an outstanding first publication first records an owner-local workspace tombstone and retires all its publication generations; only afterward may the source store its deletion tombstone. That owner tombstone also rejects in-flight or future publication starts/completions. An empty workspace with no publication in flight keeps its existing synchronous deletion/drain ordering; its native tombstone blocks new publication starts. Failed retirement remains denied and can be retried. Deletion/republication preserves the publication counter and discovery binding version tombstone; a new explicit binding is required. Uploaded Blueprints remain owner-local and need no workspace fence.

Legacy source-backed publications with no owner generation are fail-closed until an ordinary explicit publication/update establishes one; inventory never migrates or enrolls them. Source-backed Blueprint support remains available through the native publication path. This internal protocol adds no public wire fields and does not alter central proof or destination checks.

### Owner cleanup fence (E2)

Owner deletion stores a durable `blueprintDeletions` pending record and retires discovery synchronously before its first cleanup await. The pending record blocks publication begin/finish, metadata update, import, source deletion completion, binding and target decisions. Concurrent owner deletions coalesce into one local operation. Pending state retains ownership, source workspace, uploaded and featured flags even if cleanup partially removed the ordinary records.

The owner then asks the source to drain its existing per-Blueprint transition queue, without initializing or opening it. Earlier source publication or deletion must finish (or fail its owner completion against the pending fence) before owner prefix cleanup starts. New source operations fail immediately at the owner begin gate; they never wait for deletion, which would deadlock the drain. Only after draining does the owner delete all R2 prefix objects, screenshot, KV, featured entry and local records/pins. The last synchronous write marks deletion complete; there are no cleanup awaits after this release. Thus a publication that completes first can be deleted by a later deliberate deletion; a deletion that starts first refuses publication until all its destructive work finishes. An earlier source cleanup cannot survive the drain and erase content published after release.

Failures retain the pending fence, including failures after external deletion but before local cleanup. Explicit `deleteOwnedBlueprint` retry repeats idempotent cleanup and releases only on success; uploaded removal uses that same path. Completed deletion with no current owned row is an idempotent no-op, including a lost-response retry. Deliberate same-ID publication/import after completion is supported with retained generation/version tombstones and a new lifecycle epoch. The existing id-only delete API has no intent token: a new deletion request after deliberate republication is a new destructive operation, not a deduplicated retry of an older intent. The fence does not claim transactional rollback of KV/R2 or external consistency stronger than their native awaited operations. Pending records are durable across owner reconstruction; in-memory coalescing and the source queue serialize active native invocations.

Native uploaded archive creation uses a fresh random ID, then uploads before the owner import. It does not expose an existing-ID overwrite route. Owner-local same-ID import is refused while cleanup is pending. Inventory and authority reads remain pure and never initiate cleanup, migration or retry.

Responses expose only native bounded inert title, fixed audience, identity, revision, binding version and edit/publish booleans. No descriptions, prompts, credentials, bindings, live records or hidden inventory labels escape. Content policy remains authored owner-side; this endpoint does not run it.

## Invalidation signals to InferOps (FAC-480)

When a workspace leaves a Space, InferOps must stop showing the discovery entries bound to it. The
three cases are an unlink (`changeSpace(null)`), a move to another Space, and deletion
(`beginDeletion`). The Overseer records one signal in the same synchronous write as the change:
`#putSpace` for unlink and move, the deletion transaction for deletion. Each signal goes in its
`discoverySignals` collection. The body is fixed when it is recorded: `{v: 1, action: "invalidate",
signal_id, source_instance, scope, reason, container_key, object_keys: null,
valid_from_binding_version}`. The scope is the Space the workspace left. The container is the
workspace ID. The fence is the new `spaceVersion` for an unlink or move, and `null` for a deletion,
because nothing stays valid. A first link (`adoptCreationSpace`) records nothing, and so does a
deployment without `signalAudience` or a Space outside `spaceIds`.

Removing one app (`removeWorkpiece` on a committed, non-pending gadget in a linked workspace)
records a `deleted` signal in the same write, naming only that app: `object_keys` is
`["<workspace>.<gadgetId>"]` and there is no fence, because workpiece IDs are never reused.
InferOps invalidates that app's entry alone; the workspace's other apps keep theirs. A pending
draft was never discoverable, so its removal records nothing.

`deliverDiscoverySignals` (single-flight, called from `#putSpace` with `waitUntil` and from every
alarm pass) sends each due signal. It POSTs to `${proofOrigin}/knowledge/discovery-source-signals/${ownerKey}`
under a fresh 30-second HS256 assertion: `iss` is `sourceIssuer`, `aud` is the separate
`signalAudience`, and `request_digest` covers the exact body. The redirect mode is `manual`, and the
call times out after ten seconds. A 200 or 404 removes the signal. A 404 means InferOps serves no
such scope, so there is nothing to suppress there. Anything else backs off: 5 seconds doubling, at
most an hour. The signal is dropped after eight attempts, with a `discovery.signal.dropped` warning.
`#updateAlarm` wakes for the earliest pending signal. Physical deletion (`deleteAll`) waits until
the collection is empty, so a deletion's signal is sent or dropped before its storage goes.

The signal is a prompt, not the boundary. InferOps acts on it only inside the configured owner
Space, and it can only suppress there. Until the signal arrives, and if it is dropped, the read-time
source checks above (`getDiscoveryGadgets` refuses a deleting workspace or a Space mismatch) keep
the entries out of search and open. Blueprint retirement on workspace deletion
(`retireDiscoveryWorkspace`) is suppressed only by those read-time checks. A Blueprint has its own
binding and Space, owned by the User DO, which has no signal outbox; a User-side signal for it is a follow-up.

## Bounds and failures

Assertions are at most 4096 characters, requests at most 16384 UTF-8 bytes, responses at most 65536 bytes, with at most four concurrent locator lookups and one total eight-second deadline. No redirects or retries occur. Workerd rejects the Fetch `error` redirect mode, so the OS callback uses `manual` and rejects every redirect status before parsing the response; the Node caller can use `error`. Binding checks the deadline again inside its synchronous native CAS so a timed-out request cannot later mutate.

Caller abort now cancels body/proof waits and prevents later dispatch or a successful handler response. Cancellation cleanup is fire-and-forget so an uncooperative stream cannot extend the deadline. This is distinct from the absolute deadline enforced at owner CAS: abort after a binding RPC has been dispatched may leave a committed write with an ambiguous response, and cannot roll it back. A retry requires fresh authorization and the existing expected-version CAS. UTF-8 decoding is fatal and preserves BOM bytes (`ignoreBOM: true`); prepending BOM or whitespace cannot preserve a signed exact-body digest.

All responses use `Cache-Control: no-store`. Authentication failure is 401 `UNAUTHENTICATED`; inaccessible source/identity is 404 `NOT_FOUND`; invalid or oversized input is 422 `INVALID_REQUEST`/`LIMIT_EXCEEDED`; proof/runtime unavailability is 503 `AUTHORITY_UNAVAILABLE`. Inventory omits inaccessible requested locators and withholds every target on unavailable proof. Authorized stale binding CAS is 409 `BINDING_CONFLICT` with current version. Native exception text never appears in responses.

## Verification and remaining integration

`__tests__/discovery-authority.test.ts` runs the production server routes inside workerd against actual User/Overseer typed storage, stable subject mapping and SharingManager. It covers current grants, cold pure reads, wrong Space, unknown subjects, provider-proof denial, strict assertions, original-session proof consumption/revocation, identity tampering, Blueprint CAS/scope cycles and native deletion/republication. The only external callback is an isolated one-use central-proof fixture; acceptance of the real Ops session/grant callback is separately exercised by the two-sided HTTP integration fixture. That fixture's seed/control endpoints are outside production source: `packages/integration-tests/discovery-fixture/` (README there; `pnpm --filter @gadgets/integration-tests discovery-fixture`), which boots the real Workshop, the InferLab sign-in gatekeeper and the InferLab operations gatekeeper on workerd for the InferOps discovery suites. The discovery editor writes over the person's operations connection, never their sign-in (review H2 on #549): see `gatekeeper-inferlabops/src/discovery-editor.ts`.

Production key provisioning, rollout, full FAC-478 search visibility/native-open and downstream search delivery remain outside this patch.
