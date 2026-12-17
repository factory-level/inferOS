// InferEval capture binding (infereval-capture.ts, FAC-451): a run is attributed to a company and
// Space only when its verified connections name exactly one; configuration and policy answers that
// are missing, malformed or unreachable leave capture off.

import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { type AssistantMessage, calculateCost, type Model } from "@earendil-works/pi-ai";
import { PriceReceiptSchema } from "@inferlab/infereval-capture/shared";
import type { ModelHandle } from "../src/ai-models";
import {
  parseCaptureConfig, piPrice, policyScope, resolveRunScope, workshopPolicy, type ScopedConnection,
} from "../src/infereval-capture";

const ALICE = "alice-user";
const BOB = "bob-user";

function connection(spaceId: string, userId: string, principalId?: string, companyId = "company-1")
    : ScopedConnection {
  return {
    captureScope: {companyId, spaceId, ...(principalId ? {principalId} : {})},
    connectedBy: {userId, accountId: 7},
  };
}

describe("a run's capture scope", () => {
  it("is unmapped with no verified connection", () => {
    expect(resolveRunScope([], ALICE)).toBeUndefined();
  });

  it("is unmapped when the connections name more than one Space", () => {
    expect(resolveRunScope([connection("space-a", ALICE), connection("space-b", ALICE)], ALICE))
        .toBeUndefined();
  });

  it("is unmapped when the connections name the same Space id in two companies", () => {
    expect(resolveRunScope(
        [connection("space-a", ALICE, undefined, "c1"), connection("space-a", ALICE, undefined, "c2")],
        ALICE)).toBeUndefined();
  });

  it("names no principal for a run no person started (a hook, a workflow run, a helper)", () => {
    expect(resolveRunScope([connection("space-a", ALICE, "alice-principal")], undefined)).toEqual({
      companyId: "company-1", spaceId: "space-a", policyAccount: {userId: ALICE, accountId: 7},
    });
  });

  it("is the one Space, with the principal only from the initiator's own connection", () => {
    expect(resolveRunScope([connection("space-a", BOB, "bob-principal")], ALICE)).toEqual({
      companyId: "company-1", spaceId: "space-a", policyAccount: {userId: BOB, accountId: 7},
    });
    expect(resolveRunScope(
        [connection("space-a", BOB, "bob-principal"), connection("space-a", ALICE, "alice-principal")],
        ALICE)).toEqual({
      companyId: "company-1", spaceId: "space-a", principalId: "alice-principal",
      policyAccount: {userId: ALICE, accountId: 7},
    });
  });
});

describe("INFEREVAL_CAPTURE", () => {
  const valid = {
    enabled: true, payload: "metadata", revision: "operator-1", retention_hours: 24,
    max_bytes: 1_000_000, max_event_bytes: 65_536, max_queue: 32,
    scopes: [{app: "inferos", company_id: "c", space_id: "s"}],
  };

  it("turns capture on only when it is a complete, valid configuration", () => {
    expect(parseCaptureConfig(JSON.stringify(valid))).toEqual(valid);
    expect(parseCaptureConfig(undefined)).toBeUndefined();
    expect(parseCaptureConfig("")).toBeUndefined();
    expect(parseCaptureConfig("{not json")).toBeUndefined();
    expect(parseCaptureConfig(JSON.stringify({...valid, enabled: false}))).toBeUndefined();
    expect(parseCaptureConfig(JSON.stringify({...valid, scopes: [{app: "inferops", company_id: "c", space_id: "s"}]})))
        .toBeUndefined();
    expect(parseCaptureConfig(JSON.stringify({...valid, extra: 1}))).toBeUndefined();
  });
});

// An in-memory stand-in for the KV namespace the policy cache uses.
function memoryKv() {
  let values = new Map<string, string>();
  let kv = {
    async get(key: string) { return values.get(key) ?? null; },
    async put(key: string, value: string) { values.set(key, value); },
  };
  return {kv: kv as unknown as KVNamespace, values};
}

describe("the capture policy", () => {
  const scope = {companyId: "c", spaceId: "s", policyAccount: {userId: ALICE, accountId: 7}};

  it("is the provider's answer, cached in KV", async () => {
    let {kv, values} = memoryKv();
    let reads = 0;
    let read = policyScope(scope, async () => {
      reads++;
      return {status: 200, body: JSON.stringify({mode: "filtered", revision: "r1"})};
    });
    expect(await workshopPolicy(kv)(read, "inferos")).toEqual({mode: "filtered", revision: "r1"});
    expect([...values.keys()]).toEqual([".infereval-policy/c/s/inferos"]);
    // A fresh reader (another isolate) is answered from KV without asking the provider.
    expect(await workshopPolicy(kv)(read, "inferos")).toEqual({mode: "filtered", revision: "r1"});
    expect(reads).toBe(1);
  });

  it("is off, and nothing is cached, when the provider declares none, refuses, or fails", async () => {
    for (let answer of [
      async () => ({status: 404, body: ""}),
      async () => ({status: 500, body: ""}),
      async () => ({status: 200, body: "{\"mode\":\"everything\"}"}),
      async (): Promise<{status: number, body: string}> => { throw new Error("no relay"); },
    ]) {
      let {kv, values} = memoryKv();
      let policy = await workshopPolicy(kv)(policyScope(scope, answer), "inferos");
      expect(policy.mode).toBe("off");
      expect(values.size).toBe(0);
    }
  });
});

describe("runAgent's test-only extraTools", () => {
  it("is passed by no production caller", async () => {
    let sources = await Promise.all(["overseer.ts", "agent.ts"].map(name =>
        readFile(new URL(`../src/${name}`, import.meta.url), "utf8")));
    let calls = sources.flatMap(source => source.match(/\brunAgent\(([^;]*?)\);/gs) ?? []);
    expect(calls.length).toBeGreaterThan(0);
    for (let call of calls) expect(call).not.toMatch(/extraTools|testOptions|\{\s*extra/);
  });
});

describe("the capture policy cache's keys", () => {
  it("are reserved, so no blueprint is ever read or deleted at one", async () => {
    let { isReservedBlueprintKey } = await import("../src/blueprint-archive");
    expect(isReservedBlueprintKey(".infereval-policy/c/s/inferos")).toBe(true);
    expect(isReservedBlueprintKey("infereval-policy")).toBe(false);
  });
});

describe("piPrice", () => {
  const RATES = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
  const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const model = (cost = RATES) => ({ id: "claude-x", provider: "anthropic", cost }) as unknown as Model<any>;
  function message(cost = RATES): AssistantMessage {
    let usage = { input: 1000, output: 200, cacheRead: 500, cacheWrite: 100, totalTokens: 1800,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    calculateCost(model(cost), usage);
    return { role: "assistant", content: [], api: "anthropic-messages", provider: "anthropic", model: "claude-x",
      usage, stopReason: "stop", timestamp: 0 } as AssistantMessage;
  }
  const handle = (planBilling?: ModelHandle["planBilling"]) => ({ planBilling }) as ModelHandle;
  const valid = (receipt: unknown) => PriceReceiptSchema.parse(receipt);

  it("is pi's own cost, billed, for a priced model", () => {
    let receipt = valid(piPrice(handle(), model(), message()));
    expect(receipt).toEqual({ amount_usd: message().usage.cost.total, source: "sdk_estimate", billing: "billed",
      pricing_signature: "pi-ai/anthropic/claude-x" });
    expect(receipt.amount_usd).toBeGreaterThan(0);
  });

  it("is never spend on the ChatGPT plan: a null amount, with pi's estimate beside it", () => {
    // The plan route's model carries zero cost; the estimate comes from the catalog rates.
    let receipt = valid(piPrice(handle({ rates: RATES }), model(ZERO), message(ZERO)));
    expect(receipt).toMatchObject({ amount_usd: null, source: "sdk_estimate", billing: "plan_estimate" });
    expect(receipt.estimate_usd).toBeCloseTo(message().usage.cost.total, 12);
    expect(valid(piPrice(handle({}), model(ZERO), message(ZERO))))
        .toEqual({ amount_usd: null, source: "unavailable", billing: "plan_estimate" });
  });

  it("is unavailable only for a model pi has no rates for", () => {
    expect(valid(piPrice(handle(), model(ZERO), message(ZERO)))).toEqual({ amount_usd: null, source: "unavailable" });
  });
});
