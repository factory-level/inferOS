// InferEval's local runs of the Workshop's agent. InferEval (inferops `scripts/infereval-local.ts`)
// hands out authored cases over loopback; each runs here through the real agent turn (runAgent with a
// real Overseer as its hooks) on a gadget with real files, with pi's faux model scripting the steps,
// and goes back as its operational evidence plus the first request exactly as the model received it.
// Capture records only that request's size, and a replay needs its text.
//
// With no broker, one built-in case runs instead, so the suite checks what InferEval relies on.
// Synthetic fixtures only; no real model, provider or deployment is involved.

import { afterEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { createCapture, staticPolicy } from "@inferlab/infereval-capture";
import { conformanceCollector } from "@inferlab/infereval-capture/conformance";
import type { AiChatAuthorInfo } from "@gadgets/workshop-shared/api";
import type { OverseerDurableObject } from "../src/overseer.js";
import { runAgent } from "../src/agent";
import { CAPTURE_APP, CAPTURE_RUNTIME, setWorkshopCaptureForTests } from "../src/infereval-capture";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
  }
}
// InferEval's broker, from the INFEREVAL_BROKER variable (vitest.config.ts); empty in a suite run.
const BROKER = (env as unknown as { INFEREVAL_BROKER?: string }).INFEREVAL_BROKER ?? "";

type Job = {
  id: string;
  runId: string;
  scope: { tenantId: string; spaceId: string; principalId: string };
  question: string;
  gadget: { title: string; binding: string };
  files: Record<string, string>;
  call: { id: string; name: string; input: Record<string, unknown> };
  answer: string;
};

const INITIATOR = "infereval-user-do";
const PERSON: AiChatAuthorInfo = { type: "user", id: "person@example.com", name: "Person" };
const AGENT: AiChatAuthorInfo = { type: "agent", id: "scripted-primary", name: "Scripted" };
const CHAT = 1;
const CONNECTION = 900;
let counter = 0;

afterEach(() => setWorkshopCaptureForTests(undefined));

const textOf = (content: unknown): string => typeof content === "string" ? content
    : Array.isArray(content) ? content.map(part => part?.text ?? "").join("") : "";

async function runJob(job: Job) {
  let { collector, events } = conformanceCollector({
    app: CAPTURE_APP, company_id: job.scope.tenantId, space_id: job.scope.spaceId });
  let capture = createCapture({ app: CAPTURE_APP, runtime: CAPTURE_RUNTIME, collector,
    policy: staticPolicy({ revision: "infereval-local", apps: { [CAPTURE_APP]: "filtered" } }) });
  setWorkshopCaptureForTests(capture);
  let faux = createFauxCore({ models: [{ id: "scripted-primary" }] });
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall(job.call.name, job.call.input as any, { id: job.call.id }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxText(job.answer)),
  ]);
  let requests: any[] = [];
  let stream: typeof faux.stream = (model, context, options) => {
    requests.push(JSON.parse(JSON.stringify(context)));
    return faux.stream(model, context, options);
  };
  let stub = env.TEST_OVERSEER.getByName(`infereval-worker-${++counter}`);
  await runInDurableObject(stub, async (instance: OverseerDurableObject) => {
    let impl = (instance as unknown as { impl: any }).impl;
    impl.ownerId = INITIATOR;
    impl.users = {
      idFromString: (id: string) => id, idFromName: (name: string) => name, newUniqueId: () => "unique",
      get: () => ({ whoami: async () => PERSON, listGatekeeperVendors: async () => [],
        setGadgetLastActive: async () => {}, updateTitle: async () => {}, syncWorkspaceOutputs: async () => {} }),
    };
    impl.storage.title.put("Workspace");
    let commit = await impl.gitStore.writeFilesAsCommit(new Map(Object.entries(job.files)), {
      parents: [], author: { name: "Person", email: "person@example.com" }, message: "synthetic",
      timestamp: new Date(1_700_000_000_000) });
    let gadget = impl.createGadget(job.gadget.title, job.gadget.binding, undefined, undefined, commit);
    impl.storage.gatekeepers.put({
      id: CONNECTION, class: impl.ctx.exports.AgentSpawnerGatekeeper({ props: {} }),
      resourceTitle: "InferOps board", resourceUrl: "inferops://example.ops/project/board/B0",
      capture: {
        captureScope: { companyId: job.scope.tenantId, spaceId: job.scope.spaceId, principalId: job.scope.principalId },
        connectedBy: { userId: INITIATOR, accountId: 1 },
      },
    });
    impl.storage.chatMeta.put({ id: CHAT, title: "Chat", started: new Date(0), lastActive: new Date(0) });
    impl.storage.chatContext.put({ chatId: CHAT,
      bindings: { BOARD: CONNECTION, [job.gadget.binding]: gadget.id }, alwaysAvailableCapsuleIds: [] });
    impl.storage.activeAgents.put({ chatId: CHAT, initiatorUserId: INITIATOR, modelId: "scripted-primary",
      initiator: PERSON, callbackInitiated: false, captureRunId: job.runId });
    impl.storage.chats.put({ chatId: CHAT, sequence: impl.nextChatSequence(CHAT), timestamp: new Date(60_000),
      author: PERSON, type: "message", message: job.question });
    await runAgent(impl, { model: faux.getModel(), stream }, CHAT, AGENT, AbortSignal.timeout(30_000), PERSON,
        { provider: "cloudflare", model: "scripted-primary", apiToken: "" } as any);
  });
  if (!await capture.flush(5000)) throw new Error("The evidence was not flushed.");
  let first = requests[0];
  if (!first) throw new Error("The agent never asked the model.");
  let system = first.messages.filter((message: any) => message.role === "system");
  let reply = requests.length === 2 ? job.answer : "";
  return {
    id: job.id, events, reply, modelCalls: requests.length,
    request: {
      system: [first.systemPrompt, ...system.map((message: any) => textOf(message.content))].filter(Boolean).join("\n\n"),
      messages: first.messages.filter((message: any) => message.role !== "system")
          .map((message: any) => ({ role: message.role, content: textOf(message.content) })),
      tools: [...(first.tools ?? []), ...system.flatMap((message: any) => message.toolsAdded ?? [])]
          .map((tool: any) => ({ name: tool.name, description: tool.description, schema: tool.parameters })),
    },
  };
}

async function serve(broker: string) {
  if (new URL(broker).hostname !== "127.0.0.1") throw new Error("The broker must be on loopback.");
  for (;;) {
    let next = await fetch(`${broker}/next`);
    if (next.status === 410) return;
    if (next.status === 204) continue;
    if (!next.ok) throw new Error(`The broker answered ${next.status}.`);
    let job = await next.json() as Job;
    let result = await runJob(job).catch((error: unknown) =>
      ({ id: job.id, error: error instanceof Error ? error.stack ?? error.message : String(error) }));
    await (await fetch(`${broker}/result`, { method: "POST", body: JSON.stringify(result) })).text();
  }
}

describe("InferEval's local worker", () => {
  it.runIf(BROKER)("runs the cases InferEval hands out", () => serve(BROKER), 600_000);

  it.skipIf(BROKER)("returns a case's evidence with the request the model received", async () => {
    let result = await runJob({
      id: "one", runId: "run-one", scope: { tenantId: "company-worker", spaceId: "space-worker", principalId: "person" },
      question: "In boards/one.json, how many rows are shown?", gadget: { title: "Boards", binding: "BOARDS" },
      files: { "boards/one.json": "{\"rows\": 12}\n" }, answer: "It shows 12 rows.",
      call: { id: "call-one", name: "readFile", input: { workpiece: "BOARDS", filename: "boards/one.json" } },
    });
    expect(result.modelCalls).toBe(2);
    expect(result.request.system).toContain("boards/one.json");
    expect(result.request.messages.at(-1)).toMatchObject({ role: "user", content: expect.stringContaining("how many rows") });
    expect(result.request.tools.map(tool => tool.name)).toContain("readFile");
    let kinds = result.events.map(event => event.kind);
    expect(kinds.filter(kind => kind === "tool.requested" || kind === "tool.result")).toEqual(["tool.requested", "tool.result"]);
    expect(kinds.slice(-2)).toEqual(["run.terminal", "capture.seal"]);
    expect(JSON.stringify(result.events.find(event => event.kind === "tool.result")!.payload)).toContain("12");
  });
});
