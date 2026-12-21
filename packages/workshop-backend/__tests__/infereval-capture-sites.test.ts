// InferEval capture beyond the agent turn (FAC-451): each other measured site of the Workshop,
// through the package's canonical API, on a real Overseer. One group per site:
//   - one-shot product helpers (thread title, gadget title, binding name): `Capture.model`;
//   - a gadget's or an agent's AI model binding: `Capture.model`, under its caller's scope;
//   - hook firings and workflow runs: one `attempt()` each, with what their code observes;
//   - an agent's observations: `tool.authorized` in its open turn;
//   - an outside client's call through a gadget (F5): its own run, joined by the labels relayed;
//   - an Operate console command: its approval in a run of the console's workspace, linked to the
//     agent's turn and call, and its decision joining that run.
// Each group also checks that work with no verified Space records nothing. The model provider is
// a fake at `fetch` (an Anthropic-shaped stream); no network, model or deployment is involved.

import { afterEach, describe, expect, it, vi } from "vitest";
import { env, RpcTarget } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { createCapture, staticPolicy } from "@inferlab/infereval-capture";
import { conformanceCollector } from "@inferlab/infereval-capture/conformance";
import type { AiChatAuthorInfo, AiModelConfig } from "@gadgets/workshop-shared/api";
import type { OverseerDurableObject } from "../src/overseer.js";
import { CAPTURE_APP, CAPTURE_RUNTIME, setWorkshopCaptureForTests } from "../src/infereval-capture";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
  }
}

const COMPANY = "company-sites";
const SPACE = "space-sites";
const OWNER: AiChatAuthorInfo = { type: "user", id: "owner@example.com", name: "Owner" };
const API_URL = "https://anthropic.test";
const CONFIG = { provider: "anthropic", model: "claude-haiku-4-5", apiToken: "test-key", apiUrl: API_URL } as AiModelConfig;
const CHAT = 1;
const SCOPED = 900;
const GADGET = 300;
let counter = 0;

afterEach(() => {
  setWorkshopCaptureForTests(undefined);
  vi.unstubAllGlobals();
});

function installCapture() {
  let { collector, events } = conformanceCollector({ app: CAPTURE_APP, company_id: COMPANY, space_id: SPACE });
  let capture = createCapture({
    app: CAPTURE_APP, runtime: CAPTURE_RUNTIME, collector,
    policy: staticPolicy({ revision: "sites", apps: { [CAPTURE_APP]: "filtered" } }),
  });
  setWorkshopCaptureForTests(capture);
  return { capture, events };
}

// The provider answers every request with `text`, as a streamed Anthropic Messages response.
function stubModel(text: string): void {
  let realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    let url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== API_URL) return realFetch(input, init);
    let events = [
      { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: CONFIG.model,
        content: [], stop_reason: null, stop_sequence: null,
        usage: { input_tokens: 11, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } },
      { type: "message_stop" },
    ];
    return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
        { headers: { "content-type": "text/event-stream" } });
  });
}

// A real Overseer whose chat and gadget bind one connection; `verified` says whether its gatekeeper
// verified a Space for it.
async function withWorkspace(verified: boolean, fn: (impl: any) => Promise<void>): Promise<void> {
  let stub = env.TEST_OVERSEER.getByName(`infereval-sites-${++counter}`);
  await runInDurableObject(stub, async (instance: OverseerDurableObject) => {
    let impl = (instance as unknown as { impl: any }).impl;
    impl.ownerId = "owner-user-do";
    impl.users = {
      idFromString: (id: string) => id, idFromName: (name: string) => name,
      get: () => ({ updateTitle: async () => {}, syncWorkspaceOutputs: async () => {}, listGatekeeperVendors: async () => [] }),
    };
    impl.storage.title.put("Sites");
    impl.storage.chatMeta.put({ id: CHAT, title: "Chat", started: new Date(0), lastActive: new Date(0) });
    impl.storage.gatekeepers.put({
      id: SCOPED, resourceTitle: "Board", class: {} as any,
      creationSpec: { type: "gatekeeper", vendorId: "testvendor", resourceUrl: "https://example.com/board", typeUrlPattern: "https://*" },
      ...(verified ? { capture: {
        captureScope: { companyId: COMPANY, spaceId: SPACE },
        connectedBy: { userId: "owner-user-do", accountId: 1 },
      } } : {}),
    });
    impl.storage.chatContext.put({ chatId: CHAT, bindings: { BOARD: SCOPED }, alwaysAvailableCapsuleIds: [] });
    impl.storage.gadgets.put({ type: "gadget", id: GADGET, title: "Widget", created: new Date(0),
      bindingName: "WIDGET", bindings: { BOARD: { target: SCOPED } } });
    await fn(impl);
  });
}

const kinds = (events: { kind: string }[]) => events.map(event => event.kind);

describe("one-shot product helpers", () => {
  it("are each one model epoch, named for the helper, under the chat's Space", () =>
    withWorkspace(true, async impl => {
      stubModel("Order status");
      let { capture, events } = installCapture();
      await impl.generateThreadTitle(CHAT, "What is the status of WO-1042?", CONFIG, OWNER);
      await impl.generateGadgetTitle(CHAT, CONFIG, OWNER);
      await impl.generateBindingName("A board of work orders", new Set(), { config: CONFIG, initiator: OWNER }, CHAT);
      await vi.waitFor(() => expect(events.filter(e => e.kind === "run.terminal")).toHaveLength(3));
      await capture.flush(2000);

      let entrypoints = [...new Set(events.map(e => e.source.entrypoint))].toSorted();
      expect(entrypoints).toEqual(["overseer.helper.binding-name", "overseer.helper.gadget-title", "overseer.helper.thread-title"]);
      for (let entrypoint of entrypoints) {
        let epoch = events.filter(e => e.source.entrypoint === entrypoint);
        expect(kinds(epoch)).toEqual(["catalog.offered", "model.request", "model.response", "run.terminal", "capture.seal"]);
        expect(epoch[0]!.source.central).toMatchObject({ company_id: COMPANY, space_id: SPACE });
        expect(epoch.find(e => e.kind === "model.request")!.payload)
            .toMatchObject({ requested_provider: "anthropic", requested_model: "claude-haiku-4-5" });
        let response = epoch.find(e => e.kind === "model.response")!.payload as any;
        // pi's price: 11 input and 3 output tokens at the catalog's rates, billed.
        expect(response).toMatchObject({ usage_observation: { status: "reported", input_units: 11, output_units: 3 },
          answered_model: "claude-haiku-4-5",
          price: { source: "sdk_estimate", billing: "billed", pricing_signature: "pi-ai/anthropic/claude-haiku-4-5" } });
        expect(response.price.amount_usd).toBeCloseTo((11 * 1 + 3 * 5) / 1e6, 12);
      }
      expect(impl.storage.chatMeta.get(CHAT).title).toBe("Order status");
    }));

  it("record nothing, and still run, when the chat names no verified Space", () =>
    withWorkspace(false, async impl => {
      stubModel("Order status");
      let { capture, events } = installCapture();
      await impl.generateThreadTitle(CHAT, "What is the status of WO-1042?", CONFIG, OWNER);
      await capture.flush(2000);
      expect(events).toEqual([]);
      expect(impl.storage.chatMeta.get(CHAT).title).toBe("Order status");
    }));
});

// A model binding's own session, as LanguageModelGatekeeper starts it, answering every prompt.
const PRICE = { amount_usd: 0.000026, source: "sdk_estimate", billing: "billed", pricing_signature: "pi-ai/anthropic/claude" };
class FakeModelSession extends RpcTarget {
  async run(options: { prompt: string }) { return `answer to ${options.prompt.length} chars`; }
  async runMeasured(options: { prompt: string }) {
    return { text: await this.run(options), completion: {
      usage: { input: 11, output: 3 }, answered: { provider: "anthropic", model: "claude" }, price: PRICE } };
  }
}

describe("an AI model binding", () => {
  const MODEL_BINDING = 910;
  async function bindModel(impl: any) {
    impl.storage.gatekeepers.put({
      id: MODEL_BINDING, resourceTitle: "Claude", class: {} as any,
      creationSpec: { type: "aiModel", modelId: "claude", provider: "anthropic", modelName: CONFIG.model },
    });
    impl.getGatekeeperFacet = () => ({ startSession: async () => new FakeModelSession() });
  }

  it("records each run as a model epoch of its calling gadget's Space", () =>
    withWorkspace(true, async impl => {
      await bindModel(impl);
      let { capture, events } = installCapture();
      using session = await impl.openGatekeeperSession(MODEL_BINDING, impl.getGatekeeperFacet(MODEL_BINDING),
          { from: "gadget", gadgetId: GADGET });
      expect(await session.run({ prompt: "Summarize WO-1042." })).toBe("answer to 18 chars");
      await capture.flush(2000);
      expect(kinds(events)).toEqual(["catalog.offered", "model.request", "model.response", "run.terminal", "capture.seal"]);
      expect(events[0]!.source).toMatchObject({ entrypoint: "gadget.model-binding",
        native: { gadget_id: String(GADGET), connection_id: String(MODEL_BINDING) } });
      expect(JSON.stringify(events[1]!.payload)).toContain("gadget-binding");
      expect(events[1]!.payload).toMatchObject({ requested_model: CONFIG.model });
      expect(events[2]!.payload).toMatchObject({ answered_model: "claude", price: PRICE,
        usage_observation: { status: "reported", input_units: 11, output_units: 3 } });
    }));

  it("records nothing for a gadget with no verified Space, and still answers", () =>
    withWorkspace(false, async impl => {
      await bindModel(impl);
      let { capture, events } = installCapture();
      using session = await impl.openGatekeeperSession(MODEL_BINDING, impl.getGatekeeperFacet(MODEL_BINDING),
          { from: "gadget", gadgetId: GADGET });
      expect(await session.run({ prompt: "Summarize WO-1042." })).toBe("answer to 18 chars");
      await capture.flush(2000);
      expect(events).toEqual([]);
    }));
});

describe("hook firings and workflow runs", () => {
  const OBSERVATION = { title: "Read the board", description: "" };

  it("are one attempt each, with what their code observes and exactly one terminal", () =>
    withWorkspace(true, async impl => {
      impl.storage.boundHooks.put({ id: 5, actionId: 0, gatekeeperId: SCOPED, gadgetId: GADGET, enabled: true,
        controller: {} as any, callback: {} as any, description: {} as any });
      let { capture, events } = installCapture();
      expect(await impl.captureHookFiring(impl.storage.boundHooks.get(5), "onEvent", async () => "fired")).toBe("fired");
      await impl.captureAttempt([GADGET].flatMap(() => [SCOPED]), "overseer.system-run",
          { runId: "run-7", jobId: "7", deliveryId: 7 }, { hook_id: "5", delivery_id: "7" }, async () => {
        await impl.authorizeObservation(SCOPED, OBSERVATION, { from: "systemRun", hookId: 5, deliveryId: 7 });
      });
      await expect(impl.captureAttempt([SCOPED], "overseer.workflow-run", { deliveryId: 8 }, {},
          async () => { throw new Error("The run failed."); })).rejects.toThrow("The run failed.");
      await capture.flush(2000);

      let byEntrypoint = (entrypoint: string) => events.filter(e => e.source.entrypoint === entrypoint);
      expect(byEntrypoint("overseer.hook")[0]!.source.native).toMatchObject({ hook_id: "5", method: "onEvent" });
      expect(kinds(byEntrypoint("overseer.hook"))).toEqual(["native.event", "run.terminal", "capture.seal"]);
      let run = byEntrypoint("overseer.system-run");
      expect(kinds(run)).toEqual(["native.event", "tool.authorized", "run.terminal", "capture.seal"]);
      expect(run[0]!.run_id).toBe("run-7");
      expect(run.find(e => e.kind === "tool.authorized")!.payload).toMatchObject({ name: "testvendor" });
      let failed = byEntrypoint("overseer.workflow-run");
      expect(failed.filter(e => e.kind === "run.terminal").map(e => e.payload)).toEqual([{ status: "failed" }]);
    }));

  it("record nothing when the gadget names no verified Space, and still run", () =>
    withWorkspace(false, async impl => {
      let { capture, events } = installCapture();
      expect(await impl.captureAttempt([SCOPED], "overseer.workflow-run", { deliveryId: 9 }, {},
          async () => "ran")).toBe("ran");
      await capture.flush(2000);
      expect(events).toEqual([]);
    }));
});

describe("an agent's observation", () => {
  const OBSERVATION = { title: "Read the board", description: "" };

  it("is tool.authorized in the agent's open turn, under the call running then", () =>
    withWorkspace(true, async impl => {
      impl.storage.activeAgents.put({ chatId: CHAT, initiatorUserId: "owner-user-do", modelId: "claude",
        initiator: OWNER, callbackInitiated: false });
      let { capture, events } = installCapture();
      let turn = await impl.openTurnCapture(CHAT, [SCOPED]);
      turn.currentCallId = "call-3";
      await impl.authorizeObservation(SCOPED, OBSERVATION, { from: "agent", chatId: CHAT });
      impl.closeTurnCapture(CHAT, "completed");
      await capture.flush(2000);
      let authorized = events.find(e => e.kind === "tool.authorized")!;
      expect(authorized.run_id).toBe(turn.run.runId);
      expect(authorized.correlation).toMatchObject({ parent_call_id: "call-3" });
      expect(authorized.payload).toMatchObject({ name: "testvendor", title: "Read the board" });
    }));

  it("records nothing when the agent's turn is not captured", () =>
    withWorkspace(false, async impl => {
      impl.storage.activeAgents.put({ chatId: CHAT, initiatorUserId: "owner-user-do", modelId: "claude",
        initiator: OWNER, callbackInitiated: false });
      let { capture, events } = installCapture();
      expect(await impl.openTurnCapture(CHAT, [SCOPED])).toBeUndefined();
      await impl.authorizeObservation(SCOPED, OBSERVATION, { from: "agent", chatId: CHAT });
      await capture.flush(2000);
      expect(events).toEqual([]);
    }));
});

describe("an outside client's call through a gadget", () => {
  const relayed = (runId: string, callId: string) => ({ title: "InferCRM deals.byId d1", description: "", origin: { runId, callId } });
  const authorized = async (events: any[], count: number) => {
    await vi.waitFor(() => expect(events.filter(e => e.kind === "tool.authorized")).toHaveLength(count));
    return events.filter(e => e.kind === "tool.authorized");
  };

  it("is a run of its own under the gatekeeper's verified scope, joined by the relayed labels", () =>
    withWorkspace(true, async impl => {
      let { events } = installCapture();
      await impl.authorizeObservation(SCOPED, relayed("agent-run-1", "call-1"), { from: "gadget", gadgetId: GADGET });
      let [event] = await authorized(events, 1);
      expect(event.source.entrypoint).toBe("overseer.gadget_client");
      expect(event.run_id).not.toBe("agent-run-1");
      expect(event.correlation).toMatchObject({ origin_run_id: "agent-run-1", origin_call_id: "call-1" });
      expect(event.payload).toMatchObject({ name: "testvendor", title: "InferCRM deals.byId d1" });
      await vi.waitFor(() => expect(kinds(events.filter(e => e.run_id === event.run_id)))
          .toEqual(["tool.authorized", "run.terminal", "capture.seal"]));
    }));

  it("gives two concurrent clients separate runs", () =>
    withWorkspace(true, async impl => {
      let { events } = installCapture();
      await Promise.all([
        impl.authorizeObservation(SCOPED, relayed("agent-run-a", "call-a"), { from: "gadget", gadgetId: GADGET }),
        impl.authorizeObservation(SCOPED, relayed("agent-run-b", "call-b"), { from: "gadget", gadgetId: GADGET }),
      ]);
      let both = await authorized(events, 2);
      expect(new Set(both.map(e => e.run_id)).size).toBe(2);
      expect(both.map(e => e.correlation.origin_call_id).toSorted()).toEqual(["call-a", "call-b"]);
    }));

  it("can't gain a scope or a policy from its labels", () =>
    withWorkspace(false, async impl => {
      let { capture, events } = installCapture();
      // Another run's ids, through a gatekeeper that verified no Space: nothing is recorded.
      await impl.authorizeObservation(SCOPED, relayed("run-7", "call-3"), { from: "gadget", gadgetId: GADGET });
      await capture.flush(2000);
      expect(events).toEqual([]);
    }));

  it("records nothing for malformed labels, or for a call that is part of a run", () =>
    withWorkspace(true, async impl => {
      let { capture, events } = installCapture();
      await impl.authorizeObservation(SCOPED, relayed("x".repeat(200), "call-1"), { from: "gadget", gadgetId: GADGET });
      await impl.authorizeObservation(SCOPED, relayed("run 1", "call-1"), { from: "gadget", gadgetId: GADGET });
      await impl.authorizeObservation(SCOPED, relayed("agent-run-1", "call-1"),
          { from: "gadget", gadgetId: GADGET, run: { hookId: 5, deliveryId: 77 } });
      await capture.flush(2000);
      expect(events).toEqual([]);
    }));
});

describe("an Operate console command", () => {
  it("records its approval in a run of the console's workspace, linked to the agent's turn and call", () =>
    withWorkspace(true, async impl => {
      impl.getGatekeeperFacet = () => ({ applyAction: async () => {} });
      let { capture, events } = installCapture();
      await impl.submitAction(SCOPED, 1, { title: "Move WO-1042", description: "", implementsRevert: false }, {
        from: "operateAgent", userId: "person-user-do", profileId: "person", sessionWorkspaceId: "session-ws",
        captureOrigin: { runId: "turn-9", callId: "call-9" },
      });
      await vi.waitFor(() => expect(events.some(e => e.kind === "approval.requested")).toBe(true));
      let requested = events.find(e => e.kind === "approval.requested")!;
      expect(requested.source.entrypoint).toBe("overseer.console.command");
      expect(requested.correlation).toMatchObject({ origin_run_id: "turn-9", origin_call_id: "call-9" });

      let record = [...impl.storage.actions.list()].find((r: any) => r.type === "action" && r.action === 1);
      await impl.applyPendingAction(record, OWNER, false);
      await vi.waitFor(() => expect(events.some(e => e.kind === "action.committed")).toBe(true));
      await capture.flush(2000);
      let decided = events.find(e => e.kind === "approval.decided")!;
      expect(decided.run_id).toBe(requested.run_id);
      expect(decided.payload).toMatchObject({ decided_by: { kind: "principal" } });
    }));
});
