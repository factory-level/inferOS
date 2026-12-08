import { beforeEach, describe, expect, it } from "vitest";
import { duration, money, periodLine, renderView, templateName, type View } from "../files/lib/render.ts";
import { EMPTY, FULL, NO_CRM, NO_GATES, NO_INVOICES, NO_TEMPLATES, NO_TEMPLATES_OR_GATES, NONE_OPTIONAL, kept } from "./fixtures.ts";

let body: HTMLElement;

beforeEach(() => {
  body = document.createElement("div");
  document.body.replaceChildren(body);
});

const ready = (raw: Parameters<typeof kept>[0]): View => ({ state: "ready", summary: kept(raw) });
const sections = () => [...body.querySelectorAll("section")].map(s => s.dataset.section);
const sectionText = (id: string) => body.querySelector(`section[data-section="${id}"]`)?.textContent ?? "";
const rows = (id: string, label: string) =>
  [...body.querySelectorAll(`section[data-section="${id}"] table[aria-label="${label}"] tbody tr`)]
    .map(tr => [...tr.children].map(cell => cell.textContent));

describe("Business Metrics rendering: the states with no figures", () => {
  it("shows that it is reading while the server answers", () => {
    renderView(body, { state: "loading" });
    expect(body.textContent).toBe("Reading the Space's business summary…");
    expect(body.getAttribute("aria-busy")).toBe("true");
  });

  it("says it is not connected, pointing to where the connection is confirmed, with no figures", () => {
    const message = "Not connected: connect an InferOps Space to see its metrics. You confirm the connection in InferLab, under Settings, Connected apps.";
    renderView(body, { state: "notConnected", message });
    expect(body.textContent).toBe(message);
    expect(body.querySelector("[role=status].not-connected")).not.toBeNull();
    expect(body.querySelector("section, table")).toBeNull();
    expect(body.getAttribute("aria-busy")).toBe("false");
  });

  it("shows an ended or revoked connection as not connected, not as an error", () => {
    renderView(body, { state: "failed", reason: "ConnectionExpired", message: "Connect the Space again." });
    expect(body.querySelector("[role=status].not-connected")?.textContent).toBe("Connect the Space again.");
    expect(body.querySelector("[role=alert]")).toBeNull();
  });

  it("shows a refusal as an alert with the refusal's name", () => {
    renderView(body, { state: "failed", reason: "Forbidden", message: "Not allowed." });
    const alert = body.querySelector("[role=alert]");
    expect(alert?.textContent).toBe("Not allowed.InferLab operations: Forbidden");
    expect(body.querySelector("section")).toBeNull();
  });

  it.each(["Unexpected", "Unreadable"] as const)("shows %s as an alert without a name to look up", reason => {
    renderView(body, { state: "failed", reason, message: "Try again." });
    expect(body.querySelector("[role=alert]")?.textContent).toBe("Try again.");
  });

  it("says a Space with no work has nothing to measure, rather than a page of zeros", () => {
    renderView(body, ready(EMPTY));
    expect(body.textContent).toBe("No work in this Space yet, so there is nothing to measure.");
    expect(body.querySelector("[role=status].empty")).not.toBeNull();
    expect(body.querySelector("section, table")).toBeNull();
  });

  it.each([
    ["work finished in the period", { ...EMPTY, now: { ...EMPTY.now, completed: 2 } }],
    ["work finished in the baseline", { ...EMPTY, baseline: { ...EMPTY.baseline, cancelled: 1 } }],
    ["a project's own gate waiting", { ...EMPTY, gates: { ...EMPTY.gates, waiting: 1 } }],
    ["a project's own gate failed", { ...EMPTY, gates: { ...EMPTY.gates, failed: 1 } }],
  ])("with no work now but %s, draws the figures rather than calling the Space empty", (_name, raw) => {
    renderView(body, ready(raw));
    expect(body.querySelector(".empty")).toBeNull();
    expect(sections()).toEqual(["work", "period", "gates"]);
  });
});

describe("Business Metrics rendering: the figures", () => {
  it("draws every section, in order, when InferOps sends every source", () => {
    renderView(body, ready(FULL));
    expect(sections()).toEqual(["work", "period", "templates", "gates", "money", "reviews", "crm"]);
    expect(body.querySelector("[data-section=absent]")).toBeNull();
    expect(body.querySelector("[role=alert]")).toBeNull();
  });

  it("draws work now by state group, with open and overdue", () => {
    renderView(body, ready(FULL));
    expect(rows("work", "Work now by state group")).toEqual([
      ["Backlog", "5"], ["Not started", "8"], ["Started", "9"], ["Completed", "15"], ["Cancelled", "3"],
    ]);
    expect(sectionText("work")).toContain("Open22");
    expect(sectionText("work")).toContain("Overdue2");
  });

  it("draws this period against the baseline, with cycle time", () => {
    renderView(body, ready(FULL));
    expect(rows("period", "This period against the baseline")).toEqual([
      ["Completed", "12", "7"],
      ["Cancelled", "1", "2"],
      ["Cycle time (average time started)", "3 d 4 h", "5 d"],
    ]);
    expect(sectionText("period")).toContain("This period (2026-11-08 to 2026-12-07)");
    expect(sectionText("period")).toContain("Baseline (2026-10-09 to 2026-11-07)");
  });

  it("draws each template under the company's own name, and work from none as no template", () => {
    renderView(body, ready(FULL));
    expect(rows("templates", "Work by template")).toEqual([
      ["Panel upgrade", "6", "11", "9", "1"],
      ["EV charger", "3", "6", "4", "0"],
      ["No template", "2", "5", "2", "2"],
    ]);
  });

  it("shows a template's name as text, never as markup", () => {
    const name = "<img src=x onerror=alert(1)>Survey mission";
    renderView(body, ready({ ...FULL, byTemplate: [{ ...FULL.byTemplate[0], name }] }));
    expect(rows("templates", "Work by template")[0]?.[0]).toBe(name);
    expect(body.querySelector("img")).toBeNull();
  });

  it("draws gates: waiting, failed, approvals and the longest wait, by kind", () => {
    renderView(body, ready(FULL));
    expect(sectionText("gates")).toContain("Waiting at a gate4");
    expect(sectionText("gates")).toContain("Failed a gate check1");
    expect(sectionText("gates")).toContain("Approvals waiting3");
    expect(sectionText("gates")).toContain("Longest approval wait1 d 2 h");
    expect(rows("gates", "Gates by kind")).toEqual([["Approval", "3", "0"], ["Required fields", "1", "1"]]);
  });

  it("draws money in the summary's currency, from minor units", () => {
    renderView(body, ready(FULL));
    const text = sectionText("money");
    expect(text).toContain(money(987654, "CAD"));
    expect(text).toContain(money(45000, "CAD"));
    expect(text).toContain("Average days to paid18.3");
    expect(rows("money", "Margin by template")).toEqual([["Panel upgrade", money(1234500, "CAD")]]);
  });

  it("draws reviews and the CRM", () => {
    renderView(body, ready(FULL));
    expect(sectionText("reviews")).toContain("Reviews9");
    expect(sectionText("reviews")).toContain("Average rating4.7");
    expect(sectionText("reviews")).toContain("Asked who reviewed45%");
    expect(sectionText("crm")).toContain("Leads that became work30%");
    expect(rows("crm", "Leads by source")).toEqual([["Referral", "7"], ["Website", "4"]]);
  });

  it.each([
    ["templates", NO_TEMPLATES, ["work", "period", "gates", "money", "reviews", "crm"]],
    ["gates", NO_GATES, ["work", "period", "templates", "money", "reviews", "crm"]],
    ["templates and gates", NO_TEMPLATES_OR_GATES, ["work", "period", "money", "reviews", "crm"]],
  ])("with %s absent, draws every other section and says why, a failed read as one (FAC-412)", (_n, raw, drawn) => {
    renderView(body, ready(raw));
    expect(sections()).toEqual(drawn);
    const items = [...body.querySelectorAll("[data-section=absent] li")] as HTMLElement[];
    const templates = items.find(i => i.dataset.absent === "templates");
    const gates = items.find(i => i.dataset.absent === "gates");
    if (drawn.includes("templates")) expect(templates).toBeUndefined();
    else {
      expect(templates?.textContent).toBe("By work template (couldn't be read): Work templates couldn't be read just now.");
      expect(templates?.dataset.failed).toBe("true");
    }
    if (drawn.includes("gates")) expect(gates).toBeUndefined();
    else {
      expect(gates?.textContent).toBe("Gates: You can't read this Space's gates.");
      expect(gates?.dataset.failed).toBeUndefined();
    }
    // Never the empty state: what couldn't be read isn't known to be nothing.
    expect(body.textContent).not.toMatch(/nothing to measure/);
  });

  it("a Space with no work whose gates couldn't be read is not called empty (FAC-412)", () => {
    const { gates: _g, ...rest } = structuredClone(EMPTY);
    renderView(body, ready({ ...rest, absent: [...EMPTY.absent, { section: "gates", reason: "Gates couldn't be read.", failed: true }] }));
    expect(body.textContent).not.toMatch(/nothing to measure/);
    expect(sections()).toEqual(["work", "period"]);
  });

  it("with no CRM paired, draws no CRM section and says why", () => {
    renderView(body, ready(NO_CRM));
    expect(sections()).toEqual(["work", "period", "templates", "gates", "money", "reviews"]);
    expect(body.querySelector("[data-section=absent]")?.textContent)
      .toBe("Not shown in this Space, with InferOps' reason:CRM: No CRM is paired with this Space.");
  });

  it("with no invoices, draws no money section and says why", () => {
    renderView(body, ready(NO_INVOICES));
    expect(sections()).toEqual(["work", "period", "templates", "gates", "reviews", "crm"]);
    expect(body.querySelector("[data-section=absent] li")?.textContent).toBe("Money: No invoices are recorded in this Space.");
  });

  it("with none of money, reviews or CRM (what InferOps sends today), names all three and draws no zeros for them", () => {
    renderView(body, ready(NONE_OPTIONAL));
    expect(sections()).toEqual(["work", "period", "templates", "gates"]);
    expect([...body.querySelectorAll("[data-section=absent] li")].map(li => li.textContent)).toEqual([
      "Money: No invoices are recorded in this Space.",
      "Reviews: This company doesn't collect reviews.",
      "CRM: No CRM is paired with this Space.",
    ]);
  });

  it("writes a figure InferOps has no value for as a dash, not zero", () => {
    renderView(body, ready({
      ...FULL,
      now: { ...FULL.now, cycleTimeSeconds: null },
      gates: { ...FULL.gates, longestApprovalWaitSeconds: null },
      reviews: { count: 0, averageRating: null, askToReviewConversion: null },
    }));
    expect(rows("period", "This period against the baseline")[2]).toEqual(["Cycle time (average time started)", "—", "5 d"]);
    expect(sectionText("gates")).toContain("Longest approval wait—");
    expect(sectionText("reviews")).toContain("Average rating—");
  });

  it("names a gate kind it doesn't know by InferOps' own word", () => {
    renderView(body, ready({ ...FULL, gates: { ...FULL.gates, byKind: [{ kind: "inspection", waiting: 1, failed: 0 }] } }));
    expect(rows("gates", "Gates by kind")).toEqual([["inspection", "1", "0"]]);
  });

  it("says which period and time zone the figures are for", () => {
    expect(periodLine(ready(FULL))).toBe("2026-11-08 to 2026-12-07, against 2026-10-09 to 2026-11-07 (days in America/Vancouver)");
    expect(periodLine({ state: "loading" })).toBe("");
  });
});

describe("Business Metrics formatting", () => {
  it.each([
    [0, "under 1 min"], [59, "under 1 min"], [12 * 60, "12 min"], [3600, "1 h"], [5 * 3600 + 600, "5 h 10 min"],
    [86400, "1 d"], [3 * 86400 + 4 * 3600 + 59, "3 d 4 h"],
  ])("writes %i seconds as %s", (seconds, text) => {
    expect(duration(seconds)).toBe(text);
  });

  it("divides by the currency's own minor unit", () => {
    expect(money(12345, "USD")).toBe(new Intl.NumberFormat(undefined, { style: "currency", currency: "USD" }).format(123.45));
    expect(money(500, "JPY")).toBe(new Intl.NumberFormat(undefined, { style: "currency", currency: "JPY" }).format(500));
  });

  it("still shows an amount in a currency Intl doesn't know", () => {
    expect(money(12345, "not a code")).toBe("123.45 not a code");
  });

  it("names a template with none as no template, and a nameless one as unnamed", () => {
    expect(templateName(null, null)).toBe("No template");
    expect(templateName("4c918be7-4013-4dfc-8b25-56a36d707036", null)).toBe("Unnamed template");
    expect(templateName(null, "Survey mission")).toBe("Survey mission");
  });
});
