import { validateRpc } from "capnweb-validate";
import { createLogger } from "@gadgets/observability/logger";
import { McpFacetBase } from "@gadgets/mcp-shared/facet";
import { McpSessionBase } from "@gadgets/mcp-shared/session";
import { MCP_BASE_TYPES } from "@gadgets/mcp-shared/base-types";
import { generateSessionTypes, sessionTypeName } from "@gadgets/mcp-shared/schema-to-ts";
import { endpointTag, type ToolScope } from "@gadgets/mcp-shared/scope";
import { type ConnectionAccount, type ConnectionEnv, withClient } from "@gadgets/mcp-shared/connection";
import { McpProtocolError, type McpWireTool } from "@gadgets/mcp-shared/client";
import { MAX_TOOLS_PER_SERVER } from "@gadgets/mcp-shared/tools";
import { observerAccessVerifier } from "@gadgets/gatekeeper-kit/observers";
import { formatSubresourceId } from "@gadgets/gatekeeper-kit/subresource-ids";
import type { GatekeeperUserVerifier, ResourceDescription } from "@gadgets/workshop-shared/gatekeeper";
import { inferlabMcpEndpoint } from "./mcp-resource";
import type { OperationsVerifierApi } from "./worker";

const logger = createLogger<{ vendorId: string }>({ component: "gatekeeper.inferlabops.mcp", vendorId: "inferlabops" });

/** Immutable source account, Space and tool grant for one inferlab MCP binding. */
export type InferlabMcpProps = {
  accountId: string;
  /**
   * The company, for per-tool subresources (FAC-413). Absent on a binding made before them: that
   * binding stays owner-only.
   */
  tenantId?: string;
  product: "inferlab" | "infercrm";
  connectionGeneration: string;
  /** The bound InferLab Space. Stored binding props keep this name until the Space rename (FAC-330). */
  workspaceId: string;
  endpoint: string;
  resourceUrl: string;
  scope: ToolScope;
};

// ── Sharing a binding's reads (FAC-413) ───────────────────────────────────────────────────────────

/** The facts InferOps' `tools/list` states about each tool (inferops `cross-product-contracts.md`). */
const PRODUCT_META = "inferlab.io/product";
const LENS_SCOPED_META = "inferlab.io/lensScoped";
const RESULT_BOUNDED_META = "inferlab.io/resultDependsOnlyOnDeclaredPermission";

/**
 * Whether a listed tool's reads may be shown to another person who lists it too. A shared app's
 * calls run with the owner's token, so the result must be one the collaborator would get too:
 * - an InferOps tool InferOps says is not lens-scoped (per-knowledge access isn't what "can they
 *   call it?" checks);
 * - whose result InferOps says depends only on its declared permissions (round 1: a tool that
 *   shapes its result by the caller's other permissions would show the owner's view);
 * - and read-only, so a collaborator never triggers a write made in the owner's name.
 * Every fact is opt-in: missing or malformed counts as no.
 */
export function isShareableTool(tool: McpWireTool): boolean {
  const meta = tool._meta;
  return meta?.[PRODUCT_META] === "inferops" && meta?.[LENS_SCOPED_META] === false
    && meta?.[RESULT_BOUNDED_META] === true && tool.annotations?.readOnlyHint === true;
}

/** The subresource for one named tool of an InferLab binding. */
export function mcpToolSubresource(tenantId: string, workspaceId: string, tool: string): string {
  return formatSubresourceId({ fragments: [
    { name: "tenant", id: tenantId }, { name: "workspace", id: workspaceId }, { name: "mcp-tool", id: tool },
  ] });
}

/** True when the error, or one it wraps, is the MCP server refusing this person (HTTP 403). */
function declined(error: unknown): boolean {
  for (let e = error; e instanceof Error; e = e.cause) {
    if (e instanceof McpProtocolError && e.outcome === "declined") return true;
  }
  return false;
}

/**
 * Which of `names` a person's own InferOps token lists as shareable tools in one Space. A refusal
 * is a definite no (none); an outage or rejected credentials throw, since that can't be told. The
 * MCP session it opens is its own, closed after one listing.
 */
export async function shareableToolsOf(env: ConnectionEnv, endpoint: string, token: string,
                                       workspaceId: string, names: readonly string[]): Promise<Set<string>> {
  const wanted = new Set(names);
  const account: ConnectionAccount = {
    getConnection: async () => ({ authorization: token, generation: 1, spaceId: workspaceId, sessionId: null }),
    assertConnectionCurrent: async () => {},
    setMcpSessionId: async () => true,
    noteCredentialsExpired: async () => {},
  };
  try {
    const index = await withClient(env, account, endpoint, async client => {
      try {
        return await client.listMatchingToolIndex(MAX_TOOLS_PER_SERVER,
          tool => wanted.has(tool.name) && isShareableTool(tool));
      } finally {
        await client.closeSession().catch(() => undefined);
      }
    });
    return new Set(index.tools.map(tool => tool.name));
  } catch (error) {
    if (declined(error)) return new Set();
    throw error;
  }
}

/** The existing MCP session contract, validated before it crosses the Gadget boundary. */
@validateRpc()
class InferlabMcpSession extends McpSessionBase {}

/** Built-in inferlab tools with the native MCP approval and observation machinery. */
export class InferlabMcpGatekeeper extends McpFacetBase<Cloudflare.Env, InferlabMcpProps, InferlabMcpSession> {
  protected get log() { return logger; }
  protected get trust() { return "byo" as const; }
  protected get sessionClass() { return InferlabMcpSession; }
  protected get actionScopeTag() { return `inferlab:${endpointTag(this.endpoint)}:${this.ctx.props.workspaceId}`; }
  protected get observerName() { return "this person's inferlab MCP connection"; }
  protected override get resourceUrl() { return this.ctx.props.resourceUrl; }
  get serverName() { return this.ctx.props.product === "infercrm" ? "inferCRM" : "inferlab"; }
  /**
   * One subresource per named tool when every read can be checked against an observer's own grant
   * (FAC-413): an InferLab binding naming its tools, made with its company. Anything else (the whole
   * Space, InferCRM, an older binding) reports the Space, which no observer is ever admitted to.
   */
  get observationSubresources() {
    const { product, tenantId, workspaceId, scope } = this.ctx.props;
    const tools = scope.tools ?? [];
    if (product !== "inferlab" || !tenantId || scope.serverId !== undefined || tools.length === 0) {
      return [`space/${workspaceId}`];
    }
    return tools.map(tool => mcpToolSubresource(tenantId, workspaceId, tool));
  }

  #source() {
    return this.ctx.exports.OperationsAccount.get(
      this.ctx.exports.OperationsAccount.idFromString(this.ctx.props.accountId));
  }

  /** Recheck even cached discovery/results against this person's current Space membership. */
  async assertAccess(): Promise<void> {
    const source = this.#source();
    const snapshot = await source.getCredentials();
    if (snapshot.generation !== this.ctx.props.connectionGeneration
        || this.endpoint !== inferlabMcpEndpoint(this.env)) {
      throw new Error("This inferlab MCP connection changed. Grant it again in inferOS.");
    }
    const company = await source.company();
    if (!company.workspaces.some(space => space.id === this.ctx.props.workspaceId)) {
      throw new Error("Your inferlab access no longer includes this Space.");
    }
  }

  protected account(): ConnectionAccount {
    const source = this.#source();
    let credentialIdentity: string | undefined;
    const current = async (endpoint: string, generation = 1) => {
      if (endpoint !== this.endpoint || generation !== 1) throw new Error("Wrong MCP binding.");
      await this.assertAccess();
    };
    // An OperationsAccount cannot reconnect in place. Its immutable generation is pinned in the
    // binding; the transport's numeric generation therefore stays 1 until this binding is revoked.
    return {
      getConnection: async endpoint => {
        await current(endpoint);
        const snapshot = await source.getCredentials();
        if (snapshot.generation !== this.ctx.props.connectionGeneration) throw new Error("Connection changed.");
        credentialIdentity = snapshot.identity;
        return {
          authorization: snapshot.creds.token, generation: 1,
          spaceId: this.ctx.props.workspaceId,
          sessionId: this.ctx.storage.kv.get<string>("mcpSession") ?? null,
        };
      },
      assertConnectionCurrent: current,
      setMcpSessionId: async (endpoint, generation, previous, next) => {
        await current(endpoint, generation);
        if ((this.ctx.storage.kv.get<string>("mcpSession") ?? null) !== previous) return false;
        if (next === null) this.ctx.storage.kv.delete("mcpSession");
        else this.ctx.storage.kv.put("mcpSession", next);
        return true;
      },
      noteCredentialsExpired: async (endpoint, generation) => {
        if (endpoint !== this.endpoint || generation !== 1) throw new Error("Wrong MCP binding.");
        if (credentialIdentity) await source.reportCredentialsRejected(credentialIdentity);
      },
    };
  }

  readonly #verifyObserverAccess = observerAccessVerifier({
    hasCollectionAccess: async (verifier: Fetcher<OperationsVerifierApi>, subresources) =>
      verifier.canReadAll([...subresources]),
  });

  /**
   * A collaborator sees this binding's reads only when their own InferOps connection, in the same
   * company and Space, lists every one of its named tools as shareable (FAC-413). The Space form is
   * never shared: MCP there can disclose any record the owner may read.
   */
  async verifyObserverAccess(
    observers: { id: string; verifier: Fetcher<GatekeeperUserVerifier> }[], subresources: string[],
  ): Promise<{ allowedObserverIds: string[] }> {
    const reported = new Set(this.observationSubresources);
    if (subresources.some(id => !reported.has(id))) throw new Error("Unknown MCP resource.");
    if (subresources.every(id => id === `space/${this.ctx.props.workspaceId}`)) return { allowedObserverIds: [] };
    return this.#verifyObserverAccess(observers, subresources);
  }

  /** New bindings have no legacy observation history. */
  async getHistoricalSubresources(): Promise<string[]> { return []; }
  /** Observer authorization belongs to each observation's explicit Space requirement. */
  override async addObserver(_id: string, _user: Fetcher<GatekeeperUserVerifier>): Promise<void> {}

  async describe(): Promise<ResourceDescription> {
    await this.assertAccess();
    return {
      url: this.resourceUrl, title: this.serverName, suggestedBindingName: this.ctx.props.product,
      snippet: "Tools in your granted Space. Writes wait for approval in inferOS.",
      tsType: sessionTypeName(this.ctx.props.product, this.resourceUrl),
    };
  }

  async getTypeScriptTypes(): Promise<string> {
    await this.assertAccess();
    return generateSessionTypes({
      baseTypes: MCP_BASE_TYPES, serverId: this.ctx.props.product, serverName: this.serverName,
      endpoint: this.endpoint, discriminator: this.resourceUrl, trust: this.trust,
      tools: await this.tools(),
    });
  }
}
