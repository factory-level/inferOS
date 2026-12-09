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

function serve(listing: McpTool[], cut: number) {
  // Like the real client: the include filter runs first, then a cut that a large catalog hits.
  fetchTools.mockImplementation(async (_env, _account, _endpoint, include?: (t: McpTool) => boolean) => {
    const matching = include ? listing.filter(include) : listing;
    return { tools: matching.slice(0, cut), truncated: matching.length > cut };
  });
}

beforeEach(() => {
  fetchTools.mockReset();
  serve(server, 100);
});

it("fetches a tool-list grant's own tools before the catalog cut", async () => {
  const catalog = await scopedCatalog(request({ tools: ["crm_company_get", "crm_deal_get"] }));
  expect(catalog.tools.map(t => t.tool.name).toSorted()).toEqual(["crm_company_get", "crm_deal_get"]);
  expect(catalog.truncated).toBe(false);
});

it("sees the portal from a tool-list grant's listing without keeping its native tools", async () => {
  const catalog = await scopedCatalog(request({ tools: ["crm_deal_get"] }));
  expect(catalog.isPortal).toBe(true);
  expect(catalog.tools.map(t => t.tool.name)).toEqual(["crm_deal_get"]);
});

it("leaves an unscoped grant's listing unfiltered", async () => {
  await scopedCatalog(request({}));
  expect(fetchTools.mock.calls[0]?.[3]).toBeUndefined();
});

it("does not let the portal's own tools displace a granted tool", async () => {
  serve([
    { name: "portal_list_servers" },
    { name: "portal_toggle_servers" },
    { name: "crm_deal_get", annotations: { readOnlyHint: true } },
  ], 1);
  const catalog = await scopedCatalog(request({ tools: ["crm_deal_get"] }));
  expect(catalog.tools.map(t => t.tool.name)).toEqual(["crm_deal_get"]);
  expect(catalog.truncated).toBe(false);
  expect(catalog.isPortal).toBe(true);
});

it("remembers the portal evidence when the catalog is served from the cache", async () => {
  const req = request({ tools: ["crm_deal_get"] });
  await scopedCatalog(req);
  const cached = await scopedCatalog(req);
  expect(fetchTools).toHaveBeenCalledTimes(1);
  expect(cached.isPortal).toBe(true);
});

it("does not call an endpoint a portal without the evidence", async () => {
  serve([{ name: "crm_deal_get", annotations: { readOnlyHint: true } }], 100);
  const catalog = await scopedCatalog(request({ tools: ["crm_deal_get"] }));
  expect(catalog.isPortal).toBe(false);
});

it("applies both a server scope and a tool list before the catalog cut", async () => {
  serve([
    ...Array.from({ length: 5 }, (_, i) => ({ name: `crm_extra_${i}` })),
    { name: "crm_deal_get", annotations: { readOnlyHint: true } },
  ], 1);
  const catalog = await scopedCatalog(request({ serverId: "crm", tools: ["crm_deal_get"] }));
  expect(catalog.tools.map(t => t.tool.name)).toEqual(["crm_deal_get"]);
  expect(catalog.truncated).toBe(false);
});
