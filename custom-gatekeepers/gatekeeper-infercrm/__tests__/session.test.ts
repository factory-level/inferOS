// A binding is one connected Space's CRM, verified before it is minted; every read runs on a
// delegation as the person, maps the CRM's answer onto the agent's types (only what the CRM holds,
// nested lists capped at 50), and is an observation naming its operation and record id but no field
// value. Strategy A: no collaborator is admitted.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CRM, FakeInferLab, OTHER_TENANT, PERSON, SPACES, TENANT } from "./fakes.js";
import { connect, failure, hooks } from "./helpers.js";

const URL_OPS = "infercrm://acme.operations/crm";

let inferlab: FakeInferLab;
let bindings = 0;
beforeEach(() => {
  inferlab = new FakeInferLab();
  vi.stubGlobal("fetch", inferlab.fetch);
});
afterEach(() => vi.unstubAllGlobals());

/** A connected account bound to the ops Space under a fresh name; the name. */
async function bound(): Promise<string> {
  const accountId = await connect(inferlab, "session", { space: "ops" });
  const name = `b${++bindings}`;
  expect(await hooks().bind(name, accountId, URL_OPS)).toEqual({
    captureScope: { companyId: TENANT, spaceId: SPACES.ops.id, principalId: PERSON },
  });
  return name;
}

const observed = async () => (await hooks().observations()).slice(-1)[0]!;

describe("binding", () => {
  it("verifies the CRM is the Space's own before minting, and reports the capture scope", async () => {
    await bound();
    const identity = inferlab.crmCalls().at(-1)!;
    expect(identity.url).toBe(`${CRM}/rest/workspace/identity`);
    expect(identity.auth).toBe("Bearer delegation-1");
  });

  it("refuses a Space the account hasn't connected", async () => {
    const accountId = await connect(inferlab, "unconnected", { space: "ops" });
    expect(await hooks().bind("x", accountId, "infercrm://acme.sales/crm")).toEqual({ failed: expect.stringContaining("Connect this Space first") });
    expect(await hooks().bind("x", accountId, "infercrm://acme/crm")).toEqual({ failed: expect.stringContaining("Not an InferCRM URL") });
  });

  it("refuses a CRM that answers for another company or Space", async () => {
    const accountId = await connect(inferlab, "mismatch", { space: "ops" });
    inferlab.identity = { ...inferlab.identity, tenantId: OTHER_TENANT };
    expect(await hooks().bind("x", accountId, URL_OPS)).toEqual({ failed: expect.stringContaining("UNAVAILABLE") });
  });

  it("refuses when the Space has no CRM paired now", async () => {
    const accountId = await connect(inferlab, "unpaired", { space: "ops" });
    inferlab.mints.push("crm_not_connected");
    expect(await hooks().bind("x", accountId, URL_OPS)).toEqual({ failed: expect.stringContaining("no InferCRM connected") });
  });

  it("admits no collaborator", async () => {
    expect(await hooks().addObserver(await bound())).toContain("private");
  });

  it("describes itself under the INFERCRM binding name", async () => {
    expect(await hooks().describeBinding(await bound())).toMatchObject({
      url: URL_OPS, title: "InferCRM: Field Ops", suggestedBindingName: "INFERCRM", tsType: "InferCrmSession",
    });
  });
});

describe("reads", () => {
  it("searches companies with the CRM's list input, observing counts and no query", async () => {
    using session = await hooks().session(await bound());
    const page = await session.searchCompanies({ text: "Globex secret", fields: { tier: ["gold"] }, page: 2, pageSize: 10 });
    expect(page).toEqual({
      rows: [{
        id: "c1", name: "Globex", domain: "globex.test", industry: "SaaS",
        owner: { id: "u1", name: "Ada Lovelace", email: "ada@acme.test" }, contactCount: 3, openDealCount: 1,
        lastActivityAt: "2026-12-01T00:00:00.000Z", createdAt: "2026-01-01T00:00:00.000Z", archivedAt: null,
        fields: { tier: "gold" },
      }],
      total: 7, page: 2, pageSize: 10,
    });
    expect(JSON.parse(inferlab.crmCalls().at(-1)!.body)).toEqual({
      q: "Globex secret", page: 2, pageSize: 10, owner: [], fields: { tier: ["gold"] }, archived: false,
    });
    const observation = await observed();
    expect(observation.title).toBe("InferCRM companies.list");
    expect(observation.description).toBe("Listed 1 of 7 matching companies (page 2). In the Field Ops Space.");
    expect(JSON.stringify(observation)).not.toContain("secret");
  });

  it("reads a company with its contacts and open deals, observing its id only", async () => {
    using session = await hooks().session(await bound());
    const company = await session.getCompany("c1");
    expect(company).toMatchObject({
      id: "c1", contactCount: 1, openDealCount: 1, fields: { tier: "gold" }, primaryContactId: "p1",
      location: { city: "Springfield", region: "IL", country: "United States" },
      contacts: [{ id: "p1", company: { id: "c1", name: "Globex" } }], contactsTruncated: false,
      lastActivityAt: "2026-12-02T00:00:00.000Z",
      deals: [{ id: "d1", company: { id: "c1", name: "Globex" }, stage: { outcome: "OPEN" } }], dealsTruncated: false,
    });
    expect(company.fields).not.toHaveProperty("old");
    const search = inferlab.crmCalls().find(c => c.url.endsWith("/contacts/search"))!;
    expect(JSON.parse(search.body)).toMatchObject({ company: ["c1"], pageSize: 50 });
    const deals = inferlab.crmCalls().find(c => c.url.endsWith("/deals/search"))!;
    expect(JSON.parse(deals.body)).toMatchObject({ company: ["c1"], status: "open", pageSize: 50 });
    expect(await observed()).toEqual({
      title: "InferCRM companies.byId c1",
      description: "Read company c1 with 1 contacts and 1 open deals. In the Field Ops Space.",
    });
  });

  it("reads a contact's relationship counts, never its facts or message bodies", async () => {
    using session = await hooks().session(await bound());
    const contact = await session.getContact("p1");
    expect(contact).toMatchObject({
      isPrimaryContact: true, relationship: { emails: 4, threads: 2, meetings: 1, lastReplyAt: null },
      deals: [{ id: "d1", role: "Champion" }], dealsTruncated: false,
    });
    expect(JSON.stringify(contact)).not.toContain("SECRET-FACT");
  });

  it("searches and reads deals", async () => {
    using session = await hooks().session(await bound());
    const deals = await session.searchDeals({
      status: "open", stageIds: ["s1"], companyIds: ["c1"], createdFrom: "2026-01-01T00:00:00Z",
    });
    expect(deals.rows[0]).toMatchObject({ id: "d1", company: { id: "c1", name: "Globex" }, fields: { probability: 40 } });
    expect(JSON.parse(inferlab.crmCalls().at(-1)!.body)).toMatchObject({
      status: "open", stage: ["s1"], company: ["c1"], createdFrom: "2026-01-01T00:00:00Z",
    });
    const deal = await session.getDeal("d1");
    expect(deal).toMatchObject({ stageChangedAt: "2026-03-01T00:00:00.000Z", contacts: [{ id: "p1", role: "Champion" }] });
    expect(deal.contacts[0]).toEqual({ id: "p1", firstName: "Hank", lastName: "Scorpio", email: "hank@globex.test", title: "CEO", role: "Champion" });
  });

  it("lists live fields and pipelines in order", async () => {
    using session = await hooks().session(await bound());
    expect(await session.listFields("deal")).toEqual([{
      entity: "deal", key: "probability", label: "Probability", type: "NUMBER", required: false, options: [],
      description: "How likely, in percent.",
    }]);
    expect(await session.listPipelines()).toEqual([
      { id: "pl1", name: "Sales", stages: [{ id: "s1", name: "Discovery", outcome: "OPEN" }, { id: "s2", name: "Won", outcome: "WON" }] },
      { id: "pl2", name: "Partners", stages: [{ id: "s5", name: "Signed", outcome: "WON" }] },
    ]);
  });

  it("answers your role from the CRM's identity", async () => {
    using session = await hooks().session(await bound());
    expect(await session.getContext()).toEqual({ role: "member", tenantId: TENANT, spaceId: SPACES.ops.id });
  });

  it("refuses a malformed request before any CRM call", async () => {
    using session = await hooks().session(await bound());
    const before = inferlab.crmCalls().length;
    expect(await failure(session.getCompany("../companies"))).toMatch(/^INVALID_REQUEST/);
    expect(await failure(session.searchDeals({ pageSize: 101 }))).toMatch(/^INVALID_REQUEST/);
    expect(await failure(session.searchDeals({ createdFrom: "yesterday" }))).toMatch(/^INVALID_REQUEST/);
    const many = Array.from({ length: 51 }, (_, i) => `c${i}`);
    expect(await failure(session.searchDeals({ companyIds: many }))).toMatch(/^INVALID_REQUEST/);
    expect(inferlab.crmCalls().length).toBe(before);
  });
});

describe("refusals", () => {
  it("maps the CRM's statuses onto the agent's codes, observing nothing", async () => {
    using session = await hooks().session(await bound());
    const observations = (await hooks().observations()).length;
    expect(await failure(session.getDeal("missing"))).toMatch(/^NOT_FOUND/);
    inferlab.crm.push(403);
    expect(await failure(session.getDeal("d1"))).toMatch(/^FORBIDDEN/);
    inferlab.crm.push(500);
    expect(await failure(session.getDeal("d1"))).toMatch(/^UNAVAILABLE/);
    expect((await hooks().observations()).length).toBe(observations);
  });

  it("mints a fresh delegation once when the CRM refuses one", async () => {
    using session = await hooks().session(await bound());
    inferlab.crm.push(401);
    await session.getDeal("d1");
    expect(inferlab.crmCalls().slice(-2).map(c => c.auth)).toEqual(["Bearer delegation-1", "Bearer delegation-2"]);
    inferlab.crm.push(401, 401);
    expect(await failure(session.getDeal("d1"))).toMatch(/^UNAUTHORIZED/);
  });

  it("reuses a delegation across reads", async () => {
    using session = await hooks().session(await bound());
    await session.getDeal("d1");
    await session.getContact("p1");
    expect(inferlab.delegations).toBe(1);
  });

  it("ends the connection when InferLab refuses it and its refresh", async () => {
    const accountId = await connect(inferlab, "ended", { space: "ops" });
    inferlab.connections.at(-1)!.live = false;
    expect(await hooks().bind("x", accountId, URL_OPS)).toEqual({ failed: expect.stringMatching(/^UNAUTHORIZED/) });
    expect(await hooks().resources(accountId)).toEqual([]);
  });
});

describe("tools", () => {
  it("lists the reads under the CRM's operation ids", async () => {
    using session = await hooks().session(await bound());
    // `inputSchema` is `unknown`, which the stub's types can't carry; only names and hints are read here.
    const tools = await session.listTools() as unknown as Array<{ name: string; readOnlyHint: boolean }>;
    expect(tools.filter(t => t.readOnlyHint).map(t => t.name)).toEqual([
      "workspace.identity", "companies.list", "companies.byId", "contacts.list", "contacts.byId", "deals.list",
      "deals.byId", "fields.list", "pipelines.list",
    ]);
  });

  it("runs a read as its method does, and answers a refusal as failed", async () => {
    using session = await hooks().session(await bound());
    expect(await session.callTool("deals.byId", { id: "d1" })).toMatchObject({ status: "ok", result: { id: "d1" } });
    expect((await observed()).title).toBe("InferCRM deals.byId d1");
    expect(await session.callTool("deals.byId", { id: "missing" })).toMatchObject({ status: "failed", code: "NOT_FOUND" });
    expect(await session.callTool("deals.purge", {})).toMatchObject({ status: "failed", code: "INVALID_REQUEST" });
    expect(await session.getActionResult(1)).toMatchObject({ status: "failed", code: "NOT_FOUND" });
  });

  it("relays an outside client's run and call ids into that call's observation only", async () => {
    using session = await hooks().session(await bound());
    const origin = { runId: "run-7", callId: "call-3" };
    await session.callTool("contacts.byId", { id: "p1" }, origin);
    expect(await observed()).toMatchObject({ title: "InferCRM contacts.byId p1", origin });

    // The session itself never keeps it: a later call without one, and a direct read, carry none.
    await session.callTool("deals.byId", { id: "d1" });
    expect(await observed()).not.toHaveProperty("origin");
    await session.getDeal("d1");
    expect(await observed()).not.toHaveProperty("origin");
  });
});
