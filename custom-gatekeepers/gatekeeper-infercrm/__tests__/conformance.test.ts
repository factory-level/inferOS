// The shared connection conformance suite, over the real connect flow against the fake InferLab and
// InferCRM. The connector is private-only (strategy A), so the case that needs an admitted
// collaborator is registered as skipped, naming why, so the gap shows in every run. Its proposed
// write is a deal's archive: person-only, so never auto-approvable, as the suite requires.

import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { defineConformanceSuite, type ConformanceAdapter, type ConformanceHarness } from "@gadgets/gatekeeper-kit/conformance";
import { FakeInferLab } from "./fakes.js";
import { connect, hooks } from "./helpers.js";

const PRIVATE_ONLY = "strategy A: no collaborator is admitted to a CRM read";

/** Cases the suite registers that this connector can't express, by name, with the reason shown. */
const INEXPRESSIBLE: Record<string, string> = {
  "shares a read with a collaborator who can see its target": PRIVATE_ONLY,
};

const run: ConformanceHarness["it"] = Object.assign(
  (name: string, body: () => Promise<void>) =>
    INEXPRESSIBLE[name] ? it.skip(`${name} (${INEXPRESSIBLE[name]})`, body) : it(name, body),
  { skip: (name: string, body: () => Promise<void>) => it.skip(name, body) },
);

let inferlab: FakeInferLab;
beforeEach(() => {
  inferlab = new FakeInferLab();
  vi.stubGlobal("fetch", inferlab.fetch);
});
afterEach(() => vi.unstubAllGlobals());

type Fixture = { hooks: string; accountId: string };
let fixtures = 0;

const adapter: ConformanceAdapter<Fixture> = {
  name: "@inferos/gatekeeper-infercrm",
  async setup() {
    const name = `conformance-${++fixtures}`;
    const accountId = await connect(inferlab, name, { space: "ops" }, name);
    const bound = await hooks(name).bind("crm", accountId, "infercrm://acme.operations/crm");
    if ("failed" in bound) throw new Error(bound.failed);
    return { hooks: name, accountId };
  },
  async read(f) {
    using session = await hooks(f.hooks).session("crm");
    await session.getDeal("d1");
  },
  async observations(f) {
    return (await hooks(f.hooks).observations()).map(() => ({ excludeObservers: [] }));
  },
  async share(f) {
    return { id: "observer-1", admitted: (await hooks(f.hooks).addObserver("crm")) === null };
  },
  async proposeWrite(f) {
    using session = await hooks(f.hooks).session("crm");
    return (await session.archiveDeal("d1")).actionId;
  },
  async submittedActions(f) {
    return (await hooks(f.hooks).submitted("crm")).map(s => s.actionId);
  },
  async apply(f, actionId) {
    const answer = await hooks(f.hooks).approve("crm", actionId) as null | { threw: string } | { failed: { message: string } };
    if (answer === null) return null;
    return "threw" in answer ? answer.threw : "failed" in answer ? answer.failed.message : null;
  },
  async effects() {
    return inferlab.committed.length;
  },
  async revoke(f) {
    const refused = await hooks(f.hooks).revoke(f.accountId);
    if (refused) throw new Error(refused);
  },
  staleRevision: {
    async propose(f) {
      using session = await hooks(f.hooks).session("crm");
      const deal = await session.getDeal("d1");
      return (await session.updateDeal("d1", { name: "Renewal 2027" }, deal.revision ?? undefined)).actionId;
    },
    async advanceBehind() {
      inferlab.revisions.set("d1", "2026-12-21T09:00:00.000Z");
    },
    async landed() {
      return inferlab.committed.some(c => c.method === "PATCH");
    },
  },
  faults: {
    async failNextWrite() {
      inferlab.writeFaults.push("fail");
    },
    async loseNextResponse() {
      inferlab.writeFaults.push("lose");
    },
  },
  notExpressed: {
    scope: "a binding is one Space's own CRM instance, which holds no record of any other Space",
  },
};

defineConformanceSuite(adapter, { describe, it: run, beforeEach });
