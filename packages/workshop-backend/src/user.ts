import { validateDiscoveryEditorAction, type DiscoveryEditorAction, type DiscoveryEditorReply } from "@gadgets/workshop-shared/discovery-editor";
import { nameDiscoveryActors } from "./discovery-actors.js";
import { localSubscription, localSubscriptionModel, subscriptionModelIds } from "./local-subscriptions.js";
import { RpcStub } from "capnweb";
import type { AttentionItem, AttentionPersonalState, ChatReadState, ChatTimelineHead, UnreadStateScope, UnreadStateSubscriber, UserUnreadState, UnreadThread, UserUnreadSummary, WorkspaceUnreadSummary } from "@gadgets/workshop-shared/api";
import { WorkspaceMetadataWithTimestamps, AiChatAuthorInfo, AiModelConfig, RedactedAiModelConfig, ModelKind, modelKind, CollaboratorRole, ConnectedAccountsSubscriber, ConnectedAccountsFilter, GatekeeperVendorFilter, WorkspaceMetadata, BlueprintMetadata, BlueprintLibrarySummary, BlueprintSource, BlueprintUserSummary, BLUEPRINT_SCREENSHOT_R2_PREFIX, GatekeeperVendorInfo, OutputSummary, ListOutputsResult, AUTH_ERROR_CODES, createAuthError, SIGN_OUT_ERROR_CODES, createSignOutError, ConnectFlowStart, validateCommitEmail, NotificationSubscriber, NotificationMute, UserNotification, type DeviceSessionHandoffStart, type WebPushSubscription } from '@gadgets/workshop-shared/api';
import { ActionDescription, Gatekeeper, GatekeeperUser, GatekeeperUserVerifier, GatekeeperVendor, AccountDescription, VendorDescription, GatekeeperConnectCallback, ConnectHandoff, SupportedResource, ResourceConfiguratorFrame, AppUiContext, GatekeeperUiFrame, GatekeeperUserSelection, GatekeeperUserSelectionExchange, RedeemedGatekeeperUserSelection, GatekeeperSubject } from "@gadgets/workshop-shared/gatekeeper";
import { shouldAutoProvisionAccount, ambientGatekeeperMode } from "./provisioning-policy.js";
import { CloudflareGatekeeperUser } from "@gadgets/workshop-shared/cloudflare-gatekeeper";
import { DurableObject, WorkerEntrypoint, RpcStub as NativeRpcStub, RpcTarget as NativeRpcTarget } from "cloudflare:workers";
import { skipRpcValidation, validateRpc } from "capnweb-validate";
import type { Singleton } from "@gadgets/typed-storage";
import {
  makeUserStorage, type BlueprintUserRecord, type CloudflareBilling, type ConnectedAccountRecord,
  type GadgetRecord, type LoginSessionRecord, type SignInBackingRecord, type PendingConnectFlow, type PendingDeviceHandoffRecord,
  type PendingHandoffRecord, type UserAiModelRecord, type UserStorage, type WorkspaceOutputEntry,
  type ChatReadCursor,
} from "./storage-schema/user-storage.js";
import { chatKey, chatKeyPrefix } from "./storage-schema/overseer-storage.js";
import { acceptedInferWorkUrl, accountSubject, attentionAuthorityFrom, cleanAttentionLabel, inferWorkOriginsFrom, requestedAttentionItems,
  type AttentionAuthority } from "./attention.js";
import { subjectAccountName } from "./account-subject.js";
import { DiscoveryError, discoveryBlueprintRevision, discoveryTarget, discoveryTitle, sameDiscoveryScope,
  type DiscoveryBlueprintOwner, type DiscoveryScope, type DiscoveryTarget } from "./discovery-native";

/** The most attention items one `describeAttentionItems` call may name. */
const MAX_ATTENTION_DESCRIBE = 100;
import { recordAnalytics } from "./analytics";
import { createWorkshopLogger } from "./observability";
import { getGatewayModels, type GatewayModels } from "./ai-gateway.js";
import { utcDayKey, nextUtcMidnightIso, DailyQuotaResult } from "./ai-gateway-billing/limits/config.js";
import { isCloudflareLimitsEnabled } from "./ai-gateway-billing/config.js";
import type { AdminSettings } from "./admin-settings.js";
import { deleteBlueprintContent } from "./blueprint-archive.js";
import { isReservedBlueprintKey, readBlueprintKvRecord } from "./storage-schema/blueprints-kv.js";
import { filterEnabledResources, isResourceDisabled, readAdminConfig } from "./admin-config.js";
import { buildGatekeeperVendorMap } from "./auth/auth-vendors.js";
import { CONNECT_FLOW_LIFETIME_MS, handoffTargetOrigin, hashPresentedSecret, hashSecret, newSecretToken, PENDING_HANDOFF_LIFETIME_MS } from "./connect-handoff.js";
import {
  authorizeDevice, deliver, deliverBadge, registerAuthorizedDevice, registerDevice,
} from "./notification-service.js";
import {
  DEVICE_HANDOFF_LIFETIME_MS, isDeviceHandoffState, sealDeviceSessionHandoff,
  type DeviceSessionCredential, type DeviceSessionHandoff,
} from "./auth/device-session-handoff.js";

const logger = createWorkshopLogger("workshop.user");

// How many workspaces one Outputs catch-up pass examines, bounding the Durable Objects a single
// listOutputs() call wakes and how long it waits. The client calls again until catch-up is done.
const OUTPUTS_BACKFILL_PAGE = 16;
const NOTIFICATION_RETRY_LIFETIME_MS = 10 * 60_000;
const NOTIFICATION_ATTEMPT_TIMEOUT_MS = 15_000;

// Carries only failed destinations back to the local outbox; successful devices leave the retry set.
class NotificationDeliveryError extends Error {
  constructor(readonly failedSubscriptions: string[], cause: unknown) {
    super(cause instanceof Error ? cause.message : "Notification delivery failed.", {cause});
  }
}

// How many notification-service calls (device authorizations and registrations) one user may make
// per minute; see #countNotificationServiceCall().
const NOTIFICATION_SERVICE_CALLS_PER_MINUTE = 20;

// A user's notifications go to at most this many of their phones and as many browsers, the most
// recently registered of each kind, as the service keeps that many of each.
const NOTIFICATION_DEVICES_PER_KIND = 10;

/** Server-enforced lifetime of a Workshop session issued to a native device. */
export const DEVICE_SESSION_LIFETIME_MS = 30 * 24 * 60 * 60_000;

/**
 * How long a browser session lives (FAC-300): from its creation, or, for a session a provider
 * sign-in backs, from the last time that sign-in was confirmed live. That renewal is the Workshop's
 * own: InferLab ends its refresh session 30 days after sign-in however often it is refreshed, and
 * after 7 days without a refresh, and the next check then finds it ended and ends this session too.
 */
export const SESSION_LIFETIME_MS = 30 * 24 * 60 * 60_000;

/** How long a backing sign-in's last confirmation stands before `authenticate` asks again. */
export const SIGN_IN_CHECK_INTERVAL_MS = 5 * 60_000;

/** How long after a backing sign-in could not answer `authenticate` waits before asking again. */
export const SIGN_IN_RETRY_INTERVAL_MS = 60_000;

/** How long a session a sign-in backs stands without that sign-in confirmed live (fail closed). */
export const SIGN_IN_UNCONFIRMED_LIMIT_MS = 24 * 60 * 60_000;

/**
 * How long `signOut` waits for a backing account's `endSignIn()` before treating the provider's
 * sign-out as failed (`SIGN_OUT_ERROR_CODES.providerSignOutFailed`): a person is waiting on it, and
 * it stays inside the frontend's 8-second wait so the person is told the provider's sign-out failed.
 * The InferLab gatekeeper refreshes the kept session first (up to 10 s) and then signs out (5 s), so
 * a slow InferLab can outlast this bound: the person then sees the warning while the gatekeeper may
 * still finish the sign-out everywhere. That errs on the safe side (a warning, never a silent miss).
 */
export const SIGN_IN_END_TIMEOUT_MS = 6_000;

/**
 * How often the user DO re-checks the sessions open connections watch (watchSession), while at
 * least one is watched. Each re-check is `authenticate`'s, so a backing sign-in is still asked at
 * most every SIGN_IN_CHECK_INTERVAL_MS: a sign-out elsewhere closes an open connection within about
 * that interval plus this one.
 */
export const SESSION_RECHECK_INTERVAL_MS = 60_000;

/** The sign-in account a sign-in that keeps its provider sign-in hands over: it backs the session. */
export type SignInBacking = { account: Fetcher<GatekeeperUser>, vendorId: string };

/** The id a session token's record is stored under, or null for a token that is not Base64. */
async function tokenIdOf(token: string): Promise<string | null> {
  let tokenBytes: Uint8Array;
  try {
    tokenBytes = Uint8Array.fromBase64(token);
  } catch {
    return null;
  }
  return hashSecret(tokenBytes);
}

/** When `session` ends: its `expiresAt`, or SESSION_LIFETIME_MS after a pre-expiry record's creation. */
function sessionExpiry(session: LoginSessionRecord): number {
  return session.expiresAt?.getTime() ?? session.created.getTime() + SESSION_LIFETIME_MS;
}

/** A watch on a session (UserDurableObject.watchSession), which disposing stops. */
class SessionWatch extends NativeRpcTarget {
  #stop: () => void;

  constructor(stop: () => void) {
    super();
    this.#stop = stop;
  }

  [Symbol.dispose](): void {
    this.#stop();
  }
}

/**
 * A workspace's update about one chat, sent to `messageArrived()`. It may cover several changes
 * made since the last update. It carries the chat's current state rather than a diff, so receiving
 * it twice is harmless. "Sequence" and "visible sequence" are as described on `ChatReadCursor`.
 */
export type ChatMessageProgress = {
  /** The chat's current title and latest-message preview, for the inbox. */
  head: ChatTimelineHead;
  /**
   * The chat's `lastActive` time in the workspace. Decides which of two updates with the same latest
   * message (e.g. from before and after a rename) is newer.
   */
  headUpdatedAt: Date;
  /**
   * Visible sequence of the chat's latest message: the total that unread counts are computed from.
   * An update older than one already received never lowers it.
   */
  latestVisibleSequence: number;
  /**
   * Profile ID of the latest visible message's author, if it's a person rather than the agent. If
   * the user wrote that message themselves while caught up, it doesn't count as unread for them.
   */
  latestMessageAuthorId?: string;
  /**
   * Sequence of the earliest new message or notification this update covers. For a user who has no
   * read state for the chat yet, everything before it counts as read and already notified. Absent
   * if only the chat's details (e.g. its title) changed.
   */
  firstMessageSequence?: number;
  /** Visible sequence of the earliest new visible message this update covers, if any. */
  firstVisibleSequence?: number;
  /**
   * Notifications for this user that this update covers. The User DO queues them for delivery; the
   * workspace won't send them again once this call succeeds.
   */
  notifications: {
    /** Stable event ID shared by retries and delivery attempts. */
    id: string;
    /** Whether the task finished or needs permission. */
    kind: UserNotification["kind"];
    /** Chat title included in this update. */
    chatTitle: string;
    /** Timeline sequence where the event happened. */
    sequence: number;
  }[];
};

/**
 * A new read position for one chat, sent by a workspace to `applyReadHorizon()` when the user marks
 * the chat read or unread there. The workspace has already checked the user's access and converted
 * the client's sequence number into a visible sequence. "Sequence" and "visible sequence" are as
 * described on `ChatReadCursor`.
 */
export type ChatReadPosition = {
  /** The chat's current title and latest-message preview. */
  head: ChatTimelineHead;
  /** Workspace metadata time used to order otherwise identical heads. */
  headUpdatedAt: Date;
  /** Visible sequence of the chat's latest message. */
  latestVisibleSequence: number;
  /** Sequence of the last record to count as read, inclusive. */
  readThroughSequence: number;
  /** The same read position, as a visible sequence. */
  readThroughVisibleSequence: number;
  /**
   * Sequence through which notifications count as already handled. Used only if the user has no
   * read state for this chat yet, so that notifications from before unread tracking began are
   * never sent.
   */
  notificationBaseline: number;
};

/** Captured chat state sent on shared-workspace admission to initialize read and alert horizons. */
export type ChatAdmissionBaseline = {
  /** The chat's ID within the workspace. */
  chatId: number;
  /** Earlier notifications, through this timeline sequence, are already handled. */
  notifiedThroughSequence: number;
  /** Visible position to count as read on first admission. */
  readThroughVisibleSequence?: number;
  /** Captured title and latest-message preview, if the chat still exists. */
  head?: ChatTimelineHead;
  /** Workspace metadata time used to order this captured head. */
  headUpdatedAt?: Date;
};

/**
 * How long a user selection ticket (GatekeeperUserSelection) remains
 * redeemable.
 */
export const GATEKEEPER_USER_SELECTION_LIFETIME_MS = 30 * 60 * 1000;

/**
 * Metadata about an auto-provisioned account that provides an agent singleton and/or a management UI.
 * Returned to the overseer (ambient capsules / catalog) and the management-UI listing.
 */
export type ProvidedAccountInfo = {
  accountId: number;
  vendorId: string;
  description: AccountDescription;   // carries `singleton` / `providesUi` declarations
};

// The singleton/UI methods (createAccount on GatekeeperVendor; getSingletonGatekeeperClass /
// startAppUi on GatekeeperUser) are optional on their interfaces. We don't need to probe whether a
// method is present — we already know from the declaration flags (autoProvisionsAccount /
// description.singleton / .providesUi) that we gated on — but TypeScript still can't call an optional
// method on the mapped stub type directly, so we view the stub through a plain shape that marks the
// needed method required. These are derived from the source interfaces (Pick + Required) rather than
// re-declared, so they can't drift. They are intentionally NOT wrapped in Service/Fetcher: a plain
// shape keeps the methods' declared return types (e.g. createAccount's Fetcher<GatekeeperUser>)
// usable directly, the way the runtime stub actually behaves.
type AccountCreatorStub = Required<Pick<GatekeeperVendor, "createAccount">>;
type ResourceCreatorStub = Required<Pick<GatekeeperVendor, "createResource">>;
type SingletonAccountStub = Required<Pick<GatekeeperUser, "getSingletonGatekeeperClass" | "startAppUi">>;
type CreationConfiguratorStub = Required<Pick<GatekeeperUser, "startCreationConfigurator">>;

function areCredentialsValid(record: ConnectedAccountRecord): boolean {
  if (record.credentialsExpired) return false;
  if (record.credentialExpiresAt && record.credentialExpiresAt.valueOf() < Date.now()) return false;
  return true;
}

/**
 * Vendor id of the Cloudflare gatekeeper (the suffix of GATEKEEPER_CLOUDFLARE, lowercased). The AI
 * Gateway billing flow is Cloudflare-specific, so several places key off this literal.
 */
export const CLOUDFLARE_VENDOR_ID = "cloudflare";
/** The vendor whose account carries the discovery editor's writes: InferLab operations (FAC-235). */
const DISCOVERY_VENDOR_ID = "inferlabops";
const DISCOVERY_NEEDS_CONNECTION = "Connect InferLab operations in the Workshop to manage discovery.";

const withholdSecret = (secret: string) => secret === "" ? "" : null;

/** Withholds the non-empty secrets of `config`, for returning it to a client. */
function redactModelConfig(config: AiModelConfig): RedactedAiModelConfig {
  let {apiToken, extraHeaders, ...rest} = config;
  return {
    ...rest,
    apiToken: withholdSecret(apiToken),
    ...(extraHeaders && {extraHeaders: Object.fromEntries(
        Object.entries(extraHeaders).map(([name, value]) => [name, withholdSecret(value)]))}),
  };
}

/**
 * Fills in the `null` secrets of `config` from `source`, throwing if `source` is absent or doesn't
 * hold them. Secrets only carry over to the endpoint they were configured for: otherwise a client
 * could point the model at its own server and receive them.
 */
function resolveWithheldSecrets(
    config: RedactedAiModelConfig, source?: AiModelConfig): AiModelConfig {
  let resolve = (secret: string | null, stored: string | undefined, what: string) => {
    if (secret !== null) return secret;
    if (!source) {
      throw new Error(`A value for ${what} is required.`);
    }
    if (source.provider !== config.provider || (source.apiUrl ?? "") !== (config.apiUrl ?? "")) {
      throw new Error(`Please re-enter ${what}, since the provider or API URL changed.`);
    }
    if (stored === undefined) {
      throw new Error(`There is no stored ${what} to keep.`);
    }
    return stored;
  };

  let storedHeader = (name: string) => source?.extraHeaders && Object.hasOwn(source.extraHeaders, name)
      ? source.extraHeaders[name] : undefined;

  let {apiToken, extraHeaders, ...rest} = config;
  return {
    ...rest,
    apiToken: resolve(apiToken, source?.apiToken, "the API token"),
    ...(extraHeaders && {extraHeaders: Object.fromEntries(
        Object.entries(extraHeaders).map(([name, value]) =>
            [name, resolve(value, storedHeader(name), `the value of header "${name}"`)]))}),
  };
}

export type UserChatContext = {
  profile: AiChatAuthorInfo;
  aiModel?: UserAiModelRecord;
  quickModel?: AiModelConfig;
}

function isFullyCreated(g: GadgetRecord): g is WorkspaceMetadataWithTimestamps {
  return g.lastActive !== undefined;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length != b.length) {
    return false;
  }

  let result = 0;
  for (let i = 0; i < a.length; i++) {
    result |= a[i] ^ b[i];
  }

  return result === 0;
}

function unavailableGatekeeperVendorInfo(id: string): GatekeeperVendorInfo {
  return {
    id,
    unavailable: true,
    description: {
      displayName: id,
      url: "",
      tagline: "Temporarily unavailable",
      description: "This gatekeeper could not be loaded.",
    },
    supportedResources: [],
  };
}

async function checkGatekeeperVendorFilter(
    vendor: Service<GatekeeperVendor> | Service<GatekeeperUser>,
    vendorId: string,
    filter: GatekeeperVendorFilter): Promise<boolean> {
  try {
    if (filter.resourceUrl) {
      let resources = await vendor.getSupportedResources();
      let matched = false;
      for (let resource of resources) {
        if (typeof resource.urlPattern !== "string") {
          // Guard against gatekeepers returning a non-string urlPattern for now.
          //
          // TODO: Consider whether this is the API we want for getSupportedResources(). Is URLPattern
          //   even the right thing?
          throw new Error("Gatekeeper returned non-string urlPattern from getSupportedResources()");
        }

        if (new URLPattern(resource.urlPattern).test(filter.resourceUrl)) {
          matched = true;
          break;
        }
      }
      if (!matched) return false;
    }

    return true;
  } catch (err) {
    // This function is called when iterating over several gatekeepers to filter them. If one of
    // them throws we don't want to block the whole list, so instead log the error and assume this
    // gatekeeper should be filtered.
    logger.warn("gatekeeper filter check failed", {
      event: "gatekeeper.filter.check.failed", vendorId, error: err,
    });
    return false;
  }
}

/** Durable Object that stores information about a user. */
export class UserDurableObject extends DurableObject<Cloudflare.Env> {
  private storage: UserStorage;
  private vendors: Map<string, Service<GatekeeperVendor>>;
  private adminSettings: DurableObjectNamespace<AdminSettings>;
  #notificationSubscribers = new Map<object, RpcStub<NotificationSubscriber>>();
  // The current minute of notification-service calls: when it began, and the calls made in it.
  #notificationCallWindowStart = -Infinity;
  #notificationCallsInWindow = 0;
  // The latest registration with the notification service; the next one waits for it to settle.
  #notificationRegistration: Promise<unknown> = Promise.resolve();
  #unreadSubscribers = new Map<object, {scope: UnreadStateScope; subscriber: RpcStub<UnreadStateSubscriber>}>();

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);

    this.storage = makeUserStorage(ctx.storage);
    for (let cursor of this.storage.chatReadCursors.list()) {
      this.#readCursors.set(`${cursor.workspaceId}:${cursor.chatId}`, cursor);
    }
    this.storage.chatReadCursors.subscribe({
      add: cursor => { this.#readCursors.set(`${cursor.workspaceId}:${cursor.chatId}`, cursor); },
      update: (_old, cursor) => { this.#readCursors.set(`${cursor.workspaceId}:${cursor.chatId}`, cursor); },
      remove: cursor => { this.#readCursors.delete(`${cursor.workspaceId}:${cursor.chatId}`); },
    });
    // Only headers/counts are cached. The queue's durable rows remain the source of work.
    const queued = (workspaceId: string, chatId: number, delta: number) => {
      let key = `${workspaceId}:${chatId}`;
      let count = (this.#notificationChats.get(key)?.count ?? 0) + delta;
      if (count) this.#notificationChats.set(key, {workspaceId, chatId, count});
      else this.#notificationChats.delete(key);
    };
    for (let event of this.storage.notificationOutbox.list()) queued(event.workspaceId, event.chatId, 1);
    this.storage.notificationOutbox.subscribe({
      add: event => queued(event.workspaceId, event.chatId, 1),
      update: () => {},
      remove: event => queued(event.workspaceId, event.chatId, -1),
    });
    for (let listing of this.storage.gadgets.list()) {
      if (listing.role !== "use") this.#unreadWorkspaces.set(listing.id, new AbortController());
    }
    this.storage.gadgets.subscribe({
      add: listing => { if (listing.role !== "use") this.#unreadWorkspaces.set(listing.id, new AbortController()); },
      update: (_old, listing) => {
        if (listing.role === "use") {
          this.#unreadWorkspaces.get(listing.id)?.abort();
          this.#unreadWorkspaces.delete(listing.id);
        } else if (!this.#unreadWorkspaces.has(listing.id)) this.#unreadWorkspaces.set(listing.id, new AbortController());
      },
      remove: listing => {
        this.#unreadWorkspaces.get(listing.id)?.abort();
        this.#unreadWorkspaces.delete(listing.id);
      },
    });
    this.adminSettings = this.ctx.exports.AdminSettings;

    this.vendors = buildGatekeeperVendorMap(env);
  }

  #initialization?: Promise<void>;

  // Storage-only reads (notably stable-subject lookup) must not send notifications on cold wake.
  // Ordinary calls await recovery scheduling once; delivery remains background work as before.
  #initialize(): Promise<void> {
    return this.#initialization ??= Promise.resolve().then(async () => {
      if (this.#notificationChats.size) {
        if (await this.ctx.storage.getAlarm() === null) await this.#armExpirySweep();
        this.ctx.waitUntil(this.#deliverNotifications().catch(error => {
          logger.warn("unread recovery deferred", {event: "chat.unread.recovery.deferred", error});
        }));
      }
    }).catch(error => {
      this.#initialization = undefined;
      throw error;
    });
  }

  // Mirrors the profile into the deployment-wide user directory. Best-effort
  // and does not block the caller. The `syncUser` call opens this DO's input
  // gate, so a rename can start a second sync while one is in flight, and the
  // two can reach the directory in either order. Each sync carries its
  // `profileRev` and the directory keeps the highest, so no ordering is needed
  // here. The revision counter only increases, and a failed sync leaves it
  // behind so the next authentication retries.
  #syncDirectory(): void {
    const rev = this.storage.profileRev.get();
    if (rev === this.storage.directoryRev.get()) return;
    const profile = this.storage.profile.get();
    this.ctx.exports.UserDirectoryDurableObject.getByName("")
        .syncUser({ id: profile.id, name: profile.name }, rev)
        .then(() => {
          if (rev > this.storage.directoryRev.get()) this.storage.directoryRev.put(rev);
        }, (error: unknown) => {
          logger.warn("failed to sync user directory record", {
            event: "user.directory.sync.failed",
            error,
          });
        });
  }

  /**
   * The discovery editor (FAC-479) for one of the person's apps, written with their own InferLab
   * operations connection (FAC-235), never with their sign-in: signing in grants nothing (inferops
   * agent-integration rule 6). The browser session only authenticates the person, and must be their
   * own live InferLab sign-in; the connection they connected themselves carries the request, and
   * InferOps checks their grant in the Space.
   */
  async discoveryEditor(token: string, workspaceId: string, gadgetId: number,
      action: DiscoveryEditorAction): Promise<DiscoveryEditorReply> {
    validateDiscoveryEditorAction(action);
    if (!/^[0-9a-f]{64}$/.test(workspaceId) || !Number.isSafeInteger(gadgetId) || gadgetId < 0)
      throw new Error("Invalid discovery target.");
    await this.authenticate(token);
    const tokenId = await tokenIdOf(token);
    const backingId = (tokenId === null ? undefined : this.storage.sessions.get(tokenId))?.backing?.id;
    const signIn = backingId === undefined ? undefined : this.#backingRecord(backingId)?.account;
    const expected = accountSubject(this.storage.profile.get().id);
    if (!signIn || !expected || typeof signIn.getAuthenticatedSubject !== "function")
      throw new Error("Sign in with InferLab to manage discovery.");
    const signedIn = await signIn.getAuthenticatedSubject();
    if (signedIn?.issuer !== expected.issuer || signedIn.subject !== expected.subject)
      throw new Error("The sign-in identity changed.");
    const record = await this.#discoveryConnection(expected);
    const connection = record.account;
    if (typeof connection.discoveryEditor !== "function") throw new Error(DISCOVERY_NEEDS_CONNECTION);
    const live = () => !!tokenId && this.storage.sessions.get(tokenId)?.backing?.id === backingId &&
      !!this.#backingRecord(backingId!) && this.storage.connectedAccounts.get(record.id)?.account !== undefined;
    const source = this.ctx.exports.OverseerDurableObject.get(this.ctx.exports.OverseerDurableObject.idFromString(workspaceId));
    // Searching and opening a hit only read what shared search already shows a reader.
    const editing = action.kind !== "search" && action.kind !== "open";
    const before = await source.getDiscoveryEditorSpace(this.storage.profile.get().id, gadgetId, editing);
    if (!live()) throw new Error("The sign-in or connection ended. Reopen discovery.");
    let result = await connection.discoveryEditor(expected, before.spaceId, `${workspaceId}.${gadgetId}`, before.sourceInstance, action);
    if (action.kind === "history") {
      const directory = (await readAdminConfig(this.env)).userSearchEnabled
        ? this.ctx.exports.UserDirectoryDurableObject.getByName("") : null;
      result.history = await nameDiscoveryActors(expected.issuer, result.history,
        directory && (accounts => directory.namesOf(accounts)));
    }
    let choices: Awaited<ReturnType<UserDurableObject["getDiscoveryEditorBlueprintChoices"]>> | undefined;
    let observed: {id: string; owner: DiscoveryBlueprintOwner; revision: string}[] = [];
    if (action.kind === "choices") {
      choices = await this.getDiscoveryEditorBlueprintChoices(this.storage.profile.get().id, action.cursor);
      if (!live()) throw new Error("The sign-in or connection ended. Reopen discovery.");
      observed = choices.choices.map(choice => {
        const owner = this.getDiscoveryBlueprintOwner(this.storage.profile.get().id, choice.id);
        if (!owner || owner.version !== choice.bindingVersion || discoveryTitle(owner.metadata.title) !== choice.title)
          throw new Error("Discovery choices changed. Reload.");
        return {id: choice.id, owner, revision: discoveryBlueprintRevision(owner.metadata)};
      });
      // Native metadata reads are supplemental work: re-admit the sign-in, connection and
      // destination/source edit authority afterwards, never relying on the earlier proof.
      result = await connection.discoveryEditor(expected, before.spaceId, `${workspaceId}.${gadgetId}`, before.sourceInstance, action);
    }
    const after = await source.getDiscoveryEditorSpace(this.storage.profile.get().id, gadgetId, editing);
    if (!live() || after.spaceId !== before.spaceId || after.version !== before.version || after.sourceInstance !== before.sourceInstance || result.spaceId !== before.spaceId)
      throw new Error("The connection or native Space changed. Reopen discovery.");
    if (choices) {
      for (const item of observed) {
        const owner = this.getDiscoveryBlueprintOwner(this.storage.profile.get().id, item.id);
        if (!owner || owner.epoch !== item.owner.epoch || owner.version !== item.owner.version ||
          owner.workspaceId !== item.owner.workspaceId || owner.publication !== item.owner.publication || discoveryBlueprintRevision(owner.metadata) !== item.revision)
          throw new Error("Discovery choices changed. Reload.");
      }
      result.entry = null; result.context = null; result.readiness = null; result.entries = []; result.missingEntries = []; result.procedures = [];
      result.choices = choices.choices; result.nextCursor = choices.nextCursor;
    }
    return result;
  }

  // The person's own InferLab operations connection: the one account of that vendor, with live
  // credentials, whose subject is theirs. Never another person's, and never a sign-in.
  async #discoveryConnection(expected: GatekeeperSubject): Promise<ConnectedAccountRecord> {
    const candidates = [...this.#connectedAccountRecords()].filter(record =>
      record.vendorId === DISCOVERY_VENDOR_ID && areCredentialsValid(record));
    const subjects = await Promise.all(candidates.map(record => {
      const account = record.account;
      return typeof account.getAuthenticatedSubject === "function" ? account.getAuthenticatedSubject().catch(() => null) : null;
    }));
    const own = candidates.filter((_, i) =>
      subjects[i]?.issuer === expected.issuer && subjects[i]?.subject === expected.subject);
    if (own.length === 0) throw new Error(DISCOVERY_NEEDS_CONNECTION);
    if (own.length > 1) throw new Error("More than one InferLab operations connection is yours. Disconnect the extra one.");
    return own[0]!;
  }

  async authenticate(token: string): Promise<void> {
    await this.#initialize();
    // A corrupt (non-Base64) token must classify as an auth failure like any other bad token,
    // not surface as the decoder's SyntaxError.
    let tokenId = await tokenIdOf(token);
    let session = tokenId === null ? undefined : this.storage.sessions.get(tokenId);
    if (!session) {
      throw createAuthError(AUTH_ERROR_CODES.invalidSessionToken);
    }
    if (session.pendingUntil && session.pendingUntil.getTime() <= Date.now()) {
      this.#deleteSession(session.tokenId);
      throw createAuthError(AUTH_ERROR_CODES.invalidSessionToken);
    }
    if (session.pendingUntil || !await this.#sessionLive(session)) {
      throw createAuthError(AUTH_ERROR_CODES.invalidSessionToken);
    }
    this.#syncDirectory();
  }

  // Whether `session` may still be used, ending it (deleting its record) when not: past its expiry,
  // or backed by a sign-in that has ended (#checkSignIn). A backing sign-in is asked at most every
  // SIGN_IN_CHECK_INTERVAL_MS. One that cannot answer leaves the session standing, and is asked
  // again no sooner than SIGN_IN_RETRY_INTERVAL_MS later, until SIGN_IN_UNCONFIRMED_LIMIT_MS has
  // passed since it was last confirmed live: the session ends then (fail closed). A session ended
  // by anything else while its sign-in was asked (a sign-out) is not live either.
  async #sessionLive(session: LoginSessionRecord): Promise<boolean> {
    let now = Date.now();
    let live = now < sessionExpiry(session);
    let backing = session.backing;
    if (live && backing && now - backing.checkedAt.getTime() >= SIGN_IN_CHECK_INTERVAL_MS) {
      let retrying = backing.failedAt !== undefined &&
          now - backing.failedAt.getTime() < SIGN_IN_RETRY_INTERVAL_MS;
      let answer = retrying ? null : await this.#checkSignIn(backing.id);
      // The provenance guard: the answer is about this session's own backing, so it is applied only
      // while the record still exists with that backing. A sign-out that ran meanwhile stands, and a
      // fresh sign-in (another session, another backing) is never touched by it.
      let current = this.storage.sessions.get(session.tokenId);
      if (!current || current.backing?.id !== backing.id) return false;
      if (answer === true) {
        this.storage.sessions.put({
          ...current, expiresAt: new Date(now + SESSION_LIFETIME_MS),
          backing: { id: backing.id, vendorId: backing.vendorId, checkedAt: new Date(now) },
        });
      } else if (answer === false || now - backing.checkedAt.getTime() >= SIGN_IN_UNCONFIRMED_LIMIT_MS) {
        live = false;
      } else if (!retrying) {
        this.storage.sessions.put({ ...current, backing: { ...backing, failedAt: new Date(now) } });
      }
    }
    if (!live) this.#deleteSession(session.tokenId);
    return live;
  }

  // Asks whether the provider sign-in behind backing `backingId` is still live: false when it has
  // ended or its record is gone, and null when the provider could not answer.
  async #checkSignIn(backingId: string): Promise<boolean | null> {
    let record = this.#backingRecord(backingId);
    if (!record) return false;
    const account = record.account;
    // A stub has every method; this narrows the optional one GatekeeperUser declares.
    if (typeof account.checkSignIn !== "function") return null;
    try {
      return await account.checkSignIn();
    } catch (error) {
      logger.warn("could not check the sign-in backing a session", {
        event: "session.sign_in.check.failed", vendorId: record.vendorId, error,
      });
      return null;
    }
  }

  // The sign-in account record `backingId` names, or undefined when there is none or it can't be
  // read (its stub no longer deserializes, say, because its Worker was unbound): either way nothing
  // backs the session any more.
  #backingRecord(backingId: string): SignInBackingRecord | undefined {
    try {
      return this.storage.signInBackings.get(backingId);
    } catch (error) {
      logger.warn("could not read the sign-in backing a session", { event: "session.sign_in.read.failed", error });
      return undefined;
    }
  }

  // Ends session `tokenId` and forgets the sign-in account backing it, if any. Each connection
  // authenticated with it is closed (watchSession).
  #deleteSession(tokenId: string): void {
    let session = this.storage.sessions.get(tokenId);
    if (!session) return;
    this.storage.sessions.delete(tokenId);
    if (session.backing) this.storage.signInBackings.delete(session.backing.id);
  }

  /**
   * Calls `ended` once the session `token` names has ended: signed out, or found expired or ended by
   * `authenticate`, from any connection. Called at once when there is no such session. Disposing the
   * returned handle stops watching without calling it. AuthenticatedApiImpl closes its connection
   * when called, so a session ended anywhere stops working everywhere it is open. While any session
   * is watched it is re-checked every SESSION_RECHECK_INTERVAL_MS (recheckWatchedSessions), so a
   * sign-out in another app reaches an open connection though nobody authenticates again.
   */
  async watchSession(token: string, ended: NativeRpcStub<() => void>): Promise<SessionWatch> {
    await this.#initialize();
    let tokenId = await tokenIdOf(token);
    let sessions = this.storage.sessions;
    let callback = ended.dup();  // keep the stub after return
    let done = false;
    this.sessionWatches.requested++;
    let watches = this.sessionWatches.counts;
    let subscriber = {
      add() {},
      update() {},
      remove(record: LoginSessionRecord) {
        if (record.tokenId === tokenId) finish(true);
      },
    };
    // Runs inside the write that ended the session, so it must not throw.
    let finish = (call: boolean) => {
      if (done) return;
      done = true;
      sessions.unsubscribe(subscriber);
      if (tokenId !== null) {
        let count = (watches.get(tokenId) ?? 1) - 1;
        if (count > 0) watches.set(tokenId, count);
        else watches.delete(tokenId);
      }
      if (watches.size === 0) this.#stopRechecks();
      if (!call) {
        callback[Symbol.dispose]();
        return;
      }
      callback().catch((error: unknown) => {
        logger.warn("could not close a connection whose session ended", {
          event: "session.watch.notify.failed", error,
        });
      }).finally(() => callback[Symbol.dispose]());
    };
    if (tokenId === null || !sessions.get(tokenId)) {
      finish(true);
    } else {
      watches.set(tokenId, (watches.get(tokenId) ?? 0) + 1);
      sessions.subscribe(subscriber);
      this.#startRechecks();
    }
    return new SessionWatch(() => finish(false));
  }

  // The token ids of the sessions open connections watch, each with its number of watches, the
  // timer that re-checks them, armed only while there is at least one, its interval, and how many
  // watches have been asked for in all (`requested`). A watch exists only while a connection holds
  // it, so an idle user costs nothing; a reset drops all of it, and the connections watch again
  // (AuthenticatedApiImpl), which arms the timer again. Not `#`-private, so a test can read it and
  // shorten `intervalMs` (the test seam, session-sign-in.test.ts); RPC exposes no instance property.
  private sessionWatches: {
    counts: Map<string, number>;
    timer: ReturnType<typeof setTimeout> | undefined;
    intervalMs: number;
    requested: number;
  } = { counts: new Map(), timer: undefined, intervalMs: SESSION_RECHECK_INTERVAL_MS, requested: 0 };

  #startRechecks(): void {
    let watches = this.sessionWatches;
    if (watches.timer !== undefined) return;
    watches.timer = setTimeout(() => {
      watches.timer = undefined;
      this.recheckWatchedSessions().catch((error: unknown) => {
        logger.warn("could not re-check watched sessions", { event: "session.recheck.failed", error });
      }).finally(() => {
        if (watches.counts.size > 0) this.#startRechecks();
      });
    }, watches.intervalMs);
  }

  #stopRechecks(): void {
    clearTimeout(this.sessionWatches.timer);
    this.sessionWatches.timer = undefined;
  }

  /**
   * Runs `authenticate`'s check on every session an open connection watches, ending (and so closing
   * the connections of) each that is no longer live: past its expiry, or backed by a sign-in that
   * has ended, with the same interval, back-off and one-day limit. The re-check timer calls it.
   */
  async recheckWatchedSessions(): Promise<void> {
    await this.#initialize();
    for (let tokenId of Array.from(this.sessionWatches.counts.keys())) {
      let session = this.storage.sessions.get(tokenId);
      if (session && !session.pendingUntil) await this.#sessionLive(session);
    }
  }

  /**
   * Ends the session `token` names (see AuthenticatedApi.signOut). When a provider sign-in backs it,
   * every other session of this account a sign-in through the same provider backs ends too, and the
   * provider sign-in is ended everywhere through the backing account (`endSignIn`), which ends the
   * person's sign-in there and so the sign-ins behind those sessions as well. The sessions are gone
   * whether or not the provider could end it; when it could not, or did not answer within
   * SIGN_IN_END_TIMEOUT_MS, this throws, so a sign-out that did not reach the provider never reads
   * as done.
   */
  async signOut(token: string): Promise<void> {
    await this.#initialize();
    let tokenId = await tokenIdOf(token);
    let session = tokenId === null ? undefined : this.storage.sessions.get(tokenId);
    if (!session) return;
    let backing = session.backing;
    if (!backing) {
      this.#deleteSession(session.tokenId);
      return;
    }
    // The sessions go first, whatever the backing's record holds: a record that can't be read must
    // not leave them standing.
    let ended = [session, ...Array.from(this.storage.sessions.list())
        .filter(other => other.tokenId !== session.tokenId && other.backing?.vendorId === backing.vendorId)];
    for (let each of ended) this.storage.sessions.delete(each.tokenId);
    // Then the account that ends the provider sign-in, read once its session is gone, and the
    // records of every ended session's backing.
    let record = this.#backingRecord(backing.id);
    for (let each of ended) if (each.backing) this.storage.signInBackings.delete(each.backing.id);
    if (!record) return;
    const account = record.account;
    let failed = false;
    try {
      // A stub has every method; this narrows the optional one GatekeeperUser declares.
      if (typeof account.endSignIn === "function") {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let timedOut = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("the provider's sign-out did not answer in time")),
              SIGN_IN_END_TIMEOUT_MS);
        });
        try {
          await Promise.race([account.endSignIn(), timedOut]);
        } finally {
          clearTimeout(timer);
        }
      }
    } catch (error) {
      logger.error("could not end the sign-in backing a session", {
        event: "session.sign_in.end.failed", vendorId: backing.vendorId, error,
      });
      failed = true;
    }
    // Coded, so the person is told the provider's sign-out failed (the provider's own error is logged).
    if (failed) throw createSignOutError(SIGN_OUT_ERROR_CODES.providerSignOutFailed);
  }

  /**
   * Returns true when this login created the account on first use. When the account doesn't yet
   * exist and `allowCreate` is false (deployment signups are closed), refuses rather than creating —
   * existing users can still sign in.
   */
  async authenticateFromCfAccess(email: string, allowCreate: boolean): Promise<boolean> {
    await this.#initialize();
    const isNew = !this.storage.created.get();
    if (isNew) {
      if (!allowCreate) {
        throw new Error("New sign-ups are currently disabled on this deployment.");
      }
      // Create on first use.
      this.storage.created.put(true);
      this.storage.profile.put({
        type: "user",
        name: email.split("@")[0],
        id: email,
      });
    }
    this.#syncDirectory();
    return isNew;
  }

  // Every session expires (SESSION_LIFETIME_MS); `backing` names the provider sign-in that backs
  // it, confirmed live just now by the sign-in that handed it over.
  async #newSessionToken(backing?: SignInBacking): Promise<string> {
    let { secret, hash: tokenId } = await newSecretToken();
    let created = new Date();
    let backingId = backing ? crypto.randomUUID() : undefined;
    if (backing && backingId) {
      this.storage.signInBackings.put({ id: backingId, vendorId: backing.vendorId, account: backing.account });
    }
    this.storage.sessions.put({
      tokenId, created, expiresAt: new Date(created.getTime() + SESSION_LIFETIME_MS),
      ...(backing && backingId ? { backing: { id: backingId, vendorId: backing.vendorId, checkedAt: created } } : {}),
    });
    return secret.toBase64();
  }

  /**
   * Stage an idempotent, single-use transfer without returning encrypted credentials to page
   * JavaScript. A Workshop session remains inactive until the HTTPS callback consumes the record;
   * an Access token is already bounded by its JWT expiry and is stored only inside `handoff`.
   */
  async stageDeviceSessionHandoff(publicKey: string, state: string, accessJwt?: string)
      : Promise<DeviceSessionHandoffStart> {
    await this.#initialize();
    if (!this.storage.created.get()) {
      throw createAuthError(AUTH_ERROR_CODES.invalidSessionToken);
    }
    if (!isDeviceHandoffState(state)) throw new Error("Invalid device sign-in state.");
    const stateHash = await hashSecret(new TextEncoder().encode(state));
    const existing = this.storage.pendingDeviceHandoffs.get(stateHash);
    if (existing && existing.expiresAt.getTime() > Date.now()) {
      if (existing.publicKey !== publicKey) {
        throw new Error("This device sign-in state is already bound to another key.");
      }
      // Reissue only the one-use ticket; a retry must not mint another credential or session.
      const { secret, hash: ticketHash } = await newSecretToken();
      this.storage.pendingDeviceHandoffs.put({ ...existing, ticketHash });
      return { userDoId: this.ctx.id.toString(), ticket: secret.toHex() };
    }
    if (existing) this.#dropPendingDeviceHandoff(existing);

    const { secret: ticket, hash: ticketHash } = await newSecretToken();
    const now = Date.now();
    const handoffExpiresAt = now + DEVICE_HANDOFF_LIFETIME_MS;
    let credential: DeviceSessionCredential;
    let sessionTokenId: string | undefined;
    let deviceSessionExpiresAt: number | undefined;
    if (accessJwt) {
      credential = { kind: "cloudflare-access", token: accessJwt };
    } else {
      const { secret, hash } = await newSecretToken();
      sessionTokenId = hash;
      deviceSessionExpiresAt = now + DEVICE_SESSION_LIFETIME_MS;
      credential = {
        kind: "workshop",
        token: `${this.storage.profile.get().id}:${secret.toBase64()}`,
        expiresAt: deviceSessionExpiresAt,
      };
    }
    const handoff = await sealDeviceSessionHandoff(
        publicKey, state, credential, handoffExpiresAt);
    if (sessionTokenId && deviceSessionExpiresAt) {
      this.storage.sessions.put({
        tokenId: sessionTokenId,
        created: new Date(now),
        expiresAt: new Date(deviceSessionExpiresAt),
        pendingUntil: new Date(handoffExpiresAt),
      });
    }
    this.storage.pendingDeviceHandoffs.put({
      stateHash,
      ticketHash,
      publicKey,
      handoff,
      expiresAt: new Date(handoffExpiresAt),
      sessionTokenId,
    });
    await this.#armExpirySweep();
    logger.info("device session handoff staged", {
      event: "auth.device_handoff.staged",
      credentialKind: credential.kind,
    });
    return { userDoId: this.ctx.id.toString(), ticket: ticket.toHex() };
  }

  /** Consume a staged handoff once and activate its pending Workshop device session, if any. */
  async consumeDeviceSessionHandoff(state: string, ticket: string): Promise<DeviceSessionHandoff | null> {
    await this.#initialize();
    if (!isDeviceHandoffState(state)) return null;
    const presentedHash = hashPresentedSecret(ticket);
    if (!presentedHash) return null;
    const stateHash = await hashSecret(new TextEncoder().encode(state));
    const pending = this.storage.pendingDeviceHandoffs.get(stateHash);
    if (!pending) return null;
    if (pending.expiresAt.getTime() <= Date.now()) {
      this.#dropPendingDeviceHandoff(pending);
      await this.#armExpirySweep();
      return null;
    }
    if (pending.ticketHash !== await presentedHash) return null;
    this.storage.pendingDeviceHandoffs.delete(stateHash);
    if (pending.sessionTokenId) {
      const session = this.storage.sessions.get(pending.sessionTokenId);
      if (!session || !session.pendingUntil || session.pendingUntil.getTime() <= Date.now()) {
        if (session) this.storage.sessions.delete(pending.sessionTokenId);
        await this.#armExpirySweep();
        return null;
      }
      const { pendingUntil: _pendingUntil, ...active } = session;
      this.storage.sessions.put(active);
    }
    await this.#armExpirySweep();
    logger.info("device session handoff consumed", {
      event: "auth.device_handoff.consumed",
      credentialKind: pending.sessionTokenId ? "workshop" : "cloudflare-access",
    });
    return pending.handoff;
  }

  async login(passwordHash: Uint8Array): Promise<string | null> {
    await this.#initialize();
    let passwordHashHash = new Uint8Array(await crypto.subtle.digest('SHA-256', passwordHash));

    let actualHashHash = this.storage.passwordHashHash.get();
    if (!actualHashHash) {
      return null;
    }

    if (!bytesEqual(passwordHashHash, actualHashHash)) {
      return null;
    }

    return this.#newSessionToken();
  }

  async createAccount(username: string, displayName: string, passwordHash: Uint8Array)
      : Promise<string | null> {
    await this.#initialize();
    if (this.storage.created.get()) {
      return null;
    }

    this.storage.created.put(true);
    this.storage.profile.put({
      type: "user",
      name: displayName,
      id: username,
    });

    let passwordHashHash = new Uint8Array(await crypto.subtle.digest('SHA-256', passwordHash));
    this.storage.passwordHashHash.put(passwordHashHash);

    return this.#newSessionToken();
  }

  /**
   * Log in via an authentication gatekeeper, creating the account on first use. The user DO is keyed
   * by `name` (this DO's id derives from idFromName(name)), which is also the profile id: the
   * verified email for most vendors, or the subject's account name (account-subject.ts) for a
   * `providesSubject` vendor, whose vouched `email` then only seeds the display name. The initial
   * display name is the email's local-part — consistent with the Cloudflare Access flow. Password login is left disabled for these accounts. Returns the session
   * secret to store client-side.
   *
   * The profile is written only on first sign-in. We intentionally do NOT refresh the display name
   * on later logins: once set, the name is the user's to change (via setOwnDisplayName), so we don't
   * clobber a customized name with the email local-part.
   *
   * When the account doesn't yet exist and `allowCreate` is false (deployment signups are closed),
   * returns null instead of creating one — existing users can still sign in.
   *
   * `backing`, for a sign-in that kept its provider sign-in (VendorDescription.keepsSignIn), is the
   * sign-in account: the session is backed by it, checked through it and ended with it (see
   * `authenticate` and `signOut`). Nothing is stored for it when null is returned.
   */
  async loginOrCreateViaGatekeeper(name: string, allowCreate: boolean,
                                   email: string | null = name,
                                   backing?: SignInBacking): Promise<string | null> {
    await this.#initialize();
    if (!this.storage.created.get()) {
      if (!allowCreate) return null;
      this.storage.created.put(true);
      this.storage.profile.put({
        type: "user",
        name: email?.split("@")[0] || "New user",
        id: name,
      });
      recordAnalytics(this.ctx, this.env, {
        event_name: "account_created",
        user_id: this.ctx.id.toString(),
        source: "gatekeeper",
      });
    }
    recordAnalytics(this.ctx, this.env, {
      event_name: "user_authenticated",
      user_id: this.ctx.id.toString(),
      source: "gatekeeper",
    });
    return this.#newSessionToken(backing);
  }

  /** Whether this account has a password set (false for gatekeeper sign-in accounts). */
  async hasPasswordLogin(): Promise<boolean> {
    await this.#initialize();
    return this.storage.passwordHashHash.get() !== null;
  }

  /** Vouch for this authenticated user using the installation's registered signing identity. */
  async authorizeNotificationDevice(): Promise<string> {
    await this.#initialize();
    this.#countNotificationServiceCall();
    return authorizeDevice(this.env, this.#notificationSubject);
  }

  /**
   * Exchange a native app's one-time device registration, or a browser's Web Push subscription,
   * for that device's push subscription.
   */
  async registerNotificationDevice(registration: string | WebPushSubscription): Promise<void> {
    await this.#initialize();
    this.#countNotificationServiceCall();
    let store = typeof registration === "string"
        ? this.storage.phoneNotificationSubscriptions
        : this.storage.browserNotificationSubscriptions;
    await this.#registerNotificationSubscription(
        store, () => registerDevice(this.env, registration, this.#notificationSubject));
  }

  /** Exchange a CFOS-authorized native registration under this User DO's central subject. */
  async registerAuthorizedNotificationDevice(deviceRegistrationId: string): Promise<void> {
    await this.#initialize();
    this.#countNotificationServiceCall();
    await this.#registerNotificationSubscription(this.storage.phoneNotificationSubscriptions,
        () => registerAuthorizedDevice(this.env, deviceRegistrationId, this.#notificationSubject));
  }

  // Counts one signed request to the notification service, throwing past
  // NOTIFICATION_SERVICE_CALLS_PER_MINUTE in a minute-long window so the caller signs and sends
  // nothing. Each request touches this installation's records at the central service, which all its
  // users share, so one user's loop would make them hot for the whole installation. The check and
  // the increment run before any await, so concurrent calls can't race past the limit. The count is
  // kept in memory, so a reset forgets at most one window.
  #countNotificationServiceCall(): void {
    let now = Date.now();
    if (now - this.#notificationCallWindowStart >= 60_000) {
      this.#notificationCallWindowStart = now;
      this.#notificationCallsInWindow = 0;
    }
    if (++this.#notificationCallsInWindow > NOTIFICATION_SERVICE_CALLS_PER_MINUTE) {
      throw new Error("Too many notification requests. Try again in a minute.");
    }
  }

  get #notificationSubject(): string {
    return this.ctx.id.toString();
  }

  // Registers one device at a time, so `store` lists them in the order the service received them,
  // and keeps the latest NOTIFICATION_DEVICES_PER_KIND. That bounds each notification's fan-out: a
  // device the service evicted would otherwise stay until a push to it was refused as dead, so a
  // registration loop could pile up devices to push to. It mirrors the service's caps but isn't
  // authoritative, so a live device can still be dropped (see docs/notifications.md).
  #registerNotificationSubscription(
      store: Singleton<Record<string, string>>,
      register: () => ReturnType<typeof registerDevice>): Promise<void> {
    let registered = this.#notificationRegistration.then(async () => {
      let { deviceKey, subscriptionId } = await register();
      let others = Object.entries(store.get()).filter(([key]) => key !== deviceKey);
      store.put(Object.fromEntries(
          [...others, [deviceKey, subscriptionId]].slice(-NOTIFICATION_DEVICES_PER_KIND)));
      if (store === this.storage.phoneNotificationSubscriptions) this.#queueBadge(true);
    });
    this.#notificationRegistration = registered.catch(() => {});
    return registered;
  }

  /** Subscribe an authenticated client, including background listeners, to live notifications. */
  async subscribeToNotifications(
      subscriber: RpcStub<NotificationSubscriber>): Promise<RpcStub<{}>> {
    await this.#initialize();
    subscriber = subscriber.dup();
    let token = {};
    this.#notificationSubscribers.set(token, subscriber);
    let unsubscribe = () => {
      let existing = this.#notificationSubscribers.get(token);
      if (!existing) return;
      this.#notificationSubscribers.delete(token);
      existing[Symbol.dispose]();
    };
    subscriber.onRpcBroken(unsubscribe);
    return new RpcStub<{}>({ [Symbol.dispose]: unsubscribe });
  }

  /** See `AuthenticatedApi.setWorkspaceNotificationMute()`. */
  async setWorkspaceNotificationMute(workspaceId: string, mute: NotificationMute | null)
      : Promise<void> {
    await this.#initialize();
    let record = this.storage.gadgets.get(workspaceId);
    if (!record) throw new Error("No such workspace belonging to user.");
    record.notificationMute = mute ?? undefined;
    this.storage.gadgets.put(record);
  }

  #readCursors = new Map<string, ChatReadCursor>();
  // Each listing lifetime has an identity so pre-removal work cannot commit after readmission.
  #unreadWorkspaces = new Map<string, AbortController>();
  #chatWork = new Map<string, Promise<void>>();
  #notificationChats = new Map<string, {workspaceId: string; chatId: number; count: number}>();

  #cursor(workspaceId: string, chatId: number): ChatReadCursor {
    return this.#readCursors.get(`${workspaceId}:${chatId}`) ??
      {workspaceId, chatId, readThroughSequence: -1, unreadCount: 0, notifiedThroughSequence: -1};
  }

  #storeCursor(cursor: ChatReadCursor): boolean {
    let old = this.#readCursors.get(`${cursor.workspaceId}:${cursor.chatId}`);
    if (old && old.readThroughSequence === cursor.readThroughSequence &&
        old.readThroughVisibleSequence === cursor.readThroughVisibleSequence &&
        old.latestVisibleSequence === cursor.latestVisibleSequence &&
        old.unreadCount === cursor.unreadCount &&
        old.notifiedThroughSequence === cursor.notifiedThroughSequence &&
        old.notifiedEventIds?.join() === cursor.notifiedEventIds?.join() && old.deleted === cursor.deleted &&
        old.head?.chatTitle === cursor.head?.chatTitle && old.head?.latestSequence === cursor.head?.latestSequence &&
        old.head?.latestMessagePreview === cursor.head?.latestMessagePreview &&
        old.headUpdatedAt?.getTime() === cursor.headUpdatedAt?.getTime() &&
        old.head?.latestActivityAt?.getTime() === cursor.head?.latestActivityAt?.getTime()) return false;
    this.storage.chatReadCursors.put(cursor);
    return true;
  }

  #mergeHead(current: ChatReadCursor, incoming: {head?: ChatTimelineHead; headUpdatedAt?: Date}) {
    let at = incoming.headUpdatedAt?.getTime(), previous = current.headUpdatedAt?.getTime();
    let newer = incoming.head && (!current.head || incoming.head.latestSequence > current.head.latestSequence ||
      (incoming.head.latestSequence === current.head.latestSequence &&
        at !== undefined && (previous === undefined || at > previous)));
    return newer ? {head: incoming.head, headUpdatedAt: incoming.headUpdatedAt} :
      {head: current.head, headUpdatedAt: current.headUpdatedAt};
  }

  #hasWorkspace(workspaceId: string): boolean {
    return this.#unreadWorkspaces.has(workspaceId);
  }

  #wasNotified(cursor: ChatReadCursor, event: {sequence: number; id: string}): boolean {
    return event.sequence < cursor.notifiedThroughSequence ||
      (event.sequence === cursor.notifiedThroughSequence &&
        (!cursor.notifiedEventIds || cursor.notifiedEventIds.includes(event.id)));
  }

  // Only alert delivery awaits under the mutex. Counts and read commands commit synchronously
  // so a slow notification provider cannot delay read horizons or badge updates.
  async #serialize(key: string, operation: () => Promise<void>) {
    let previous = this.#chatWork.get(key) ?? Promise.resolve();
    let current = previous.catch(() => {}).then(operation);
    this.#chatWork.set(key, current);
    try { await current; }
    finally { if (this.#chatWork.get(key) === current) this.#chatWork.delete(key); }
  }

  #unreadSnapshot(scope: UnreadStateScope, summary = this.#unreadSummary()): UserUnreadState {
    let chats: ChatReadState[] = [];
    if (scope !== "summary") {
      for (let cursor of this.#readCursors.values()) {
        if (this.#hasWorkspace(cursor.workspaceId) && !cursor.deleted &&
            (scope === "unread" ? cursor.unreadCount > 0 : cursor.workspaceId === scope.workspaceId)) {
          chats.push(this.#readState(cursor));
        }
      }
    }
    return {...summary, chats};
  }

  #readState(cursor: ChatReadCursor): ChatReadState {
    return {workspaceId: cursor.workspaceId, chatId: cursor.chatId,
      readThroughSequence: cursor.readThroughSequence, unreadMessageCount: cursor.unreadCount};
  }

  /**
   * Called by a workspace when the user marks one of its chats read (`rewind` false) or unread
   * (`rewind` true); see `Overseer.markChatRead()` / `markChatUnread()`. Returns whether the user's
   * read state changed. Uses only this DO's own state, and never delivers queued notifications, so
   * a delivery failure can't make the read command fail.
   */
  async applyReadHorizon(workspaceId: string, chatId: number, position: ChatReadPosition,
      rewind: boolean): Promise<boolean> {
    await this.#initialize();
    if (!this.#hasWorkspace(workspaceId)) return false;
    let key = `${workspaceId}:${chatId}`;
    let current = this.#cursor(workspaceId, chatId);
    if (current.deleted) return false;
    let through = position.readThroughSequence;
    let visible = position.readThroughVisibleSequence;
    // An own-message arrival may already have advanced beyond this source-authorized boundary.
    if (!rewind && current.readThroughSequence > through) {
      through = current.readThroughSequence;
      visible = current.readThroughVisibleSequence!;
    }
    let latest = Math.max(current.latestVisibleSequence ?? 0, position.latestVisibleSequence);
    let changed = this.#storeCursor({...current, ...this.#mergeHead(current, position),
      readThroughSequence: through, readThroughVisibleSequence: visible,
      latestVisibleSequence: latest, unreadCount: latest - visible,
      notifiedThroughSequence: this.#readCursors.has(key) ? current.notifiedThroughSequence : position.notificationBaseline});
    if (changed) this.#unreadChanged(workspaceId, chatId);
    return changed;
  }

  // Only notification delivery takes this path. All payloads needed for recovery are local.
  async #processChat(workspaceId: string, chatId: number, retryFailures = false): Promise<void> {
    let admission = this.#unreadWorkspaces.get(workspaceId);
    let key = `${workspaceId}:${chatId}`;
    let hadNotifications = this.#notificationChats.has(key);
    try {
      await this.#serialize(key, async () => {
        if (!admission || this.#unreadWorkspaces.get(workspaceId) !== admission) return;
        let failures: unknown[] = [];
        let events = [...this.storage.notificationOutbox.list({prefix: `${workspaceId}:${chatKeyPrefix(chatId)}`})];
        for (let event of events) {
          if (this.#unreadWorkspaces.get(workspaceId) !== admission) return;
          let cursor = this.#readCursors.get(key);
          if (!cursor || cursor.deleted) return;
          let expired = event.expiresAt.getTime() <= Date.now();
          // Arrivals deliver new work; only alarm/restart recovery retries failed destinations.
          if (!expired && event.failedSubscriptions !== undefined && !retryFailures) continue;
          if (!expired) {
            let {sequence: _, expiresAt, failedSubscriptions, ...notification} = event;
            try {
              await this.publishNotification(notification, expiresAt.getTime(), failedSubscriptions);
            } catch (error) {
              if (this.#unreadWorkspaces.get(workspaceId) !== admission) return;
              if (this.#readCursors.get(key)?.deleted) return;
              if (Date.now() < expiresAt.getTime()) {
                let failed = error instanceof NotificationDeliveryError ? error.failedSubscriptions : failedSubscriptions;
                failed ??= [];
                if (event.failedSubscriptions?.join() !== failed.join()) {
                  this.storage.notificationOutbox.put({...event, failedSubscriptions: failed});
                }
                failures.push(error);
                continue;
              }
              expired = true;
            }
          }
          if (this.#unreadWorkspaces.get(workspaceId) !== admission) return;
          let checkpoint = this.#readCursors.get(key);
          if (!checkpoint || checkpoint.deleted) return;
          if (expired) logger.warn("notification delivery expired", {
            event: "notification.delivery.expired", gadgetId: workspaceId, chatId, sequence: event.sequence,
          });
          this.ctx.storage.transactionSync(() => {
            this.storage.notificationOutbox.deleteRecord(event);
            // Lower positions can remain queued for failed devices after a later event completes.
            if (!this.#wasNotified(checkpoint, event)) {
              this.#storeCursor({...checkpoint, notifiedThroughSequence: event.sequence,
                notifiedEventIds: [...(event.sequence === checkpoint.notifiedThroughSequence
                  ? checkpoint.notifiedEventIds ?? [] : []), event.id]});
            }
          });
        }
        if (failures.length) throw failures[0];
      });
    } finally {
      if (hadNotifications || this.#notificationChats.has(key)) await this.#armExpirySweep();
    }
  }

  /** Read inbox rows directly from the user's local projection. */
  async getUnreadThreads(): Promise<UnreadThread[]> {
    await this.#initialize();
    return [...this.#readCursors.values()]
      .filter(cursor => this.#hasWorkspace(cursor.workspaceId) && !cursor.deleted && cursor.unreadCount > 0)
      .map(cursor => ({...this.#readState(cursor),
        chatTitle: cursor.head?.chatTitle ?? `Thread ${cursor.chatId}`,
        latestSequence: cursor.head?.latestSequence ?? -1,
        latestMessagePreview: cursor.head?.latestMessagePreview,
        latestActivityAt: cursor.head?.latestActivityAt}))
      .toSorted((a, b) => (b.latestActivityAt?.getTime() ?? 0) - (a.latestActivityAt?.getTime() ?? 0) ||
        a.chatTitle.localeCompare(b.chatTitle) || a.workspaceId.localeCompare(b.workspaceId) || a.chatId - b.chatId);
  }

  /** Only tracked private state for this workspace; its ordinary thread list stays source-owned. */
  async getWorkspaceUnreadState(workspaceId: string): Promise<ChatReadState[]> {
    await this.#initialize();
    if (!this.#hasWorkspace(workspaceId)) return [];
    return [...this.#readCursors.values()]
      .filter(cursor => cursor.workspaceId === workspaceId && !cursor.deleted)
      .map(cursor => this.#readState(cursor));
  }

  /** Rollups are calculated from the same hydrated rows as live badge updates. */
  async getUnreadSummary(): Promise<UserUnreadSummary> {
    await this.#initialize();
    return this.#unreadSummary();
  }

  #unreadSummary(): UserUnreadSummary {
    let workspaces = new Map<string, WorkspaceUnreadSummary>();
    let unreadChatCount = 0, unreadMessageCount = 0;
    for (let cursor of this.#readCursors.values()) {
      if (!this.#hasWorkspace(cursor.workspaceId) || cursor.deleted || cursor.unreadCount <= 0) continue;
      unreadChatCount++;
      unreadMessageCount += cursor.unreadCount;
      let summary = workspaces.get(cursor.workspaceId) ??
        {workspaceId: cursor.workspaceId, unreadChatCount: 0, unreadMessageCount: 0};
      summary.unreadChatCount++;
      summary.unreadMessageCount += cursor.unreadCount;
      workspaces.set(cursor.workspaceId, summary);
    }
    return {unreadChatCount, unreadMessageCount, workspaces: [...workspaces.values()]};
  }

  async subscribeToUnreadState(scope: UnreadStateScope, subscriber: RpcStub<UnreadStateSubscriber>): Promise<RpcStub<{}>> {
    await this.#initialize();
    subscriber = subscriber.dup();
    let token = {};
    this.#unreadSubscribers.set(token, {scope, subscriber});
    let unsubscribe = () => {
      let existing = this.#unreadSubscribers.get(token);
      if (existing) { this.#unreadSubscribers.delete(token); existing.subscriber[Symbol.dispose](); }
    };
    subscriber.onRpcBroken(unsubscribe);
    this.ctx.waitUntil(subscriber.updated(this.#unreadSnapshot(scope)).catch(unsubscribe));
    return new RpcStub<{}>({[Symbol.dispose]: unsubscribe});
  }

  #unreadChanged(workspaceId?: string, chatId?: number): void {
    this.#queueBadge();
    let cursor = workspaceId === undefined || chatId === undefined ? undefined :
      this.#readCursors.get(`${workspaceId}:${chatId}`);
    let chat = cursor && this.#hasWorkspace(cursor.workspaceId) && !cursor.deleted ? this.#readState(cursor) : null;
    if (!this.#unreadSubscribers.size) return;
    let summary = this.#unreadSummary();
    let change = workspaceId === undefined || chatId === undefined ? undefined : {workspaceId, chatId,
      summary: {unreadChatCount: summary.unreadChatCount, unreadMessageCount: summary.unreadMessageCount,
        workspace: summary.workspaces.find(workspace => workspace.workspaceId === workspaceId) ??
          {workspaceId, unreadChatCount: 0, unreadMessageCount: 0}}};
    for (let [token, {scope, subscriber}] of this.#unreadSubscribers) {
      let update: Promise<void>;
      if (!change) {
        update = subscriber.updated(this.#unreadSnapshot(scope, summary));
      } else if (scope === "summary" || (scope !== "unread" && scope.workspaceId !== change.workspaceId)) {
        update = subscriber.summaryUpdated(change.summary);
      } else {
        update = subscriber.chatUpdated(change.workspaceId, change.chatId,
          scope === "unread" && !chat?.unreadMessageCount ? null : chat, change.summary);
      }
      this.ctx.waitUntil(update.catch(() => {
        this.#unreadSubscribers.delete(token);
        subscriber[Symbol.dispose]();
      }));
    }
  }

  // This version belongs to the existing push-service replacement protocol, not read state.
  #queueBadge(force = false): void {
    if (!this.env.NOTIFICATION_SERVICE_URL ||
        !Object.keys(this.storage.phoneNotificationSubscriptions.get()).length) return;
    let previous = this.storage.notificationBadge.get();
    let {unreadMessageCount} = this.#unreadSummary();
    if (!force && previous.count === unreadMessageCount) return;
    this.storage.notificationBadge.put({version: previous.version + 1,
      count: unreadMessageCount, retryAt: Math.min(previous.retryAt ?? Infinity, Date.now() + 1_000),
      expiresAt: Date.now() + NOTIFICATION_RETRY_LIFETIME_MS});
    this.ctx.waitUntil(this.#armExpirySweep());
  }

  async #flushBadge(): Promise<void> {
    let pending = this.storage.notificationBadge.get();
    if (pending.count === null || pending.retryAt === undefined) return;
    let now = Date.now();
    // Pending replacements from before expiry was introduced get one bounded retry window.
    let expiresAt = pending.expiresAt ?? now + NOTIFICATION_RETRY_LIFETIME_MS;
    if (expiresAt <= now) {
      this.storage.notificationBadge.put({version: pending.version, count: pending.count});
      await this.#armExpirySweep();
      return;
    }
    if (pending.retryAt > now) return;
    // Persist the retry before dispatch, so eviction or a lost ACK replays the same replacement.
    this.storage.notificationBadge.put({...pending, expiresAt, retryAt: Math.min(expiresAt, now + 30_000)});
    await this.#armExpirySweep();
    let store = this.storage.phoneNotificationSubscriptions;
    let {version, count} = pending;
    let results = await Promise.allSettled(Object.entries(store.get()).map(async ([deviceKey, subscriptionId]) => {
      if (!await deliverBadge(this.env, subscriptionId, version, count)) {
        let current = store.get();
        if (current[deviceKey] === subscriptionId) {
          delete current[deviceKey];
          store.put(current);
        }
      }
    }));
    let failed = false;
    for (let result of results) if (result.status === "rejected") {
      failed = true;
      logger.warn("unread badge delivery deferred", {event: "notification.badge.deferred", error: result.reason});
    }
    if (!failed && this.storage.notificationBadge.get().version === version) {
      this.storage.notificationBadge.put({version, count});
    }
    await this.#armExpirySweep();
  }

  /**
   * Called by a workspace when one of its chats changes (see `ChatMessageProgress`), or with null
   * when the chat was deleted. Saves the new unread count and queues any notifications before
   * returning, so the workspace can stop retrying. Notifications are then delivered in the
   * background, so a slow delivery never holds up the workspace.
   */
  async messageArrived(workspaceId: string, chatId: number, progress: ChatMessageProgress | null): Promise<void> {
    await this.#initialize();
    if (!this.#hasWorkspace(workspaceId)) return;
    let key = `${workspaceId}:${chatId}`;
    if (!progress) {
      let hadNotifications = this.#notificationChats.has(key);
      this.#forgetChat(workspaceId, chatId);
      if (hadNotifications) await this.#armExpirySweep();
      return;
    }
    let cursor = this.#cursor(workspaceId, chatId);
    if (cursor.deleted) return;
    // Metadata changes don't enroll history. Wait for a new message or an explicit command.
    if (progress.firstMessageSequence === undefined && !this.#readCursors.has(key)) return;
    let readThroughVisibleSequence = cursor.readThroughVisibleSequence;
    if (readThroughVisibleSequence === undefined) {
      readThroughVisibleSequence = (progress.firstVisibleSequence ?? progress.latestVisibleSequence + 1) - 1;
      cursor = {...cursor,
        readThroughSequence: (progress.firstMessageSequence ?? 0) - 1,
        readThroughVisibleSequence,
        notifiedThroughSequence: this.#readCursors.has(key) ? cursor.notifiedThroughSequence :
          (progress.firstMessageSequence ?? 0) - 1};
    }
    let latest = Math.max(cursor.latestVisibleSequence ?? 0, progress.latestVisibleSequence);
    // Consume only a single own message when already caught up. Gaps/coalesced arrivals keep
    // the ordinary count: their other messages have not been read merely because the user sent.
    if ((cursor.latestVisibleSequence ?? readThroughVisibleSequence) === readThroughVisibleSequence &&
        latest === readThroughVisibleSequence + 1 &&
        progress.latestMessageAuthorId === this.storage.profile.get().id) {
      readThroughVisibleSequence = latest;
      cursor = {...cursor, readThroughSequence: progress.head.latestSequence, readThroughVisibleSequence};
    }
    cursor = {...cursor, ...this.#mergeHead(cursor, progress), latestVisibleSequence: latest,
      unreadCount: latest - readThroughVisibleSequence};
    let changed = this.ctx.storage.transactionSync(() => {
      let stored = this.#storeCursor(cursor);
      for (let event of progress.notifications) {
        let eventKey = `${workspaceId}:${chatKey(chatId, event.sequence)}:${event.id}`;
        if (!this.#wasNotified(cursor, event) && !this.storage.notificationOutbox.get(eventKey)) {
          this.storage.notificationOutbox.put({...event, workspaceId, chatId,
            expiresAt: new Date(Date.now() + NOTIFICATION_RETRY_LIFETIME_MS)});
        }
      }
      return stored;
    });
    if (changed) this.#unreadChanged(workspaceId, chatId);
    if (this.#notificationChats.has(key)) {
      await this.#armExpirySweep();
      this.ctx.waitUntil(this.#processChat(workspaceId, chatId).catch(error => {
        logger.warn("notification delivery deferred", {event: "notification.delivery.deferred", error});
      }));
    }
  }

  /** Mark the locally known heads in one workspace read, without waking the workspace. */
  async markWorkspaceRead(workspaceId: string): Promise<void> {
    await this.#initialize();
    this.#markRead(workspaceId);
  }

  /** Mark all locally known heads read; later source updates remain unread. */
  async markAllRead(): Promise<void> {
    await this.#initialize();
    this.#markRead();
  }

  #markRead(workspaceId?: string): void {
    let changed = false;
    for (let cursor of this.#readCursors.values()) {
      if ((workspaceId !== undefined && cursor.workspaceId !== workspaceId) ||
          !this.#hasWorkspace(cursor.workspaceId) || cursor.deleted || !cursor.unreadCount) continue;
      // No await: the head and paired read positions belong to the same source update.
      if (this.#storeCursor({...cursor, readThroughSequence: cursor.head!.latestSequence,
          readThroughVisibleSequence: cursor.latestVisibleSequence!, unreadCount: 0})) changed = true;
    }
    if (changed) this.#unreadChanged();
  }

  async #deliverNotifications(): Promise<void> {
    let results = await Promise.allSettled([...this.#notificationChats.values()]
      .map(({workspaceId, chatId}) => this.#processChat(workspaceId, chatId, true)));
    await this.#armExpirySweep();
    for (let result of results) if (result.status === "rejected") throw result.reason;
  }

  #forgetChat(workspaceId: string, chatId: number): void {
    this.ctx.storage.transactionSync(() => {
      for (let event of Array.from(this.storage.notificationOutbox.list({prefix: `${workspaceId}:${chatKeyPrefix(chatId)}`}))) {
        this.storage.notificationOutbox.deleteRecord(event);
      }
      // A tombstone fences delayed source retries, including after eviction, without a source
      // existence check. There is no undelete and the workspace never reuses a chat ID.
      this.#storeCursor({...this.#cursor(workspaceId, chatId), unreadCount: 0, deleted: true});
    });
    this.#unreadChanged(workspaceId, chatId);
  }

  /**
   * Store one attention item a workspace's `env.ATTENTION` resolved this user as a recipient of
   * (attention.ts). The first item for a key is kept, with its read state; a repeat from the same
   * or another workspace only records that workspace too. Ignored from a workspace the user no
   * longer lists, and refused when it isn't addressed to this user.
   */
  async attentionRaised(workspaceId: string, item: AttentionItem): Promise<void> {
    await this.#initialize();
    if (subjectAccountName(item.recipient) !== this.storage.profile.get().id) {
      throw new Error("Attention item is not addressed to this user.");
    }
    if (!this.storage.gadgets.get(workspaceId)) return;
    let existing = this.storage.attentionItems.get(item.itemKey);
    if (existing?.workspaceIds.includes(workspaceId)) return;
    this.storage.attentionItems.put(existing ? {...existing, workspaceIds: [...existing.workspaceIds, workspaceId]}
        : {...item, personal: "unread", workspaceIds: [workspaceId]});
  }

  /** The InferWork origins this deployment opens attention items at (`INFERWORK_ORIGINS`). */
  inferWorkOrigins(): Set<string> {
    return inferWorkOriginsFrom(this.env);
  }

  /** The attention authority, or null when none is configured (see attention.ts). */
  attentionAuthority(): AttentionAuthority | null {
    return attentionAuthorityFrom(this.env);
  }

  /**
   * This user's attention items, newest first, keeping only those whose target the authority says
   * they can still see now. Nothing without an authority, or for an account with no InferLab
   * identity.
   */
  async getAttentionItems(): Promise<AttentionItem[]> {
    await this.#initialize();
    let authority = this.attentionAuthority();
    let subject = accountSubject(this.storage.profile.get().id);
    if (!authority || !subject) return [];
    // What InferLab itself says is waiting for this person (FAC-409 round 1: gate approval requests
    // they may give), stored the first time it is seen so their read state is kept, and marked as
    // pulled: a source of its own, so removing a workspace that also raised it never removes it.
    if (authority.requested) {
      let requested = requestedAttentionItems(subject, await authority.requested(subject));
      this.ctx.storage.transactionSync(() => {
        for (let item of requested) {
          let existing = this.storage.attentionItems.get(item.itemKey);
          if (!existing) this.storage.attentionItems.put({...item, workspaceIds: [], pulled: true});
          else if (!existing.pulled) this.storage.attentionItems.put({...existing, pulled: true});
        }
      });
    }
    let records = [...this.storage.attentionItems.list()]
        .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt) || a.itemKey.localeCompare(b.itemKey));
    if (records.length === 0) return [];
    let visible = await authority.visible(subject, records.map(record => record.target));
    return records.filter((_, i) => visible[i] === true)
        .map(({workspaceIds, pulled, ...item}) => item);
  }

  /** Set this user's own state for one of their attention items; an unknown key is ignored. */
  async setAttentionState(itemKey: string, personal: AttentionPersonalState): Promise<void> {
    await this.#initialize();
    let existing = this.storage.attentionItems.get(itemKey);
    if (existing && existing.personal !== personal) this.storage.attentionItems.put({...existing, personal});
  }

  /**
   * The label for each of this user's items named by `itemKeys`, read now with their own InferLab
   * rights (the authority's `describe`), or null for an item that is unknown, no longer visible or
   * gone. Same length and order as `itemKeys`. Throws when the authority can't tell, so a failure
   * is never shown as "no longer available".
   */
  async describeAttentionItems(itemKeys: string[]): Promise<(string | null)[]> {
    await this.#initialize();
    if (itemKeys.length > MAX_ATTENTION_DESCRIBE) {
      throw new Error(`At most ${MAX_ATTENTION_DESCRIBE} attention items can be described at once.`);
    }
    let authority = this.attentionAuthority();
    let subject = accountSubject(this.storage.profile.get().id);
    // Only this user's own items: a key is looked up in their own list, never taken as a target.
    let records = itemKeys.map(key => this.storage.attentionItems.get(key));
    let known = records.flatMap((record, i) => record ? [{i, target: record.target}] : []);
    let labels: (string | null)[] = itemKeys.map(() => null);
    if (!authority || !subject || known.length === 0) return labels;
    let described = await authority.describe(subject, known.map(k => k.target));
    // One answer per target, or none at all: a short or long answer would make a missing entry read
    // as "no longer available", telling the person an accessible record is gone.
    if (!Array.isArray(described) || described.length !== known.length) {
      throw new Error("InferLab answered for a different number of attention items than were asked about.");
    }
    known.forEach((k, j) => { labels[k.i] = cleanAttentionLabel(described[j]); });
    return labels;
  }

  /**
   * Where this user opens one of their items: the InferWork link InferLab's resolver gives for its
   * target, with their own rights, accepted only if it is an http(s) URL with no user info on one of
   * this deployment's `INFERWORK_ORIGINS`. Opening grants nothing: the destination checks access
   * again. Throws when the item is unknown, can't be opened now, or the link isn't acceptable.
   */
  async openAttentionItem(itemKey: string): Promise<{url: string}> {
    await this.#initialize();
    let record = this.storage.attentionItems.get(itemKey);
    if (!record) throw new Error("That attention item isn't in your list.");
    let authority = this.attentionAuthority();
    let subject = accountSubject(this.storage.profile.get().id);
    if (!authority || !subject) throw new Error("Attention is unavailable on this deployment.");
    let link = await authority.open(subject, record.target);
    if (!link) throw new Error("You can't open this now.");
    let url = acceptedInferWorkUrl(link.url, this.inferWorkOrigins());
    // The offered link is not echoed: it is InferLab's, and it was refused.
    if (!url) throw new Error("InferLab offered a link this deployment doesn't open.");
    return {url};
  }

  #forgetAttentionWorkspace(workspaceId: string): void {
    this.ctx.storage.transactionSync(() => {
      for (let record of Array.from(this.storage.attentionItems.list())) {
        if (!record.workspaceIds.includes(workspaceId)) continue;
        let workspaceIds = record.workspaceIds.filter(id => id !== workspaceId);
        // A pulled item has a source of its own (FAC-409 round 2): it stays, read state and all.
        if (workspaceIds.length || record.pulled) this.storage.attentionItems.put({...record, workspaceIds});
        else this.storage.attentionItems.delete(record.itemKey);
      }
    });
  }

  /** Remove the listing and its accepted work before the source is destroyed; no callback read. */
  async workspaceRemoved(workspaceId: string): Promise<void> {
    await this.#initialize();
    await this.deleteWorkspace(workspaceId);
    await this.#armExpirySweep();
  }

  #forgetUnreadWorkspace(workspaceId: string): void {
    let cursors = [...this.#readCursors.values()].filter(cursor => cursor.workspaceId === workspaceId);
    this.ctx.storage.transactionSync(() => {
      if (cursors.length) this.storage.chatReadCursors.byWorkspace.delete(workspaceId);
      for (let event of Array.from(this.storage.notificationOutbox.list({prefix: `${workspaceId}:`}))) {
        this.storage.notificationOutbox.deleteRecord(event);
      }
    });
    if (cursors.length) this.#unreadChanged();
  }

  /**
   * Offer a notification to visible clients, otherwise use push. The caller advances its
   * notifiedThroughSequence only once this delivery succeeds or policy intentionally skips it.
   */
  async publishNotification(notification: UserNotification,
      retryUntil = Date.now() + NOTIFICATION_ATTEMPT_TIMEOUT_MS, retrySubscriptions?: string[]): Promise<void> {
    await this.#initialize();
    let mute = this.storage.gadgets.get(notification.workspaceId)?.notificationMute;
    if (notification.kind === "taskCompleted" && mute &&
        ("indefinite" in mute || mute.until.getTime() > Date.now())) {
      return;
    }
    let stores = [this.storage.phoneNotificationSubscriptions, this.storage.browserNotificationSubscriptions];
    let subscriptions = stores.flatMap(store => Object.entries(store.get())
      .filter(([, id]) => retrySubscriptions === undefined || retrySubscriptions.includes(id))
      .map(([deviceKey, subscriptionId]) => ({store, deviceKey, subscriptionId})));
    let attemptUntil = Math.min(retryUntil, Date.now() + NOTIFICATION_ATTEMPT_TIMEOUT_MS);
    let admission = this.#unreadWorkspaces.get(notification.workspaceId);
    let controller = new AbortController();
    let deadline = setTimeout(() => controller.abort(
      new DOMException("Notification delivery attempt timed out.", "TimeoutError")),
      Math.max(1, attemptUntil - Date.now()));
    let signal = AbortSignal.any([controller.signal,
      ...(admission ? [admission.signal] : [])]);
    try {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      let acknowledged = retrySubscriptions === undefined && await Promise.race([
        Promise.any([...this.#notificationSubscribers.values()]
            .map(subscriber => subscriber.notify(notification))).then(() => true, () => false),
        new Promise<boolean>(resolve => {
          timeout = setTimeout(() => resolve(false), Math.max(1, Math.min(3_000, attemptUntil - Date.now())));
        }),
      ]).finally(() => clearTimeout(timeout));
      if (acknowledged) return;
      signal.throwIfAborted();
      if (Date.now() >= attemptUntil) throw new Error("Notification delivery attempt timed out.");
      let results = await Promise.allSettled(subscriptions.map(async ({store, deviceKey, subscriptionId}) => {
        if (await deliver(this.env, this.#notificationSubject, subscriptionId, notification, signal)) return;
        // Retire only the failed subscription, preserving a registration made during delivery.
        let { [deviceKey]: current, ...others } = store.get();
        if (current === subscriptionId) store.put(others);
      }));
      let failed = subscriptions.filter((_, index) => results[index].status === "rejected");
      if (failed.length) {
        let failure = results.find(result => result.status === "rejected")!;
        throw new NotificationDeliveryError(failed.map(({subscriptionId}) => subscriptionId), failure.reason);
      }
    } catch (error) {
      if (error instanceof NotificationDeliveryError) throw error;
      throw new NotificationDeliveryError(subscriptions.map(({subscriptionId}) => subscriptionId), error);
    } finally {
      clearTimeout(deadline);
    }
  }

  async changePassword(oldHash: Uint8Array, newHash: Uint8Array): Promise<void> {
    await this.#initialize();
    let actualHashHash = this.storage.passwordHashHash.get();
    if (!actualHashHash) {
      throw new Error("This account does not use password login.");
    }

    let oldHashHash = new Uint8Array(await crypto.subtle.digest('SHA-256', oldHash));
    if (!bytesEqual(oldHashHash, actualHashHash)) {
      throw new Error("Incorrect password.");
    }

    let newHashHash = new Uint8Array(await crypto.subtle.digest('SHA-256', newHash));
    this.storage.passwordHashHash.put(newHashHash);
  }

  async whoami(): Promise<AiChatAuthorInfo> {
    await this.#initialize();
    return this.storage.profile.get();
  }

  /** Storage-only subject lookup: no recovery, and null if the account was never initialized. */
  async whoamiIfExists(): Promise<AiChatAuthorInfo | null> {
    if (!this.storage.created.get()) {
      return null;
    }
    return this.storage.profile.get();
  }

  /** Pure owner-local picker: eligible publication only, independently rechecked after cross-DO reads. */
  async getDiscoveryEditorBlueprintChoices(profileId: string, cursor: string | null): Promise<{
    choices: import("@gadgets/workshop-shared/discovery-editor").DiscoveryBlueprintChoice[]; nextCursor: string | null;
  }> {
    if (!this.storage.created.get() || this.storage.profile.get().id !== profileId) throw new Error("Not permitted.");
    if (cursor !== null && !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(cursor)) throw new Error("Invalid cursor.");
    const deadline = Date.now() + 10_000;
    const selected: {id: string; owner: DiscoveryBlueprintOwner; revision: string}[] = [];
    let scanned = cursor;
    // Materialize bounded batches before any await; never keep a storage cursor open across
    // another storage lookup or remote call. Merge only the globally first batch of IDs.
    while (selected.length < 21) {
      if (Date.now() >= deadline) throw new Error("Discovery choices unavailable.");
      const options = {limit: 32, ...(scanned === null ? {} : {startAfter: scanned})};
      const ids = [...new Set([
        ...Array.from(this.storage.blueprints.list(options), row => row.id),
        ...Array.from(this.storage.libraryBlueprints.list(options), row => row.id),
      ])].toSorted().slice(0, 32);
      if (!ids.length) break;
      for (const id of ids) {
        scanned = id;
        if (Date.now() >= deadline) throw new Error("Discovery choices unavailable.");
        const owner = this.getDiscoveryBlueprintOwner(profileId, id);
        if (!owner) continue;
        const revision = discoveryBlueprintRevision(owner.metadata);
        if (owner.workspaceId) {
          let timeout: ReturnType<typeof setTimeout> | undefined;
          const current = await Promise.race([
            this.ctx.exports.OverseerDurableObject.get(this.ctx.exports.OverseerDurableObject.idFromString(owner.workspaceId))
              .verifyDiscoveryBlueprint(this.ctx.id.toString(), id, revision),
            new Promise<never>((_, reject) => {
              timeout = setTimeout(() => reject(new Error("Discovery choices unavailable.")), Math.max(1, deadline - Date.now()));
            }),
          ]).finally(() => clearTimeout(timeout));
          if (current && typeof current === "object") throw new Error("Discovery choices unavailable.");
          if (current === null || current !== owner.publication) continue;
        }
        selected.push({id, owner, revision});
        if (selected.length === 21) break;
      }
    }
    if (Date.now() >= deadline) throw new Error("Discovery choices unavailable.");
    // No await from this coherent local recheck through the returned page. A lifecycle fence
    // changes the epoch/publication/version before its remote source mutation can proceed.
    for (const item of selected) {
      const current = this.getDiscoveryBlueprintOwner(profileId,item.id);
      if (!current || current.epoch !== item.owner.epoch || current.version !== item.owner.version ||
        current.workspaceId !== item.owner.workspaceId || current.publication !== item.owner.publication || discoveryBlueprintRevision(current.metadata) !== item.revision)
        throw new Error("Discovery choices changed. Reload.");
    }
    const choices = selected.slice(0,20).map(({id,owner})=>({id,title:discoveryTitle(owner.metadata.title),bindingVersion:owner.version}));
    return {choices,nextCursor:selected.length > 20 ? choices.at(-1)!.id : null};
  }

  /** Pure native-owner lookup; no account creation, recovery, KV or provider access. */
  getDiscoveryBlueprintOwner(profileId: string, id: string): DiscoveryBlueprintOwner | null {
    if (this.storage.blueprintDeletions.get(id)?.state === "pending") return null;
    if (!this.storage.created.get() || this.storage.profile.get().id !== profileId) return null;
    const published = this.storage.blueprints.get(id);
    const uploaded = this.storage.libraryBlueprints.get(id);
    const metadata = published?.metadata ?? (uploaded?.uploaded ? uploaded.metadata : undefined);
    const state = this.storage.discoveryBlueprints.get(id);
    if (!metadata || state?.retired) return null;
    const publication = this.storage.discoveryPublications.get(id);
    if (published?.gadgetId && (this.storage.discoveryDeletedWorkspaces.get(published.gadgetId) ||
        !publication?.ready || publication.workspaceId !== published.gadgetId ||
        publication.revision !== discoveryBlueprintRevision(metadata))) return null;
    return {metadata, ...(published?.gadgetId ? {workspaceId: published.gadgetId, publication: publication!.generation} : {}),
      epoch: state?.epoch ?? null, version: state?.version ?? 0};
  }

  /** Recheck the exact proof after cross-DO publication verification, without initializing recovery. */
  getDiscoveryBlueprintTarget(profileId: string, id: string, scope: DiscoveryScope,
    epoch: string | null, revision: string, publication?: number): DiscoveryTarget | null {
    const owner = this.getDiscoveryBlueprintOwner(profileId, id);
    const state = this.storage.discoveryBlueprints.get(id);
    if (!owner || owner.publication !== publication || owner.epoch !== epoch || discoveryBlueprintRevision(owner.metadata) !== revision ||
        !state?.scope || !sameDiscoveryScope(state.scope, scope)) return null;
    return {...discoveryTarget(scope, `bp.${this.ctx.id}.${state.epoch}`, id, "blueprint",
      state.version, revision, owner.metadata.title), owner_label: discoveryTitle(this.storage.profile.get().name)};
  }

  /** Explicit native-owner CAS only; caller must already hold a fresh destination authority proof. */
  bindDiscoveryBlueprint(profileId: string, id: string, scope: DiscoveryScope, expectedVersion: number,
    epoch: string | null, revision: string, deadline: number, publication?: number): number | {conflict: number} | {error: "NOT_FOUND" | "AUTHORITY_UNAVAILABLE"} {
    if (Date.now() >= deadline) return {error: "AUTHORITY_UNAVAILABLE"};
    const owner = this.getDiscoveryBlueprintOwner(profileId, id);
    if (!owner || owner.publication !== publication || discoveryBlueprintRevision(owner.metadata) !== revision)
      return {error: "NOT_FOUND"};
    const state = this.storage.discoveryBlueprints.get(id);
    const current = state?.version ?? 0;
    if (current !== expectedVersion) return {conflict: current};
    if (owner.epoch !== epoch) return {error: "NOT_FOUND"};
    if (state?.scope && sameDiscoveryScope(state.scope, scope)) return current;
    if (!Number.isSafeInteger(current + 1)) return {error: "AUTHORITY_UNAVAILABLE"};
    this.storage.discoveryBlueprints.put({id, version: current + 1, retired: false,
      epoch: crypto.getRandomValues(new Uint8Array(16)).toHex(), scope});
    return current + 1;
  }

  #recordDiscoveryBlueprintPublication(id: string): void {
    const old = this.storage.discoveryBlueprints.get(id);
    if (!old || old.retired) this.storage.discoveryBlueprints.put({id, version: old?.version ?? 0,
      epoch: crypto.getRandomValues(new Uint8Array(16)).toHex(), retired: false});
  }

  #retireDiscoveryBlueprint(id: string): void {
    this.#invalidateDiscoveryPublication(id);
    const old = this.storage.discoveryBlueprints.get(id);
    if (old?.retired) return;
    const version = (old?.version ?? 0) + 1;
    if (!Number.isSafeInteger(version)) throw new DiscoveryError("AUTHORITY_UNAVAILABLE");
    this.storage.discoveryBlueprints.put({id, version, retired: true,
      epoch: crypto.getRandomValues(new Uint8Array(16)).toHex()});
  }

  #invalidateDiscoveryPublication(id: string): void {
    const current = this.storage.discoveryPublications.get(id);
    if (!current) return;
    if (!Number.isSafeInteger(current.generation + 1)) throw new Error("Publication generation exhausted.");
    this.storage.discoveryPublications.put({...current, generation: current.generation + 1, ready: false});
  }

  /** Source writers invalidate here BEFORE changing local source state; this is the linearization point. */
  beginDiscoveryPublication(id: string, workspaceId: string, retiring: boolean): number {
    this.#assertBlueprintNotDeleting(id);
    const existing = this.storage.blueprints.get(id);
    const publication = this.storage.discoveryPublications.get(id);
    if (this.storage.discoveryDeletedWorkspaces.get(workspaceId) ||
        (existing?.gadgetId && existing.gadgetId !== workspaceId) ||
        (publication && publication.workspaceId !== workspaceId)) throw new Error("Publication source unavailable.");
    if (retiring) this.#retireDiscoveryBlueprint(id);
    const generation = (this.storage.discoveryPublications.get(id)?.generation ?? 0) + 1;
    if (!Number.isSafeInteger(generation)) throw new Error("Publication generation exhausted.");
    this.storage.discoveryPublications.put({id, workspaceId, generation, ready: false});
    return generation;
  }

  /** Make a propagated, locally clean publication selectable only if no newer invalidation won. */
  finishDiscoveryPublication(id: string, workspaceId: string, generation: number, revision: string): boolean {
    if (this.storage.blueprintDeletions.get(id)?.state === "pending") return false;
    const current = this.storage.discoveryPublications.get(id);
    const published = this.storage.blueprints.get(id);
    if (!current || current.workspaceId !== workspaceId || current.generation !== generation ||
        this.storage.discoveryDeletedWorkspaces.get(workspaceId) || !published ||
        published.gadgetId !== workspaceId || discoveryBlueprintRevision(published.metadata) !== revision ||
        this.storage.discoveryBlueprints.get(id)?.retired) return false;
    this.storage.discoveryPublications.put({...current, revision, ready: true});
    return true;
  }

  /** Fence every publication before a workspace tombstone, including any writer awaiting this owner. */
  retireDiscoveryWorkspace(workspaceId: string): void {
    this.storage.discoveryDeletedWorkspaces.put({id: workspaceId});
    // Snapshot before writing either collection: native storage iterators share a cursor.
    const publications = Array.from(this.storage.discoveryPublications.byWorkspace.get(workspaceId));
    for (const publication of publications) {
      this.#retireDiscoveryBlueprint(publication.id);
    }
  }

  /**
   * Called by the overseer every time a collaborator opens a shared workspace.
   * Creates the record on first open; updates lastActive on subsequent opens.
   *
   * `role` is cached so listings built from this DO can offer the actions it permits without
   * reopening the workspace to ask. Presentation only: every operation is still authorized by the
   * Overseer when attempted.
   */
  async recordSharedWorkspaceOpen(
      workspaceId: string, title: string, ownerProfile: AiChatAuthorInfo, role: CollaboratorRole,
      notificationBaselines: ChatAdmissionBaseline[]
  ): Promise<void> {
    await this.#initialize();
    let record = this.storage.gadgets.get(workspaceId);
    if (record && !record.owner) {
      throw new Error("User owns this workspace; it's not shared with them.");
    }
    let firstAdmission = !record || record.role !== "build";
    let now = new Date();
    if (record) {
      // Already tracked -- update lastActive and cached fields.
      record.lastActive = now;
      record.title = title;
      record.owner = ownerProfile;
      record.role = role;
      this.storage.gadgets.put(record);
    } else {
      // First time opening this shared workspace.
      this.storage.gadgets.put({
        id: workspaceId,
        title,
        owner: ownerProfile,
        role,
        created: now,
        lastActive: now,
      });
    }
    if (role === "use") this.#forgetUnreadWorkspace(workspaceId);
    else {
      let changed = false;
      this.ctx.storage.transactionSync(() => {
        for (let baseline of notificationBaselines) {
          let cursor = this.#readCursors.get(`${workspaceId}:${baseline.chatId}`);
          if (cursor?.deleted || (!cursor && !firstAdmission)) continue;
          let visible = baseline.readThroughVisibleSequence ?? 0;
          if (!cursor || cursor.readThroughVisibleSequence === undefined) {
            this.#storeCursor({workspaceId, chatId: baseline.chatId,
              head: baseline.head, headUpdatedAt: baseline.headUpdatedAt,
              readThroughSequence: baseline.notifiedThroughSequence, readThroughVisibleSequence: visible,
              latestVisibleSequence: visible, unreadCount: 0, notifiedThroughSequence: baseline.notifiedThroughSequence});
            changed = true;
          } else {
            let latest = Math.max(visible, cursor.latestVisibleSequence ?? 0);
            changed = this.#storeCursor({...cursor, ...this.#mergeHead(cursor, baseline), latestVisibleSequence: latest,
              unreadCount: latest - cursor.readThroughVisibleSequence}) || changed;
          }
        }
      });
      if (changed) this.#unreadChanged();
      await this.#armExpirySweep();
    }
  }

  /**
   * Updates the presentation-only role cached for a shared workspace listing. Authorization still
   * comes from the Overseer's live sharing graph; this only keeps the listing's available actions
   * accurate after a collaborator is downgraded.
   */
  async updateSharedWorkspaceRole(workspaceId: string, role: CollaboratorRole): Promise<void> {
    await this.#initialize();
    let record = this.storage.gadgets.get(workspaceId);
    if (!record?.owner) return;
    record.role = role;
    this.storage.gadgets.put(record);
    if (role === "use") this.#forgetUnreadWorkspace(workspaceId);
  }

  /**
   * Forgets a workspace shared with this user: drops it from their workspace listing and its outputs
   * from their Outputs index. Called both when the user dismisses it and when their access is
   * revoked (Overseer.refreshAffectedCollaboratorListings()); it grants and revokes nothing.
   */
  async forgetSharedWorkspace(workspaceId: string): Promise<void> {
    await this.#initialize();
    let record = this.storage.gadgets.get(workspaceId);
    if (record && record.owner) {
      this.storage.gadgets.delete(workspaceId);
      this.storage.outputs.byWorkspace.delete(workspaceId);
      this.#forgetUnreadWorkspace(workspaceId);
    }
  }

  async setOwnDisplayName(name: string): Promise<void> {
    await this.#initialize();
    let profile = this.storage.profile.get();
    profile.name = name;
    this.storage.profile.put(profile);
    this.storage.profileRev.put(this.storage.profileRev.get() + 1);
    this.#syncDirectory();
  }

  async setOwnCommitEmail(email: string | null): Promise<void> {
    await this.#initialize();
    let profile = this.storage.profile.get();
    if (email === null) {
      delete profile.commitEmail;
    } else {
      validateCommitEmail(email);
      profile.commitEmail = email;
    }
    this.storage.profile.put(profile);
  }

  async listModels(kind: ModelKind = "language"): Promise<AiChatAuthorInfo[]> {
    await this.#initialize();
    return this.#listModels(await getGatewayModels(this.env), kind);
  }

  #listModels(models: GatewayModels | null, kind: ModelKind): AiChatAuthorInfo[] {
    if (localSubscription(this.env)) {
      return subscriptionModelIds.map(id => localSubscriptionModel(kind === "language" ? id : `decision-${id}`).profile);
    }
    let result: AiChatAuthorInfo[] = [];

    // When AI Gateway mode is active, include the gateway models the deployment offers.
    if (models) {
      result.push(...models.list(kind));
    }

    // Also include user-configured models, where users may add their own, skipping any that a
    // gateway model shadows, whatever its mode (see #resolveModel()).
    if (models && !models.userModels) return result;
    for (let model of this.storage.aiModels.list()) {
      if (!models?.get(model.profile.id) &&
          modelKind(model.config.provider, model.config.model) === kind) {
        result.push(model.profile);
      }
    }
    return result;
  }

  async addModel(profile: AiChatAuthorInfo, config: RedactedAiModelConfig,
                 copySecretsFrom?: string): Promise<void> {
    await this.#initialize();
    let models = await getGatewayModels(this.env);
    models?.refuseUserModel();
    let source: AiModelConfig | undefined;
    if (copySecretsFrom !== undefined) {
      source = this.#getHandAddedModel(copySecretsFrom, models).config;
    }
    // A gateway model, whatever its mode, would shadow the new model and leave it unreachable.
    if (this.storage.aiModels.get(profile.id) || models?.get(profile.id)) {
      throw new Error(`A model with ID "${profile.id}" already exists.`);
    }
    this.#putModel(profile, resolveWithheldSecrets(config, source), models);
  }

  async getModelConfig(id: string): Promise<{profile: AiChatAuthorInfo, config: RedactedAiModelConfig}> {
    await this.#initialize();
    let {profile, config} = this.#getHandAddedModel(id, await getGatewayModels(this.env));
    return {profile, config: redactModelConfig(config)};
  }

  async updateModel(profile: AiChatAuthorInfo, config: RedactedAiModelConfig): Promise<void> {
    await this.#initialize();
    let models = await getGatewayModels(this.env);
    models?.refuseUserModel();
    let stored = this.#getHandAddedModel(profile.id, models).config;
    if (config.provider !== stored.provider || config.model !== stored.model) {
      throw new Error("A model's provider and model ID can't be changed.");
    }
    this.#putModel(profile, resolveWithheldSecrets(config, stored), models);
  }

  /** The stored record of a model the user added, throwing for AI Gateway models. */
  #getHandAddedModel(id: string, models: GatewayModels | null): UserAiModelRecord {
    let record = this.storage.aiModels.get(id);
    // A stored model sharing a gateway model's ID is shadowed by it (see listModels()).
    if (!record || models?.get(id)) {
      throw new Error(`No such hand-added model: ${id}`);
    }
    return record;
  }

  #putModel(profile: AiChatAuthorInfo, config: AiModelConfig, models: GatewayModels | null) {
    if (models && !models.addableProviders.includes(config.provider)) {
      throw new Error(`Provider "${config.provider}" is not available in AI Gateway mode.`);
    }
    if (config.provider === "cloudflare-auto-router") {
      throw new Error("The Auto Router model runs only through an AI Gateway.");
    }
    for (let limit of [config.contextWindow, config.outputLimit]) {
      if (limit !== undefined && !(Number.isSafeInteger(limit) && limit > 0)) {
        throw new Error("Token limits must be positive integers.");
      }
    }

    // capnweb-validate lets through properties that RedactedAiModelConfig omits, and these are a
    // deployment's to set on its own models.
    let {reasoning, compactionInputBudget, behavesLike, capabilities, ...own} = config;

    profile.type = "agent";
    this.storage.aiModels.put({profile, config: own});
  }

  async deleteModel(id: string): Promise<void> {
    await this.#initialize();
    // In AI Gateway mode, don't allow deleting the gateway's own models, whatever their mode.
    let model = (await getGatewayModels(this.env))?.get(id);
    if (model) throw new Error(`Cannot delete built-in model "${model.name}".`);

    this.storage.aiModels.delete(id);
  }

  async setQuickModel(id: string | null): Promise<void> {
    await this.#initialize();
    if (id !== null && isCloudflareLimitsEnabled(this.env)) {
      throw new Error("Quick tasks run on the deployment's own model while it applies " +
          "Cloudflare usage limits.");
    }
    this.storage.quickModel.put(id);
  }

  async getQuickModel(): Promise<null | string> {
    await this.#initialize();
    return this.#chosenQuickModel(await getGatewayModels(this.env))?.profile.id ?? null;
  }

  // The quick model the user chose, while it resolves. A gateway model is not stored here, so
  // the choice is looked up the way a chat's model is. Quick tasks are counted against no usage
  // limit, so a deployment that applies Cloudflare limits keeps them on its own quick model.
  #chosenQuickModel(models: GatewayModels | null): UserAiModelRecord | undefined {
    let id = this.storage.quickModel.get();
    if (localSubscription(this.env)) return localSubscriptionModel(id ?? "claude");
    if (!id || isCloudflareLimitsEnabled(this.env)) return undefined;
    return this.#resolveModel(id, models);
  }

  async getPreferredModel(): Promise<string | null> {
    await this.#initialize();
    return this.storage.preferredModel.get();
  }

  async setPreferredModel(id: string | null): Promise<void> {
    await this.#initialize();
    if (id !== null) {
      // Any model that resolves is accepted, hidden ones included (see getExternalMessageChatContext()).
      if (!this.#resolveModel(id, await getGatewayModels(this.env))) {
        throw new Error(`No such model: ${id}`);
      }
    }
    this.storage.preferredModel.put(id);
  }

  async isOnboardingCompleted(): Promise<boolean> {
    await this.#initialize();
    return this.storage.onboardingCompleted.get();
  }

  async completeOnboarding(): Promise<void> {
    await this.#initialize();
    this.storage.onboardingCompleted.put(true);
  }

  // ---------------------------------------------------------------------------------------------
  // Cloudflare account connection (optional top-up flow).
  // ---------------------------------------------------------------------------------------------

  /**
   * Return the connected Cloudflare *gatekeeper* account stub, if any. The AI Gateway billing flow
   * narrows it to CloudflareGatekeeperUser to obtain a usable access token. Null if the user hasn't
   * connected (or signed in with) Cloudflare.
   */
  async getCloudflareGatekeeperAccount(): Promise<Fetcher<CloudflareGatekeeperUser> | null> {
    await this.#initialize();
    let nextAccountId = this.storage.nextAccountId.get();
    for (let id = 0; id < nextAccountId; id++) {
      let rec: ConnectedAccountRecord | undefined;
      try { rec = this.storage.connectedAccounts.get(id); } catch { continue; }
      if (rec && rec.vendorId === CLOUDFLARE_VENDOR_ID) {
        return rec.account as unknown as Fetcher<CloudflareGatekeeperUser>;
      }
    }
    return null;
  }

  /** The AI Gateway billing state (selected account + cached balance), or null if unset. */
  async getCloudflareBilling(): Promise<CloudflareBilling | null> {
    await this.#initialize();
    return this.storage.cloudflareBilling.get();
  }

  /** Update the cached credit balance for the billed account. */
  async updateCloudflareCredits(creditsRemaining: number | null): Promise<void> {
    await this.#initialize();
    let record = this.storage.cloudflareBilling.get() ?? {};
    record.creditsRemaining = creditsRemaining;
    record.creditsUpdatedAt = Date.now();
    this.storage.cloudflareBilling.put(record);
  }

  /**
   * Persist which Cloudflare account to bill. Clears the cached credit balance (it belonged to the
   * old account).
   */
  async setCloudflareAccountSelection(accountId: string, accountName?: string): Promise<void> {
    await this.#initialize();
    let record = this.storage.cloudflareBilling.get() ?? {};
    record.accountId = accountId;
    record.accountName = accountName;
    record.creditsRemaining = undefined;
    record.creditsUpdatedAt = undefined;
    this.storage.cloudflareBilling.put(record);
  }

  // ---------------------------------------------------------------------------------------------
  // Free-tier daily LLM-call counter (folded in from the former standalone RateLimitDO). Only used
  // when ENABLE_CLOUDFLARE_LIMITS is on. Single-threaded DO execution makes the read-modify-write
  // race-free; the window resets at UTC midnight when the stored day no longer matches.
  // ---------------------------------------------------------------------------------------------

  #dailyUsed(day: string): number {
    let record = this.storage.dailyLlmCount.get();
    return record && record.day === day ? record.count : 0;
  }

  /** Read the current daily quota state without counting a call. */
  async checkDailyLlmCount(limit: number): Promise<DailyQuotaResult> {
    await this.#initialize();
    let day = utcDayKey();
    let used = this.#dailyUsed(day);
    return { withinLimits: used < limit, remaining: Math.max(0, limit - used), limit, used,
             resetAt: nextUtcMidnightIso() };
  }

  /**
   * Atomically check the daily limit and, if within it, count one call. `withinLimits` is the
   * pre-count decision; `used`/`remaining` reflect the state AFTER counting. No-ops once exhausted,
   * so a blocked request never counts.
   */
  async consumeDailyLlmCall(limit: number): Promise<DailyQuotaResult> {
    await this.#initialize();
    let day = utcDayKey();
    let used = this.#dailyUsed(day);
    if (used >= limit) {
      return { withinLimits: false, remaining: 0, limit, used, resetAt: nextUtcMidnightIso() };
    }
    let newUsed = used + 1;
    this.storage.dailyLlmCount.put({ day, count: newUsed });
    return { withinLimits: true, remaining: Math.max(0, limit - newUsed), limit, used: newUsed,
             resetAt: nextUtcMidnightIso() };
  }

  /** DO NOT MAKE PUBLIC -- returns API keys. Pure read: call sites replay it across DO resets
   * via retryOnDoReset, so it must stay free of writes and side effects. */
  async getChatContext(modelId: string | null): Promise<UserChatContext> {
    await this.#initialize();
    return this.#getChatContext(modelId, await getGatewayModels(this.env));
  }

  #getChatContext(modelId: string | null, models: GatewayModels | null): UserChatContext {
    let result: UserChatContext = {
      profile: this.storage.profile.get()
    };
    if (modelId) {
      result.aiModel = this.#resolveModel(modelId, models);
      if (!result.aiModel) {
        models?.refuseDisabled(modelId);
        // No gateway model has the ID, so a stored model with it is one the deployment keeps
        // users from running.
        let stored = this.storage.aiModels.get(modelId);
        if (stored) models?.refuseUserModel(stored.profile.name);
        throw new Error(`No such model: ${modelId}`);
      }
    }

    // Resolve the quick model (used for lightweight tasks like title generation): the user's
    // choice where it may be used (see #chosenQuickModel), else in AI Gateway mode the
    // deployment's own.
    result.quickModel = this.#chosenQuickModel(models)?.config ??
        models?.gateway.getQuickModelConfig();
    return result;
  }

  async getExternalMessageChatContext(existingChatModelId: string | null): Promise<UserChatContext> {
    await this.#initialize();
    // An existing chat keeps its model while it still resolves, even once no longer offered. A new
    // conversation takes the user's preferred model only while it is still offered, as the web
    // composer does with its stored choice, and otherwise the first available model.
    let models = await getGatewayModels(this.env);
    let selectedModelId = existingChatModelId;
    if (selectedModelId === null || !this.#resolveModel(selectedModelId, models)) {
      let offered = this.#listModels(models, "language");
      let preferredModel = this.storage.preferredModel.get();
      selectedModelId = (offered.find(model => model.id === preferredModel) ?? offered[0])?.id ?? null;
    }

    return this.#getChatContext(selectedModelId, models);
  }

  /**
   * Resolve a model ID the way chats do: a gateway model shadows a stored model with the same ID
   * whatever its mode, so a disabled one resolves to nothing rather than to the stored model. No
   * stored model resolves on a gateway deployment whose users may not add their own.
   */
  #resolveModel(id: string, models: GatewayModels | null): UserAiModelRecord | undefined {
    if (localSubscription(this.env)) return localSubscriptionModel(id);
    if (models?.get(id)) return models.resolve(id);
    return models && !models.userModels ? undefined : this.storage.aiModels.get(id);
  }

  async listWorkspaces(): Promise<WorkspaceMetadataWithTimestamps[]> {
    await this.#initialize();
    let result: WorkspaceMetadataWithTimestamps[] = [];
    for (let workspace of this.storage.gadgets.list()) {
      if (isFullyCreated(workspace)) {
        result.push(workspace);
      }
    }
    return result;
  }

  async updateTitle(workspaceId: string, title: string) {
    await this.#initialize();
    let record = this.storage.gadgets.get(workspaceId);
    if (!record) {
      throw new Error("No such workspace belonging to user.");
    }
    record.title = title;
    this.storage.gadgets.put(record);
  }

  /** Records the InferLab Space the Overseer now holds for this workspace; null is none. */
  async updateSpace(workspaceId: string, spaceId: string | null) {
    await this.#initialize();
    let record = this.storage.gadgets.get(workspaceId);
    if (!record) {
      throw new Error("No such workspace belonging to user.");
    }
    record.spaceId = spaceId;
    this.storage.gadgets.put(record);
  }

  async updatePinned(workspaceId: string, pinned: boolean) {
    await this.#initialize();
    let record = this.storage.gadgets.get(workspaceId);
    if (!record) {
      throw new Error("No such workspace belonging to user.");
    }
    record.pinned = pinned;
    this.storage.gadgets.put(record);
  }

  async getWorkspace(id: string): Promise<WorkspaceMetadata | null> {
    await this.#initialize();
    return this.storage.gadgets.get(id) || null;
  }

  async newWorkspace(id: string, title: string, spaceId: string | null = null): Promise<void> {
    await this.#initialize();
    let created = new Date();
    this.storage.gadgets.put({id, title, created, spaceId});
  }

  async ensureWorkspaceRegistered(id: string, title: string): Promise<void> {
    await this.#initialize();
    if (this.storage.gadgets.get(id)) return;
    await this.newWorkspace(id, title);
  }

  async setWorkspaceLastActive(id: string, time: Date, totalCost: number | undefined): Promise<void> {
    await this.#initialize();
    let workspace = this.storage.gadgets.get(id);
    if (workspace) {
      workspace.lastActive = time;
      if (totalCost) {
        workspace.totalCost = totalCost;
      }
      this.storage.gadgets.put(workspace);
    }
  }

  async deleteWorkspace(id: string): Promise<void> {
    await this.#initialize();
    this.storage.gadgets.delete(id);
    this.storage.outputs.byWorkspace.delete(id);
    this.#forgetUnreadWorkspace(id);
    this.#forgetAttentionWorkspace(id);
  }

  /**
   * Replace the set of outputs recorded for one workspace. Called by that workspace's Overseer
   * whenever its gadget registry changes and whenever it is opened.
   *
   * A workspace the user no longer tracks (deleted, or a shared one they dismissed) has its
   * entries dropped.
   */
  async syncWorkspaceOutputs(workspaceId: string, entries: WorkspaceOutputEntry[]): Promise<void> {
    await this.#initialize();
    this.storage.outputs.byWorkspace.delete(workspaceId);
    if (!this.storage.gadgets.get(workspaceId)) return;
    for (let entry of entries) {
      this.storage.outputs.put({...entry, workspaceId});
    }
  }

  async listOutputs(): Promise<ListOutputsResult> {
    await this.#initialize();
    let catchingUp = await this.#backfillOutputs();
    return {outputs: this.#readOutputs(), catchingUp};
  }

  // Ask the user's pre-existing workspaces to populate the outputs index, once. Workspaces push as
  // they change and when opened, so only those predating the index need this.
  //
  // Sweeps one bounded page and reports whether more remains, rather than sweeping everything: a
  // first Outputs load must not wait on every workspace the user has ever created. The caller
  // drains the rest, so the list fills in while the page is open.
  async #backfillOutputs(): Promise<boolean> {
    if (this.storage.outputsBackfilled.get()) return false;

    let startAfter = this.storage.outputsBackfillCursor.get() || undefined;
    let cursor = startAfter ?? "";
    let targets: string[] = [];
    let examined = 0;
    for (let gadget of this.storage.gadgets.list({startAfter, limit: OUTPUTS_BACKFILL_PAGE})) {
      ++examined;
      cursor = gadget.id;
      // A shared workspace is mirrored on open, not swept; a half-created one has nothing yet.
      if (!gadget.owner && isFullyCreated(gadget)) targets.push(gadget.id);
    }
    let done = examined < OUTPUTS_BACKFILL_PAGE;

    let ownerId = this.ctx.id.toString();
    let overseers = this.ctx.exports.OverseerDurableObject;
    let results = await Promise.allSettled(targets.map(id =>
        overseers.get(overseers.idFromString(id)).getOutputsForOwnerBackfill(ownerId)));

    let failureCount = 0;
    let firstError: unknown;
    for (let [index, result] of results.entries()) {
      if (result.status === "fulfilled") {
        if (result.value) await this.syncWorkspaceOutputs(targets[index], result.value);
      } else {
        if (failureCount === 0) firstError = result.reason;
        ++failureCount;
      }
    }

    if (failureCount > 0) {
      logger.warn("failed to backfill outputs for some workspaces", {
        event: "outputs.backfill.partial",
        failureCount,
        error: firstError,
      });
    }

    // Advance past workspaces that failed, rather than retrying them. The index is self-healing,
    // so one missed here reappears the moment it is touched, whereas holding the cursor lets a
    // single unwakeable workspace stall the sweep forever.
    if (done) {
      this.storage.outputsBackfilled.put(true);
    } else {
      this.storage.outputsBackfillCursor.put(cursor);
    }

    // A page where everything failed looks systemic, so stop draining and let the next visit pick
    // up from the next page: draining on would be a burst of doomed calls during an outage.
    if (failureCount > 0 && failureCount === targets.length) return false;
    return !done;
  }

  #readOutputs(): OutputSummary[] {
    let result: OutputSummary[] = [];
    for (let output of this.storage.outputs.list()) {
      let workspace = this.storage.gadgets.get(output.workspaceId);
      if (!workspace || !isFullyCreated(workspace)) continue;
      result.push({
        workspaceId: output.workspaceId,
        workpieceId: output.workpieceId,
        ...(output.output ? {output: output.output} : {}),
        title: output.title,
        workspaceTitle: workspace.title,
        created: output.created,
        lastActive: workspace.lastActive,
        ...(workspace.owner ? {owner: workspace.owner} : {}),
        ...(workspace.role ? {role: workspace.role} : {}),
      });
    }
    result.sort((a, b) => b.lastActive.getTime() - a.lastActive.getTime());
    return result;
  }

  // --- Blueprint methods (called by Overseer during propagation) ---

  async updateBlueprint(id: string, metadata: BlueprintMetadata, gadgetId: string, publication?: number): Promise<boolean> {
    await this.#initialize();
    this.#assertBlueprintNotDeleting(id);
    if (publication === undefined) this.beginDiscoveryPublication(id, gadgetId, false);
    else {
      const current = this.storage.discoveryPublications.get(id);
      if (current?.workspaceId !== gadgetId || current.generation !== publication ||
          this.storage.discoveryDeletedWorkspaces.get(gadgetId)) throw new Error("Publication superseded.");
    }
    this.#recordDiscoveryBlueprintPublication(id);
    let existing = this.storage.blueprints.get(id);
    // Preserve the featured bit across metadata-only/code updates.
    let featured = existing?.featured === true;
    this.storage.blueprints.put({id, metadata, gadgetId, featured});
    return featured;
  }

  async importBlueprint(id: string, metadata: BlueprintMetadata): Promise<void> {
    await this.#initialize();
    this.#assertBlueprintNotDeleting(id);
    this.#invalidateDiscoveryPublication(id);
    this.#recordDiscoveryBlueprintPublication(id);
    this.storage.libraryBlueprints.put({
      id,
      metadata,
      addedAt: new Date(),
      uploaded: true,
    });
  }

  async deleteBlueprint(id: string, publication?: number): Promise<void> {
    await this.#initialize();
    this.#assertBlueprintNotDeleting(id);
    if (publication !== undefined && this.storage.discoveryPublications.get(id)?.generation !== publication)
      throw new Error("Publication superseded.");
    this.#retireDiscoveryBlueprint(id);
    this.storage.blueprints.delete(id);
    this.storage.pinnedBlueprints.put(
      this.storage.pinnedBlueprints.get().filter(existing => existing !== id));
  }

  async isBlueprintPinned(id: string): Promise<boolean> {
    await this.#initialize();
    return this.storage.pinnedBlueprints.get().includes(id);
  }

  async setBlueprintPinned(id: string, pinned: boolean): Promise<void> {
    await this.#initialize();
    if (pinned) this.#assertBlueprintNotDeleting(id);
    let pinnedBlueprints = this.storage.pinnedBlueprints.get().filter(existing => existing !== id);

    if (pinned) {
      if (!this.storage.blueprints.get(id) && !this.storage.libraryBlueprints.get(id)) {
        await this.addBlueprintToLibrary(id);
      }
      pinnedBlueprints.unshift(id);
    }

    this.storage.pinnedBlueprints.put(pinnedBlueprints);
  }

  async addBlueprintToLibrary(id: string): Promise<void> {
    await this.#initialize();
    let kvRecord = await readBlueprintKvRecord(this.env, id);
    if (!kvRecord) {
      throw new Error("Blueprint not found.");
    }

    let existing = this.storage.libraryBlueprints.get(id);
    if (existing) {
      existing.metadata = kvRecord.metadata;
      this.storage.libraryBlueprints.put(existing);
      return;
    }

    this.storage.libraryBlueprints.put({
      id,
      metadata: kvRecord.metadata,
      addedAt: new Date(),
      uploaded: false,
    });
  }

  async removeBlueprintFromLibrary(id: string): Promise<void> {
    await this.#initialize();
    let record = this.storage.libraryBlueprints.get(id);
    if (!record) {
      return;
    }

    if (record.uploaded) {
      await this.deleteOwnedBlueprint(id);
    } else {
      this.storage.libraryBlueprints.delete(id);
      await this.setBlueprintPinned(id, false);
    }
  }

  async isBlueprintInLibrary(id: string): Promise<{ uploaded: boolean } | null> {
    await this.#initialize();
    const record = this.storage.libraryBlueprints.get(id);
    if (!record) return null;
    return { uploaded: record.uploaded };
  }

  async deleteOwnedBlueprint(id: string): Promise<void> {
    await this.#initialize();
    if (isReservedBlueprintKey(id)) {
      throw new Error("Blueprint not found.");
    }

    const running = this.#blueprintDeletions.get(id);
    if (running) return running;
    const deletion = this.#deleteOwnedBlueprint(id).finally(() => this.#blueprintDeletions.delete(id));
    this.#blueprintDeletions.set(id, deletion);
    return deletion;
  }

  #blueprintDeletions = new Map<string, Promise<void>>();

  #assertBlueprintNotDeleting(id: string): void {
    if (this.storage.blueprintDeletions.get(id)?.state === "pending")
      throw new Error("Blueprint deletion in progress. Retry deletion to finish cleanup.");
  }

  async #deleteOwnedBlueprint(id: string): Promise<void> {
    const publishedRecord = this.storage.blueprints.get(id);
    let libraryRecord = this.storage.libraryBlueprints.get(id);
    let uploadedRecord = libraryRecord?.uploaded ? libraryRecord : undefined;
    let deletion = this.storage.blueprintDeletions.get(id);
    if (deletion?.state === "complete" && !publishedRecord && !uploadedRecord) return;
    if (deletion?.state !== "pending") {
      const publication = this.storage.discoveryPublications.get(id);
      deletion = {id, state: "pending", workspaceId: publishedRecord?.gadgetId ?? publication?.workspaceId,
        owned: !!(publishedRecord || uploadedRecord || publication), uploaded: !!uploadedRecord,
        featured: publishedRecord?.featured === true};
      this.storage.blueprintDeletions.put(deletion);
      if (deletion.owned) this.#retireDiscoveryBlueprint(id);
    }
    // New source writers are refused at their owner begin gate. Drain writers that already
    // passed it (including prefix-wide source deletion) before starting any owner cleanup.
    if (deletion.workspaceId) await this.ctx.exports.OverseerDurableObject.get(
      this.ctx.exports.OverseerDurableObject.idFromString(deletion.workspaceId)).drainBlueprintTransition(id);
    let kvRecord = await readBlueprintKvRecord(this.env, id);

    if (!deletion.owned && !kvRecord) {
      this.storage.blueprintDeletions.put({...deletion, state: "complete"});
      throw new Error("Blueprint not found.");
    }

    if (kvRecord) {
      if (kvRecord.ownerId !== this.ctx.id.toString()) {
        throw new Error("You don't own this blueprint.");
      }
      deletion = {...deletion, owned: true};
      this.storage.blueprintDeletions.put(deletion);
    }
    if (deletion.owned) {
      // Delete all R2 objects with the blueprint ID prefix.
      await deleteBlueprintContent(this.env, id);
      await this.env.BLUEPRINT_CONTENT.delete(`${BLUEPRINT_SCREENSHOT_R2_PREFIX}${id}`);

      // Delete from KV.
      await this.env.BLUEPRINTS.delete(id);
    }

    if (deletion.featured) {
      await this.adminSettings.getByName("").deleteFeaturedBlueprint(id);
    }

    this.storage.blueprints.delete(id);
    if (deletion.uploaded) {
      this.storage.libraryBlueprints.delete(id);
    }
    this.storage.pinnedBlueprints.put(this.storage.pinnedBlueprints.get().filter(existing => existing !== id));
    // No cleanup awaits may follow release of this fence. Failure/reset leaves it pending.
    this.storage.blueprintDeletions.put({...deletion, state: "complete"});
  }

  async isBlueprintFeatured(id: string): Promise<boolean | null> {
    await this.#initialize();
    let record = this.storage.blueprints.get(id);
    if (!record) {
      return null;
    }

    return record.featured === true;
  }

  async setBlueprintFeatured(id: string, featured: boolean): Promise<void> {
    await this.#initialize();
    this.#assertBlueprintNotDeleting(id);
    let record = this.storage.blueprints.get(id);
    if (!record) {
      throw new Error("No such blueprint.");
    }

    record.featured = featured;
    this.storage.blueprints.put(record);
  }

  async getBlueprint(id: string): Promise<BlueprintUserSummary | null> {
    await this.#initialize();
    let record = this.storage.blueprints.get(id);
    return record ? this.blueprintSummary(record, new Set(this.storage.pinnedBlueprints.get())) : null;
  }

  async listBlueprints(): Promise<BlueprintUserSummary[]> {
    await this.#initialize();
    let result: BlueprintUserSummary[] = [];
    let pinnedBlueprintIds = new Set(this.storage.pinnedBlueprints.get());
    for (let record of this.storage.blueprints.list()) {
      result.push(this.blueprintSummary(record, pinnedBlueprintIds));
    }
    result.sort((a, b) => b.lastUpdated.valueOf() - a.lastUpdated.valueOf());
    return result;
  }

  private blueprintSummary(record: BlueprintUserRecord, pinnedBlueprintIds: Set<string>): BlueprintUserSummary {
    return {
      id: record.id,
      title: record.metadata.title,
      description: record.metadata.description,
      source: this.blueprintSource(record),
      version: record.metadata.version,
      lastUpdated: record.metadata.lastUpdated,
      pinned: pinnedBlueprintIds.has(record.id) || undefined,
    };
  }

  // A blueprint with no `gadgetId` was added to the library rather than published from one of this
  // user's workspaces; one whose workspace is no longer registered here was published from a
  // workspace that has since been deleted.
  private blueprintSource(record: BlueprintUserRecord): BlueprintSource {
    if (!record.gadgetId) return { type: "imported" };
    let workspace = this.storage.gadgets.get(record.gadgetId);
    if (!workspace) return { type: "deletedWorkspace" };
    return { type: "workspace", workspaceId: record.gadgetId, workspaceTitle: workspace.title };
  }

  async listLibraryBlueprints(): Promise<BlueprintLibrarySummary[]> {
    await this.#initialize();
    let result: BlueprintLibrarySummary[] = [];
    let pinnedBlueprintIds = new Set(this.storage.pinnedBlueprints.get());
    for (let record of this.storage.libraryBlueprints.list()) {
      result.push({
        id: record.id,
        metadata: record.metadata,
        addedAt: record.addedAt,
        uploaded: record.uploaded,
        pinned: pinnedBlueprintIds.has(record.id) || undefined,
      });
    }
    result.sort((a, b) => b.addedAt.valueOf() - a.addedAt.valueOf());
    return result;
  }

  async listGatekeeperVendors(filter: GatekeeperVendorFilter = {})
      : Promise<GatekeeperVendorInfo[]> {
    await this.#initialize();
    let options = {
      userId: this.storage.profile.get().id
    };

    // Admin-disabled resources/gatekeepers are filtered out here, which also covers the agent (the
    // Overseer's connectable-vendor/resource list is sourced from this method).
    let config = await readAdminConfig(this.env);
    let disabledGatekeeperSet = new Set(config.disabledGatekeepers);

    let promises: Promise<GatekeeperVendorInfo | null>[] = [];

    for (let [id, vendor] of this.vendors) {
      if (disabledGatekeeperSet.has(id)) {
        continue;  // Whole gatekeeper disabled by admin.
      }
      promises.push((async () => {
        if (filter && !(await checkGatekeeperVendorFilter(vendor, id, filter))) {
          return null;
        }

        try {
          let [description, supportedResources] = await Promise.all([
            vendor.describe(),
            vendor.getSupportedResources(options),
          ]);
          let enabledResources =
              filterEnabledResources(config, id, supportedResources)
                  .filter(resource => resource.connectable !== false || resource.creatable);
          if (enabledResources.length === 0) {
            // No admin-enabled resource offers connection or creation — hide the vendor.
            return null;
          }

          return {id, description, supportedResources: enabledResources};
        } catch (err) {
          logger.warn("failed to load gatekeeper vendor", {
            event: "gatekeeper.vendor.load.failed", vendorId: id, error: err,
          });
          return unavailableGatekeeperVendorInfo(id);
        }
      })());
    }

    return (await Promise.all(promises)).filter(value => value !== null);
  }

  async connectAccount(vendorId: string, resourceUrlPatterns?: string[]): Promise<ConnectFlowStart> {
    await this.#initialize();
    let vendor = this.vendors.get(vendorId);
    if (!vendor) {
      throw new Error("No such service: " + vendorId);
    }
    if ((await readAdminConfig(this.env)).disabledGatekeepers.includes(vendorId.toLowerCase())) {
      throw new Error(`The "${vendorId}" gatekeeper is disabled on this deployment.`);
    }

    let accountId = this.storage.nextAccountId.get();
    this.storage.nextAccountId.put(accountId + 1);

    let props = {
      userId: this.ctx.id.toString(),
      accountId,
      vendorId,
    };

    let callback = this.ctx.exports.GatekeeperConnectCallbackImpl({props});

    let {url} = await vendor.connectAccount(callback, {resourceUrlPatterns});
    let nonce = await this.openConnectFlow(accountId);
    logger.info("account connect started", {
      event: "account.connect.started", vendorId, accountId,
    });
    return { url, nonce };
  }

  // Iterate every connected-account record, skipping any that fails to load. A record can fail to
  // deserialize when its account stub points at a gatekeeper Worker that's no longer bound in this
  // deployment (workerd throws "Stub refers to a service that doesn't exist"). Skipping it keeps one
  // stale account from breaking listing, provisioning, and opt-in for all the others — the same
  // resilience subscribeConnectedAccounts relies on (it iterates through this).
  *#connectedAccountRecords(): Generator<ConnectedAccountRecord> {
    let nextAccountId = this.storage.nextAccountId.get();
    for (let id = 0; id < nextAccountId; id++) {
      let rec: ConnectedAccountRecord | undefined;
      try {
        rec = this.storage.connectedAccounts.get(id);
      } catch (err) {
        logger.warn("skipping connected account: failed to load", {
          event: "connected.account.load.skipped", accountId: id, error: err,
        });
        continue;
      }
      if (rec) yield rec;
    }
  }

  // Whether this user already has a connected account for the given vendor.
  #hasAccountForVendor(vendorId: string): boolean {
    for (let rec of this.#connectedAccountRecords()) {
      if (rec.vendorId === vendorId) return true;
    }
    return false;
  }

  // Resolve every bound vendor that auto-provisions an account (VendorDescription.autoProvisionsAccount),
  // describing them in parallel and dropping any whose describe() fails. Shared discovery step for both
  // listing and auto-provisioning ambient gatekeepers; callers apply their own admin-mode filter.
  async #ambientVendors():
      Promise<Array<{vendorId: string, vendor: Service<GatekeeperVendor>, description: VendorDescription}>> {
    let described = await Promise.all([...this.vendors].map(async ([vendorId, vendor]) => {
      try {
        let description = await vendor.describe();
        return description.autoProvisionsAccount ? {vendorId, vendor, description} : null;
      } catch (err) {
        logger.warn("failed to describe vendor", {
          event: "vendor.describe.failed", vendorId, error: err,
        });
        return null;
      }
    }));
    return described.filter(v => v !== null);
  }

  /**
   * The ambient gatekeepers the user can opt into now: mode "optional" and not yet added. Backs the
   * Connectors "Available" section. ("enabled" ones are already provisioned; "disabled" ones aren't
   * offered.)
   */
  async listAddableGatekeepers(): Promise<GatekeeperVendorInfo[]> {
    await this.#initialize();
    let config = await readAdminConfig(this.env);
    return (await this.#ambientVendors())
        .filter(({vendorId}) =>
            ambientGatekeeperMode(config, vendorId) === "optional" && !this.#hasAccountForVendor(vendorId))
        // Same shape as listGatekeeperVendors; ambient gatekeepers expose no resources.
        .map(({vendorId, description}) => ({id: vendorId, description, supportedResources: []}));
  }

  // Per-vendor dedup of concurrent provisionAmbientAccount() calls — same DO-input-gate race as
  // #ensureAccountsPromise (see its comment below), e.g. a double-click on "Add". Cleared on completion.
  #provisionPromises = new Map<string, Promise<void>>();

  /**
   * Opt into an ambient gatekeeper on demand: mint its connected account for this user (no OAuth).
   * Only when the vendor's mode isn't "disabled" and the user has no account yet. Idempotent.
   */
  async provisionAmbientAccount(vendorId: string): Promise<void> {
    await this.#initialize();
    vendorId = vendorId.toLowerCase();
    let inFlight = this.#provisionPromises.get(vendorId);
    if (inFlight) return inFlight;
    let promise = this.#provisionAmbientAccount(vendorId)
        .finally(() => { this.#provisionPromises.delete(vendorId); });
    this.#provisionPromises.set(vendorId, promise);
    return promise;
  }

  async #provisionAmbientAccount(vendorId: string): Promise<void> {
    let vendor = this.vendors.get(vendorId);
    if (!vendor) throw new Error("No such service: " + vendorId);

    if (ambientGatekeeperMode(await readAdminConfig(this.env), vendorId) === "disabled") {
      throw new Error(`The "${vendorId}" gatekeeper is disabled on this deployment.`);
    }

    let description = await vendor.describe();
    if (!description.autoProvisionsAccount) {
      throw new Error(`The "${vendorId}" gatekeeper can't be added this way.`);
    }

    if (this.#hasAccountForVendor(vendorId)) return;  // already added

    await this.#createAutoProvisionedAccount(vendorId, vendor);
  }

  // Mint a vendor's connected account with no OAuth flow and persist it as auto-provisioned. The
  // caller must have already confirmed the vendor sets autoProvisionsAccount (so createAccount is
  // present) and that the user has no account for it yet.
  async #createAutoProvisionedAccount(vendorId: string, vendor: Service<GatekeeperVendor>): Promise<void> {
    let account = await (vendor as unknown as AccountCreatorStub).createAccount();
    // Resolve the description before allocating the id, so a describe() failure doesn't burn a slot.
    let description = await account.describe();
    let accountId = this.storage.nextAccountId.get();
    this.storage.nextAccountId.put(accountId + 1);
    this.storage.connectedAccounts.put({
      id: accountId,
      account,
      description,
      vendorId,
      autoProvisioned: true,
    });
  }

  // Dedup concurrent #ensureAutoProvisionedAccounts() calls. The provisioning loop awaits cross-worker
  // RPCs (describe/createAccount), which releases the DO input gate; without this, two overlapping
  // calls (e.g. the nav listing apps while a gadget opens) could both see "not provisioned" and
  // create duplicate accounts. Cleared on completion so a later call re-checks (e.g. for a gatekeeper
  // bound after this DO started).
  #ensureAccountsPromise?: Promise<void>;

  // Ensure an auto-provisioned connected account exists for every bound vendor that requests it
  // (VendorDescription.autoProvisionsAccount) and is permitted by the provisioning policy. Idempotent
  // and best-effort: a single failing vendor never blocks the others. Creates at most one account per
  // vendor. Deduped via #ensureAccountsPromise (above); callers reach it through listProvidedAccounts.
  #ensureAutoProvisionedAccounts(): Promise<void> {
    return (this.#ensureAccountsPromise ??=
      this.#provisionMissingAccounts().finally(() => { this.#ensureAccountsPromise = undefined; }));
  }

  async #provisionMissingAccounts(): Promise<void> {
    // Which vendors already have an auto-provisioned account?
    let provisioned = new Set<string>();
    for (let rec of this.#connectedAccountRecords()) {
      if (rec.autoProvisioned) provisioned.add(rec.vendorId);
    }

    let config = await readAdminConfig(this.env);
    for (let {vendorId, vendor} of await this.#ambientVendors()) {
      if (provisioned.has(vendorId)) continue;
      // Only "enabled" (forced) vendors are auto-provisioned for everyone. "optional" vendors are
      // added on demand by the user (provisionAmbientAccount); "disabled" ones never.
      if (!shouldAutoProvisionAccount(config, vendorId)) continue;

      try {
        await this.#createAutoProvisionedAccount(vendorId, vendor);
      } catch (err) {
        logger.error("failed to auto-provision account", {
          event: "account.auto.provision.failed", vendorId, error: err,
        });
      }
    }
  }

  /**
   * Ensure the user's auto-provisioned accounts exist (idempotent; see #ensureAutoProvisionedAccounts),
   * then list those that declare an agent singleton and/or a management UI. Folding the ensure in lets
   * callers (gadget open, app nav) provision and read the accounts back in a single round trip to this
   * DO. Callers filter on `description.singleton` (ambient capsules / catalog) or
   * `description.providesUi` (management-UI listing).
   */
  async listProvidedAccounts(): Promise<ProvidedAccountInfo[]> {
    await this.#initialize();
    await this.#ensureAutoProvisionedAccounts();
    let config = await readAdminConfig(this.env);
    let result: ProvidedAccountInfo[] = [];
    for (let rec of this.#connectedAccountRecords()) {
      if (!rec.description.singleton && !rec.description.providesUi) continue;
      // A "disabled" ambient gatekeeper's account stays dormant: don't surface its singleton capsule
      // or management UI. (Its data is preserved, so re-enabling restores it.)
      if (rec.autoProvisioned && ambientGatekeeperMode(config, rec.vendorId) === "disabled") continue;
      result.push({ accountId: rec.id, vendorId: rec.vendorId, description: rec.description });
    }
    return result;
  }

  /**
   * Get the gatekeeper class implementing a singleton account's agent session. The overseer installs
   * this gatekeeper into the owner's gadgets (as a Facet) like any other gatekeeper, so the session
   * and catalog run gadget-side in the gatekeeper's own worker — no further round-trips through this
   * DO. The account capability stays encapsulated here; only the class reference crosses out.
   */
  async getSingletonGatekeeperClass(accountId: number)
      : Promise<DurableObjectClass<Gatekeeper<any>> | null> {
    await this.#initialize();
    let record = this.storage.connectedAccounts.get(accountId);
    // Present only when description.singleton is set; gate on that, then call through the derived
    // SingletonAccountStub view (see its definition for why the cast is needed).
    if (!record?.description.singleton) return null;
    return (record.account as unknown as SingletonAccountStub).getSingletonGatekeeperClass();
  }

  /**
   * Open the full-page management UI for an account that declares one. `context.isAdmin` is supplied
   * fresh by the caller so admin-gated features reflect the user's current status.
   */
  async startAccountAppUi(
      accountId: number, options: Pick<AppUiContext, "isAdmin">,
  ): Promise<GatekeeperUiFrame> {
    await this.#initialize();
    let record = this.storage.connectedAccounts.get(accountId);
    if (!record?.description.providesUi) throw new Error("No such app.");
    let userSelectionExchange = this.ctx.exports.GatekeeperUserSelectionExchangeImpl({
      props: { selectorUserId: this.ctx.id.toString(), appAccountId: accountId },
    });
    return (record.account as unknown as SingletonAccountStub)
        .startAppUi({ isAdmin: options.isAdmin, userSelectionExchange });
  }

  // The account record behind one of this user's gatekeeper apps, or undefined
  // if `accountId` is not a UI-providing account the deployment currently
  // offers (the same test listProvidedAccounts applies, since a "disabled"
  // ambient gatekeeper's account stays dormant).
  async #uiAccountRecord(accountId: number): Promise<ConnectedAccountRecord | undefined> {
    let record = this.storage.connectedAccounts.get(accountId);
    if (!record?.description.providesUi) return undefined;
    let config = await readAdminConfig(this.env);
    if (config.disabledGatekeepers.includes(record.vendorId)) return undefined;
    if (record.autoProvisioned) {
      if (ambientGatekeeperMode(config, record.vendorId) === "disabled") return undefined;
    }
    return record;
  }

  /**
   * Mint a single-use ticket for a user selected on behalf of a gatekeeper app,
   * redeemable through that gatekeeper app's exchange capability (see
   * GatekeeperUserSelectionExchangeImpl). Returns null if the selected user is
   * this user or does not exist. Self-selection uses stable DO identity because
   * ctx.id.name may be absent after a cold start through idFromString().
   */
  async createGatekeeperUserSelection(
      appAccountId: number, selectedUserId: string,
  ): Promise<GatekeeperUserSelection | null> {
    await this.#initialize();
    let app = await this.#uiAccountRecord(appAccountId);
    if (!app) throw new Error("No such app.");
    let selectedId = this.ctx.exports.UserDurableObject.idFromName(selectedUserId);
    if (this.ctx.id.equals(selectedId)) return null;
    let selectedProfile = await this.ctx.exports.UserDurableObject.get(selectedId).whoamiIfExists();
    if (!selectedProfile) return null;
    let profile = { displayName: selectedProfile.name };
    let { secret, hash: ticketHash } = await newSecretToken();
    let expiresAt = new Date(Date.now() + GATEKEEPER_USER_SELECTION_LIFETIME_MS);
    this.storage.pendingUserSelections.put({
      ticketHash, appAccountId, vendorId: app.vendorId, selectedUserId, expiresAt,
    });
    await this.#armExpirySweep();
    return { ticket: secret.toHex(), profile };
  }

  /**
   * Redeem a ticket returned from createGatekeeperUserSelection. A ticket can
   * only be redeemed once by the gatekeeper app account that minted it. A
   * ticket minted for a different gatekeeper app account is refused without
   * being spent, so a later valid exchange can still redeem it. Returns all of
   * the selected user's eligible same-vendor accounts. The gatekeeper handles
   * zero or multiple results. A ticket represents a Workshop user, not a
   * connected account, so a 1:1 mapping with a connected account is not
   * guaranteed.
   */
  async redeemGatekeeperUserSelection(
      appAccountId: number, ticket: string,
  ): Promise<RedeemedGatekeeperUserSelection[]> {
    await this.#initialize();
    let ticketHash = await hashPresentedSecret(ticket);
    let record = ticketHash === undefined
        ? undefined : this.storage.pendingUserSelections.get(ticketHash);
    if (!record || record.appAccountId !== appAccountId) {
      throw new Error("This selection has expired. Please select the user again.");
    }
    this.storage.pendingUserSelections.delete(record.ticketHash);
    if (record.expiresAt.getTime() <= Date.now()) {
      throw new Error("This selection has expired. Please select the user again.");
    }
    let app = await this.#uiAccountRecord(appAccountId);
    if (!app || app.vendorId !== record.vendorId) throw new Error("No such app.");
    return this.ctx.exports.UserDurableObject.getByName(record.selectedUserId)
        .selectableGatekeeperUsers(record.vendorId);
  }

  /**
   * Make the account's grant cover the resource types `resourceUrlPatterns` names. Only the
   * gatekeeper knows what it was granted, so it decides: it returns the URL of a consent flow that
   * widens the grant, opened here as a connect flow, or no URL when the grant already covers them.
   */
  async ensureAccountResources(accountId: number, resourceUrlPatterns: string[])
      : Promise<ConnectFlowStart | null> {
    await this.#initialize();
    let record = this.storage.connectedAccounts.get(accountId);
    if (!record) throw new Error("No such account.");
    let { url } = await record.account.ensureResources(resourceUrlPatterns);
    if (url === undefined) {
      // Nothing to grant, yet callers ask for what the account's stored description doesn't list as
      // granted, so that list is out of date. A gatekeeper that renames a resource type's
      // `urlPattern` reads the grants it recorded under the new name, but the description stored
      // here keeps the old one until it is fetched again. Fetch it now, or the UI keeps offering a
      // grant the account already has. Best-effort: null still means nothing needed granting.
      try {
        let description = await record.account.describe();
        let current = this.storage.connectedAccounts.get(accountId);
        if (current) this.storage.connectedAccounts.put({ ...current, description });
      } catch (err) {
        logger.warn("failed to refresh a stale account description", {
          event: "account.describe.refresh.failed", vendorId: record.vendorId, accountId, error: err,
        });
      }
      return null;
    }
    return { url, nonce: await this.openConnectFlow(accountId) };
  }

  async subscribeConnectedAccounts(
      subscriber: RpcStub<ConnectedAccountsSubscriber>, filter?: ConnectedAccountsFilter)
      : Promise<RpcStub<{}>> {
    await this.#initialize();
    if (filter?.includeForcedAutoProvisionedAccounts) await this.#ensureAutoProvisionedAccounts();

    let connectedAccounts = this.storage.connectedAccounts;
    let vendors = this.vendors;

    subscriber = subscriber.dup();  // keep stub after return

    let seenIds = new Set<number>();
    let vendorDescriptions = new Map<string, Promise<VendorDescription>>();

    // Snapshot the admin config once for this subscription. Changes take effect when the client
    // re-subscribes (e.g. on reconnect), matching other deployment config.
    let config = await readAdminConfig(this.env);
    let disabledGatekeeperSet = new Set(config.disabledGatekeepers);

    async function notifyAdd(record: ConnectedAccountRecord) {
      // Ambient (auto-provisioned) accounts only appear in the Connectors list when their vendor is
      // "optional" — i.e. the user opted in and can manage/remove it. "enabled" (forced) accounts have
      // nothing to manage, and "disabled" ones are dormant, so both are hidden.
      // Forced accounts are included when observer verification explicitly requests them.
      if (record.autoProvisioned) {
        let mode = ambientGatekeeperMode(config, record.vendorId);
        if (mode === "disabled" ||
            (mode === "enabled" && !filter?.includeForcedAutoProvisionedAccounts)) {
          return;
        }
      }
      if (disabledGatekeeperSet.has(record.vendorId)) {
        return;  // Whole gatekeeper disabled by admin.
      }
      if (filter && !(await checkGatekeeperVendorFilter(
          record.account, record.vendorId, filter))) {
        return;
      }

      let vendor = vendors.get(record.vendorId);
      if (!vendor) {
        logger.error("no such service for connected account", {
          event: "connected.account.service.missing",
          accountId: record.id, vendorId: record.vendorId,
        });
        return;
      }

      let vendorDescription: VendorDescription;
      try {
        let vendorDescriptionPromise = vendorDescriptions.get(record.vendorId);
        if (!vendorDescriptionPromise) {
          vendorDescriptionPromise = vendor.describe().catch(err => {
            vendorDescriptions.delete(record.vendorId);
            throw err;
          });
          vendorDescriptions.set(record.vendorId, vendorDescriptionPromise);
        }
        vendorDescription = await vendorDescriptionPromise;
      } catch (err) {
        logger.warn("failed to describe connected account", {
          event: "connected.account.describe.failed",
          accountId: record.id, vendorId: record.vendorId, error: err,
        });
        return;
      }

      let supportedResources: SupportedResource[] = [];
      try {
        supportedResources = await record.account.getSupportedResources();
        supportedResources =
            filterEnabledResources(config, record.vendorId, supportedResources);
      } catch (err) {
        logger.warn("failed to get supported resources for connected account", {
          event: "connected.account.supported.resources.failed",
          accountId: record.id, vendorId: record.vendorId, error: err,
        });
      }

      let credentialsValid = areCredentialsValid(record);

      seenIds.add(record.id);
      subscriber.add(record.id, record.description, vendorDescription,
          supportedResources, credentialsValid, record.vendorId).catch(unsubscribe)
    }

    let dbSubscriber = {
      async add(record: ConnectedAccountRecord) {
        await notifyAdd(record);
      },
      async update(oldRecord: ConnectedAccountRecord, newRecord: ConnectedAccountRecord) {
        await notifyAdd(newRecord);
      },
      remove(record: ConnectedAccountRecord): void {
        if (seenIds.has(record.id)) {
          subscriber.remove(record.id);
          seenIds.delete(record.id);
        }
      }
    }

    let unsubscribe = () => {
      connectedAccounts.unsubscribe(dbSubscriber);
      subscriber[Symbol.dispose]();
    };

    // #connectedAccountRecords() skips any record that fails to load, so a single stale account
    // (e.g. one whose gatekeeper Worker is no longer bound) doesn't prevent surfacing the others.
    let promises = [...this.#connectedAccountRecords()].map(record => notifyAdd(record));

    connectedAccounts.subscribe(dbSubscriber);

    await Promise.all(promises);

    subscriber.ready().catch(unsubscribe);

    return new RpcStub<{}>({
      [Symbol.dispose]() {
        unsubscribe();
        subscriber[Symbol.dispose]();
      }
    });
  }

  async disconnectAccount(accountId: number): Promise<void> {
    await this.#initialize();
    let account = this.storage.connectedAccounts.get(accountId);
    if (account) {
      if (account.autoProvisioned) {
        // A forced ("enabled") ambient account can't be removed by the user — the admin controls it.
        if (shouldAutoProvisionAccount(await readAdminConfig(this.env), account.vendorId)) {
          throw new Error("This account is provided automatically and can't be disconnected.");
        }
        // An opt-in ("optional") ambient account: the user added it, so let them remove it. revoke()
        // gives the gatekeeper a chance to delete its own per-user storage (e.g. the account's
        // private collections DO) — it's its cleanup hook, not just OAuth revocation. Best-effort:
        // a gatekeeper that throws (or has nothing to revoke) must not block the user's disconnect.
        try {
          await account.account.revoke();
        } catch (err) {
          logger.error("revoke() failed during disconnect", {
            event: "account.revoke.failed",
            vendorId: account.vendorId, accountId, error: err,
          });
        }
        this.storage.connectedAccounts.delete(accountId);
        logger.info("account disconnected", {
          event: "account.disconnected",
          vendorId: account.vendorId, accountId, autoProvisioned: true,
        });
        return;
      }
      await account.account.revoke();
      this.storage.connectedAccounts.delete(accountId);
      // Disconnecting the Cloudflare account also clears the AI Gateway billing state (selected
      // account + cached balance), which is meaningless without the underlying grant.
      if (account.vendorId === CLOUDFLARE_VENDOR_ID) {
        this.storage.cloudflareBilling.put(null);
      }
      logger.info("account disconnected", {
        event: "account.disconnected",
        vendorId: account.vendorId, accountId, autoProvisioned: false,
      });
    }
  }

  async reconnectAccount(accountId: number): Promise<ConnectFlowStart> {
    await this.#initialize();
    let record = this.storage.connectedAccounts.get(accountId);
    if (!record) throw new Error("No such account.");
    let { url } = await record.account.reconnect();
    return { url, nonce: await this.openConnectFlow(accountId) };
  }

  async startResourceConfigurator(
      accountId: number,
      resourceUrlPattern: string): Promise<ResourceConfiguratorFrame> {
    await this.#initialize();
    let record = this.storage.connectedAccounts.get(accountId);
    if (!record) throw new Error("No such account.");
    return record.account.startResourceConfigurator(resourceUrlPattern);
  }

  async startCreationConfigurator(accountId: number, resourceUrlPattern: string)
      : Promise<GatekeeperUiFrame> {
    await this.#initialize();
    let record = this.storage.connectedAccounts.get(accountId);
    if (!record) throw new Error("No such account.");
    return (record.account as unknown as CreationConfiguratorStub)
        .startCreationConfigurator(resourceUrlPattern);
  }

  /**
   * Persist a connected gatekeeper account that was established during sign-in (rather than via the
   * usual logged-in connectAccount flow). Used for providers like Cloudflare where signing in also
   * links the account for AI Gateway billing: the login callback resolves this user by verified
   * email, then calls here to store the resulting grant. That grant covers billing only: sign-in
   * requests no gadget-facing resources, so any later resource access is authorized separately.
   * Returns the id of the connected account the grant now backs, so the login callback — which the
   * gatekeeper keeps for that account's lifetime — can find it again.
   */
  async linkConnectedAccountFromLogin(
      account: Fetcher<GatekeeperUser>, vendorId: string, expiresAt?: Date): Promise<number> {
    await this.#initialize();
    let description = await account.describe();
    let uniqueName = description.uniqueName;

    // A repeated sign-in is a re-authorization, so the *fresh* grant is the one we want. If this
    // identity is already connected for this vendor, refresh that record in place rather than letting
    // putConnectedAccount's dedup discard the new grant: keeping the stale record would leave billing
    // broken whenever the old token had expired or was rotated out by this very re-auth — the
    // opposite of what signing in again should accomplish.
    if (uniqueName) {
      let existing = this.#findConnectedAccountByIdentity(vendorId, uniqueName);
      if (existing) {
        // Drop the now-stale grant (a separate gatekeeper-side object from the fresh one), then point
        // the existing record — keeping its id, so UI references stay stable — at the fresh grant.
        try {
          await existing.account.revoke();
        } catch (err) {
          logger.error("failed to revoke stale grant; replacing anyway", {
            event: "account.stale.grant.revoke.failed",
            accountId: existing.id, vendorId, error: err,
          });
        }
        existing.account = account;
        existing.description = description;
        existing.credentialExpiresAt = expiresAt;
        existing.credentialsExpired = false;
        this.storage.connectedAccounts.put(existing);
        return existing.id;
      }
    }

    let id = this.storage.nextAccountId.get();
    this.storage.nextAccountId.put(id + 1);
    this.storage.connectedAccounts.put({
      id,
      account,
      description,
      vendorId,
      credentialExpiresAt: expiresAt,
    });
    return id;
  }

  // Find an existing connected account for the given vendor + identity (uniqueName), excluding
  // `excludeId`. Skips records that fail to load, for the same reasons as subscribeConnectedAccounts():
  // a single corrupt record (e.g. one referencing a Worker binding that no longer exists) must not
  // poison the scan and prevent the user from connecting any new account.
  #findConnectedAccountByIdentity(vendorId: string, uniqueName: string, excludeId?: number)
      : ConnectedAccountRecord | undefined {
    let nextAccountId = this.storage.nextAccountId.get();
    for (let id = 0; id < nextAccountId; id++) {
      if (id === excludeId) continue;
      let existing: ConnectedAccountRecord | undefined;
      try {
        existing = this.storage.connectedAccounts.get(id);
      } catch (err) {
        logger.warn("skipping connected account during identity lookup: failed to load", {
          event: "connected.account.identity.lookup.skipped", accountId: id, error: err,
        });
        continue;
      }
      if (!existing) continue;
      if (existing.vendorId === vendorId && existing.description.uniqueName === uniqueName) {
        return existing;
      }
    }
    return undefined;
  }

  async putConnectedAccount(record: ConnectedAccountRecord) {
    await this.#initialize();
    let uniqueName = record.description.uniqueName;
    if (uniqueName &&
        this.#findConnectedAccountByIdentity(record.vendorId, uniqueName, record.id)) {
      // OAuth providers often return the currently logged-in identity when the user tries to add
      // another account. Avoid showing duplicate account rows: keep the existing record stable for
      // any UI references, and revoke the newly-created duplicate grant.
      await record.account.revoke();
      return;
    }

    this.storage.connectedAccounts.put(record);
  }

  async markCredentialsExpired(accountId: number) {
    await this.#initialize();
    let record = this.storage.connectedAccounts.get(accountId);
    if (!record) throw new Error("No such account.");

    if (!record.credentialsExpired) {
      record.credentialsExpired = true;
      this.storage.connectedAccounts.put(record);
    }
  }

  async markCredentialsRestored(accountId: number, expiresAt?: Date) {
    await this.#initialize();
    let record = this.storage.connectedAccounts.get(accountId);
    if (!record) throw new Error("No such account.");

    record.credentialsExpired = false;
    record.credentialExpiresAt = expiresAt;
    this.storage.connectedAccounts.put(record);

    // Re-fetch the description since the user may have re-authed with different info. Best-effort:
    // the credentials are live either way, and a record still showing as expired over a failed
    // describe() would send the user back through a reconnect that changes nothing.
    try {
      record.description = await record.account.describe();
      this.storage.connectedAccounts.put(record);
    } catch (err) {
      logger.warn("failed to refresh the description of a restored account", {
        event: "account.describe.refresh.failed", vendorId: record.vendorId, accountId, error: err,
      });
    }
  }

  // --- Connect handoff (see connect-handoff.ts) ---

  /**
   * Start a connect / reconnect / ensure-resources flow for `accountId`: mints the nonce the Workshop
   * tab gives the popup (see ConnectFlowStart) and keeps its hash, so completeConnectHandoff can
   * check that the ticket the flow produces came back through that popup.
   */
  async openConnectFlow(accountId: number): Promise<string> {
    await this.#initialize();
    let { secret, hash: nonceHash } = await newSecretToken();
    let expiresAt = new Date(Date.now() + CONNECT_FLOW_LIFETIME_MS);
    this.storage.pendingConnectFlows.put({ nonceHash, accountId, expiresAt });
    await this.#armExpirySweep();
    return secret.toHex();
  }

  // Store a finished-but-unconfirmed flow and hand back the ticket its page must present, together
  // with the flow's nonce, over the initiating user's session. Only the ticket's hash is kept, and
  // only in this user's DO, so the ticket is redeemable by nobody else (completeConnectHandoff looks
  // it up in the caller's own DO).
  async #stagePendingHandoff(
      record: Omit<PendingHandoffRecord, "ticketHash" | "expiresAt">): Promise<ConnectHandoff> {
    let targetOrigin = handoffTargetOrigin(this.env);
    let { secret, hash: ticketHash } = await newSecretToken();
    let expiresAt = new Date(Date.now() + PENDING_HANDOFF_LIFETIME_MS);
    this.storage.pendingHandoffs.put({ ...record, ticketHash, expiresAt });
    await this.#armExpirySweep();
    return { targetOrigin, ticket: secret.toHex() };
  }

  /** A gatekeeper finished a connect flow for a reserved account id; stage it until confirmed. */
  async stagePendingConnect(accountId: number, account: Fetcher<GatekeeperUser>, vendorId: string,
                            credentialExpiresAt?: Date): Promise<ConnectHandoff> {
    await this.#initialize();
    let description = await account.describe();
    return this.#stagePendingHandoff({
      kind: "connect", accountId, credentialExpiresAt, connect: { account, description, vendorId },
    });
  }

  /**
   * A gatekeeper finished a reconnect/ensureResources flow; its credentials stay staged there under
   * `stageId`, which commitReconnect() names so the ticket activates exactly those credentials.
   */
  async stagePendingRestore(accountId: number, stageId: string, credentialExpiresAt?: Date)
      : Promise<ConnectHandoff> {
    await this.#initialize();
    return this.#stagePendingHandoff({ kind: "restore", accountId, stageId, credentialExpiresAt });
  }

  /**
   * Redeem a finished flow's handoff. Called by the Workshop's own /connect/handoff page in the popup
   * over the popup's session; `nonce` proves the popup is the one this user's tab opened for that
   * flow. The ticket's record is deleted before anything else, so a ticket is single-use however the
   * rest goes (DO input gates serialize the read and delete) and a wrong nonce still spends it; the
   * nonce's flow is deleted too, so a nonce cannot be retried against another ticket. A staged
   * connect the redemption cannot activate is dropped like an unredeemed one, so no grant is left
   * reachable in a gatekeeper with nothing to revoke it.
   */
  async completeConnectHandoff(ticket: string, nonce: string): Promise<void> {
    await this.#initialize();
    let [ticketHash, nonceHash] =
        await Promise.all([hashPresentedSecret(ticket), hashPresentedSecret(nonce)]);
    let record: PendingHandoffRecord | undefined;
    if (ticketHash !== undefined) {
      record = this.storage.pendingHandoffs.get(ticketHash);
      if (record) this.storage.pendingHandoffs.delete(ticketHash);
    }
    let flow: PendingConnectFlow | undefined;
    if (nonceHash !== undefined) {
      flow = this.storage.pendingConnectFlows.get(nonceHash);
      if (flow) this.storage.pendingConnectFlows.delete(nonceHash);
    }
    let now = Date.now();
    if (!record || record.expiresAt.getTime() <= now ||
        !flow || flow.expiresAt.getTime() <= now || flow.accountId !== record.accountId) {
      if (record) await this.#dropPendingConnect(record);
      throw new Error("This connection attempt has expired. Please try again.");
    }

    if (record.kind === "connect") {
      if (!record.connect) throw new Error("Corrupt pending connection.");
      try {
        await this.putConnectedAccount({
          id: record.accountId, ...record.connect, credentialExpiresAt: record.credentialExpiresAt,
        });
      } catch (err) {
        await this.#dropPendingConnect(record);
        throw err;
      }
      logger.info("account connected", {
        event: "account.connect.completed", vendorId: record.connect.vendorId,
        accountId: record.accountId,
      });
    } else {
      let account = this.storage.connectedAccounts.get(record.accountId);
      if (!account) throw new Error("No such account.");
      if (record.stageId === undefined) throw new Error("Corrupt pending reconnect.");
      // A failed commit changed nothing live, and the gatekeeper's stage expires on its own.
      await account.account.commitReconnect(record.stageId);
      await this.markCredentialsRestored(record.accountId, record.credentialExpiresAt);
      logger.info("account credentials restored", {
        event: "account.reconnect.completed", vendorId: account.vendorId,
        accountId: record.accountId,
      });
    }
  }

  // Drop a pending handoff that will never activate. A staged connect holds a victim's (or just an
  // abandoned) grant in a reachable gatekeeper DO, so it is revoked, best-effort. A staged restore
  // left nothing live: the gatekeeper's staged credentials stop being committable on their own
  // (commitStagedCredentials refuses an expired stage), though they stay stored until the next
  // reconnect overwrites them; deleting them from here is a follow-up.
  async #dropPendingConnect(pending: PendingHandoffRecord): Promise<void> {
    if (pending.kind === "connect" && pending.connect) {
      try {
        await pending.connect.account.revoke();
      } catch (err) {
        logger.warn("failed to revoke unconfirmed connection", {
          event: "connect.handoff.revoke.failed", vendorId: pending.connect.vendorId,
          accountId: pending.accountId, error: err,
        });
      }
    }
    logger.info("unconfirmed connection dropped", {
      event: "connect.handoff.expired", handoffKind: pending.kind, accountId: pending.accountId,
    });
  }

  #dropPendingDeviceHandoff(pending: PendingDeviceHandoffRecord): void {
    this.storage.pendingDeviceHandoffs.delete(pending.stateHash);
    if (pending.sessionTokenId) this.storage.sessions.delete(pending.sessionTokenId);
  }

  // Arm the alarm for the soonest pending expiry, including device sessions and picker selections.
  async #armExpirySweep(): Promise<void> {
    let scheduled = await this.ctx.storage.getAlarm();
    let next: number | undefined;
    let consider = (at: number) => { if (next === undefined || at < next) next = at; };
    if (this.#notificationChats.size) {
      // Other activity must not postpone an outstanding retry; a fired alarm can schedule anew.
      consider(Math.min(scheduled ?? Infinity, Date.now() + 30_000));
    }
    let badgeRetry = this.storage.notificationBadge.get().retryAt;
    if (badgeRetry !== undefined) consider(badgeRetry);
    for (let flow of this.storage.pendingConnectFlows.list()) consider(flow.expiresAt.getTime());
    for (let pending of this.storage.pendingDeviceHandoffs.list()) {
      consider(pending.expiresAt.getTime());
    }
    for (let session of this.storage.sessions.list()) {
      if (session.expiresAt) consider(session.expiresAt.getTime());
    }
    for (let selection of this.storage.pendingUserSelections.list()) {
      consider(selection.expiresAt.getTime());
    }
    try {
      for (let pending of this.storage.pendingHandoffs.list()) consider(pending.expiresAt.getTime());
    } catch (err) {
      // A record whose stub no longer deserializes (its Worker was unbound) fails the listing, and
      // without a keys-only listing it cannot be deleted either. Staging a new connect must not
      // depend on listing old ones, so arm a retry instead: one warning per lifetime for this user
      // until the Worker is bound again, while the grant the record holds is reachable by nobody.
      logger.warn("failed to list pending handoffs", {
        event: "connect.handoff.arm.failed", error: err,
      });
      consider(Date.now() + PENDING_HANDOFF_LIFETIME_MS);
    }
    if (next === undefined) {
      await this.ctx.storage.deleteAlarm();
    } else {
      await this.ctx.storage.setAlarm(Math.max(1, next));
    }
  }

  /**
   * Drop unconfirmed connect handoffs, abandoned connect flows and picker selections, and expired
   * device handoffs and sessions. Device handoff cleanup also deletes its unactivated session.
   */
  async alarm(): Promise<void> {
    await this.#initialize();
    // A stalled workspace/push service must not prevent unrelated auth expiry cleanup.
    let deliveries = Promise.allSettled([this.#deliverNotifications(), this.#flushBadge()]);
    let now = Date.now();
    let expiredFlows = Array.from(this.storage.pendingConnectFlows.list())
        .filter(flow => flow.expiresAt.getTime() <= now);
    for (let flow of expiredFlows) this.storage.pendingConnectFlows.delete(flow.nonceHash);
    let expiredSelections = Array.from(this.storage.pendingUserSelections.list())
        .filter(selection => selection.expiresAt.getTime() <= now);
    for (let selection of expiredSelections) {
      this.storage.pendingUserSelections.delete(selection.ticketHash);
    }
    let expired: PendingHandoffRecord[] = [];
    try {
      for (let pending of this.storage.pendingHandoffs.list()) {
        if (pending.expiresAt.getTime() <= now) expired.push(pending);
      }
    } catch (err) {
      // Same failure mode as #connectedAccountRecords: a stub for a Worker that is no longer bound
      // fails to deserialize. Leave the sweep for next time (#armExpirySweep bounds the retry).
      logger.warn("failed to list pending handoffs", {
        event: "connect.handoff.sweep.failed", error: err,
      });
    }
    for (let pending of expired) {
      this.storage.pendingHandoffs.delete(pending.ticketHash);
      await this.#dropPendingConnect(pending);
    }
    for (let pending of Array.from(this.storage.pendingDeviceHandoffs.list())) {
      if (pending.expiresAt.getTime() <= now) this.#dropPendingDeviceHandoff(pending);
    }
    for (let session of Array.from(this.storage.sessions.list())) {
      if (sessionExpiry(session) <= now) this.#deleteSession(session.tokenId);
    }
    await this.#armExpirySweep();
    for (let result of await deliveries) if (result.status === "rejected") {
      // The durable outbox already has a retry alarm; don't also trigger platform alarm retries.
      logger.warn("notification delivery deferred", {event: "notification.delivery.deferred", error: result.reason});
    }
  }

  async getGatekeeperClassFor(accountId: number, url: string)
      : Promise<{class: DurableObjectClass<Gatekeeper<any>>, vendorId: string,
                  typeUrlPattern: string}> {
    await this.#initialize();
    let account = this.storage.connectedAccounts.get(accountId);
    if (!account) throw new Error("No such account.");
    let {class: cls, resource} = await account.account.getGatekeeperClassFor(url);
    await this.#assertResourceEnabled(account.vendorId, resource);
    return {class: cls, vendorId: account.vendorId, typeUrlPattern: resource.urlPattern};
  }

  /**
   * Mint a gatekeeper class simulating a new resource of a creatable type (see
   * GatekeeperVendor.createResource()). It belongs to no account; the returned `action` is the
   * creation to queue. A suggested `configuration` must be a URL, for a type that describes one
   * (see SupportedResource.creationConfigurationDescription).
   */
  async createResourceGatekeeper(vendorId: string, resourceUrlPattern: string, title: string,
                                 configuration?: string)
      : Promise<{class: DurableObjectClass<Gatekeeper<any>>, typeUrlPattern: string,
                  action: ActionDescription}> {
    await this.#initialize();
    let vendor = this.vendors.get(vendorId);
    if (!vendor) throw new Error(`Unknown vendor "${vendorId}".`);
    let advertised = (await vendor.getSupportedResources({ userId: this.storage.profile.get().id }))
        .find(r => r.urlPattern === resourceUrlPattern && r.creatable);
    if (!advertised) {
      throw new Error(`This vendor does not advertise creation of "${resourceUrlPattern}". ` +
          "Call listConnectableResources to see the available creations.");
    }
    let takes = advertised.creationConfigurator && advertised.creationConfigurationDescription;
    if (configuration !== undefined && !takes) {
      throw new Error(`A new ${advertised.title} takes no configuration. Leave configuration out.`);
    }
    if (configuration !== undefined && !URL.canParse(configuration)) {
      throw new Error(`configuration must be ${takes}.`);
    }
    await this.#assertResourceEnabled(vendorId, advertised);
    let {class: cls, resource, action} = await (vendor as unknown as ResourceCreatorStub)
        .createResource(resourceUrlPattern, title);
    if (resource.urlPattern !== resourceUrlPattern) {
      throw new Error("Created resource type does not match the requested type.");
    }
    return {class: cls, typeUrlPattern: resource.urlPattern, action};
  }

  // Block whole gatekeepers + disabled resources at the core-side chokepoints where a gatekeeper
  // class is minted (reached only via the user/UI-facing Overseer.newGatekeeper, blueprint
  // instantiation, and the agent's createExternalResource -- never from gadget code). An ambient
  // gatekeeper an admin set to "disabled" is blocked here too. Blocking here prevents minting a
  // capability to a disabled resource even if the request bypasses the (separately filtered)
  // picker/agent listings.
  async #assertResourceEnabled(vendorId: string, resource: SupportedResource) {
    let config = await readAdminConfig(this.env);
    let normalized = vendorId.toLowerCase();
    if (config.disabledGatekeepers.includes(normalized) ||
        ambientGatekeeperMode(config, normalized) === "disabled") {
      throw new Error(
          `The "${vendorId}" gatekeeper is disabled on this deployment by an administrator.`);
    }
    if (isResourceDisabled(config, normalized, resource.urlPattern)) {
      throw new Error(
          `The "${resource.title}" resource is disabled on this deployment by an administrator.`);
    }
  }

  /**
   * Mint a verifier from one of THIS user's connected accounts, identified by accountId. The
   * overseer passes the returned verifier to a gatekeeper's `addObserver()` or
   * `verifyObserverAccess()` so the gatekeeper can check whether this user is allowed to observe
   * the data read through it, or to a gatekeeper's `applyCreation()` to create the resource in
   * this account. Returns null if the account no longer exists (or never existed). Throws if the
   * account belongs to a different vendor (not a legitimate UI state — only reachable by bypassing
   * client-side filtering).
   *
   * Account *selection* (which of the user's accounts to use for a given binding) is done by the
   * frontend; this method validates and resolves a chosen account to its verifier.
   */
  async getVerifier(accountId: number, expectedVendorId: string)
      : Promise<Fetcher<GatekeeperUserVerifier> | null> {
    await this.#initialize();
    let account = this.storage.connectedAccounts.get(accountId);
    if (!account) return null;
    if (account.vendorId !== expectedVendorId) {
      // Details stay server-side: this error reaches the browser via ensureObserver → open.
      console.error(
          `getVerifier: account ${accountId} vendor "${account.vendorId}" ` +
          `!= expected "${expectedVendorId}"`);
      throw new Error("Invalid account selection for this service.");
    }
    return await account.account.getVerifier();
  }

  // All currently eligible accounts this selected user has with the requested vendor. The
  // gatekeeper, not the Workshop, decides what zero or multiple accounts mean for its operation.
  async #eligibleGatekeeperAccounts(vendorId: string): Promise<ConnectedAccountRecord[]> {
    if (!this.storage.created.get()) return [];
    vendorId = vendorId.toLowerCase();

    let config = await readAdminConfig(this.env);
    if (config.disabledGatekeepers.includes(vendorId)) return [];

    await this.#ensureAutoProvisionedAccounts();

    return [...this.#connectedAccountRecords()].filter((record) =>
      record.vendorId === vendorId && areCredentialsValid(record) &&
      (!record.autoProvisioned || ambientGatekeeperMode(config, vendorId) !== "disabled")
    );
  }

  /**
   * Return every currently eligible account belonging to this selected user and
   * vendor, each with its own identity capability and the user's fresh
   * display-name snapshot. Returns an empty array when none qualify; does not
   * choose between multiple accounts. Accounts are resolved at redemption time
   * and need not be the same accounts the user had when the ticket was minted.
   */
  async selectableGatekeeperUsers(vendorId: string): Promise<RedeemedGatekeeperUserSelection[]> {
    await this.#initialize();
    let accounts = await this.#eligibleGatekeeperAccounts(vendorId);
    if (accounts.length === 0) return [];
    let profile = { displayName: this.storage.profile.get().name };
    return Promise.all(accounts.map(async account => ({
      verifier: await account.account.getVerifier(), profile,
    })));
  }

  /**
   * Describe one of the user's connected accounts so a caller can name it in a message. Returns null
   * if it no longer exists.
   */
  async describeConnectedAccount(accountId: number): Promise<AccountDescription | null> {
    await this.#initialize();
    let account = this.storage.connectedAccounts.get(accountId);
    return account ? account.description : null;
  }

}

type GatekeeperConnectCallbackProps = {
  userId: string;
  accountId: number;
  vendorId: string;
}

export class GatekeeperConnectCallbackImpl
    extends WorkerEntrypoint<Cloudflare.Env, GatekeeperConnectCallbackProps>
    implements GatekeeperConnectCallback {
  #getUserStub() {
    let userId = this.ctx.exports.UserDurableObject.idFromString(this.ctx.props.userId);
    return this.ctx.exports.UserDurableObject.get(userId);
  }

  complete(account: Fetcher<GatekeeperUser>, expiresAt?: Date): Promise<ConnectHandoff> {
    let {accountId, vendorId} = this.ctx.props;
    return this.#getUserStub().stagePendingConnect(accountId, account, vendorId, expiresAt);
  }

  reconnectComplete(stageId: string, expiresAt?: Date): Promise<ConnectHandoff> {
    return this.#getUserStub().stagePendingRestore(this.ctx.props.accountId, stageId, expiresAt);
  }

  async credentialsExpired(): Promise<void> {
    let userStub = this.#getUserStub();
    await userStub.markCredentialsExpired(this.ctx.props.accountId);
  }

  async credentialsRestored(expiresAt?: Date): Promise<void> {
    let userStub = this.#getUserStub();
    await userStub.markCredentialsRestored(this.ctx.props.accountId, expiresAt);
  }
}

type GatekeeperUserSelectionExchangeProps = {
  selectorUserId: string;
  appAccountId: number;
};

/**
 * The capability exposed to a gatekeeper app for redeeming user selection
 * tickets (AppUiContext.userSelectionExchange). Its props contain the selecting
 * user's ID and the one gatekeeper account startAccountAppUi was called on.
 * Every ticket is redeemed against that scope, so the capability cannot resolve
 * anything that the Workshop did not mint for it.
 */
@validateRpc()
export class GatekeeperUserSelectionExchangeImpl
    extends WorkerEntrypoint<Cloudflare.Env, GatekeeperUserSelectionExchangeProps>
    implements GatekeeperUserSelectionExchange {
  /**
   * RPC validation is skipped for the same reason every gatekeeper's
   * getVerifier() skips it: the generated return validator wraps the native
   * Fetcher in a Proxy that Workers RPC then refuses to serialize. The ticket
   * itself is checked by hashPresentedSecret before it is looked up.
   */
  @skipRpcValidation()
  redeem(ticket: string): Promise<RedeemedGatekeeperUserSelection[]> {
    let { selectorUserId, appAccountId } = this.ctx.props;
    let users = this.ctx.exports.UserDurableObject;
    return users.get(users.idFromString(selectorUserId))
        .redeemGatekeeperUserSelection(appAccountId, ticket);
  }
}

export function normalizeUsername(username: string) {
  username = username.toLowerCase();

  if (!username.match(/^[a-z][a-z0-9_]*$/)) {
    throw new Error("Invalid username. Must be alphanumeric starting with a letter.")
  }

  return username;
}
