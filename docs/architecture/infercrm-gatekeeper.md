---
title: InferCRM gatekeeper
design: https://github.com/factory-level/inferops/blob/develop/docs/human/architecture/inferos/infercrm-gatekeeper.md
covers:
  - custom-gatekeepers/gatekeeper-infercrm
updated: 2026-12-21
---

# InferCRM gatekeeper

## Overview

`custom-gatekeepers/gatekeeper-infercrm` gives agents and Gadgets a company's InferCRM in one InferOps
Space at a time. It reaches the CRM the way inferops ADR 0052 specifies: through an `infercrm` Space
connection and short-lived delegations, never a CRM key. It reads (Wave A) and proposes changes
for approval in InferOS (Wave B). Its
`connection.json` status is `scaffold`, so releases and the default custom-gatekeeper selection
leave it out.

## Components

| Path | Responsibility |
| --- | --- |
| `src/infercrm.ts` | The two HTTP legs of a connect, the vendor, the account, the verifier, the Space facet (`InferCrmSpaceGatekeeper`) and the session |
| `src/connections.ts` | `InferCrmConnections`, one per account: connect attempts, Space connections sealed at rest, staged Spaces, delegations and revocation |
| `src/crm-client.ts` | InferCRM's REST reads under `/rest`, one function per route, each response read field by field into the agent's types; `send`, which sends one approved change with its idempotency key |
| `src/writes.ts` | The changes an agent can propose: each input checked into the exact request it sends, the kit action set (`defineActions`) that describes, applies and rejects them, and what each CRM answer means for the action |
| `src/config.ts` | The deployment's settings; a missing or malformed required one turns the connection off |
| `src/types.d.ts` | The agent-facing contract, `InferCrmSession` |
| `custom-gatekeepers/gatekeeper-inferlab-kit` | The Space connection client, the delegation mint, the edge header and the deployment-company check it shares |

## Data and Control Flow

- **Connect.** `connectAccount` makes an account and a single-use link. The link's leg sends the
  browser to InferLab's Settings → Connected apps with PKCE and no Space, so the person picks one
  (ADR 0052 D1b). The callback leg exchanges the code on the back channel. It keeps the connection
  only when it is InferCRM's, in the deployment's company, named (company and Space slugs, Space
  name) and the account's own person; anything else is signed out at once. The first Space completes
  the connect. `reconnect` ("Connect another Space") stages another Space until the Workshop calls
  `commitReconnect`, and a newer connection to the same Space replaces and ends the older one.
- **Bind.** A resource URL `infercrm://<company>.<space>/crm` must match one of the account's
  connections, or it is refused with "Connect this Space first". Minting reads the CRM's
  `GET /rest/workspace/identity` on a delegation and refuses a CRM that names another company or
  Space. The binding carries the verified capture scope: company, Space and person.
- **Read.** Each read takes a delegation from the account's `InferCrmConnections`, minted with the
  Space connection's token and reused until 30 seconds before it expires. A delegation the CRM
  refuses is dropped and the read retried once on a fresh one. A refused mint refreshes the
  connection once; refused again, the connection is ended and `credentialsExpired` sent when it was
  the last. Each read is an observation titled by InferCRM's REST operation id (its tRPC procedure
  path, such as `deals.byId`) and record id, giving counts, never a field value or a query.
  Responses are mapped onto the agent's types: nested lists capped at 50 with a truncation flag,
  amounts as minor units with a currency, no message bodies, facts or briefs. A company, contact or
  deal carries its `revision` (InferCRM's `updatedAt`). Reads show only what the CRM holds: a change
  that is waiting or was refused never appears in one.
- **Relay a client's run.** An outside client that calls through a Gadget (inferAgent's bridge)
  passes its own run and tool-call ids as `callTool`'s third argument. That call's read
  observations carry them as `ObservationDescription.origin`, so the Overseer records the read
  joined to the client's run (see `docs/infereval-capture-binding.md`). They are unverified labels:
  the session never keeps them past the call, and the capture scope still comes from the binding.
- **Propose.** The session's fourteen changes (create, update and archive a company, contact or
  deal; move a deal to a stage; add a note or task; record a found value, write a brief and raise a
  job change on a contact) match the routes the `infercrm` connection's scope lists. Each input is checked into the exact request it will send, then staged in the binding's
  kit action journal and submitted with `delivery: "await-decision"`: nothing is simulated, and the
  agent reads the outcome with `getActionResult`. The description shows every value sent and the
  revision it was read at, so it is complete. Every kind but archiving and a job change is
  `autoApprovable`; the three archive kinds and `contactJobChange` never set it and are left out of
  `getAutoApprovableActions`, so a stored rule for one never fires: they are person-only by design.
- **Found values.** A fact (`POST /contacts/{id}/facts`) or a brief (`POST /contacts/{id}/brief`)
  carries its evidence, 1 to 20 items of the kinds InferCRM weighs, and goes through InferCRM's own
  evidence rules when applied: below the floor nothing is kept, a value a person entered is never
  overridden, VERIFIED evidence or an empty field applies, and anything else stays a proposal for a
  rep. So an applied change can have changed nothing: what InferCRM decided (`stored`, `applied`,
  `band`, `reason`) is the action's result, never a failure. A job change
  (`POST /contacts/{id}/job-change`) reports whether one was raised the same way. These routes take
  no revision: the evidence rules, not a revision, protect a person's value. A tool input that the
  session's RPC types refuse answers `INVALID_REQUEST` like one the gatekeeper's own checks refuse. The generic tools list each change as
  not read-only and answer it `pending`.
- **Apply.** On approval the change is sent on a fresh delegation as the person, with
  `Idempotency-Key: <binding id>:<action id>`, so InferCRM applies it at most once however often it
  is sent. An update carries `expectedRevision` when the agent passed one, and InferCRM's `412` is a
  `CONFLICT` known not applied. `400`/`422`, `403` and `404` are terminal refusals. No answer, a
  `5xx` or `429` leaves the change pending, and a resend is safe under the same key. InferCRM's
  `409` for a key whose first attempt hasn't finished is an unknown outcome. A created record's id,
  or InferCRM's decision about a found value, is the action's result. A rejected change is recorded and never sent. Changes aren't reverted;
  the agent proposes the change that undoes one.
- **Share.** Strategy A: `addObserver` always refuses.
- **Revoke.** Signs every Space connection, staged ones included, out at InferLab, then forgets the
  account.

## Configuration

`BASE_URL`, `INFERLAB_AUTH_ORIGIN`, `INFERLAB_APP_ORIGIN` and the secret `INFERCRM_CONNECTION_KEY` (32
random bytes, base64) are required; without them the vendor offers no resource and refuses to
connect. `INFEROPS_COMPANY` names the one company whose Spaces are accepted. `INFEROPS_EDGE_SECRET`
is sent to `INFERLAB_AUTH_ORIGIN` only. `INFERCRM_ENABLED="false"` turns the connection off.

## Divergences from Design

- The design's types promise full deal summaries inside a contact and full contact summaries
  inside a deal. InferCRM's contact and deal details return less, so those stay narrow
  (`ContactDeal`, `DealContact`). A company's open deals are full `DealSummary` rows, read with the
  deal search's company filter, and a company carries its `lastActivityAt`; both need InferCRM's
  company filter and company `lastActivityAt` (A6).
- A contact's `lastActivityAt` is always null from `getContact`: InferCRM's contact detail has none.
- The design's example tool name is `contacts.get`; InferCRM's operation id is `contacts.byId`.
- The shared conformance suite's admitted-collaborator case is skipped: the connector shares
  nothing (strategy A).
- The design's change receipt has a `status()` function. The session returns `{ actionId, message }`
  and the agent reads the outcome with `getActionResult(actionId)`, the same call the generic tools
  use, so one receipt shape serves both and survives a new session.
- The design names field archiving as person-only. No field-archiving change exists yet, so only the
  three record archives are; a later field-archiving kind joins them.

## Open Questions

- None.
