// @vitest-environment node
import { describe, expect, it } from "vitest";
import { restore } from "cloudflare:workers";
import { ExportHandler, Gadget, failureOf } from "../files/server.ts";
import { AUDIENCE_PERMISSION, intentFor, invoiceOf, overdueOf } from "../files/lib/invoices.ts";
import type { GadgetEnv, InvoiceEvent, SpaceSession } from "../files/lib/protocol.ts";

const TENANT = "00000000-0000-4000-8000-000000000c01";
const SPACE_ID = "00000000-0000-4000-8000-000000000011";
const INVOICE = "00000000-0000-4000-8000-0000000001a1";

/**
 * An InferOps invoice as `invoice.get` and `invoice.list` answer it, with fields this doesn't read.
 * Loosely typed on purpose: some tests pass what InferOps should never send.
 */
const invoice = (over: Record<string, unknown> = {}) => ({
  id: INVOICE, invoiceNumber: "1042", customerName: "Acme Electric", invoiceDate: "2026-11-01",
  dueDate: "2026-12-01", currency: "CAD", subtotalMinor: 100000, taxMinor: 5000, totalMinor: 105000,
  balanceMinor: 105000, status: "overdue", workItemId: null, projectId: null, matched: false,
  linkedAt: null, source: { importId: "00000000-0000-4000-8000-0000000001b1", asOf: "2026-12-02" },
  revision: "7", updatedAt: "2026-12-02T00:00:00Z", ...over,
});

/** A Space Hook delivery, as the gatekeeper hands it on. */
const delivery = (type: string, record: unknown, over: Partial<InvoiceEvent> = {}): InvoiceEvent => ({
  eventId: "00000000-0000-4000-8000-0000000001e1", type, workspaceId: SPACE_ID, tenantId: TENANT,
  resource: { kind: "invoice/invoice", id: INVOICE },
  record: { invoice: record, payments: [], pendingPayments: 0, references: [] }, ...over,
});

type Hook = { receiveEvent(event: InvoiceEvent): Promise<void> };

/** The gadget's `[restore]`, which workerd calls with the hook's parameters on each delivery. */
const restoreOn = (g: Gadget, params: { type?: string }): Promise<Hook> =>
  (g as unknown as Record<symbol, (p: { type?: string }) => Promise<Hook>>)[restore as symbol]!.call(g, params);

function named(name: string): Error {
  const error = new Error("from the gatekeeper");
  error.name = name;
  return error;
}

const storage = () => {
  const data = new Map<string, unknown>();
  return {
    data,
    get: async (k: string) => data.get(k),
    put: async (k: string, v: unknown) => { data.set(k, v); },
    list: async () => new Map(data),
  };
};

function gadget(env: GadgetEnv, store = storage()) {
  const restored: unknown[] = [];
  const state = { storage: store, restore: async (p: unknown) => { restored.push(p); return { stub: p }; } };
  return { g: new Gadget(state as unknown as DurableObjectState, env), store, restored };
}

const space = (over: Partial<SpaceSession> = {}): SpaceSession => ({
  listInvoices: async () => ({ invoices: [] }),
  subscribe: async () => {},
  ...over,
});

describe("Invoice Watch: reading invoices", () => {
  it("says it is not connected, rather than answering an empty list, when nothing is bound", async () => {
    expect(await gadget({}).g.getInvoiceWatch()).toEqual({
      state: "notConnected",
      message: "Not connected: connect an InferOps Space to watch its invoices. You confirm the connection in InferLab, under Settings, Connected apps.",
    });
  });

  it("shows only the overdue invoices, the longest overdue first, and whether it watches", async () => {
    const SPACE = space({
      listInvoices: async () => ({ invoices: [
        invoice({ id: "a", invoiceNumber: "1", dueDate: "2026-11-20" }),
        invoice({ id: "b", invoiceNumber: "2", status: "open" }),
        invoice({ id: "c", invoiceNumber: "3", status: "paid", balanceMinor: 0 }),
        invoice({ id: "d", invoiceNumber: "4", dueDate: "2026-11-02" }),
        invoice({ id: "e", invoiceNumber: "0", dueDate: "2026-11-20" }),
      ] }),
    });
    const answer = await gadget({ SPACE }).g.getInvoiceWatch();
    expect(answer.state === "ready" && answer.overdue.map(i => i.id)).toEqual(["d", "e", "a"]);
    expect(answer).toMatchObject({ state: "ready", watching: false });
  });

  it("answers an empty list when none is overdue", async () => {
    const SPACE = space({ listInvoices: async () => ({ invoices: [invoice({ status: "open" })] }) });
    expect(await gadget({ SPACE }).g.getInvoiceWatch()).toEqual({ state: "ready", overdue: [], watching: false });
  });

  it.each([
    ["NotFound", "This Space wasn't found, or the person who connected it can no longer see it."],
    ["Forbidden", "This Space connection may not read invoices: it needs invoice:read in the Space."],
    ["ConnectionExpired",
      "The Space connection ended or was revoked in InferLab. Connect the Space again, and confirm it in InferLab under Settings, Connected apps."],
  ])("explains a %s refusal in its own words (a revoked connection is ConnectionExpired)", async (name, message) => {
    const SPACE = space({ listInvoices: async () => { throw named(name); } });
    expect(await gadget({ SPACE }).g.getInvoiceWatch()).toEqual({ state: "failed", reason: name, message });
  });

  it("does not repeat the text of an error it does not know", async () => {
    const SPACE = space({ listInvoices: async () => { throw new Error("upstream said something private"); } });
    const answer = await gadget({ SPACE }).g.getInvoiceWatch();
    expect(answer).toEqual({
      state: "failed", reason: "Unexpected", message: "Couldn't read this Space's invoices from InferLab operations. Try again.",
    });
    expect(JSON.stringify(answer)).not.toContain("private");
  });

  it.each([
    ["no list", {}],
    ["not an array", { invoices: "many" }],
    ["one unreadable invoice", { invoices: [invoice(), invoice({ status: "void" })] }],
    ["a balance that isn't a number", { invoices: [invoice({ balanceMinor: "12" })] }],
    ["a due date that isn't a date", { invoices: [invoice({ dueDate: "soon" })] }],
  ])("reports %s as unreadable, never as a shorter list", async (_name, answer) => {
    const SPACE = space({ listInvoices: async () => answer });
    expect(await gadget({ SPACE }).g.getInvoiceWatch()).toEqual({
      state: "failed", reason: "Unreadable",
      message: "InferLab operations answered with something that isn't an invoice list. Try again.",
    });
  });

  it("names only the documented failures", () => {
    expect(failureOf(named("ConnectionExpired"))).toBe("ConnectionExpired");
    expect(failureOf(named("Unreadable"))).toBe("Unexpected");
    expect(failureOf(named("TypeError"))).toBe("Unexpected");
    expect(failureOf("NotFound")).toBe("Unexpected");
  });

  it("keeps nothing in storage after a read", async () => {
    const SPACE = space({ listInvoices: async () => ({ invoices: [invoice()] }) });
    const { g, store } = gadget({ SPACE });
    await g.getInvoiceWatch();
    expect(store.data.size).toBe(0);
    expect(await g.storedKeyCount()).toBe(0);
  });

  it("offers a PDF of the page and nothing else", async () => {
    const handler = new ExportHandler({} as ExecutionContext, {});
    expect(await handler.getExportFormats()).toEqual([
      { id: "pdf", label: "PDF", mode: "browser", contentType: "application/pdf", fileExtension: ".pdf" },
    ]);
  });
});

describe("Invoice Watch: watching", () => {
  it("is not connected without a Space, and makes nothing", async () => {
    const { g, store } = gadget({});
    expect(await g.watchInvoices()).toMatchObject({ state: "notConnected" });
    expect(store.data.size).toBe(0);
  });

  it("subscribes one Space Hook to paid and overdue only, once, and stores only that it did", async () => {
    const subscribed: unknown[] = [];
    const SPACE = space({ subscribe: async (hook, types) => { subscribed.push([hook, types]); } });
    const { g, store, restored } = gadget({ SPACE });
    expect(await g.watchInvoices()).toEqual({
      state: "watching", created: true,
      message: "Watching for paid and overdue invoices. Turn the hook on in Activity to be alerted.",
    });
    expect(await g.watchInvoices()).toMatchObject({ state: "watching", created: false });
    expect(restored).toEqual([{ type: "invoice-watch" }]);
    expect(subscribed).toEqual([
      [{ stub: { type: "invoice-watch" } }, ["invoice.invoice.paid", "invoice.invoice.overdue"]],
    ]);
    expect([...store.data.keys()]).toEqual(["watching"]);
    expect(await g.getInvoiceWatch()).toMatchObject({ state: "ready", watching: true });
  });

  it("two watches at once make one hook: the second joins the first", async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const subscribed: unknown[] = [];
    const SPACE = space({ subscribe: async (hook) => { await gate; subscribed.push(hook); } });
    const { g } = gadget({ SPACE });
    const both = Promise.all([g.watchInvoices(), g.watchInvoices()]);
    release();
    const [a, b] = await both;
    expect(a).toEqual(b);
    expect(a).toMatchObject({ state: "watching", created: true });
    expect(subscribed).toHaveLength(1);
  });

  it("says why when it can't watch, and stores nothing: no events, or a revoked connection", async () => {
    const { g, store } = gadget({ SPACE: space({ subscribe: async () => { throw new Error("no events here"); } }) });
    expect(await g.watchInvoices()).toEqual({
      state: "failed", message: "This InferOS doesn't receive InferOps events for that Space, so it can't watch its invoices.",
    });
    expect(store.data.size).toBe(0);
    const revoked = gadget({ SPACE: space({ subscribe: async () => { throw named("ConnectionExpired"); } }) });
    expect(await revoked.g.watchInvoices()).toMatchObject({
      state: "failed", message: expect.stringContaining("ended or was revoked"),
    });
    expect(revoked.store.data.size).toBe(0);
  });
});

/** The gadget's hook, with an attention capability that records what it is asked to raise. */
async function hookWith() {
  const raised: unknown[] = [];
  const ATTENTION = { raise: async (intent: unknown) => { raised.push(intent); } };
  const hook = await restoreOn(gadget({ ATTENTION }).g, { type: "invoice-watch" });
  return { hook, raised };
}

describe("Invoice Watch: the hook", () => {
  it("restores its own hook only", async () => {
    const { g } = gadget({});
    await expect(restoreOn(g, { type: "review-alerts" })).rejects.toThrow("Unknown restore type: review-alerts");
  });

  it("a paid invoice raises invoice_paid for the invoice, asking invoice:read holders in the Space", async () => {
    const { hook, raised } = await hookWith();
    await hook.receiveEvent(delivery("invoice.invoice.paid", invoice({ status: "paid", balanceMinor: 0 })));
    expect(raised).toEqual([{
      v: 2, sourceEventId: "00000000-0000-4000-8000-0000000001e1", reason: "invoice_paid",
      target: { tenantId: TENANT, kind: "invoice/invoice", id: INVOICE },
      audience: { kind: "permission-holders", workspaceId: SPACE_ID, permission: "invoice:read" },
    }]);
  });

  it("an overdue invoice raises invoice_overdue", async () => {
    const { hook, raised } = await hookWith();
    await hook.receiveEvent(delivery("invoice.invoice.overdue", invoice()));
    expect(raised).toMatchObject([{ v: 2, reason: "invoice_overdue", target: { kind: "invoice/invoice", id: INVOICE } }]);
  });

  it("a replayed event raises the same intent again, which the host keeps once", async () => {
    const { hook, raised } = await hookWith();
    const event = delivery("invoice.invoice.overdue", invoice());
    await hook.receiveEvent(event);
    await hook.receiveEvent(event);
    expect(raised).toHaveLength(2);
    expect(raised[1]).toEqual(raised[0]);
  });

  it.each([
    ["an overdue event for an invoice paid since", "invoice.invoice.overdue", { status: "paid", balanceMinor: 0 }],
    ["a paid event for an invoice open again", "invoice.invoice.paid", { status: "open" }],
  ])("%s raises nothing", async (_name, type, over) => {
    const { hook, raised } = await hookWith();
    await hook.receiveEvent(delivery(type, invoice(over)));
    expect(raised).toEqual([]);
  });

  it.each([
    ["an unreadable invoice", delivery("invoice.invoice.paid", { id: INVOICE }), "unreadable invoice"],
    ["no invoice at all", { ...delivery("invoice.invoice.paid", invoice()), record: null }, "unreadable invoice"],
    ["another invoice than the event names", delivery("invoice.invoice.overdue", invoice({ id: "other" })), "another invoice"],
    ["an event type it doesn't watch", delivery("crm.deal.stage_changed", invoice()), "doesn't watch"],
    ["an event about something else", delivery("invoice.invoice.paid", invoice(), { resource: { kind: "crm/deal", id: INVOICE } }), "isn't about an invoice"],
    ["an event with no company", delivery("invoice.invoice.paid", invoice({ status: "paid" }), { tenantId: "" }), "missing its ids"],
  ])("%s fails the delivery, never a silent drop", async (_name, event, error) => {
    const { hook, raised } = await hookWith();
    await expect(hook.receiveEvent(event as InvoiceEvent)).rejects.toThrow(error);
    expect(raised).toEqual([]);
  });

  it("a failed raise fails the delivery, so it is tried again", async () => {
    const ATTENTION = { raise: async () => { throw new Error("attention store down"); } };
    const hook = await restoreOn(gadget({ ATTENTION }).g, { type: "invoice-watch" });
    await expect(hook.receiveEvent(delivery("invoice.invoice.overdue", invoice()))).rejects.toThrow("attention store down");
  });

  it("a hook without the attention capability fails loudly", async () => {
    const hook = await restoreOn(gadget({}).g, { type: "invoice-watch" });
    await expect(hook.receiveEvent(delivery("invoice.invoice.overdue", invoice()))).rejects.toThrow("Attention is unavailable");
  });
});

describe("Invoice Watch: reading InferOps' answers", () => {
  it("reads an invoice field by field, and refuses one that doesn't say what it is", () => {
    expect(invoiceOf(invoice())).toEqual({
      id: INVOICE, invoiceNumber: "1042", customerName: "Acme Electric", dueDate: "2026-12-01",
      currency: "CAD", balanceMinor: 105000, status: "overdue",
    });
    expect(invoiceOf(invoice({ dueDate: null }))?.dueDate).toBeNull();
    for (const bad of [null, "x", invoice({ id: 1 }), invoice({ currency: undefined }), invoice({ balanceMinor: Number.NaN })])
      expect(invoiceOf(bad)).toBeNull();
  });

  it("an invoice with no due date sorts first among the overdue", () => {
    const list = overdueOf({ invoices: [invoice({ id: "a", dueDate: "2026-11-01" }), invoice({ id: "b", dueDate: null })] });
    expect(list?.map(i => i.id)).toEqual(["b", "a"]);
  });

  it("asks the people who may see the invoice", () => {
    expect(AUDIENCE_PERMISSION).toBe("invoice:read");
    const intent = intentFor(delivery("invoice.invoice.paid", invoice({ status: "paid" })));
    expect("skip" in intent ? null : intent.audience.permission).toBe("invoice:read");
  });

  it("matches the event's invoice id case-insensitively, and names the event's own id", () => {
    const intent = intentFor(delivery("invoice.invoice.paid", invoice({ status: "paid", id: INVOICE.toUpperCase() })));
    expect("skip" in intent ? null : intent.target.id).toBe(INVOICE);
  });
});

// workerd starts a gadget's worker only if every export is an entrypoint (a class or a handler);
// any other exported value, a string constant say, fails the whole worker.
describe("Invoice Watch server module", () => {
  it("exports only entrypoints and functions", async () => {
    const module = await import("../files/server.ts");
    for (const [name, value] of Object.entries(module))
      expect({ name, type: typeof value }).toEqual({ name, type: "function" });
  });
});
