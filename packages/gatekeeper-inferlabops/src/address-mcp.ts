// Stateless Streamable HTTP server for the two scoped CRM reads. Identity comes from the
// authenticated server mount. A JSON-RPC id correlates a response, it never conveys authority.
import { MAX_RESPONSE_BYTES, readBytesCapped, ResponseTooLargeError } from "@gadgets/gatekeeper-kit/response-body";
import { MCP_PROTOCOL_VERSION, type McpTool } from "@gadgets/mcp-shared/client";
import { type AddressContext, isObject, reference, sequence } from "./address-catalog";
import type { AddressResult } from "./address-policy";

export type AddressMcp = {
  list(): Promise<McpTool[]>;
  call(name: string, input: Record<string, unknown>): Promise<AddressResult<unknown>>;
};

const noStore = { "cache-control": "no-store" };
const empty = (status: number) => new Response(null, { status, headers: noStore });
const reply = (value: unknown) => Response.json(value, { headers: noStore });
const error = (id: unknown, code: number, message: string) => reply({ jsonrpc: "2.0", id, error: { code, message } });

/** Freeze the JSON projection before recording success. The MCP response includes both text
 * and structured content, with up to two bytes of escaped text per byte of JSON. */
export function wireValue(value: unknown, mcp: boolean): unknown {
  const raw = JSON.stringify(value);
  const limit = (MAX_RESPONSE_BYTES - 4096) / (mcp ? 3 : 1);
  if (!raw || raw.length > limit || new TextEncoder().encode(raw).length > limit) {
    throw new Error("Invalid address response.");
  }
  return JSON.parse(raw);
}

export async function requestBody(request: Request, ctx: AddressContext): Promise<Response | { data: unknown }> {
  if (request.method !== "POST") return empty(405);
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    return empty(415);
  }
  for (const header of ["x-workspace-id", "x-space-id"]) {
    if (request.headers.has(header) && request.headers.get(header) !== ctx.spaceId) return empty(403);
  }
  try {
    const bytes = await readBytesCapped(request, 1024 * 1024);
    return { data: JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes)) };
  } catch (cause) {
    return empty(cause instanceof ResponseTooLargeError ? 413 : 400);
  }
}

export function validToolInput(name: string, input: unknown): boolean {
  if (!isObject(input) || !reference(input.locationId) || !reference(input.visitId)) return false;
  const keys = Object.keys(input);
  if (name === "crm_company_get") return keys.length === 2;
  return name === "crm_contact_get" && keys.length === 3 && sequence(input.relationshipRevision);
}

export async function handleAddressMcp(ctx: AddressContext, request: Request, mcp: AddressMcp): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== "/mcp" || url.search) return empty(404);
  const version = request.headers.get("mcp-protocol-version");
  if (version !== null && version !== MCP_PROTOCOL_VERSION) return empty(400);
  const body = await requestBody(request, ctx);
  if (body instanceof Response) return body;
  const msg = body.data;
  if (!isObject(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return error(null, -32600, "Invalid request");
  }
  const { id, method, params } = msg;
  if (method === "notifications/initialized" && id === undefined) return empty(202);
  if (!(typeof id === "string" && id.length <= 256) && !Number.isSafeInteger(id)) {
    return error(null, -32600, "Invalid request");
  }
  const success = (result: unknown) => reply({ jsonrpc: "2.0", id, result });
  switch (method) {
    case "initialize":
      if (!isObject(params) || typeof params.protocolVersion !== "string") return error(id, -32602, "Invalid params");
      return success({
        protocolVersion: MCP_PROTOCOL_VERSION, capabilities: { tools: {} },
        serverInfo: { name: "inferlabops-address", version: "1.0.0" },
      });
    case "ping": return success({});
    case "tools/list": return success({ tools: await mcp.list() });
    case "tools/call": {
      if (!isObject(params) || typeof params.name !== "string" || !isObject(params.arguments)) {
        return error(id, -32602, "Invalid params");
      }
      const result = await mcp.call(params.name, params.arguments);
      if (!result.ok) {
        return success({ isError: true, content: [{ type: "text", text: result.error ? "Read failed" : "Read denied" }] });
      }
      // The caller receives only its own authorized value. Keep the full decision at the server.
      const structuredContent = { value: result.value, decisionId: result.receipt.decisionId };
      return success({ content: [{ type: "text", text: JSON.stringify(structuredContent) }], structuredContent });
    }
    default: return error(id, -32601, "Method not found");
  }
}

/** Same request parser, tool resolution and result framing as the HTTP mount, without a bearer hop. */
export async function invokeAddressMcp(
  ctx: AddressContext, tool: string, input: unknown, mcp: AddressMcp,
): Promise<AddressResult<unknown>> {
  const id = crypto.randomUUID();
  let decision: AddressResult<unknown> | undefined;
  const response = await handleAddressMcp(ctx, new Request("http://localhost/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", "mcp-protocol-version": MCP_PROTOCOL_VERSION },
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: tool, arguments: input } }),
  }), {
    list: mcp.list,
    async call(name, args) { decision = await mcp.call(name, args); return decision; },
  });
  if (!response.ok || !decision) throw new Error("MCP dispatch failed.");
  const frame: unknown = await response.json();
  if (!isObject(frame) || frame.jsonrpc !== "2.0" || frame.id !== id || !isObject(frame.result)) {
    throw new Error("Invalid MCP response.");
  }
  if (!decision.ok && frame.result.isError === true) return decision;
  const content = frame.result.structuredContent;
  if (!decision.ok || !isObject(content) || content.decisionId !== decision.receipt.decisionId
      || !Object.hasOwn(content, "value")) throw new Error("MCP response does not match the decision.");
  return { ok: true, value: content.value, receipt: decision.receipt };
}
