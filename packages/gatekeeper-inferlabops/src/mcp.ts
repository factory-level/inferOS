import { validateRpc } from "capnweb-validate";
import { createLogger } from "@gadgets/observability/logger";
import { McpFacetBase } from "@gadgets/mcp-shared/facet";
import { McpSessionBase } from "@gadgets/mcp-shared/session";
import { MCP_BASE_TYPES } from "@gadgets/mcp-shared/base-types";
import { generateSessionTypes, sessionTypeName } from "@gadgets/mcp-shared/schema-to-ts";
import { endpointTag, type ToolScope } from "@gadgets/mcp-shared/scope";
import type { ConnectionAccount } from "@gadgets/mcp-shared/connection";
import type { GatekeeperUserVerifier, ResourceDescription } from "@gadgets/workshop-shared/gatekeeper";
import { inferlabMcpEndpoint } from "./mcp-resource";

const logger = createLogger<{ vendorId: string }>({ component: "gatekeeper.inferlabops.mcp", vendorId: "inferlabops" });

/** Immutable source account, Space and tool grant for one inferlab MCP binding. */
export type InferlabMcpProps = {
  accountId: string;
  product: "inferlab" | "infercrm";
  connectionGeneration: string;
  workspaceId: string;
  endpoint: string;
  resourceUrl: string;
  scope: ToolScope;
};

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
  get observationSubresources() { return [`space/${this.ctx.props.workspaceId}`]; }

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
          workspaceId: this.ctx.props.workspaceId,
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

  /** MCP can disclose arbitrary source records, so shared Gadget access cannot inherit this data. */
  async verifyObserverAccess(
    _observers: { id: string; verifier: Fetcher<GatekeeperUserVerifier> }[], subresources: string[],
  ): Promise<{ allowedObserverIds: string[] }> {
    if (subresources.some(id => id !== `space/${this.ctx.props.workspaceId}`)) throw new Error("Unknown MCP resource.");
    return { allowedObserverIds: [] };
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
