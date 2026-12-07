# Invoice Watch

Shows one InferOps Space's overdue invoices, and alerts on Home when an invoice is paid or becomes
overdue.

- **Binding.** `SPACE` is the InferLab operations Space connection (`inferops://<company>.<space>/space`):
  read-only, confirmed by the person in InferLab under Settings, Connected apps. Never the
  company-wide connection. Its session is documented in the binding's own API (`describeBinding SPACE`).
- **Server** (`server.ts`). `getInvoiceWatch()` reads the Space's invoices (`listInvoices`, InferOps
  `invoice.list`) and returns the overdue ones, the longest overdue first, and whether the hook was
  made. With no `SPACE` bound it answers `notConnected`, never an empty list. A failed read answers
  `failed` with the documented error name (`NotFound`, `Forbidden`, `ConnectionExpired`), or
  `Unreadable` for an answer that isn't an invoice list, and a message for a person. A revoked
  connection answers `ConnectionExpired`.
- **Watching** (FAC-421). `watchInvoices()` subscribes one Space Hook to the Space's
  `invoice.invoice.paid` and `invoice.invoice.overdue` events (`SPACE.subscribe`, restored through
  `[restore]`), and stores only that it did, so a second watch makes no second hook. The hook
  starts disabled; the person turns it on in Activity.
  - The gatekeeper reads each event and its invoice again (`invoice.get`) with the connection
    before the hook sees it, and drops anything InferOps refuses then, a revoked connection included.
  - The hook raises attention (`env.ATTENTION.raise`, intent v2): the InferOps event id as the
    source, the invoice as the target, and the holders of `invoice:read` in the event's Space as the
    audience. The host checks the event is real and who may see the invoice.
  - Paid raises `invoice_paid`, "the work can close". It never passes a gate or closes anything.
    Overdue raises `invoice_overdue`.
  - An event whose invoice no longer has that status raises nothing and logs why. An event or
    invoice it can't read throws, so the delivery fails and shows in Activity.
  - The same event raises the same intent, which the host keeps once: a replay changes nothing.
- **Nothing of InferOps is stored**, and no model is called. A fresh gadget stores nothing.
- **Client** (`client.ts`, `lib/render.ts`). Draws loading, not connected, failed, none overdue and
  the overdue list. Watch invoices makes the hook; Refresh reads again.
- **Export.** PDF of the page only.
