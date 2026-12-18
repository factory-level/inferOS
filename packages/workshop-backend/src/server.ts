import {
  WIDGET_STATE_ERROR_CODES, WidgetStateError, WidgetStateMemory, parseOperateWidgetRef,
  widgetStateKey, type OperateWidgetRef, type WidgetStateMachine, type WidgetStateSnapshot, type WidgetNavigation, type WidgetPrompt,
} from "@gadgets/workshop-shared/widget-state";
import {
  WIDGET_PLACEMENT_ERROR_CODES, WidgetPlacementError, parseWidgetPlacementInput, type WidgetPlacementInput, type WidgetPlacements,
} from "@gadgets/workshop-shared/widget-placements";
import type { AgentViewOverlay } from "@gadgets/workshop-shared/agent-widgets";
import type { TemporaryCanvas } from "@gadgets/workshop-shared/temporary-canvas";
import type { PersonalWorkflow } from "@gadgets/workshop-shared/personal-workflow";
import type { DelegateSummary } from "@gadgets/workshop-shared/delegate";
import { canvasPageEffects } from "@gadgets/workshop-shared/canvas-model";
import { parseReadRunSelectors } from "@gadgets/workshop-shared/operate-read-run";
import type { OperateReadRun } from "@gadgets/workshop-shared/api";
import { handleOperateAgui } from "./operate-agui.js";
import { RpcStub, RpcTarget, newHttpBatchRpcResponse, newWebSocketRpcSession, RpcSessionOptions } from "capnweb";
import { validateRpc } from "capnweb-validate";
import type { JWTPayload } from "jose";
import { checkFlowDestination } from './flow-navigation.js';
import { deliverHandover } from './handover-delivery.js';
import { PublicApi, AuthenticatedApi, Overseer, GadgetMetadataWithTimestamps, AiChatAuthorInfo, RedactedAiModelConfig, AiGatewayInfo, AiModelProvider, ConnectedAccountsSubscriber, ConnectedAccountsFilter, GatekeeperVendorFilter, ObserverConfigCallback, BlueprintLibrarySummary, BlueprintPublicInfo, BlueprintUserSummary, BlueprintBindingAssignment, WorkpieceId, BLUEPRINT_SCREENSHOT_PATH_PREFIX, BLUEPRINT_SCREENSHOT_R2_PREFIX, blueprintScreenshotUrl, ServerConfig, CloudflareUsageInfo, CloudflareAccountOption, LoginAttempt, GatekeeperAppInfo, AdminApi, GatekeeperVendorInfo, OutputFormatOffer, ListOutputsResult, UserDirectoryRecord, createOpenGadgetError, getOpenGadgetErrorCode, OPEN_GADGET_ERROR_CODES, AUTH_ERROR_CODES, createAuthError, SIGN_OUT_ERROR_CODES, SIGN_OUT_ERROR_MESSAGES, createSignOutError, ConnectFlowStart, ConsoleHostBoard, BoundViewDescription, OperateSession, OperateSessionUpdate, OperateSubjectAuditCursor, OperateSubjectAuditPage, OperateSubjectParticipant, PresenceSubscriber, WorkspaceKind, DEFAULT_WORKSPACE_KIND, OPERATE_SESSION_ERROR_CODES, createOperateSessionError, BlueprintInstallOptions, createPublicationError, PUBLICATION_ERROR_CODES, PublicationDestination, PublicationRecord, BlueprintScreenshotUpload, WIDGET_SEARCH_LIMIT } from '@gadgets/workshop-shared/api';
import { consoleEventMismatch, consoleScreenMove, type ConsoleRef, type HostBoardEntry, type OperateConsole, type HostBoardReadAudit, type HostBoardSelection, type HostBoardSelectionUpdate, type HostBoardView } from '@gadgets/workshop-shared/operate-console';
import { boundViewsEnabled, describeBoundView } from "./console-store.js";
import { HOST_BOARDS_OFF, HostBoardSelectionRelay, hostBoardsEnabled, readByDeadline, type HostBoardContext, type HostBoardSelectionState } from "./host-boards.js";
import type { OperateFlowContent } from '@gadgets/workshop-shared/operate-flow';
import type { OperateBoardRef, OperateEvent, OperateEventRecord, OperateFlowPage, OperateHandover, OperateSessionSnapshot } from '@gadgets/workshop-shared/operate-session';
import type { UiFeatureFlags } from "@gadgets/workshop-shared/feature-flags";
import { getServerConfig } from "./deployment-config.js";
import {
  assertAuthGatekeepersConfigured, isPasswordAuthEnabled, getAuthGatekeeperAllowlist,
} from "./auth/config.js";
import { getAuthVendorBinding } from "./auth/auth-vendors.js";
import { getUsageInfo } from "./ai-gateway-billing/limits/usage-checker.js";
import { listConnectedAccounts, selectAccount } from "./ai-gateway-billing/cloudflare/connection-service.js";
import { PendingLogin, LoginConnectCallbackImpl, EXPIRED_MESSAGE } from "./auth/login-flow.js";
import { hashPresentedSecret, newSecretToken } from "./connect-handoff.js";
import { deploymentOutputForBlueprint, listFormatOffers, readAdminConfig } from "./admin-config.js";

// Re-export the optional-feature Durable Objects + entrypoints so they can be bound in wrangler.
export { PendingLogin, LoginConnectCallbackImpl };
export { AuthoredWidgetBuildDurableObject } from "./authored-widget-build.js";
import { GatekeeperUiFrame, type SharedConfigurationAction, type WidgetSearchAnswer } from "@gadgets/workshop-shared/gatekeeper";
import { LanguageModelGatekeeper } from "./ai-models";
import { ArtifactPublisherGatekeeper } from "./artifact-publisher";
import { getAiGatewayConfig } from "./ai-gateway.js";
import { AdminSettings, AdminApiImpl } from "./admin-settings.js";
import { BlueprintKvRecord, blueprintVersionMetadata, buildBlueprintArchiveStream, sanitizeBlueprintOutput, sanitizeDataContract, sanitizeWorkspaceKind, listFeaturedBlueprintsFromKv, parseBlueprintArchive, randomBlueprintId, readBlueprintKvRecord } from "./blueprint-archive.js";
import { createBlueprintBindings, readBlueprintVersionToInstall } from "./blueprint-install.js";
import { GatekeeperConnectCallbackImpl, normalizeUsername, UserDurableObject, CLOUDFLARE_VENDOR_ID } from "./user";
import { OverseerDurableObject, GatekeeperLoopback, CodeModeTailLoopback, AgentSpawnerGatekeeper, GatekeeperHookLoopback, GadgetTailLoopback, AgentSelfLoopback } from "./overseer";
import { UserDirectoryDurableObject } from "./user-directory.js";
import { SubjectPresenceDurableObject } from "./subject-presence.js";
import { ExternalMessageGateway } from "./external-message-gateway";
import { RpcStub as NativeRpcStub } from "cloudflare:workers";
import { recordAnalytics } from "./analytics";
import { handleClientErrorRequest } from "./client-errors.js";
import { verifyCfAccessJwt } from "./access.js";
import { resolveUiFeatureFlags } from "./feature-flags";
import { OpenAiAssistantPluginApiImpl } from './openai-plugin.js';
import { isOpenAiPluginEnabled } from '@gadgets/assistant-plugin-openai/protocol';
import { serveSiteLogo, SITE_LOGO_PATH } from "./site-logo.js";
import { createWorkshopLogger } from "./observability";
import { retryOnDoReset, wrapDoStubForTelemetry } from "./do-retry";
import { checkedReason, isBundledBlueprint, isPublishedAt, readPublicationSnapshot } from "./publication.js";

const logger = createWorkshopLogger("workshop.server");

// Set once we've asked the AdminSettings DO to install the bundled blueprints (see the
// fetch handler), so later requests skip the call. The DO holds the real answer.
let bundledBlueprintInstallStarted = false;
// The sign-in allowlist is checked once per isolate; a failure is retried by the next request, so
// a gatekeeper that comes up late is not held against the deployment for the isolate's lifetime.
let authGatekeepersChecked: Promise<void> | undefined;

const USER_SEARCH_POLICY_CACHE_TTL_MS = 30_000;

function publicBlueprintInfo(id: string, metadata: BlueprintPublicInfo['metadata']): BlueprintPublicInfo {
  return {
    id,
    metadata,
    screenshotUrl: blueprintScreenshotUrl(id, metadata),
  };
}

// Re-export entrypoint types from ai-models.ts.
export { LanguageModelGatekeeper, ArtifactPublisherGatekeeper };

// Re-export entrypoint types from admin-settings.ts.
export { AdminSettings };
export { InferEvalSpoolDurableObject } from "./infereval-spool.js";

// Re-export the deployment-wide user directory Durable Object.
export { UserDirectoryDurableObject, SubjectPresenceDurableObject };

// Re-export entrypoint types from user.ts.
export { UserDurableObject, GatekeeperConnectCallbackImpl };

// Re-export entrypoint types from overseer.ts.
export { OverseerDurableObject, GatekeeperLoopback, GatekeeperHookLoopback,
    CodeModeTailLoopback, AgentSpawnerGatekeeper, GadgetTailLoopback,
    AgentSelfLoopback };

// Re-export service-binding entrypoint for external channel integrations.
export { ExternalMessageGateway };

// Declare optional environment variables here since they may be omitted from wrangler.jsonc.
type Env = Cloudflare.Env & {
  // Set these if using Cloudflare Access for authentication, otherwise username/password is used.
  CF_ACCESS_AUD?: string,  // audience
  CF_ACCESS_ISS?: string,  // team URL, i.e. https://<team>.cloudflareaccess.com
  DEV?: boolean;
  FLAGS?: Flagship;
}

// =======================================================================================

/**
 * One WebSocket API connection, shared by every API authenticated on it: `close` closes it, and
 * `signingOut` is true once a `signOut()` on it has begun. From then on no session watch closes it
 * (another API on the connection has one too, which the sign-out ends), so the sign-out is answered;
 * the sign-out closes it itself once it has been.
 */
type ApiConnection = { close(reason: Error): void; signingOut: boolean };

// How long after a sign-out has been answered its connection is closed, so the answer reaches the
// client first (as OverseerImpl.scheduleAccessRestart delays its abort).
const SIGN_OUT_CLOSE_DELAY_MS = 100;

// When a sign-out's connection is closed whether or not it has been answered, so a user DO that
// never answers cannot leave a dead session's APIs working on it. The user DO bounds the provider's
// sign-out at SIGN_IN_END_TIMEOUT_MS, well inside this.
const SIGN_OUT_CLOSE_DEADLINE_MS = 15_000;

@validateRpc()
class AuthenticatedApiImpl extends RpcTarget implements AuthenticatedApi {
  // `sessionSecret` is the secret half of the session token this API was authenticated with, which
  // `signOut()` ends; absent for a Cloudflare Access session, which has no token. `connection` is
  // absent for a one-shot request, which has none. With both, the connection is closed once the
  // session ends anywhere (#watchSession).
  constructor(private ctx: ExecutionContext, private env: Env,
      userId: DurableObjectId,
      private connection: ApiConnection | undefined,
      sessionSecret?: string) {
    super();

    this.#userId = userId;
    this.#sessionSecret = sessionSecret;
    this.overseers = this.ctx.exports.OverseerDurableObject;
    this.adminSettings = this.ctx.exports.AdminSettings;
    this.users = this.ctx.exports.UserDurableObject;
    if (sessionSecret !== undefined && connection) this.#watchSession(sessionSecret, connection);
  }

  private overseers: DurableObjectNamespace<OverseerDurableObject>;
  private adminSettings: DurableObjectNamespace<AdminSettings>;
  private users: DurableObjectNamespace<UserDurableObject>;

  #userId: DurableObjectId;
  #sessionSecret?: string;
  #sessionWatch?: Disposable;
  #unwatched = false;
  #userSearchPolicyCache?: { expiresAt: number; promise: Promise<boolean> };

  // Closes the connection once the session ends anywhere (UserDurableObject.watchSession): signed
  // out from another connection, or ended by another connection's check of the sign-in behind it.
  // A watch the user DO lost (it reset) is set up again, which finds a session that ended meanwhile.
  // One that cannot be set up closes the connection, which its client treats as a reconnect.
  #watchSession(secret: string, connection: ApiConnection): void {
    let established = false;
    let ended = Object.assign(() => {
      if (this.#unwatched) return;
      // Ended either way: the sign-out under way on the connection closes it once answered, and
      // watching again would find no session and end at once, over and over.
      this.#unwatched = true;
      if (connection.signingOut) return;
      connection.close(createAuthError(AUTH_ERROR_CODES.invalidSessionToken));
    }, {
      [Symbol.dispose]: () => {
        if (established && !this.#unwatched && !connection.signingOut) this.#watchSession(secret, connection);
      },
    });
    retryOnDoReset(() => this.#user.watchSession(secret, ended)).then(watch => {
      established = true;
      if (this.#unwatched) watch[Symbol.dispose]();
      else this.#sessionWatch = watch;
    }, (error: unknown) => {
      if (this.#unwatched) return;
      this.#unwatched = true;
      logger.warn("could not watch the session; closing the connection", { event: "session.watch.failed", error });
      connection.close(new Error("could not watch the session"));
    });
  }

  #unwatch(): void {
    this.#unwatched = true;
    this.#sessionWatch?.[Symbol.dispose]();
    this.#sessionWatch = undefined;
  }

  [Symbol.dispose](): void {
    this.#unwatch();
  }

  #userSearchEnabled(): Promise<boolean> {
    let cached = this.#userSearchPolicyCache;
    if (cached && Date.now() < cached.expiresAt) return cached.promise;

    let promise = readAdminConfig(this.env).then(config => config.userSearchEnabled);
    let next = { expiresAt: Date.now() + USER_SEARCH_POLICY_CACHE_TTL_MS, promise };
    this.#userSearchPolicyCache = next;
    promise.catch(() => {
      if (this.#userSearchPolicyCache === next) this.#userSearchPolicyCache = undefined;
    });
    return promise;
  }

  // Get a stub pointing at the user DO. We create a new stub for every request so that we don't
  // have to worry about detecting when a stub has become broken.
  get #user(): DurableObjectStub<UserDurableObject> {
    return wrapDoStubForTelemetry(this.users.get(this.#userId));
  }

  #isAdmin(): boolean {
    let name = this.#userId.name;
    let admins = this.env.ADMINS;

    if (!name || !admins) return false;

    if (typeof admins === "string") {
      // Admins should be a JSON binding of array type, but `.env` doesn't actually let you
      // specify JSON bindings, so we also support a string that parses as JSON array.
      admins = JSON.parse(admins);
    }

    if (!Array.isArray(admins)) {
      throw new TypeError("ADMINS must be configured as an array of usernames.");
    }

    return admins.includes(name);
  }

  whoami(): Promise<AiChatAuthorInfo> {
    // Pure-read delegations retry once across a user-DO reset (see retryOnDoReset); writes never do.
    return retryOnDoReset(() => this.#user.whoami());
  }
  setOwnDisplayName(name: string): Promise<void> {
    return this.#user.setOwnDisplayName(name);
  }
  setOwnCommitEmail(email: string | null): Promise<void> {
    return this.#user.setOwnCommitEmail(email);
  }
  async searchUsers(query: string, excludeIds: string[]): Promise<UserDirectoryRecord[]> {
    if (!(await this.#userSearchEnabled())) return [];
    return retryOnDoReset(() => this.ctx.exports.UserDirectoryDurableObject.getByName("")
        .searchUsers(query, [this.#userId.name!, ...excludeIds]));
  }
  async signOut(): Promise<void> {
    let secret = this.#sessionSecret;
    if (secret === undefined) return;
    // This connection ends its own session, so no watch on it (this API's, or another API's on the
    // same connection) may close it under this call. Once it has been answered the connection is
    // closed, so nothing authenticated with the session goes on working on it; its client
    // reconnects signed out.
    let connection = this.connection;
    this.#unwatch();
    let close = () => connection?.close(createAuthError(AUTH_ERROR_CODES.invalidSessionToken));
    if (connection) {
      connection.signingOut = true;
      setTimeout(close, SIGN_OUT_CLOSE_DEADLINE_MS);
    }
    try {
      await this.#user.signOut(secret);
    } catch (error) {
      // Native RPC from the user DO keeps the message but not the code; the client reads the code.
      if (error instanceof Error && error.message === SIGN_OUT_ERROR_MESSAGES[SIGN_OUT_ERROR_CODES.providerSignOutFailed]) {
        throw createSignOutError(SIGN_OUT_ERROR_CODES.providerSignOutFailed);
      }
      throw error;
    } finally {
      if (connection) setTimeout(close, SIGN_OUT_CLOSE_DELAY_MS);
    }
  }
  changePassword(oldHash: Uint8Array, newHash: Uint8Array): Promise<void> {
    return this.#user.changePassword(oldHash, newHash);
  }
  hasPasswordLogin(): Promise<boolean> {
    return retryOnDoReset(() => this.#user.hasPasswordLogin());
  }
  listModels(): Promise<AiChatAuthorInfo[]> {
    return retryOnDoReset(() => this.#user.listModels());
  }
  addModel(profile: AiChatAuthorInfo, config: RedactedAiModelConfig,
           copySecretsFrom?: string): Promise<void> {
    return this.#user.addModel(profile, config, copySecretsFrom);
  }
  getModelConfig(id: string): Promise<{profile: AiChatAuthorInfo, config: RedactedAiModelConfig}> {
    return retryOnDoReset(() => this.#user.getModelConfig(id));
  }
  updateModel(profile: AiChatAuthorInfo, config: RedactedAiModelConfig): Promise<void> {
    return this.#user.updateModel(profile, config);
  }
  deleteModel(id: string): Promise<void> {
    return this.#user.deleteModel(id);
  }
  setQuickModel(id: string | null): Promise<void> {
    return this.#user.setQuickModel(id);
  }
  getQuickModel(): Promise<null | string> {
    return retryOnDoReset(() => this.#user.getQuickModel());
  }

  getPreferredModel(): Promise<string | null> {
    return retryOnDoReset(() => this.#user.getPreferredModel());
  }
  getChatGptFallback(): Promise<{ modelId: string | null; models: AiChatAuthorInfo[] }> {
    return retryOnDoReset(() => this.#user.getChatGptFallback());
  }
  setChatGptFallback(modelId: string | null): Promise<void> {
    return this.#user.setChatGptFallback(modelId);
  }
  setPreferredModel(id: string | null): Promise<void> {
    return this.#user.setPreferredModel(id);
  }
  isOnboardingCompleted(): Promise<boolean> {
    return retryOnDoReset(() => this.#user.isOnboardingCompleted());
  }
  completeOnboarding(): Promise<void> {
    return this.#user.completeOnboarding();
  }

  getCloudflareUsage(): Promise<CloudflareUsageInfo> {
    return getUsageInfo(this.env, this.#user);
  }

  listCloudflareAccounts(): Promise<CloudflareAccountOption[]> {
    return listConnectedAccounts(this.env, this.#user);
  }

  selectCloudflareAccount(accountId: string): Promise<void> {
    return selectAccount(this.env, this.#user, accountId);
  }

  async setAvatar(data: Uint8Array | null): Promise<void> {
    if (data) {
      if (data.byteLength > 100 * 1024) {
        throw new Error("Avatar too large (max 100 KB)");
      }
      // Verify the data starts with a known image magic-byte header.
      let isJpeg = data[0] === 0xFF && data[1] === 0xD8 && data[2] === 0xFF;
      let isPng = data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4E && data[3] === 0x47;
      if (!isJpeg && !isPng) {
        throw new Error("Avatar must be a JPEG or PNG image");
      }
    }
    // Avatar data lives in KV (global), not the user's DO storage, so we
    // read/write it directly here to avoid routing through the DO location.
    let userId = this.#userId.name!;
    if (data) {
      await this.env.AVATARS.put(userId, data);
    } else {
      await this.env.AVATARS.delete(userId);
    }
  }
  async getAvatar(userId: string): Promise<Uint8Array | null> {
    let result = await this.env.AVATARS.get(userId, "arrayBuffer");
    if (!result) return null;
    return new Uint8Array(result);
  }

  getAiConfig(): Promise<AiGatewayInfo> {
    let gwConfig = getAiGatewayConfig(this.env);
    if (gwConfig) {
      return Promise.resolve({
        enabled: true,
        enabledProviders: [...gwConfig.providers] as AiModelProvider[],
      });
    } else {
      return Promise.resolve({ enabled: false });
    }
  }

  getUiFeatureFlags(): Promise<UiFeatureFlags> {
    return resolveUiFeatureFlags(this.env, this.#userId.name!);
  }

  async getOpenAiAssistantPlugin() {
    return isOpenAiPluginEnabled(this.env)
      ? new OpenAiAssistantPluginApiImpl(this.env, this.#userId.name!) : null;
  }

  async #openGadgetInternal(id: string, shareKey?: string,
                            configureObservers?: RpcStub<ObserverConfigCallback>,
                            asOperateSession = false)
      : Promise<NativeRpcStub<Overseer>> {
    let userId = this.#userId.toString();
    let profileId = this.#userId.name!;
    let overseerId;
    try {
      overseerId = this.overseers.idFromString(id);
    } catch {
      throw createOpenGadgetError(OPEN_GADGET_ERROR_CODES.workspaceNotFound);
    }
    let overseer = this.overseers.get(overseerId);

    // HACK: Detect loss of the connection to the DO by:
    // - Pass a callback to overseer.open() which it should call when the session is disposed.
    // - Detect if the callback itself is disposed before being called, suggesting the connection
    //   was lost.
    // If the connection is lost, we abort this I/O context, which kills the WebSocket from the
    // client, forcing it to engage its reconnect logic, which should recover.
    // TODO: Implement onRpcBroken() in the built-in RPC system, matching Cap'n Web, and use that
    //   instead.
    // TODO: Consider how to reconnect to one DO without resetting the whole WebSocket. Probably
    //   needs new code on the client side. However, typically a client only ever opens one
    //   gadget at a time (since each tab is a separate client), so it's probably fine for now.
    let closed = false;
    let started = false;
    let notifyClosed = () => {
      closed = true;
    };
    (notifyClosed as any)[Symbol.dispose] = () => {
      if (started && !closed) {
        // this.ctx.abort() would be nicer here, but it is still marked experimental in the
        // workers runtime.
        this.connection?.close(new Error(`lost connection to workspace DO (gadget ${id})`));
      }
    }

    let result;
    try {
      result = await overseer.open(
          userId, profileId, notifyClosed, shareKey, configureObservers, asOperateSession);
    } catch (err) {
      // A denial proves this user's listing for the workspace is stale: revocation tries to drop it
      // (refreshAffectedCollaboratorListings), but that push is best-effort. Only catches entries
      // they click; others stay frozen at revocation, as a disconnected collaborator gets no pushes.
      if (getOpenGadgetErrorCode(err) === OPEN_GADGET_ERROR_CODES.workspaceAccessDenied) {
        await this.#user.forgetSharedGadget(id);
      }
      throw err;
    }
    started = true;
    return result;
  }

  async openGadget(id: string, shareKey?: string,
                   configureObservers?: RpcStub<ObserverConfigCallback>)
      : Promise<RpcStub<Overseer>> {
    // @ts-expect-error Cap'n Web RPC stubs and native RPC stubs are compatible but the type
    //     system doesn't know this.
    return this.#openGadgetInternal(id, shareKey, configureObservers);
  }

  async newGadget(kind?: WorkspaceKind): Promise<RpcStub<Overseer>> {
    let id = this.overseers.newUniqueId().toString();
    await this.#user.newGadget(id, "Untitled Workspace");
    recordAnalytics(this.ctx, this.env, {
      event_name: "gadget_created",
      user_id: this.#userId.toString(),
      gadget_id: id,
      source: "blank",
    });
    let result = await this.openGadget(id);
    if (!result) {
      throw new Error("Open failed despite newly-created workspace?");
    }
    if (kind !== undefined && kind !== DEFAULT_WORKSPACE_KIND) await result.setKind(kind);
    return result;
  }

  async listGadgets(): Promise<GadgetMetadataWithTimestamps[]> {
    return retryOnDoReset(() => this.#user.listGadgets());
  }

  async searchWidgets(query: string): Promise<WidgetSearchAnswer> {
    // The person's own words, bounded here: a blank one is refused, never searched as "anything".
    if (typeof query !== "string" || query.trim() === "" || query.length > 500) {
      throw new Error("Say what you want to find, in at most 500 characters.");
    }
    return this.#user.searchWidgets(query.trim(), WIDGET_SEARCH_LIMIT);
  }

  listOutputs(): Promise<ListOutputsResult> {
    return this.#user.listOutputs();
  }

  async listOutputFormats(): Promise<OutputFormatOffer[]> {
    let offers = await listFormatOffers(this.env, await readAdminConfig(this.env));
    // Neither the agent's hint nor the binding details are part of what a user is offered here.
    return offers.map(({agentHint: _agentHint, bindings: _bindings, ...offer}) => offer);
  }

  listGatekeeperVendors(filter?: GatekeeperVendorFilter): Promise<GatekeeperVendorInfo[]> {
    return retryOnDoReset(() => this.#user.listGatekeeperVendors(filter));
  }

  connectAccount(vendorId: string, resourceUrlPatterns?: string[]): Promise<ConnectFlowStart> {
    return this.#user.connectAccount(vendorId, resourceUrlPatterns);
  }

  completeConnectHandoff(ticket: string, nonce: string): Promise<void> {
    return this.#user.completeConnectHandoff(ticket, nonce);
  }

  ensureAccountResources(accountId: number, resourceUrlPatterns: string[])
      : Promise<ConnectFlowStart | null> {
    return this.#user.ensureAccountResources(accountId, resourceUrlPatterns);
  }

  listAddableGatekeepers(): Promise<GatekeeperVendorInfo[]> {
    return retryOnDoReset(() => this.#user.listAddableGatekeepers());
  }

  provisionAmbientAccount(vendorId: string): Promise<void> {
    return this.#user.provisionAmbientAccount(vendorId);
  }

  subscribeConnectedAccounts(
      subscriber: RpcStub<ConnectedAccountsSubscriber>, filter?: ConnectedAccountsFilter)
      : Promise<RpcStub<{}>> {
    return this.#user.subscribeConnectedAccounts(subscriber, filter);
  }

  disconnectAccount(accountId: number): Promise<void> {
    return this.#user.disconnectAccount(accountId);
  }

  reconnectAccount(accountId: number): Promise<ConnectFlowStart> {
    return this.#user.reconnectAccount(accountId);
  }

  startResourceConfigurator(
      accountId: number,
      resourceUrlPattern: string) {
    return this.#user.startResourceConfigurator(accountId, resourceUrlPattern);
  }

  async dismissSharedGadget(gadgetId: string): Promise<void> {
    return this.#user.forgetSharedGadget(gadgetId);
  }

  async listOwnBlueprints(): Promise<BlueprintUserSummary[]> {
    return retryOnDoReset(() => this.#user.listBlueprints());
  }

  async getOwnBlueprint(blueprintId: string): Promise<BlueprintUserSummary | null> {
    return retryOnDoReset(() => this.#user.getBlueprint(blueprintId));
  }

  async listLibraryBlueprints(): Promise<BlueprintLibrarySummary[]> {
    return retryOnDoReset(() => this.#user.listLibraryBlueprints());
  }

  async setBlueprintPinned(blueprintId: string, pinned: boolean): Promise<void> {
    return this.#user.setBlueprintPinned(blueprintId, pinned);
  }

  async isBlueprintPinned(blueprintId: string): Promise<boolean> {
    return retryOnDoReset(() => this.#user.isBlueprintPinned(blueprintId));
  }

  async listFeaturedBlueprints(): Promise<BlueprintPublicInfo[]> {
    return (await listFeaturedBlueprintsFromKv(this.env)).map(
        blueprint => publicBlueprintInfo(blueprint.id, blueprint.metadata));
  }

  async addBlueprintToLibrary(blueprintId: string): Promise<void> {
    return this.#user.addBlueprintToLibrary(blueprintId);
  }

  async removeBlueprintFromLibrary(blueprintId: string): Promise<void> {
    return this.#user.removeBlueprintFromLibrary(blueprintId);
  }

  isBlueprintInLibrary(blueprintId: string): Promise<{ uploaded: boolean } | null> {
    return retryOnDoReset(() => this.#user.isBlueprintInLibrary(blueprintId));
  }

  async importBlueprint(archive: ReadableStream<Uint8Array>): Promise<string> {
    let { metadata, contentLength, content } = await parseBlueprintArchive(archive);
    delete metadata.screenshot;
    metadata.kind = sanitizeWorkspaceKind(metadata.kind);
    metadata.dataContract = sanitizeDataContract(metadata.dataContract);
    if (metadata.dataContract === undefined) delete metadata.dataContract;
    let blueprintId = randomBlueprintId();
    let r2Key = `${blueprintId}/${metadata.version}`;

    try {
      let fixedLengthStream = new FixedLengthStream(contentLength);

      await Promise.all([
        content.pipeTo(fixedLengthStream.writable),
        this.env.BLUEPRINT_CONTENT.put(r2Key, fixedLengthStream.readable,
            { customMetadata: blueprintVersionMetadata(metadata.kind, metadata.dataContract) }),
      ]);

      let kvRecord: BlueprintKvRecord = {
        metadata,
        ownerId: this.#userId.toString(),
      };

      await this.env.BLUEPRINTS.put(blueprintId, JSON.stringify(kvRecord));

      await this.#user.importBlueprint(blueprintId, metadata);

      recordAnalytics(this.ctx, this.env, {
        event_name: "blueprint_imported",
        user_id: this.#userId.toString(),
        blueprint_id: blueprintId,
      });

      return blueprintId;
    } catch (err) {
      // Try to delete what we uploaded, but don't wait for results becasue there's nothing we
      // can do if they fail, and we already have an error to throw.
      this.env.BLUEPRINTS.delete(blueprintId);
      this.env.BLUEPRINT_CONTENT.delete(r2Key);
      throw err;
    }
  }

  async newGadgetFromBlueprint(
    blueprintId: string,
    bindings: Record<string, BlueprintBindingAssignment>,
    options?: BlueprintInstallOptions
  ): Promise<RpcStub<Overseer>> {
    // 1. Read the pinned version, refusing a missing one, one of a kind the caller didn't ask for,
    //    or an assignment that version has no binding for, before anything is created.
    let {kvRecord, code, install, bindings: blueprintBindings} =
        await readBlueprintVersionToInstall(this.env, blueprintId, bindings, options);

    // 2. Create new Overseer DO (same as newGadget()).
    let id = this.overseers.newUniqueId().toString();
    await this.#user.newGadget(id, kvRecord.metadata.title);
    let overseerResult = await this.#openGadgetInternal(id);

    // 3. Initialize from blueprint code.
    let overseerDo = this.overseers.get(this.overseers.idFromString(id));
    await overseerDo.initializeFromBlueprint(code, kvRecord.metadata.title, install,
        deploymentOutputForBlueprint(await readAdminConfig(this.env), blueprintId,
            sanitizeBlueprintOutput(kvRecord.metadata.output)));

    // 4. Create gatekeepers from assignments and bind them into the workspace's (only) gadget.
    let metadata = await overseerResult.getMetadata();
    let gadgetId = metadata.defaultGadgetId!;
    using gadget = await overseerResult.getGadget(gadgetId);
    const idOf = async (created: {getId(): Promise<WorkpieceId>} & Disposable | null,
                        bindingName: string) => {
      if (!created) throw new Error(`Failed to create gatekeeper for binding "${bindingName}".`);
      using gk = created;
      return await gk.getId();
    };
    await createBlueprintBindings({
      create: async (bindingName, assignment) => idOf(assignment.type === "gatekeeper"
          ? await overseerResult.newGatekeeper(assignment.accountId, assignment.resourceUrl)
          : await overseerResult.newAiModelGatekeeper(assignment.modelId), bindingName),
      createSpawner: async config =>
          idOf(await overseerResult.newAgentSpawnerGatekeeper(config), config.displayName),
      bind: (bindingName, id) => gadget.bind(bindingName, id),
    }, gadgetId, blueprintBindings, bindings);

    recordAnalytics(this.ctx, this.env, {
      event_name: "gadget_created",
      user_id: this.#userId.toString(),
      gadget_id: id,
      blueprint_id: blueprintId,
      source: "blueprint",
    });

    // @ts-expect-error Cap'n Web RPC stubs and native RPC stubs are compatible but the type
    //     system doesn't know this.
    return overseerResult;
  }

  async deleteOrphanedBlueprint(blueprintId: string): Promise<void> {
    return this.#user.deleteOwnedBlueprint(blueprintId);
  }

  async getBlueprintInfo(blueprintId: string): Promise<BlueprintPublicInfo | null> {
    let kvRecord = await readBlueprintKvRecord(this.env, blueprintId);
    return kvRecord ? publicBlueprintInfo(blueprintId, kvRecord.metadata) : null;
  }

  async getBlueprintScreenshot(blueprintId: string): Promise<BlueprintScreenshotUpload | null> {
    let screenshot = await readBlueprintKvRecord(this.env, blueprintId)
        ? await readBlueprintScreenshot(this.env, blueprintId) : null;
    if (!screenshot) return null;
    return { mimeType: screenshot.mimeType,
      content: new Uint8Array(await new Response(screenshot.body).arrayBuffer()) };
  }

  requestPublication(blueprintId: string, destination: PublicationDestination)
      : Promise<PublicationRecord> {
    return this.#user.requestPublication(blueprintId, destination);
  }

  listOwnPublications(): Promise<PublicationRecord[]> {
    return retryOnDoReset(() => this.#user.listPublications());
  }

  async withdrawPublication(recordId: string, reason: string): Promise<PublicationRecord> {
    return this.#user.withdrawOwnPublication(recordId, checkedReason(reason));
  }

  // --- Gatekeeper management apps ---

  // The management apps available to the current user: their connected accounts that declare a
  // top-level UI (AccountDescription.providesUi). The app id is the gatekeeper's routing id (its
  // vendor id, e.g. "context"), so each app is hosted at /gatekeepers/<vendorId>. UI-providing
  // accounts are auto-provisioned singletons (one per vendor), so the vendor id identifies them.
  async listGatekeeperApps(): Promise<GatekeeperAppInfo[]> {
    // listProvidedAccounts provisions auto-provisioned accounts first (idempotent), so their apps
    // appear in the nav even before the user opens a gadget — in a single round trip.
    let accounts = await this.#user.listProvidedAccounts();
    return accounts
        .filter((account: (typeof accounts)[number]) => account.description.providesUi)
        .map((account: (typeof accounts)[number]) => ({
          id: account.vendorId,
          title: account.description.providesUi!.title,
          icon: account.description.providesUi!.icon,
        }));
  }

  async getGatekeeperApp(id: string): Promise<GatekeeperUiFrame | null> {
    // Self-sufficient: listProvidedAccounts provisions auto-provisioned accounts first (idempotent),
    // so a direct URL load of /gatekeepers/$id works without racing the Header's listGatekeeperApps.
    let user = this.#user;  // one stub for both calls
    let accounts = await user.listProvidedAccounts();
    let app = accounts.find((account: (typeof accounts)[number]) => account.vendorId === id && account.description.providesUi);
    if (!app) return null;
    // isAdmin is supplied fresh per open so admin-gated features reflect the user's current status.
    return user.startAccountAppUi(app.accountId, { isAdmin: this.#isAdmin() });
  }

  // A display hint; the overseer re-asks at every share and publish (requireSharedConfiguration).
  async holdsSharedConfiguration(action: SharedConfigurationAction): Promise<boolean> {
    if (action !== "build" && action !== "publish") throw new Error("Unknown action.");
    try {
      return await this.#user.holdsSharedConfiguration(action);
    } catch {
      return false;
    }
  }

  // --- Deployment admin ---

  async amIAdmin(): Promise<boolean> {
    return this.#isAdmin();
  }

  async getAdminApi(): Promise<RpcStub<AdminApi> | null> {
    if (!this.#isAdmin()) return null;
    // #isAdmin() guarantees a non-empty user id name. Forwarded to gatekeepers when listing the
    // resource catalog so RBAC-gated ones still surface for this admin.
    let adminUserId = this.#userId.name!;
    // @ts-expect-error Cap'n Web RPC stubs and native RPC targets are compatible but the type
    //     system doesn't know this.
    return new AdminApiImpl(this.adminSettings.getByName(""), adminUserId);
  }

  async getOperateSession(): Promise<RpcStub<OperateSession>> {
    let claim = () => this.#user.claimOperateSessionWorkspace(this.overseers.newUniqueId().toString());
    // @ts-expect-error Cap'n Web RPC stubs and native RPC targets are compatible but the type
    //     system doesn't know this.
    return new OperateSessionImpl(() => this.#user, async () => {
      return this.#openGadgetInternal(await claim(), undefined, undefined, true);
    }, id => this.#openGadgetInternal(id),
    userId => wrapDoStubForTelemetry(this.users.get(this.users.idFromName(userId))),
    boardRef => this.ctx.exports.SubjectPresenceDurableObject.getByName(boardRef), {
      enabled: () => hostBoardsEnabled(this.env),
      boundViews: () => boundViewsEnabled(this.env),
      userId: this.#userId.toString(),
      desk: async initialize => {
        let id = await claim();
        // Opening it once as the session marks it the owner's operate session workspace.
        if (initialize) (await this.#openGadgetInternal(id, undefined, undefined, true))[Symbol.dispose]();
        return this.overseers.get(this.overseers.idFromString(id));
      },
    });
  }
}

// What OperateSessionImpl needs for host boards: the switch, the caller's user id (the owner of
// their operate session workspace) and that workspace's Durable Object, which holds their
// selections and runs every read (see host-boards.ts). Bound views, which show those reads, have a
// switch of their own.
type HostBoardDeps = {
  enabled: () => boolean;
  boundViews: () => boolean;
  userId: string;
  desk: (initialize: boolean) => Promise<DurableObjectStub<OverseerDurableObject>>;
};

/**
 * Where a `startFlow`'s flow may be defined, each read through the caller's own access and
 * undefined where it has no such flow (or can't be read).
 */
type FlowStartSources = {
  /** The flow as the published console open on the caller's page offers it (`ConsolePublication.flows`). */
  published: () => Promise<OperateFlowContent | undefined>;
  /** The flow as the caller's own flows hold it, in the event's workspace. */
  stored: () => Promise<OperateFlowContent | undefined>;
};

/**
 * Checks a `startFlow` against its flow's authoritative definitions, the published one first:
 * refused with `flowUnavailable` if no source defines the flow, and with `invalidEvent` unless its
 * `title` and `steps` (order included) equal one of the definitions found. The event is never
 * rewritten, so the logged event is what the client sent and replays as it ran.
 */
async function checkFlowStart(event: Extract<OperateEvent, { type: "startFlow" }>,
    sources: FlowStartSources): Promise<void> {
  let found = false;
  for (let read of [sources.published, sources.stored]) {
    let flow = await read();
    if (!flow) continue;
    found = true;
    if (flow.title === event.title && flow.steps.length === event.steps.length &&
        flow.steps.every((step, index) => step === event.steps[index]) &&
        sameFlowPages(flow.pages, event.pages)) {
      return;
    }
  }
  throw createOperateSessionError(found
      ? OPERATE_SESSION_ERROR_CODES.invalidEvent : OPERATE_SESSION_ERROR_CODES.flowUnavailable);
}

// Whether two flows name the same pages, states and routes, in order (both naming none counts).
function sameFlowPages(a: OperateFlowPage[] | undefined, b: OperateFlowPage[] | undefined): boolean {
  let canon = (pages: OperateFlowPage[] | undefined) => pages === undefined ? undefined
    : JSON.stringify(pages.map(page => [page.name, page.states ?? null,
        (page.routes ?? null)?.map(route => [route.label, route.to]) ?? null]));
  return canon(a) === canon(b);
}

// The caller's console context, re-read through their own access: their session must show the
// console from that source at that revision, and that must still be the console's revision. A
// host board's context also needs that revision to offer the entry.
type ConsoleRun = { workspaceId: string; console: OperateConsole; sessionSeq: number };
type HostBoardRun = { workspaceId: string; entry: HostBoardEntry; sessionSeq: number };

// Returned by getOperateSession(). The session's state lives in the user DO, which serializes every
// dispatch; this capability only forwards to it, minting a fresh user-DO stub per call (see #user).
@validateRpc()
export class OperateSessionImpl extends RpcTarget implements OperateSession {
  constructor(private user: () => DurableObjectStub<UserDurableObject>,
      private openWorkspace: () => Promise<NativeRpcStub<Overseer>>,
      private openConsoleWorkspace: (id: string) => Promise<NativeRpcStub<Overseer>>,
      private otherUser: (userId: string) => DurableObjectStub<UserDurableObject>,
      private subjectPresence: (boardRef: string) => DurableObjectStub<SubjectPresenceDurableObject>,
      private hostBoards: HostBoardDeps) {
    super();
  }

  // Null whenever the context no longer holds, including when anything along the way fails. A
  // draft is read through the caller's own role, so it needs build access every time.
  async #consoleRun(console: ConsoleRef): Promise<ConsoleRun | null> {
    try {
      let page = await this.user().getOperatePage();
      let run = page.state.console;
      if (!run || run.consoleId !== console.consoleId || run.source !== console.source ||
          run.revision !== console.revision) {
        return null;
      }
      using workspace = await this.openConsoleWorkspace(run.workspaceId);
      let saved = await workspace.getConsole(console.consoleId, console.source);
      if (!saved || saved.revision !== console.revision) return null;
      return { workspaceId: run.workspaceId, console: saved, sessionSeq: page.seq };
    } catch {
      return null;
    }
  }

  async #hostBoardRun(console: ConsoleRef, entryId: string, name?: string): Promise<HostBoardRun | null> {
    let run = await this.#consoleRun(console);
    let entry = run?.console.hostBoards?.find(candidate => candidate.id === entryId);
    if (!run || !entry || (name !== undefined && entry.requirement.name !== name)) return null;
    return { workspaceId: run.workspaceId, entry, sessionSeq: run.sessionSeq };
  }

  #hostBoardGuard(console: ConsoleRef, entryId: string, name?: string): () => Promise<HostBoardContext | null> {
    return async () => {
      let run = await this.#hostBoardRun(console, entryId, name);
      return run && { target: run.entry.requirement.target, sessionSeq: run.sessionSeq };
    };
  }

  #requireHostBoards(): void {
    if (!this.hostBoards.enabled()) throw new Error(HOST_BOARDS_OFF);
  }

  async selectHostBoardConnection(console: ConsoleRef, entryId: string, accountId: number,
      requestKey: string): Promise<HostBoardSelection> {
    this.#requireHostBoards();
    let run = await this.#hostBoardRun(console, entryId);
    if (!run) throw new Error(`Console ${console.consoleId} at revision ${console.revision} is not open in your operate session with host board ${entryId}.`);
    let desk = await this.hostBoards.desk(true);
    return desk.selectHostBoard(this.hostBoards.userId, requestKey,
        { workspaceId: run.workspaceId, consoleId: console.consoleId, source: console.source,
          revision: console.revision, entryId, accountId },
        { target: run.entry.requirement.target, sessionSeq: run.sessionSeq },
        this.#hostBoardGuard(console, entryId));
  }

  async getConsoleHostBoard(console: ConsoleRef, entryId: string): Promise<RpcStub<ConsoleHostBoard>> {
    this.#requireHostBoards();
    let run = await this.#hostBoardRun(console, entryId);
    if (!run) {
      throw new Error(`Console ${console.consoleId} at revision ${console.revision} is not open in your operate session with host board ${entryId}.`);
    }
    // The handle names its one requirement; any other name is refused before anything is read.
    let requirement = run.entry.requirement.name;
    // @ts-expect-error An RpcTarget implementing the interface works in place of a stub, but the
    //     type system doesn't know this.
    return new ConsoleHostBoardImpl({
      read: async name => {
        if (name !== requirement) throw new Error(`Host board ${entryId} has no requirement ${name}.`);
        return this.#readHostBoard(console, entryId, name);
      },
      subscribe: subscriber => this.#subscribeHostBoardSelection(console, entryId, subscriber),
    });
  }

  /**
   * Plain data under the host boards' guard (see describeBoundView). A draft's spec is read through
   * the caller's own build access to the console workspace, never through authored code.
   */
  async getConsoleBoundView(console: ConsoleRef, entryId: string, options: { commitId?: string } = {})
      : Promise<BoundViewDescription> {
    return describeBoundView(console, entryId, options, {
      enabled: this.hostBoards.boundViews,
      run: () => this.#consoleRun(console),
      readDraft: async (workspaceId, commitId) => {
        using workspace = await this.openConsoleWorkspace(workspaceId);
        return await workspace.getConsoleBoundViewDraft(console.consoleId, console.revision, entryId, commitId);
      },
    });
  }

  async listHostBoardReads(): Promise<HostBoardReadAudit[]> {
    let desk = await this.hostBoards.desk(false);
    return desk.listHostBoardReads(this.hostBoards.userId);
  }

  // `readAt` is taken before anything is awaited, and one absolute deadline from it covers reaching
  // the operate workspace and its desk's whole read (which enforces the same deadline itself and
  // owns every effect).
  async #readHostBoard(console: ConsoleRef, entryId: string, name: string): Promise<HostBoardView> {
    let readAt = Date.now();
    if (!this.hostBoards.enabled()) return { status: "unavailable" };
    return readByDeadline(readAt, async () => {
      let desk = await this.hostBoards.desk(false);
      return await desk.readHostBoard(this.hostBoards.userId,
          { consoleId: console.consoleId, entryId, requirementName: name, source: console.source,
            revision: console.revision, readAt },
          this.#hostBoardGuard(console, entryId, name)) as HostBoardView;
    }, { now: () => Date.now(), sleep: ms => new Promise(resolve => setTimeout(resolve, ms)) });
  }

  // One delivery lane per subscription (HostBoardSelectionRelay): snapshot first, newest state
  // only, the caller's context re-checked before each delivery, and exactly one `unknown` when it
  // ends. The selection workspace dropping its reference to `forward` (on its reset, or when the
  // subscription ends) is observed as `forward`'s disposal, the same signal #openGadgetInternal
  // uses, so a reset ends the subscription instead of leaving it silently live.
  async #subscribeHostBoardSelection(console: ConsoleRef, entryId: string,
      subscriber: RpcStub<(update: HostBoardSelectionUpdate) => void>): Promise<RpcStub<{}>> {
    this.#requireHostBoards();
    let run = await this.#hostBoardRun(console, entryId);
    if (!run) throw new Error(`Console ${console.consoleId} at revision ${console.revision} is not open in your operate session with host board ${entryId}.`);
    let target = run.entry.requirement.target;
    let deliver = subscriber.dup();
    let subscription: { [Symbol.dispose](): void } | undefined;
    let relay = new HostBoardSelectionRelay(async update => { await deliver(update); }, async () => {
      let now = await this.#hostBoardRun(console, entryId);
      return !!now && now.entry.requirement.target === target && this.hostBoards.enabled();
    }, () => {
      subscription?.[Symbol.dispose]();
      deliver[Symbol.dispose]();
    });
    let setUp = false;
    let forward = async (state: HostBoardSelectionState) => { relay.push(state); };
    (forward as unknown as Disposable)[Symbol.dispose] = () => { if (setUp) relay.end(); };
    try {
      let desk = await this.hostBoards.desk(true);
      let result = await desk.subscribeHostBoardSelection(this.hostBoards.userId, target, forward) as
          unknown as { snapshot: HostBoardSelectionState; subscription: { [Symbol.dispose](): void } };
      subscription = result.subscription;
      setUp = true;
      if (relay.ended) subscription[Symbol.dispose]();
      relay.start(result.snapshot);
    } catch (error) {
      relay.abandon();
      throw error;
    }
    // @ts-expect-error An RpcTarget works in place of a stub, but the type system doesn't know this.
    return new HostBoardSubscriptionHandle(() => relay.end());
  }

  // The reducer is pure, so it can't know whether a view or screen still belongs to the console a
  // session copied in. Console navigation is checked here against the revision the session opened
  // (the published one, or the draft a builder previews), read through the caller's own role in its
  // workspace, so a stale or forged event can't point the page outside the console, and only build
  // access reads a draft. Once a new revision is published, the next navigation is refused and the
  // person reopens the console on it. The operate agent can't send these events.
  async #checkConsoleEvent(event: OperateEvent): Promise<void> {
    if (event.type !== "openConsole" && event.type !== "openView" &&
        !(event.type === "showScreen" && event.screenId !== null)) return;
    let run = event.type === "openConsole" ? null : (await this.user().getOperatePage()).state.console;
    let target = event.type === "openConsole" ? event : run;
    if (!target) return;  // No console is open: the reducer refuses the event.
    let saved;
    try {
      using workspace = await this.openConsoleWorkspace(target.workspaceId);
      saved = await workspace.getConsole(target.consoleId, target.source);
    } catch {
      saved = undefined;
    }
    if (!saved || consoleEventMismatch(saved, run, event) !== null) {
      throw createOperateSessionError(OPERATE_SESSION_ERROR_CODES.consoleChanged);
    }
  }

  // A startFlow copies a title and steps into the session, and the reducer can't know whether they
  // are a flow's at all, so they must equal an authoritative definition read through the caller's
  // own access (see checkFlowStart): the copy the published console open on the page offers, at the
  // revision it opened, or the caller's own flows, which only owner and build access can list. The
  // page checked is the one at `expectedSeq`, which the user DO's append also requires, so it can't
  // change in between.
  async #checkFlowStart(event: OperateEvent, expectedSeq: number): Promise<void> {
    if (event.type !== "startFlow") return;
    let page = await this.user().getOperatePage();
    if (page.seq !== expectedSeq) throw createOperateSessionError(OPERATE_SESSION_ERROR_CODES.conflict);
    let run = page.state.console;
    await checkFlowStart(event, {
      published: async () => {
        if (run?.source !== "published" || run.workspaceId !== event.workspaceId) return undefined;
        try {
          using workspace = await this.openConsoleWorkspace(run.workspaceId);
          let saved = await workspace.getConsole(run.consoleId, "published");
          if (!saved || saved.revision !== run.revision) return undefined;
          return saved.published?.flows?.find(flow => flow.id === event.flowId);
        } catch {
          return undefined;
        }
      },
      stored: async () => {
        try {
          using workspace = await this.openConsoleWorkspace(event.workspaceId);
          return (await workspace.listFlows()).find(flow => flow.id === event.flowId);
        } catch {
          return undefined;  // Unreachable, or no role there that lists flows (a use-role one).
        }
      },
    });
  }

  // A navigateFlow or backFlow moves to another of the run's pages, all checked against an
  // authoritative definition when the run started (#checkFlowStart). The destination's screen is
  // checked again now, through the caller's own access to the run's workspace, so a page whose
  // screen was removed, or that their access no longer shows (a use-role session sees published
  // screens only), is refused with `flowPageUnavailable`, and any other failure of that read with
  // the retryable `flowNavigationFailed` (see checkFlowDestination). Whether the move is a route of the current
  // page is the reducer's to say (invalidEvent), at the same `expectedSeq`.
  async #checkFlowNavigation(event: OperateEvent, expectedSeq: number): Promise<void> {
    if (event.type !== "navigateFlow" && event.type !== "backFlow") return;
    let page = await this.user().getOperatePage();
    if (page.seq !== expectedSeq) throw createOperateSessionError(OPERATE_SESSION_ERROR_CODES.conflict);
    let run = page.state.flow;
    if (!run?.pages) return;
    let index = event.type === "navigateFlow"
      ? run.pages.findIndex(candidate => candidate.name === event.to) : run.history?.at(-1);
    if (index === undefined || index < 0) return;
    let screen = run.steps[index]!;
    await checkFlowDestination(async () => {
      using workspace = await this.openConsoleWorkspace(run.workspaceId);
      return workspace.getCanvas(screen);
    });
  }

  async subscribe(subscriber: RpcStub<(update: OperateSessionUpdate) => void>)
      : Promise<RpcStub<{}>> {
    return this.user().subscribeOperateSession(subscriber);
  }

  // A board is reached only through a connection the caller can reach: the named workspace, opened
  // with their own access (the session's own workspace, or a console workspace they build in),
  // must hold one for exactly that reference. A use-role operator cannot look up a console
  // workspace's connections, so their boards name their own session workspace. Returns the opened
  // workspace, which the caller disposes; throws `boardUnavailable` otherwise.
  async #reachBoard(board: OperateBoardRef): Promise<NativeRpcStub<Overseer>> {
    let workspace;
    try {
      workspace = await this.openConsoleWorkspace(board.workspaceId);
      using connection = await workspace.getGatekeeperByResourceUrl(board.boardRef);
      if (connection !== null) return workspace;
    } catch {
      // Unreachable, like a workspace with no such connection.
    }
    workspace?.[Symbol.dispose]();
    throw createOperateSessionError(OPERATE_SESSION_ERROR_CODES.boardUnavailable);
  }

  async dispatch(event: OperateEvent, expectedSeq: number): Promise<OperateSessionSnapshot> {
    // Only the kernel records handovers (handOver), so a session's log can't claim one that
    // never happened.
    // Nor a company change (FAC-88), which only the user DO records.
    if (event.type === "handoverReceived" || event.type === "handoverSent" || event.type === "companyChanged") {
      throw createOperateSessionError(OPERATE_SESSION_ERROR_CODES.invalidEvent);
    }
    await this.#checkConsoleEvent(event);
    await this.#checkFlowStart(event, expectedSeq);
    await this.#checkFlowNavigation(event, expectedSeq);
    if (event.type === "openBoard") (await this.#reachBoard(event.board))[Symbol.dispose]();
    return this.user().dispatchOperateEvent(event, expectedSeq, "person");
  }

  async listEvents(afterSeq: number, limit: number): Promise<OperateEventRecord[]> {
    return this.user().listOperateEvents(afterSeq, limit);
  }

  // Widget local states (FAC-86). The declaration is read from the published console through the
  // person's own access on every call, never taken from the caller. A `person` widget's state lives
  // in the person's user DO, a `session` one only on this connection; neither touches the page.
  #sessionWidgetStates = new WidgetStateMemory();
  // The person's presentation epoch these session states belong to (FAC-88): when the user DO says
  // the company has changed since, they are the former company's and are dropped before any read.
  #sessionWidgetEpoch: number | null = null;

  async #sessionWidgets(): Promise<WidgetStateMemory> {
    let epoch = await this.user().presentationEpoch();
    if (epoch !== this.#sessionWidgetEpoch) {
      this.#sessionWidgetStates = new WidgetStateMemory();
      this.#sessionWidgetEpoch = epoch;
    }
    return this.#sessionWidgetStates;
  }

  async #widgetMachine(ref: OperateWidgetRef): Promise<WidgetStateMachine> {
    let checked = parseOperateWidgetRef(ref);
    using workspace = await this.openConsoleWorkspace(checked.workspaceId);
    let machine = await workspace.getConsoleWidgetStates(checked.consoleId, checked.revision, checked.gadgetId);
    if (!machine) throw new WidgetStateError(WIDGET_STATE_ERROR_CODES.noStates, "This widget declares no local states.");
    return machine;
  }

  // The state key of the widget `ref` names, from the checked ref. A placement's own state
  // (FAC-13) is kept only for one of the person's placements that shows a widget of that console.
  async #widgetStateKey(ref: OperateWidgetRef): Promise<string> {
    let checked = parseOperateWidgetRef(ref);
    if (checked.placementId !== undefined) {
      let { placements } = await this.user().listWidgetPlacements();
      let placed = placements.find(placement => placement.placementId === checked.placementId)?.ref;
      if (placed?.type !== "console-widget" || placed.workspaceId !== checked.workspaceId || placed.consoleId !== checked.consoleId) {
        throw new WidgetPlacementError(WIDGET_PLACEMENT_ERROR_CODES.notFound, "That placement is no longer on your canvas.");
      }
    }
    return widgetStateKey(checked);
  }

  async getWidgetState(ref: OperateWidgetRef): Promise<WidgetStateSnapshot> {
    let machine = await this.#widgetMachine(ref);
    let key = await this.#widgetStateKey(ref);
    if (machine.persistence === "person") return this.user().readWidgetState(key, machine);
    return (await this.#sessionWidgets()).read(key, machine);
  }

  /**
   * The machine is loaded first; the session path then checks and writes with no await between
   * (WidgetStateMemory.transition), and the person path does the same inside the user DO.
   */
  async transitionWidget(ref: OperateWidgetRef, event: string, expectedSeq: number): Promise<WidgetStateSnapshot> {
    let machine = await this.#widgetMachine(ref);
    let key = await this.#widgetStateKey(ref);
    let snapshot = machine.persistence === "person"
      ? await this.user().transitionWidgetState(key, machine, event, expectedSeq)
      : (await this.#sessionWidgets()).transition(key, machine, event, expectedSeq);
    let { navigation, prompt } = await this.#wiredEffects(parseOperateWidgetRef(ref), event);
    return { ...snapshot, ...(navigation ? { navigation } : {}), ...(prompt ? { prompt } : {}) };
  }

  listWidgetPlacements(): Promise<WidgetPlacements> {
    return this.user().listWidgetPlacements();
  }

  /** Checked here, at the client's boundary, and again in the user DO, which owns the write. */
  saveWidgetPlacement(placement: WidgetPlacementInput, expectedRevision: number): Promise<WidgetPlacements> {
    return this.user().saveWidgetPlacement(parseWidgetPlacementInput(placement), expectedRevision);
  }

  removeWidgetPlacement(placementId: string, expectedRevision: number): Promise<WidgetPlacements> {
    return this.user().removeWidgetPlacement(placementId, expectedRevision);
  }

  /** FAC-14: the agent overlay is the person's to keep, place or dismiss, here, on their own session. */
  getAgentView(): Promise<AgentViewOverlay> {
    return this.user().getAgentView();
  }

  keepAgentView(placementId: string, expectedRevision: number): Promise<WidgetPlacements> {
    return this.user().keepAgentView(placementId, expectedRevision);
  }

  dismissAgentView(placementId: string): Promise<AgentViewOverlay> {
    return this.user().dismissAgentView(placementId);
  }

  acceptAgentPlacement(proposalId: string, expectedRevision: number): Promise<WidgetPlacements> {
    return this.user().acceptAgentPlacement(proposalId, expectedRevision);
  }

  dismissAgentPlacement(proposalId: string): Promise<AgentViewOverlay> {
    return this.user().dismissAgentPlacement(proposalId);
  }

  /**
   * FAC-137: temporary canvases live in the session's own workspace, opened with the person's own
   * access (OperateOverseerInterface), which refuses once a company change retired it.
   */
  async listTemporaryCanvases(): Promise<TemporaryCanvas[]> {
    using workspace = await this.openWorkspace();
    return await workspace.listTemporaryCanvases();
  }

  /** FAC-134 capability 2: personal workflows live in the session's own workspace, like temporary canvases. */
  async listPersonalWorkflows(): Promise<PersonalWorkflow[]> {
    using workspace = await this.openWorkspace();
    return await workspace.listPersonalWorkflows();
  }

  /** FAC-134 capability 3: delegates live in the session's own workspace, like personal workflows. */
  async listDelegates(): Promise<DelegateSummary[]> {
    using workspace = await this.openWorkspace();
    return await workspace.listDelegates();
  }

  /** Stops one of the person's own running delegates, in the session's own workspace. */
  async stopDelegate(delegateId: string): Promise<void> {
    using workspace = await this.openWorkspace();
    await workspace.stopDelegate(delegateId);
  }

  async getTemporaryCanvas(id: string): Promise<TemporaryCanvas> {
    using workspace = await this.openWorkspace();
    return await workspace.getTemporaryCanvas(id);
  }

  async saveTemporaryCanvas(id: string, expectedRevision: number): Promise<TemporaryCanvas> {
    using workspace = await this.openWorkspace();
    return await workspace.saveTemporaryCanvas(id, expectedRevision);
  }

  async removeTemporaryCanvas(id: string, expectedRevision: number): Promise<void> {
    using workspace = await this.openWorkspace();
    await workspace.removeTemporaryCanvas(id, expectedRevision);
  }

  // FAC-94: where `event` on widget `ref` leads, if the published page the person is shown wires it
  // to `navigate`, and the move made there through the person's own checked dispatch: showScreen
  // within the open view, else openView of a view showing that screen. The page is read through the
  // person's own access, from the console open on their page at the widget's revision. Nothing is
  // navigated for an unwired event, a widget the page doesn't place, a console not open at that
  // revision, a running flow (it moves by its own routes, FAC-87) or a page that can't be read; the
  // widget's transition has already happened and stands. FAC-98: the first wired `insert-prompt`
  // on that same page is returned as `prompt`, to this session alone and written nowhere, as a
  // draft for the person's own composer; nothing is sent. Nothing else runs: publication refuses a widget
  // event that leads to a requested action (`publishedPages`), so none grants authority.
  async #wiredEffects(ref: OperateWidgetRef, event: string): Promise<{ navigation?: WidgetNavigation; prompt?: WidgetPrompt }> {
    let page = await this.user().getOperatePage();
    let run = page.state.console;
    if (!run || page.state.flow || run.source !== "published" || run.workspaceId !== ref.workspaceId ||
        run.consoleId !== ref.consoleId || run.revision !== ref.revision) {
      return {};
    }
    let saved, shown;
    try {
      using workspace = await this.openConsoleWorkspace(run.workspaceId);
      saved = await workspace.getConsole(run.consoleId, "published");
      let view = saved?.views.find(candidate => candidate.id === run.viewId);
      let screenId = run.screenId ?? (view?.type === "screen" ? view.screen : null);
      shown = saved && saved.revision === run.revision && screenId !== null
        ? await workspace.getConsolePage(run.consoleId, screenId, "published") : null;
    } catch {
      return {};
    }
    if (!saved || !shown) return {};
    let effects = canvasPageEffects(shown, `gadget:${ref.gadgetId}`, event);
    let wired = effects.find(effect => effect.kind === "insert-prompt");
    let prompt = wired ? { prompt: { text: wired.text } } : {};
    let target = effects.find(effect => effect.kind === "navigate");
    if (!target) return prompt;
    let screenId = target.page;
    let move = consoleScreenMove(saved, run.viewId, screenId);
    if (!move) return { navigation: { screenId, outcome: "refused" }, ...prompt };
    try {
      await this.dispatch(move, page.seq);
      return { navigation: { screenId, outcome: "shown" }, ...prompt };
    } catch {
      return { navigation: { screenId, outcome: "refused" }, ...prompt };
    }
  }

  /**
   * The recipient's copy is appended first: it is the one that matters, and if it is refused
   * (an invalid note) nothing has been recorded anywhere. The two DOs can't be written atomically,
   * so a failure recording the sender's copy leaves the delivered handover in place.
   */
  async handOver(recipientId: string, note: string): Promise<OperateHandover> {
    let user = this.user();
    let { board } = (await user.getOperatePage()).state;
    if (!board) throw createOperateSessionError(OPERATE_SESSION_ERROR_CODES.invalidEvent);
    (await this.#reachBoard(board))[Symbol.dispose]();
    let sender = await user.whoami();
    let recipient = this.otherUser(recipientId);
    let profile = recipientId === sender.id ? null : await recipient.whoamiIfExists();
    if (!profile) throw createOperateSessionError(OPERATE_SESSION_ERROR_CODES.recipientUnavailable);
    // A handover names a board, the sender and a note, all of the sender's company (FAC-88): it
    // reaches only someone working in that company now, which the recipient's own DO decides in
    // the same step as the append (receiveHandover); otherwise it is refused as if there were no
    // one else, and nothing is appended anywhere.
    let fromCompany = await user.currentPresentationCompany();
    let handover: OperateHandover = {
      id: crypto.randomUUID(),
      from: { id: sender.id, name: sender.name },
      to: { id: profile.id, name: profile.name },
      boardRef: board.boardRef,
      issueId: board.issueId,
      note,
    };
    await deliverHandover(recipient, handover, fromCompany);
    await user.dispatchOperateEvent({ type: "handoverSent", handover }, null, "person");
    return handover;
  }

  async subscribeToSubjectPresence(
      subscriber: RpcStub<PresenceSubscriber<OperateSubjectParticipant>>): Promise<RpcStub<{}>> {
    let user = this.user();
    let { board } = (await user.getOperatePage()).state;
    if (!board) throw createOperateSessionError(OPERATE_SESSION_ERROR_CODES.invalidEvent);
    (await this.#reachBoard(board))[Symbol.dispose]();
    return this.subjectPresence(board.boardRef).join(await user.whoami(), board.issueId, subscriber);
  }

  async listSubjectAudit(subject: OperateBoardRef, cursor?: OperateSubjectAuditCursor)
      : Promise<OperateSubjectAuditPage> {
    using workspace = await this.#reachBoard(subject);
    let { beforeSeq = null, beforeActionId = null } = cursor ?? {};
    let fromStart = cursor === undefined;
    let events = fromStart || beforeSeq !== null
        ? await this.user().listOperateSubjectEvents(subject.boardRef, beforeSeq)
        : { events: [], nextBeforeSeq: null };
    let actions = fromStart || beforeActionId !== null
        ? await workspace.listActions(
            { beforeId: beforeActionId ?? undefined, filter: "all" })
        : { entries: [], nextBeforeId: undefined };
    let next = { beforeSeq: events.nextBeforeSeq, beforeActionId: actions.nextBeforeId ?? null };
    return {
      events: events.events,
      actions: actions.entries.filter(entry => entry.resourceUrl === subject.boardRef),
      next: next.beforeSeq === null && next.beforeActionId === null ? undefined : next,
    };
  }

  async prepareReadRun(): Promise<{threadId: string; runId: string}> {
    return this.user().prepareOperateReadRun();
  }

  async startReadRun(input: OperateReadRun, consoleRead = false): Promise<number> {
    if (typeof consoleRead !== "boolean") throw new Error("UNSUPPORTED_READ_INPUT");
    parseReadRunSelectors(input.threadId, input.runId);
    if (typeof input.message !== "string" || !input.message.trim() || input.message.length > 16_384) {
      throw new Error("UNSUPPORTED_READ_INPUT");
    }
    if (input.navigation && (!Number.isSafeInteger(input.navigation.expectedSeq) ||
        input.navigation.expectedSeq < 0)) throw new Error("UNSUPPORTED_READ_INPUT");
    await this.user().reserveOperateReadRun(input.threadId, input.runId);
    if (input.navigation) await this.dispatch(input.navigation.event, input.navigation.expectedSeq);
    using workspace = await this.openWorkspace();
    const chatId = await workspace.newOperateReadChat(input.message, consoleRead);
    await this.user().bindOperateReadRun(input.threadId, chatId);
    return chatId;
  }

  async getWorkspace(): Promise<RpcStub<Overseer>> {
    // @ts-expect-error Cap'n Web RPC stubs and native RPC stubs are compatible but the type
    //     system doesn't know this.
    return this.openWorkspace();
  }
}

// The guarded host board handle (OperateSession.getConsoleHostBoard). It holds no target, account or
// connection: each call re-resolves the caller's context and selection.
@validateRpc()
class ConsoleHostBoardImpl extends RpcTarget implements ConsoleHostBoard {
  constructor(private calls: {
    read: (name: string) => Promise<HostBoardView>;
    subscribe: (subscriber: RpcStub<(update: HostBoardSelectionUpdate) => void>) => Promise<RpcStub<{}>>;
  }) {
    super();
  }

  async readRequirement(name: string): Promise<HostBoardView> {
    return this.calls.read(name);
  }

  async subscribeSelection(subscriber: RpcStub<(update: HostBoardSelectionUpdate) => void>): Promise<RpcStub<{}>> {
    return this.calls.subscribe(subscriber);
  }
}

// Ends a host board selection subscription when the client disposes it.
class HostBoardSubscriptionHandle extends RpcTarget {
  constructor(private end: () => void) {
    super();
  }

  [Symbol.dispose]() {
    this.end();
  }
}

// A blueprint's stored screenshot, with a content type a browser may render, or null if it has none.
async function readBlueprintScreenshot(env: Env, blueprintId: string)
    : Promise<{ body: ReadableStream<Uint8Array>; mimeType: BlueprintScreenshotUpload["mimeType"] } | null> {
  let object = await env.BLUEPRINT_CONTENT.get(`${BLUEPRINT_SCREENSHOT_R2_PREFIX}${blueprintId}`);
  if (!object) return null;

  let contentType = object.httpMetadata?.contentType;
  return { body: object.body, mimeType: contentType === "image/png" ? "image/png" : "image/jpeg" };
}

// The screenshot route has no session (the session token travels in-band over RPC), so it serves
// only what reaches beyond the deployment, as PublicApi does, or a request Cloudflare Access has
// signed in. Signed-in surfaces otherwise read through AuthenticatedApi.getBlueprintScreenshot.
async function serveBlueprintScreenshot(req: Request, env: Env, blueprintId: string): Promise<Response> {
  let reachable = await readExportedBlueprint(env, blueprintId) !== null ||
      (!!env.CF_ACCESS_AUD && await verifyCfAccessJwt(req, env) !== null);
  let screenshot = reachable ? await readBlueprintScreenshot(env, blueprintId) : null;
  if (!screenshot) return new Response("Not Found", {status: 404});

  return new Response(screenshot.body, {
    headers: {
      "Content-Type": screenshot.mimeType,
      // Only a bundled screenshot may sit in shared caches: anything else must stop at withdrawal.
      "Cache-Control": isBundledBlueprint(blueprintId)
        ? "public, max-age=31536000, immutable" : "private, no-store",
    },
  });
}

// Reaching beyond the deployment takes a bundled blueprint or an active `export` publication of
// the current version (see publication.ts). Anything else reads as missing.
async function readExportedBlueprint(env: Env, id: string): Promise<BlueprintKvRecord | null> {
  let [kvRecord, publications] =
      await Promise.all([readBlueprintKvRecord(env, id), readPublicationSnapshot(env)]);
  if (!kvRecord || isBundledBlueprint(id) || isPublishedAt(publications.records, env,
      publications.offSeenAt, id, kvRecord.metadata.version, "export")) {
    return kvRecord;
  }
  return null;
}

// Returned by startGatekeeperLogin(). Wraps the PendingLogin DO so the client redeems the login
// result through a capability (this stub) rather than a guessable id — no login id is ever exposed
// to the client. The stub alone is not enough: receive() yields the token only once the popup has
// confirmed the attempt's ticket with the nonce (PublicApi.confirmLogin).
@validateRpc()
class LoginAttemptImpl extends RpcTarget implements LoginAttempt {
  constructor(private pending: DurableObjectStub<PendingLogin>) {
    super();
  }

  async receive(): Promise<string | null> {
    return await this.pending.receive();
  }
}

@validateRpc()
class PublicApiImpl extends RpcTarget implements PublicApi {
  users: DurableObjectNamespace<UserDurableObject>;

  // `abortSession` closes the connection; absent for a one-shot request (an HTTP batch, or the
  // operate AG-UI endpoint), which has none to close.
  constructor(private ctx: ExecutionContext, private env: Env,
      abortSession: ((reason: Error) => void) | undefined,
      private accessPayload?: JWTPayload) {
    super();
    this.users = this.ctx.exports.UserDurableObject;
    this.#connection = abortSession ? { close: abortSession, signingOut: false } : undefined;
  }

  #connection: ApiConnection | undefined;

  async ping(): Promise<void> {}

  async getServerConfig(): Promise<ServerConfig> {
    return getServerConfig(this.env);
  }

  async startGatekeeperLogin(vendorId: string, options?: { chooseAccount?: boolean })
      : Promise<{ url: string; nonce: string; attempt: RpcStub<LoginAttempt> }> {
    if (!getAuthGatekeeperAllowlist(this.env).includes(vendorId)) {
      throw new Error(`Sign-in via "${vendorId}" is not enabled on this deployment.`);
    }
    const vendor = getAuthVendorBinding(this.env, vendorId);
    if (!vendor) throw new Error(`No such auth gatekeeper: ${vendorId}`);
    const desc = await vendor.describe();
    if (!desc.providesAuth) throw new Error(`"${vendorId}" does not provide authentication.`);

    // The PendingLogin DO is the rendezvous between this request, the (separate) OAuth-callback
    // invocation, and the popup's confirmLogin(). Its name is the hash of a secret only the popup
    // will hold, so confirmLogin can address it while the client side holds no id at all; the client
    // redeems through the `attempt` capability.
    const { secret, hash } = await newSecretToken();
    const pendingId = this.ctx.exports.PendingLogin.idFromName(hash);
    const pending = this.ctx.exports.PendingLogin.get(pendingId);
    // Mark the attempt as started before the gatekeeper can deliver to it, so receive() answers null
    // while it is still running instead of reporting it expired.
    await pending.begin();
    // A vendor that yields a stable subject keys the account on it, not the email (ADR 0019).
    // A vendor whose sign-in connects (FAC-300) keeps the account, and its sign-in backs the session.
    const connects = desc.providesSubject === true && desc.signInConnects === true;
    const callback = this.ctx.exports.LoginConnectCallbackImpl({ props: {
      pendingId: pendingId.toString(), vendorId,
      ...(desc.providesSubject ? { subject: true } : {}), ...(connects ? { connects: true } : {}),
    } });
    // For most providers, sign-in needs only minimal scopes to verify the user's email (the grant is
    // transient); capability scopes are requested later via an explicit connectAccount. Cloudflare is
    // the exception: signing in with Cloudflare also links AI Gateway billing, so it requests and
    // persists the billing-only scope set up front. A vendor whose sign-in connects is asked to
    // connect (`connect`), with its full scopes, as its connect would be.
    const chooseAccount = desc.chooseAccountLabel && typeof options?.chooseAccount === "boolean"
      ? { chooseAccount: options.chooseAccount } : {};
    const connectOptions = vendorId === CLOUDFLARE_VENDOR_ID
      ? { scopes: "full" as const, resourceUrlPatterns: [] }
      : connects ? { scopes: "full" as const, connect: true, ...chooseAccount } : { scopes: "auth" as const, ...chooseAccount };
    const { url } = await vendor.connectAccount(callback, connectOptions);
    // @ts-expect-error Cap'n Web RPC stubs and native RPC targets are compatible but the type
    //     system doesn't know this.
    return { url, nonce: secret.toHex(), attempt: new LoginAttemptImpl(pending) };
  }

  async confirmLogin(ticket: string, nonce: string): Promise<void> {
    // A nonce naming a DO that never began finds no result there and is refused as expired; reading
    // an empty DO creates nothing. The ticket is checked by confirm() itself.
    const nonceHash = await hashPresentedSecret(nonce);
    if (nonceHash === undefined) throw new Error(EXPIRED_MESSAGE);
    const id = this.ctx.exports.PendingLogin.idFromName(nonceHash);
    await this.ctx.exports.PendingLogin.get(id).confirm(ticket);
  }

  async authenticate(token: string): Promise<AuthenticatedApi> {
    let split = token.split(':');
    if (split.length !== 2) {
      throw createAuthError(AUTH_ERROR_CODES.invalidSessionToken);
    }

    let userId = this.users.idFromName(split[0]);
    await this.users.get(userId).authenticate(split[1]);
    recordAnalytics(this.ctx, this.env, {
      event_name: "user_authenticated",
      user_id: userId.toString(),
      source: "session_token",
    });
    return new AuthenticatedApiImpl(this.ctx, this.env, userId, this.#connection, split[1]);
  }

  async authenticateFromCfAccess(): Promise<AuthenticatedApi> {
    if (!this.accessPayload) {
      throw createAuthError(AUTH_ERROR_CODES.notAuthenticatedWithAccess);
    }

    let email = this.accessPayload.email as string;
    let userId = this.users.idFromName(email);
    let signupsEnabled = (await readAdminConfig(this.env)).signupsEnabled;
    let accountCreated =
        await this.users.get(userId).authenticateFromCfAccess(email, signupsEnabled);
    if (accountCreated) {
      recordAnalytics(this.ctx, this.env, {
        event_name: "account_created",
        user_id: userId.toString(),
        source: "cf_access",
      });
    }
    recordAnalytics(this.ctx, this.env, {
      event_name: "user_authenticated",
      user_id: userId.toString(),
      source: "cf_access",
    });
    return new AuthenticatedApiImpl(this.ctx, this.env, userId, this.#connection);
  }

  async login(username: string, passwordHash: Uint8Array): Promise<string | null> {
    if (this.env.CF_ACCESS_AUD) {
      throw new Error("This deployment requires Cloudflare Access authentication.");
    }
    if (!isPasswordAuthEnabled(this.env)) {
      throw new Error("Password login is disabled on this deployment. Use a sign-in option.");
    }

    username = normalizeUsername(username);

    let id = this.users.idFromName(username);
    let token = await this.users.get(id).login(passwordHash);
    if (!token) return null;

    recordAnalytics(this.ctx, this.env, {
      event_name: "user_authenticated",
      user_id: id.toString(),
      source: "password",
    });

    return `${username}:${token}`;
  }

  async createAccount(username: string, displayName: string, passwordHash: Uint8Array)
      : Promise<string | null> {
    if (this.env.CF_ACCESS_AUD) {
      throw new Error("This deployment requires Cloudflare Access authentication.");
    }
    if (!isPasswordAuthEnabled(this.env)) {
      throw new Error("Password signup is disabled on this deployment. Use a sign-in option.");
    }
    if (!(await readAdminConfig(this.env)).signupsEnabled) {
      throw new Error("New signups are currently disabled on this deployment.");
    }

    username = normalizeUsername(username);

    let id = this.users.idFromName(username);
    let user = this.users.get(id);

    let token = await user.createAccount(username, displayName, passwordHash);
    if (!token) return null;

    recordAnalytics(this.ctx, this.env, {
      event_name: "account_created",
      user_id: id.toString(),
      source: "password",
    });

    return `${username}:${token}`;
  }

  async getBlueprint(id: string): Promise<BlueprintPublicInfo | null> {
    let kvRecord = await readExportedBlueprint(this.env, id);
    if (!kvRecord) return null;

    return publicBlueprintInfo(id, kvRecord.metadata);
  }

  async downloadBlueprint(id: string): Promise<ReadableStream<Uint8Array>> {
    let kvRecord = await readExportedBlueprint(this.env, id);
    if (!kvRecord) throw createPublicationError(PUBLICATION_ERROR_CODES.notPublished);

    let r2Object = await this.env.BLUEPRINT_CONTENT.get(`${id}/${kvRecord.metadata.version}`);
    if (!r2Object) throw new Error("Blueprint content not found in R2.");

    let metadata = { ...kvRecord.metadata };
    delete metadata.screenshot;

    return buildBlueprintArchiveStream(metadata, r2Object.body, r2Object.size);
  }
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext) {
    let url = new URL(req.url);

    if (url.pathname === SITE_LOGO_PATH) {
      return serveSiteLogo(req, env.BLUEPRINT_CONTENT);
    }

    if (url.pathname.startsWith(BLUEPRINT_SCREENSHOT_PATH_PREFIX)) {
      let blueprintId = url.pathname.slice(BLUEPRINT_SCREENSHOT_PATH_PREFIX.length);
      return serveBlueprintScreenshot(req, env, blueprintId);
    }

    // Sign-in via authentication gatekeepers happens entirely within each gatekeeper Worker (the
    // OAuth redirect lands on `/gatekeeper/<name>/oauth`); the result is bridged back to the waiting
    // browser via the `attempt` stub from PublicApi.startGatekeeperLogin(). So the backend no longer
    // hosts /auth/* callbacks.

    if (url.pathname === "/api/client-errors") {
      return handleClientErrorRequest(req, env, ctx);
    }

    if (url.pathname === "/api" || url.pathname === "/api/operate/agui" || url.pathname === "/api/operate/agui/console" || url.pathname === "/api/operate/agui/approval" || url.pathname === "/api/operate/agui/prepare") {
      // Fail closed on a sign-in allowlist the deployment cannot honour, with the reason.
      try {
        await (authGatekeepersChecked ??= assertAuthGatekeepersConfigured(env));
      } catch (err) {
        authGatekeepersChecked = undefined;
        logger.error("sign-in is misconfigured", { event: "auth.gatekeepers.misconfigured", error: err });
        return new Response(`Sign-in is misconfigured: ${err instanceof Error ? err.message : String(err)}`,
          { status: 500 });
      }

      // Make sure the bundled blueprints are installed. The AdminSettings DO doesn't wake
      // merely because someone deployed, so the install needs a trigger; hanging it off API
      // traffic means a fresh deployment is provisioned by its first visitor. Fire-and-forget,
      // and the DO is idempotent.
      if (!bundledBlueprintInstallStarted) {
        bundledBlueprintInstallStarted = true;
        ctx.waitUntil(ctx.exports.AdminSettings.getByName("").ensureBundledBlueprintsInstalled()
            .then((complete: boolean) => {
              // A partial install resolves rather than throwing, and nothing else will call the DO
              // from here, so clearing this is the whole retry: one bad archive would otherwise
              // leave the deployment half-provisioned for as long as the isolate lives.
              if (!complete) bundledBlueprintInstallStarted = false;
            })
            .catch((err: unknown) => {
              // Likewise let the next request try again. The DO coalesces concurrent callers, so a
              // retry costs one comparison once it succeeds.
              bundledBlueprintInstallStarted = false;
              logger.warn("failed to install bundled blueprints", {
                event: "formats.install.trigger.failed", error: err,
              });
            }));
      }

      let accessPayload: JWTPayload | undefined;

      if (env.CF_ACCESS_AUD) {
        if (req.headers.get("Origin") !== url.origin) {
          return new Response("Cross-origin API access not allowed.", { status: 403 });
        }

        const payload = await verifyCfAccessJwt(req, env);
        if (!payload) return new Response("Invalid CF access JWT.", { status: 403 });

        if (!payload.email) {
          return new Response("Access JWT didn't specify email address.", { status: 403 });
        }

        accessPayload = payload;
      }

      if (url.pathname === "/api/operate/agui" || url.pathname === "/api/operate/agui/console" || url.pathname === "/api/operate/agui/approval" || url.pathname === "/api/operate/agui/prepare") {
        return handleOperateAgui(req, async () => {
          const api = new PublicApiImpl(ctx, env, undefined, accessPayload);
          const authorization = req.headers.get("Authorization");
          if (authorization?.startsWith("Bearer ")) return api.authenticate(authorization.slice(7));
          if (accessPayload) return api.authenticateFromCfAccess();
          throw new Error("Authentication required");
        });
      }

      // HACK: Implement `abortSession` callback by closing the websocket.
      // TODO: When ctx.abort() becomes non-experimental, consider using that instead.
      let abortController = new AbortController();
      let abortSession = (reason: Error) => {
        // Closing the socket fails no invocation, so nothing else logs this.
        logger.warn("aborting api session", { event: "session.abort", error: reason });
        abortController.abort(reason);
      };

      // Only a WebSocket session has a connection to close (an HTTP batch ends with its response).
      let connected = req.headers.get("Upgrade")?.toLowerCase() === "websocket";
      return await newWorkersRpcResponse(req,
          new PublicApiImpl(ctx, env, connected ? abortSession : undefined, accessPayload),
          { abortSignal: abortController.signal });
    }

    return new Response("Not Found", {status: 404});
  }
} satisfies ExportedHandler<Env>;

// Extend Cap'n Web's RpcSessionOptions with an AbortSignal.
//
// TODO: Consider adding this feature to Cap'n Web. However, we might not actually need it for
//   long: ctx.abort() will soon be available non-experimentally, in which case we can just use
//   that instead.
type ExtendedRpcSessionOptions = RpcSessionOptions & {
  // Abort WebSocket sessions when this AbortSignal is aborted. (No effect on HTTP batch sessions.)
  abortSignal: AbortSignal;
};

// Clone of newWorkersRpcResponse() from Cap'n Web, except the `options` has been extended with
// `abortSignal`.
async function newWorkersRpcResponse(
    request: Request, localMain: any, options?: ExtendedRpcSessionOptions) {
  if (request.method === "POST") {
    let response = await newHttpBatchRpcResponse(request, localMain, options);
    // Since we're exposing the same API over WebSocket, too, and WebSocket always allows
    // cross-origin requests, the API necessarily must be safe for cross-origin use (e.g. because
    // it uses in-band authorization, as recommended in the readme). So, we might as well allow
    // batch requests to be made cross-origin as well.
    response.headers.set("Access-Control-Allow-Origin", "*");
    return response;
  } else if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
    return newWorkersWebSocketRpcResponse(request, localMain, options);
  } else {
    return new Response("This endpoint only accepts POST or WebSocket requests.", { status: 400 });
  }
}

function newWorkersWebSocketRpcResponse(
    request: Request, localMain?: any, options?: ExtendedRpcSessionOptions): Response {
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return new Response("This endpoint only accepts WebSocket requests.", { status: 400 });
  }

  let pair = new WebSocketPair();
  let server = pair[0];
  server.accept()
  let stub = newWebSocketRpcSession(server, localMain, options);

  // -- ADDED FOR GADGETS --
  if (options?.abortSignal) {
    if (options.abortSignal.aborted) {
      stub[Symbol.dispose]();
    } else {
      options.abortSignal.addEventListener("abort", () => {
        stub[Symbol.dispose]();
      });
    }
  }
  // -- END ADDED FOR GADGETS --

  return new Response(null, {
    status: 101,
    webSocket: pair[1],
  });
}
