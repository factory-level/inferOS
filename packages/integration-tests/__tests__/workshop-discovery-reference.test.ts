import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { loadAllChatHistory } from "../src/agent-session.js";
import { startHarness, type Harness } from "../src/harness.js";
import { SCRIPTED_MODEL_ID, scriptedModelRouter } from "../src/mock-model.js";
import { NetworkInterceptor, type Handler } from "../src/network-interceptor.js";
import { connect, waitFor, waitForIdleChat } from "../src/rpc-client.js";
import {
  FakeInferOps, ORIGIN, WS, OWNER, connectOperations, operationsGatekeeper, patchWorkshop,
  signInGatekeeper, signInOwner,
} from "./inferlab-fake.js";

const connectedOrigin = process.env.INFEROS_DISCOVERY_CENTRAL_ORIGIN;
const connectedQuery = process.env.INFEROS_DISCOVERY_CENTRAL_QUERY;
if (connectedOrigin && new URL(connectedOrigin).hostname !== "127.0.0.1")
  throw new Error("Connected discovery fixture must use loopback");
const entry = "00000000-0000-4000-8000-00000000d001";
const answer = {
  mode: "keyword_fallback", reason: "not_configured", partial: false, k: 10, preview: false,
  availability: [{ source: "discovery.entry", status: "keyword_only", reason: "not_configured" }],
  hits: [{
    key: `discovery.entry:${entry}`, kind: "app", source: "discovery.entry", origin: "inferos",
    title: "Export project report", excerpt: "Export a selected project's report as CSV.",
    reasons: ["lexical"], rank: 1, related: [],
    target: { type: "discovery_entry", id: entry, revision: 1 },
  }],
};
const fence = "```discovery\n" + JSON.stringify(answer) + "\n```";
const inferops = new FakeInferOps();
const models = scriptedModelRouter();
const calls: { name: string; arguments: unknown }[] = [];
const central: Handler = async (url, method, headers, request) => {
  const authorized = await inferops.handler(url, method, headers, request);
  if (url.origin !== ORIGIN || url.pathname !== "/mcp" || authorized?.status !== 404)
    return authorized;
  if (method === "DELETE") return new Response(null, { status: 200 });
  const rpc = await request.json() as { id?: string; method: string; params?: { name: string; arguments: unknown } };
  if (rpc.method.startsWith("notifications/")) return new Response(null, { status: 202 });
  let result: unknown;
  if (rpc.method === "initialize") result = {
    protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "inferlab", version: "test" },
  };
  else if (rpc.method === "tools/list") result = { tools: [
    { name: "search_discovery", description: "Find apps and widget references", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
    { name: "run_report", description: "Export a report", inputSchema: { type: "object" } },
  ] };
  else if (rpc.method === "tools/call" && rpc.params) {
    calls.push(rpc.params);
    if (connectedOrigin && rpc.params.name === "search_discovery" &&
        (rpc.params.arguments as { query?: string }).query === connectedQuery) {
      const response = await fetch(`${connectedOrigin}/__fixture/discovery-mcp`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(rpc.params.arguments),
      });
      if (!response.ok) throw new Error(`Connected MCP failed: ${response.status}`);
      const actual = await response.json() as { result?: unknown; error?: unknown };
      if (!actual.result || actual.error) throw new Error("Connected MCP returned an error");
      return Response.json({ jsonrpc: "2.0", id: rpc.id, result: actual.result });
    }
    const value = rpc.params.name === "search_discovery" ? answer : { exported: true };
    result = { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value };
  } else throw new Error(`Unexpected fixture MCP method: ${rpc.method}`);
  return Response.json({ jsonrpc: "2.0", id: rpc.id, result });
};
const network = new NetworkInterceptor({ handlers: [models.handler, central] });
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
    gatekeepers: [signInGatekeeper(), operations], enableGadgetExecution: true,
    patchWorkshop: config => {
      patchWorkshop(config);
      config.vars = { ...config.vars, INFERLAB_APPS: JSON.stringify({ name: "Acme", pod: {
        inferlab: ORIGIN, inferos: "https://workshop.test", ...(connectedOrigin ? { work: connectedOrigin } : {}),
      } }) };
    },
  });
}, 300_000);
afterAll(async () => {
  try {
    await harness?.server.close();
    expect(network.getUnmockedCalls()).toEqual([]);
  } finally { network.uninstall(); }
});

it("persists a discovery reference without execution and holds a later exact program call for native approval", async () => {
  using pub = connect(harness.url);
  let browserToken = "";
  using api = await signInOwner(harness, pub, token => { browserToken = token; });
  await api.completeOnboarding();
  const account = await connectOperations(harness, api);
  using ws = await api.newWorkspace({ spaceId: WS });
  using connection = await ws.newGatekeeper(account.id, "inferlab-mcp://acme.operations/");
  if (!connection) throw new Error("No InferLab MCP connection");
  const description = await connection.describe();
  const binding = JSON.stringify("INFERLAB");
  const model = models.script([
    { toolCall: { id: "discover", name: "executeCode", arguments: {
      code: `export default async function(self, env) { console.log(JSON.stringify(await env[${binding}].callTool("search_discovery", {query:"export report",host:"inferos"}))); }`,
    } } },
    { text: fence },
    { toolCall: { id: "run", name: "executeCode", arguments: {
      code: `export default async function(self, env) { console.log(await env[${binding}].callTool("run_report", {programId:"${entry}",format:"csv"})); }`,
    } } },
    { text: "The approved export completed." },
  ]);
  await api.addModel(model.userModel.profile, model.userModel.config);
  const chatId = await ws.newChat("Find a report program using [0].", SCRIPTED_MODEL_ID, [{
    position: 28, length: 3, gatekeeperId: await connection.getId(), description, vendorId: "inferlabops",
  }]);
  await waitFor("discovery answer", async () => model.requests.length === 2 || null);
  await waitForIdleChat(ws, chatId);
  const history = await loadAllChatHistory(before => ws.getChatHistory(chatId, before));
  const saved = history.find(message => message.type === "message" && message.message === fence);
  expect(saved?.author.type).toBe("agent");
  expect(saved?.type === "message" && JSON.parse(saved.message.slice(13, -4))).toEqual(answer);
  expect(calls).toEqual([{ name: "search_discovery", arguments: { query: "export report", host: "inferos" } }]);
  expect((await ws.listActions({ filter: "pending" })).entries).toEqual([]);

  await ws.sendChatMessage(chatId, "Run that report as CSV.", SCRIPTED_MODEL_ID);
  const action = await waitFor("native approval", async () => (await ws.listActions({ filter: "pending" })).entries[0] ?? null);
  expect(calls.filter(call => call.name === "run_report")).toEqual([]);
  if (process.env.INFEROS_DISCOVERY_CHAT_BROWSER === "1") {
    const browser = spawn(process.execPath, [fileURLToPath(new URL("../fixtures/discovery-chat-browser.mjs", import.meta.url).href)], {
      stdio: ["pipe", "inherit", "inherit"],
    });
    browser.stdin.end(JSON.stringify({ token: browserToken, backend: harness.url,
      workspaceId: (await ws.getMetadata()).id, chatId, spaceId: WS, owner: OWNER,
      centralOrigin: ORIGIN, entry }));
    const code = await new Promise<number | null>((resolve, reject) => {
      browser.on("error", reject);
      browser.on("exit", resolve);
    });
    expect(code).toBe(0);
  } else await ws.approveAction(action.id);
  await waitFor("approved report", async () => calls.some(call => call.name === "run_report") || null);
  await waitForIdleChat(ws, chatId);
  expect(calls.filter(call => call.name === "run_report")).toEqual([{ name: "run_report", arguments: { programId: entry, format: "csv" } }]);
  expect((await ws.listActions({ filter: "pending" })).entries).toEqual([]);
  expect(model.remainingSteps()).toBe(0);
});


it.skipIf(!connectedOrigin)("opens a centrally retrieved widget from saved native chat and selects its live record", async () => {
  const response = await fetch(`${connectedOrigin}/knowledge/discovery-search?${new URLSearchParams({ query: connectedQuery!, host: "inferos" })}`);
  expect(response.status).toBe(200);
  const actual = await response.json() as { hits: { title: string; target: { id: string } }[] };
  const widget = actual.hits.find(hit => hit.target.id === "project/board-summary");
  expect(widget).toBeDefined();
  const message = "```discovery\n" + JSON.stringify(actual) + "\n```";
  using pub = connect(harness.url);
  let token = "";
  using api = await signInOwner(harness, pub, value => { token = value; });
  await api.completeOnboarding();
  const account = await connectOperations(harness, api);
  using ws = await api.newWorkspace({ spaceId: WS });
  using connection = await ws.newGatekeeper(account.id, "inferlab-mcp://acme.operations/");
  if (!connection) throw new Error("No connected MCP binding");
  const description = await connection.describe();
  const model = models.script([
    { toolCall: { id: "connected-discovery", name: "executeCode", arguments: {
      code: `export default async function(self, env) { console.log(JSON.stringify(await env.INFERLAB.callTool("search_discovery", ${JSON.stringify({ query: connectedQuery, host: "inferos" })}))); }`,
    } } },
    { text: message },
  ]);
  await api.addModel(model.userModel.profile, model.userModel.config);
  const chatId = await ws.newChat("Find a report program using [0].", SCRIPTED_MODEL_ID, [{
    position: 28, length: 3, gatekeeperId: await connection.getId(), description, vendorId: "inferlabops",
  }]);
  await waitFor("connected discovery", async () => model.requests.length === 2 || null);
  await waitForIdleChat(ws, chatId);
  const history = await loadAllChatHistory(before => ws.getChatHistory(chatId, before));
  expect(history.some(row => row.type === "message" && row.message === message)).toBe(true);
  const tool = history.flatMap(row => row.type === "message" ? row.toolCalls ?? [] : []).find(call => call.toolCallId === "connected-discovery");
  if (tool?.toolName !== "executeCode") throw new Error("Native discovery call was not saved");
  expect(tool.output).toContain("project/board-summary");
  expect(tool.output).not.toContain("Uncaught exception");
  const browser = spawn(process.execPath, [fileURLToPath(new URL("../fixtures/discovery-chat-browser.mjs", import.meta.url).href)], { stdio: ["pipe", "inherit", "inherit"] });
  browser.stdin.end(JSON.stringify({ token, backend: harness.url, workspaceId: (await ws.getMetadata()).id,
    chatId, spaceId: WS, owner: OWNER, centralOrigin: ORIGIN, connectedOrigin, widgetTitle: widget!.title }));
  expect(await new Promise<number | null>((resolve, reject) => { browser.on("error", reject); browser.on("exit", resolve); })).toBe(0);
  expect((await ws.listActions({ filter: "pending" })).entries).toEqual([]);
  expect(model.remainingSteps()).toBe(0);
});
