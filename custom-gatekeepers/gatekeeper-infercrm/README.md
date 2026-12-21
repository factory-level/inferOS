# gatekeeper-infercrm

**Status: scaffold.** Not yet reviewed past scaffold, so releases and the default custom-gatekeeper
selection leave it out; a person moves `connection.json`'s `status` on.

A company's InferCRM for agents and Gadgets, reached the way inferops ADR 0052 specifies, never with a
CRM key:

- **Connect.** The account is the person. Connecting sends them to InferLab's Settings → Connected
  apps with no Space named, where they pick one of their Spaces that has a CRM paired and where they
  hold `crm-connection:manage`. That makes an `infercrm` Space connection. "Connect another Space"
  (the account's reconnect) makes more; each is staged until the Workshop commits it for the owner's
  browser. Every connection must be InferCRM's, in this deployment's company (`INFEROPS_COMPANY`),
  named by InferOps, and the same person's. Refused ones are signed out at once. There is no
  company-wide InferLab sign-in at any point.
- **Read.** A binding (`infercrm://<company>.<space>/crm`) is the CRM of one connected Space. A Space
  the account hasn't connected is refused with "Connect this Space first". Minting checks the CRM's
  own identity names that company and Space. Every read runs on a five-minute delegation, minted
  from the Space connection (`POST /auth/delegations`) and reused until shortly before it expires.
  InferCRM checks each delegation with InferOps and runs the read as the person's own CRM account.
- **Observe.** Every read is an observation titled by InferCRM's REST operation id and record id (for
  example `InferCRM deals.byId d1`), saying how much came back, never a field value or a query.
  Sharing is private-only (strategy A).
- **Measure.** The binding reports its verified capture scope (company, Space, person), so an agent
  run's InferEval evidence is attributed to the Space, and joins on the same operation ids.

- **Change.** Each change is proposed, never simulated: it waits for approval in InferOS and is
  then applied as the person, once, under an idempotency key. Archiving a company, contact or deal,
  and raising a contact's job change, are person-only by design: no auto-approval rule applies them.
  A found value or brief goes through InferCRM's evidence rules, and what they decided is the
  change's result. A change made with `expectedRevision`
  never overwrites a record that changed since it was read.

## Layout

| Path | What it is |
| --- | --- |
| `src/types.d.ts` | The agent-facing contract (`InferCrmSession`). Review it first |
| `src/infercrm.ts` | The connect legs, vendor, account, verifier, the Space facet and the session |
| `src/connections.ts` | `InferCrmConnections`: one account's Space connections, sealed at rest, and its delegations |
| `src/crm-client.ts` | InferCRM's REST reads, one named function per route, and the mapping onto the agent's types |
| `src/writes.ts` | The changes an agent can propose, checked into the requests they send, and how each is applied |
| `src/config.ts` | The deployment's settings; any required one missing turns the connection off |
| `__tests__/` | The workerd suite against a fake InferLab and a fake InferCRM, plus the shared conformance suite |

## Configure

| Name | Kind | What |
| --- | --- | --- |
| `BASE_URL` | var | This gatekeeper's public URL, `<PUBLIC_BASE_URL>/gatekeeper/infercrm` |
| `INFERLAB_AUTH_ORIGIN` | var | InferOps' auth origin. Required |
| `INFERLAB_APP_ORIGIN` | var | InferLab's web origin. Required |
| `INFERCRM_CONNECTION_KEY` | secret | Base64 of 32 random bytes. Required |
| `INFEROPS_COMPANY` | var | The deployment's one company |
| `INFEROPS_EDGE_SECRET` | secret | Sent to `INFERLAB_AUTH_ORIGIN` only |
| `INFERCRM_ENABLED` | var | `"false"` turns it off |

## Test

```sh
pnpm --filter @inferos/gatekeeper-infercrm test:run
```
