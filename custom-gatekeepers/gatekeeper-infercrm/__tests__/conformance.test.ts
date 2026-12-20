// The shared connection conformance suite, over the real connect flow against the fake InferLab and
// InferCRM. Wave A is read-only and private-only (strategy A), so the cases that need a write or an
// admitted collaborator can't be expressed yet: they are registered as skipped, each naming why, so
// the gap shows in every run. Wave B's writes register the approval and apply cases.

import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { defineConformanceSuite, type ConformanceAdapter, type ConformanceHarness } from "@gadgets/gatekeeper-kit/conformance";
import { FakeInferLab } from "./fakes.js";
import { connect, hooks } from "./helpers.js";

const NO_WRITES = "Wave A proposes no writes; Wave B registers this case";
const PRIVATE_ONLY = "strategy A: no collaborator is admitted to a CRM read";

/** Cases the suite registers that Wave A can't express, by name, with the reason shown. */
const INEXPRESSIBLE: Record<string, string> = {
  "submits a write for approval and changes nothing until it is applied": NO_WRITES,
  "applies a write once when its approval is delivered twice": NO_WRITES,
  "does not apply a write approved before the account was revoked": NO_WRITES,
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
  async proposeWrite() {
    throw new Error(NO_WRITES);
  },
  async submittedActions() {
    return [];
  },
  async apply() {
    return NO_WRITES;
  },
  async effects() {
    return 0;
  },
  async revoke(f) {
    const refused = await hooks(f.hooks).revoke(f.accountId);
    if (refused) throw new Error(refused);
  },
  notExpressed: {
    scope: "a binding is one Space's own CRM instance, which holds no record of any other Space",
    staleRevision: NO_WRITES,
    faults: NO_WRITES,
  },
};

defineConformanceSuite(adapter, { describe, it: run, beforeEach });
