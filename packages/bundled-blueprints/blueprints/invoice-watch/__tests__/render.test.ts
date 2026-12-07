import { beforeEach, describe, expect, it } from "vitest";
import { money, renderView, type View } from "../files/lib/render.ts";
import type { Invoice } from "../files/lib/protocol.ts";

let body: HTMLElement;

beforeEach(() => {
  body = document.createElement("section");
  document.body.replaceChildren(body);
});

const invoice = (over: Partial<Invoice> = {}): Invoice => ({
  id: "inv-1", invoiceNumber: "1042", customerName: "Acme Electric", dueDate: "2026-12-01",
  currency: "CAD", balanceMinor: 105000, status: "overdue", ...over,
});
const ready = (overdue: Invoice[], watching = false): View => ({ state: "ready", overdue, watching });

describe("Invoice Watch rendering", () => {
  it("shows that it is reading while the server answers", () => {
    renderView(body, { state: "loading" });
    expect(body.textContent).toBe("Reading the Space's invoices…");
    expect(body.getAttribute("aria-busy")).toBe("true");
  });

  it("says it is not connected, with no list", () => {
    renderView(body, { state: "notConnected", message: "Not connected." });
    expect(body.textContent).toBe("Not connected.");
    expect(body.querySelector("table")).toBeNull();
    expect(body.querySelector("[role=status]")).not.toBeNull();
  });

  it("shows a revoked connection as an alert naming the refusal", () => {
    renderView(body, { state: "failed", reason: "ConnectionExpired", message: "The Space connection ended or was revoked." });
    const alert = body.querySelector("[role=alert]");
    expect(alert?.textContent).toBe("The Space connection ended or was revoked.InferLab operations: ConnectionExpired");
    expect(body.querySelector("table")).toBeNull();
  });

  it("an unexpected failure shows only its message", () => {
    renderView(body, { state: "failed", reason: "Unexpected", message: "Try again." });
    expect(body.querySelector("[role=alert]")?.textContent).toBe("Try again.");
  });

  it("says none is overdue, and that it isn't watching yet", () => {
    renderView(body, ready([]));
    expect(body.querySelector(".state")?.textContent).toBe("No invoices are overdue");
    expect(body.querySelector(".notice")?.textContent).toMatch(/^Not watching/);
  });

  it("lists the overdue invoices with what is owed, and says it is watching", () => {
    renderView(body, ready([invoice(), invoice({ id: "inv-2", invoiceNumber: "1043", dueDate: null, balanceMinor: 5000 })], true));
    expect(body.querySelector(".count")?.textContent).toBe("2 invoices are overdue");
    const rows = [...body.querySelectorAll("tr[data-invoice-id]")];
    expect(rows.map(r => (r as HTMLElement).dataset.invoiceId)).toEqual(["inv-1", "inv-2"]);
    expect(rows[0]?.querySelectorAll("td")[3]?.textContent).toBe(money(105000, "CAD"));
    expect(rows[1]?.querySelectorAll("td")[2]?.textContent).toBe("No due date");
    expect(body.querySelector(".notice")?.textContent).toMatch(/^Watching/);
  });

  it("says one invoice in the singular", () => {
    renderView(body, ready([invoice()]));
    expect(body.querySelector(".count")?.textContent).toBe("1 invoice is overdue");
  });

  it("shows a customer's name as text, never as markup", () => {
    renderView(body, ready([invoice({ customerName: "<img src=x onerror=alert(1)>" })]));
    expect(body.querySelector("img")).toBeNull();
    expect(body.textContent).toContain("<img src=x onerror=alert(1)>");
  });

  it("writes amounts in their currency's minor units, and an unknown code as given", () => {
    expect(money(105000, "CAD")).toContain("1,050.00");
    expect(money(1050, "JPY")).toContain("1,050");
    expect(money(105000, "ZZZZ")).toBe("1050.00 ZZZZ");
  });
});
