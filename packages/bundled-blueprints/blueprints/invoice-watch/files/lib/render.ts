// Draws Invoice Watch into a root element: one function from what the server answered (or that it
// has not answered yet) to the DOM. Text only ever reaches the page through textContent, so a
// customer's name is shown as written and never parsed as markup.
import type { Invoice, InvoiceWatch } from "./protocol.ts";

/** What the page shows: the server's answer, or that it is still being read. */
export type View = { state: "loading" } | InvoiceWatch;

export const STYLES = `
:root { color-scheme: light dark; }
* { box-sizing: border-box; }
html, body { margin: 0; }
body {
  font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
  font-size: 14px; line-height: 1.45;
  background: Canvas; color: CanvasText;
}
.app { max-width: 720px; margin: 0 auto; padding: 20px 16px 32px; }
.head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
h1 { margin: 0; font-size: 18px; font-weight: 600; }
.line { margin: 2px 0 0; color: GrayText; font-size: 13px; }
.button { font: inherit; font-size: 13px; padding: 6px 12px; border-radius: 6px;
  border: 1px solid GrayText; background: transparent; color: inherit; cursor: pointer; }
.button:disabled { cursor: default; opacity: .6; }
.state { margin-top: 20px; padding: 16px; border: 1px solid GrayText; border-radius: 8px; }
.state.failed, .state.not-connected { border-style: dashed; }
.state p { margin: 0; }
.state .reason { margin-top: 4px; color: GrayText; font-size: 12px; }
.count { margin: 20px 0 8px; font-weight: 600; }
table { width: 100%; border-collapse: collapse; border: 1px solid GrayText; border-radius: 8px; }
th, td { padding: 8px 12px; text-align: left; overflow-wrap: anywhere; }
th { font-size: 12px; color: GrayText; font-weight: 600; }
td.amount, th.amount { text-align: right; white-space: nowrap; }
tr + tr td { border-top: 1px solid GrayText; }
.notice { margin-top: 10px; color: GrayText; font-size: 12px; }
@media (max-width: 480px) { .app { padding: 14px 12px 24px; } h1 { font-size: 16px; } }
@media print {
  :root { color-scheme: light; }
  body { background: #fff; color: #000; }
  .button { display: none; }
  tr { break-inside: avoid; }
}
`;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** A bordered message: what a person sees for every state that is not the list. */
function message(kind: string, text: string, detail?: string): HTMLElement {
  const box = el("div", `state ${kind}`);
  box.setAttribute("role", kind === "failed" ? "alert" : "status");
  box.append(el("p", "", text));
  if (detail) box.append(el("p", "reason", detail));
  return box;
}

/** An amount in minor units of `currency`, written in that currency. */
export function money(minor: number, currency: string): string {
  try {
    const format = new Intl.NumberFormat(undefined, { style: "currency", currency });
    return format.format(minor / 10 ** (format.resolvedOptions().maximumFractionDigits ?? 2));
  } catch {
    // A currency code Intl doesn't know: still show the amount, with the code InferOps sent.
    return `${(minor / 100).toFixed(2)} ${currency}`;
  }
}

function overdueTable(invoices: Invoice[]): HTMLElement {
  const table = el("table", "");
  const head = el("tr", "");
  head.append(el("th", "", "Invoice"), el("th", "", "Customer"), el("th", "", "Due"), el("th", "amount", "Owed"));
  table.append(head);
  for (const invoice of invoices) {
    const row = el("tr", "");
    row.dataset.invoiceId = invoice.id;
    row.append(
      el("td", "", invoice.invoiceNumber),
      el("td", "", invoice.customerName),
      el("td", "", invoice.dueDate ?? "No due date"),
      el("td", "amount", money(invoice.balanceMinor, invoice.currency)),
    );
    table.append(row);
  }
  return table;
}

/** Replaces `body`'s content with `view`. */
export function renderView(body: HTMLElement, view: View): void {
  body.replaceChildren();
  body.setAttribute("aria-busy", String(view.state === "loading"));
  switch (view.state) {
    case "loading":
      body.append(message("loading", "Reading the Space's invoices…"));
      return;
    case "notConnected":
      body.append(message("not-connected", view.message));
      return;
    case "failed":
      body.append(message("failed", view.message, view.reason === "Unexpected" ? undefined : `InferLab operations: ${view.reason}`));
      return;
    case "ready":
      if (view.overdue.length === 0) {
        body.append(message("empty", "No invoices are overdue"));
      } else {
        const count = view.overdue.length === 1 ? "1 invoice is overdue" : `${view.overdue.length} invoices are overdue`;
        body.append(el("p", "count", count), overdueTable(view.overdue));
      }
      body.append(el("p", "notice", view.watching
        ? "Watching for paid and overdue invoices. Turn the hook on or off in Activity."
        : "Not watching: choose Watch invoices to be alerted on Home when an invoice is paid or becomes overdue."));
      return;
  }
}
