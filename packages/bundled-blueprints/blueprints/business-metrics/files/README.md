# Business Metrics

Shows how one InferOps Space's business is doing, from InferOps' `metrics.business_summary`.

- **Binding.** `SPACE` is the InferLab operations read-only Space connection
  (`inferops://<company>.<space>/space`), confirmed by the person in InferLab under Settings,
  Connected apps. Never the company-wide connection. Its session is documented in the binding's own
  API (`describeBinding SPACE`).
- **Server** (`server.ts`). `getMetrics()` calls `SPACE.getBusinessSummary()` once and checks
  every field it uses (`lib/summary.ts`), keeping only those. With no `SPACE` bound it answers
  `notConnected`, never empty figures. A refused read answers `failed` with the documented error
  name (`NotFound`, `Forbidden`, `ConnectionExpired`) and a message for a person; an answer that
  isn't a summary is `Unreadable`.
- **No model calls, nothing stored.** The one read above is all it does. Every call reads InferOps
  again, so the figures are what the person who connected the Space may see now. A gadget stores
  nothing.
- **Client** (`client.ts`, `lib/render.ts`). Draws loading, not connected (also for a connection
  that ended or was revoked), failed, empty ("No work in this Space yet") and the figures:
  - work now by state group, open and overdue;
  - this period against the baseline: completed, cancelled and cycle time;
  - by work template (template names are the company's own);
  - gates: waiting, failed, approvals waiting and the longest approval wait, by kind;
  - money, reviews and CRM, each only when InferOps sends it. Each one InferOps lists as absent is
    named with its reason, so a missing section never reads as zero. Money amounts are in minor
    units of the summary's currency.
- **Period.** InferOps' defaults: the 30 days to today and the 30 before, read in UTC.
- **Export.** PDF of the page only.
