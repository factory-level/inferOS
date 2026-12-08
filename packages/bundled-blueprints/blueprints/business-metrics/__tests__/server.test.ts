// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExportHandler, Gadget, failureOf } from "../files/server.ts";
import type { GadgetEnv, SpaceSession } from "../files/lib/protocol.ts";
import { EMPTY, FULL, NO_CRM, NO_GATES, NO_INVOICES, NO_TEMPLATES, NO_TEMPLATES_OR_GATES, NONE_OPTIONAL, kept } from "./fixtures.ts";

function named(name: string, message = "from the gatekeeper"): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}

function gadget(env: GadgetEnv, stored = new Map<string, unknown>()) {
  const state = { storage: { list: async () => new Map(stored) } } as unknown as DurableObjectState;
  return new Gadget(state, env);
}

/** A Space session answering `answer`, recording every member the gadget touches. */
function space(answer: () => Promise<unknown>) {
  const touched: string[] = [];
  const session = new Proxy({} as SpaceSession, {
    get(_target, key) {
      touched.push(String(key));
      if (key === "getBusinessSummary") return answer;
      return undefined; // any other member is a call this gadget must not make

    },
  });
  return { session, touched };
}

afterEach(() => { vi.unstubAllGlobals(); });

describe("Business Metrics server", () => {
  it("says it is not connected, rather than answering empty figures, when no Space is bound", async () => {
    expect(await gadget({}).getMetrics()).toEqual({
      state: "notConnected",
      message: "Not connected: connect an InferOps Space to see its metrics. You confirm the connection in InferLab, under Settings, Connected apps.",
    });
  });

  it.each([
    ["every section", FULL],
    ["no CRM", NO_CRM],
    ["no invoices", NO_INVOICES],
    ["no money, reviews or CRM", NONE_OPTIONAL],
    ["a Space with no work", EMPTY],
    ["templates absent (their read failed)", NO_TEMPLATES],
    ["gates absent", NO_GATES],
    ["templates and gates absent", NO_TEMPLATES_OR_GATES],
  ])("reads the summary with %s, keeping only the fields it draws", async (_name, raw) => {
    const { session } = space(async () => structuredClone(raw));
    expect(await gadget({ SPACE: session }).getMetrics()).toEqual({ state: "ready", summary: kept(raw) });
  });

  it("makes one read of the summary and nothing else: no other session call, binding or fetch", async () => {
    const fetches = vi.fn(async () => { throw new Error("no fetch"); });
    vi.stubGlobal("fetch", fetches);
    const { session, touched } = space(async () => structuredClone(FULL));
    const reads: string[] = [];
    // Any binding but SPACE, an AI or model binding say, is reached through env: none may be.
    const env = new Proxy({ SPACE: session } as GadgetEnv, {
      get(target, key) {
        reads.push(String(key));
        return key === "SPACE" ? target.SPACE : undefined;
      },
    });
    const result = await gadget(env).getMetrics();
    expect(result.state).toBe("ready");
    expect(reads).toEqual(["SPACE"]);
    expect(touched).toEqual(["getBusinessSummary"]);
    expect(fetches).not.toHaveBeenCalled();
  });

  it.each([
    ["NotFound", "This Space wasn't found, or the person who connected it can no longer see it."],
    ["Forbidden", "This Space connection may not read the business summary: it needs read access to the Space's projects, work items and work setup."],
    ["ConnectionExpired", "The Space connection ended or was revoked in InferLab. Connect the Space again, and confirm it in InferLab under Settings, Connected apps."],
  ])("explains a %s refusal in its own words", async (name, message) => {
    const { session } = space(async () => { throw named(name); });
    expect(await gadget({ SPACE: session }).getMetrics()).toEqual({ state: "failed", reason: name, message });
  });

  it("does not repeat the text of an error it does not know", async () => {
    const { session } = space(async () => { throw new Error("upstream said something private"); });
    const result = await gadget({ SPACE: session }).getMetrics();
    expect(result).toEqual({
      state: "failed", reason: "Unexpected", message: "Couldn't read this Space's business summary from InferLab operations. Try again.",
    });
    expect(JSON.stringify(result)).not.toContain("private");
  });

  it.each([
    ["nothing", null],
    ["a list", []],
    ["no work section", (() => { const { work: _w, ...rest } = FULL; return rest; })()],
    ["a negative count", { ...FULL, work: { ...FULL.work, open: -1 } }],
    ["a count as text", { ...FULL, gates: { ...FULL.gates, waiting: "4" } }],
    ["a missing state group", { ...FULL, work: { ...FULL.work, byGroup: { backlog: 1 } } }],
    ["a template row with no name field", { ...FULL, byTemplate: [{ id: null, projects: 1, workItems: FULL.work.byGroup }] }],
    ["money that isn't money", { ...FULL, money: { currency: "CAD" } }],
    ["the amount outstanding as text", { ...FULL, money: { ...FULL.money, outstanding: "987654" } }],
    ["reviews with a fractional count", { ...FULL, reviews: { ...FULL.reviews, count: 1.5 } }],
    ["a CRM source with no name", { ...FULL, crm: { ...FULL.crm, leadsBySource: [{ count: 1 }] } }],
    ["no absent list", (() => { const { absent: _a, ...rest } = FULL; return rest; })()],
    ["an absent entry whose failed isn't true", { ...FULL, absent: [{ section: "gates", reason: "x", failed: "yes" }] }],
    ["gates that are there but malformed", { ...FULL, gates: { waiting: 1 } }],
  ])("refuses an answer with %s as unreadable, never drawing it", async (_name, raw) => {
    const { session } = space(async () => raw);
    expect(await gadget({ SPACE: session }).getMetrics()).toEqual({
      state: "failed", reason: "Unreadable",
      message: "InferLab operations answered with something that isn't a business summary. Try again.",
    });
  });

  it("names only the documented failures", () => {
    expect(failureOf(named("ConnectionExpired"))).toBe("ConnectionExpired");
    expect(failureOf(named("StaleRevision"))).toBe("Unexpected");
    expect(failureOf(named("TypeError"))).toBe("Unexpected");
    expect(failureOf("NotFound")).toBe("Unexpected");
    expect(failureOf(undefined)).toBe("Unexpected");
  });

  it("keeps nothing in storage, and reports what is there", async () => {
    const { session } = space(async () => structuredClone(FULL));
    const g = gadget({ SPACE: session });
    await g.getMetrics();
    expect(await g.storedKeyCount()).toBe(0);
    expect(await gadget({}, new Map([["copied", 1]])).storedKeyCount()).toBe(1);
  });

  it("offers a PDF of the page and nothing else", async () => {
    const handler = new ExportHandler({} as ExecutionContext, {});
    expect(await handler.getExportFormats()).toEqual([
      { id: "pdf", label: "PDF", mode: "browser", contentType: "application/pdf", fileExtension: ".pdf" },
    ]);
  });
});

// workerd starts a gadget's worker only if every export is an entrypoint (a class or a handler);
// any other exported value, a string constant say, fails the whole worker.
describe("Business Metrics server module", () => {
  it("exports only entrypoints and functions", async () => {
    const module = await import("../files/server.ts");
    for (const [name, value] of Object.entries(module))
      expect({ name, type: typeof value }).toEqual({ name, type: "function" });
  });
});
