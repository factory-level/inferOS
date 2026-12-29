// InferLab operations (FAC-235): a person's own, explicit connection to their InferOps records, so
// their Gadgets can read one Project's Locations and request reviews with exactly that person's
// InferOps authority. Signing in to InferOS (gatekeeper-inferlab) never creates it.
//
// - Connect: authorization code + PKCE at INFERLAB_AUTH_ORIGIN for the `inferos` client, returning
//   to `<BASE_URL>/oauth` (inferops INFEROS_OPERATIONS_CALLBACK_PATH). InferOps refuses a session
//   in another company than the InferOS origin names, and this gatekeeper checks the company again.
// - Tokens live only in the person's OperationsAccount Durable Object: rotating refresh, immediate
//   revoke, never in a URL, a log or the Workshop.
// - Every call is validated live by InferOps with the person's own token. Nothing is cached, so a
//   revoked grant or connection stops the next read.
// - A binding is one Project. Each read reports the Project and every Location it discloses as
//   subresources, and a collaborator is admitted only if their OWN connection can read them all
//   now, so nothing an owner's Gadget read is inherited, cached or historical.
// - The attention authority (FAC-237) answers who may see an attention target with each person's
//   own connection, live.
//
// Ported in part from the archived fork (archive/main-2026-11-14, 24f5d885) and from
// gatekeeper-inferlab (FAC-214); README.md is the ledger of what was taken and what was left.

import { DurableObject, RpcStub, RpcTarget, WorkerEntrypoint, restore } from "cloudflare:workers";
import { skipRpcValidation, validateRpc } from "capnweb-validate";
import { advanceToOAuth, claimOAuth, putInitiation } from "@gadgets/gatekeeper-kit/connect-handshake";
import {
  INITIATION_NONCE_LIFETIME_MS, NONCE_BYTES, OAUTH_NONCE_LIFETIME_MS, generateNonce,
} from "@gadgets/gatekeeper-kit/connect-nonce";
import {
  INVALID_LINK_HTML, connectHandoffPageHtml, errorPageHtml, htmlResponse,
} from "@gadgets/gatekeeper-kit/connect-pages";
import { CredentialSource, isCredentialsExpired } from "@gadgets/gatekeeper-kit/credentials";
import { createPkce } from "@gadgets/gatekeeper-kit/oauth-client";
import { observerAccessVerifier } from "@gadgets/gatekeeper-kit/observers";
import { GLOBAL_SUBRESOURCE_ID, formatSubresourceId, parseSubresourceId } from "@gadgets/gatekeeper-kit/subresource-ids";
import { createLogger } from "@gadgets/observability/logger";
import type { DiscoveryEditorAction, DiscoveryEditorReply } from "@gadgets/workshop-shared/discovery-editor";
import { readWorkRecordLink, WORK_RECORD_RESOLVE_PATH } from "@gadgets/workshop-shared/work-record-link";
import type {
  AccountDescription, ActionKind, ApprovalQueue, ConnectHandoff, Gatekeeper, GatekeeperConnectCallback,
  GatekeeperConnectOptions, GatekeeperSubject, GatekeeperUser, GatekeeperUserVerifier,
  GatekeeperVendor as GatekeeperVendorIface, ObservationDescription, ResourceConfiguratorFrame,
  ResourceDescription, SupportedResource, VendorDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import { CONNECTION_ENDED } from "./discovery-editor";
import { type CallCredentials, OperationsAccount, SubjectIndex, VENDOR_ID, isDefiniteNo, subjectIndexName } from "./account";
import {
  DESTINATION_KEY, EVENTS_PATH, GATEKEEPER_PATH, type OperationsConfig, SPACE_CONNECTION_PATH, inferLabTarget, readConfig,
  readSpaceConfig, receivesEventsFor, redirectUriFor, spaceRedirectUriFor,
} from "./config";
import {
  type BusinessEvent, type BusinessEventType, EVENTS_NOT_CONFIGURED, EVENT_TYPES, type EventData,
  PROJECT_HOOK_TYPES, type ProjectEventDelivery, type ProjectEventHookTarget, type StoredEvent, businessProjectId,
  eventDriver, eventHookDescription, forgetEventHooks, handleEventDelivery, isBusinessEvent, isCommittedBusinessEvent,
  spaceHookDescription,
} from "./events";
import {
  ConnectFailure, INFERLAB_CLIENT_ID, InferOpsApiError, type LocationRecord, OTHER_COMPANY, type ProjectRecord,
  apiRequest, exchangeCode, locationOf, locationPageOf, logout, projectOf,
} from "./inferops-api";
import type {
  InferOpsRecord, Location, LocationPage, Project, ProjectBusinessEvent, ProjectBusinessEventType, ProjectEvent,
  ProjectEventType, ProjectSession, ReviewRequest, LocationReviewDecision, SpaceEvent, SpaceEventHook, SpaceSession,
} from "./types";
import {
  SPACE_HOOK_TYPES, SPACE_RESOURCE, SPACE_RESOURCE_PATH, type SpaceHookType, parseSpaceAddress,
  CRM_ID, SPACE_REBOUND,
} from "./space-connection";
import SPACE_CONFIGURATOR_HTML from "./generated/space-configurator-ui.txt";
import MCP_CONFIGURATOR_HTML from "./generated/mcp-configurator-ui.txt";
import PROJECT_CONFIGURATOR_HTML from "./generated/project-configurator-ui.txt";
import TYPES_CODE from "./types.txt";
import { locationReviewDecisionOf } from "./review-decision";
import { reviewReceiptOf } from "./review-receipt";
import { visibleName } from "./label";

import { INFERCRM_RESOURCE, INFERLAB_MCP_RESOURCE, inferlabMcpEndpoint, parseInferlabMcpResource } from "./mcp-resource";
import { type InferlabMcpProps, shareableToolsOf } from "./mcp";
import { isValidToolName } from "@gadgets/mcp-shared/client";
import { NO_SPACE_CONNECTION } from "./space-access";

export { InferlabMcpGatekeeper } from "./mcp";
export { OperationsAccount, SubjectIndex };
export { ProjectEventDriver, ProjectEventHookController } from "./events";

/** Added to the refusal when InferLab didn't confirm ending the session it opened. */
const OTHER_COMPANY_NOT_ENDED = "InferLab didn't confirm ending the session it opened; sign out of InferLab, or it may stay live until it expires.";

const logger = createLogger<{ vendorId: string }>({ component: "gatekeeper.inferlabops", vendorId: VENDOR_ID });

const CALLBACK_KEY = "callback";
const HEX_64 = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const LOGO_URL = "data:image/svg+xml," + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" ' +
  'fill="#0f766e"/><text x="16" y="22" font-size="14" text-anchor="middle" fill="#fff" ' +
  'font-family="sans-serif">OPS</text></svg>');
const EXPIRED = "Your InferLab operations connection has expired or was revoked. Reconnect it in the Workshop.";

/** The one resource kind: one InferOps Project, by its `inferops://` address. */
export const PROJECT_RESOURCE: SupportedResource = {
  urlPattern: "inferops://*.*/project/project/*",
  title: "InferOps Project",
  description: "One Project and its Locations, read and reviewed with your own InferOps access.",
  grantable: true,
};

/** The one action kind. */
export const REQUEST_REVIEW_KIND: ActionKind = { tag: "request-review", label: "Request Location reviews" };

type OAuthExtra = { codeVerifier: string; redirectUri: string };

function configOrThrow(env: Cloudflare.Env): OperationsConfig {
  const config = readConfig(env);
  if ("off" in config) {
    logger.error("InferLab operations is not configured", { event: "inferlabops.not_configured" });
    throw new Error(config.off);
  }
  return config;
}

const accountStub = (ctx: { exports: Cloudflare.Exports }, accountId: string) =>
  ctx.exports.OperationsAccount.get(ctx.exports.OperationsAccount.idFromString(accountId));

/** A gadget-facing error with one of the documented names (types.d.ts). */
function named(name: "NotFound" | "Forbidden" | "StaleRevision" | "Conflict" | "IdempotencyConflict" | "ConnectionExpired",
               message: string): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}

/** InferOps' answer, as the error the Gadget is documented to see. Never the response body. */
function toGadgetError(error: unknown): Error {
  if (isCredentialsExpired(error)) return named("ConnectionExpired", EXPIRED);
  if (error instanceof InferOpsApiError) {
    if (error.status === 404) return named("NotFound", "Not found.");
    if (error.status === 403) return named("Forbidden", "Your InferOps access doesn't allow this.");
    if (error.status === 409 && error.code === "STALE_REVISION") {
      return named("StaleRevision", "The Location changed since you read it. Read it again and retry.");
    }
    if (error.status === 409 && error.code === "IDEMPOTENCY_CONFLICT") {
      return named("IdempotencyConflict",
        "InferOps already used this request's key for a different request, so it changed nothing.");
    }
    if (error.status === 409) return named("Conflict", "A review is already waiting for this Location.");
  }
  return error instanceof Error ? error : new Error("InferOps failed.");
}

// ── Connect ─────────────────────────────────────────────────────────────────────────────────────

/**
 * One connect attempt: the Workshop's callback, the handshake nonces and the PKCE verifier.
 * Deleted once used or expired.
 */
@validateRpc()
export class ConnectAttempt extends DurableObject<Cloudflare.Env> {
  @skipRpcValidation()
  async start(callback: Fetcher<GatekeeperConnectCallback>, initiationNonce: string): Promise<void> {
    const now = Date.now();
    this.ctx.storage.kv.put(CALLBACK_KEY, callback);
    putInitiation(this.ctx.storage.kv, initiationNonce, now);
    await this.ctx.storage.setAlarm(now + INITIATION_NONCE_LIFETIME_MS + OAUTH_NONCE_LIFETIME_MS);
  }

  async begin(initiationNonce: string, redirectUri: string)
      : Promise<{ oauthNonce: string; codeChallenge: string } | null> {
    const pkce = await createPkce();
    const oauthNonce = advanceToOAuth<OAuthExtra>(this.ctx.storage.kv, initiationNonce, Date.now(), {
      codeVerifier: pkce.codeVerifier, redirectUri,
    });
    return oauthNonce === null ? null : { oauthNonce, codeChallenge: pkce.codeChallenge };
  }

  async abandon(oauthNonce: string): Promise<boolean> {
    if (claimOAuth(this.ctx.storage.kv, oauthNonce, Date.now()) === null) return false;
    await this.#forget();
    return true;
  }

  /**
   * Exchanges the code for the person's own tokens, stores them in a new account, and hands the
   * Workshop that account. Null when the state is unknown, spent or expired; `{ error }` with a
   * message safe to show when the connection fails.
   */
  async complete(code: string, oauthNonce: string)
      : Promise<{ handoff: ConnectHandoff } | { error: string } | null> {
    const flow = claimOAuth<OAuthExtra>(this.ctx.storage.kv, oauthNonce, Date.now());
    if (flow === null) return null;
    const callback = this.ctx.storage.kv.get<Fetcher<GatekeeperConnectCallback>>(CALLBACK_KEY);
    try {
      if (!callback) return null;
      const config = readConfig(this.env);
      if ("off" in config) return { error: config.off };
      const { grant, identity } = await exchangeCode(inferLabTarget(config), code, flow.codeVerifier,
        flow.redirectUri, config.operationsSecret);
      if (identity.tenantId !== config.tenantId) {
        // InferOps already refuses this (ADR 0009 T6); a second check costs nothing.
        // No account exists to keep this session for a retry, so an unconfirmed end is told, not hidden.
        const ended = await logout(inferLabTarget(config), grant.refreshToken);
        logger.warn(ended ? "InferLab session from another company refused"
          : "InferLab session from another company refused; InferLab didn't confirm ending it",
          { event: "inferlabops.other_company" });
        throw new ConnectFailure(ended ? OTHER_COMPANY : `${OTHER_COMPANY} ${OTHER_COMPANY_NOT_ENDED}`);
      }
      const accountId = this.ctx.exports.OperationsAccount.newUniqueId();
      await this.ctx.exports.OperationsAccount.get(accountId).install(grant, identity, callback);
      await this.ctx.exports.SubjectIndex.get(this.ctx.exports.SubjectIndex.idFromName(subjectIndexName(identity)))
        .remember(accountId.toString());
      const user = this.ctx.exports.OperationsUser({ props: { accountId: accountId.toString() } }) as
        unknown as Fetcher<GatekeeperUser>;
      return { handoff: await callback.complete(user) };
    } catch (error) {
      if (error instanceof ConnectFailure && error.refreshToken) {
        // Refused, but InferLab opened a session: end it rather than drop it, and say if unconfirmed.
        const config = readConfig(this.env);
        const ended = "off" in config ? false : await logout(inferLabTarget(config), error.refreshToken);
        if (!ended) logger.warn("refused an InferLab session; InferLab didn't confirm ending it",
          { event: "inferlabops.refused_session_not_ended" });
        return { error: ended ? error.message : `${error.message} ${OTHER_COMPANY_NOT_ENDED}` };
      }
      if (error instanceof ConnectFailure) return { error: error.message };
      logger.error("InferLab operations connect failed", { event: "inferlabops.connect_failed", error });
      return { error: "Connecting InferLab operations failed. Close this window and try again." };
    } finally {
      await this.#forget();
    }
  }

  async alarm(): Promise<void> {
    await this.#forget();
  }

  async #forget(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }
}

@validateRpc()
export class GatekeeperVendor extends WorkerEntrypoint<Cloudflare.Env> implements GatekeeperVendorIface {
  async describe(): Promise<VendorDescription> {
    return {
      displayName: "InferLab operations",
      url: "https://inferlab.dev",
      logo: { url: LOGO_URL },
      color: "#ecfdf5",
      tagline: "inferlab MCP, Projects and Locations, with your own access",
      description: "Lets your Gadgets read one InferOps Project and its Locations, and request reviews, " +
        "with exactly your own InferOps access. Connecting is separate from signing in.",
    };
  }

  async connectAccount(callback: Fetcher<GatekeeperConnectCallback>,
                       options?: GatekeeperConnectOptions): Promise<{ url: string }> {
    // This gatekeeper never signs anyone in: that is gatekeeper-inferlab's, and grants nothing.
    if (options?.scopes === "auth") throw new Error("InferLab operations doesn't sign you in.");
    const config = configOrThrow(this.env);
    const id = this.ctx.exports.ConnectAttempt.newUniqueId();
    const nonce = generateNonce();
    await this.ctx.exports.ConnectAttempt.get(id).start(callback, nonce);
    return { url: `${config.baseUrl}/${id.toString()}/${nonce}` };
  }

  async getSupportedResources(): Promise<SupportedResource[]> {
    return supportedResources(this.env);
  }

  async getTypeScriptTypes(): Promise<string> {
    return TYPES_CODE;
  }
}

/** Every resource kind; the Space only where Space connections are configured (FAC-408 D-13). */
function supportedResources(env: Cloudflare.Env): SupportedResource[] {
  const resources = [INFERLAB_MCP_RESOURCE, INFERCRM_RESOURCE, PROJECT_RESOURCE];
  return "off" in readSpaceConfig(env) ? resources : [...resources, SPACE_RESOURCE];
}

// ── The person's account ────────────────────────────────────────────────────────────────────────

type UserProps = { accountId: string };

/** The binding a `inferops://` Project address names, or null when it isn't one. */
export function parseProjectAddress(url: string): { tenantSlug: string; workspaceSlug: string; projectId: string } | null {
  const match = /^inferops:\/\/([a-z0-9-]+)\.([a-z0-9-]+)\/project\/project\/([0-9a-f-]{36})$/.exec(url);
  if (!match || !SLUG.test(match[1]!) || !SLUG.test(match[2]!) || !UUID.test(match[3]!)) return null;
  return { tenantSlug: match[1]!, workspaceSlug: match[2]!, projectId: match[3]! };
}

/** The Project picker's capability: address shape only, nothing read. */
class ProjectConfiguratorUI extends RpcTarget {
  async resourceUrl(address: string | null | undefined): Promise<string> {
    const parsed = typeof address === "string" ? parseProjectAddress(address.trim()) : null;
    if (!parsed) throw new Error("That isn't an InferOps Project address.");
    return `inferops://${parsed.tenantSlug}.${parsed.workspaceSlug}/project/project/${parsed.projectId}`;
  }
}

@validateRpc()
class InferlabMcpConfigurator extends RpcTarget {
  constructor(private readonly product: "inferlab" | "infercrm") { super(); }

  async resourceUrl(address: string | null | undefined): Promise<string> {
    const parsed = address ? parseInferlabMcpResource(address.trim()) : null;
    if (!parsed || parsed.product !== this.product) throw new Error(`Enter an ${this.product === "infercrm" ? "inferCRM" : "inferlab MCP"} Space address.`);
    return address!.trim();
  }
}

@validateRpc()
export class OperationsUser extends WorkerEntrypoint<Cloudflare.Env, UserProps> implements GatekeeperUser {
  async describe(): Promise<AccountDescription> {
    const identity = await accountStub(this.ctx, this.ctx.props.accountId).identity();
    const name = identity ? `InferLab ${identity.subject}` : "InferLab operations (disconnected)";
    return { displayName: name, uniqueName: name, avatar: { url: LOGO_URL } };
  }

  async getSupportedResources(): Promise<SupportedResource[]> {
    return supportedResources(this.env);
  }

  /**
   * The facet for one Project address. The address's company must be this person's (and so the
   * deployment's), its workspace one they hold a live grant in, and the Project one they can read
   * now. A locator grants nothing: each of those is checked with their own token.
   */
  async getGatekeeperClassFor(url: string)
      : Promise<{ class: DurableObjectClass<Gatekeeper<unknown>>; resource: SupportedResource }> {
    const mcp = parseInferlabMcpResource(url);
    if (mcp) {
      const account = accountStub(this.ctx, this.ctx.props.accountId);
      const company = await account.company();
      const space = company.workspaces.find(w => w.slug === mcp.spaceSlug);
      if (company.slug !== mcp.companySlug || !space) throw named("NotFound", "You do not hold that Space in this company.");
      const props: InferlabMcpProps = {
        accountId: this.ctx.props.accountId, tenantId: company.tenantId, endpoint: inferlabMcpEndpoint(this.env),
        connectionGeneration: (await account.getCredentials()).generation,
        workspaceId: space.id, resourceUrl: url, scope: mcp.scope, product: mcp.product,
      };
      return { class: this.ctx.exports.InferlabMcpGatekeeper({ props }), resource: mcp.product === "infercrm" ? INFERCRM_RESOURCE : INFERLAB_MCP_RESOURCE };
    }
    const spaceAddress = parseSpaceAddress(url);
    if (spaceAddress) return this.#spaceGatekeeper(spaceAddress);
    const address = parseProjectAddress(url);
    if (!address) throw new Error("That isn't an InferOps Project address (inferops://<company>.<space>/project/project/<id>).");
    const account = accountStub(this.ctx, this.ctx.props.accountId);
    const company = await account.company();
    if (company.slug !== address.tenantSlug) throw named("NotFound", "That Project isn't in your company.");
    const workspace = company.workspaces.find(w => w.slug === address.workspaceSlug);
    if (!workspace) throw named("NotFound", "You don't hold that Space.");
    if (!await account.canRead(`/project/projects/${address.projectId}`, workspace.id)) {
      throw named("NotFound", "You can't see that Project.");
    }
    const props: ProjectProps = {
      accountId: this.ctx.props.accountId,
      tenantId: company.tenantId,
      tenantSlug: company.slug,
      workspaceId: workspace.id,
      workspaceSlug: workspace.slug,
      projectId: address.projectId,
    };
    return { class: this.ctx.exports.ProjectGatekeeper({ props }), resource: PROJECT_RESOURCE };
  }

  /**
   * A Space binding (FAC-408 D-13): the company and Space checked with the person's company-wide
   * access, then their committed Space connection to it, which every read of the binding uses.
   * Without one, connect it from the configurator first: InferLab asks the person to confirm it.
   */
  async #spaceGatekeeper(address: { tenantSlug: string; spaceSlug: string })
      : Promise<{ class: DurableObjectClass<Gatekeeper<unknown>>; resource: SupportedResource }> {
    const space = readSpaceConfig(this.env);
    if ("off" in space) throw new Error(space.off);
    const account = accountStub(this.ctx, this.ctx.props.accountId);
    const company = await account.company();
    if (company.slug !== address.tenantSlug) throw named("NotFound", "That Space isn't in your company.");
    const workspace = company.workspaces.find(w => w.slug === address.spaceSlug);
    if (!workspace) throw named("NotFound", "You don't hold that Space.");
    const connectionId = await account.spaceConnectionFor(workspace.id);
    if (!connectionId) throw new Error("Connect this Space in InferLab first: use Connect in InferLab in the configurator.");
    const props: SpaceProps = {
      accountId: this.ctx.props.accountId, tenantId: company.tenantId, tenantSlug: company.slug,
      workspaceId: workspace.id, workspaceSlug: workspace.slug, connectionId,
    };
    return { class: this.ctx.exports.SpaceGatekeeper({ props }), resource: SPACE_RESOURCE };
  }

  async startResourceConfigurator(resourceUrlPattern: string): Promise<ResourceConfiguratorFrame> {
    if (resourceUrlPattern === SPACE_RESOURCE.urlPattern) {
      const space = readSpaceConfig(this.env);
      if ("off" in space) throw new Error(space.off);
      return { iframeHtml: SPACE_CONFIGURATOR_HTML,
        ui: new RpcStub(new SpaceConfiguratorUI(this.env, this.ctx.exports, this.ctx.props.accountId)) };
    }
    if (resourceUrlPattern === INFERLAB_MCP_RESOURCE.urlPattern || resourceUrlPattern === INFERCRM_RESOURCE.urlPattern) {
      return { iframeHtml: MCP_CONFIGURATOR_HTML, ui: new RpcStub(new InferlabMcpConfigurator(resourceUrlPattern === INFERCRM_RESOURCE.urlPattern ? "infercrm" : "inferlab")) };
    }
    if (resourceUrlPattern !== PROJECT_RESOURCE.urlPattern) {
      throw new Error(`Unsupported resource configurator type: ${resourceUrlPattern}`);
    }
    // The frame's only capability: turn a typed address into a canonical one. It reads no InferOps
    // data, so it can reveal nothing; binding checks the company, workspace and Project live.
    return { iframeHtml: PROJECT_CONFIGURATOR_HTML, ui: new RpcStub(new ProjectConfiguratorUI()) };
  }

  async revoke(): Promise<void> {
    // Its hooks go too (FAC-236), whatever signing out does: a disconnected connection delivers nothing.
    try {
      await forgetEventHooks(this.ctx.exports, this.ctx.props.accountId);
    } finally {
      await accountStub(this.ctx, this.ctx.props.accountId).revoke();
    }
  }

  async reconnect(): Promise<{ url: string }> {
    throw new Error("Disconnect InferLab operations, then connect it again.");
  }

  /**
   * Commits a Space connection the person confirmed in InferLab (FAC-408 D-13): the Workshop calls
   * this once it has checked that the browser that finished the hand-off is the account's owner.
   * Any other stage is a reconnect, which v1 doesn't do.
   */
  async commitReconnect(stageId: string): Promise<void> {
    const account = accountStub(this.ctx, this.ctx.props.accountId);
    if (!await account.hasSpaceStage(stageId)) throw new Error("Disconnect InferLab operations, then connect it again.");
    await account.commitSpaceConnection(stageId);
  }

  async getAuthenticatedEmail(): Promise<string | null> {
    return null;
  }

  /**
   * The Workshop's discovery editor (FAC-479) for one of `subject`'s apps, written with this, their
   * own operations connection, and never with their sign-in (inferops agent-integration rule 6).
   * Only a connection InferOps opened as an operations connection (FAC-435, the deployment's
   * INFERLAB_OPERATIONS_SECRET) is used: InferOps refuses discovery to any other InferOS session.
   * It acts for the person who connected it, so it refuses another person's subject.
   */
  async discoveryEditor(subject: GatekeeperSubject, spaceId: string, objectKey: string, sourceInstance: string,
      action: DiscoveryEditorAction): Promise<DiscoveryEditorReply> {
    if (!configOrThrow(this.env).operationsSecret) {
      throw new Error("Discovery needs an InferLab operations connection; this deployment has no INFERLAB_OPERATIONS_SECRET.");
    }
    const account = accountStub(this.ctx, this.ctx.props.accountId);
    const identity = await account.identity();
    if (!identity) throw new Error(CONNECTION_ENDED);
    if (identity.issuer !== subject.issuer || identity.subject !== subject.subject) {
      throw new Error("This InferLab operations connection belongs to another person.");
    }
    return account.discoveryEditor(spaceId, objectKey, sourceInstance, action);
  }

  async getAuthenticatedSubject(): Promise<GatekeeperSubject | null> {
    const identity = await accountStub(this.ctx, this.ctx.props.accountId).identity();
    return identity ? { issuer: identity.issuer, subject: identity.subject } : null;
  }

  /**
   * This person's verifier, for observer checks. Not RPC-validated, like every gatekeeper's: the
   * validator wraps a returned `Fetcher` in a Proxy that Workers RPC refuses to serialize.
   */
  @skipRpcValidation()
  async getVerifier(): Promise<Fetcher<GatekeeperUserVerifier>> {
    return this.ctx.exports.OperationsVerifier({ props: { accountId: this.ctx.props.accountId } });
  }

  /**
   * A Space binding needs the person's own confirm in InferLab: for the Space the configurator chose,
   * the InferLab hand-off's URL, which the Workshop opens as a pop-up. Nothing when the account
   * already holds a connection to it, or for any other resource.
   */
  async ensureResources(resourceUrlPatterns: string[]): Promise<{ url?: string }> {
    if (!resourceUrlPatterns.includes(SPACE_RESOURCE.urlPattern)) return {};
    const config = configOrThrow(this.env);
    const url = await accountStub(this.ctx, this.ctx.props.accountId).beginSpaceHandoff(spaceRedirectUriFor(config));
    return url ? { url } : {};
  }
}

// ── Observer verification: the OBSERVER's own connection ────────────────────────────────────────

/** What this vendor's verifier can answer, with its own person's token. */
export interface OperationsVerifierApi extends GatekeeperUserVerifier {
  /** For each subresource, whether this person can read it now. Throws when that can't be told. */
  canReadAll(subresources: string[]): Promise<boolean[]>;
}

/** A parsed subresource id this gatekeeper reports. */
type Reported =
  | { kind: "project"; tenantId: string; workspaceId: string; id: string }
  | { kind: "location"; tenantId: string; workspaceId: string; id: string }
  | { kind: "event"; tenantId: string; workspaceId: string; id: string }
  /** One named tool of an InferLab MCP binding (FAC-413); its id is the tool's name. */
  | { kind: "mcp-tool"; tenantId: string; workspaceId: string; id: string };

function projectSubresource(p: { tenantId: string; workspaceId: string; projectId: string }): string {
  return formatSubresourceId({ fragments: [
    { name: "tenant", id: p.tenantId }, { name: "workspace", id: p.workspaceId }, { name: "project", id: p.projectId },
  ] });
}

function locationSubresource(p: { tenantId: string; workspaceId: string }, locationId: string): string {
  return formatSubresourceId({ fragments: [
    { name: "tenant", id: p.tenantId }, { name: "workspace", id: p.workspaceId }, { name: "location", id: locationId },
  ] });
}

/** A committed InferOps event a hook received (FAC-408): its reader must be able to read it too. */
function eventSubresource(p: { tenantId: string; workspaceId: string }, eventId: string): string {
  return formatSubresourceId({ fragments: [
    { name: "tenant", id: p.tenantId }, { name: "workspace", id: p.workspaceId }, { name: "event", id: eventId },
  ] });
}

/** Decodes an id this gatekeeper reported; refuses anything else rather than guessing. */
export function parseReported(id: string): Reported {
  const refused = () => new Error("This connection was asked about a resource it never reports.");
  if (id === GLOBAL_SUBRESOURCE_ID) throw refused();
  let parsed: ReturnType<typeof parseSubresourceId>;
  try {
    parsed = parseSubresourceId(id);
  } catch {
    throw refused();
  }
  const [tenant, workspace, item, extra] = parsed.fragments;
  if (parsed.namespace !== undefined || extra || tenant?.name !== "tenant" || workspace?.name !== "workspace" ||
      !UUID.test(tenant.id) || !UUID.test(workspace.id)) throw refused();
  if (item?.name === "mcp-tool") {
    if (!isValidToolName(item.id)) throw refused();
    return { kind: item.name, tenantId: tenant.id, workspaceId: workspace.id, id: item.id };
  }
  if ((item?.name !== "project" && item?.name !== "location" && item?.name !== "event") || !UUID.test(item.id)) {
    throw refused();
  }
  return { kind: item.name, tenantId: tenant.id, workspaceId: workspace.id, id: item.id };
}

type VerifierProps = { accountId: string };

@validateRpc()
export class OperationsVerifier extends WorkerEntrypoint<Cloudflare.Env, VerifierProps> implements OperationsVerifierApi {
  /**
   * With this person's own token: a Project id needs `project.read`, a Location id `location.read`,
   * an event id that InferOps answers the event to them (`event:read`), all in the id's workspace and
   * company. A 200 is yes; a 403 or 404, or another company, is a
   * definite no. An outage or a session InferLab has ended throws: access can't be determined.
   *
   * An MCP tool id (FAC-413) is yes only when this person holds the Space and their own InferOps
   * MCP listing there includes the tool as shareable (`isShareableTool`). One listing per Space.
   */
  async canReadAll(subresources: string[]): Promise<boolean[]> {
    const account = accountStub(this.ctx, this.ctx.props.accountId);
    const identity = await account.identity();
    if (!identity) return subresources.map(() => false);
    const reported = subresources.map(parseReported);
    const shareable = await this.#shareableTools(account, identity.tenantId,
      reported.filter(r => r.kind === "mcp-tool"));
    return Promise.all(reported.map(async r => {
      if (r.tenantId !== identity.tenantId) return false;
      if (r.kind === "mcp-tool") return shareable.get(r.workspaceId)?.has(r.id) ?? false;
      const path = r.kind === "project" ? `/project/projects/${r.id}`
        : r.kind === "location" ? `/project/locations/${r.id}` : `/dispatch/events/${r.id}`;
      return account.canRead(path, r.workspaceId);
    }));
  }

  /** Per Space this person holds, the asked-about tools their own listing shares. */
  async #shareableTools(account: ReturnType<typeof accountStub>, tenantId: string, tools: Reported[])
      : Promise<Map<string, Set<string>>> {
    const bySpace = new Map<string, string[]>();
    // Another company's ids are already answered no by `canReadAll`; only held Spaces are listed.
    for (const t of tools) bySpace.set(t.workspaceId, [...(bySpace.get(t.workspaceId) ?? []), t.id]);
    const result = new Map<string, Set<string>>();
    if (bySpace.size === 0) return result;
    const company = await account.company();
    if (company.tenantId !== tenantId) return result;
    const held = new Set(company.workspaces.map(space => space.id));
    const { creds } = await account.getCredentials();
    const endpoint = inferlabMcpEndpoint(this.env);
    await Promise.all([...bySpace].filter(([space]) => held.has(space)).map(async ([space, names]) => {
      result.set(space, await shareableToolsOf(this.env, endpoint, creds.token, space, names));
    }));
    return result;
  }
}

// ── The facet: one Project ─────────────────────────────────────────────────────────────────────

type ProjectProps = {
  accountId: string;
  tenantId: string;
  tenantSlug: string;
  workspaceId: string;
  workspaceSlug: string;
  projectId: string;
};

/** A review request waiting for the person's decision, in this facet's own storage. */
type PendingReview = { locationId: string; expectedRevision: string; idempotencyKey: string; intentId?: string };
type StoredReview = { actionId: number; request: ReviewRequest; attempted?: boolean };
const REVIEW_PREFIX = "review-request:";
const ACTION_INTENT_PREFIX = "review-action-intent:";

const PENDING_PREFIX = "pending-review:";
const NEXT_ACTION_KEY = "next-action";
/**
 * This binding's own random id, made on first use and kept in the facet's own storage. Facets get
 * no id of their own (they carry the workspace's), so two bindings in one workspace would
 * otherwise derive the same idempotency keys.
 */
const BINDING_ID_KEY = "binding-id";

@validateRpc()
export class ProjectGatekeeper extends DurableObject<Cloudflare.Env, ProjectProps> implements Gatekeeper<ProjectSession> {
  readonly #creds = new CredentialSource<CallCredentials>({
    account: () => accountStub(this.ctx, this.ctx.props.accountId),
    isAuthError: error => error instanceof InferOpsApiError && error.status === 401,
    expiredMessage: EXPIRED,
    vendorId: VENDOR_ID,
  });

  async describe(): Promise<ResourceDescription> {
    const p = this.ctx.props;
    return {
      url: `inferops://${p.tenantSlug}.${p.workspaceSlug}/project/project/${p.projectId}`,
      title: "InferOps Project",
      snippet: `Project ${p.projectId} in Space ${p.workspaceSlug}`,
      suggestedBindingName: "INFEROPS_PROJECT",
      tsType: "ProjectSession",
      hookTsType: "ProjectEventHook",
    };
  }

  async getTypeScriptTypes(): Promise<string> {
    return TYPES_CODE;
  }

  async getAutoApprovableActions(): Promise<ActionKind[]> {
    return [REQUEST_REVIEW_KIND];
  }

  @skipRpcValidation()
  async startSession(approvalQueue: RpcStub<ApprovalQueue>): Promise<ProjectSession> {
    // The session reaches InferOps only through these closures: none of them is an RPC method of
    // this facet, so nothing holding the facet stub can make an arbitrary InferOps call.
    return new ProjectSessionImpl(approvalQueue.dup(), this.#access());
  }

  /** The closures a session or a hook delivery reaches InferOps through. */
  #access(): FacetAccess {
    return {
      props: this.ctx.props,
      call: (path, parse, options) => this.#call(path, parse, options),
      pendingReviews: () => this.#pendingReviews(),
      queueReview: (locationId, expectedRevision) => this.#queueReview(locationId, expectedRevision),
      lookupReview: id => this.ctx.storage.kv.get<StoredReview>(REVIEW_PREFIX + id),
      prepareReview: (locationId, revision, intentId) => this.#prepareReview(locationId, revision, intentId),
      updateReview: (id, result) => this.#updateReview(id, result),
      subscribe: (queue, hook, types) => this.#subscribe(queue, hook, types),
    };
  }

  /**
   * Bind a hook on this Project's events (FAC-236): through the Workshop, which keeps it disabled
   * until the user enables it. Its scope is this binding's, carried by the controller's props.
   */
  async #subscribe(queue: RpcStub<ApprovalQueue>, hook: RpcStub<ProjectEventHookTarget>,
                   requested: unknown): Promise<void> {
    const p = this.ctx.props;
    const types = hookTypesOf(requested);
    if (!receivesEventsFor(this.env, p.workspaceId)) throw new Error(EVENTS_NOT_CONFIGURED);
    // Refuses before the user is asked if the person can't read the Project now.
    await this.#call(`/project/projects/${p.projectId}`, projectOf);
    using delivery: RpcStub<ProjectEventDelivery> = await this.ctx.restore({ kind: "project-events" });
    const controller = this.ctx.exports.ProjectEventHookController({ props: {
      key: crypto.randomUUID(), accountId: p.accountId, tenantId: p.tenantId, workspaceId: p.workspaceId,
      projectId: p.projectId, types, delivery,
    } });
    // @ts-expect-error Workers widens the controller's hook type across bindHook RPC.
    await queue.bindHook(controller, hook, eventHookDescription(p.projectId, types));
  }

  /** The target of a hook's delivery stub, minted by `#subscribe`. */
  [restore](_params: { kind: "project-events" }): ProjectEventDelivery {
    return new ProjectEventDeliveryImpl(this.#access());
  }

  /** One InferOps call with the person's own, current token. */
  async #call<T>(path: string, parse: (value: unknown) => T, options: {
    method?: "GET" | "POST"; idempotencyKey?: string; body?: unknown;
  } = {}): Promise<T> {
    const config = configOrThrow(this.env);
    try {
      return await this.#creds.run(async creds => parse(await apiRequest(inferLabTarget(config), creds.token, path, {
        ...options, workspaceId: this.ctx.props.workspaceId,
      })), { replayable: (options.method ?? "GET") === "GET" || options.idempotencyKey !== undefined });
    } catch (error) {
      throw toGadgetError(error);
    }
  }

  /** Pending review requests, for simulation: reads show them as requested until decided. */
  #pendingReviews(): Map<string, PendingReview> {
    const pending = new Map<string, PendingReview>();
    for (const [, value] of this.ctx.storage.kv.list<PendingReview>({ prefix: PENDING_PREFIX })) {
      pending.set(value.locationId, value);
    }
    return pending;
  }

  /** This binding's random id (32 hex), made once and kept in its own storage. */
  #bindingId(): string {
    const existing = this.ctx.storage.kv.get<string>(BINDING_ID_KEY);
    if (existing) return existing;
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    const id = Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
    this.ctx.storage.kv.put(BINDING_ID_KEY, id);
    return id;
  }

  /** Records a review request and returns its action id. */
  #queueReview(locationId: string, expectedRevision: string): number {
    const actionId = (this.ctx.storage.kv.get<number>(NEXT_ACTION_KEY) ?? 0) + 1;
    this.ctx.storage.kv.put(NEXT_ACTION_KEY, actionId);
    // Derived from this binding and the action, so a retried apply of the same action replays
    // InferOps' committed receipt, and two bindings never send the same key.
    const idempotencyKey = `inferos-${this.#bindingId()}-${actionId}`;
    this.ctx.storage.kv.put(`${PENDING_PREFIX}${actionId}`, { locationId, expectedRevision, idempotencyKey });
    return actionId;
  }

  #prepareReview(locationId: string, expectedRevision: string, intentId: string): { stored: StoredReview; submit: boolean } {
    const existing = this.ctx.storage.kv.get<StoredReview>(REVIEW_PREFIX + intentId);
    if (existing) {
      if (existing.request.locationId !== locationId || existing.request.expectedRevision !== expectedRevision)
        throw named("IdempotencyConflict", "This review intent was used with different input.");
      const submit = existing.request.result.status === "unknown";
      if (submit) this.#updateReview(intentId, { status: "pending" });
      return { stored: existing, submit };
    }
    const actionId = this.#queueReview(locationId, expectedRevision);
    const pending = this.ctx.storage.kv.get<PendingReview>(PENDING_PREFIX + actionId)!;
    this.ctx.storage.kv.put(PENDING_PREFIX + actionId, { ...pending, intentId });
    this.ctx.storage.kv.put(ACTION_INTENT_PREFIX + actionId, intentId);
    const stored: StoredReview = { actionId, request: {
      id: intentId, locationId, expectedRevision, createdAt: new Date().toISOString(), result: { status: "pending" },
    } };
    this.ctx.storage.kv.put(REVIEW_PREFIX + intentId, stored);
    return { stored, submit: true };
  }

  #updateReview(intentId: string, result: ReviewRequest["result"]): void {
    const stored = this.ctx.storage.kv.get<StoredReview>(REVIEW_PREFIX + intentId);
    if (!stored || stored.request.result.status === "committed" || stored.request.result.status === "rejected") return;
    this.ctx.storage.kv.put(REVIEW_PREFIX + intentId, { ...stored, request: { ...stored.request, result } });
  }

  @skipRpcValidation()
  async applyAction(actionId: number, _cache?: unknown): Promise<void> {
    const pending = this.ctx.storage.kv.get<PendingReview>(PENDING_PREFIX + actionId);
    const intentId = this.ctx.storage.kv.get<string>(ACTION_INTENT_PREFIX + actionId);
    const stored = intentId ? this.ctx.storage.kv.get<StoredReview>(REVIEW_PREFIX + intentId) : undefined;
    const locationId = pending?.locationId ?? stored?.request.locationId;
    if (!locationId) throw new Error(`Unknown action: ${actionId}`);
    // Recheck the bound resource before execution or returning a previously committed result.
    await this.#call(`/project/projects/${this.ctx.props.projectId}`, projectOf);
    const location = await this.#call(`/project/locations/${locationId}`, locationOf);
    if (location.project.id !== this.ctx.props.projectId || location.ref.tenantId !== this.ctx.props.tenantId)
      throw named("NotFound", "Not found.");
    if (stored?.request.result.status === "committed") return;
    if (!pending || stored?.request.result.status === "rejected") throw new Error(`Unknown action: ${actionId}`);
    if (pending.intentId && stored) {
      this.ctx.storage.kv.put(REVIEW_PREFIX + pending.intentId, { ...stored, attempted: true });
      this.#updateReview(pending.intentId, { status: "unknown" });
    }
    const receipt = await this.#call(`/project/locations/${pending.locationId}/review-request`, value =>
      pending.intentId ? reviewReceiptOf(value, this.ctx.props.tenantId, pending.locationId, pending.idempotencyKey) : value, {
      method: "POST", idempotencyKey: pending.idempotencyKey, body: { expectedRevision: pending.expectedRevision },
    });
    if (pending.intentId) this.#updateReview(pending.intentId, {
      status: "committed", receipt: reviewReceiptOf(receipt, this.ctx.props.tenantId, pending.locationId, pending.idempotencyKey),
    });
    this.ctx.storage.kv.delete(PENDING_PREFIX + actionId);
  }

  async rejectAction(actionId: number): Promise<void> {
    const pending = this.ctx.storage.kv.get<PendingReview>(PENDING_PREFIX + actionId);
    if (pending?.intentId) {
      const stored = this.ctx.storage.kv.get<StoredReview>(REVIEW_PREFIX + pending.intentId);
      // Once an attempt might have reached the source, a rejection cannot prove no effect.
      if (stored?.attempted) {
        this.#updateReview(pending.intentId, { status: "unknown" });
        return;
      }
      this.#updateReview(pending.intentId, { status: "rejected" });
    }
    this.ctx.storage.kv.delete(PENDING_PREFIX + actionId);
  }

  async revertAction(_actionId: number): Promise<{ message: string; canRetry: boolean }> {
    return { message: "A requested review can't be withdrawn from InferOS.", canRetry: false };
  }

  readonly #verifyObserverAccess = observerAccessVerifier({
    hasCollectionAccess: async (verifier: Fetcher<OperationsVerifierApi>, subresources) =>
      verifier.canReadAll([...subresources]),
  });

  async getHistoricalSubresources(): Promise<string[]> {
    return [];
  }

  async verifyObserverAccess(observers: { id: string; verifier: Fetcher<GatekeeperUserVerifier> }[],
                             subresources: string[]): Promise<{ allowedObserverIds: string[] }> {
    // Only ids of this binding's company and workspace; anything else was never reported here.
    for (const id of subresources) {
      const r = parseReported(id);
      if (r.tenantId !== this.ctx.props.tenantId || r.workspaceId !== this.ctx.props.workspaceId) {
        throw new Error("This connection was asked about a resource it never reports.");
      }
    }
    return this.#verifyObserverAccess(observers, subresources);
  }

  async addObserver(_id: string, _verifier: Fetcher<GatekeeperUserVerifier>): Promise<void> {}

  async removeObserver(_id: string): Promise<void> {}
}

/** What a session may do through its facet. */
type FacetAccess = {
  props: ProjectProps;
  call<T>(path: string, parse: (value: unknown) => T,
          options?: { method?: "GET" | "POST"; idempotencyKey?: string; body?: unknown }): Promise<T>;
  pendingReviews(): Map<string, PendingReview>;
  queueReview(locationId: string, expectedRevision: string): number;
  lookupReview(id: string): StoredReview | undefined;
  prepareReview(locationId: string, revision: string, intentId: string): { stored: StoredReview; submit: boolean };
  updateReview(id: string, result: ReviewRequest["result"]): void;
  subscribe(queue: RpcStub<ApprovalQueue>, hook: RpcStub<ProjectEventHookTarget>, types: unknown): Promise<void>;
};

/** What a read reports: required, so no observation can leave its subresources out. */
type Observation = ObservationDescription & { subresources: string[] };

class ProjectSessionImpl extends RpcTarget implements ProjectSession {
  readonly #queue: RpcStub<ApprovalQueue>;
  readonly #gk: FacetAccess;

  constructor(queue: RpcStub<ApprovalQueue>, gk: FacetAccess) {
    super();
    this.#queue = queue;
    this.#gk = gk;
  }

  [Symbol.dispose](): void {
    this.#queue[Symbol.dispose]();
  }

  get #props(): ProjectProps {
    return this.#gk.props;
  }

  async #observe(observation: Observation): Promise<void> {
    await this.#queue.authorizeObservation(observation);
  }

  #project(): string {
    return projectSubresource(this.#props);
  }

  /** A Location as read, with any pending request shown as requested (simulation). */
  #simulated(location: LocationRecord): Location {
    const pending = this.#gk.pendingReviews().has(location.ref.id);
    return pending ? { ...location, review: { status: "requested" } } : location;
  }

  async getProject(): Promise<Project> {
    const project: ProjectRecord = await this.#gk.call(`/project/projects/${this.#props.projectId}`, projectOf);
    await this.#observe({
      title: "Read an InferOps Project",
      description: `Read Project ${project.key}.`,
      containsRestrictedData: true,
      subresources: [this.#project()],
    });
    return project;
  }

  async listLocations(options?: { cursor?: string; limit?: number }): Promise<LocationPage> {
    const limit = Math.min(100, Math.max(1, Math.trunc(options?.limit ?? 50)));
    const query = new URLSearchParams({ project: this.#props.projectId, limit: String(limit) });
    if (options?.cursor) query.set("cursor", options.cursor);
    const page = await this.#gk.call(`/project/locations?${query}`, locationPageOf);
    // Only this Project's Locations, whatever came back.
    const items = page.items.filter(l => l.project.id === this.#props.projectId).map(l => this.#simulated(l));
    await this.#observe({
      title: "Listed InferOps Locations",
      description: `Listed ${items.length} Location${items.length === 1 ? "" : "s"} of the Project.`,
      containsRestrictedData: true,
      subresources: [this.#project(), ...items.map(l => locationSubresource(this.#props, l.ref.id))],
    });
    return { items, ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) };
  }

  async getLocation(locationId: string): Promise<Location> {
    const id = locationId.toLowerCase();
    if (!UUID.test(id)) throw named("NotFound", "Not found.");
    const location = await this.#gk.call(`/project/locations/${id}`, locationOf);
    // A Location of another Project is not this binding's: the same answer as one that doesn't exist.
    if (location.project.id !== this.#props.projectId) throw named("NotFound", "Not found.");
    const shown = this.#simulated(location);
    await this.#observe({
      title: "Read an InferOps Location",
      description: `Read Location ${location.name}.`,
      containsRestrictedData: true,
      subresources: [this.#project(), locationSubresource(this.#props, id)],
    });
    return shown;
  }

  async getLocationReviewDecision(locationId: string): Promise<LocationReviewDecision | null> {
    const id = locationId.toLowerCase();
    if (!UUID.test(id)) throw named("NotFound", "Not found.");
    const location = await this.#gk.call(`/project/locations/${id}`, locationOf);
    if (location.project.id !== this.#props.projectId || location.project.tenantId !== this.#props.tenantId || location.ref.id !== id ||
        location.ref.tenantId !== this.#props.tenantId)
      throw named("NotFound", "Not found.");
    const decision = await this.#gk.call(`/project/locations/${id}/review-decision`,
      value => locationReviewDecisionOf(value, this.#props.tenantId, id));
    await this.#observe({
      title: "Read an InferOps Location review decision",
      description: "Read the recorded human decision for a Location.",
      containsRestrictedData: true,
      subresources: [this.#project(), locationSubresource(this.#props, id)],
    });
    return decision;
  }

  async requestReview(locationId: string, expectedRevision: string): Promise<void> {
    const id = locationId.toLowerCase();
    if (!UUID.test(id)) throw named("NotFound", "Not found.");
    if (!/^(0|[1-9][0-9]{0,19})$/.test(expectedRevision)) throw new Error("expectedRevision must be a revision you read.");
    // Confirms the Location is this Project's before asking; a read for the action, not an observation.
    const location = await this.#gk.call(`/project/locations/${id}`, locationOf);
    if (location.project.id !== this.#props.projectId) throw named("NotFound", "Not found.");
    const actionId = this.#gk.queueReview(id, expectedRevision);
    await this.#queue.submitAction(actionId, {
      title: "Request a Location review",
      description: `Request a review of Location ${location.name} (revision ${expectedRevision}).`,
      implementsRevert: false,
      actionKind: REQUEST_REVIEW_KIND,
      // A request, not an approval: none of the opt-out rules applies, and InferOps checks
      // location:write and location:read itself.
      autoApprovable: true,
    });
  }

  async requestReviewWithReceipt(locationId: string, expectedRevision: string, intentId: string): Promise<ReviewRequest> {
    const id = locationId.toLowerCase();
    if (!UUID.test(id) || !UUID.test(intentId)) throw named("NotFound", "Not found.");
    if (!/^(0|[1-9][0-9]{0,19})$/.test(expectedRevision)) throw new Error("expectedRevision must be a revision you read.");
    await this.getProject();
    const location = await this.getLocation(id);
    const { stored, submit } = this.#gk.prepareReview(id, expectedRevision, intentId);
    if (submit) {
      try {
        await this.#queue.submitAction(stored.actionId, {
          title: "Request a Location review",
          description: `Request a review of Location ${location.name} (revision ${expectedRevision}).`,
          fields: [{ label: "Review intent", kind: "json", value: JSON.stringify({ intentId, locationId: id, expectedRevision }) }],
          descriptionIsComplete: true,
          implementsRevert: false, actionKind: REQUEST_REVIEW_KIND, autoApprovable: true,
        });
      } catch (error) {
        this.#gk.updateReview(intentId, { status: "unknown" });
        throw error;
      }
    }
    return this.getReviewRequest(intentId);
  }

  async getReviewRequest(intentId: string): Promise<ReviewRequest> {
    if (!UUID.test(intentId)) throw named("NotFound", "Not found.");
    // Check current Project access even when no request exists; cached outcomes confer no access.
    await this.getProject();
    const stored = this.#gk.lookupReview(intentId);
    if (!stored) throw named("NotFound", "Not found.");
    await this.getLocation(stored.request.locationId);
    return stored.request;
  }

  async subscribe(hook: RpcStub<ProjectEventHookTarget>,
                  types?: (ProjectEventType | ProjectBusinessEventType)[]): Promise<void> {
    await this.#gk.subscribe(this.#queue, hook, types);
  }
}

/**
 * The types a hook asked for: the review request when it named none, else each distinct type it
 * named, every one a Project hook may watch. Anything else is refused before the user is asked.
 */
function hookTypesOf(requested: unknown): (ProjectEventType | ProjectBusinessEventType)[] {
  if (requested === undefined) return [...EVENT_TYPES];
  const allowed = PROJECT_HOOK_TYPES as readonly unknown[];
  if (!Array.isArray(requested) || requested.length === 0 || !requested.every(t => allowed.includes(t))) {
    throw new TypeError(`types must name at least one of: ${PROJECT_HOOK_TYPES.join(", ")}.`);
  }
  return [...new Set(requested as (ProjectEventType | ProjectBusinessEventType)[])];
}

/** What a delivery drops instead of disclosing: the person can't read it now, or isn't connected. */
const UNDISCLOSED = new Set(["NotFound", "Forbidden", "ConnectionExpired"]);

/**
 * A hook's delivery (FAC-236): the binding's facet, which hands an event to one firing only if it
 * is this binding's company and workspace, the Location is this Project's, and the connected person
 * can read it now with their own token. The firing's approval queue authorizes the observation
 * and backs the Project session the hook receives.
 */
@validateRpc()
class ProjectEventDeliveryImpl extends RpcTarget implements ProjectEventDelivery {
  readonly #gk: FacetAccess;

  constructor(gk: FacetAccess) {
    super();
    this.#gk = gk;
  }

  async deliver(callback: RpcStub<ProjectEventHookTarget>, approvalQueue: RpcStub<ApprovalQueue>,
                event: StoredEvent): Promise<void> {
    const p = this.#gk.props;
    if (event.tenantId !== p.tenantId || event.workspaceId !== p.workspaceId) return;
    if (isBusinessEvent(event)) return this.#deliverBusiness(callback, approvalQueue, event);
    let location: LocationRecord;
    try {
      // Admission now, as the person: never the platform's delivery, never an earlier read.
      location = await this.#gk.call(`/project/locations/${event.locationId}`, locationOf);
    } catch (error) {
      if (UNDISCLOSED.has((error as Error).name)) return;
      throw error;
    }
    if (location.project.id !== p.projectId) return;
    await approvalQueue.authorizeObservation({
      title: "Received an InferOps event",
      description: `A review was requested for Location ${location.name}.`,
      containsRestrictedData: true,
      subresources: [projectSubresource(p), locationSubresource(p, location.ref.id)],
    });
    // Owns its queue: released when receiveEvent() returns.
    using project = new ProjectSessionImpl(approvalQueue.dup(), this.#gk);
    const pending = this.#gk.pendingReviews().has(location.ref.id);
    await callback.receiveEvent({
      eventId: event.eventId, type: event.type, occurredAt: event.occurredAt,
      workspaceId: event.workspaceId,
      location: pending ? { ...location, review: { status: "requested" } } : location,
      revision: event.revision, project,
    } satisfies ProjectEvent);
  }

  /**
   * A business change (FAC-408): the event re-read now with the person's own token, which InferOps
   * answers only in its own Space and only to someone who may read events there, and their Project
   * read too. It must still be this binding's Project, and say what was stored; the hook receives
   * InferOps' answer, not the delivery's copy.
   */
  async #deliverBusiness(callback: RpcStub<ProjectEventHookTarget>, approvalQueue: RpcStub<ApprovalQueue>,
                         event: BusinessEvent): Promise<void> {
    const p = this.#gk.props;
    if (event.projectId !== p.projectId) return;
    let current: BusinessEvent;
    try {
      current = await this.#gk.call(`/dispatch/events/${event.eventId}`, businessEventOf);
      await this.#gk.call(`/project/projects/${p.projectId}`, projectOf);
    } catch (error) {
      if (UNDISCLOSED.has((error as Error).name)) return;
      throw error;
    }
    if (current.eventId !== event.eventId || current.type !== event.type || current.tenantId !== p.tenantId
        || current.workspaceId !== p.workspaceId || current.projectId !== p.projectId
        || current.resource.kind !== event.resource.kind || current.resource.id !== event.resource.id) return;
    await approvalQueue.authorizeObservation({
      title: "Received an InferOps event",
      description: `A change in Project ${p.projectId}: ${current.type}.`,
      containsRestrictedData: true,
      subresources: [projectSubresource(p), eventSubresource(p, current.eventId)],
    });
    // Owns its queue: released when receiveEvent() returns.
    using project = new ProjectSessionImpl(approvalQueue.dup(), this.#gk);
    await callback.receiveEvent({
      eventId: current.eventId, type: current.type as ProjectBusinessEventType, occurredAt: current.occurredAt,
      workspaceId: current.workspaceId, resource: current.resource, revision: current.revision,
      dataVersion: current.dataVersion, data: current.data, project,
    } satisfies ProjectBusinessEvent);
  }
}

/**
 * InferOps' answer to `GET /dispatch/events/:id`, as a business event: an `inferlab.committed-event`
 * v2 of a business type, or v3 of a type only v3 has, or it throws as unreadable.
 */
function businessEventOf(body: unknown): BusinessEvent {
  if (!isCommittedBusinessEvent(body)) throw new Error("InferOps answered an unreadable event");
  const e = body as Record<string, unknown> & { resource: { kind: string; id: string } };
  const type = e.type as BusinessEventType;
  const data = e.data as EventData;
  const id = UUID.test(e.resource.id) ? e.resource.id.toLowerCase() : e.resource.id;
  return {
    eventId: (e.eventId as string).toLowerCase(), type, occurredAt: e.occurredAt as string,
    tenantId: (e.tenantId as string).toLowerCase(), workspaceId: (e.workspaceId as string).toLowerCase(),
    resource: { kind: e.resource.kind, id }, projectId: businessProjectId(type, id, data),
    revision: e.resourceRevision as string, dataVersion: e.dataVersion as number, data,
  };
}

// ── A Space, read-only, through its own Space connection (FAC-408 D-13) ───────────────────────

type SpaceProps = {
  accountId: string; tenantId: string; tenantSlug: string; workspaceId: string; workspaceSlug: string;
  /** The committed Space connection whose own token every read and every delivery uses. */
  connectionId: string;
};

/** The Space subresource every Space read and delivery reports. Only the owner is ever admitted. */
function spaceSubresource(p: { tenantId: string; workspaceId: string }): string {
  return formatSubresourceId({ fragments: [
    { name: "tenant", id: p.tenantId }, { name: "workspace", id: p.workspaceId }, { name: "space", id: p.workspaceId },
  ] });
}

const SPACE_ENDED = "This Space connection has ended, or was revoked in InferLab. Connect the Space again from the Workshop.";

/** The Space configurator's capability: the address's shape, this account's connection to it, and the choice. */
class SpaceConfiguratorUI extends RpcTarget {
  constructor(private readonly env: Cloudflare.Env, private readonly exports: Cloudflare.Exports,
              private readonly accountId: string) { super(); }

  async resourceUrl(address: string | null | undefined): Promise<string> {
    const parsed = typeof address === "string" ? parseSpaceAddress(address.trim()) : null;
    if (!parsed) throw new Error("That isn't an InferOps Space address.");
    return `inferops://${parsed.tenantSlug}.${parsed.spaceSlug}/space`;
  }

  async status(address: string | null | undefined): Promise<{ state: "connected" | "needsConnection" }> {
    const { account, space } = await this.#space(address);
    return { state: await account.spaceConnectionFor(space.id) ? "connected" : "needsConnection" };
  }

  /**
   * This account's Space Hooks on the Space, each active only while it was bound through the
   * Space's current connection; one bound through an earlier connection says why it is inactive.
   */
  async hooks(address: string | null | undefined)
      : Promise<{ types: string[]; active: boolean; reason?: string }[]> {
    const { account, space } = await this.#space(address);
    const current = await account.spaceConnectionFor(space.id);
    const hooks = await eventDriver(this.exports).spaceHooks(this.accountId, space.id);
    return hooks.map(h => h.connectionId !== null && h.connectionId === current
      ? { types: h.types, active: true }
      : { types: h.types, active: false, reason: current ? SPACE_REBOUND : SPACE_ENDED });
  }

  async choose(address: string | null | undefined): Promise<void> {
    const { account, space } = await this.#space(address);
    await account.chooseSpace(space.id);
  }

  /** The Space the address names, checked with the person's company-wide access: theirs, in their company. */
  async #space(address: string | null | undefined) {
    const parsed = typeof address === "string" ? parseSpaceAddress(address.trim()) : null;
    if (!parsed) throw new Error("That isn't an InferOps Space address.");
    const account = this.exports.OperationsAccount.get(this.exports.OperationsAccount.idFromString(this.accountId));
    const company = await account.company();
    const space = company.workspaces.find(w => w.slug === parsed.spaceSlug);
    if (company.slug !== parsed.tenantSlug || !space) throw named("NotFound", "You don't hold that Space in your company.");
    return { account, space };
  }
}

/** What a Space session or a Space Hook delivery reaches InferOps through: the connection's reads only. */
type SpaceAccess = {
  props: SpaceProps;
  read<T>(path: string, parse: (value: unknown) => T): Promise<T>;
  subscribe(queue: RpcStub<ApprovalQueue>, hook: RpcStub<SpaceEventHook>, types: unknown): Promise<void>;
};

/**
 * One Space binding. Owner-only: the connection is the person's own confirm in InferLab, so no
 * observer or collaborator is ever admitted. It holds no token: each read asks the person's
 * OperationsAccount, which calls InferOps with the connection's token.
 */
@validateRpc()
export class SpaceGatekeeper extends DurableObject<Cloudflare.Env, SpaceProps> implements Gatekeeper<SpaceSession> {
  async describe(): Promise<ResourceDescription> {
    const p = this.ctx.props;
    return {
      url: `inferops://${p.tenantSlug}.${p.workspaceSlug}/space`,
      title: "InferOps Space (read-only)",
      snippet: `Space ${p.workspaceSlug}: business summary, invoices and CRM deals`,
      suggestedBindingName: "INFEROPS_SPACE",
      tsType: "SpaceSession",
      hookTsType: "SpaceEventHook",
    };
  }

  async getTypeScriptTypes(): Promise<string> {
    return TYPES_CODE;
  }

  async getAutoApprovableActions(): Promise<ActionKind[]> {
    return [];
  }

  @skipRpcValidation()
  async startSession(approvalQueue: RpcStub<ApprovalQueue>): Promise<SpaceSession> {
    return new SpaceSessionImpl(approvalQueue.dup(), this.#access());
  }

  #access(): SpaceAccess {
    return {
      props: this.ctx.props,
      read: (path, parse) => this.#read(path, parse),
      subscribe: (queue, hook, types) => this.#subscribe(queue, hook, types),
    };
  }

  /** One read with the Space connection's own token, as the error a Gadget is documented to see. */
  async #read<T>(path: string, parse: (value: unknown) => T): Promise<T> {
    const p = this.ctx.props;
    // Unwrapped by hand: RPC's mapped type turns `unknown` into `never`.
    const outcome = await accountStub(this.ctx, p.accountId).spaceRead(p.connectionId, path) as
      { body: unknown } | { refused: 403 | 404 } | { ended: true };
    if ("ended" in outcome) {
      // The Space was connected again since this was bound: say so, not that the Space is gone.
      const current = await accountStub(this.ctx, p.accountId).spaceConnectionFor(p.workspaceId);
      throw named("ConnectionExpired", current && current !== p.connectionId ? SPACE_REBOUND : SPACE_ENDED);
    }
    if ("refused" in outcome) {
      throw outcome.refused === 404 ? named("NotFound", "Not found.")
        : named("Forbidden", "This Space connection doesn't allow this.");
    }
    return parse(outcome.body);
  }

  /**
   * Bind a Space Hook through the Workshop, which keeps it disabled until the user enables it. It is
   * matched by this Space and its types alone, with no Project, and carries this binding's connection.
   */
  async #subscribe(queue: RpcStub<ApprovalQueue>, hook: RpcStub<SpaceEventHook>, requested: unknown): Promise<void> {
    const p = this.ctx.props;
    const types = spaceHookTypesOf(requested);
    if (!receivesEventsFor(this.env, p.workspaceId)) throw new Error(EVENTS_NOT_CONFIGURED);
    // Refuses before the user is asked if the connection can't read the Space now.
    await this.#read("/metrics/business-summary", value => value);
    using delivery: RpcStub<ProjectEventDelivery> = await this.ctx.restore({ kind: "space-events" });
    const controller = this.ctx.exports.ProjectEventHookController({ props: {
      key: crypto.randomUUID(), accountId: p.accountId, tenantId: p.tenantId, workspaceId: p.workspaceId,
      projectId: "", scope: "space", connectionId: p.connectionId, types, delivery,
    } });
    // @ts-expect-error Workers widens the controller's hook type across bindHook RPC.
    await queue.bindHook(controller, hook, spaceHookDescription(p.workspaceId, types));
  }

  /** The target of a Space Hook's delivery stub, minted by `#subscribe`. */
  [restore](_params: { kind: "space-events" }): ProjectEventDelivery {
    return new SpaceEventDeliveryImpl(this.#access());
  }

  @skipRpcValidation()
  async applyAction(actionId: number, _cache?: unknown): Promise<void> {
    throw new Error(`Unknown action: ${actionId}`);
  }

  async rejectAction(_actionId: number): Promise<void> {}

  async revertAction(_actionId: number): Promise<{ message: string; canRetry: boolean }> {
    return { message: "A Space connection only reads.", canRetry: false };
  }

  async getHistoricalSubresources(): Promise<string[]> {
    return [];
  }

  /** Owner-only: nobody else is admitted to what this connection read. */
  async verifyObserverAccess(_observers: { id: string; verifier: Fetcher<GatekeeperUserVerifier> }[],
                             _subresources: string[]): Promise<{ allowedObserverIds: string[] }> {
    return { allowedObserverIds: [] };
  }

  async addObserver(_id: string, _verifier: Fetcher<GatekeeperUserVerifier>): Promise<void> {
    throw new Error("A Space connection is used only by the person who made it.");
  }

  async removeObserver(_id: string): Promise<void> {}
}

/** An InferOps answer a Gadget receives as is, read-only: a JSON object, or it is unreadable. */
function recordOf(value: unknown): InferOpsRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new InferOpsApiError(502, null, "InferOps returned a malformed record.");
  return value as InferOpsRecord;
}

class SpaceSessionImpl extends RpcTarget implements SpaceSession {
  readonly #queue: RpcStub<ApprovalQueue>;
  readonly #gk: SpaceAccess;

  constructor(queue: RpcStub<ApprovalQueue>, gk: SpaceAccess) {
    super();
    this.#queue = queue;
    this.#gk = gk;
  }

  [Symbol.dispose](): void {
    this.#queue[Symbol.dispose]();
  }

  async #observe(title: string, description: string): Promise<void> {
    await this.#queue.authorizeObservation({
      title, description, containsRestrictedData: true, subresources: [spaceSubresource(this.#gk.props)],
    });
  }

  async getBusinessSummary(): Promise<InferOpsRecord> {
    const summary = await this.#gk.read("/metrics/business-summary", recordOf);
    await this.#observe("Read an InferOps Space summary", `Read the business summary of Space ${this.#gk.props.workspaceSlug}.`);
    return summary;
  }

  async listInvoices(): Promise<InferOpsRecord> {
    const invoices = await this.#gk.read("/invoices", recordOf);
    await this.#observe("Listed InferOps invoices", `Listed the invoices of Space ${this.#gk.props.workspaceSlug}.`);
    return invoices;
  }

  async getInvoice(invoiceId: string): Promise<InferOpsRecord> {
    const id = invoiceId.toLowerCase();
    if (!UUID.test(id)) throw named("NotFound", "Not found.");
    const invoice = await this.#gk.read(`/invoices/${id}`, recordOf);
    await this.#observe("Read an InferOps invoice", `Read invoice ${id}.`);
    return invoice;
  }

  async getDeal(dealId: string): Promise<InferOpsRecord> {
    // A CRM id as InferOps takes it (`CrmIdSchema`): case-sensitive, so kept verbatim.
    const id = dealId;
    if (typeof id !== "string" || !CRM_ID.test(id)) throw named("NotFound", "Not found.");
    const deal = await this.#gk.read(`/crm/deals/${id}`, recordOf);
    await this.#observe("Read an InferOps CRM deal", `Read deal ${id}.`);
    return deal;
  }

  async subscribe(hook: RpcStub<SpaceEventHook>, types?: SpaceHookType[]): Promise<void> {
    await this.#gk.subscribe(this.#queue, hook, types);
  }
}

/** The types a Space Hook asked for: all of them when it named none, else each distinct one it may watch. */
function spaceHookTypesOf(requested: unknown): SpaceHookType[] {
  if (requested === undefined) return [...SPACE_HOOK_TYPES];
  const allowed = SPACE_HOOK_TYPES as readonly unknown[];
  if (!Array.isArray(requested) || requested.length === 0 || !requested.every(t => allowed.includes(t))) {
    throw new TypeError(`types must name at least one of: ${SPACE_HOOK_TYPES.join(", ")}.`);
  }
  return [...new Set(requested as SpaceHookType[])];
}

/**
 * A Space Hook's delivery: the event and its record re-read now with the Space connection's own
 * token. InferOps answers them only in its Space, only for its version's events and reads, and
 * only while the person may still hold the connection. Anything it refuses, or a connection that
 * has ended, drops the delivery and logs it as refused; the hook never receives the stored copy.
 */
@validateRpc()
class SpaceEventDeliveryImpl extends RpcTarget implements ProjectEventDelivery {
  readonly #gk: SpaceAccess;

  constructor(gk: SpaceAccess) {
    super();
    this.#gk = gk;
  }

  async deliver(callback: RpcStub<ProjectEventHookTarget>, approvalQueue: RpcStub<ApprovalQueue>,
                event: StoredEvent): Promise<void> {
    const p = this.#gk.props;
    if (event.tenantId !== p.tenantId || event.workspaceId !== p.workspaceId || !isBusinessEvent(event)
        || !(SPACE_HOOK_TYPES as readonly string[]).includes(event.type)) return;
    const type = event.type as SpaceHookType;
    let current: BusinessEvent;
    let record: InferOpsRecord;
    try {
      current = await this.#gk.read(`/dispatch/events/${event.eventId}`, businessEventOf);
      if (current.eventId !== event.eventId || current.type !== event.type || current.tenantId !== p.tenantId
          || current.workspaceId !== p.workspaceId || current.resource.kind !== event.resource.kind
          || current.resource.id !== event.resource.id) {
        logger.warn("refused a Space Hook delivery: InferOps answered another event", { event: "events.delivery.refused" });
        return;
      }
      record = await this.#gk.read(SPACE_RESOURCE_PATH[type](current.resource.id), recordOf);
    } catch (error) {
      if ((error as Error).message === SPACE_REBOUND) {
        logger.warn(`a Space Hook is inactive: ${SPACE_REBOUND}`, { event: "events.delivery.inactive" });
        return;
      }
      if (UNDISCLOSED.has((error as Error).name)) {
        logger.info(`refused a Space Hook delivery: ${(error as Error).name}`, { event: "events.delivery.refused" });
        return;
      }
      throw error;
    }
    await approvalQueue.authorizeObservation({
      title: "Received an InferOps event",
      description: `A change in Space ${p.workspaceSlug}: ${current.type}.`,
      containsRestrictedData: true,
      subresources: [spaceSubresource(p)],
    });
    // Owns its queue: released when receiveEvent() returns.
    using space = new SpaceSessionImpl(approvalQueue.dup(), this.#gk);
    const hook = callback as unknown as RpcStub<SpaceEventHook>;
    await hook.receiveEvent({
      eventId: current.eventId, type, occurredAt: current.occurredAt, workspaceId: current.workspaceId,
      tenantId: current.tenantId, resource: current.resource, revision: current.revision, dataVersion: current.dataVersion, data: current.data,
      record, space,
    } satisfies SpaceEvent);
  }
}

// ── Attention authority (FAC-237) ──────────────────────────────────────────────────────────────

/** A target: v1's carries `v: 1`; v2's and v3's (FAC-408, FAC-409) have none. */
type AttentionTarget = { v?: 1; tenantId: string; kind: string; id: string };
/** An approval request InferOps says is waiting for a person (FAC-409 round 1). */
type RequestedAttention = {
  v: 3;
  sourceEventId: string;
  reason: "gate_approval_requested";
  target: { tenantId: string; kind: "project/gate-record"; id: string };
  createdAt: string;
};
/** The InferOS workspace raising attention (workshop-backend `AttentionWorkspace`). */
type AttentionWorkspace = { workspaceId: string; spaceId: string | null; owner: GatekeeperSubject };
type AttentionIntent = {
  target: AttentionTarget;
  audience: { kind: "permission-holders"; workspaceId: string; permission: string };
  reason: string;
  sourceEventId: string;
};

/**
 * The committed event types each attention reason may cite (inferops `ATTENTION_REASON_EVENTS_V3`,
 * attention v2 and v3): an intent is confirmed only by an event of one of its reason's types.
 */
const EVENT_TYPES_FOR_REASON: Record<string, readonly string[]> = {
  review_requested: ["project.location.review_requested"],
  project_created: ["project.project.created"],
  work_item_changed: ["project.work_item.created", "project.work_item.state_changed"],
  invoice_paid: ["invoice.invoice.paid"],
  invoice_overdue: ["invoice.invoice.overdue"],
  deal_stage_changed: ["crm.deal.stage_changed"],
  lead_proposed: ["crm.lead.proposed"],
  // FAC-409: v3. Nothing publishes review.reply.drafted until FAC-406, so no event confirms that one.
  review_reply_drafted: ["review.reply.drafted"],
  gate_approval_requested: ["project.gate.approval_requested"],
};

/** The committed-event fields verifyEvent compares, read field by field from InferOps' answer. */
function committedEventOf(body: unknown): {
  eventId: string; type: string; tenantId: string; workspaceId: string;
  resource: { tenantId: string; kind: string; id: string };
} {
  const e = body as Record<string, unknown> | null;
  const r = e?.resource as Record<string, unknown> | undefined;
  const fields = [e?.eventId, e?.type, e?.tenantId, e?.workspaceId, r?.tenantId, r?.kind, r?.id];
  // A malformed answer is not a "no": InferOps said something this can't read, so it throws.
  if (!fields.every(f => typeof f === "string")) throw new Error("InferOps answered an unreadable event");
  return {
    eventId: e!.eventId as string, type: e!.type as string, tenantId: e!.tenantId as string,
    workspaceId: e!.workspaceId as string,
    resource: { tenantId: r!.tenantId as string, kind: r!.kind as string, id: r!.id as string },
  };
}

/**
 * The InferOps read for a target this authority can see and label, of this company: a Project, a
 * Location, a work item, an invoice, a pending CRM proposal (readable only by who may approve it),
 * or a gate record (`gate.record`, FAC-409: readable by who may read its work item and Project). A
 * CRM deal or a review reply draft has no InferOps read, so nobody sees one here.
 */
function recordPath(target: AttentionTarget, tenantId: string): string | null {
  const id = target.id.toLowerCase();
  if (target.tenantId.toLowerCase() !== tenantId || !UUID.test(id)) return null;
  if (target.kind === "project/location") return `/project/locations/${id}`;
  if (target.kind === "project/project") return `/project/projects/${id}`;
  if (target.kind === "project/issue") return `/project/issues/${id}`;
  if (target.kind === "invoice/invoice") return `/invoices/${id}`;
  if (target.kind === "crm/proposal") return `/crm/proposals/${id}`;
  if (target.kind === "project/gate-record") return `/project/gate-records/${id}`;
  return null;
}

/** `value` when it is a string with something visible in it, else null. */
const visibleText = (value: unknown): string | null => typeof value === "string" && visibleName(value) ? value : null;

/**
 * A record's label, from InferOps' answer for `kind`: a Project's or Location's name, a work item's
 * identifier and title, an invoice's number, a CRM proposal's operation, or the gate an approval is
 * asked for. An answer without a
 * usable label is unreadable and throws: not a string, or nothing visible in it (`visibleName`),
 * which the host would show as null and so read as "gone".
 */
function labelOf(kind: string, body: unknown): string {
  const record = (body ?? {}) as Record<string, unknown>;
  let label: string | null;
  if (kind === "project/issue") {
    const identifier = visibleText(record.identifier);
    const title = visibleText(record.title);
    label = identifier && title ? `${identifier} ${title}` : null;
  } else if (kind === "invoice/invoice") {
    const number = visibleText(record.invoiceNumber);
    label = number ? `Invoice ${number}` : null;
  } else if (kind === "crm/proposal") {
    const proposal = (record.proposal ?? {}) as Record<string, unknown>;
    const operation = visibleText(proposal.operation);
    const resource = visibleText(proposal.resource);
    label = operation && resource ? `CRM proposal: ${operation} ${resource}` : null;
  } else if (kind === "project/gate-record") {
    const gate = visibleText(((record.record ?? {}) as Record<string, unknown>).gateName);
    label = gate ? `Gate: ${gate}` : null;
  } else {
    label = visibleText(record.name);
  }
  if (!label) throw new Error("InferOps answered an unreadable record");
  return label;
}

/** How many targets `describe` reads at once, so one Home load can't flood InferOps. */
const DESCRIBE_CONCURRENCY = 8;

/** `fn` over `items` with at most `limit` running at once; results in input order. */
async function mapLimited<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * Who may see an attention target, answered with each person's OWN connection, live. A person
 * without a connection, or whose InferOps access refuses, sees nothing. An answer InferOps can't
 * give (an outage, an ended session) throws, so nothing is delivered on a guess.
 */
@validateRpc()
export class InferLabAttentionAuthority extends WorkerEntrypoint<Cloudflare.Env> {
  async #account(subject: GatekeeperSubject): Promise<DurableObjectStub<OperationsAccount> | null> {
    const index = this.ctx.exports.SubjectIndex.get(this.ctx.exports.SubjectIndex.idFromName(subjectIndexName(subject)));
    const accountId = await index.account();
    return accountId ? accountStub(this.ctx, accountId) : null;
  }

  async #sees(account: DurableObjectStub<OperationsAccount>, target: AttentionTarget, workspaceId: string): Promise<boolean> {
    const config = configOrThrow(this.env);
    const path = recordPath(target, config.tenantId);
    // A kind with no InferOps read here (a gate check, a CRM deal, another product's): nobody sees it.
    return path ? account.canRead(path, workspaceId) : false;
  }

  @skipRpcValidation()
  async approves(workspace: AttentionWorkspace, intent: AttentionIntent): Promise<boolean> {
    const config = configOrThrow(this.env);
    if (intent.target.tenantId.toLowerCase() !== config.tenantId) return false;
    // `audience.workspaceId` is the audience's InferLab Space under its contract name (FAC-330).
    const spaceId = intent.audience.workspaceId.toLowerCase();
    // Only a workspace in that Space may raise attention for it (FAC-438).
    if (workspace.spaceId !== spaceId) return false;
    const owner = await this.#account(workspace.owner);
    if (!owner) return false;
    const company = await owner.company();
    if (!company.workspaces.some(space => space.id === spaceId)) return false;
    return this.#sees(owner, intent.target, spaceId);
  }

  /**
   * Whether `subject` holds a live grant in InferLab Space `spaceId` now (FAC-438), read from
   * InferLab with their own connection. False when they have none or no grant there; an InferLab
   * failure throws. Decides whether they may put an InferOS workspace in that Space.
   */
  async holdsSpace(subject: GatekeeperSubject, spaceId: string): Promise<boolean> {
    const account = await this.#account(subject);
    // Said apart from "no grant", so the person knows to connect InferLab rather than ask for access.
    if (!account) throw new Error(NO_SPACE_CONNECTION);
    const company = await account.company();
    return company.workspaces.some(space => space.id === spaceId.toLowerCase());
  }

  /**
   * The InferLab Space each of `addresses` names, as `subject` can see now (FAC-438): its id, or null
   * for an address that isn't one of their company's, or names a Space they hold no grant in. Same
   * length and order. Throws as `holdsSpace` does. Lets a workspace made before Space links be
   * linked to the Space its bindings are already in.
   */
  async spacesOfAddresses(subject: GatekeeperSubject, addresses: string[]): Promise<(string | null)[]> {
    const account = await this.#account(subject);
    if (!account) throw new Error(NO_SPACE_CONNECTION);
    const company = await account.company();
    return addresses.map(address => {
      const named = parseProjectAddress(address) ?? parseSpaceAddress(address);
      const parsed = named
        ? { company: named.tenantSlug, space: "workspaceSlug" in named ? named.workspaceSlug : named.spaceSlug }
        : null;
      if (!parsed || parsed.company !== company.slug) return null;
      return company.workspaces.find(space => space.slug === parsed.space)?.id ?? null;
    });
  }

  /**
   * The label for each of `targets` that `subject` can see now, read with their OWN connection: the
   * Project's or Location's name, or null when they have no connection, can't see it in any of
   * their workspaces (403/404), or the kind has no label here. Same length and order. An answer
   * InferOps can't give (an outage, an ended session, an unreadable record) throws, so a failure is
   * never shown as "no longer available". One company read per call; each target is tried in the
   * person's workspaces in turn, since a target carries no workspace, with at most
   * DESCRIBE_CONCURRENCY targets read at once.
   */
  @skipRpcValidation()
  async describe(subject: GatekeeperSubject, targets: AttentionTarget[]): Promise<(string | null)[]> {
    const account = await this.#account(subject);
    if (!account) return targets.map(() => null);
    const config = configOrThrow(this.env);
    const company = await account.company();
    return mapLimited(targets, DESCRIBE_CONCURRENCY, async target => {
      const path = recordPath(target, config.tenantId);
      if (!path) return null;
      for (const w of company.workspaces) {
        const body = await account.readIfVisible(path, w.id);
        if (body !== null) return labelOf(target.kind, body);
      }
      return null;
    });
  }

  /**
   * Where `subject` opens `target`: the InferWork link InferLab's own resolver builds
   * (`resource.resolve`, destination `page`), asked with their OWN connection for the target's
   * address in each of their workspaces in turn. Null when they have no connection or no workspace
   * of theirs resolves it (403/404); throws when InferOps can't answer. A gate record opens the Project
 * it belongs to. Never a URL from the item:
   * only the resolver's `href`, which the host then checks against its InferWork origins. A record
   * lives in exactly one workspace, so the first workspace that resolves it is the only one.
   */
  @skipRpcValidation()
  async open(subject: GatekeeperSubject, target: AttentionTarget): Promise<{ url: string } | null> {
    const account = await this.#account(subject);
    if (!account) return null;
    const config = configOrThrow(this.env);
    const path = recordPath(target, config.tenantId);
    if (!path) return null;
    const company = await account.company();
    for (const w of company.workspaces) {
      let address = `inferops://${company.slug}.${w.slug}/${target.kind}/${target.id.toLowerCase()}`;
      if (target.kind === "project/gate-record") {
        // A gate record has no page of its own: it opens its Project, read with the same rights.
        const body = await account.readIfVisible(path, w.id);
        if (body === null) continue;
        const projectId = ((body as { record?: { projectId?: unknown } } | null)?.record)?.projectId;
        if (typeof projectId !== "string" || !UUID.test(projectId.toLowerCase())) throw new Error("InferOps answered an unreadable record");
        address = `inferops://${company.slug}.${w.slug}/project/project/${projectId.toLowerCase()}`;
      }
      const issue = target.kind === "project/issue";
      const resolver = issue ? WORK_RECORD_RESOLVE_PATH : "/resources/resolve";
      const body = await account.readIfVisible(
        `${resolver}?address=${encodeURIComponent(address)}&destination=page`, w.id);
      if (body === null) continue;
      if (issue) {
        const link = readWorkRecordLink(body, address, config.tenantId);
        if (!link) throw new Error("InferOps answered an unreadable resolution");
        return { url: link.href };
      }
      const href = (body as { href?: unknown } | null)?.href;
      if (typeof href !== "string" || href === "") throw new Error("InferOps answered an unreadable resolution");
      return { url: href };
    }
    return null;
  }

  /**
   * Whether `intent.sourceEventId` is a COMMITTED InferOps event that matches the intent: read with
   * the workspace OWNER's own connection, so a workspace can cite only events its owner may see.
   * True only when it exists and its resource is `intent.target`, its type is one `intent.reason`
   * may cite, its workspace is the audience's and its company is this deployment's. A Location's
   * review request is read through the Location's own events (v1); every other event through
   * `GET /dispatch/events/:id` (v2, FAC-408, or v3, FAC-409), which answers only in its own Space. Not found or any
   * mismatch is false; an answer InferOps can't give throws.
   */
  @skipRpcValidation()
  async verifyEvent(workspace: AttentionWorkspace, intent: AttentionIntent): Promise<boolean> {
    const config = configOrThrow(this.env);
    const target = intent.target;
    const types = Object.hasOwn(EVENT_TYPES_FOR_REASON, intent.reason) ? EVENT_TYPES_FOR_REASON[intent.reason]! : [];
    const workspaceId = intent.audience.workspaceId.toLowerCase();
    const eventId = intent.sourceEventId.toLowerCase();
    const targetId = target.id.toLowerCase();
    if (types.length === 0 || target.tenantId.toLowerCase() !== config.tenantId) return false;
    if (!UUID.test(targetId) || !UUID.test(eventId) || !UUID.test(workspaceId)) return false;
    const owner = await this.#account(workspace.owner);
    if (!owner) return false;
    const path = target.kind === "project/location"
      ? `/project/locations/${targetId}/events/${eventId}`
      : `/dispatch/events/${eventId}`;
    const body = await owner.readIfVisible(path, workspaceId);
    if (body === null) return false;
    const event = committedEventOf(body);
    return event.eventId.toLowerCase() === eventId
      && types.includes(event.type)
      && event.tenantId.toLowerCase() === config.tenantId
      && event.workspaceId.toLowerCase() === workspaceId
      && event.resource.tenantId.toLowerCase() === target.tenantId.toLowerCase()
      && event.resource.kind === target.kind
      && event.resource.id.toLowerCase() === targetId;
  }

  @skipRpcValidation()
  async eligible(intent: AttentionIntent, candidates: GatekeeperSubject[]): Promise<GatekeeperSubject[]> {
    const workspaceId = intent.audience.workspaceId.toLowerCase();
    const verdicts = await Promise.all(candidates.map(async candidate => {
      const account = await this.#account(candidate);
      if (!account) return false;
      // Who an approval request is for is the gate's own rule, which InferOps decides for each
      // person (FAC-409 round 1): never the permission the intent names, which its raiser chose.
      if (intent.reason === "gate_approval_requested") return this.#mayApprove(account, intent.target, workspaceId);
      if (!await account.holds(intent.audience.permission, workspaceId)) return false;
      return this.#sees(account, intent.target, workspaceId);
    }));
    return candidates.filter((_, i) => verdicts[i]);
  }

  /**
   * Whether this person may give the approval `target` (a gate record) waits for, as InferOps'
   * `gate.record` answers it with their own token in `workspaceId`: false when they can't see the
   * record (403/404) or it isn't a gate record; throws on an answer it can't read.
   */
  async #mayApprove(account: DurableObjectStub<OperationsAccount>, target: AttentionTarget, workspaceId: string): Promise<boolean> {
    if (target.kind !== "project/gate-record") return false;
    const path = recordPath(target, configOrThrow(this.env).tenantId);
    if (!path) return false;
    const body = await account.readIfVisible(path, workspaceId);
    if (body === null) return false;
    const may = ((body as { viewer?: { mayApprove?: unknown } } | null)?.viewer)?.mayApprove;
    if (typeof may !== "boolean") throw new Error("InferOps answered an unreadable gate record");
    return may;
  }

  /**
   * The approval requests waiting for `subject` now: in each of their workspaces, the gate records
   * InferOps' `gate.approval_requests` says they may approve, read with their OWN connection, as
   * v3 `gate_approval_requested` attention, each citing the event the request was published as.
   * This is how a request reaches Home with no Gadget or hook (FAC-409 round 1): InferOps decides
   * who it is for. Nothing without a connection; a workspace that refuses (403/404) adds nothing;
   * an answer InferOps can't give, or can't be read, throws.
   */
  @skipRpcValidation()
  async requested(subject: GatekeeperSubject): Promise<RequestedAttention[]> {
    const account = await this.#account(subject);
    if (!account) return [];
    const config = configOrThrow(this.env);
    const company = await account.company();
    const found: RequestedAttention[] = [];
    for (const w of company.workspaces) {
      const body = await account.readIfVisible("/project/gate-approval-requests", w.id);
      if (body === null) continue;
      const requests = (body as { requests?: unknown } | null)?.requests;
      if (!Array.isArray(requests)) throw new Error("InferOps answered unreadable approval requests");
      for (const r of requests as Record<string, unknown>[]) {
        const recordId = typeof r?.recordId === "string" ? r.recordId.toLowerCase() : "";
        const eventId = typeof r?.eventId === "string" ? r.eventId.toLowerCase() : "";
        const at = typeof r?.requestedAt === "string" ? new Date(r.requestedAt) : new Date(NaN);
        if (!UUID.test(recordId) || !UUID.test(eventId) || Number.isNaN(at.getTime())) {
          throw new Error("InferOps answered unreadable approval requests");
        }
        found.push({
          v: 3,
          sourceEventId: eventId,
          reason: "gate_approval_requested",
          target: { tenantId: config.tenantId, kind: "project/gate-record", id: recordId },
          createdAt: at.toISOString(),
        });
      }
    }
    return found;
  }

  @skipRpcValidation()
  async visible(subject: GatekeeperSubject, targets: AttentionTarget[]): Promise<boolean[]> {
    const account = await this.#account(subject);
    if (!account) return targets.map(() => false);
    const company = await account.company();
    return Promise.all(targets.map(async target => {
      // The target's own workspace isn't on it: try the person's workspaces, any yes is a yes.
      for (const w of company.workspaces) {
        try {
          if (await this.#sees(account, target, w.id)) return true;
        } catch (error) {
          if (!isDefiniteNo(error)) throw error;
        }
      }
      return false;
    }));
  }
}

// ── Browser legs ───────────────────────────────────────────────────────────────────────────────

function attemptFor(ctx: ExecutionContext, attemptId: string): DurableObjectStub<ConnectAttempt> | null {
  if (!HEX_64.test(attemptId)) return null;
  try {
    return ctx.exports.ConnectAttempt.get(ctx.exports.ConnectAttempt.idFromString(attemptId));
  } catch {
    return null;
  }
}

const invalidLink = () => htmlResponse(INVALID_LINK_HTML, 400);
const CALLBACK_PARAMS = ["state", "code", "error"] as const;

function parseState(state: string): { attemptId: string; oauthNonce: string } | null {
  const [attemptId, oauthNonce, extra] = state.split(".");
  if (extra !== undefined || !attemptId || !oauthNonce || !HEX_64.test(oauthNonce)) return null;
  return { attemptId, oauthNonce };
}

/** A Space connection's `state`: `<account id>.<nonce>`, both as this gatekeeper made them. */
function parseSpaceState(state: string): { accountId: string; nonce: string } | null {
  const [accountId, nonce, extra] = state.split(".");
  if (extra !== undefined || !accountId || !/^[0-9a-f]{64}$/.test(accountId) || !nonce || !HEX_64.test(nonce)) return null;
  return { accountId, nonce };
}

/** The account a `state` names, or null when it isn't one of this namespace's ids. */
function accountFor(ctx: ExecutionContext, accountId: string) {
  try {
    return ctx.exports.OperationsAccount.get(ctx.exports.OperationsAccount.idFromString(accountId));
  } catch {
    return null;
  }
}

export default {
  /**
   * The two browser legs under BASE_URL: `/<attempt>/<nonce>` sends the browser to InferLab's
   * `/authorize`, and `/oauth` is the exact redirect URI InferOps registered.
   */
  async fetch(request: Request, env: Cloudflare.Env, ctx: ExecutionContext): Promise<Response> {
    // InferOps' committed events (FAC-236): `POST <BASE_URL>/events/<key>`, signed, no browser.
    const events = new URL(request.url).pathname.split("/");
    const eventsPrefix = `${GATEKEEPER_PATH}/${EVENTS_PATH}`.split("/");
    if (events.length === eventsPrefix.length + 1 && eventsPrefix.every((segment, i) => events[i] === segment)) {
      const key = events.at(-1)!;
      if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
      if (!DESTINATION_KEY.test(key)) return new Response(null, { status: 404 });
      return handleEventDelivery(request, env, ctx.exports, key);
    }
    const config = readConfig(env);
    if ("off" in config) {
      return htmlResponse(errorPageHtml("InferLab operations is not configured", config.off), 503);
    }
    const url = new URL(request.url);
    const prefix = new URL(config.baseUrl).pathname;
    if (request.method !== "GET" || !url.pathname.startsWith(`${prefix}/`)) {
      return new Response("Not Found", { status: 404 });
    }
    const segments = url.pathname.slice(prefix.length + 1).split("/");

    if (segments.length === 2 && HEX_64.test(segments[1]!) && segments[1]!.length === NONCE_BYTES * 2) {
      const stub = attemptFor(ctx, segments[0]!);
      if (!stub) return invalidLink();
      const redirectUri = redirectUriFor(config);
      const begun = await stub.begin(segments[1]!, redirectUri);
      if (!begun) return invalidLink();
      // Through the dev sign-in proxy when there is one; the code still comes from the origin.
      const authorize = new URL("/authorize", config.authorizeOrigin ?? config.origin);
      authorize.searchParams.set("client_id", INFERLAB_CLIENT_ID);
      authorize.searchParams.set("redirect_uri", redirectUri);
      authorize.searchParams.set("response_type", "code");
      authorize.searchParams.set("state", `${segments[0]}.${begun.oauthNonce}`);
      authorize.searchParams.set("code_challenge", begun.codeChallenge);
      authorize.searchParams.set("code_challenge_method", "S256");
      // The account chooser stays: the person picks which account (and company) to connect.
      authorize.searchParams.set("prompt", "select_account");
      return Response.redirect(authorize.toString(), 302);
    }

    // A Space connection's confirm (FAC-408 D-13): InferLab's Connected apps sends the one-time code
    // here, with `state` naming the account and the attempt's nonce.
    if (segments.length === 1 && segments[0] === SPACE_CONNECTION_PATH) {
      const states = url.searchParams.getAll("state");
      const codes = url.searchParams.getAll("code");
      const parsed = states.length === 1 ? parseSpaceState(states[0]!) : null;
      const stub = parsed ? accountFor(ctx, parsed.accountId) : null;
      if (!parsed || !stub || codes.length !== 1 || url.searchParams.getAll("error").length > 0) return invalidLink();
      const result = await stub.completeSpaceConnection(parsed.nonce, codes[0]!);
      if (!result) return invalidLink();
      if ("error" in result) return htmlResponse(errorPageHtml("The Space wasn't connected", result.error), 502);
      return htmlResponse(connectHandoffPageHtml(result.handoff));
    }

    if (segments.length === 1 && segments[0] === "oauth") {
      if (CALLBACK_PARAMS.some(name => url.searchParams.getAll(name).length > 1)) {
        for (const state of url.searchParams.getAll("state")) {
          const parsed = parseState(state);
          if (parsed) await attemptFor(ctx, parsed.attemptId)?.abandon(parsed.oauthNonce);
        }
        return invalidLink();
      }
      const parsed = parseState(url.searchParams.get("state") ?? "");
      const stub = parsed ? attemptFor(ctx, parsed.attemptId) : null;
      if (!parsed || !stub) return invalidLink();
      if (url.searchParams.has("error")) {
        if (!await stub.abandon(parsed.oauthNonce)) return invalidLink();
        return htmlResponse(errorPageHtml("Connection was not completed",
          "InferLab did not complete the connection. Close this window and try again."), 400);
      }
      const code = url.searchParams.get("code");
      if (!code) return invalidLink();
      const result = await stub.complete(code, parsed.oauthNonce);
      if (!result) return invalidLink();
      if ("error" in result) return htmlResponse(errorPageHtml("Connection failed", result.error), 502);
      return htmlResponse(connectHandoffPageHtml(result.handoff));
    }

    return new Response("Not Found", { status: 404 });
  },
};
