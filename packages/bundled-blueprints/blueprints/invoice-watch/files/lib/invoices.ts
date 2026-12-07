// Invoice Watch's reading of InferOps' answers, and the attention an event raises: pure functions,
// so the server and its tests use the same ones. Nothing here calls anything.
import type { Invoice, InvoiceAttentionIntent, InvoiceEvent } from "./protocol.ts";

const STATUSES: readonly string[] = ["open", "overdue", "paid"];
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Who is asked: the holders of `invoice:read` in the event's Space, the people who may see the
 * invoice. The host still checks each one can see it before giving them an item.
 */
export const AUDIENCE_PERMISSION = "invoice:read";

/** Each event type Invoice Watch subscribes to: its attention reason, and the status it means. */
export const WATCHED = {
  "invoice.invoice.paid": { reason: "invoice_paid", status: "paid" },
  "invoice.invoice.overdue": { reason: "invoice_overdue", status: "overdue" },
} as const;

/** One InferOps invoice, field by field, or null when any field this reads isn't what it says. */
export function invoiceOf(value: unknown): Invoice | null {
  const v = value as Record<string, unknown> | null;
  if (typeof v !== "object" || v === null) return null;
  const { id, invoiceNumber, customerName, dueDate, currency, balanceMinor, status } = v;
  if (typeof id !== "string" || typeof invoiceNumber !== "string" || typeof customerName !== "string") return null;
  if (!(dueDate === null || (typeof dueDate === "string" && DATE.test(dueDate)))) return null;
  if (typeof currency !== "string" || typeof balanceMinor !== "number" || !Number.isFinite(balanceMinor)) return null;
  if (typeof status !== "string" || !STATUSES.includes(status)) return null;
  return { id, invoiceNumber, customerName, dueDate, currency, balanceMinor, status: status as Invoice["status"] };
}

/**
 * The overdue invoices of an `invoice.list` answer (`{ invoices: [...] }`), the longest overdue
 * first, or null when the answer isn't an invoice list. One unreadable invoice makes the whole
 * answer unreadable: a list missing some would look complete.
 */
export function overdueOf(answer: unknown): Invoice[] | null {
  const list = (answer as { invoices?: unknown } | null)?.invoices;
  if (!Array.isArray(list)) return null;
  const invoices: Invoice[] = [];
  for (const item of list) {
    const invoice = invoiceOf(item);
    if (!invoice) return null;
    invoices.push(invoice);
  }
  return invoices
    .filter(invoice => invoice.status === "overdue")
    .sort((a, b) => (a.dueDate ?? "").localeCompare(b.dueDate ?? "") || a.invoiceNumber.localeCompare(b.invoiceNumber));
}

/** Why an event raises nothing: never a failure, a decision the hook logs. */
export type NoIntent = { skip: string };

/**
 * The attention intent `event` raises, or why it raises none. It throws, so the delivery fails
 * and shows in Activity, when the event or its invoice can't be read: that is never a silent drop.
 *
 * - Paid: "the work can close". It names the invoice and asks; it never passes a gate or closes
 *   anything.
 * - Overdue: the invoice is past due and still owed.
 *
 * The invoice was read again at delivery. When it no longer has the status its event means (paid
 * since it became overdue, say), nothing is raised: the item would be out of date when shown.
 */
export function intentFor(event: InvoiceEvent): InvoiceAttentionIntent | NoIntent {
  const watched = WATCHED[event.type as keyof typeof WATCHED];
  if (!watched) throw new TypeError(`Invoice Watch doesn't watch ${String(event.type)} events.`);
  if (event.resource?.kind !== "invoice/invoice") throw new TypeError("The event isn't about an invoice.");
  for (const field of [event.eventId, event.workspaceId, event.tenantId, event.resource.id]) {
    if (typeof field !== "string" || field.length === 0) throw new TypeError("The event is missing its ids.");
  }
  const invoice = invoiceOf((event.record as { invoice?: unknown } | null)?.invoice);
  if (!invoice) throw new TypeError("InferOps answered an unreadable invoice.");
  if (invoice.id.toLowerCase() !== event.resource.id.toLowerCase()) {
    throw new TypeError("InferOps answered another invoice than the event names.");
  }
  if (invoice.status !== watched.status) {
    return { skip: `invoice ${invoice.invoiceNumber} is ${invoice.status} now, so ${event.type} raises nothing` };
  }
  return {
    v: 2,
    sourceEventId: event.eventId,
    reason: watched.reason,
    target: { tenantId: event.tenantId, kind: "invoice/invoice", id: event.resource.id },
    audience: { kind: "permission-holders", workspaceId: event.workspaceId, permission: AUDIENCE_PERMISSION },
  };
}
