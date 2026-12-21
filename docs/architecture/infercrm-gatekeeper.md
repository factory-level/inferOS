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
connection and short-lived delegations, never a CRM key. This is Wave A, reads only. Its
`connection.json` status is `scaffold`, so releases and the default custom-gatekeeper selection
leave it out.

## Components

| Path | Responsibility |
| --- | --- |
| `src/infercrm.ts` | The two HTTP legs of a connect, the vendor, the account, the verifier, the Space facet (`InferCrmSpaceGatekeeper`) and the session |
| `src/connections.ts` | `InferCrmConnections`, one per account: connect attempts, Space connections sealed at rest, staged Spaces, delegations and revocation |
| `src/crm-client.ts` | InferCRM's REST reads under `/rest`, one function per route, each response read field by field into the agent's types |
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
  amounts as minor units with a currency, no message bodies, facts or briefs. Reads show only what
  the CRM holds.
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
- The shared conformance suite's write cases and the admitted-collaborator case are skipped:
  Wave A has no writes, and it shares nothing (strategy A).

## Open Questions

- None.
