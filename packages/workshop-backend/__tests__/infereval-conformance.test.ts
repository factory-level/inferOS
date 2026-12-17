// InferEval conformance (FAC-451): the cross-app canonical workload, run through the Workshop's real
// agent turn (runAgent with a real Overseer as its hooks, pi's faux model scripting each step), must
// emit operational-event.v1 evidence matching the canonical sequence every app emits. The capture
// is the package's own (`@inferlab/infereval-capture`), bound as the Workshop binds it, with the
// conformance kit's in-memory collector in place of the deployment's sink.
//
// The canonical tool is not one of the Workshop's, so it is offered through runAgent's test-only
// `extraTools`, which runs it through the same tool path as the Workshop's own (tracing, rejection
// and capture). The real executeCode path is covered separately below; infereval-capture.test.ts
// checks that no production caller passes `extraTools`.
//
// Synthetic fixtures only; no real model, provider or deployment is involved.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { env, RpcTarget } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import {
  createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall, Type,
} from "@earendil-works/pi-ai";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { createCapture, staticPolicy } from "@inferlab/infereval-capture";
import {
  assertConformance, CANONICAL_WORKLOAD, conformanceCollector, fakeToolDriver,
} from "@inferlab/infereval-capture/conformance";
import type { AiChatAuthorInfo } from "@gadgets/workshop-shared/api";
import { GatekeeperLoopback, type OverseerDurableObject } from "../src/overseer.js";
import { runAgent } from "../src/agent";
import { CAPTURE_APP, CAPTURE_RUNTIME, setWorkshopCaptureForTests } from "../src/infereval-capture";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
  }
}

const COMPANY = "company-conformance";
const SPACE = "space-conformance";
const INITIATOR_USER = "alice-user-do";
const ALICE: AiChatAuthorInfo = { type: "user", id: "alice@example.com", name: "Alice" };
const AGENT: AiChatAuthorInfo = { type: "agent", id: "faux-model", name: "Faux" };
const CHAT = 1;
const INFEROPS_GATEKEEPER = 900;
let counter = 0;

afterEach(() => setWorkshopCaptureForTests(undefined));

// The kit's collector behind a Workshop-shaped capture instance, admitting the one test Space with
// filtered payloads, under a fixed policy (the deployment reads it from the provider instead).
function installConformanceCapture() {
  let { collector, events } = conformanceCollector({ app: CAPTURE_APP, company_id: COMPANY, space_id: SPACE });
  let capture = createCapture({
    app: CAPTURE_APP, runtime: CAPTURE_RUNTIME, collector,
    policy: staticPolicy({ revision: "conformance", apps: { [CAPTURE_APP]: "filtered" } }),
  });
  setWorkshopCaptureForTests(capture);
  return { capture, events };
}

// The kit's tool, as a pi AgentTool: it answers the canonical input with the canonical result.
function conformanceTool(): AgentTool {
  let driver = fakeToolDriver();
  return {
    name: driver.name,
    label: driver.name,
    description: driver.description,
    parameters: Type.Object({ id: Type.String() }, { additionalProperties: false }),
    execute: async (_toolCallId, params) => ({
      content: [{ type: "text", text: JSON.stringify(await driver.invoke(params)) }],
      details: {},
    }),
  };
}

type Connection = { companyId: string; spaceId: string };

// A real Overseer whose chat binds InferOps connections whose gatekeeper verified `connections`,
// with a user message carrying the canonical prompt and a running turn record for it.
async function withChat(connections: Connection[], fn: (impl: any) => Promise<void>): Promise<void> {
  let stub = env.TEST_OVERSEER.getByName(`infereval-conformance-${++counter}`);
  await runInDurableObject(stub, async (instance: OverseerDurableObject) => {
    let impl = (instance as unknown as { impl: any }).impl;
    impl.ownerId = "owner-user-do";
    impl.users = {
      idFromString: (id: string) => id, idFromName: (name: string) => name, newUniqueId: () => "unique",
      get: () => ({ whoami: async () => ALICE, listGatekeeperVendors: async () => [] }),
    };
    impl.storage.title.put("Conformance");
    impl.storage.chatMeta.put({ id: CHAT, title: "Chat", started: new Date(0), lastActive: new Date(0) });
    let bindings: Record<string, number> = {};
    connections.forEach((scope, index) => {
      let id = INFEROPS_GATEKEEPER + index;
      impl.storage.gatekeepers.put({
        id, class: impl.ctx.exports.AgentSpawnerGatekeeper({ props: {} }),
        resourceTitle: `InferOps board ${index}`, resourceUrl: `inferops://acme.ops/project/board/B${index}`,
        capture: {
          captureScope: { ...scope, principalId: "alice-principal" },
          connectedBy: { userId: INITIATOR_USER, accountId: 1 },
        },
      });
      bindings[`BOARD${index}`] = id;
    });
    impl.storage.chatContext.put({ chatId: CHAT, bindings, alwaysAvailableCapsuleIds: [] });
    impl.storage.activeAgents.put({
      chatId: CHAT, initiatorUserId: INITIATOR_USER, modelId: "faux-model", initiator: ALICE,
      callbackInitiated: false, captureRunId: "turn-1",
    });
    impl.storage.chats.put({
      chatId: CHAT, sequence: impl.nextChatSequence(CHAT), timestamp: new Date(60_000),
      author: ALICE, type: "message", message: CANONICAL_WORKLOAD.prompt,
    });
    await fn(impl);
  });
}

// The canonical turn: the model calls the canonical tool once, then answers.
async function runCanonicalTurn(impl: any, extraTools: AgentTool[]) {
  await runTurn(impl, CANONICAL_WORKLOAD.tool.name, { ...CANONICAL_WORKLOAD.tool.input }, extraTools);
}

async function runTurn(impl: any, tool: string, input: Record<string, unknown>, extraTools: AgentTool[]) {
  // Rates, so the turn's receipts are pi's billed estimate (faux itself reports zero cost).
  let faux = createFauxCore({ models: [{ id: "faux-model", cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } }] });
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall(tool, input, { id: CANONICAL_WORKLOAD.toolCallId }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxText(CANONICAL_WORKLOAD.answer)),
  ]);
  await runAgent(impl, { model: faux.getModel(), stream: faux.stream }, CHAT, AGENT,
      new AbortController().signal, ALICE, { provider: "cloudflare", model: "faux-model", apiToken: "" } as any,
      { extraTools });
}

describe("the canonical InferEval workload through the Workshop's agent turn", () => {
  it("emits the canonical agent sequence, attributed to the chat's one verified Space", () =>
    withChat([{ companyId: COMPANY, spaceId: SPACE }], async impl => {
      let { capture, events } = installConformanceCapture();
      await runCanonicalTurn(impl, [conformanceTool()]);
      expect(await capture.flush(2000)).toBe(true);

      let result = assertConformance(events, { profile: "agent" });
      expect(result).toMatchObject({ app: "inferos", runtime: "workshop", entrypoint: "overseer.agent.turn",
        cost: { usage: "reported", price_source: "sdk_estimate" } });
      for (let request of events.filter(event => event.kind === "model.request")) {
        expect(request.payload).toMatchObject({ requested_model: "faux-model" });
      }
      for (let response of events.filter(event => event.kind === "model.response")) {
        expect(response.payload).toMatchObject({
          answered_model: "faux-model", usage_observation: { status: "reported" },
          price: { source: "sdk_estimate", billing: "billed", pricing_signature: expect.stringContaining("faux-model") },
        });
      }
      let first = events[0]!;
      expect(first.source.central).toMatchObject({ company_id: COMPANY, space_id: SPACE, principal_id: "alice-principal" });
      expect(first.run_id).toBe("turn-1");
      expect(first.episode_id).toBe(`${impl.ctx.id.toString()}:${CHAT}`);
    }));

  it("captures nothing when the chat's connections name more than one Space", () =>
    withChat([{ companyId: COMPANY, spaceId: SPACE }, { companyId: COMPANY, spaceId: "space-other" }], async impl => {
      let { capture, events } = installConformanceCapture();
      await runCanonicalTurn(impl, [conformanceTool()]);
      await capture.flush(2000);
      expect(events).toEqual([]);
    }));

  it("captures nothing when no connection verified a Space", () =>
    withChat([], async impl => {
      let { capture, events } = installConformanceCapture();
      await runCanonicalTurn(impl, [conformanceTool()]);
      await capture.flush(2000);
      expect(events).toEqual([]);
    }));

  it("captures nothing, and the turn still runs, when capture is not installed", () =>
    withChat([{ companyId: COMPANY, spaceId: SPACE }], async impl => {
      let tool = conformanceTool();
      let calls = 0;
      let execute = tool.execute;
      tool.execute = (...args) => { calls++; return execute(...args); };
      await runCanonicalTurn(impl, [tool]);
      expect(calls).toBe(1);
    }));
});

// The kit's tool as the session of a gatekeeper binding the agent's code reaches, the way a
// Workshop agent reaches every resource: through its env's real binding loopback.
class ConformanceSession extends RpcTarget {
  #driver = fakeToolDriver();
  lookup(input: { id: string }) { return this.#driver.invoke(input); }
}

// This pool's entrypoint wrapper serves only methods on GatekeeperLoopback's prototype, while the
// loopback serves a session's methods from the Proxy it returns; declaring the one the code calls,
// forwarding to the Proxy, restores the production path (see chat-taint.test.ts). The prototype is
// shared with later files in this project, so it is put back afterwards.
const lookupBefore = Object.getOwnPropertyDescriptor(GatekeeperLoopback.prototype, "lookup");
beforeAll(() => {
  Object.defineProperty(GatekeeperLoopback.prototype, "lookup", {
    configurable: true,
    value(this: Record<string, (...args: unknown[]) => unknown>, ...args: unknown[]) {
      return this.lookup(...args);
    },
  });
});
afterAll(() => {
  if (lookupBefore === undefined) delete (GatekeeperLoopback.prototype as any).lookup;
  else Object.defineProperty(GatekeeperLoopback.prototype, "lookup", lookupBefore);
});

const CONFORMANCE_GATEKEEPER = 950;

describe("a real executeCode call", () => {
  it("is captured as the tool call it is, with the code's result", () =>
    withChat([{ companyId: COMPANY, spaceId: SPACE }], async impl => {
      impl.storage.gatekeepers.put({
        id: CONFORMANCE_GATEKEEPER, resourceTitle: "Conformance", class: {} as any,
        creationSpec: { type: "gatekeeper", vendorId: "conformance", resourceUrl: "", typeUrlPattern: "" },
      });
      let context = impl.storage.chatContext.get(CHAT);
      impl.storage.chatContext.put({ ...context, bindings: { ...context.bindings, CONFORMANCE: CONFORMANCE_GATEKEEPER } });
      impl.getGatekeeperFacet = () => ({});
      impl.openGatekeeperSession = async () => new ConformanceSession();

      let { capture, events } = installConformanceCapture();
      let code = `export default async function(self, env) {
        return await env.CONFORMANCE.lookup({ id: "WO-1042" });
      }`;
      await runTurn(impl, "executeCode", { code }, []);
      expect(await capture.flush(2000)).toBe(true);

      let called = events.find(event => event.kind === "tool.requested");
      let result = events.find(event => event.kind === "tool.result");
      expect(called?.correlation.call_id).toBe(CANONICAL_WORKLOAD.toolCallId);
      expect(JSON.stringify(called!.payload)).toContain("executeCode");
      expect(JSON.stringify(called!.payload)).toContain("env.CONFORMANCE.lookup");
      expect(result?.correlation.call_id).toBe(CANONICAL_WORKLOAD.toolCallId);
      expect(JSON.stringify(result!.payload)).toContain("open");
      expect(events.filter(event => event.kind === "tool.error")).toEqual([]);
      expect(events.at(-1)!.kind).toBe("capture.seal");
    }));
});

describe("an action a captured turn submits", () => {
  const ACTIONS = 960;

  // A captured turn whose canonical tool also queues action 1 on the ACTIONS connection.
  async function submitFromTurn(impl: any, applied: () => Promise<unknown>) {
    impl.storage.gatekeepers.put({
      id: ACTIONS, resourceTitle: "Repository", class: {} as any,
      creationSpec: { type: "gatekeeper", vendorId: "testvendor", resourceUrl: "https://example.com/repo", typeUrlPattern: "https://*" },
    });
    impl.getGatekeeperFacet = () => ({ applyAction: applied });
    let tool = conformanceTool();
    let execute = tool.execute;
    tool.execute = async (...args) => {
      await impl.submitAction(ACTIONS, 1, { title: "Close WO-1042", description: "", implementsRevert: false },
          { from: "agent", chatId: CHAT });
      return execute(...args);
    };
    let captured = installConformanceCapture();
    await runCanonicalTurn(impl, [tool]);
    expect(await captured.capture.flush(2000)).toBe(true);
    let record = [...impl.storage.actions.list()].find((r: any) => r.type === "action" && r.action === 1);
    return { ...captured, record };
  }

  it("is captured as ending unknown when its apply cannot say whether it took effect", () =>
    withChat([{ companyId: COMPANY, spaceId: SPACE }], async impl => {
      let { capture, events, record } = await submitFromTurn(impl, async () => ({
        failed: { outcome: "unknown", retryable: false, message: "Provider timed out with secret detail." },
      }));
      let before = events.length;
      await impl.applyPendingAction(record, ALICE, false).catch(() => {});
      await vi.waitFor(() => expect(events.some(event => event.kind === "action.unknown")).toBe(true));
      await capture.flush(2000);
      let decision = events.slice(before);
      expect(decision.map(event => event.kind)).not.toContain("action.committed");
      expect(JSON.stringify(decision)).not.toContain("secret detail");
    }));

  it("is captured as an approval request on the call that queued it, and its decision joins it", () =>
    withChat([{ companyId: COMPANY, spaceId: SPACE }], async impl => {
      let { capture, events, record } = await submitFromTurn(impl, async () => {});

      let requested = events.filter(event => event.kind === "approval.requested");
      expect(requested).toHaveLength(1);
      expect(requested[0]!.correlation).toMatchObject({ call_id: CANONICAL_WORKLOAD.toolCallId });
      expect(JSON.stringify(requested[0]!.correlation)).toContain(String(record.id));

      let before = events.length;
      await impl.applyPendingAction(record, ALICE, false);
      await vi.waitFor(() => expect(events.some(event => event.kind === "approval.decided")).toBe(true));
      await capture.flush(2000);
      let decision = events.slice(before);
      expect(decision.map(event => event.kind)).toEqual(
          expect.arrayContaining(["approval.decided", "action.committed", "run.terminal", "capture.seal"]));
      let answered = decision.find(event => event.kind === "approval.decided")!;
      expect(answered.run_id).toBe("turn-1");
      expect(answered.correlation).toMatchObject({ call_id: CANONICAL_WORKLOAD.toolCallId });
      expect(JSON.stringify(answered.correlation)).toContain(String(record.id));
      expect(answered.source.entrypoint).toBe("overseer.action.decision");
      expect(answered.payload).toMatchObject({ decided_by: { kind: "principal" } });
    }));

  for (let [kind, event] of [["conflict", "tool.error"], ["permission", "tool.denied"]] as const) {
    it(`is captured as ${event} on the action when its apply certainly did not commit (${kind})`, () =>
      withChat([{ companyId: COMPANY, spaceId: SPACE }], async impl => {
        let { capture, events, record } = await submitFromTurn(impl, async () => ({
          failed: { outcome: "notApplied", retryable: false, kind, message: "Refused with secret detail." },
        }));
        let before = events.length;
        await impl.applyPendingAction(record, ALICE, false).catch(() => {});
        await vi.waitFor(() => expect(events.slice(before).some(e => e.kind === "run.terminal")).toBe(true));
        await capture.flush(2000);
        let decision = events.slice(before);
        let outcome = decision.filter(e => e.kind === event);
        expect(outcome).toHaveLength(1);
        expect(JSON.stringify(outcome[0]!.correlation)).toContain(String(record.id));
        expect(decision.map(e => e.kind)).not.toContain("action.committed");
        expect(JSON.stringify(decision)).not.toContain("secret detail");
      }));
  }
});
