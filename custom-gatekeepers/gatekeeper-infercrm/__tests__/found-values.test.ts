// A value research finds about a contact (a fact, a brief) is proposed like any change, but goes
// through InferCRM's own evidence rules when applied: what InferCRM decided is the action's
// result, so `applied: false` is reported, not treated as a failure. A job change is person-only.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CRM, FakeInferLab } from "./fakes.js";
import { connect, failure, hooks } from "./helpers.js";
import type { CrmEvidence } from "../src/types";

const URL_OPS = "infercrm://acme.operations/crm";

let inferlab: FakeInferLab;
let bindings = 0;
beforeEach(() => {
  inferlab = new FakeInferLab();
  vi.stubGlobal("fetch", inferlab.fetch);
});
afterEach(() => vi.unstubAllGlobals());

async function bound(): Promise<string> {
  const accountId = await connect(inferlab, "found", { space: "ops" });
  const name = `f${++bindings}`;
  expect(await hooks().bind(name, accountId, URL_OPS)).toHaveProperty("captureScope");
  return name;
}

const SIGNATURE: CrmEvidence[] = [{ kind: "crm.signature-block", detail: "Signed 'CTO, Acme'", sourceUrl: "https://acme.test/team" }];

describe("recording a found value", () => {
  it("proposes it with its evidence, sends it to the facts route once approved, and reports what InferCRM decided", async () => {
    const name = await bound();
    using session = await hooks().session(name);
    const { actionId } = await session.recordFact("p1", { field: "title", value: "CTO", evidence: SIGNATURE, method: "web-search" });

    const [submitted] = await hooks().submitted(name);
    expect(submitted!.description).toMatchObject({
      title: "Record a found title for contact p1 in InferCRM",
      autoApprovable: true,
      actionKind: { tag: "infercrm.contactFact" },
      description: expect.stringContaining("a value a person entered is never overridden"),
    });
    expect(inferlab.crmWrites()).toEqual([]);

    expect(await hooks().approve(name, actionId)).toBeNull();
    const [sent] = inferlab.crmWrites();
    expect(sent).toMatchObject({ method: "POST", url: `${CRM}/rest/contacts/p1/facts` });
    expect(JSON.parse(sent!.body)).toEqual({ field: "title", value: "CTO", evidence: SIGNATURE, method: "web-search" });

    // Kept as a proposal for a rep: applied, with InferCRM's answer as the result, not a failure.
    expect(await session.getActionResult(actionId)).toEqual({
      status: "ok",
      result: {
        stored: true, applied: false, score: 0.8, band: "PROBABLE", rationale: "A signature block names them.",
        reason: "The record already carries a value here, so this is kept as a proposal for a rep.",
      },
    });
  });

  it("reports a value InferCRM didn't keep, such as one a person already entered", async () => {
    const name = await bound();
    using session = await hooks().session(name);
    inferlab.answers.facts = {
      stored: false, applied: false, score: 0.95, band: "VERIFIED", rationale: "Their email is on the profile.",
      reason: "A person already filled in title. That outranks anything found on the web.",
    };
    const { actionId } = await session.recordFact("p1", {
      field: "title", value: "CEO", evidence: [{ kind: "profile.email-match", detail: "Profile lists their email" }], method: "web-search",
    });
    await hooks().approve(name, actionId);
    expect(await session.getActionResult(actionId)).toMatchObject({
      status: "ok", result: { stored: false, applied: false, reason: expect.stringContaining("A person already filled in") },
    });
  });

  it("refuses a fact without valid evidence before anything is stored", async () => {
    const name = await bound();
    using session = await hooks().session(name);
    const fact = { field: "title" as const, value: "CTO", method: "web-search" };
    expect(await failure(session.recordFact("p1", { ...fact, evidence: [] }))).toContain("evidence must list 1 to 20 items");
    // The session's types refuse an unknown kind at the RPC boundary; a tool call is checked here.
    expect(await failure(session.recordFact("p1", { ...fact, evidence: [{ kind: "gut-feeling", detail: "x" }] as never })))
      .toContain("kind");
    expect(await session.callTool("contacts.recordFact", { id: "p1", ...fact, evidence: [{ kind: "gut-feeling", detail: "x" }] }))
      .toMatchObject({ status: "failed", code: "INVALID_REQUEST", message: expect.stringContaining("evidence[0].kind") });
    expect(await failure(session.recordFact("p1", { ...fact, evidence: [{ kind: "web.cited-claim", detail: " " }] })))
      .toContain("evidence[0].detail must be text");
    expect(await failure(session.recordFact("p1", {
      ...fact, evidence: [{ kind: "web.cited-claim", detail: "cited", sourceUrl: "javascript:alert(1)" }],
    }))).toContain("evidence[0].sourceUrl must be an http or https URL");
    expect(await session.callTool("contacts.recordFact", { id: "p1", ...fact, field: "email", evidence: SIGNATURE }))
      .toMatchObject({ status: "failed", code: "INVALID_REQUEST", message: expect.stringContaining("field") });
    expect(await hooks().submitted(name)).toEqual([]);
  });

  it("never carries a revision: InferCRM's rules, not a revision, keep a person's value", async () => {
    const name = await bound();
    using session = await hooks().session(name);
    const { actionId } = await session.recordFact("p1", { field: "title", value: "CTO", evidence: SIGNATURE, method: "web-search" });
    const [submitted] = await hooks().submitted(name);
    expect(submitted!.description.fields?.map(f => f.label)).toEqual(["Record", "Values"]);
    await hooks().approve(name, actionId);
    expect(JSON.parse(inferlab.crmWrites()[0]!.body)).not.toHaveProperty("expectedRevision");
  });
});

describe("writing a brief", () => {
  it("sends the sections and evidence, and reports whether it was written", async () => {
    const name = await bound();
    using session = await hooks().session(name);
    const { actionId } = await session.writeBrief("p1", {
      narrative: "Runs engineering.", sections: { currentRole: "CTO", previousRoles: ["VP Eng"] }, evidence: SIGNATURE,
    });
    inferlab.answers.brief = { written: false, score: 0.2, reason: "Nothing here is sourced well enough to put on the record." };
    await hooks().approve(name, actionId);
    expect(inferlab.crmWrites()[0]).toMatchObject({ url: `${CRM}/rest/contacts/p1/brief` });
    expect(JSON.parse(inferlab.crmWrites()[0]!.body)).toEqual({
      narrative: "Runs engineering.", sections: { currentRole: "CTO", previousRoles: ["VP Eng"] }, evidence: SIGNATURE,
    });
    expect(await session.getActionResult(actionId)).toEqual({
      status: "ok", result: { written: false, score: 0.2, reason: "Nothing here is sourced well enough to put on the record." },
    });
  });

  it("refuses an unknown section or an overlong role", async () => {
    const name = await bound();
    using session = await hooks().session(name);
    const brief = { narrative: "x", evidence: SIGNATURE };
    expect(await session.callTool("contacts.writeBrief", { id: "p1", ...brief, sections: { hobbies: "golf" } }))
      .toMatchObject({ status: "failed", code: "INVALID_REQUEST", message: expect.stringContaining("Unknown value hobbies") });
    expect(await failure(session.writeBrief("p1", { ...brief, sections: { previousRoles: ["x".repeat(501)] } })))
      .toContain("sections.previousRoles[0] must be text");
  });
});

describe("raising a job change", () => {
  it("is person-only: never offered for a rule, left waiting by one, applied by a person", async () => {
    const name = await bound();
    expect(await hooks().autoApprovable(name)).not.toContain("infercrm.contactJobChange");
    expect(await hooks().autoApprovable(name)).toEqual(expect.arrayContaining(["infercrm.contactFact", "infercrm.contactBrief"]));

    using session = await hooks().session(name);
    const { actionId } = await session.recordJobChange("p1", "c1");
    const [submitted] = await hooks().submitted(name);
    expect(submitted!.description.autoApprovable).not.toBe(true);
    expect(submitted!.description.description).toContain("Only a person can approve this change.");

    await hooks().allowRule("infercrm.contactJobChange");
    expect(await hooks().settle(name)).toEqual([]);
    expect(inferlab.crmWrites()).toEqual([]);

    inferlab.answers["job-change"] = { raised: true, from: "Acme", to: "Globex", noteId: "n1", moved: true };
    expect(await hooks().approve(name, actionId)).toBeNull();
    expect(inferlab.crmWrites()[0]).toMatchObject({ method: "POST", url: `${CRM}/rest/contacts/p1/job-change` });
    expect(JSON.parse(inferlab.crmWrites()[0]!.body)).toEqual({ moveToCompanyId: "c1" });
    expect(await session.getActionResult(actionId)).toEqual({
      status: "ok", result: { raised: true, from: "Acme", to: "Globex", noteId: "n1", moved: true },
    });
  });

  it("reports no change on the facts as a result, not a failure", async () => {
    const name = await bound();
    using session = await hooks().session(name);
    const { actionId } = await session.recordJobChange("p1");
    inferlab.answers["job-change"] = { raised: false, reason: "No employer change on the facts for this contact." };
    await hooks().approve(name, actionId);
    expect(JSON.parse(inferlab.crmWrites()[0]!.body)).toEqual({});
    expect(await session.getActionResult(actionId)).toEqual({
      status: "ok", result: { raised: false, reason: "No employer change on the facts for this contact." },
    });
  });
});

describe("an answer of another shape", () => {
  it("still applies the change, with an empty result", async () => {
    const name = await bound();
    using session = await hooks().session(name);
    inferlab.answers.facts = { stored: "yes" };
    const { actionId } = await session.recordFact("p1", { field: "title", value: "CTO", evidence: SIGNATURE, method: "web-search" });
    expect(await hooks().approve(name, actionId)).toBeNull();
    expect(await session.getActionResult(actionId)).toEqual({ status: "ok", result: {} });
  });
});

describe("the generic tools", () => {
  it("offer the found-value changes under InferCRM's operation ids", async () => {
    const name = await bound();
    using session = await hooks().session(name);
    const answer = await session.callTool("contacts.recordFact", {
      id: "p1", field: "employer", value: "Globex", evidence: SIGNATURE, method: "web-search",
    });
    expect(answer).toEqual({ status: "pending", actionId: 1, message: expect.any(String) });
    expect(await session.callTool("contacts.jobChange", { id: "p1" })).toMatchObject({ status: "pending", actionId: 2 });
    await hooks().approve(name, 1);
    expect(JSON.parse(inferlab.crmWrites()[0]!.body)).toEqual({
      field: "employer", value: "Globex", evidence: SIGNATURE, method: "web-search",
    });
  });
});
