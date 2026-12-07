/* =========================================================================
 *  Invoice Watch -- the Durable Object
 *  -----------------------------------------------------------------------
 *  Reads one InferOps Space's invoices through the SPACE binding: the
 *  read-only Space connection the person confirmed in InferLab, never their
 *  company-wide connection. It keeps nothing of InferOps and makes no model
 *  calls.
 *
 *  Watching (FAC-421): `watchInvoices()` subscribes one Space Hook to the
 *  Space's paid and overdue invoice events. The person turns it on in
 *  Activity; each event then raises a Needs attention item through the
 *  host's attention capability, citing InferOps' event id, for the holders
 *  of `invoice:read` in that Space:
 *  - paid: "the work can close". It never passes a gate or closes anything;
 *  - overdue: the invoice is past due and still owed.
 *  The gatekeeper reads each event and its invoice again with the
 *  connection before the hook sees it. The only thing stored is that the
 *  hook was made.
 * ========================================================================= */

import * as workers from "cloudflare:workers";
import { DurableObject, RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
import { intentFor, overdueOf } from "./lib/invoices.ts";
import type {
  Attention, GadgetEnv, InvoiceEvent, InvoiceEventType, InvoiceWatch, ReadFailure, WatchState,
} from "./lib/protocol.ts";

/**
 * workerd's persistent-stub symbol, which the stock Workers types don't declare yet. Typed here,
 * rather than by augmenting `cloudflare:workers`, because the package type-checks every bundled
 * blueprint's server in one program, and Review Alerts already declares the augmentation.
 */
const restore: unique symbol = (workers as unknown as { restore: never }).restore;

/** The restore parameters of this gadget's one hook. */
const HOOK = { type: "invoice-watch" } as const;

/** The Space Hook types it watches, and no others. */
const TYPES: InvoiceEventType[] = ["invoice.invoice.paid", "invoice.invoice.overdue"];

/** The storage key recording that the hook was made, so a second watch makes no second hook. */
const WATCHING_KEY = "watching";

const NOT_CONNECTED =
  "Not connected: connect an InferOps Space to watch its invoices. You confirm the connection in InferLab, under Settings, Connected apps.";
const WATCHING = "Watching for paid and overdue invoices. Turn the hook on in Activity to be alerted.";
const NO_EVENTS = "This InferOS doesn't receive InferOps events for that Space, so it can't watch its invoices.";

/** What a person is told for each way a read can fail. Never the error's own text. */
const FAILURE_MESSAGES: Record<ReadFailure, string> = {
  NotFound: "This Space wasn't found, or the person who connected it can no longer see it.",
  Forbidden: "This Space connection may not read invoices: it needs invoice:read in the Space.",
  ConnectionExpired:
    "The Space connection ended or was revoked in InferLab. Connect the Space again, and confirm it in InferLab under Settings, Connected apps.",
  Unreadable: "InferLab operations answered with something that isn't an invoice list. Try again.",
  Unexpected: "Couldn't read this Space's invoices from InferLab operations. Try again.",
};

/** The failures a Space read names; anything else is `Unexpected`. */
const KNOWN_FAILURES = new Set<string>(["NotFound", "Forbidden", "ConnectionExpired"]);

/** The documented failure an error names, or `Unexpected`. */
export function failureOf(error: unknown): ReadFailure {
  const name = error instanceof Error ? error.name : undefined;
  return name !== undefined && KNOWN_FAILURES.has(name) ? name as ReadFailure : "Unexpected";
}

/**
 * The hook the Space's invoice events reach: one attention intent per paid or overdue invoice,
 * citing the event. Anything it can't read throws, so the delivery fails and shows in Activity.
 * An event whose invoice has since moved on raises nothing, and says so in the log.
 */
class InvoiceHook extends RpcTarget {
  readonly #attention: Attention | undefined;

  constructor(attention: Attention | undefined) {
    super();
    this.#attention = attention;
  }

  async receiveEvent(event: InvoiceEvent): Promise<void> {
    if (!this.#attention) throw new Error("Attention is unavailable to this gadget.");
    const intent = intentFor(event);
    if ("skip" in intent) {
      console.log(`Invoice Watch: ${intent.skip}.`);
      return;
    }
    // The same event raises the same intent, which the host keeps once: a replay changes nothing.
    await this.#attention.raise(intent);
  }
}

export class Gadget extends DurableObject<GadgetEnv> {
  /**
   * The watch in flight, if any. `subscribe` is an outgoing call, so the input gate opens while it
   * runs: a second `watchInvoices()` then must join this one, not make a second hook.
   */
  #watching: Promise<WatchState> | null = null;

  /** Every delivery of the hook `watchInvoices()` made comes back through here. */
  async [restore](params: { type?: string }): Promise<InvoiceHook> {
    if (params?.type !== HOOK.type) throw new TypeError(`Unknown restore type: ${String(params?.type)}`);
    return new InvoiceHook(this.env.ATTENTION);
  }

  /**
   * Makes this gadget's Space Hook on paid and overdue invoices, once. It starts disabled: the
   * person turns it on in Activity. A second call makes no second hook.
   */
  async watchInvoices(): Promise<WatchState> {
    this.#watching ??= this.#watch().finally(() => { this.#watching = null; });
    return this.#watching;
  }

  async #watch(): Promise<WatchState> {
    const space = this.env.SPACE;
    if (!space) return { state: "notConnected", message: NOT_CONNECTED };
    if (await this.ctx.storage.get(WATCHING_KEY)) return { state: "watching", created: false, message: WATCHING };
    try {
      await space.subscribe(await this.ctx.restore(HOOK), TYPES);
    } catch (error) {
      const reason = failureOf(error);
      return { state: "failed", message: reason === "Unexpected" ? NO_EVENTS : FAILURE_MESSAGES[reason] };
    }
    await this.ctx.storage.put(WATCHING_KEY, true);
    return { state: "watching", created: true, message: WATCHING };
  }

  /** The bound Space's overdue invoices, read now, and whether the hook was made. */
  async getInvoiceWatch(): Promise<InvoiceWatch> {
    const space = this.env.SPACE;
    if (!space) return { state: "notConnected", message: NOT_CONNECTED };
    let answer: unknown;
    try {
      answer = await space.listInvoices();
    } catch (error) {
      const reason = failureOf(error);
      return { state: "failed", reason, message: FAILURE_MESSAGES[reason] };
    }
    const overdue = overdueOf(answer);
    if (!overdue) return { state: "failed", reason: "Unreadable", message: FAILURE_MESSAGES.Unreadable };
    return { state: "ready", overdue, watching: Boolean(await this.ctx.storage.get(WATCHING_KEY)) };
  }

  /**
   * How many keys this gadget has stored: none of what it reads, because Invoice Watch keeps no
   * copy of InferOps; only the marker that its hook was made, once `watchInvoices()` made it. The
   * instantiation proof reads it to show a fresh gadget starts empty.
   */
  async storedKeyCount(): Promise<number> {
    return (await this.ctx.storage.list()).size;
  }
}

/** Only a PDF of what is on screen: the invoices live in InferOps, so there is no file of its own. */
export class ExportHandler extends WorkerEntrypoint {
  async getExportFormats() {
    return [{
      id: "pdf",
      label: "PDF",
      mode: "browser",
      contentType: "application/pdf",
      fileExtension: ".pdf",
    }];
  }
}
