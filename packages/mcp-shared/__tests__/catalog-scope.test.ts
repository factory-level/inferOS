import { beforeEach, expect, it, vi } from "vitest";

import type { McpTool } from "../src/client.js";

const fetchTools = vi.fn();
vi.mock("../src/connection.js", () => ({ fetchTools }));

const { scopedCatalog } = await import("../src/catalog.js");

const log = { debug() {}, info() {}, warn() {}, error() {}, with() { return this; } };

/** A server whose unrelated tools alone would fill the byte budget before the granted ones. */
const server: McpTool[] = [
  ...Array.from({ length: 150 }, (_, i) => ({ name: `ops_tool_${i}` })),
  { name: "crm_company_get", annotations: { readOnlyHint: true } },
  { name: "crm_deal_get", annotations: { readOnlyHint: true } },
  { name: "portal_list_servers" },
];

function request(scope: { tools?: string[]; serverId?: string }) {
  const kv = new Map<string, unknown>();
  return {
    store: {
      get: <T>(key: string) => kv.get(key) as T | undefined,
      put: <T>(key: string, value: T) => void kv.set(key, value),
    },
    log: log as never,
    env: {} as never,
    account: {} as never,
    endpoint: "https://mcp.example.test/mcp",
    scope,
    trust: "byo" as const,
  };
}

beforeEach(() => {
  fetchTools.mockReset();
  // Like the real client: the include filter runs first, then a cut that a large catalog hits.
  fetchTools.mockImplementation(async (_env, _account, _endpoint, include?: (t: McpTool) => boolean) => {
    const matching = include ? server.filter(include) : server;
    return { tools: matching.slice(0, 100), truncated: matching.length > 100 };
  });
});

it("fetches a tool-list grant's own tools before the catalog cut", async () => {
  const catalog = await scopedCatalog(request({ tools: ["crm_company_get", "crm_deal_get"] }));
  expect(catalog.tools.map(t => t.tool.name).toSorted()).toEqual(["crm_company_get", "crm_deal_get"]);
  expect(catalog.truncated).toBe(false);
});

it("keeps the portal's native tools as evidence for a tool-list grant", async () => {
  const catalog = await scopedCatalog(request({ tools: ["crm_deal_get"] }));
  expect(catalog.isPortal).toBe(true);
  expect(catalog.tools.map(t => t.tool.name)).toEqual(["crm_deal_get"]);
});

it("leaves an unscoped grant's listing unfiltered", async () => {
  await scopedCatalog(request({}));
  expect(fetchTools.mock.calls[0]?.[3]).toBeUndefined();
});
