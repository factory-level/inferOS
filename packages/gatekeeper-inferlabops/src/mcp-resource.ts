import INFERLAB_LOGO from "./inferlab-logo.svg";
import INFERCRM_LOGO from "./infercrm-logo.svg";
import { parseOrigin } from "./config";
import { parseToolScope, type ToolScope } from "@gadgets/mcp-shared/scope";
import type { SupportedResource } from "@gadgets/workshop-shared/gatekeeper";

/** Built-in MCP capability, granted separately for each Space and optional tool selection. */
export const INFERLAB_MCP_RESOURCE: SupportedResource = {
  urlPattern: "inferlab-mcp://*.*/*",
  title: "inferlab MCP",
  icon: { url: `data:image/svg+xml,${encodeURIComponent(INFERLAB_LOGO)}` },
  description: "inferlab tools in one Space, using your own access. Writes require approval.",
  grantable: true,
};

/** inferCRM uses the existing source adapter's permission-checked MCP catalog. */
export const INFERCRM_TOOLS = [
  "crm_company_list", "crm_company_get", "crm_contact_list", "crm_contact_get",
  "crm_deal_list", "crm_deal_get", "crm_company_create", "crm_company_update",
  "crm_company_archive", "crm_contact_create", "crm_contact_update", "crm_contact_archive",
  "crm_deal_create", "crm_deal_update", "crm_deal_archive", "crm_proposal_get",
] as const;

/** Built-in inferCRM capability. Its tool ceiling does not include other inferlab tools. */
export const INFERCRM_RESOURCE: SupportedResource = {
  urlPattern: "infercrm://*.*/*", title: "inferCRM",
  description: "Companies, contacts and deals, with your own permissions and approval for writes.",
  icon: { url: `data:image/svg+xml,${encodeURIComponent(INFERCRM_LOGO)}` },
  grantable: true,
};

/** Resolve the deployment's MCP server; local deployments supply their fleet's actual URL. */
export function inferlabMcpEndpoint(env: {
  INFERLAB_AUTH_ORIGIN?: string; INFERLAB_MCP_URL?: string;
}): string {
  const origin = parseOrigin(env.INFERLAB_AUTH_ORIGIN);
  if (!origin) throw new Error("inferlab MCP needs this deployment's InferLab origin.");
  const url = new URL(env.INFERLAB_MCP_URL ?? origin);
  if (!env.INFERLAB_MCP_URL) {
    if (!url.hostname.startsWith("auth.")) {
      throw new Error("Set INFERLAB_MCP_URL to this deployment's inferlab MCP endpoint.");
    }
    url.hostname = url.hostname.replace(/^auth\./, "mcp.");
    url.pathname = "/mcp";
  }
  if (!parseOrigin(url.origin) || url.username || url.password || url.search || url.hash
      || url.pathname !== "/mcp") {
    throw new Error("INFERLAB_MCP_URL must be an HTTPS /mcp endpoint (or loopback HTTP for development).");
  }
  return url.href;
}

/** Parse an inferlab MCP resource address without granting any access to it. */
export function parseInferlabMcpResource(raw: string): {
  companySlug: string; spaceSlug: string; scope: ToolScope; product: "inferlab" | "infercrm";
} | null {
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (!["inferlab-mcp:", "infercrm:"].includes(url.protocol) || url.username || url.password || url.port
      || url.search || (url.pathname !== "" && url.pathname !== "/")) return null;
  const parts = url.hostname.split(".");
  if (parts.length !== 2 || parts.some(part => !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(part))) return null;
  const scope = parseToolScope(url);
  if (scope.serverId !== undefined) throw new Error("inferlab MCP grants name tools in one Space, not upstream servers.");
  const product = url.protocol === "infercrm:" ? "infercrm" : "inferlab";
  if (product === "infercrm") {
    if (scope.tools?.some(tool => !INFERCRM_TOOLS.some(allowed => allowed === tool))) {
      throw new Error("This inferCRM binding cannot grant non-CRM tools.");
    }
    scope.tools ??= [...INFERCRM_TOOLS];
  }
  return { companySlug: parts[0]!, spaceSlug: parts[1]!, scope, product };
}
