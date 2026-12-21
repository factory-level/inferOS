// The account is the person, with one Space connection per Space (inferops ADR 0052 D1b): the first
// connect names no Space so InferLab asks the person to pick one, "Connect another Space" stages
// more for the Workshop to commit, every connection must be InferCRM's, in this deployment's
// company, named, and the same person's, and revoking ends them all in InferLab. There is no
// company-wide InferLab sign-in at any point.

import { SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BASE, FakeInferLab, OTHER_PERSON, OTHER_TENANT } from "./fakes.js";
import { connect, finish, hooks } from "./helpers.js";
import { completions, reconnects } from "./worker.js";

let inferlab: FakeInferLab;
beforeEach(() => {
  inferlab = new FakeInferLab();
  vi.stubGlobal("fetch", inferlab.fetch);
});
afterEach(() => vi.unstubAllGlobals());

describe("the first connect", () => {
  it("sends the person to Connected apps with no Space, and keeps the Space they picked", async () => {
    const link = await hooks().connectUrl("first");
    expect(link).toMatch(new RegExp(`^${BASE}/connect/[0-9a-f-]{36}/[0-9a-f]{64}$`));
    const redirect = await SELF.fetch(link, { redirect: "manual" });
    const target = new URL(redirect.headers.get("Location")!);
    expect(Object.fromEntries(target.searchParams)).toMatchObject({
      client_id: "inferos", redirect_uri: `${BASE}/space-connection`, code_challenge_method: "S256",
    });
    expect(target.searchParams.has("space")).toBe(false);
    // Nothing reached InferLab's API before the person confirmed.
    expect(inferlab.calls).toEqual([]);

    const accountId = new URL(link).pathname.split("/").at(-2)!;
    inferlab.codes.set("picked", { space: "ops" });
    const done = await SELF.fetch(`${BASE}/space-connection?code=picked&state=${target.searchParams.get("state")}`);
    expect(done.status).toBe(200);
    expect(await done.text()).toContain("ticket-first");
    expect(completions).toContain("first");
    expect(await hooks().resources(accountId)).toEqual([{ urlPattern: "infercrm://acme.operations/crm", title: "InferCRM: Field Ops" }]);
    expect(await hooks().describeAccount(accountId)).toBe("InferCRM: Field Ops");
    // The one InferLab call was the back-channel exchange, never a company-wide sign-in.
    expect(inferlab.calls.map(c => new URL(c.url).pathname)).toEqual(["/auth/space-connection/token"]);
  });

  it("is single-use: a replayed link or state is refused", async () => {
    const link = await hooks().connectUrl("replay");
    const redirect = await SELF.fetch(link, { redirect: "manual" });
    expect((await SELF.fetch(link, { redirect: "manual" })).status).toBe(400);
    const state = new URL(redirect.headers.get("Location")!).searchParams.get("state");
    inferlab.codes.set("a", { space: "ops" }).set("b", { space: "ops" });
    expect((await SELF.fetch(`${BASE}/space-connection?code=a&state=${state}`)).status).toBe(200);
    expect((await SELF.fetch(`${BASE}/space-connection?code=b&state=${state}`)).status).toBe(400);
  });

  it.each([
    ["another app's connection", { space: "ops", target: "inferops" }, "another app"],
    ["another company's Space", { space: "ops", tenant: OTHER_TENANT }, "another company"],
    ["an unnamed Space", { space: "ops", unnamed: true }, "name the Space it connected"],
  ] as const)("refuses %s and signs its session out", async (_, plan, message) => {
    const link = await hooks().connectUrl("refused");
    const accountId = new URL(link).pathname.split("/").at(-2)!;
    const response = await finish(inferlab, link, plan);
    expect(response.status).toBe(400);
    expect(await response.text()).toContain(message);
    expect(inferlab.signedOut).toEqual(["refresh-1"]);
    expect(await hooks().resources(accountId)).toEqual([]);
  });
});

describe("connect another Space", () => {
  it("stages the new Space until the Workshop commits it", async () => {
    const accountId = await connect(inferlab, "two", { space: "ops" });
    const response = await finish(inferlab, await hooks().reconnectUrl(accountId), { space: "sales" });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("reticket-two");
    const stageId = reconnects.find(r => r.label === "two")!.stageId;
    expect((await hooks().resources(accountId)).map(r => r.urlPattern)).toEqual(["infercrm://acme.operations/crm"]);

    expect(await hooks().commit(accountId, "not-the-stage")).toContain("was not staged");
    expect(await hooks().commit(accountId, stageId)).toBeNull();
    expect((await hooks().resources(accountId)).map(r => r.urlPattern).toSorted()).toEqual([
      "infercrm://acme.operations/crm", "infercrm://acme.sales/crm",
    ]);
    expect(await hooks().commit(accountId, stageId)).toContain("was not staged");
  });

  it("refuses a Space another person confirmed, and signs that session out", async () => {
    const accountId = await connect(inferlab, "phished", { space: "ops" });
    const response = await finish(inferlab, await hooks().reconnectUrl(accountId), { space: "sales", person: OTHER_PERSON });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("another person");
    expect(inferlab.signedOut).toEqual(["refresh-2"]);
    expect(reconnects.some(r => r.label === "phished")).toBe(false);
  });

  it("replaces an earlier connection to the same Space, ending the old one", async () => {
    const accountId = await connect(inferlab, "again", { space: "ops" });
    await finish(inferlab, await hooks().reconnectUrl(accountId), { space: "ops" });
    const stageId = reconnects.find(r => r.label === "again")!.stageId;
    expect(await hooks().commit(accountId, stageId)).toBeNull();
    expect(await hooks().resources(accountId)).toHaveLength(1);
    await vi.waitFor(() => expect(inferlab.signedOut).toEqual(["refresh-1"]));
  });
});

describe("revoke", () => {
  it("ends every Space connection in InferLab and forgets the account", async () => {
    const accountId = await connect(inferlab, "revoke", { space: "ops" });
    await finish(inferlab, await hooks().reconnectUrl(accountId), { space: "sales" });
    await hooks().commit(accountId, reconnects.find(r => r.label === "revoke")!.stageId);
    expect(await hooks().revoke(accountId)).toBeNull();
    expect(inferlab.signedOut.toSorted()).toEqual(["refresh-1", "refresh-2"]);
    expect(await hooks().resources(accountId)).toEqual([]);
  });
});

it("offers the resource kind only when the connection is configured", async () => {
  expect(await hooks().vendorResources()).toEqual(["infercrm://*/crm"]);
});
