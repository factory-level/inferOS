// What Invoice Watch's client and server share: the part of the InferLab operations Space session
// the server calls, the attention capability its hook raises through, and the answers it gives the
// client. Imported type-only on both sides, so none of it ships.

/** The Space Hook types Invoice Watch subscribes to. */
export type InvoiceEventType = "invoice.invoice.paid" | "invoice.invoice.overdue";

/**
 * The read-only Space session this gadget reads, as `env.SPACE` presents it: the methods of
 * `SpaceSession` in `packages/gatekeeper-inferlabops/src/types.d.ts` that Invoice Watch calls. It
 * reads InferOps with the Space connection the person confirmed in InferLab, never with their
 * company-wide connection.
 */
export interface SpaceSession {
  /** InferOps `GET /invoices` (`invoice.list`): every invoice of the Space. */
  listInvoices(): Promise<unknown>;
  /**
   * Have `hook.receiveEvent()` called with each committed event of these types in this Space. The
   * hook starts disabled; the person enables it in Activity. Every call makes another hook, so
   * call it once.
   */
  subscribe(hook: unknown, types?: InvoiceEventType[]): Promise<void>;
}

/**
 * A Space Hook delivery, as the hook receives it: the fields Invoice Watch reads. The gatekeeper
 * has already read the event and its invoice again (`GET /invoices/:id`, `invoice.get`) with the
 * Space connection, and dropped anything InferOps refused then.
 */
export interface InvoiceEvent {
  /** InferOps' id for the event: the same on every delivery of it. */
  eventId: string;
  type: string;
  /** The InferOps Space it was committed in. */
  workspaceId: string;
  /** The company the Space belongs to. */
  tenantId: string;
  resource: { kind: string; id: string };
  /** The invoice as InferOps answered it at delivery (`InvoiceDetail`). */
  record: unknown;
}

/**
 * An `inferlab.attention-intent` v2 about an invoice (`packages/workshop-backend/src/
 * attention-binding.d.ts`): the reason, the invoice its event names, and who is asked, by rule.
 */
export interface InvoiceAttentionIntent {
  v: 2;
  sourceEventId: string;
  reason: "invoice_paid" | "invoice_overdue";
  target: { tenantId: string; kind: "invoice/invoice"; id: string };
  audience: { kind: "permission-holders"; workspaceId: string; permission: string };
}

/**
 * The host's attention capability (`env.ATTENTION`, FAC-237). The host checks the event is real and
 * who may see the invoice, and gives each such person one item on their Home. Raising the same
 * intent again changes nothing.
 */
export interface Attention {
  raise(intent: InvoiceAttentionIntent): Promise<unknown>;
}

/** The bindings the gadget's Durable Object receives. `SPACE` is absent until one is connected. */
export interface GadgetEnv {
  SPACE?: SpaceSession;
  ATTENTION?: Attention;
}

/** The fields of an InferOps invoice this gadget reads. */
export interface Invoice {
  id: string;
  invoiceNumber: string;
  customerName: string;
  /** `YYYY-MM-DD`, or null when QuickBooks gave none. */
  dueDate: string | null;
  currency: string;
  /** What is still owed, in minor units of `currency`. */
  balanceMinor: number;
  status: "open" | "overdue" | "paid";
}

/**
 * Why a read of the Space failed. The first three are the names the Space session documents for
 * its errors; `Unreadable` is an answer that isn't an invoice list; `Unexpected` is anything else.
 */
export type ReadFailure = "NotFound" | "Forbidden" | "ConnectionExpired" | "Unreadable" | "Unexpected";

/** What the screen shows: the Space's overdue invoices now, and whether the hook was made. */
export type InvoiceWatch =
  | { state: "notConnected"; message: string }
  | { state: "failed"; reason: ReadFailure; message: string }
  | { state: "ready"; overdue: Invoice[]; watching: boolean };

/**
 * Whether the gadget alerts on paid and overdue invoices. `watching`: its hook exists; the person
 * turns it on in Activity, and it then raises a Needs attention item for each one.
 */
export type WatchState =
  | { state: "notConnected"; message: string }
  | { state: "failed"; message: string }
  | { state: "watching"; created: boolean; message: string };

/** The gadget's RPC surface, as the client's `gadget` stub presents it. */
export interface GadgetStub {
  getInvoiceWatch(): Promise<InvoiceWatch>;
  watchInvoices(): Promise<WatchState>;
}
