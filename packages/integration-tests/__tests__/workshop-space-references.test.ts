// InferOps' one-Space search says in its own answer that other Spaces were not searched
// (inferops#3243, ADR 0053 D6). An agent here never reads that answer directly: it reads what its
// executeCode run logs, after the gatekeeper has reshaped the MCP result. So this checks the text
// the model is sent, for a page, the page after it and an empty answer.
//
// InferOps is a stand-in that answers in the shape its MCP server does: one JSON text block and no
// `structuredContent`. What a model then tells the person is not something a test here can show.

import { afterAll, beforeAll, expect, it } from "vitest";
import { startHarness, type Harness } from "../src/harness.js";
import { SCRIPTED_MODEL_ID, scriptedModelRouter } from "../src/mock-model.js";
import { NetworkInterceptor, type Handler } from "../src/network-interceptor.js";
import { connect, waitFor, waitForIdleChat } from "../src/rpc-client.js";
import {
  ADDRESS, FakeInferOps, ORIGIN, WS, connectOperations, operationsGatekeeper, patchWorkshop,
  signInGatekeeper, signInOwner,
} from "./inferlab-fake.js";

const TOOL = "knowledge_space_references_to";
const NOTICE = "This search covers only the current Space. Other Spaces were not searched.";
const DESCRIPTION =
  "List readable wiki pages and sections linking to a record in this Space only. " +
  "Include the scopeNotice in your answer even when the result is empty.";
const UNLINKED = ADDRESS.replace(/.$/, "f");

const page = (title: string) => ({
  space: { id: WS, slug: "operations", name: "Operations" }, sourceKind: "document", title,
  page: { title, ref: `inferops://acme.operations/knowledge/document/${title.length}` },
});
const answer = (items: unknown[], nextCursor: string | null) =>
  JSON.stringify({ scopeNotice: NOTICE, items, nextCursor });
/** What InferOps answers, by address and cursor. */
const FIRST = answer(
  [page("Handover \u2013 \u201cnorth\u201d gate"), page("Permit <b>`x`</b>")], "next");
const LAST = answer([page("Snags")], null);
const EMPTY = answer([], null);

const inferops = new FakeInferOps();
const models = scriptedModelRouter();
const calls: { space: string | null; arguments: unknown }[] = [];
const mcp: Handler = async (url, method, headers, request) => {
  const authorized = await inferops.handler(url, method, headers, request);
  if (url.origin !== ORIGIN || url.pathname !== "/mcp" || authorized?.status !== 404) {
    return authorized;
  }
  if (method === "DELETE") return new Response(null, { status: 200 });
  const rpc = await request.json() as {
    id?: string; method: string; params?: { arguments: { address: string; cursor?: string } };
  };
  if (rpc.method.startsWith("notifications/")) return new Response(null, { status: 202 });
  const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: rpc.id, result });
  if (rpc.method === "initialize") {
    return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} },
      serverInfo: { name: "inferlab", version: "test" } });
  }
  if (rpc.method === "tools/list") {
    return reply({ tools: [{ name: TOOL, description: DESCRIPTION, inputSchema: { type: "object" },
      annotations: { readOnlyHint: true } }] });
  }
  if (rpc.method !== "tools/call") throw new Error(`Unexpected MCP method: ${rpc.method}`);
  const args = rpc.params!.arguments;
  calls.push({ space: headers.get("x-workspace-id"), arguments: args });
  const text = args.address !== ADDRESS ? EMPTY : args.cursor ? LAST : FIRST;
  return reply({ content: [{ type: "text", text }], isError: false });
};

const network = new NetworkInterceptor({ handlers: [models.handler, mcp] });
let harness: Harness;

beforeAll(async () => {
  network.install();
  const operations = operationsGatekeeper();
  const original = operations.patch;
  operations.patch = config => {
    original?.(config);
    config.vars = { ...config.vars, INFERLAB_MCP_URL: `${ORIGIN}/mcp` };
  };
  harness = await startHarness({
    gatekeepers: [signInGatekeeper(), operations], enableGadgetExecution: true, patchWorkshop,
  });
}, 300_000);

afterAll(async () => {
  try {
    await harness?.server.close();
    expect(network.getUnmockedCalls()).toEqual([]);
  } finally { network.uninstall(); }
});

/** A step in which the agent logs `value`. */
const log = (id: string, value: string) => ({ toolCall: { id, name: "executeCode", arguments: {
  code: `export default async function(self, env) { console.log(${value}); }`,
} } });

/** What `request` gave the model as the result of tool call `id`. */
function toolResult(request: unknown, id: string): unknown {
  const { messages } = request as { messages: { tool_call_id?: string; content: unknown }[] };
  return messages.find(message => message.tool_call_id === id)?.content;
}

it("sends the model the one-Space notice unchanged, on every page and with no match", async () => {
  using pub = connect(harness.url);
  using api = await signInOwner(harness, pub);
  const account = await connectOperations(harness, api);
  using ws = await api.newWorkspace({ spaceId: WS });
  using connection = await ws.newGatekeeper(account.id, "inferlab-mcp://acme.operations/");
  if (!connection) throw new Error("No InferLab MCP connection");

  const first = { address: ADDRESS, limit: 2 };
  const last = { ...first, cursor: "next" };
  const empty = { address: UNLINKED };
  const model = models.script([
    { toolCall: { id: "describe", name: "describeBinding", arguments: { name: "INFERLAB" } } },
    log("first", `(await env.INFERLAB.knowledgeSpaceReferencesTo(${JSON.stringify(first)})).text`),
    log("last", `(await env.INFERLAB.callTool("${TOOL}", ${JSON.stringify(last)})).text`),
    log("empty", `(await env.INFERLAB.callTool("${TOOL}", ${JSON.stringify(empty)})).text`),
    log("whole", `await env.INFERLAB.callTool("${TOOL}", ${JSON.stringify(empty)})`),
    { text: "Nothing else in this Space." },
    { text: "Still nothing." },
  ]);
  await api.addModel(model.userModel.profile, model.userModel.config);
  const chatId = await ws.newChat("Which pages mention it? Use [0].", SCRIPTED_MODEL_ID, [{
    position: 28, length: 3, gatekeeperId: await connection.getId(),
    description: await connection.describe(), vendorId: "inferlabops",
  }]);
  await waitFor("the searches", async () => model.requests.length === 6 || null);
  await waitForIdleChat(ws, chatId);
  // The next turn is built from the saved chat, so it covers what was stored as well.
  await ws.sendChatMessage(chatId, "Are you sure?", SCRIPTED_MODEL_ID);
  await waitFor("the next turn", async () => model.requests.length === 7 || null);
  await waitForIdleChat(ws, chatId);

  for (const request of model.requests.slice(5)) {
    expect(toolResult(request, "describe")).toContain("Include the scopeNotice in your answer");
    expect(toolResult(request, "first")).toBe(FIRST);
    expect(toolResult(request, "last")).toBe(LAST);
    expect(toolResult(request, "empty")).toBe(EMPTY);
    expect(JSON.parse(toolResult(request, "whole") as string)).toEqual({
      status: "ok", content: [{ type: "text", text: EMPTY }], text: EMPTY, isError: false,
    });
  }
  // One Space throughout, and a read never waits for an approval.
  expect(calls).toEqual([first, last, empty, empty].map(args => ({ space: WS, arguments: args })));
  expect((await ws.listActions({ filter: "pending" })).entries).toEqual([]);
  expect(model.remainingSteps()).toBe(0);
});
