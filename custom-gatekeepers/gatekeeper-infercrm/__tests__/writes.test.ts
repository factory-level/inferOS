// A change is proposed, never simulated: it is checked into the exact request it sends, submitted
// for approval with every value shown, and sent only when applied, once, as the person, under an
// idempotency key stable for its binding and action. Archiving is person-only: no rule applies it.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CRM, FakeInferLab, REVISION } from "./fakes.js";
import { connect, failure, hooks } from "./helpers.js";

const URL_OPS = "infercrm://acme.operations/crm";

let inferlab: FakeInferLab;
let bindings = 0;
beforeEach(() => {
  inferlab = new FakeInferLab();
  vi.stubGlobal("fetch", inferlab.fetch);
});
afterEach(() => vi.unstubAllGlobals());

async function bound(): Promise<string> {
  const accountId = await connect(inferlab, "writes", { space: "ops" });
  const name = `w${++bindings}`;
  expect(await hooks().bind(name, accountId, URL_OPS)).toHaveProperty("captureScope");
  return name;
}

const lastSubmitted = async (name: string) => (await hooks().submitted(name)).at(-1)!;

describe("proposing a change", () => {
  it("submits it with every value it will send, and sends nothing to the CRM", async () => {
    const name = await bound();
    using session = await hooks().session(name);
    const change = await session.updateCompany("c1", { description: "Gadgets.", region: "WI", fields: { tier: "platinum" } }, REVISION);

    expect(change).toEqual({ actionId: 1, message: expect.stringContaining("Waiting for approval") });
    expect(inferlab.crmWrites()).toEqual([]);
    const { description } = await lastSubmitted(name);
    expect(description).toMatchObject({
      title: "Update company c1 in InferCRM",
      descriptionIsComplete: true,
      autoApprovable: true,
      actionKind: { tag: "infercrm.companyUpdate" },
      fields: [
        { label: "Record", kind: "inline", value: "c1" },
        { label: "Values", kind: "json", value: expect.stringContaining('"stateCode": "WI"') },
        { label: "Read at revision", kind: "inline", value: REVISION },
      ],
    });
    expect(await session.getActionResult(1)).toEqual({ status: "pending", actionId: 1, message: expect.any(String) });
  });

  it("never shows a waiting change in a read", async () => {
    const name = await bound();
    using session = await hooks().session(name);
    await session.updateCompany("c1", { description: "Gadgets." });
    const company = await session.getCompany("c1");
    expect(company.description).toBe("Widgets.");
    expect(company.revision).toBe(REVISION);
  });

  it("refuses malformed input before anything is stored", async () => {
    const name = await bound();
    using session = await hooks().session(name);
    expect(await failure(session.updateCompany("c1", {}))).toContain("INVALID_REQUEST: Name at least one value");
    expect(await failure(session.updateCompany("c1", { color: "red" } as never))).toContain("Unknown value color");
    expect(await failure(session.updateDeal("d1", { name: "x" }, "yesterday"))).toContain("expectedRevision");
    expect(await failure(session.updateDeal("d1", { amount: { cents: -1, currency: "USD" } }))).toContain("cents");
    expect(await failure(session.createActivity({ kind: "TASK", about: { entity: "deal", id: "d1" } }))).toContain("A task needs a subject");
    expect(await failure(session.archiveContact("../x"))).toContain("That isn't a record id");
    expect(await hooks().submitted(name)).toEqual([]);
  });
});

describe("applying a change", () => {
  it("sends it once, as the person, with its idempotency key and revision", async () => {
    const name = await bound();
    using session = await hooks().session(name);
    const { actionId } = await session.updateCompany("c1", { description: "Gadgets." }, REVISION);

    expect(await hooks().approve(name, actionId)).toBeNull();
    const [patch] = inferlab.crmWrites();
    expect(patch).toMatchObject({ method: "PATCH", url: `${CRM}/rest/companies/c1`, auth: expect.stringMatching(/^Bearer delegation-/) });
    expect(JSON.parse(patch!.body)).toEqual({ data: { description: "Gadgets." }, expectedRevision: REVISION });
    expect(patch!.key).toMatch(new RegExp(`^[0-9a-f-]{36}:${actionId}$`));
    expect(await session.getActionResult(actionId)).toEqual({ status: "ok", result: {} });

    expect(await hooks().approve(name, actionId)).toBeNull();
    expect(inferlab.crmWrites()).toHaveLength(1);
  });

  it("reports a created record's id", async () => {
    const name = await bound();
    using session = await hooks().session(name);
    const { actionId } = await session.createCompany({ name: "Initech", domain: "initech.test" });
    expect(await hooks().approve(name, actionId)).toEqual({ applied: { result: { id: "co-new" } } });
    expect(JSON.parse(inferlab.crmWrites()[0]!.body)).toEqual({ name: "Initech", domain: "initech.test" });
    expect(await session.getActionResult(actionId)).toEqual({ status: "ok", result: { id: "co-new" } });
  });

  it("refuses a stale revision as a conflict, known not applied", async () => {
    const name = await bound();
    using session = await hooks().session(name);
    const { actionId } = await session.updateDeal("d1", { name: "Renewal 2027" }, REVISION);
    inferlab.crm.push(412);
    expect(await hooks().approve(name, actionId)).toEqual({
      failed: { outcome: "notApplied", retryable: false, kind: "conflict", message: "CONFLICT: This deal changed since it was read. Read it again." },
    });
    expect(await session.getActionResult(actionId)).toMatchObject({ status: "failed", code: "CONFLICT" });
  });

  it("leaves a change with no answer pending, and resends it under the same key", async () => {
    const name = await bound();
    using session = await hooks().session(name);
    const { actionId } = await session.moveDealToStage("d1", "s2", "Signed", REVISION);
    inferlab.crm.push(503);
    expect(await hooks().approve(name, actionId)).toEqual({ threw: expect.stringContaining("safe to try again") });
    expect(await session.getActionResult(actionId)).toMatchObject({ status: "pending" });

    expect(await hooks().approve(name, actionId)).toBeNull();
    const sends = inferlab.crmWrites();
    expect(sends.map(c => c.url)).toEqual([`${CRM}/rest/deals/d1/stage`, `${CRM}/rest/deals/d1/stage`]);
    expect(sends[0]!.key).toBe(sends[1]!.key);
    expect(JSON.parse(sends[1]!.body)).toEqual({ stageId: "s2", closedReason: "Signed", expectedRevision: REVISION });
  });

  it("treats an unfinished first attempt as an unknown outcome", async () => {
    const name = await bound();
    using session = await hooks().session(name);
    const { actionId } = await session.createActivity({ kind: "NOTE", body: "Called.", about: { entity: "contact", id: "p1" } });
    inferlab.crm.push(409);
    expect(await hooks().approve(name, actionId)).toMatchObject({ failed: { outcome: "unknown", retryable: false } });
  });

  it("forgets a rejected change without sending it", async () => {
    const name = await bound();
    using session = await hooks().session(name);
    const { actionId } = await session.createContact({ firstName: "Mindy", companyId: "c1" });
    await hooks().reject(name, actionId);
    expect(inferlab.crmWrites()).toEqual([]);
    expect(await session.getActionResult(actionId)).toEqual({ status: "rejected", message: "A person rejected this change." });
  });
});

describe("archiving is person-only", () => {
  it("is never offered for a rule, and a stored rule leaves it waiting", async () => {
    const name = await bound();
    const offered = await hooks().autoApprovable(name);
    expect(offered).toContain("infercrm.companyUpdate");
    for (const tag of ["infercrm.companyArchive", "infercrm.contactArchive", "infercrm.dealArchive"]) {
      expect(offered).not.toContain(tag);
    }

    using session = await hooks().session(name);
    const archive = await session.archiveCompany("c1");
    const update = await session.updateCompany("c1", { industry: "Hardware" });
    await hooks().allowRule("infercrm.companyArchive");
    await hooks().allowRule("infercrm.companyUpdate");

    const archived = (await hooks().submitted(name)).find(s => s.actionId === archive.actionId)!;
    expect(archived.description.autoApprovable).not.toBe(true);
    expect(archived.description.description).toContain("Only a person can approve this change.");
    expect(await hooks().settle(name)).toEqual([update.actionId]);
    expect(inferlab.crmWrites().map(c => c.url)).toEqual([`${CRM}/rest/companies/c1`]);
    expect(await session.getActionResult(archive.actionId)).toMatchObject({ status: "pending" });

    expect(await hooks().approve(name, archive.actionId)).toBeNull();
    expect(inferlab.crmWrites().at(-1)).toMatchObject({ method: "POST", url: `${CRM}/rest/companies/c1/archive`, body: "{}" });
  });
});

describe("the generic tools", () => {
  it("list every change as not read-only, and answer one as pending", async () => {
    const name = await bound();
    using session = await hooks().session(name);
    // `inputSchema` is `unknown`, which the stub's types can't carry; only names and hints are read here.
    const tools = await session.listTools() as unknown as Array<{ name: string; readOnlyHint: boolean }>;
    const changes = tools.filter(t => !t.readOnlyHint).map(t => t.name);
    expect(changes).toEqual([
      "companies.create", "companies.update", "companies.archive", "contacts.create", "contacts.update",
      "contacts.archive", "deals.create", "deals.update", "deals.setStage", "deals.archive", "contacts.recordFact",
      "contacts.writeBrief", "contacts.jobChange", "activities.create",
    ]);

    const answer = await session.callTool("deals.update", { id: "d1", changes: { amount: { cents: 990000, currency: "EUR" } } });
    expect(answer).toEqual({ status: "pending", actionId: 1, message: expect.any(String) });
    expect(await session.callTool("deals.update", { id: "d1", changes: {} })).toMatchObject({ status: "failed", code: "INVALID_REQUEST" });

    await hooks().approve(name, 1);
    expect(JSON.parse(inferlab.crmWrites()[0]!.body)).toEqual({ data: { amountCents: 990000, currency: "EUR" } });
  });
});
