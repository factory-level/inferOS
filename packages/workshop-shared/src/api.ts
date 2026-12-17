import type { ActionResult } from "./action-outcome.js";
import type { CanvasPage, CanvasPageOperation } from "./canvas-model.js";
import type { OperateApprovalRequest, OperateApprovalSnapshot } from "./operate-approval";
// This file defines the API spoken between the Gadgets Workshop service and the front-end UI.
//
// The UI is a good old "fat client" SPA. Why not use SSR? Because:
// - Users of this UI are likely to have it open often, maybe even all the time. Startup time is
//   less of a concern than with sites you visit only briefly, and assets are likely to be in cache
//   in any case.
// - The Gadgets themselves are sandboxed on the client side in addition to the server side. This
//   sandboxing requires running code in the browser. It is not plausible to server-side render
//   a Gadget itself.
// - By providing a really clean API boundary between client and server, we make it easier to build
//   alternative clients.
// - SPA is just easier to think about.
//
// The entire API between the client and server is an RPC API, using Cloudflare's JavaScript RPC,
// which essentially allows natural JavaScript / TypeScript interfaces to be exposed over the
// network.
//
// The RPC interface operates over a WebSocket, which the client starts immediately at startup and
// keeps open for the entire lifetime of the session, reconnecting if needed.
//
// Gadgets run inside a sandboxed iframe which has no ability to talk to the outside world at all,
// except postMessage() to the parent frame. Through postMessage() exchanges, the Gadget can speak
// RPC to the Workshop. Among other things, through this interface, the Workshop provides the
// Gadget a stub pointing to the Gadget's server-side Durable Object interface.

import type { CanvasCatalog, CanvasContent, CanvasDefinition, CanvasOperation } from "./canvas.js";
import type { WorkspaceConfiguration, WorkspaceSettings } from "./workspace-settings.js";
import type { ConfigurationTraceEntry } from "./configuration-trace.js";
import type { OperateConsoleRead, ConsoleRef, ConsoleSource, ConsoleWidgetCandidate, ConsoleWidgetIndexReport, ConsoleDraftProblem, ConsoleWidgetInstance, EmbeddedConsoleWidget, HostBoardReadAudit, HostBoardSelection, HostBoardSelectionUpdate, HostBoardView, OperateConsole, OperateConsoleContent } from "./operate-console.js";
import type { OperateFlow, OperateFlowContent } from "./operate-flow.js";
import type {
  TriggerAssignment, TriggerAssignmentSettings, TriggerAssignmentState,
  TriggerControl, TriggerControlSettings, WorkflowDefinition, WorkflowDefinitionDelivery, WorkflowDefinitionRef,
  WorkflowDefinitionRights, WorkflowDefinitionShare, WorkflowDefinitionHistoryRef, WorkflowScheduleSummary,
  WorkflowTriggerDefinitionRef,
  WorkflowDefinitionSave, WorkflowDefinitionDuplicate, WorkflowInvocation, RequestedRun, TriggerLifecycle,
} from "./workflow-definition.js";
import type { OperateWidgetRef, WidgetStateMachine, WidgetStateSnapshot } from "./widget-state.js";
import type { AgentViewOverlay } from "./agent-widgets.js";
import type { WidgetPlacementInput, WidgetPlacements } from "./widget-placements.js";
import type { TemporaryCanvas } from "./temporary-canvas.js";
import type { PersonalWorkflow } from "./personal-workflow.js";
import type { DelegateSummary } from "./delegate.js";
import type {
  ArtifactChange, ArtifactDigest, ArtifactKind, ArtifactManifest, ArtifactModelRequirement,
  ArtifactPin, ArtifactPublishResult, ArtifactQualification, ArtifactRef, ArtifactRefusal,
  ArtifactRevision,
} from "./agent-artifact.js";
import { RpcCompatible, RpcStub, RpcTarget } from "capnweb";
import { AccountDescription, ActionKind, ActionDescription, AvatarImage, GatekeeperUiFrame, ObservationDescription, ResourceDescription, ResourceConfiguratorFrame, SupportedResource, VendorDescription, HookDescription, SharedConfigurationAction, WidgetIndexWorkspace, WidgetSearchAnswer, ActionFailureKind } from "./gatekeeper.js";
import type { CodeChange } from "./code-change.js";
import type {
  OperateBoardRef, OperateEvent, OperateEventRecord, OperateHandover, OperateSessionSnapshot,
} from "./operate-session.js";
import type { UiFeatureFlags } from "./feature-flags.js";
import type { GovernedResource, GovernedWriteSession } from "./governed-data.js";
import type { OpenAiAssistantPluginApi } from "./openai-plugin.js";

export { SERVICE_SALT } from "./password-salt.js";

/**
 * How a connect, reconnect, ensure-resources or sign-in flow starts, as returned by
 * `AuthenticatedApi.connectAccount()` and its siblings. `url` is the gatekeeper's flow URL, which
 * the Workshop opens as a disowned popup. `nonce` is a 64-lowercase-hex secret minted for this
 * flow, which the Workshop writes into that popup's own sessionStorage before navigating it and
 * nowhere else: sessionStorage is per top-level browsing context and per origin, so it survives the
 * trip through the gatekeeper and the provider and is readable again once the popup is back on the
 * Workshop's origin. When the flow finishes, the popup lands on the Workshop's /connect/handoff
 * page, which presents the ticket from its URL fragment together with the nonce
 * (`AuthenticatedApi.completeConnectHandoff()` / `PublicApi.confirmLogin()`). A handoff page opened
 * any other way holds no nonce and redeems nothing. The nonce is single-use and dies with the flow:
 * a connect's after CONNECT_FLOW_LIFETIME_MS (30 minutes, server-side), a sign-in's with its
 * `PendingLogin` attempt.
 */
export type { ConnectFlowStart } from './connect-flow.js';
import type { ConnectFlowStart } from './connect-flow.js';

/**
 * A pending gatekeeper sign-in attempt, returned by `PublicApi.startGatekeeperLogin()`. Holding this
 * stub is the capability to receive the resulting session token; dispose it to abandon the attempt.
 */
export interface LoginAttempt extends RpcTarget {
  /**
   * The session token (same format as `login()`; store it and pass it to `authenticate()`) once the
   * sign-in popup has confirmed the attempt's ticket via `PublicApi.confirmLogin()`; null until
   * then, so the caller polls. Throws with a user-facing message once the attempt has expired, the
   * gatekeeper reported a failure, or the token was already received. Holding this stub alone never
   * yields a token: the sign-in URL is a bearer capability, and only the popup this browser opened
   * holds the nonce that confirms it.
   */
  receive(): Promise<string | null>;
}

/** Public API exposed to the internet. */
export interface PublicApi extends RpcTarget {
  /** Confirms that the RPC connection can round-trip without performing application work. */
  ping(): Promise<void>;

  /**
   * Returns deployment-level configuration the client needs at boot (auth mode, available sign-in
   * vendors, whether the Cloudflare limits flow is enabled). Contains no secrets.
   */
  getServerConfig(): Promise<ServerConfig>;

  /**
   * Begin a sign-in via an authentication gatekeeper (e.g. "google", "github", "cloudflare").
   * Returns the `url` the client opens as a disowned popup, the `nonce` it writes into that popup's
   * sessionStorage before navigating it (see `ConnectFlowStart`), and an `attempt` stub the client
   * polls with `receive()` for the session token. When the flow finishes, the popup lands on the
   * Workshop's own /connect/handoff page, which calls `confirmLogin(ticket, nonce)`. The vendor must
   * be auth-capable and allowlisted (see ServerConfig.authVendors); throws otherwise.
   *
   * `options.chooseAccount` is passed on to a vendor that offers an account chooser
   * (`AuthVendorInfo.chooseAccountLabel`): `true` asks the provider for its chooser, `false` asks it
   * to reuse a sign-in the browser already holds without showing a page (see
   * `GatekeeperConnectOptions.chooseAccount`). Other vendors ignore it.
   *
   * Dispose `attempt` to abandon the sign-in (e.g. the user closed the popup). Nothing is cancelled
   * server-side: the browser just stops polling, and an unreceived token expires on its own.
   */
  startGatekeeperLogin(vendorId: string, options?: { chooseAccount?: boolean })
      : Promise<{ url: string; nonce: string; attempt: RpcStub<LoginAttempt> }>;

  /**
   * Confirm a finished sign-in flow. Called by the /connect/handoff page in the sign-in popup, which
   * has no session: `ticket` is the handoff ticket from the page's URL fragment and `nonce` the one
   * `startGatekeeperLogin()` returned for the same flow, read from the popup's own sessionStorage.
   * Marks the attempt's delivered result as confirmed, so that `LoginAttempt.receive()` releases the
   * token to whoever holds the attempt stub; the popup itself never sees a token. Throws with a
   * user-facing message when the attempt is unknown, expired, or failed, or the ticket is not the
   * attempt's.
   */
  confirmLogin(ticket: string, nonce: string): Promise<void>;

  /**
   * Authenticates the user using an auth token (typically stored in localStorage). Refuses, with
   * `AUTH_ERROR_CODES.invalidSessionToken`, a token whose session has ended: signed out
   * (`AuthenticatedApi.signOut`), past its expiry, or backed by a provider sign-in that has ended
   * (`VendorDescription.signInConnects`), which is checked at most every few minutes.
   */
  authenticate(token: string): Promise<AuthenticatedApi>;

  /**
   * Like authenticate() but the server is expected to be sitting behind Cloudflare Access, and the
   * client is expected to have already authenticated with Access (before they could load the
   * application in their browser at all). The credentials from the Cloudflare Access session will
   * be used to authenticate the user.
   */
  authenticateFromCfAccess(): Promise<AuthenticatedApi>;

  /**
   * Login with username and password.
   *
   * Returns a token to store in local storage and pass to `authenticate()` in the future.
   *
   * Returns null if login failed (no such user or wrong password).
   *
   * `passwordHash` is derived from the user's password as follows:
   *
   *     argon2id({
   *       password,
   *       salt: SERVICE_SALT + encode(username, 'utf8'),
   *       parallelism: 1,
   *       iterations: 3,
   *       memorySize: 64MiB,
   *       hashLength: 32,
   *     });
   *
   * Note that the `passwordHash` itself is NOT stored plaintext by the server -- additional
   * hashing is performed server-side. The overall scheme achieves roughly the same security
   * guarantees as traditional server-side password hashing, but with the added benefit that the
   * server never sees the user's password at all, and also the benefit of performing the expensive
   * hash on the client which tends to have more resources available than a busy server.
   *
   * This API may be disabled when the server uses SSO for authentication.
   */
  login(username: string, passwordHash: Uint8Array): Promise<string | null>;

  /**
   * Create a new account. Returns a token to store in local storage and pass to `authenticate()`
   * in the future.
   *
   * Returns null if the username already exists. (Other kinds of errors may throw exceptions.)
   *
   * See login() (above) for an explanation of the password hashing algorithm.
   *
   * This API may be disabled when the server uses SSO for authentication.
   */
  createAccount(username: string, displayName: string, passwordHash: Uint8Array)
      : Promise<string | null>;

  /**
   * Fetch blueprint metadata by ID, without authentication. Returns null unless the blueprint is
   * reachable outside the deployment: one the deployment installed itself (a bundled blueprint),
   * or one whose current version has an active `export` publication (see `PublicationRecord`).
   * An unpublished blueprint reads as missing. Signed-in people use
   * `AuthenticatedApi.getBlueprintInfo`.
   */
  getBlueprint(id: string): Promise<BlueprintPublicInfo | null>;

  /**
   * Download a blueprint as a `.gadget` archive stream. The archive contains only
   * BlueprintMetadata plus the current blueprint code snapshot, not the full KV record. Refused
   * with `PUBLICATION_ERROR_CODES.notPublished` under the same rule as `getBlueprint`.
   */
  downloadBlueprint(id: string): Promise<ReadableStream<Uint8Array>>;
}

/** Subscription callback for AuthenticatedApi.subscribeConnectedAccounts(). */
export interface ConnectedAccountsSubscriber {
  /**
   * If `credentialsValid` is false, the account's credentials are known to be expired, and the
   * UI should call reconnectAccount() to fix this if the user tries to select this account.
   */
  add(id: number, description: AccountDescription, vendor: VendorDescription,
      supportedResources: SupportedResource[], credentialsValid: boolean, vendorId: string): void;
  remove(id: number): void;

  /** Called after add() has been called for all accounts known so far. */
  ready(): void;
}

/**
 * When listing gatekeeper vendors or connected accounts, you can filter to only vendors/accounts
 * that support certain features. This type specifies the filter.
 */
export type GatekeeperVendorFilter = {
  /** Filter for vendors that can connect to the given resource. */
  resourceUrl?: string,
};

/** Options for subscribing to connected accounts. */
export type ConnectedAccountsFilter = GatekeeperVendorFilter & {
  /** Ensure and include auto-provisioned accounts forced by deployment policy. */
  includeForcedAutoProvisionedAccounts?: boolean;
};

/**
 * Identifies a workpiece within a workspace. A workpiece is a numbered thing the user (or agent)
 * is working on inside the workspace -- currently a gadget or a gatekeeper (connection), with
 * more types expected later. All workpiece types share one sequential per-workspace ID namespace,
 * so a bare number unambiguously identifies a workpiece of any type, and derived names (facet
 * names) can never collide across types.
 */
export type WorkpieceId = number;

/** The published console revision a frozen install serves (see `GadgetSummary.frozenFor`). */
export type ConsoleWidgetFrozenFor = {
  /** The console whose published registry offers it. */
  consoleId: string;
  /** The published revision it was frozen for. */
  revision: string;
  /** The registered gadget it was made from. */
  sourceGadgetId: WorkpieceId;
};

// Matches an ASCII JavaScript identifier, excluding `$`. Deliberately conservative: binding
// names are typed by agents and rendered as `env.NAME`, so full Unicode identifier support buys
// nothing; and while `$` is technically legal in identifiers, it is conventionally reserved for
// special circumstances like code generators, so agents shouldn't be using it.
const IDENTIFIER_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;

// ECMAScript reserved words (including strict-mode reservations and literals), which are valid
// per IDENTIFIER_REGEX but cannot follow `.` in all contexts and would confuse both agents and
// humans as binding names.
const RESERVED_WORDS = new Set([
  "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete", "do",
  "else", "enum", "export", "extends", "false", "finally", "for", "function", "if", "import",
  "in", "instanceof", "new", "null", "return", "super", "switch", "this", "throw", "true", "try",
  "typeof", "var", "void", "while", "with",
  // Strict-mode / contextual reservations.
  "await", "implements", "interface", "let", "package", "private", "protected", "public",
  "static", "yield",
]);

/**
 * Validates a binding name, throwing a descriptive Error if it is unacceptable. This is the one
 * shared validator applied at every chokepoint that writes a binding name (gadget binding edges,
 * the workspace default binding list, chat binding maps, spawner env configs, and the agent
 * tools), wherever the map is keyed.
 *
 * A valid name is a JavaScript identifier (see IDENTIFIER_REGEX; reserved words excluded) that is
 * not a dangerous or confusing property name: anything that exists on `Object.prototype`
 * (`__proto__`, `constructor`, `hasOwnProperty`, `toString`, etc.) or `prototype` is rejected,
 * since binding maps are used as plain objects where such names would collide with inherited
 * members -- or worse, mutate the prototype chain.
 *
 * ALL_CAPS_WITH_UNDERSCORES is style guidance only (recommended in tool descriptions and used by
 * generated names), not enforced here.
 */
export function validateBindingName(name: string): void {
  if (!IDENTIFIER_REGEX.test(name)) {
    throw new Error(
        `Invalid binding name "${name}": binding names must be JavaScript identifiers ` +
        `(letters, digits, and '_', not starting with a digit).`);
  }
  if (RESERVED_WORDS.has(name)) {
    throw new Error(`Invalid binding name "${name}": this is a reserved word in JavaScript.`);
  }
  if (name === "prototype" || name in Object.prototype) {
    throw new Error(
        `Invalid binding name "${name}": this name collides with a built-in object property.`);
  }
}

/**
 * Throws unless `email` is acceptable as `AiChatAuthorInfo.commitEmail`: `local@domain`, at most
 * 254 characters, with no whitespace, control characters, or angle brackets. This is not full
 * address validation; it exists so the value cannot break out of a git `Name <email>` header.
 */
export function validateCommitEmail(email: string): void {
  if (email.length > 254 || !/^[^\p{Cc}\s<>@]+@[^\p{Cc}\s<>@]+$/u.test(email)) {
    throw new Error(`Invalid commit email: expected an address like name@example.com.`);
  }
}

/**
 * Why a previously-configured observer binding failed verification on this open attempt. Attached to
 * the ObserverBindingNeed the overseer re-prompts with, so the client can explain what went wrong
 * instead of dead-ending the open.
 */
export type ObserverBindingFailure = {
  /**
   * The account that was tried and rejected (a ConnectedAccountRecord id in the opening user's own
   * User DO). Re-authenticating it in place is usually the fix, so the client should pre-select it
   * and aim its re-authenticate affordance at it. May no longer exist, if the user disconnected it.
   */
  accountId: number;
  /**
   * Human-readable explanation for display: either the error the gatekeeper threw when it refused
   * the account, or a message the overseer authored itself for a cause it can see directly (e.g.
   * the chosen account is no longer connected). Free text: MUST NOT be parsed or matched on.
   */
  reason: string;
};

/**
 * Describes one connection a non-owner must verify using one of their own accounts. Passed to
 * ObserverConfigCallback.configure() when the opening user needs to choose an account; its result
 * echoes `gatekeeperId` in an ObserverAccountChoice.
 */
export type ObserverBindingNeed = {
  /** The overseer-assigned gatekeeper id (a workpiece id). */
  gatekeeperId: WorkpieceId;
  /**
   * The vendor the user must have a connected account for (e.g. "google"). The frontend filters
   * the user's connected accounts by this to find candidates.
   */
  vendorId: string;
  /** Human-readable resource title, for display in the configuration modal. */
  resourceTitle: string;
  /** Canonical resource URL, if known, for display. */
  resourceUrl?: string;
  /**
   * Set only when this binding was already configured but its chosen account failed verification on
   * this attempt (expired credentials, a revoked grant, an upstream outage, or a genuine denial).
   * Absent for a binding that has simply never been configured. Deliberately carries no
   * "credentials valid" flag: the client already has that live from subscribeConnectedAccounts, and
   * a copy on the wire would go stale while the modal is open across an OAuth round trip.
   */
  failure?: ObserverBindingFailure;
};

/**
 * The opening user's chosen account for a single gatekeeper binding. Returned from
 * ObserverConfigCallback.configure().
 */
export type ObserverAccountChoice = {
  /** Matches the ObserverBindingNeed.gatekeeperId being satisfied. */
  gatekeeperId: WorkpieceId;
  /** An account in the opening user's own User DO (a ConnectedAccountRecord id). */
  accountId: number;
};

/**
 * Provided by the client when opening a gadget. Invoked by the overseer ONLY if the opening user
 * must choose connected accounts for one or more gatekeeper bindings before they can observe the
 * gadget. In the common case (owner, or an already-configured observer) this is never called and
 * open() resolves without an extra round trip. The overseer does not resolve open() until this
 * returns. If the user cannot or will not provide the needed accounts, the callback should reject,
 * and the overseer denies the open.
 *
 * `configure()` may be called a second time within one open, for the subset of bindings that failed
 * verification (each carrying an ObserverBindingNeed.failure). This lets the user repair a binding --
 * typically by re-authenticating the account whose credentials expired -- without leaving the flow.
 * The overseer bounds the number of such re-prompts, so a client that resubmits an account that
 * keeps failing eventually gets a denial rather than an endless loop.
 */
export interface ObserverConfigCallback extends RpcTarget {
  configure(needs: ObserverBindingNeed[]): Promise<ObserverAccountChoice[]>;
}

/** Builds the create/read helpers for a family of expected errors carrying stable
 * machine-readable codes. The per-code messages double as the classification fallback for errors
 * from older deployments that lost the code in transit, so changing one is a compatibility break. */
function codedErrorFamily<Code extends string>(messages: Record<Code, string>) {
  const codes = new Set<unknown>(Object.keys(messages));
  return {
    create: (code: Code): Error & { code: Code } =>
        Object.assign(new Error(messages[code]), { code }),
    getCode: (error: unknown): Code | undefined => {
      const candidate = typeof error === "object" && error !== null && "code" in error
          ? error.code : undefined;
      return codes.has(candidate) ? candidate as Code : undefined;
    },
  };
}

/** Stable error codes attached to expected failures from `AuthenticatedApi.openGadget()`. */
export const OPEN_GADGET_ERROR_CODES = {
  workspaceNotFound: "WORKSPACE_NOT_FOUND",
  workspaceAccessDenied: "WORKSPACE_ACCESS_DENIED",
  shareLinksDisabled: "SHARE_LINKS_DISABLED",
} as const;

/** An expected failure code from `AuthenticatedApi.openGadget()`. */
export type OpenGadgetErrorCode =
    typeof OPEN_GADGET_ERROR_CODES[keyof typeof OPEN_GADGET_ERROR_CODES];

const openGadgetErrors = codedErrorFamily<OpenGadgetErrorCode>({
  [OPEN_GADGET_ERROR_CODES.workspaceNotFound]: "Workspace not found.",
  [OPEN_GADGET_ERROR_CODES.workspaceAccessDenied]: "You don't have access to this workspace.",
  [OPEN_GADGET_ERROR_CODES.shareLinksDisabled]:
      "Share links are disabled for this workspace because it contains sensitive data. " +
      "The owner must add each person directly.",
});

/** Creates an expected `openGadget()` error with a machine-readable code. */
export const createOpenGadgetError = openGadgetErrors.create;

/** Reads the machine-readable code from an expected `openGadget()` error. */
export const getOpenGadgetErrorCode = openGadgetErrors.getCode;

/** Stable error codes attached to authentication failures. */
export const AUTH_ERROR_CODES = {
  invalidSessionToken: "INVALID_SESSION_TOKEN",
  notAuthenticatedWithAccess: "NOT_AUTHENTICATED_WITH_ACCESS",
} as const;

/** An expected authentication failure code. */
export type AuthErrorCode = typeof AUTH_ERROR_CODES[keyof typeof AUTH_ERROR_CODES];

/** Messages for auth failures thrown without a surviving code; clients match these only as a
 * classification fallback. */
export const AUTH_ERROR_MESSAGES: Record<AuthErrorCode, string> = {
  [AUTH_ERROR_CODES.invalidSessionToken]: "invalid session token",
  [AUTH_ERROR_CODES.notAuthenticatedWithAccess]: "Not authenticated with Access.",
};

const authErrors = codedErrorFamily(AUTH_ERROR_MESSAGES);

/** Creates an authentication failure with a machine-readable code. */
export const createAuthError = authErrors.create;

/** Reads the machine-readable code from an authentication failure. */
export const getAuthErrorCode = authErrors.getCode;

/** Stable error codes attached to a sign-out that ended the session but not all it should have. */
export const SIGN_OUT_ERROR_CODES = {
  /** The provider sign-in backing the session could not be ended everywhere (`signOut`). */
  providerSignOutFailed: "PROVIDER_SIGN_OUT_FAILED",
} as const;

/** An expected sign-out failure code. */
export type SignOutErrorCode = typeof SIGN_OUT_ERROR_CODES[keyof typeof SIGN_OUT_ERROR_CODES];

/**
 * Messages for sign-out failures, as the codes are created with. The text is load-bearing: native
 * RPC from a Durable Object keeps an error's message but not its code, so the Workshop matches the
 * message to restore the code before the client sees it. Change it only with that match.
 */
export const SIGN_OUT_ERROR_MESSAGES: Record<SignOutErrorCode, string> = {
  [SIGN_OUT_ERROR_CODES.providerSignOutFailed]: "The sign-in provider could not end the sign-in everywhere.",
};

const signOutErrors = codedErrorFamily(SIGN_OUT_ERROR_MESSAGES);

/** Creates a sign-out failure with a machine-readable code. */
export const createSignOutError = signOutErrors.create;

/** Reads the machine-readable code from a sign-out failure. */
export const getSignOutErrorCode = signOutErrors.getCode;

/** One new, non-resumable read chat, optionally preceded by sequence-checked board navigation. */
export type OperateReadRun = {
  /** Person-scoped one-shot thread selector. Reuse is refused after interruption too. */
  threadId: string;
  /** Person-scoped one-shot run selector; conveys no authority. */
  runId: string;
  /** New user text; the server owns history and tool policy. */
  message: string;
  /** Explicit navigation through this person's current board capability. */
  navigation?: {event: {type: "openBoard"; board: OperateBoardRef}; expectedSeq: number};
};

/**
 * A person's operate session (InferOps docs/human/architecture/inferos/operate-mode.md, "Sessions"): one continuous operate
 * chat plus a page state that is the replay of an ordered event log. The person's tabs and devices
 * change the page through `dispatch()`, and the operate agent through the same log, each applied by
 * the shared `applyOperateEvent`. The session holds references only and grants no access.
 */
export interface OperateSession extends RpcTarget {
  /** Prepare selectors for a new explicit read intent, without starting work. A full generation
   * retires atomically; older selectors then refuse permanently. Preparation grants no authority.
   * Keep returned IDs on retries; never automatically resubmit uncertain work with fresh IDs. */
  prepareReadRun(): Promise<{threadId: string; runId: string}>;
  /** Reserve a prepared run, dispatch navigation and start a durable read-only chat in getWorkspace().
   * Repeated/retired selectors fail without repeating work. Each generation admits 256 attempts,
   * including failed setup. Legacy bare selectors require upgrade; history remains in the workspace.
   * consoleRead selects the separate C6 read policy; it never accepts client authority or tools.
   */
  startReadRun(input: OperateReadRun, consoleRead?: boolean): Promise<number>;

  /**
   * Calls `subscriber` with the current snapshot, then again after every event, with the event that
   * produced it. Dispose the returned stub to stop.
   */
  subscribe(subscriber: RpcStub<(update: OperateSessionUpdate) => void>): Promise<RpcStub<{}>>;

  /**
   * Appends `event` if `expectedSeq` is the session's current sequence number, and returns the new
   * snapshot. Rejects with `OPERATE_SESSION_ERROR_CODES.conflict` when another change landed first,
   * with `invalidEvent` when the event doesn't apply to the current page, and with
   * `consoleChanged` when a console event (`openConsole`, `openView`, `showScreen`) names a view or
   * screen outside the console's current definition, read through the caller's own access to the
   * console's workspace, and with `boardUnavailable` when an `openBoard` names a board the named
   * workspace, opened with the caller's own access, holds no connection to. A `startFlow` must
   * name a flow of the published console the page has open (its frozen copy, see
   * `ConsolePublication.flows`) or one of the caller's own flows, read through their own access
   * to its workspace, or it is refused with `flowUnavailable`; its `title` and `steps` must then
   * equal one of those definitions exactly, or it is refused with `invalidEvent`. The kernel-only
   * `handoverReceived` and `handoverSent` are refused with `invalidEvent`. Either way nothing
   * changes.
   */
  dispatch(event: OperateEvent, expectedSeq: number): Promise<OperateSessionSnapshot>;

  /**
   * This person's state of the console widget `ref` names (FAC-86), following the local states its
   * published revision froze (`Overseer.getConsoleWidgetStates`, read through the caller's own
   * access): the stored state when the widget's states persist per person, else its initial state
   * at the start of this connection. Rejects with `WIDGET_HAS_NO_STATES` for a widget that declares
   * none, and as `getConsoleWidget` does for a widget the console doesn't offer at that revision.
   */
  getWidgetState(ref: OperateWidgetRef): Promise<WidgetStateSnapshot>;
  /**
   * Moves the widget's state by `event` if `expectedSeq` is its current `seq` and its declaration
   * permits `event` from the current state, and returns the new state. **It changes the operate
   * page only through an explicit wire** (FAC-94): when the published page the person is shown
   * wires `event` on this widget to `navigate`, the page moves there through the person's own
   * checked dispatch, as a separate operate event, and the snapshot's `navigation` says where and
   * whether it was shown; an unwired event leaves the page's sequence and state as they were.
   * Rejects, changing nothing, with
   * `WIDGET_UNKNOWN_EVENT`, `WIDGET_TRANSITION_NOT_PERMITTED` (naming the events the current state
   * accepts), `WIDGET_STATE_CONFLICT` or `WIDGET_HAS_NO_STATES`.
   */
  transitionWidget(ref: OperateWidgetRef, event: string, expectedSeq: number): Promise<WidgetStateSnapshot>;

  /**
   * This person's widget placements on the Operate canvas (FAC-13, widget-placements.ts), for the
   * company they work in now, in canvas order, with the revision a change names. Saved in their
   * own user Durable Object, so they survive a reload and another device, and dropped when the
   * company changes. References only: a placement grants nothing, and what it shows is opened on
   * its own checked path (a console widget through `Overseer.getEmbeddedWidget`) every time.
   */
  listWidgetPlacements(): Promise<WidgetPlacements>;
  /**
   * Saves one placement if `expectedRevision` is current: a new one, whose id the kernel mints,
   * when `placement` names none, else a change to that placement's layout and filters (never to
   * the widget it shows). Returns the placements as they are now. Refused, changing nothing, with
   * `WIDGET_PLACEMENTS_CONFLICT`, `WIDGET_PLACEMENT_NOT_FOUND`, `WIDGET_PLACEMENT_REF_CHANGED`,
   * `WIDGET_PLACEMENTS_FULL` or `WIDGET_PLACEMENT_INVALID`.
   */
  saveWidgetPlacement(placement: WidgetPlacementInput, expectedRevision: number): Promise<WidgetPlacements>;
  /**
   * Removes one placement, and the widget states kept for it, if `expectedRevision` is current.
   * Refused with `WIDGET_PLACEMENTS_CONFLICT` or `WIDGET_PLACEMENT_NOT_FOUND`.
   */
  removeWidgetPlacement(placementId: string, expectedRevision: number): Promise<WidgetPlacements>;

  /**
   * What the operate agent changed in this person's presentation and they haven't kept or dismissed
   * (FAC-14, agent-widgets.ts): placements it shows with other filters, and placements it
   * suggests. Never saved or logged, for the company they work in now, and gone when that changes
   * or the kernel restarts. Nothing in it is on their canvas until they keep or place it.
   */
  getAgentView(): Promise<AgentViewOverlay>;
  /**
   * Keeps the agent's view of placement `placementId`: saves its filters as the placement's own,
   * as `saveWidgetPlacement` would with `expectedRevision`, and drops it from the overlay. Refused
   * as that save is, or with `WIDGET_PLACEMENT_NOT_FOUND` when there's no such view.
   */
  keepAgentView(placementId: string, expectedRevision: number): Promise<WidgetPlacements>;
  /** Drops the agent's view of placement `placementId`, which shows its saved filters again. */
  dismissAgentView(placementId: string): Promise<AgentViewOverlay>;
  /**
   * Places the agent's suggestion `proposalId` as suggested, as `saveWidgetPlacement` would with
   * `expectedRevision`, and drops it from the overlay. What it shows is opened on its own checked
   * path every time, like any placement.
   */
  acceptAgentPlacement(proposalId: string, expectedRevision: number): Promise<WidgetPlacements>;
  /** Drops the agent's suggestion `proposalId` without placing it. */
  dismissAgentPlacement(proposalId: string): Promise<AgentViewOverlay>;

  /**
   * This person's temporary canvases (FAC-137), in their own operate session workspace, for the
   * company they work in now (`Overseer.listTemporaryCanvases`): each a set of placements their Dot
   * composed and they approved, unsaved ones with the `expiresAt` the server set. Gone when the
   * company changes, like the rest of their presentation state.
   */
  listTemporaryCanvases(): Promise<TemporaryCanvas[]>;
  /** One of them (`Overseer.getTemporaryCanvas`). */
  getTemporaryCanvas(id: string): Promise<TemporaryCanvas>;
  /** Saves one so it no longer expires (`Overseer.saveTemporaryCanvas`). */
  saveTemporaryCanvas(id: string, expectedRevision: number): Promise<TemporaryCanvas>;
  /** Removes one, and nothing it shows (`Overseer.removeTemporaryCanvas`). */
  removeTemporaryCanvas(id: string, expectedRevision: number): Promise<void>;

  /**
   * This person's personal workflows (FAC-134 capability 2), in their own operate session workspace
   * (`Overseer.listPersonalWorkflows`): each created by their own approval, not yet expired.
   */
  listPersonalWorkflows(): Promise<PersonalWorkflow[]>;

  /**
   * This person's delegates (FAC-134 capability 3, ADR 0020), in their own operate session workspace
   * (`Overseer.listDelegates`): each launched by their own approval, newest first.
   */
  listDelegates(): Promise<DelegateSummary[]>;

  /** Stops one of this person's running delegates (`Overseer.stopDelegate`). */
  stopDelegate(delegateId: string): Promise<void>;

  /** Up to `limit` (at most 200) log entries after `afterSeq`, oldest first, for replay and audit. */
  listEvents(afterSeq: number, limit: number): Promise<OperateEventRecord[]>;

  /**
   * Hands the session's subject (the shown board, and its open issue) with `note` to the person
   * whose user id is `recipientId`: appends `handoverReceived` to their session, then
   * `handoverSent` to this one, and returns the handover. It shares a reference and a note only.
   * The recipient opens the board through their own access, so a recipient who can't reach it is
   * refused at `openBoard` as usual.
   *
   * Rejects, appending nothing, with `invalidEvent` when no board is shown or the note is too long
   * (see `MAX_OPERATE_HANDOVER_NOTE_LENGTH`), with `boardUnavailable` when the caller can no
   * longer reach the shown board, and with `recipientUnavailable` when `recipientId` names no other
   * user of this deployment. If recording the sender's copy fails after delivery, the call rejects
   * and the recipient keeps the handover.
   */
  handOver(recipientId: string, note: string): Promise<OperateHandover>;

  /**
   * One page of the audit for one subject, newest first: this session's events about it (opening
   * and closing it, issues opened over it, events while it was shown, handovers sent and received;
   * see `OperateEventRecord.subject`) and the entries of `subject.workspaceId`'s action log whose
   * `resourceUrl` is exactly `subject.boardRef` (reads, proposed and decided writes, by anyone who
   * acts there). Pass the returned `next` for the next-older page; a page may be empty while
   * `next` is still set.
   *
   * Readable only through the caller's own access: like `openBoard`, the named workspace, opened
   * as the caller, must hold a connection to exactly that reference, or the call rejects with
   * `boardUnavailable`. It reads the existing logs and keeps no copy of either.
   */
  listSubjectAudit(subject: OperateBoardRef, cursor?: OperateSubjectAuditCursor)
      : Promise<OperateSubjectAuditPage>;

  /**
   * Presence on the session's subject: joins the caller to everyone who has the same board
   * reference open, with the issue they have open over it, and delivers that roster (including the
   * caller) to `subscriber`, then each change. The caller stays present until the returned stub is
   * disposed or the connection drops; a client re-subscribes when its board or issue changes.
   *
   * Only people whose own access reaches the subject see or appear in its roster: like `openBoard`,
   * the shown board's workspace, opened as the caller, must hold a connection to exactly that
   * reference, or this rejects with `boardUnavailable`. It rejects with `invalidEvent` when no
   * board is shown. Access is checked when subscribing, not again while it lasts.
   */
  subscribeToSubjectPresence(subscriber: RpcStub<PresenceSubscriber<OperateSubjectParticipant>>)
      : Promise<RpcStub<{}>>;

  /**
   * The owner-only workspace behind the session, where its operate chat runs. It is created on first
   * call and is never listed by `listGadgets()`.
   *
   * The returned capability is operate-only, however the workspace is opened (here or through
   * `openGadget()`), and refused to anyone but its owner. It allows the chat, the action log and its
   * approvals, connection requests, and reads of saved canvases and flows; every method that
   * authors software (gadgets, code, canvas and flow edits, hooks, blueprints, sharing) rejects.
   * Its chats' agents have no authoring tools: they work through connected resources, whose writes
   * still wait for approval, and change the session's page with events logged as actor `"agent"`.
   */
  getWorkspace(): Promise<RpcStub<Overseer>>;

  /**
   * Makes the connected account `accountId` the caller's own connection for the target of host
   * board `entryId` of `console`, which the caller's operate session must have open from that
   * source at that revision (a draft needs build access). The connection is created in the
   * session's own workspace, for that target, and is never one found by URL or another person's.
   *
   * `requestKey` (1 to 128 letters, digits, - or _) makes the call idempotent: a retry with the
   * same key and arguments returns the first call's outcome, or waits for it, across lost responses
   * and restarts, without creating another connection; reusing a key with other arguments is
   * refused before anything is created. Of two selections for one target, only the later one can
   * be `selected`; the earlier is `superseded`, and its connection is removed. Refused while host
   * boards are off.
   */
  selectHostBoardConnection(console: ConsoleRef, entryId: string, accountId: number,
      requestKey: string): Promise<HostBoardSelection>;

  /**
   * The host board `entryId` of `console`, for trusted host rendering: refused unless host boards
   * are on and the caller's operate session has that console open from that source at exactly that
   * revision, with build access for a draft. Reads go through the caller's own selection only.
   */
  getConsoleHostBoard(console: ConsoleRef, entryId: string): Promise<RpcStub<ConsoleHostBoard>>;

  /** The caller's most recent audited host-board reads (at most 200), newest first. */
  listHostBoardReads(): Promise<HostBoardReadAudit[]>;

  /**
   * The bound view `entryId` of `console`, as plain data for trusted host rendering: its spec, the
   * commit it was read from, and the host board each requirement reads. Refused unless bound views
   * are on and the caller's operate session has that console open from that source at exactly
   * that revision, with build access for a draft. A publication delivers only the spec it froze
   * (`BoundViewEntry.frozen`), never its source's; `options.commitId`, when given, must be that
   * commit. A draft is read from its source at `options.commitId`, or else at the source's current
   * commit, so a preview can stay on one commit. The kernel re-parses the spec before returning
   * it; parse it again before use. Reads stay `getConsoleHostBoard`'s.
   */
  getConsoleBoundView(console: ConsoleRef, entryId: string, options?: { commitId?: string }): Promise<BoundViewDescription>;
}

/** A bound view as `OperateSession.getConsoleBoundView` delivers it. */
export type BoundViewDescription = {
  /** The console revision it was delivered for. */
  consoleRef: ConsoleRef;
  /** The bound view entry's id. */
  entryId: string;
  /** The commit of the view-only widget whose `view.json` this is. */
  commitId: string;
  /** That `view.json`, as validated by the v1 parser (`parseBoundViewSpec`). */
  specText: string;
  /** Each requirement the spec reads, with the id of the console's host board entry that serves it. */
  requirements: { name: string; hostBoardEntryId: string }[];
};

/**
 * One host board of one console revision, bound to its caller (see
 * `OperateSession.getConsoleHostBoard`). It holds no target, account or connection: each read
 * resolves the caller's own selection afresh.
 */
export interface ConsoleHostBoard extends RpcTarget {
  /**
   * Reads requirement `name` of this host board with the caller's own selected connection. The
   * console, revision and session are checked before and after the read, and the whole read has a
   * 10-second deadline from its start: past it, the answer is `unavailable` and nothing the read
   * produces later is returned, pinned or audited. Never throws for a connection or provider
   * failure; the result is normalized (see `HostBoardView`).
   */
  readRequirement(name: string): Promise<HostBoardView>;

  /**
   * Calls `subscriber` with this host board's selection state, then again after every committed
   * change, each a full state (see `HostBoardSelectionUpdate`). The subscription and its first
   * state are taken together in the selection's workspace, so no change falls between them. When
   * the caller's console context no longer holds, it delivers `unknown` once and ends. A delivery
   * that fails ends it too. A selection change is a notification only: what to show comes from a
   * fresh read. Dispose the returned stub to stop. Refused while host boards are off.
   */
  subscribeSelection(subscriber: RpcStub<(update: HostBoardSelectionUpdate) => void>): Promise<RpcStub<{}>>;
}

/**
 * Where `OperateSession.listSubjectAudit()` continues: below these positions in each log, or
 * nothing more from a log whose position is null.
 */
export type OperateSubjectAuditCursor = {
  /** Continue with the session's events before this sequence number. */
  beforeSeq: number | null;
  /** Continue with the workspace's action log entries before this id. */
  beforeActionId: number | null;
};

/** One page of `OperateSession.listSubjectAudit()`. */
export type OperateSubjectAuditPage = {
  /** The session's events about the subject in this page's range, newest first. */
  events: OperateEventRecord[];
  /** The action log's entries for the subject in this page's range, newest first. */
  actions: ActionLogEntry[];
  /** Where the next-older page starts; absent once both logs are exhausted. */
  next?: OperateSubjectAuditCursor;
};

/** What `OperateSession.subscribe()` delivers: a snapshot, plus the event that produced it. */
export type OperateSessionUpdate = OperateSessionSnapshot & {
  /** The appended entry that produced this snapshot; absent on the first, current-state call. */
  record?: OperateEventRecord;
  /**
   * Set, with no `record` and the snapshot unchanged, when the console the page has open was
   * published again at a later `revision`, or deleted (null), since the session opened it. It is a
   * hint that grants and logs nothing: the page still names the revision it opened, which the
   * kernel goes on refusing, so a client closes what it shows of that revision and reloads its
   * consoles.
   */
  consoleRevision?: { workspaceId: string; consoleId: string; revision: string | null };
};

/** Machine-readable codes for expected `OperateSession` failures. */
export const OPERATE_SESSION_ERROR_CODES = {
  /** Another tab or the agent appended an event first; resubscribe or retry at the new seq. */
  conflict: "OPERATE_SESSION_CONFLICT",
  /** The event is invalid in the session's current page state (see `applyOperateEvent`). */
  invalidEvent: "OPERATE_SESSION_INVALID_EVENT",
  /**
   * A console navigation event no longer fits the console's current definition (see
   * `consoleEventMismatch`), or the console can no longer be read; reload the console.
   */
  consoleChanged: "OPERATE_SESSION_CONSOLE_CHANGED",
  /**
   * An `openBoard` names a board the caller cannot reach through that workspace's connections
   * (never connected, removed, or the workspace is out of reach); connect it or choose again.
   */
  boardUnavailable: "OPERATE_SESSION_BOARD_UNAVAILABLE",
  /** A handover names no other user of this deployment. */
  recipientUnavailable: "OPERATE_SESSION_RECIPIENT_UNAVAILABLE",
  /** The flow named is in neither the open published console nor the caller's own flows. */
  flowUnavailable: "OPERATE_SESSION_FLOW_UNAVAILABLE",
  /**
   * A flow navigation's destination page is one the caller can no longer open: its screen was
   * removed, or isn't one their access shows (FAC-87). It names no page and no workspace.
   */
  flowPageUnavailable: "OPERATE_SESSION_FLOW_PAGE_UNAVAILABLE",
  /**
   * A flow navigation couldn't check its destination page just now (the workspace was unreachable,
   * or the read failed for another reason), so it didn't move. Transient: try again. Like
   * `flowPageUnavailable`, it names no page and no workspace.
   */
  flowNavigationFailed: "OPERATE_SESSION_FLOW_NAVIGATION_FAILED",
  /**
   * The company the person works in couldn't be told from their connected accounts just now
   * (FAC-88), so their page and widget states weren't read or written: they belong to one company,
   * and a guess could show another's. Transient: try again. It names no company.
   */
  companyUnavailable: "OPERATE_SESSION_COMPANY_UNAVAILABLE",
} as const;

/** An expected `OperateSession.dispatch()` failure code. */
export type OperateSessionErrorCode =
    typeof OPERATE_SESSION_ERROR_CODES[keyof typeof OPERATE_SESSION_ERROR_CODES];

const operateSessionErrors = codedErrorFamily<OperateSessionErrorCode>({
  [OPERATE_SESSION_ERROR_CODES.conflict]:
      "The operate session changed since you last saw it. Retry from the latest state.",
  [OPERATE_SESSION_ERROR_CODES.invalidEvent]:
      "That change is not valid for the operate session's current page.",
  [OPERATE_SESSION_ERROR_CODES.consoleChanged]:
      "That view or screen is not part of the console as it is now saved, or the console is no " +
      "longer available to you. Reload the console.",
  [OPERATE_SESSION_ERROR_CODES.flowPageUnavailable]:
      "That page of the flow isn't available to you any more. Go back, or leave the flow.",
  [OPERATE_SESSION_ERROR_CODES.flowNavigationFailed]:
      "Couldn't move to that page of the flow just now. Try again.",
  [OPERATE_SESSION_ERROR_CODES.boardUnavailable]:
      "That board is not connected for you here, or is no longer available to you. Connect it or " +
      "choose another board.",
  [OPERATE_SESSION_ERROR_CODES.recipientUnavailable]:
      "There is no other person with that id here to hand this over to.",
  [OPERATE_SESSION_ERROR_CODES.flowUnavailable]:
      "That flow is not offered by the console you have open, and is not one of your own flows.",
  [OPERATE_SESSION_ERROR_CODES.companyUnavailable]:
      "Couldn't check which company you're working in just now. Try again.",
});

/** Creates an `OperateSession.dispatch()` failure with a machine-readable code. */
export const createOperateSessionError = operateSessionErrors.create;

/** Reads the machine-readable code from an `OperateSession.dispatch()` failure. */
export const getOperateSessionErrorCode = operateSessionErrors.getCode;

/** Machine-readable codes for expected publication failures (see `PublicationRecord`). */
export const PUBLICATION_ERROR_CODES = {
  /** `PUBLISH_CLOUDFLAREOS_WIDGET` is off, so nothing of the widget kind can be published. */
  widgetFlagOff: "PUBLICATION_WIDGET_FLAG_OFF",
  /** `PUBLISH_CLOUDFLAREOS_APP` is off, so nothing of the app or workflow kind can be published. */
  appFlagOff: "PUBLICATION_APP_FLAG_OFF",
  /** The blueprint has no active publication that reaches the caller. */
  notPublished: "PUBLICATION_NOT_PUBLISHED",
  /** The approver requested the publication, and `PUBLICATION_SELF_APPROVAL` is off. */
  selfApprovalOff: "PUBLICATION_SELF_APPROVAL_OFF",
  /** The blueprint has a newer version than the one the record pins; request it again. */
  artifactChanged: "PUBLICATION_ARTIFACT_CHANGED",
  /** No publication record has that id, or none the caller may act on. */
  recordNotFound: "PUBLICATION_RECORD_NOT_FOUND",
  /** The record is not in a state that allows the operation (for example, already withdrawn). */
  invalidState: "PUBLICATION_INVALID_STATE",
} as const;

/** An expected publication failure code. */
export type PublicationErrorCode =
    typeof PUBLICATION_ERROR_CODES[keyof typeof PUBLICATION_ERROR_CODES];

const publicationErrors = codedErrorFamily<PublicationErrorCode>({
  [PUBLICATION_ERROR_CODES.widgetFlagOff]:
      "Publishing widgets is turned off on this deployment (PUBLISH_CLOUDFLAREOS_WIDGET).",
  [PUBLICATION_ERROR_CODES.appFlagOff]:
      "Publishing apps and workflows is turned off on this deployment (PUBLISH_CLOUDFLAREOS_APP).",
  [PUBLICATION_ERROR_CODES.notPublished]: "This blueprint is not published.",
  [PUBLICATION_ERROR_CODES.selfApprovalOff]:
      "You requested this publication, so another administrator must approve it " +
      "(PUBLICATION_SELF_APPROVAL is off).",
  [PUBLICATION_ERROR_CODES.artifactChanged]:
      "The blueprint has changed since this publication was requested. Request it again.",
  [PUBLICATION_ERROR_CODES.recordNotFound]: "Publication not found.",
  [PUBLICATION_ERROR_CODES.invalidState]: "That can't be done to this publication in its current state.",
});

/** Creates an expected publication failure with a machine-readable code. */
export const createPublicationError = publicationErrors.create;

/** Reads the machine-readable code from an expected publication failure. */
export const getPublicationErrorCode = publicationErrors.getCode;

/**
 * One user as listed in the deployment-wide user directory (see
 * `AuthenticatedApi.searchUsers`).
 */
export type UserDirectoryRecord = {
  /**
   * Canonical user identifier: email for Access / sign-in accounts, username
   * for password accounts.
   */
  id: string;

  /** The user's current display name. */
  name: string;
};

/** Top-level API exposed to the user after they have authenticated. */
/** At most this many built-in widgets, and this many definitions, a widget search returns (FAC-13). */
export const WIDGET_SEARCH_LIMIT = 8;

export interface AuthenticatedApi extends RpcTarget {
  /** Get profile info for the user who is logged in. */
  whoami(): Promise<AiChatAuthorInfo>;

  /** Set the user's own display name, seen in chats, etc. */
  setOwnDisplayName(name: string): Promise<void>;

  /**
   * Set the email address used on git commits the user authors, or clear it with null to fall
   * back to one derived from their user ID. Rejects an address `validateCommitEmail` refuses.
   */
  setOwnCommitEmail(email: string | null): Promise<void>;

  /**
   * Find other users of this deployment by a case-insensitive substring of
   * their display name or id, for inviting collaborators. Excludes the caller
   * and every user named by `excludeIds`. Returns at most 10 records, earliest
   * substring match first.
   *
   * Rejects a `query` longer than 1000 characters or containing a line break,
   * and more than 1000 distinct ids to exclude, the caller's own included.
   *
   * Returns no records while the admin has user search turned off
   * (`ServerConfig.userSearchEnabled`); inviting by exact username/email via
   * `Overseer.addCollaborator()` still works then.
   */
  searchUsers(query: string, excludeIds: string[]): Promise<UserDirectoryRecord[]>;

  /**
   * Signs out: ends the session this API was authenticated with, so its token is refused from now
   * on. When a provider sign-in backs the session (`VendorDescription.signInConnects`), that sign-in
   * is ended too, everywhere it is live, and with it every session of this account it backs. When the
   * provider could not end it, the session is ended anyway and this rejects with
   * `SIGN_OUT_ERROR_CODES.providerSignOutFailed`. Once this has settled, the connection it was
   * called on is closed shortly afterwards, so nothing authenticated with the session goes on
   * working on it. A Cloudflare Access session has no token, and nothing here ends it. Idempotent.
   */
  signOut(): Promise<void>;

  /**
   * Change the user's password, if using password-based authentication.
   *
   * See `PublicApi.login()` for an explanation of the hashing algorithm.
   */
  changePassword(oldHash: Uint8Array, newHash: Uint8Array): Promise<void>;

  /**
   * Whether this account has a password set. False for accounts created via an OAuth provider, in
   * which case the change-password UI should be hidden.
   */
  hasPasswordLogin(): Promise<boolean>;

  /**
   * List the user's configured AI models.
   *
   * Note that the list returned here could be different from a particular gadget's Overseer,
   * especially if the gadget is owned by someone else.
   */
  listModels(): Promise<AiChatAuthorInfo[]>;

  /**
   * Adds a new model to the user's configured set. The ID must not name a model the user already
   * added; use `updateModel()` to replace one.
   *
   * `copySecretsFrom` names a hand-added model (see `getModelConfig()`) whose stored secrets fill
   * in the `null` secrets of `config`, which is how a model is cloned without the client ever
   * holding the secrets. The rules of `updateModel()` for keeping a secret apply to copying one.
   * Without it, `config` must contain no `null` secrets. With it, `profile.id` must also not name
   * a model provided by the deployment's AI Gateway configuration.
   */
  addModel(profile: AiChatAuthorInfo, config: RedactedAiModelConfig,
           copySecretsFrom?: string): Promise<void>;

  /**
   * Gets the profile and configuration of a model the user added by hand, i.e. not one provided
   * by the deployment's AI Gateway configuration, with its secrets withheld.
   */
  getModelConfig(id: string): Promise<{profile: AiChatAuthorInfo, config: RedactedAiModelConfig}>;

  /**
   * Replaces the configuration of a model the user added by hand. `profile.id` names the model,
   * and `config.provider` and `config.model` must match the stored values.
   *
   * A `null` secret keeps the stored value; for a header, that of the stored header with exactly
   * the same name. Secrets may be kept only while `config.provider` and `config.apiUrl` are
   * unchanged, since otherwise the client could direct the stored secrets to a server it controls.
   * Passing back what `getModelConfig()` returned therefore changes nothing.
   */
  updateModel(profile: AiChatAuthorInfo, config: RedactedAiModelConfig): Promise<void>;

  /** Deletes a configured model. */
  deleteModel(id: string): Promise<void>;

  /**
   * Set the model to use for simple quick tasks, like generating chat titles. Set null to
   * disable quick model use (e.g. chats will be titled "New Chat").
   */
  setQuickModel(id: string | null): Promise<void>;

  /** Get the quick model setting. */
  getQuickModel(): Promise<null | string>;

  /**
   * Get AI configuration info, including whether AI Gateway mode is active and which providers
   * are available. The frontend uses this to adjust the model management UI.
   */
  getAiConfig(): Promise<AiGatewayInfo>;

  /** Resolve UI feature flags for the authenticated user. */
  getUiFeatureFlags(): Promise<UiFeatureFlags>;

  /** Obtain the local ChatGPT plan capability, or null when the deployment has disabled it. */
  getOpenAiAssistantPlugin(): Promise<OpenAiAssistantPluginApi | null>;

  /** Read the selected disconnected-ChatGPT fallback and the user's eligible API-key models. */
  getChatGptFallback(): Promise<{ modelId: string | null; models: AiChatAuthorInfo[] }>;

  /** Choose an API-key model used only when a ChatGPT registration is disconnected; null disables fallback. */
  setChatGptFallback(modelId: string | null): Promise<void>;

  /**
   * Get the user's preferred model, chosen during onboarding. Returns null if the user has not
   * set a preference (or explicitly chose "No agent"). The preference may name a model that is
   * no longer offered (see setPreferredModel).
   */
  getPreferredModel(): Promise<string | null>;

  /**
   * Set the user's preferred model. Pass null to indicate "No agent". Any model that resolves is
   * accepted, including one hidden from pickers, but a new external conversation uses the
   * preference only while it is offered, and otherwise the first offered model.
   */
  setPreferredModel(id: string | null): Promise<void>;

  /** Returns true if the user has completed the onboarding wizard. */
  isOnboardingCompleted(): Promise<boolean>;

  /** Mark the onboarding wizard as completed. */
  completeOnboarding(): Promise<void>;

  // --- Optional Cloudflare limits / top-up flow (only meaningful when enabled server-side) ---

  /** Get the user's current free-tier usage and connected-account balance. */
  getCloudflareUsage(): Promise<CloudflareUsageInfo>;

  /**
   * List the Cloudflare accounts the connected grant can access. Used to prompt account selection
   * when the user has more than one. Returns an empty array if not connected. Connecting Cloudflare
   * is done via the Cloudflare gatekeeper (connectAccount("cloudflare")) or by signing in with it.
   */
  listCloudflareAccounts(): Promise<CloudflareAccountOption[]>;

  /**
   * Select which Cloudflare account to bill. Persists the choice. Throws if the account isn't
   * accessible.
   */
  selectCloudflareAccount(accountId: string): Promise<void>;

  /**
   * Upload a user avatar image. The data should be a compressed image (JPEG/PNG), ideally under
   * 50 KB. Pass null to remove the avatar.
   */
  setAvatar(data: Uint8Array | null): Promise<void>;

  /**
   * Fetch a user's avatar image by user ID. Returns null if no avatar has been set.
   * Accepts any user ID so that other users' avatars can be displayed (e.g. in chat).
   */
  getAvatar(userId: string): Promise<Uint8Array | null>;

  /**
   * Open an existing gadget.
   *
   * If `shareKey` is provided, the server redeems it before opening, adding the caller as a
   * collaborator. If the key is invalid or expired, the call throws an exception. If the gadget has
   * `ownerInvitesOnly` set (see `GadgetMetadata`), a caller the owner has not added directly
   * is refused with a `shareLinksDisabled` coded exception. This design
   * allows share-key redemption and gadget opening in a single round trip, and further calls
   * can be pipelined on the returned Overseer.
   *
   * To allow for pipelining, this throws an exception if the gadget doesn't exist. Expected
   * missing and authorization failures carry a code from `OPEN_GADGET_ERROR_CODES`.
   *
   * `configureObservers` is invoked only when the opening user is a non-owner who must choose
   * connected accounts for one or more gatekeeper bindings before they can observe the gadget (see
   * ObserverConfigCallback). It is never called for the owner or an already-configured observer,
   * so the common-case open is still a single pipelined round trip.
   *
   * TODO(multi-gadget): This should be renamed to openWorkspace().
   */
  openGadget(id: string, shareKey?: string,
             configureObservers?: RpcStub<ObserverConfigCallback>): Promise<RpcStub<Overseer>>;

  /**
   * Create a new workspace. It will start out titled "Untitled Workspace".
   *
   * Note: A gadget is considered "provisional" until it has some sort of activity, such as a
   *   chat message or code edit. Provisional gadgets do not appear on the home page and will be
   *   automatically deleted after some time. Note in particular that calling
   *   new*Gatekeeper() will not clear the provisional bit (as long as the gatekeeper isn't bound
   *   into a gadget), so provisional gadgets are useful to allow the user to write an initial
   *   chat message without explicitly creating a new gadget.
   *
   * `kind` is what the workspace builds (see `WorkspaceKind`); omitted, it is the default, an app.
   * It is stored before the workspace is returned, so its first chat already builds that kind.
   *
   * TODO(multi-gadget): This should be renamed to newWorkspace().
   */
  newGadget(kind?: WorkspaceKind): Promise<RpcStub<Overseer>>;

  /**
   * List metadata about all the user's Gadgets. Used to display the front-page listing.
   *
   * Provisional gadgets are hidden.
   *
   * TODO: Pagination, sort options.
   */
  listGadgets(): Promise<GadgetMetadataWithTimestamps[]>;

  /**
   * The widgets this person may use that match `query`, their intent in their own words (FAC-13;
   * at most 500 characters, refused when blank): the deployment's `SHARED_CONFIGURATION_GATEKEEPER`
   * vendor asked through each of their own connected accounts, with their own credentials, and
   * merged, each once, best first, at most `WIDGET_SEARCH_LIMIT` of each kind. Definitions only:
   * no instance or live data (see `Overseer.listWidgetInstances` for a definition's instances).
   * `unavailable`, with the reason, when nothing could be asked: no vendor, no account of it, a
   * sign-in to renew, or no workspace there (`WidgetSearchAnswer`), so it never reads as "no
   * widgets". A partial answer counts what couldn't be searched (`unsearched`) and where the person
   * may not search (`denied`). Throws when everything asked failed.
   */
  searchWidgets(query: string): Promise<WidgetSearchAnswer>;

  /**
   * List the outputs of all the user's workspaces. Used to display the Outputs page, which lets
   * the user find things they made without remembering which workspace they made them in.
   *
   * Served from an index in the user's own account which each workspace pushes to; a workspace
   * shared with the user contributes its outputs from the first time the user opens it (matching
   * when it appears in listGadgets()), and stops updating them if their access is revoked.
   * Provisional gadgets (still awaiting acceptance of a chat's changes) are never included.
   *
   * TODO: Pagination, sort options.
   */
  listOutputs(): Promise<ListOutputsResult>;

  /**
   * The deployment's standard output formats, in the order they should be offered -- what fills a
   * "New Document / New Slides / ..." menu. Empty when the deployment promotes none.
   *
   * These are ordinary blueprints an admin has promoted.
   */
  listOutputFormats(): Promise<OutputFormatOffer[]>;

  /** List all third-party services that this account can connect to. */
  listGatekeeperVendors(filter?: GatekeeperVendorFilter): Promise<GatekeeperVendorInfo[]>;

  /**
   * Connect this account to a specific account on a third-party service. Returns the URL which the
   * Workshop opens as a disowned popup to complete the authorization, plus the flow's nonce (see
   * `ConnectFlowStart`). When the flow finishes, the popup lands on the Workshop's own
   * /connect/handoff page, which redeems the handoff with completeConnectHandoff() over its own
   * session; only then is the account added to the list, which can be observed through
   * subscribeConnectedAccounts().
   *
   * `resourceUrlPatterns`, if given, limits the connection to the authorization needed for those
   * grantable resource types (those with `grantable`; see `SupportedResource`). If omitted,
   * authorization for all of the vendor's resource types is requested. An empty array is meaningful
   * and distinct from omitting it: it requests no resource authorization at all, which is how a
   * caller connects an account for a non-resource purpose (e.g. billing) without asking the user to
   * grant data access it will never use.
   */
  connectAccount(vendorId: string, resourceUrlPatterns?: string[]): Promise<ConnectFlowStart>;

  /**
   * Redeem a finished connect flow's handoff. Called by the Workshop's own /connect/handoff page
   * running in the popup, over the popup's session, which is the initiating user's (the SPA
   * authenticates as any Workshop tab does: from the shared localStorage token, or from the
   * Cloudflare Access identity in an Access deployment). `ticket` is the handoff ticket from the
   * page's URL fragment; `nonce` must be the one connectAccount() / reconnectAccount() /
   * ensureAccountResources() returned for the flow that produced the ticket, read from the popup's
   * own sessionStorage. Both are single-use. Activates the pending connect / reconnect /
   * ensure-resources grant, after which the account (or its restored credentials) appears via
   * subscribeConnectedAccounts(). Throws with a user-facing message if the ticket or nonce is
   * unknown to this user, already used, or expired, or they belong to different flows.
   */
  completeConnectHandoff(ticket: string, nonce: string): Promise<void>;

  /**
   * Ensure the authorization for the listed grantable resource types (by `urlPattern`) is granted
   * on a connected account, expanding if needed. Returns a flow to open as a disowned popup (as for
   * connectAccount()) to authorize them, or null if nothing was needed. Completion is redeemed via
   * completeConnectHandoff(); the updated grant is then observable via subscribeConnectedAccounts().
   */
  ensureAccountResources(accountId: number, resourceUrlPatterns: string[]): Promise<ConnectFlowStart | null>;

  /**
   * List the auto-provisioning ("ambient") gatekeepers the user can opt into right now: those set to
   * 'optional' by the admin that the user hasn't added yet. Rendered as an "Available" section on the
   * Connectors page. ('enabled' ones are already provisioned; 'disabled' ones aren't offered.) Returns
   * the same shape as listGatekeeperVendors (with no resources) so the connect UI handles both
   * identically, routing on `description.autoProvisionsAccount`.
   */
  listAddableGatekeepers(): Promise<GatekeeperVendorInfo[]>;

  /**
   * Opt into an ambient gatekeeper: mint its connected account for this user (no OAuth flow). Only
   * works while the vendor's mode is 'optional' (or 'enabled') and the user has no account yet; the
   * new account then appears via subscribeConnectedAccounts(). Throws otherwise.
   */
  provisionAmbientAccount(vendorId: string): Promise<void>;

  /**
   * Subscribe to the list of third-party accounts connected to the user's account.
   *
   * Dispose the returned stub to cancel the subscription.
   *
   * This is subscription-based because the flow to connect a new account completes in a separate
   * window. When it completes, we want the list of accounts in the Workshop UI to update
   * immediately, to give the user feedback that the account is now connected.
   */
  subscribeConnectedAccounts(
      subscriber: RpcStub<ConnectedAccountsSubscriber>, filter?: ConnectedAccountsFilter)
      : Promise<RpcStub<{}>>;

  /** Remove a connected account, revoking the token. */
  disconnectAccount(accountId: number): Promise<void>;

  /**
   * Get the UI used to choose a specific resource from a connected account.
   *
   * `accountId` is the user's connected account that provides this resource.
   * `resourceUrlPattern` is the `urlPattern` associated with the supported resource.
   */
  startResourceConfigurator(
    accountId: number,
    resourceUrlPattern: string,
  ): Promise<ResourceConfiguratorFrame>;

  /**
   * Remove a shared gadget from the user's home page listing. Does NOT revoke the user's
   * access -- if they open the gadget again (e.g., via link), it reappears on their home page.
   */
  dismissSharedGadget(gadgetId: string): Promise<void>;

  /**
   * List all blueprints created by the current user (from User DO). Useful for an audit
   * view in Settings.
   */
  listOwnBlueprints(): Promise<BlueprintUserSummary[]>;

  /** Return a blueprint created by the current user, or null if it is not owned by this user. */
  getOwnBlueprint(blueprintId: string): Promise<BlueprintUserSummary | null>;

  /**
   * List the blueprints currently in the user's library. This includes uploaded `.gadget`
   * archives (stored locally) and blueprints saved by reference from other publishers.
   */
  listLibraryBlueprints(): Promise<BlueprintLibrarySummary[]>;

  /**
   * Pin a blueprint for quick reuse on the home page. Pinning a public blueprint that isn't
   * already yours or in your library saves it to your library first.
   */
  setBlueprintPinned(blueprintId: string, pinned: boolean): Promise<void>;

  /** Returns whether the blueprint is pinned by the current user. */
  isBlueprintPinned(blueprintId: string): Promise<boolean>;

  /**
   * List the deployment-wide featured blueprints. This is served from a KV snapshot rather
   * than directly from the AdminSettings durable object.
   */
  listFeaturedBlueprints(): Promise<BlueprintPublicInfo[]>;

  /**
   * Add a blueprint to the user's library by reference, caching the current public metadata
   * snapshot for list rendering.
   */
  addBlueprintToLibrary(blueprintId: string): Promise<void>;

  /**
   * Remove a blueprint from the user's library. If the library entry was uploaded by the
   * current user, this also deletes the backing blueprint content from storage.
   */
  removeBlueprintFromLibrary(blueprintId: string): Promise<void>;

  /**
   * Returns info about whether the blueprint is in the user's library.
   * Returns null if not in library, or { uploaded } if it is.
   */
  isBlueprintInLibrary(blueprintId: string): Promise<{ uploaded: boolean } | null>;

  /**
   * Create a new gadget from a blueprint. Reads the blueprint from KV, downloads code from
   * R2, creates a new Overseer DO, initializes it with the blueprint's code, and creates
   * gatekeepers from the provided binding assignments.
   *
   * Every required binding in the blueprint must have a corresponding entry in `bindings`,
   * keyed by binding name. Throws if any are missing or if accountId/modelId are invalid.
   *
   * The returned Overseer can be used immediately (pipelining-friendly).
   *
   * The new workspace is an install: it takes the kind the installed version was published as and
   * records where it came from (`GadgetMetadata.installedFrom`). `options` pins a version (default:
   * the current one) and states the kind the caller expects; either one not matching throws before
   * anything is created. Later republishes never change the install (see `Overseer.upgradeInstall`).
   */
  newGadgetFromBlueprint(
    blueprintId: string,
    bindings: Record<string, BlueprintBindingAssignment>,
    options?: BlueprintInstallOptions
  ): Promise<RpcStub<Overseer>>;

  /**
   * Delete a blueprint that the user owns. Works even if the source gadget has been deleted
   * (operates on User DO + KV directly).
   */
  deleteOrphanedBlueprint(blueprintId: string): Promise<void>;

  /**
   * Import a `.gadget` archive from another Workshop instance. The imported blueprint is stored
   * as a local blueprint owned by the current user.
   */
  importBlueprint(archive: ReadableStream<Uint8Array>): Promise<string>;

  /**
   * Blueprint metadata as a signed-in person of this deployment reads it: any blueprint whose id
   * they hold, published or not, since `newGadgetFromBlueprint` installs by id inside the
   * deployment. Returns null if it doesn't exist. Reaching beyond the deployment is
   * `PublicApi.getBlueprint`'s rule, not this one.
   */
  getBlueprintInfo(blueprintId: string): Promise<BlueprintPublicInfo | null>;

  /**
   * A blueprint's screenshot, for the same audience as `getBlueprintInfo`: any blueprint whose id
   * the signed-in person holds. Null if the blueprint or its screenshot doesn't exist. The
   * `screenshotUrl` route serves only what reaches beyond the deployment (see
   * `BlueprintPublicInfo.screenshotUrl`), so signed-in surfaces read screenshots through this.
   */
  getBlueprintScreenshot(blueprintId: string): Promise<BlueprintScreenshotUpload | null>;

  // --- Publication (InferOps docs/human/architecture/inferos/feature-capabilities.md, "Publication destinations") ---

  /**
   * Ask a deployment admin to publish the current version of one of the caller's own published
   * blueprints to `destination`. Appends a requested record pinning that version, and returns it.
   * Refused with `PUBLICATION_ERROR_CODES.widgetFlagOff` / `appFlagOff` while the version's kind
   * has its flag off. Nothing becomes reachable until an admin approves it.
   */
  requestPublication(blueprintId: string, destination: PublicationDestination)
      : Promise<PublicationRecord>;

  /** The caller's own publication records, requested, active, suspended and withdrawn, newest first. */
  listOwnPublications(): Promise<PublicationRecord[]>;

  /**
   * Withdraw one of the caller's own publication records, or cancel their request. Stops new reach
   * at once; it cannot uninstall copies or recall downloaded archives. Withdrawing a record that is
   * already withdrawn changes nothing. Refused while the kind's flag is off.
   */
  withdrawPublication(recordId: string, reason: string): Promise<PublicationRecord>;

  /**
   * Re-authenticate a connected account whose credentials have expired (or may be about to
   * expire). Returns a flow to open as a disowned popup (as for connectAccount()). Once the OAuth
   * flow completes and the popup's /connect/handoff page redeems the handoff via
   * completeConnectHandoff(), the account is updated and subscribers are notified with
   * credentialsValid: true.
   */
  reconnectAccount(accountId: number): Promise<ConnectFlowStart>;

  // --- Gatekeeper management apps ---

  /**
   * List the gatekeepers that expose a full-page management UI (VendorDescription.providesUi) and are
   * available to this user. The Workshop renders a nav entry + page per entry. Independent of whether
   * the gatekeeper is a singleton.
   */
  listGatekeeperApps(): Promise<GatekeeperAppInfo[]>;

  /**
   * Get the app frame (self-contained iframe HTML + the gatekeeper's `ui` capability) for the given
   * gatekeeper id, or null if there is no such UI-providing gatekeeper. The Workshop hosts the HTML
   * in a sandboxed iframe and exposes `ui` to it over a MessagePort RPC session.
   */
  getGatekeeperApp(id: string): Promise<GatekeeperUiFrame | null>;

  /**
   * Whether the current user may `build` or `publish` configuration other people use, as the
   * deployment's SHARED_CONFIGURATION_GATEKEEPER decides it now through their own connected
   * account; true when the deployment names none. For the client to decide whether to offer
   * sharing and publishing. It grants nothing: the kernel asks again at every such call.
   */
  holdsSharedConfiguration(action: SharedConfigurationAction): Promise<boolean>;

  // --- Deployment admin ---

  /**
   * Whether the current user is a deployment admin. Used by the client to decide whether to show
   * the admin UI.
   */
  amIAdmin(): Promise<boolean>;

  /**
   * Returns a capability for managing deployment-wide admin settings, or null when the caller is not
   * an admin. The access check happens once here, so the returned stub's methods need no per-call
   * checks. (Authentication config — sign-in providers, password login — is intentionally not
   * managed here; it stays env-var driven.)
   */
  getAdminApi(): Promise<RpcStub<AdminApi> | null>;

  /**
   * Returns the caller's operate session: exactly one per person, created on first use and shared
   * live by every tab and device they open. See `OperateSession`.
   */
  getOperateSession(): Promise<RpcStub<OperateSession>>;

  // TODO:
  // - Edit permissions on a connected account.
}

/** Describes a gatekeeper's management app, for the Workshop nav + page. */
export type GatekeeperAppInfo = {
  /**
   * The vendor id (the GATEKEEPER_<ID> binding suffix, lowercased), used as the URL slug at
   * /gatekeepers/$id. This is the vendor, not a specific account: it assumes one management-UI
   * account per vendor per user, which holds for today's auto-provisioned singletons.
   */
  id: string;
  /** Title for the nav entry / page header. */
  title: string;
  /** Optional icon. */
  icon?: AvatarImage;
};

// ---------------------------------------------------------------------------
// Context Library — pluggable separate worker (packages/gatekeeper-context)
// ---------------------------------------------------------------------------
//
// The Context Library lives in its own Worker, bound as the auto-provisioned gatekeeper
// GATEKEEPER_CONTEXT. Core implements none of its logic and owns none of its types (those live in
// the gatekeeper package): the account mints a management capability (the iframe app's `ui`, treated
// opaquely here) and a read session (the agent read-path, auto-provided as an unnamed capsule).

/** Maximum length (characters) of the admin announcement / banner text. */
export const MAX_ANNOUNCEMENT_LENGTH = 2000;

/**
 * Accent colors available for the full-width announcement banner. Soft status tints plus the brand
 * color, so a banner need not look like an alert.
 */
export type BannerColor = 'neutral' | 'info' | 'success' | 'warning' | 'danger' | 'brand';

export const BANNER_COLORS: BannerColor[] =
    ['neutral', 'info', 'success', 'warning', 'danger', 'brand'];

export const DEFAULT_BANNER_COLOR: BannerColor = 'info';

export function isBannerColor(value: unknown): value is BannerColor {
  return typeof value === 'string' && (BANNER_COLORS as string[]).includes(value);
}

/** The deployment-wide full-width banner configuration. */
export type BannerConfig = {
  /** Banner text (Markdown supported). Empty string hides the banner. */
  text: string;
  /** Accent color. */
  color: BannerColor;
};

/**
 * Whether `value` is a valid 3- or 6-digit hex color (e.g. "#abc" or "#aabbcc"). Used to validate
 * the admin accent color before it's interpolated into CSS, preventing CSS injection.
 */
export function isHexColor(value: unknown): value is string {
  return typeof value === 'string' && /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(value);
}

/** A single gatekeeper resource type in the admin resource-config UI. */
export type AdminResource = {
  /** The resource's urlPattern, used as its stable identifier. */
  urlPattern: string;
  title: string;
  description: string;
  icon?: AvatarImage;
  /** Whether this resource is currently enabled (not in the admin disabled set). */
  enabled: boolean;
};

/**
 * Provisioning mode for an auto-provisioning ("ambient") gatekeeper — one that mints a connected
 * account with no OAuth flow (VendorDescription.autoProvisionsAccount), e.g. the Context Library:
 *   - 'disabled': not available; no account is provisioned and any existing one is dormant.
 *   - 'optional': users opt in from the Connectors page; not forced on anyone (the default).
 *   - 'enabled':  auto-provisioned for every user (forced); they can't remove it.
 */
export const AMBIENT_GATEKEEPER_MODES = ['disabled', 'optional', 'enabled'] as const;
export type AmbientGatekeeperMode = typeof AMBIENT_GATEKEEPER_MODES[number];

export function isAmbientGatekeeperMode(value: unknown): value is AmbientGatekeeperMode {
  return AMBIENT_GATEKEEPER_MODES.includes(value as AmbientGatekeeperMode);
}

/**
 * A bound gatekeeper in the admin gatekeeper-config UI, discriminated by `autoProvisions`:
 *   - an ordinary OAuth/resource gatekeeper has a binary `enabled` flag and `resources` to toggle;
 *   - an auto-provisioning ("ambient") gatekeeper has a three-state `ambientMode` and no resources.
 */
export type AdminResourceVendor = {
  vendorId: string;
  displayName: string;
  logo?: AvatarImage;
} & (
  | { autoProvisions: false; enabled: boolean; resources: AdminResource[] }
  | { autoProvisions: true; ambientMode: AmbientGatekeeperMode }
);

/**
 * One item of a workspace's deployment readiness (FAC-144, `Overseer.getWorkspaceReadiness`):
 * `ready`; `attention`, something a builder here can do (`action` says what); or `blocked`, which
 * waits on the deployment itself, such as an InferOps resource kind turned off. Computed from what
 * the workspace holds when asked, never from what a page shows.
 */
export type WorkspaceReadinessItem = {
  name: "inferops-connection" | "records-binding" | "workflow-policy-binding" | "published-console";
  status: "ready" | "attention" | "blocked";
  /** What the server found, in its own words. */
  detail: string;
  /** What to do next, or null when the item is ready. */
  action: string | null;
};

/**
 * A workspace's deployment readiness (FAC-144): its items, and `deploymentReady` only when every
 * item is ready. It is this InferOS workspace's side only; the company's InferOps side (people,
 * model, flags) is InferOps' own `company.readiness`.
 */
export type WorkspaceReadiness = {
  deploymentReady: boolean;
  items: WorkspaceReadinessItem[];
};

/**
 * A connectable third-party service: its vendor id, display metadata, and the resource types it
 * offers (empty for an auto-provisioning gatekeeper like the Context Library). Returned by both
 * listGatekeeperVendors and listAddableGatekeepers so the connect UI treats both uniformly.
 */
export type GatekeeperVendorInfo = {
  id: string;
  description: VendorDescription;
  supportedResources: SupportedResource[];
  /**
   * Present when a bound gatekeeper could not be queried. UIs should surface this to the user but
   * not offer it as connectable.
   */
  unavailable?: boolean;
};

/** Maximum length (characters) of the admin-authored agent system-prompt instructions. */
export const MAX_INSTANCE_INSTRUCTIONS_LENGTH = 8000;

/** Maximum length (characters) of the admin-authored site name shown next to the top-bar logo. */
export const MAX_SITE_NAME_LENGTH = 40;

/**
 * What this deployment calls itself when the admin has not set a custom `siteName`. Also the
 * product's own name, so it appears in prose the server and UI address to the user.
 */
export const DEFAULT_SITE_NAME = "InferOS";

/**
 * The name to display for this deployment. Accepts an unset or not-yet-loaded `siteName` so both
 * the server (reading admin config) and the client (reading ServerConfig) resolve it identically.
 */
export function resolveSiteName(siteName: string | undefined): string {
  return (siteName ?? "").trim() || DEFAULT_SITE_NAME;
}

/** Maximum byte length of an admin-uploaded site logo after browser-side PNG conversion. */
export const MAX_SITE_LOGO_BYTES = 256 * 1024;

/** Maximum width or height of an admin-uploaded site logo in pixels. */
export const MAX_SITE_LOGO_DIMENSION = 512;

/** All admin-managed deployment settings, returned by AdminApi.getSettings() for the admin UI. */
export type AdminSettingsView = {
  /** Fallback theme for browsers without an explicit preference; absent on older deployments. */
  defaultTheme?: DefaultThemeMode;
  /** Workshop listing density; omitted means comfortable. Gadget layouts are independent. */
  displayDensity?: DisplayDensity;
  /** Whether new account signups are allowed. */
  signupsEnabled: boolean;
  /** Whether users may search the user directory to find collaborators. */
  userSearchEnabled: boolean;
  /** Site name shown next to the top-bar logo ("" falls back to DEFAULT_SITE_NAME). */
  siteName: string;
  /** Custom deployment logo, or undefined to use the default Cloudflare OS mark. */
  siteLogo?: AvatarImage;
  /** Agent system-prompt instructions ("" when unset). */
  instanceInstructions: string;
  /** Top-bar notice text ("" when unset). */
  announcement: string;
  /** Full-width banner (text + accent color). */
  banner: BannerConfig;
  /** Accent color hex, or "" for the default theme. */
  accentColor: string;
  /** Every bound gatekeeper and its resource types, with enabled state (not hidden when disabled). */
  resourceVendors: AdminResourceVendor[];
  /** The blueprints promoted as standard output formats, in menu order (including disabled ones). */
  formats: AdminFormat[];
};

/**
 * One promoted blueprint, as the admin Formats panel sees it: the deployment's curation plus
 * enough of the blueprint to show what is being curated.
 */
export type AdminFormat = {
  blueprintId: string;

  blueprintTitle: string;

  /**
   * The blueprint's own description, which is the rest of the catalog entry the agent reads;
   * `agentHint` is only its last line.
   */
  blueprintDescription: string;

  /** Presentation after the deployment's overrides are applied. */
  output?: BlueprintOutput;

  /** What the blueprint itself declares, so the panel can show which fields are overridden. */
  declared?: BlueprintOutput;

  /** The deployment's presentation overrides, if any. */
  overrides?: Partial<BlueprintOutput>;

  enabled: boolean;

  /** One line telling the agent when to prefer this format. */
  agentHint: string;

  /**
   * The promoted blueprint no longer exists (deleted after promotion). Such an entry is skipped
   * everywhere else; the panel surfaces it so the admin can remove it.
   */
  missing: boolean;

  /**
   * The blueprint ships with the deployment (see packages/bundled-blueprints and the
   * BUNDLED_BLUEPRINTS the backend's build generates from it), so an upgrade can replace its contents. Curation stays the admin's: an upgrade never re-promotes something they
   * removed, nor resets their overrides.
   */
  bundled: boolean;
};

/** Deployment fallback used when a browser has no explicit theme preference. */
export type DefaultThemeMode = "system" | "light" | "dark";

/** Curated spacing for Workshop workspace and Explore listings. */
export type DisplayDensity = "comfortable" | "compact";

/** Initial soft settings for a deployment; this never configures authentication or resource grants. */
export interface DeploymentProfile {
  /** Display name, at most MAX_SITE_NAME_LENGTH characters; empty keeps the default name. */
  siteName: string;
  /** Agent instructions, at most MAX_INSTANCE_INSTRUCTIONS_LENGTH characters. */
  instanceInstructions: string;
  /** Initial fallback theme; omitted means system. Browser preferences take precedence. */
  defaultTheme?: DefaultThemeMode;
  /** Workshop listing density; omitted means comfortable. Gadget layouts are independent. */
  displayDensity?: DisplayDensity;
}

/** What one subject pass (`AdminApi.bindAccountSubjects`, ADR 0019) did. */
export type AccountSubjectPass = {
  /** Email-keyed accounts looked at. */
  checked: number;
  /** Accounts this pass bound to their subject. */
  bound: number;
  /** Accounts already bound to the subject their connection names, left as they were. */
  alreadyBound: number;
  /** Accounts whose subject the directory sends to another account, or that another subject holds; left unbound. */
  conflicts: number;
};

/**
 * Which kept InferEval capture events an admin export selects: one run's (`runId`), or else those
 * observed in `[since, until)` (each end open when omitted). `limit` is at most 1000, the default.
 */
export type InferEvalCaptureExportQuery = {
  /** One run's events, by its `run_id`. Takes precedence over the time window. */
  runId?: string;
  /** The window's inclusive start, by each event's `observed_at`. */
  since?: Date;
  /** The window's exclusive end, by each event's `observed_at`. */
  until?: Date;
  /** The most events to return, 1 to 1000 (default 1000). */
  limit?: number;
};

/**
 * Kept InferEval capture events, exactly as the collector encoded them: one
 * `operational-event.v1` per line (JSONL), the format `infereval:collection inspect` reads.
 */
export type InferEvalCaptureExport = {
  /** The events, one per line, in the order they were kept. */
  jsonl: string;
  /** How many events `jsonl` holds. */
  count: number;
  /** Whether more events matched than the limit let through. */
  truncated: boolean;
};

/**
 * Capability for managing deployment-wide admin settings, obtained via
 * AuthenticatedApi.getAdminApi() (which is null for non-admins). The access check happens when the
 * capability is minted, so these methods don't re-check. Covers branding, agent instructions, and
 * which gatekeeper connectors/resources are offered — NOT authentication config (that's env-var
 * driven). Each setter throws on invalid input.
 */
export interface AdminApi {
  /** Read all admin-managed settings for the admin UI in one call. */
  getSettings(): Promise<AdminSettingsView>;

  /**
   * Export the InferEval capture events this deployment's spool keeps (FAC-451), for one run or a
   * time window, at most 1000 at a time. The spool is the only copy: nothing is uploaded off the
   * deployment's account, so an export is how evidence leaves it.
   */
  exportInferEvalCapture(query: InferEvalCaptureExportQuery): Promise<InferEvalCaptureExport>;

  /**
   * Initialize deployment branding/instructions once. Returns "initialized" when applied,
   * "preserved" when a target setting was already customized, or "already-initialized" on rerun.
   * Existing customizations are never overwritten. All outcomes consume initialization; later
   * changes use the ordinary admin setters. Rejects the same length limits as those setters.
   */
  initializeProfile(profile: DeploymentProfile): Promise<"initialized" | "preserved" | "already-initialized">;

  /** Set the fallback theme for browsers without a saved preference. Applies on their next connection. */
  setDefaultTheme(mode: DefaultThemeMode): Promise<void>;

  /** Set Workshop listing spacing. Applies on the next client connection. */
  setDisplayDensity(density: DisplayDensity): Promise<void>;

  /** Enable or disable new account signups. Existing users can still log in while signups are closed. */
  setSignupsEnabled(enabled: boolean): Promise<void>;

  /**
   * The one-off subject pass (ADR 0019, FAC-165): binds each email-keyed account that holds an
   * InferOps connection vouching its own address to the InferOps principal behind it, so an email
   * change later keeps the account. Creates no account; running it again binds nothing new.
   */
  bindAccountSubjects(): Promise<AccountSubjectPass>;

  /**
   * Enable or disable user directory search. The directory itself is maintained
   * either way, and this switch just controls user access.
   */
  setUserSearchEnabled(enabled: boolean): Promise<void>;

  /**
   * Set the site name shown next to the top-bar logo. Pass "" to reset to DEFAULT_SITE_NAME.
   * Rejects over MAX_SITE_NAME_LENGTH.
   */
  setSiteName(name: string): Promise<void>;

  /** Set the deployment logo from browser-rasterized PNG bytes and return its canonical public
   * image, or undefined after reset. Pass null to restore the default Cloudflare OS mark. The
   * caller must supply decodable PNG data; the server enforces its header, size, and dimensions. */
  setSiteLogo(data: Uint8Array | null): Promise<AvatarImage | undefined>;

  /** Replace the agent system-prompt instructions. Pass "" to clear. Rejects over MAX_INSTANCE_INSTRUCTIONS_LENGTH. */
  setInstanceInstructions(text: string): Promise<void>;

  /**
   * Enable or disable a single gatekeeper resource type, keyed by vendor id + resource urlPattern.
   * Soft enforcement: disabling hides the resource from the connect UI, the resource picker, and the
   * agent; it doesn't revoke a capability a gadget already holds.
   */
  setResourceEnabled(vendorId: string, urlPattern: string, enabled: boolean): Promise<void>;

  /**
   * Set a gatekeeper's availability. For an auto-provisioning ("ambient") gatekeeper, `mode` is the
   * full three-state (disabled / optional / enabled); for an ordinary gatekeeper only 'disabled' /
   * 'enabled' are valid ('optional' is rejected). Soft enforcement: it doesn't revoke a capability a
   * gadget already holds, and 'disabled' leaves an ambient account's data dormant rather than deleting
   * it.
   */
  setGatekeeperMode(vendorId: string, mode: AmbientGatekeeperMode): Promise<void>;

  /**
   * Set the top-bar notice (centered text in the top navigation bar). Pass "" to clear. Rejects over
   * MAX_ANNOUNCEMENT_LENGTH.
   */
  setAnnouncement(text: string): Promise<void>;

  /**
   * Set the full-width banner. Pass an empty text to hide it. Rejects over MAX_ANNOUNCEMENT_LENGTH or
   * an invalid color.
   */
  setBanner(text: string, color: BannerColor): Promise<void>;

  /**
   * Set the deployment accent color (hex, e.g. "#3b82f6"). Pass "" to reset to the default theme.
   * Rejects an invalid hex color.
   */
  setAccentColor(color: string): Promise<void>;

  /**
   * Returns whether the blueprint is featured on the deployment. Returns null when the blueprint
   * can't be featured (e.g. it isn't a listable blueprint).
   */
  isBlueprintFeatured(blueprintId: string): Promise<boolean | null>;

  /**
   * Mark or unmark a blueprint as featured on the deployment. Featuring is refused with
   * `PUBLICATION_ERROR_CODES.notPublished` unless the blueprint's current version has an active
   * `deployment` publication; unfeaturing is always allowed.
   */
  setBlueprintFeatured(blueprintId: string, featured: boolean): Promise<void>;

  // --- Publication review ---

  /** Every publication record on the deployment, newest first, as mirrored for review. */
  listPublications(): Promise<PublicationRecord[]>;

  /**
   * Approve a requested publication, making it active. Refused while the kind's flag is off, when
   * the blueprint has moved past the pinned version (`artifactChanged`), and when the approver
   * requested it themselves unless `PUBLICATION_SELF_APPROVAL` is on (the record then says
   * `selfApproved`). Approving replaces, by withdrawing, the blueprint's earlier active record for
   * the same destination. A `deployment` approval also features the blueprint.
   */
  approvePublication(recordId: string): Promise<PublicationRecord>;

  /**
   * Re-confirm an approved record that its flag suspended (status `unconfirmed`), so it reaches
   * its audience again. The same checks as `approvePublication` apply.
   */
  confirmPublication(recordId: string): Promise<PublicationRecord>;

  /**
   * Withdraw a publication, or refuse a request. Stops new reach at once; it cannot uninstall
   * copies or recall downloaded archives. Refused while the kind's flag is off.
   */
  withdrawPublication(recordId: string, reason: string): Promise<PublicationRecord>;

  // --- Standard output formats ---
  //
  // Promotion is what makes a blueprint one of the deployment's standard formats: offered in the
  // "New ..." menu and listed first for the agent. A blueprint declaring what it produces is
  // presentation, and never enough on its own.

  /**
   * Offer a blueprint as a standard format, appended last in menu order. Throws if the blueprint
   * doesn't exist. Promoting one that already is leaves its curation and menu position alone, so
   * that retrying a promotion whose mirror write failed repairs it rather than being refused.
   */
  promoteFormat(blueprintId: string): Promise<void>;

  /**
   * Stop offering a blueprint as a standard format, and forget the deployment's curation of it.
   * The blueprint itself is untouched.
   *
   * Refused for a bundled blueprint (see `AdminFormat.bundled`), which the deployment installed
   * and will reinstall: `enabled: false` withdraws it without discarding the admin's overrides,
   * hint and menu position.
   */
  removeFormat(blueprintId: string): Promise<void>;

  /**
   * Update one promoted format. Only the provided fields change. `agentHint: ""` clears the hint;
   * an `overrides` field set to null reverts that field to the blueprint's own declaration.
   */
  updateFormat(blueprintId: string, patch: AdminFormatPatch): Promise<void>;

  /** Reorder the menu. `blueprintIds` must be a permutation of the currently promoted ids. */
  setFormatOrder(blueprintIds: string[]): Promise<void>;
}

/** A partial edit to one promoted format. Absent fields are left alone. */
export type AdminFormatPatch = {
  enabled?: boolean;
  agentHint?: string;
  /**
   * Per-field presentation overrides. A field set to null reverts to the blueprint's declaration;
   * a field left absent is unchanged.
   */
  overrides?: {[K in keyof BlueprintOutput]?: BlueprintOutput[K] | null};
};

/**
 * A gatekeeper vendor offered as a sign-in method. The login/signup pages render a "Continue with
 * ..." button per entry, alongside (never replacing) username/password. Built from auth-capable
 * gatekeepers (VendorDescription.providesAuth) that are in the deployment's auth allowlist.
 */
export type AuthVendorInfo = {
  /** The gatekeeper vendor id (the GATEKEEPER_<NAME> binding suffix, lowercased), e.g. "google". */
  vendorId: string;
  /** Display name, logo, and brand color from the gatekeeper's VendorDescription. */
  displayName: string;
  logo?: AvatarImage;
  color?: string;
  /** The button's whole text when the vendor names one (VendorDescription.signInLabel). */
  signInLabel?: string;
  /**
   * The text of a second button that asks the provider for its account chooser, when the vendor
   * offers one (VendorDescription.chooseAccountLabel); see `startGatekeeperLogin`'s `chooseAccount`.
   */
  chooseAccountLabel?: string;
};

/**
 * Deployment-level configuration that the client needs at boot to decide what UI to render.
 * Returned by `PublicApi.getServerConfig()`. Contains no secrets.
 */
export type ServerConfig = {
  /** Structural installation capabilities; absent on older deployments means both disabled. */
  canvasFeatures?: {
    /** The composition UI may be offered to workspace builders. Never grants resource authority. */
    composableViews: boolean;
    /** Saved definitions are available only when both installation flags are enabled. */
    durableViews: boolean;
    /**
     * What composition offers: addable widget kinds, blueprint widgets and screen templates.
     * Absent on older deployments, which offer every kind and nothing else.
     */
    catalog?: CanvasCatalog;
  };
  /**
   * Which publication flags are on (env-driven, never admin-configured), and whether an admin may
   * approve their own request. Absent on older deployments, which means every flag is off.
   */
  publication?: {
    flags: Record<PublicationFlag, boolean>;
    selfApproval: boolean;
  };
  /**
   * Whether host boards are on for this installation (`INFEROPS_HOST_BOARDS`, env-driven). Read
   * only: it grants nothing, and the server checks the switch itself. Absent means off.
   */
  hostBoards?: boolean;
  /**
   * Whether bound views are on for this installation (`INFEROPS_BOUND_VIEWS`, only while host
   * boards are). Read only, like `hostBoards`. Absent means off.
   */
  boundViews?: boolean;
  /** Deployment fallback theme; an explicit browser preference wins. Absent means system. */
  defaultTheme?: DefaultThemeMode;
  /** Workshop listing density; omitted means comfortable. Gadget layouts are independent. */
  displayDensity?: DisplayDensity;
  /**
   * Auth-capable, allowlisted gatekeeper vendors offered as sign-in methods. Empty when none are
   * configured (password-only).
   */
  authVendors: AuthVendorInfo[];

  /**
   * Whether username/password login is available. Defaults to true; an installation can disable it
   * (DISABLE_PASSWORD_AUTH) to be OAuth-only. Forced true if no auth vendor is configured, to avoid
   * locking everyone out.
   */
  passwordAuthEnabled: boolean;

  /**
   * Whether the optional Cloudflare free-tier limits + top-up flow is enabled. When false (the
   * default, e.g. self-hosted), usage is unlimited and the credits UI is hidden.
   */
  cloudflareLimitsEnabled: boolean;

  /**
   * Whether new account signups are allowed (admin-configurable, default true). The signup page
   * hides the create-account form when false.
   */
  signupsEnabled: boolean;

  /**
   * Whether users may search the user directory to find collaborators. When not explicitly
   * configured, this defaults to the opposite of `signupsEnabled`. When false the share UI offers
   * only an exact username/email field.
   */
  userSearchEnabled: boolean;

  /**
   * Site name shown next to the top-bar logo (admin-configurable). Empty falls back to
   * DEFAULT_SITE_NAME.
   */
  siteName: string;

  /** Custom deployment logo, or undefined to use the default Cloudflare OS mark. */
  siteLogo?: AvatarImage;

  /** Deployment-wide top-bar notice (centered text in the top navigation bar). Empty when none is set. */
  announcement: string;

  /** Deployment-wide full-width banner shown across the top of the app. Empty text hides it. */
  banner: string;
  bannerColor: BannerColor;

  /**
   * Deployment accent (brand) color as a hex string, or "" to use the default theme. The client
   * overrides the brand CSS variables with this (and derived shades) at runtime.
   */
  accentColor: string;
};

/**
 * Usage + Cloudflare-connection status for the optional limits flow. Returned by
 * `AuthenticatedApi.getCloudflareUsage()`.
 */
export type CloudflareUsageInfo = {
  /** Whether the limits flow is enabled at all. When false, the rest is informational only. */
  cloudflareLimitsEnabled: boolean;
  /** When true, the user has unlimited access (limits disabled) and counters are not tracked. */
  unlimited: boolean;

  /** Free-tier daily usage. */
  dailyUsed: number;
  dailyLimit: number;
  remaining: number;
  /** ISO timestamp when the daily window resets. */
  resetAt?: string;

  /** Whether the user has connected a Cloudflare account. */
  connected: boolean;
  /** The connected account's AI Gateway credit balance (USD), or null if unknown/not connected. */
  balance: number | null;
  accountId?: string;
  accountName?: string;
  /**
   * True when connected but the user has multiple Cloudflare accounts and must pick which one to
   * bill before usage can proceed. The client should prompt with selectCloudflareAccount().
   */
  needsAccountSelection?: boolean;
};

/** A Cloudflare account available to a connected user. Returned by `listCloudflareAccounts()`. */
export type CloudflareAccountOption = {
  accountId: string;
  accountName: string;
};

/** Supported AI providers. */
export type AiModelProvider = "openai" | "anthropic" | "google" | "cloudflare" | "ollama";

/** Information about the AI gateway configuration. Returned by `AuthenticatedApi.getAiConfig()`. */
export type AiGatewayInfo = {
  enabled: true;
  enabledProviders: AiModelProvider[];
} | {
  enabled: false;
};

/** Configuration specifying how to connect to an AI model provider. */
export type ApiKeyModelConfig = {
  /** Explicit api-key billing bypasses gateways; absent on legacy provider/gateway configurations. */
  billing?: "api-key";
  /** Which AI provider hosts the model? */
  provider: AiModelProvider;

  /** Name of the specific model, as specified to the provider's API. */
  model: string;

  /**
   * Secret API token for the respective provider, for billing purposes. For providers "anthropic",
   * "openai", and "ollama", an empty token means no key is sent at all, e.g. because a proxy
   * authenticated through `extraHeaders` supplies its own.
   */
  apiToken: string;

  /**
   * Cloudflare account ID owning the Workers AI deployment the token authorizes. Required for
   * provider "cloudflare" (whose REST endpoint is account-scoped); unused for other providers.
   */
  accountId?: string;

  /**
   * URL of the API. If not specified, use the default for the provider. Overriding the URL is
   * useful in order to use AI proxy products like Cloudflare's AI gateway, or even to use an
   * alternative provider that provides a compatible API.
   */
  apiUrl?: string;

  /**
   * Additional HTTP headers to send with every request to the provider, keyed by header name.
   * These override the provider's default headers of the same name (including authentication
   * headers), which is useful for proxies that require their own credentials. Like `apiToken`
   * and `apiUrl`, these are ignored when the Workshop routes requests through its own AI
   * Gateway configuration rather than contacting the provider directly.
   */
  extraHeaders?: Record<string, string>;

  /**
   * The maximum tokens one request may total, overriding the Workshop's built-in value for this
   * model. Useful for a model the Workshop doesn't know, which is otherwise assumed to be small.
   */
  contextWindow?: number;

  /**
   * Overrides the built-in response cap for this model. Like `outputLimit` in the suggested-model
   * table, it is both the requested response cap and the space reserved for it in the window.
   */
  outputLimit?: number;

  /**
   * True when this registration is a scripted or simulated stand-in rather than a real model (as
   * `pnpm dev:setup --mock-model` registers). Declared by whoever registers it, never inferred
   * from a name: an install into a workspace that is not test-only refuses an AI-model binding to
   * it (see `Overseer.installBlueprint`).
   */
  mock?: boolean;
};

/** An OpenAI model billed only to one explicitly selected ChatGPT registration. */
export type ChatGptPlanModelConfig = {
  /** Explicit plan routing, evaluated before gateway routing. */
  billing: "chatgpt-plan";
  /** ChatGPT plan usage supports the OpenAI Responses provider. */
  provider: "openai";
  /** Slug from this registration's model catalog. */
  model: string;
  /** Opaque registration owned by the initiating Workshop user. */
  registrationId: string;
  /** Optional local context budget; never sent as an API output cap. */
  contextWindow?: number;
  /** Local space reserved for the response; never sent to OpenAI. */
  outputLimit?: number;
  /** OAuth credentials cannot be embedded in model records. */
  apiToken?: never;
  /** Plan requests always target OpenAI through the local companion. */
  apiUrl?: never;
  /** Caller-supplied credentials or headers are prohibited on this route. */
  extraHeaders?: never;
  /** Cloudflare billing accounts do not apply to ChatGPT plans. */
  accountId?: never;
};

/** Explicit model connection, with legacy provider configurations remaining valid unchanged. */
export type AiModelConfig = ApiKeyModelConfig | ChatGptPlanModelConfig;

/**
 * An `AiModelConfig` whose secrets may be withheld, so that a stored configuration can be shown
 * and edited without the client ever receiving its secrets. As returned by
 * `AuthenticatedApi.getModelConfig()`, a `null` secret is a non-empty value that was withheld. As
 * passed to `AuthenticatedApi.updateModel()` or `addModel()`, a `null` secret keeps (or copies)
 * the stored value.
 */
export type RedactedAiModelConfig = ChatGptPlanModelConfig | (Omit<ApiKeyModelConfig, "apiToken" | "extraHeaders"> & {
  /** `AiModelConfig.apiToken`, or null if withheld. */
  apiToken: string | null;

  /** `AiModelConfig.extraHeaders`, with each value null if withheld. */
  extraHeaders?: Record<string, string | null>;
});

/**
 * Workers AI adds the response cap to the prompt and rejects a request whose total exceeds the
 * model's window, so every Cloudflare model reserves this much of it for the response.
 */
export const WORKERS_AI_OUTPUT_LIMIT = 32768;

/** One entry of SUGGESTED_MODELS. */
type SuggestedModel = {
  name: string;

  /** The maximum tokens one request may total. */
  contextWindow: number;

  /** When present, both the requested response cap and the space reserved for it. */
  outputLimit?: number;

  /**
   * When present, the preferred prompt budget used for compaction, below the model's hard context
   * window. Can avoid long-context pricing (GPT-5.6 doubles above 272K) while retaining the full
   * window as the hard limit.
   */
  compactionInputBudget?: number;

  /**
   * Still resolvable for stored references, not offered in pickers. Set on models superseded by
   * a newer one, which chats, spawners, and preferences created earlier may still name.
   */
  hidden?: true;
};

// The literal is kept apart from the export so SuggestedModelId can derive the model ids from it.
const SUGGESTED_MODEL_CATALOG = {
  "cloudflare": {
    "@cf/moonshotai/kimi-k2.7-code": {
      name: "Kimi K2.7 Code (Workers AI)", contextWindow: 262144,
      outputLimit: WORKERS_AI_OUTPUT_LIMIT,
    },
    "@cf/zai-org/glm-5.2": {
      name: "GLM 5.2 (Workers AI)", contextWindow: 262144, outputLimit: WORKERS_AI_OUTPUT_LIMIT,
    },
    "@cf/zai-org/glm-5.3-flash": {
      name: "GLM 5.3 Flash (Workers AI)", contextWindow: 1048576,
      outputLimit: WORKERS_AI_OUTPUT_LIMIT,
    },
    "@cf/deepseek-ai/deepseek-v4-pro-0813": {
      name: "DeepSeek V4 Pro 0813 (Workers AI)", contextWindow: 1048576,
      outputLimit: WORKERS_AI_OUTPUT_LIMIT,
    },
  },
  "anthropic": {
    "claude-opus-5-5": {name: "Claude Opus 5.5", contextWindow: 1000000},
    "claude-sonnet-5-5": {name: "Claude Sonnet 5.5", contextWindow: 1000000},
    "claude-fable-5-1": {name: "Claude Fable 5.1", contextWindow: 1000000},
    "claude-opus-5": {name: "Claude Opus 5", contextWindow: 1000000, hidden: true},
    "claude-sonnet-5": {name: "Claude Sonnet 5", contextWindow: 1000000, hidden: true},
    "claude-haiku-4-5": {name: "Claude Haiku 4.5", contextWindow: 200000},
    // Not in pi's bundled catalog yet, so both limits are stated here, conservatively.
    "claude-haiku-5-5": {name: "Claude Haiku 5.5", contextWindow: 200000, outputLimit: 16000},
  },
  "openai": {
    // pi's GPT-6 catalog reports a 272K window, but these models support 1.05M. Use 272K as the
    // preferred compaction budget, not as the hard context limit.
    "gpt-6.1-sol": {
      name: "GPT-6.1 Sol", contextWindow: 1050000, outputLimit: 128000,
      compactionInputBudget: 272000,
    },
    "gpt-6-sol": {
      name: "GPT-6 Sol", contextWindow: 1050000, outputLimit: 128000,
      compactionInputBudget: 272000,
      hidden: true,
    },
    "gpt-6-luna": {
      name: "GPT-6 Luna", contextWindow: 1050000, outputLimit: 128000,
      compactionInputBudget: 272000,
    },
    "gpt-6-astra": {
      name: "GPT-6 Astra", contextWindow: 1050000, outputLimit: 128000,
      compactionInputBudget: 272000,
    },
    "gpt-5.6-sol": {
      name: "GPT 5.6 Sol", contextWindow: 1050000, outputLimit: 128000,
      compactionInputBudget: 272000,
      hidden: true,
    },
    "gpt-5.6-luna": {
      name: "GPT 5.6 Luna", contextWindow: 1050000, outputLimit: 128000,
      compactionInputBudget: 272000,
      hidden: true,
    },
    "gpt-5.6-terra": {
      name: "GPT 5.6 Terra", contextWindow: 1050000, outputLimit: 128000,
      compactionInputBudget: 272000,
      hidden: true,
    },
  },
  "google": {
    "gemini-3.6-flash": {name: "Gemini 3.6 Flash", contextWindow: 1048576},
  },
  "ollama": {
  },
} satisfies Record<AiModelProvider, Record<string, SuggestedModel>>;

/** Models built into the Workshop, by provider and model id; pickers skip the hidden ones. */
export const SUGGESTED_MODELS: Record<AiModelProvider, Record<string, SuggestedModel>> =
    SUGGESTED_MODEL_CATALOG;

/** A model ID listed in SUGGESTED_MODELS, optionally narrowed to one provider's catalog. */
export type SuggestedModelId<P extends AiModelProvider = AiModelProvider> =
  { [K in P]: keyof (typeof SUGGESTED_MODEL_CATALOG)[K] & string }[P];

/**
 * Providers whose pi API adapter refuses a custom fetch, so their inference cannot ride the
 * Workers AI binding and needs CF_AI_GATEWAY_API_TOKEN over HTTPS. pi's Google adapter throws
 * "Custom fetch is not supported by the Google Generative AI adapter" whenever the fetch it is
 * given is not globalThis.fetch, and the client it builds on offers no hook to route around that:
 * @google/genai's `GoogleGenAI` takes only `httpOptions`, whose knobs are
 * baseUrl/apiVersion/headers/timeout/extraBody/retryOptions.
 * https://github.com/earendil-works/pi/blob/v0.84.2/packages/ai/src/api/google-generative-ai.ts#L80
 *
 * pi's Vertex adapter throws the same way, so a google-vertex provider would belong here too; it
 * is absent only because this deployment has no such provider.
 * https://github.com/earendil-works/pi/blob/v0.84.2/packages/ai/src/api/google-vertex.ts#L98
 */
export const HTTPS_ONLY_PROVIDERS: ReadonlySet<string> = new Set<AiModelProvider>(["google"]);

/**
 * Metadata about a workspace (one Overseer DO and everything in it). Includes everything needed
 * to render the workspace list on the front page.
 *
 * TODO(multi-gadget): Rename `WorkspaceMetadata`.
 */
export type GadgetMetadata = {
  /**
   * Unique ID for this workspace, used with `openGadget()`. This is a url-safe base64 value
   * chosen randomly when the workspace is created.
   */
  id: string;

  /**
   * Human-readable workspace title. Can be modified. (Per-gadget titles live on the gadget
   * workpieces themselves; see WorkpieceSummary.)
   */
  title: string;

  /** Total cost of AI inference in dollars, if known. */
  totalCost?: number;

  /** Whether the user has pinned this gadget to the top of their list. */
  pinned?: boolean;

  /**
   * Set when the gadget is not owned by the current user. Presence of this field indicates the
   * user is a collaborator, not the owner.
   */
  owner?: AiChatAuthorInfo;

  /**
   * The viewing user's effective role for this gadget. The owner is always "build". Used by the
   * frontend to decide whether to render the full editor ("build") or the UI-only shell ("use").
   * Absent implies "build" for backwards compatibility.
   */
  role?: CollaboratorRole;

  /**
   * True when the gadget has observed data marked `containsRestrictedData` (see
   * `ObservationDescription`). It can still be shared, with collaborators verified per
   * gatekeeper (if `ownerInvitesOnly` is also set, only the owner can add them), but can no longer
   * fetch from the public web, and every action requires manual approval.
   */
  containsRestrictedData?: boolean;

  /**
   * True when the gadget has observed data marked `ownerInvitesOnly` (see
   * `ObservationDescription`). Only collaborators the owner added directly have access: share
   * links can no longer be created, copied, or redeemed, and only the owner can add collaborators.
   */
  ownerInvitesOnly?: boolean;

  /**
   * Various objects in the API specify a gadgetId, but make the property optional. When omitted,
   * the default gadget ID should be assumed. This is largely for backwards compatibility with
   * records that were stored before workspaces could have multiple gadgets.
   *
   * TODO(multi-gadget): Do a migration to backfill all gadget IDs, then eliminate the concept of
   * a default gadget from the API.
   */
  defaultGadgetId?: WorkpieceId;

  /**
   * How the workspace runs and where it appears (see `WorkspaceKind`). Absent means "app": every
   * workspace created before kinds existed, and records the owner's list stored before then.
   */
  kind?: WorkspaceKind;

  /** Set when the workspace was installed from a blueprint: what it runs, at which version. */
  installedFrom?: BlueprintInstall;

  /**
   * True when the workspace is marked test-only (see `Overseer.setTestOnly`): it may hold installs
   * that depend on mock data or models, and clients show it with a test badge. Absent means a
   * normal workspace.
   */
  testOnly?: boolean;

  // TODO:
  // - created / modified / activity times
  // - icon? thumbnail?
}

/**
 * What a workspace is, which decides exactly how it runs and where it is presented: an "app" is a
 * full-screen gadget its users open (with a chat/app toggle), a "widget" is a small gadget shown as
 * a tile on InferOps Canvas screens, and a "workflow" has no UI and runs on timed or event
 * triggers. The kind changes only through an explicit `Overseer.setKind()`; nothing infers it.
 */
export type WorkspaceKind = "app" | "widget" | "workflow";

/** Every `WorkspaceKind`, in the order they are offered. */
export const WORKSPACE_KINDS: readonly WorkspaceKind[] = ["app", "widget", "workflow"];

/** The kind a workspace has when none was ever set. */
export const DEFAULT_WORKSPACE_KIND: WorkspaceKind = "app";

/**
 * Where a blueprint install came from: the blueprint, the version it is pinned to, and the kind
 * and data contract that version was published with. Recorded by `newGadgetFromBlueprint` and
 * `Overseer.installBlueprint`, and changed only by `Overseer.upgradeInstall`.
 */
export type BlueprintInstall = {
  /** The installed blueprint's id. */
  blueprintId: string;
  /** The pinned `BlueprintMetadata.version`. */
  version: number;
  /** The kind the pinned version was published as. An upgrade must keep it. */
  kind: WorkspaceKind;
  /** Present only when this pinned Widget version was compiled from authored client.tsx. */
  authoredWidgetBuild?: true;
  /**
   * The data contract the pinned version declared (see `BlueprintMetadata.dataContract`). Absent
   * means unknown. An upgrade is allowed only to a version declaring the same contract: a
   * different one needs a migration, and an unknown one on either side is refused.
   */
  dataContract?: number;
  /**
   * The bindings that resolved to mock dependencies when this was installed, by binding name.
   * Only an install in a test-only workspace has any (see `Overseer.installBlueprint`).
   */
  mockDependencies?: string[];
};

/**
 * Options for publishing a blueprint version: `GadgetClient.createBlueprint` and
 * `Overseer.updateBlueprint` with `updateCode`.
 */
export type BlueprintPublishOptions = {
  /** The version's data contract (see `BlueprintMetadata.dataContract`). Absent means unknown. */
  dataContract?: number;
};

/**
 * Options for `AuthenticatedApi.newGadgetFromBlueprint` and `Overseer.installBlueprint`.
 */
export type BlueprintInstallOptions = {
  /** The version to install. Absent means the blueprint's current version. */
  version?: number;
  /** The kind the caller is installing for. A version of another kind is refused. */
  kind?: WorkspaceKind;
};

/** Options for `Overseer.installBlueprint`: those of `BlueprintInstallOptions`, plus a request key. */
export type SpaceInstallOptions = {
  /** The version to install. Absent means the blueprint's current version. */
  version?: number;
  /** The kind the caller is installing for. A version of another kind is refused. */
  kind?: WorkspaceKind;
  /**
   * A caller-chosen key (1 to 128 characters) naming this install request, so a repeat of it
   * returns the first one's gadget instead of installing again. Reusing a key for a different
   * blueprint or version is refused.
   */
  requestKey?: string;
};

/**
 * GadgetMetadata extended with timestamps. These are available when listing gadgets from the
 * user's collection, but not from the Overseer (which doesn't track them).
 */
export type GadgetMetadataWithTimestamps = GadgetMetadata & {
  created: Date;
  lastActive: Date;
}

/**
 * The icons an output format may be drawn with. A closed set because we want them to look consistent.
 * The glyphs themselves live in the frontend, so only these keys ever cross the wire.
 */
export const OUTPUT_ICONS = ["fileText", "gridNine", "presentation", "appWindow", "flowArrow",
    "kanban", "chartBar", "table", "notebook", "listChecks"] as const;

/** One of `OUTPUT_ICONS`, naming a glyph the frontend knows how to draw. */
export type OutputIcon = typeof OUTPUT_ICONS[number];

/**
 * Whether an unknown value names one of the icons this deployment can draw. Used wherever an icon
 * arrives from outside the kernel: a published blueprint, an admin override, or the browser.
 */
export function isOutputIcon(value: unknown): value is OutputIcon {
  return typeof value === "string" && (OUTPUT_ICONS as readonly string[]).includes(value);
}

/**
 * What instantiating a blueprint produces: a Document, a Spreadsheet, a Workflow, etc. Declared
 * by the blueprint's author (see `BlueprintMetadata.output`), inherited by every gadget instantiated
 * from it, and used wherever that gadget is shown in place of generic gadget.
 *
 * Declaring this is presentation only. Any user can publish a blueprint calling itself a
 * Document; that must be harmless. Being offered as one of the deployment's standard formats (in
 * the New menu, or the agent's preferred list) is a separate, admin-curated decision.
 */
export type BlueprintOutput = {
  /**
   * Stable grouping slug, e.g. "document". Outputs sharing an id are grouped together on the
   * outputs page.
   */
  id: string;

  noun: string;
  plural: string;

  icon: OutputIcon;
};

/**
 * One entry of the "New ..." menu, as returned by `listOutputFormats()`. This names a blueprint the
 * deployment has promoted, instantiated with `newGadgetFromBlueprint(blueprintId, ...)` like any other.
 */
export type OutputFormatOffer = {
  blueprintId: string;

  /**
   * How to name and draw it: the blueprint's own declaration with any deployment override
   * applied. Also what the created gadget inherits.
   */
  output: BlueprintOutput;

  /** The blueprint's description. */
  description: string;

  /** The blueprint needs bindings wired up before it can run. */
  requiresSetup: boolean;
};

/** The result of `AuthenticatedApi.listOutputs()`. */
export type ListOutputsResult = {
  /** Every output indexed so far. */
  outputs: OutputSummary[];

  /**
   * Set while workspaces predating the index are still being swept into it, which happens once per
   * user after a deployment upgrades. Each call sweeps a bounded number of them, so a caller that
   * wants the rest calls again until this is false.
   *
   * False means stop asking, not that the index is complete. A workspace that couldn't be reached
   * is passed over rather than retried forever, and a sweep that reached none of them gives up for
   * now instead of spinning. Either way the gap closes when the workspace is next opened, and the
   * next call to this method resumes any sweep that was left unfinished.
   */
  catchingUp: boolean;
};

/**
 * One entry in the user's output index: something a workspace produced that the user can open
 * directly.
 */
export type OutputSummary = {
  /** The workspace that contains this output (an `openGadget()` id). */
  workspaceId: string;

  /**
   * The workpiece within that workspace. `(workspaceId, workpieceId)` uniquely identifies an
   * output.
   */
  workpieceId: WorkpieceId;

  /**
   * The format this output was built as, if it came from a blueprint declaring one. Absent for a
   * gadget built from scratch, which displays as a generic app.
   */
  output?: BlueprintOutput;

  title: string;
  workspaceTitle: string;
  created: Date;

  /**
   * When the containing workspace was last active. Outputs have no activity timestamp of their
   * own yet, so all outputs of a workspace share this value.
   */
  lastActive: Date;

  /**
   * Set when the containing workspace is owned by someone else (i.e. it was shared with the
   * caller).
   */
  owner?: AiChatAuthorInfo;

  /**
   * The caller's role, cached on their last open and refreshed when a revocation downgrades them,
   * so a listing can offer only the actions it permits; the workspace still authorizes each one
   * when attempted. Absent for the caller's own workspaces, and for a shared one whose last open
   * predates this field.
   */
  role?: CollaboratorRole;
}

/**
 * Describes the client-side UI code for a Gadget. Such code is intended to run inside an iframe
 * sandbox with no access to the outside world except through an RPC interface to the Workshop
 * and to the Gadget's server.
 */
export type UiBundle = {
  // URL from which the main bundle of UI code can be downloaded. This download contains all the
  // Gadget's client-side assets. The URL is content-addressed to make it highly cacheable, even
  // across multiple Gadgets sharing the same implementation (blueprint).
  //
  // TODO: Specify the format of what this URL returns. A raw HTML page doesn't quite work because
  //   the client needs to initialize the sandbox with some platform libraries before loading the
  //   Gadget itself.
//  url: string;

  /**
   * Returns the raw JS code to execute in the Gadget iframe.
   * TODO: For now we just return the code but we should switch to serving over HTTP as described
   *   above, for caching. Or... maybe we should actually serve over RPC, but also employ the
   *   Cache API in the browser? Or some other local storage?
   */
  jsCode: string;

  // Other metadata could be placed here in the future, e.g. to specify what version of support
  // libraries should be loaded.
};

/** Compiled authored-widget preview output; measurements contain no source text. */
export type AuthoredWidgetPreview = {
  /** Compiled client module returned to the authoring UI. */
  jsCode: string;
  /** Bounded compiler measurements for this preview. */
  measurements: { durationMs: number; clientBytes: number };
};

/**
 * A git author/committer identity, as recorded in commits in a workspace's git object store.
 * Derived from the committing user's profile: the display name becomes `name` and the profile ID
 * the `email` (profile IDs that aren't email addresses get an `@localhost` placeholder appended).
 */
export type CommitIdentity = {
  /** Human-readable name, e.g. "Kenton Varda". */
  name: string;

  /** Email address, e.g. "kenton@cloudflare.com" or "kenton@localhost". */
  email: string;
};

/**
 * Metadata of one commit in a workspace's git object store, as returned by
 * Overseer.getCommitLog(). Commits are immutable, so results may be cached by oid.
 */
export type CommitInfo = {
  /** The commit's oid (40-hex SHA-1), as found in e.g. WorkpieceSummary.commitId. */
  oid: string;

  /** Parent commit oids; empty for a root commit. */
  parents: string[];

  /** The commit message, as stored (git normalization gives it a trailing newline). */
  message: string;

  /** The commit author. */
  author: CommitIdentity;

  /** The author timestamp. */
  timestamp: Date;
};

/**
 * One entry of a commit's tree, as returned by Overseer.listTree(): a directory carrying its own
 * entries, or a leaf of one of git's four non-directory modes. `name` is a single path segment
 * (never containing `/`); a file's path is the `/`-join of the names down to it. A `symlink` and
 * a `submodule` (gitlink) are listed with their kind and have no readable text (see
 * FileAtCommit). Nested rather than a flat path list so the tree needs one call per commit and
 * no parsing, and each name travels once. Carries no oids or sizes.
 */
export type TreeNode =
  | { name: string; kind: "file" | "executable" | "symlink" | "submodule" }
  | { name: string; kind: "dir"; children: TreeNode[] };

/**
 * One file's content at a commit, as returned by Overseer.readFilesAtCommit(). `text` carries
 * the file's UTF-8 content; `absent` means the path names no entry at that commit (or names a
 * directory); `unreadable` means the entry exists but cannot be presented as text -- a symlink,
 * a submodule, binary content, or a blob over the git store's per-object size cap -- and carries
 * a descriptive, path-flavored message suitable for display in place of the file.
 */
export type FileAtCommit =
  | { kind: "text"; text: string }
  | { kind: "absent" }
  | { kind: "unreadable"; message: string };

/**
 * Maximum number of paths one Overseer.readFilesAtCommit() call may name. Callers with more
 * paths chunk them across calls.
 */
export const MAX_READ_FILES_PER_CALL = 64;

/**
 * Text bytes after which Overseer.readFilesAtCommit() stops decoding and omits the remaining
 * requested paths from its response (the client re-requests them). Keeps one response well
 * under the RPC message ceiling even with the UTF-16 inflation of serialized text; a single
 * file, being at most the git store's per-object cap, is always returned whole.
 */
export const READ_FILES_RESPONSE_BUDGET = 8 * 1024 * 1024;

/**
 * Specifies the state of an action in the action log:
 * * pending: Action has not been applied yet. It is waiting for approval (or, after an
 *   unsuccessful attempt recorded in `lastAttempt`, for another decision: only rejection, unless
 *   that attempt is explicitly `retryable`).
 * * approved: Action was approved and applied.
 * * rejected: Action was rejected by the user.
 * * failed: Action was approved, but the provider refused it and it was not applied; it cannot
 *   be approved again (see `lastAttempt` for the reason).
 */
export type ActionState = "pending" | "approved" | "rejected" | "failed";

/**
 * Why the workspace rejected an action itself, with no person deciding (FAC-118, FAC-117; see
 * `ActionLogEntry.rejectedBecause`): past its run's wait, its run's definition changed, or its run
 * was cancelled.
 */
export type ActionRejectedBecause = "expired" | "definition-changed" | "cancelled";

/**
 * Why a pending action's approved apply was refused before anything was sent (FAC-118): a re-check
 * at resume found that the authority it was proposed under no longer holds (the person who asked a
 * run, their role or grant, the run's assignment or company). It stays pending, and can be decided
 * again once that is fixed; the next apply that passes clears it.
 */
export type ActionBlocked = {
  /** The refusal, in the words the re-check gave it. */
  reason: string;
  /** When it was refused. */
  at: Date;
};

/**
 * An action's most recent unsuccessful apply, as the overseer recorded it from the gatekeeper's
 * answer (see `ActionApplyFailure`). `notApplied` is known absent at the provider; `unknown` may
 * have happened there, so it is never presented as safely undone.
 */
export type ActionAttempt = {
  /** What is known about the provider effect. */
  outcome: "notApplied" | "unknown";
  /** The reason the gatekeeper gave. */
  message: string;
  /** The provider's error code, when it gave one. */
  code?: string;
  /**
   * What kind of reason it was (FAC-119; `ActionFailureKind`), as the gatekeeper reported it. Absent
   * on an attempt recorded before kinds were kept, a thrown error and a recovered interrupted apply:
   * read those with `actionFailureKind`, which gives `unavailable`.
   */
  kind?: ActionFailureKind;
  /**
   * Whether approving again may succeed and is safe, as the gatekeeper's structured answer said
   * (`ActionApplyFailure.retryable`). A thrown error and a recovered interrupted apply are recorded
   * as false. An action with a last attempt is sent again only when this is true, whatever the
   * outcome: otherwise (false, or absent on an attempt recorded before it was kept) the overseer
   * refuses another approval, manual or automatic, without reaching the gatekeeper, and the action
   * can only be rejected.
   */
  retryable?: boolean;
  /**
   * When the attempt was recorded: when it ended, or, for an apply a restart interrupted, when
   * recovery found it. For a failed action, this is when it failed. It is the record's change time
   * (see `actionChangeTime`), so a reconnecting subscriber is sent it.
   */
  at: Date;
  /** When an interrupted apply was sent, recorded with it since `at` is when recovery found it. */
  startedAt?: Date;
};

/** The kind of caller that asked for an action log entry (see `ActionLogEntry.requestedBy`). */
export type ActionRequester = "agent" | "person" | "gadget" | "hook";

/**
 * Where a pending decision came from (FAC-119; `ActionLogEntry.context`), by reference only.
 * `workflow-run`: a workflow trigger's run proposed it. `assigned` says it runs as the trigger's
 * assigned service account (FAC-102) rather than as the person who asked; `requestedBy` is the
 * profile id of the person who asked for the run, or null when the trigger fired it itself;
 * `triggerLabel` is the trigger's run-control label, when it has one. `agent-turn`: an agent's turn
 * in a chat proposed it, the chat itself not named; for the operate agent's request of a widget's
 * command (FAC-14 K2), `onBehalfOf` names the person it asked for, by profile id and the display
 * name their profile had then, so the decider knows whose request it is. A name, never authority.
 */
export type ActionContext = (
  | { kind: "workflow-run"; hookId: WorkpieceId; assigned: boolean; runId?: string; requestedBy?: string | null; triggerLabel?: string }
  | {
      kind: "agent-turn";
      onBehalfOf?: { profileId: string; name: string };
      /**
       * Set when this request is a step of `onBehalfOf`'s own approved personal workflow (FAC-134
       * capability 2), not the agent's: which run and step (from 0). A record of where it came from,
       * for the decider; never authority.
       */
      personalWorkflowStep?: { runId: string; index: number };
    }
  | { kind: "declared-run" }
  /** An action whose only origin to report is the canvas it declares (`declaredCanvas`, FAC-137). */
  | { kind: "declared-canvas" }
) & {
  /**
   * The workflow run approving this action starts (FAC-120, round 6), when the action declared one
   * (`ActionDescription.workflowRun`): the trigger reference the kernel validated at submit and binds
   * the approval's effects to. Set only by the kernel from its own record, never by a gatekeeper, so
   * a surface that shows no fields (a notification's Approve, a collapsed row) can still say a run
   * will start. A `declared-run` context is one whose only origin to report is this.
   */
  declaredRun?: { reference: string };
  /**
   * The temporary canvas approving this action creates for the approver (FAC-137), when the action
   * declared one (`ActionDescription.temporaryCanvas`): its title and how many widgets it holds, from
   * the kernel's own record of what it checked at submit, never from a gatekeeper's text.
   */
  declaredCanvas?: { title: string; widgets: number };
};

export type ActionLogEntry = {
  /** Sequential ID number for the action. Counts up from when the workspace was created. */
  id: number;

  /**
   * Which gatekeeper produced this action? Omitted if the log entry came from a non-gatekeeper
   * source (e.g. webFetch tool).
   */
  gatekeeperId?: WorkpieceId;

  resourceTitle: string;
  resourceUrl?: string;

  createdAt: Date;
  appliedAt?: Date;

  state: ActionState;

  /**
   * What kind of caller asked for this entry: the agent, a person (through the Workshop UI), a
   * gadget's code, or a hook. An attribution label for display only, never authority; which chat,
   * gadget or person it was is deliberately not exposed. Absent on records written before callers
   * were tracked.
   */
  requestedBy?: ActionRequester;
} & ({
  type: "action";
  description: ActionDescription;
  /**
   * Where a pending decision came from, beyond who asked (FAC-119): bounded and reference-only, for
   * a person deciding it to know which run or turn it belongs to. Never a credential, a credential
   * reference, a chat or gadget id, or anything of another action. Absent when the record says no
   * more than `requestedBy`.
   */
  context?: ActionContext;
  /**
   * Who resolved the action (approved or rejected it). Set when the action leaves "pending"; absent
   * while still pending (or for legacy actions resolved before this was tracked). For an
   * auto-approved action this is the user who enabled the rule -- auto-approvals run under their
   * authority (see `autoApproved`).
   */
  resolvedBy?: AiChatAuthorInfo;

  /**
   * True when the action was applied automatically by an auto-approval rule rather than by a human
   * clicking Approve. Only ever set alongside state "approved" (there is no automatic rejection).
   */
  autoApproved?: boolean;

  /**
   * The most recent apply that did not succeed: set on a failed action, and kept on one still
   * pending (or later rejected) so its reason and whether it may have happened survive a reload.
   */
  lastAttempt?: ActionAttempt;

  /**
   * Set when a person settled an action whose outcome was unknown (FAC-117 K2,
   * `resolveWorkflowRunWrite`): whether it applied, as they found it, and who said so and when. The
   * state follows it (`approved` for applied, `failed` for not applied); nothing was sent again.
   */
  settled?: { outcome: "applied" | "not-applied"; by: AiChatAuthorInfo; at: Date };

  /**
   * Set while the action is pending with an approved apply in flight, so it reads as running and
   * not as waiting for a decision (see `actionOutcome`). Absent otherwise.
   */
  applying?: true;

  /**
   * Set while the action is pending and its last approved apply was refused at resume, before
   * anything was sent (FAC-118; see `ActionBlocked`). Absent otherwise.
   */
  blocked?: ActionBlocked;

  /**
   * Set on an action the workspace rejected itself, with no person deciding (FAC-118); `resolvedBy`
   * is then absent and nothing was sent. `expired`: nobody decided it within its workflow run's wait
   * (7 days from when the run proposed it). `definition-changed`: approved after the run's workflow
   * definition changed, which can't be fixed, so a fresh proposal is needed (run it again).
   * `cancelled`: its run was cancelled (FAC-117), so none of its writes is applied.
   */
  rejectedBecause?: ActionRejectedBecause;

  /**
   * What the provider reported the apply produced (`ActionResult`), such as a created issue's key
   * or the revision a write produced. Only on an approved action, and only when its gatekeeper
   * returned one; an approved action without it still applied.
   */
  result?: ActionResult;
} | {
  type: "observation";
  description: ObservationDescription;
} | {
  type: "bindHook";

  description: HookDescription;

  /** Hook that was created by this action. `undefined` if it was later deleted. */
  hookId?: number;

  /** Is the hook currently enabled? */
  enabled: boolean;

  // Note that `state` is not meaningful for hooks. Instead of being "approved" or "rejected", they
  // are enabled/disabled, which the user can freely toggle as often as they want.
});

/**
 * A governed resource opened through `Overseer.openGovernedSession` (FAC-9): the connection that
 * serves it, the resource kind, and a session offering only the governed contract.
 */
export type GovernedSessionHandle = {
  gatekeeperId: WorkpieceId;
  resource: GovernedResource;
  /** Dispose it to release the session when done with the resource. */
  session: GovernedWriteSession & { [Symbol.dispose](): void };
};

export type BoundHookInfo = {
  id: number;

  /** The gatekeeper that delivers this hook. */
  gatekeeperId: WorkpieceId;

  /** The gadget whose code this hook wakes. */
  gadgetId: WorkpieceId;

  resourceTitle?: string;
  resourceUrl?: string;
  description: HookDescription;
  enabled: boolean;
};

/**
 * Configuration for an AI spawner binding. This binding allows the gadget to programmatically
 * create new agents, that is, start new agent chat threads, which appear in the gadget's agent
 * chat UI as new conversations. Agents created this way don't typically edit the gadget code, but
 * rather use the `executeCode` tool to directly invoke the gadget's bindings to perform tasks.
 * Beyond the bindings configured here, a gadget hands an agent per-task capabilities -- RPC stubs
 * representing specific resources or callbacks relevant to that agent session -- as the arguments
 * of calls made on the stub that the binding's `spawnCallable()` returns.
 *
 * For example, a gadget that responds to emails might invoke an agent for each email message that
 * arrives, with an RPC stub that allows it to reply to that email -- but prohibits the agent from
 * seeing or replying to any other email, to guard against prompt injection or information leakage
 * between email threads.
 */
export type AgentSpawnerConfig = {
  /** Display name for the binding, shown in the binding list. */
  displayName: string,

  /**
   * Model ID to run, of the gadget owner's available models. Can be `null` to just create a chat
   * that doesn't actually run an agent -- the prompt, or the calls made on a callable agent, are
   * appended to the chat for a human to pick up.
   */
  modelId: string | null,

  /**
   * The bindings available to agents spawned by this spawner: binding name (as it appears as
   * `env.NAME` in the spawned agent's executeCode environment) -> target workpiece. When an agent
   * is spawned, this map is snapshotted into the spawned chat's seed binding layer (entries whose
   * targets no longer exist are dropped); the spawned agent sees only these bindings, never the
   * workspace's default binding list.
   *
   * Every target must be available to the gadget that owns the spawner. Nested spawners are
   * checked against the same scope, and spawned agents lose access when the gadget unbinds a
   * target.
   *
   * Once a gadget binds the spawner, every env target joins each "use" collaborator's
   * verification scope transitively: spawning is reachable from the gadget UI, and the spawned
   * agent reads these bindings with the spawner creator's authority.
   */
  env: Record<string, WorkpieceId>,

  /**
   * What spawned agents are for, written by whoever configures the agent: added to each spawned
   * agent's system prompt, framed as its configured instructions. At most
   * MAX_INSTANCE_INSTRUCTIONS_LENGTH characters. Behaviour only: it grants nothing. A spawned
   * agent reaches exactly `env`, whatever the instructions say, and changing them never changes
   * `env` (see Overseer.updateAgentSpawner). Absent on agents configured without instructions.
   */
  instructions?: string,
};

/**
 * The parts of an agent spawner's configuration that describe its behaviour, which
 * Overseer.updateAgentSpawner changes. `env` (what the agent can reach) is deliberately not one of
 * them: it changes only through Overseer.setAgentSpawnerEnv.
 */
export type AgentSpawnerBehaviour = Partial<Pick<AgentSpawnerConfig, "displayName" | "modelId" | "instructions">>;

/**
 * Interface to a workspace's Overseer, used to display the Gadget Workshop shell UI around that
 * workspace. Workspace-level concerns live here: the gadget registry, committed code (git
 * commits in the workspace's shared object store, each gadget's head recorded in
 * WorkpieceSummary.commitId), per-chat uncommitted changes (a revisioned stream of code changes per
 * chat, applied on top of commits; see ChatCodeBase), chats, actions/hooks, sharing, and
 * blueprint listing. Per-gadget operations live on the GadgetClient sub-capability (see
 * createGadget()/getGadget()).
 */
export interface Overseer extends RpcTarget {
  /** Compile one chat's authored-widget draft without changing workspace state; build sessions only. */
  previewAuthoredWidget(gadgetId: WorkpieceId, chatId: number): Promise<AuthoredWidgetPreview>;
  /** Export only the declared business collections; available to build/owner sessions only. */
  exportWorkspaceRecords(): Promise<WorkspaceRecordExport>;
  /**
   * List stored composition definitions in this workspace. Requires both view flags. Build access
   * lists every one; the use role lists only the screens this workspace's published consoles show,
   * as they were published (see `publishConsole()`), read-only, so an operator renders their
   * console without Build and never sees a draft.
   */
  listCanvases(): Promise<CanvasDefinition[]>;
  /**
   * Read a composition with both view flags; never resolves or grants domain resources. For the use
   * role, it reads the screen as a published console shows it, and a screen no published console
   * of this workspace shows reads as null, like a missing one.
   */
  getCanvas(id: string): Promise<CanvasDefinition | null>;
  /**
   * The caller's temporary canvases (FAC-137, temporary-canvas.ts), saved and unsaved, oldest first:
   * only in their own live operate session workspace, and refused anywhere else with
   * `TEMPORARY_CANVASES_UNAVAILABLE`. Each unsaved one carries the `expiresAt` the server set; one
   * past it is left out. References only: what each placement shows is opened on its own checked
   * path every time, and none of them is shared or published configuration.
   */
  listTemporaryCanvases(): Promise<TemporaryCanvas[]>;
  /**
   * The caller's personal workflows (FAC-134 capability 2, personal-workflow.ts), not yet expired,
   * oldest first: only in their own live operate session workspace, and an empty list anywhere else.
   * Each was created by the caller's own approval; none is shared or published configuration, and
   * nothing here creates, runs or changes one.
   */
  listPersonalWorkflows(): Promise<PersonalWorkflow[]>;
  /**
   * The caller's delegates (FAC-134 capability 3, ADR 0020, delegate.ts), newest first: only in their
   * own live operate session workspace, and an empty list anywhere else. Each was launched by the
   * caller's own approval; this reads its state, outcome and ceiling, never what its chat said.
   */
  listDelegates(): Promise<DelegateSummary[]>;
  /**
   * Stops one of the caller's own running delegates: it ends `failed`, reason `cancelled`, and its
   * turn is cancelled. Refused anywhere but their own live operate session, and for anyone else's.
   */
  stopDelegate(delegateId: string): Promise<void>;
  /** One of the caller's temporary canvases; refused with `TEMPORARY_CANVAS_EXPIRED` past its expiry, else `TEMPORARY_CANVAS_NOT_FOUND`. */
  getTemporaryCanvas(id: string): Promise<TemporaryCanvas>;
  /**
   * Saves one of the caller's temporary canvases so it no longer expires, if `expectedRevision` is
   * current. Refused, changing nothing, at or after its expiry (`TEMPORARY_CANVAS_EXPIRED`, swept or
   * not), and with `TEMPORARY_CANVAS_CONFLICT` or `TEMPORARY_CANVAS_NOT_FOUND`.
   */
  saveTemporaryCanvas(id: string, expectedRevision: number): Promise<TemporaryCanvas>;
  /** Removes one of the caller's temporary canvases, saved or not, and nothing it shows; refused as `saveTemporaryCanvas` is. */
  removeTemporaryCanvas(id: string, expectedRevision: number): Promise<void>;
  /** Create content under a server-minted ID and revision zero. Requires build access and both flags; limit 64 per workspace. */
  createCanvas(content: CanvasContent): Promise<CanvasDefinition>;
  /** Compare revision and apply a batch atomically with build access and both flags. Never mutates domain rows. */
  editCanvas(id: string, expectedRevision: string, operations: CanvasOperation[]): Promise<CanvasDefinition>;
  /** Delete a definition at its expected revision with build access and both flags. Reimport creates a new identity. */
  deleteCanvas(id: string, expectedRevision: string): Promise<void>;
  /**
   * Read one canvas as its nested page (ADR 0014): objects, widgets and attachments by stable ID.
   * Requires build access and both flags. It is the live draft, so the use role and an operate session
   * are refused: they read only what a console published. A missing canvas reads as null.
   */
  getCanvasPage(id: string): Promise<CanvasPage | null>;
  /**
   * The workspace's own settings (FAC-95): registry keys (`WORKSPACE_SETTINGS`) with their values, at
   * their revision ("0" before the first save). A page may override any of them
   * (`CanvasPage.settings`), and a console publication freezes both. Build access only: the use
   * role and an operate session read settings as a publication froze them.
   */
  getWorkspaceConfiguration(): Promise<WorkspaceConfiguration>;
  /**
   * Replace the workspace's settings if `expectedRevision` is current, returning the new
   * configuration. Building: in a shared workspace the deployment's shared-configuration service
   * must agree (FAC-44), so an Operator or another company's member is refused before anything is
   * read. An unknown key or value, or a stale revision, is refused and nothing is written. Nothing
   * reaches operators until a console is published again. A setting grants no authority.
   */
  setWorkspaceConfiguration(expectedRevision: string, settings: WorkspaceSettings): Promise<WorkspaceConfiguration>;
  /**
   * Trace configuration (FAC-95, `traceConfiguration`): with `canvasId`, that canvas's draft page's
   * settings as it resolves them against the workspace's, each with the level that owns it, and its
   * page hooks with the page or node that holds them; then the workspace's gatekeeper hooks,
   * read-only, with the gadget they wake and any workflow revision they're pinned to. Every entry
   * says what it may do, and none grants anything. Build access only; a missing canvas is refused.
   */
  traceConfiguration(canvasId: string | null): Promise<ConfigurationTraceEntry[]>;
  /**
   * Compare the page revision and apply typed page operations atomically, with build access and both
   * flags. A stale revision throws the canvas conflict error and writes nothing. Removing a node
   * removes only its reference on the page, never a record it names.
   */
  editCanvasPage(id: string, expectedRevision: string, operations: CanvasPageOperation[]): Promise<CanvasPage>;

  /**
   * List this workspace's flows: ordered lists of its canvases that an operate session runs one
   * screen at a time. Flow methods require build access and both view flags, like canvases.
   */
  listFlows(): Promise<OperateFlow[]>;
  /** Create a flow under a server-minted ID and revision zero. Its steps must be canvases of this workspace; limit 32 per workspace. */
  createFlow(content: OperateFlowContent): Promise<OperateFlow>;
  /** Replace a flow's content at its expected revision. Sessions already running it keep the steps they started with. */
  replaceFlow(id: string, expectedRevision: string, content: OperateFlowContent): Promise<OperateFlow>;
  /** Delete a flow at its expected revision. */
  deleteFlow(id: string, expectedRevision: string): Promise<void>;

  /**
   * This workspace's workflow definitions as the caller may see them: their own with every saved
   * revision, and everyone else's only once published, with only the published revision. A use
   * session sees published ones only.
   */
  listWorkflowDefinitions(): Promise<WorkflowDefinition[]>;
  /**
   * Save the workflow gadget's current code as a new revision of the caller's own definition, or of
   * a new one. Publishes nothing. Build only; in a shared workspace it also takes the deployment's
   * `build` authority. At most `MAX_WORKSPACE_WORKFLOW_DEFINITIONS` per workspace and
   * `MAX_WORKFLOW_DEFINITION_REVISIONS` revisions each. With `retain: false` a new definition is
   * dynamic (FAC-124): it carries `expiresAt` and stops being available for new use then, unless
   * saved again first (which retains it) or a trigger is pinned to it; at or after its expiry a save
   * is refused (`WORKFLOW_DEFINITION_EXPIRED`).
   */
  saveWorkflowDefinition(input: WorkflowDefinitionSave): Promise<WorkflowDefinition>;
  /**
   * Make saved `revision` of the caller's own definition the published one. Build only; in a shared
   * workspace it also takes the deployment's `publish` authority. Triggers stay on the revision
   * they pinned.
   */
  publishWorkflowDefinition(id: string, revision: number): Promise<WorkflowDefinition>;
  /**
   * Share the caller's own definition `id` with the account `profileId` (FAC-122; its profile id,
   * never an email) to read, run or edit it, or stop sharing it with null. The recipient must be a
   * collaborator of this workspace, and editing needs their build role. A share concerns the
   * definition only: running still needs the trigger's run control, and every record a run reads or
   * writes still goes through its own authority and approvals. Returns who it is shared with now.
   * Build only; in a shared workspace it also takes the deployment's `build` authority.
   */
  shareWorkflowDefinition(id: string, profileId: string, rights: WorkflowDefinitionRights | null)
    : Promise<WorkflowDefinitionShare[]>;
  /** Who the caller's own definition `id` is shared with by name, and how (FAC-122). Build only. */
  listWorkflowDefinitionShares(id: string): Promise<WorkflowDefinitionShare[]>;
  /**
   * Duplicate definition `input.sourceId` into a new definition of the caller's own (FAC-123), in
   * this workspace: a fresh revision 1 of a new workflow gadget at the source revision's commit, so
   * later changes to the source never reach it. The caller must be able to read the source; they get
   * its published revision, or any revision when they may edit it. Nothing else is copied: no share,
   * publication, trigger, assignment, run or connection. Each of the source gadget's connections
   * becomes a required binding (`bindingsNeeded`), filled only from `input.bindings` (the caller's
   * own accounts and models, checked as at install, InferOps' company included) or later with
   * `rebindWorkflowDefinition`; until each is set up, its runs are refused
   * (`WORKFLOW_BINDINGS_NEEDED`). A dynamic source (FAC-124) makes a dynamic duplicate with a fresh
   * expiry unless `retain: true`; an expired one is refused. Build only; in a shared workspace it
   * also takes the deployment's `build` authority.
   */
  duplicateWorkflowDefinition(input: WorkflowDefinitionDuplicate): Promise<WorkflowDefinition>;
  /**
   * Set up connections for the caller's own definition `id`'s required bindings (FAC-123), each from
   * their own connected account or model, checked as at install; a binding already set up is
   * replaced. All are checked before any is made. Owner only. Build only; in a shared workspace it
   * also takes the deployment's `build` authority.
   */
  rebindWorkflowDefinition(id: string, bindings: Record<string, BlueprintBindingAssignment>): Promise<WorkflowDefinition>;
  /**
   * Pin bound hook `hookId` to one revision the caller may see (published, or their own saved one)
   * of a definition for the gadget the hook wakes, or clear its pin with null. A pinned hook fires
   * A trigger may follow the latest published revision or explicitly select a pinned revision.
   * Build only; in a shared workspace it also takes the deployment's `build` authority.
   */
  pinTriggerDefinition(hookId: number, ref: WorkflowTriggerDefinitionRef | null): Promise<void>;
  /** The selected definition and mode of bound hook `hookId`, or null. Build only. */
  getTriggerDefinition(hookId: number): Promise<WorkflowTriggerDefinitionRef | null>;
  /** The recorded firings of a definition the caller may see, oldest first. Build only. */
  listWorkflowDeliveries(definitionId: string): Promise<WorkflowDefinitionDelivery[]>;
  /**
   * IDs with retained history the caller may read (owner or persisted editor share), including
   * swept definitions. Build only.
   */
  listReadableWorkflowHistories(): Promise<WorkflowDefinitionHistoryRef[]>;
  /** Read safe cadence/status for schedules attached to definitions visible to this caller. */
  listReadableWorkflowSchedules(): Promise<WorkflowScheduleSummary[]>;

  /**
   * Let the named people ask pinned trigger `hookId` to run now, or remove its control with null.
   * The trigger must be pinned to a definition revision. Being listed gives a person that request
   * and nothing else: no access to the workflow, its bindings or its configuration. Build only; in
   * a shared workspace it also takes the deployment's `build` authority. Clearing the pin removes
   * the control.
   */
  setTriggerControl(hookId: number, settings: TriggerControlSettings | null): Promise<TriggerControl | null>;
  /**
   * The trigger controls the caller may see: all of them with build access, and in a use session
   * only those listing the caller (each showing only them as invoker). Refused in an operate session.
   */
  listTriggerControls(): Promise<TriggerControl[]>;
  /**
   * Assign pinned trigger `hookId`'s runs on request to the service account provisioned in one of
   * its gadget's connections (FAC-102, inferops ADR 0011 S1), or remove the assignment with null.
   * The connection must be of the vendor the deployment names in `SHARED_CONFIGURATION_GATEKEEPER`.
   * An assigned trigger's admitted runs load the pinned commit in a fresh worker whose only binding
   * is that connection, acting as the service account; nothing else of the gadget's reaches it.
   * Changing or removing it drops runs waiting to start. Build only, and it also takes the
   * deployment's `publish` authority (interim, until ADR 0011 D1's `workflow:assign` is decided).
   * Clearing the pin removes it.
   */
  setTriggerAssignment(hookId: number, settings: TriggerAssignmentSettings | null): Promise<TriggerAssignment | null>;
  /**
   * Whether assignments are enabled here, and trigger `hookId`'s assignment or null. Disabled
   * reads as `enabled: false` rather than an error, so the UI can say so. Build only.
   */
  getTriggerAssignment(hookId: number): Promise<TriggerAssignmentState>;
  /**
   * Give assigned trigger `hookId`'s connection the service account's key (FAC-102), replacing any
   * given before. The Workshop relays `key` once to the connection's vendor, which checks it with its
   * service before storing it, and keeps nothing of it: the key is never stored, logged, echoed or
   * returned here. A key the service doesn't accept is refused in fixed words. Records who gave it
   * and when. The same authority as `setTriggerAssignment`.
   */
  provisionTriggerCredential(hookId: number, key: string): Promise<TriggerAssignment>;
  /**
   * Ask pinned trigger `hookId` to run now, as its control allows (inferops ADR 0011 S6). The server
   * checks that the trigger has a control listing the caller, is enabled and still pinned, and only
   * then asks the trigger's gatekeeper to deliver it once. The run is the trigger's own: the gadget
   * at the pinned revision with its configured bindings, never the caller's authority, and nothing
   * the caller supplies reaches it. Refused for a trigger whose gatekeeper can't run on request.
   * Open to build and use sessions; refused in an operate session, and agents hold no Overseer.
   */
  invokeTrigger(hookId: number): Promise<WorkflowInvocation>;
  /**
   * What the caller reads of the run their request `invocationId` made (FAC-114; inferos ADR 0012,
   * proposed): its run id, revision, outcome (`queued`, `running`, `waiting`, `succeeded`, `failed`
   * or `uncertain`) with its fixed reason, and each write it proposed by action id with that
   * action's outcome. Null unless the caller is the person who asked, so it can be read after any
   * reconnect. `uncertain` stays until reconciled. Open to build and use sessions; refused in an
   * operate session.
   */
  getRequestedRun(invocationId: string): Promise<RequestedRun | null>;
  /**
   * Cancel the run the request `invocationId` made (FAC-117): the person who asked, or the
   * definition's owner or someone it is shared with to edit. A queued run ends now; a running one
   * ends at its next guarded call. Every pending write it proposed is rejected, never applied; its
   * result reads `failed` (`cancelled`), or `uncertain` when a write may have landed. Who cancelled
   * and when are kept on the run. A run already ended is refused; anyone else is told it doesn't exist.
   */
  cancelWorkflowRun(invocationId: string): Promise<void>;
  /**
   * Retry the failed run the request `invocationId` made (FAC-117 K2): another attempt of the same
   * run, so it keeps its run id and counts against the deployment's attempts, and every write it
   * proposes again is matched to the one it already made, never applied twice. Only the person who
   * asked, through the same admission as their own request (the trigger's control, their InferOps
   * `workflow:invoke` in the run's company, the trigger active and enabled, the rate caps). Refused
   * for a run that isn't `failed`, one cancelled, one out of attempts, and one holding a write that
   * can't be matched again; anyone else is told it doesn't exist. Answers the run as it now reads.
   * Open to build and use sessions; refused in an operate session.
   */
  retryWorkflowRun(invocationId: string): Promise<RequestedRun>;
  /**
   * Settle a run's write whose outcome is unknown (FAC-117 K2): `applied` or `not-applied`, as the
   * person deciding it found it at the provider. It records the answer, who gave it and when, and
   * re-reads the run's result; it never sends the write again. Only for a write a workflow run
   * proposed, still unknown, by whoever may approve or reject it here. Build sessions only.
   */
  resolveWorkflowRunWrite(actionId: number, outcome: "applied" | "not-applied"): Promise<void>;
  /**
   * Pause trigger `hookId` (FAC-117): it drains. It starts no new run and its waiting requests are
   * dropped; runs admitted before the pause finish, their pending writes still decidable, and the
   * last one ending makes it `paused`. The same as `disableHook`. Build only; in a shared workspace
   * it also takes the deployment's `build` authority.
   */
  pauseTrigger(hookId: number): Promise<TriggerLifecycle>;
  /** Activate trigger `hookId` again (FAC-117), as `enableHook` does; a retired one is refused. */
  activateTrigger(hookId: number): Promise<TriggerLifecycle | null>;
  /**
   * Retire paused trigger `hookId` (FAC-117): deleted as `deleteHook` deletes it, recorded retired,
   * its runs and their history kept. Refused until it has drained. Build only, as `pauseTrigger`.
   */
  retireTrigger(hookId: number): Promise<TriggerLifecycle>;
  /** Every trigger lifecycle recorded here (FAC-117): a trigger with none is active. */
  listTriggerLifecycles(): Promise<TriggerLifecycle[]>;
  /**
   * The runs the caller asked trigger `hookId` for (FAC-116; inferos ADR 0012, proposed): the
   * newest `REQUESTED_RUNS_MAX`, newest first, each exactly as `getRequestedRun` reads it, so the
   * person sees their runs' outcomes after any reconnect. Only the caller's own requests, never
   * anyone else's, and empty for a trigger they asked nothing of. Open to build and use sessions;
   * refused in an operate session.
   */
  listRequestedRuns(hookId: number): Promise<RequestedRun[]>;

  /**
   * List this workspace's consoles: one operator role's menu of views over this workspace's
   * screens, opened in an operate session. Needs both view flags, like canvases and flows. Unlike
   * them it is also allowed to the use role and the operate session (read-only), so an operator
   * reaches their console without Build. Build access lists every console's draft, with its
   * published revision in `published`; the use role lists only published consoles, as published
   * (see `publishedConsole()`). Creating, replacing, publishing and deleting need build access.
   */
  listConsoles(): Promise<OperateConsole[]>;

  /**
   * This workspace's deployment readiness (FAC-144): whether a person's InferOps account is
   * connected, whether a gadget is bound to an InferOps custom table and to a workflow policy (each
   * `blocked` while the deployment turns that kind off), and whether a console is published. Read
   * only, and the same answer again while nothing changed. Build only, with the shared workspace's
   * `build` authority; use and operate are refused.
   */
  getWorkspaceReadiness(): Promise<WorkspaceReadiness>;
  /**
   * Every widget install of this workspace a console could register, each with its stable
   * version, what its current commit offers and, when a console can't offer it now, the reason a
   * save would refuse it (see `ConsoleWidgetCandidate`): the same checks `createConsole()` and
   * `replaceConsole()` make. Build only, and needs both view flags, like `listConsoles()`.
   */
  listConsoleWidgetCandidates(): Promise<ConsoleWidgetCandidate[]>;
  /** Create an unpublished console draft under a server-minted ID and revision zero. Its views must reference canvases of this workspace; limit 16 per workspace. */
  createConsole(content: OperateConsoleContent): Promise<OperateConsole>;
  /** Replace a console's draft at its expected revision. Operators keep the published revision until `publishConsole()`. */
  replaceConsole(id: string, expectedRevision: string, content: OperateConsoleContent): Promise<OperateConsole>;
  /** Delete a console, draft and published revision alike, at its expected draft revision. */
  deleteConsole(id: string, expectedRevision: string): Promise<void>;
  /**
   * Publish a console's draft at its expected revision, with its screens as they are now: operators
   * move to it, and later edits to the console or its screens stay draft until the next publish.
   * Publishing raises the console's revision, which becomes the published revision, so each
   * publish is a new revision open sessions move to. Needs build access; a stale revision
   * (including one already published) throws the canvas conflict error.
   */
  publishConsole(id: string, expectedRevision: string): Promise<OperateConsole>;
  /**
   * Every problem that would stop console `id`'s draft being published as it stands (FAC-96): the
   * same checks `publishConsole` runs and refuses with the first of, each with its target and a
   * repair (`ConsoleDraftProblem`), in publication's order. An empty list means the draft would
   * publish, apart from its size once published, which only publication can measure. It reads
   * InferOS storage and the gadgets' git commits only, never InferOps or any connection, and writes
   * nothing: the draft, its pages and their revisions are unchanged. Build access only; the use
   * role and the operate session are refused. A gadget whose commit moves while it runs refuses
   * with `CONSOLE_CHANGED`, to try again.
   */
  validateConsoleDraft(id: string): Promise<ConsoleDraftProblem[]>;
  /**
   * Read one console: its `published` revision as operators see it, or its `draft`, which needs
   * build access. Null if there is no such console or it has never been published.
   */
  getConsole(id: string, source: ConsoleSource): Promise<OperateConsole | null>;
  /**
   * Read a screen of one console: as that console published it, or the canvas as it is now for
   * its `draft`, which needs build access. Null if that revision of the console doesn't show it.
   */
  getConsoleScreen(consoleId: string, screenId: string, source: ConsoleSource): Promise<CanvasDefinition | null>;
  /**
   * Read the page of a screen of one console (FAC-89): as that console's publication froze it
   * (nested objects, attachments and frozen widget installs included), or, for its `draft`, which
   * needs build access, the page the screen stands for now. Null if that revision of the console
   * doesn't show it. Operators get only what was published: a later save stays draft.
   */
  getConsolePage(consoleId: string, screenId: string, source: ConsoleSource): Promise<CanvasPage | null>;
  /**
   * Open a widget a console offers, as its published revision `revision` offers it: `gadgetId` is
   * that revision's frozen install (see `ConsoleWidgetEntry`). This is how the use role reaches a
   * widget, which `getGadget()` refuses it; the returned capability renders and connects to the
   * widget only, and every call on it checks again that the console is still published at
   * `revision` and still offers the widget, so a capability kept from an older revision stops
   * working. Refused if the console is not published at `revision` or does not offer the widget.
   * Denied to the operate session.
   */
  getConsoleWidget(consoleId: string, revision: string, gadgetId: WorkpieceId): Promise<RpcStub<GadgetClient>>;
  /**
   * Resolve a published console's widget as a Wiki page embeds it (FAC-12): by its source gadget
   * (`ConsoleWidgetFreeze.sourceGadgetId`), which a republish keeps, to the console's current
   * publication's frozen install, or why there is none (`EmbeddedConsoleWidget`). Reads only what
   * the console publishes. Answered to whoever may read this workspace's published consoles (build
   * or use access), with no operate session required. Denied to the operate session.
   */
  resolveEmbeddedWidget(consoleId: string, sourceGadgetId: WorkpieceId): Promise<EmbeddedConsoleWidget>;
  /**
   * Open a widget embedded in a Wiki page (FAC-12), as `resolveEmbeddedWidget` named it: the
   * frozen install `gadgetId` that console `consoleId`'s published revision `revision` offers. It is
   * the same instance Operate runs, so a page and an operator share its state. For the use role
   * this is `getConsoleWidget` without its open-session requirement: being able to read the
   * workspace's published consoles is enough. Every call on the returned capability checks again
   * that the console is still published at `revision` and still offers the widget with a UI, and a
   * use session ends when its access is removed, so a kept capability stops working. Refused
   * otherwise, and for a widget published without a UI. Denied to the operate session.
   */
  getEmbeddedWidget(consoleId: string, revision: string, gadgetId: WorkpieceId): Promise<RpcStub<GadgetClient>>;
  /**
   * The instances of the published widget definition `blueprintId` version `version` (as InferOps'
   * widget search names it) that this workspace's published consoles offer now, with a UI
   * (FAC-13): each named as a Wiki embed names it, opened through `getEmbeddedWidget`, which checks
   * the offer again. Never a draft, an unpublished console's widget or a tools-only one. Answered to
   * whoever may read this workspace's published consoles (build or use access). Denied to the
   * operate session.
   */
  listWidgetInstances(blueprintId: string, version: number): Promise<ConsoleWidgetInstance[]>;
  /**
   * Starts reconnecting the connected account that connection `gatekeeperId` uses (FAC-119), for a
   * decision whose last attempt found its sign-in expired: the same flow as
   * `AuthenticatedApi.reconnectAccount`, for the caller's own account only. The account is resolved
   * here, so no client ever holds a connection's account id. Refused, starting nothing, with the one
   * `GATEKEEPER_RECONNECT_REFUSED` for every reason (another person's connection, another company's
   * included; one that records no account, or whose account was since removed; no such connection),
   * so a guessed id can't be told from another person's: the specific reason is logged on the server
   * only. Not available to the use role; the operate session reconnects its own workspace's
   * connections.
   */
  reconnectGatekeeper(gatekeeperId: WorkpieceId): Promise<ConnectFlowStart>;
  /**
   * Open an app a console places, as its published revision `revision` fenced it (FAC-89 part 2):
   * `gadgetId` is the live app, with its own storage and bindings, never a copy (see
   * `ConsolePublishedApp`). This is how the use role reaches an app a published console places,
   * which `getGadget()` refuses it. It opens only while the app's current commit is the one
   * published: once a builder changes the app, this refuses, saying a builder must publish the
   * console again, and never offers the changed code instead. Every call on the returned capability
   * checks that again, with the console still published at `revision` and open in the caller's
   * operate session, so a capability kept from before the change, or from an older revision, stops
   * working. Refused if the console is not published at `revision` or does not place the app there.
   * Build access opens the app's mainline as `getGadget()` does, after the same placement check.
   * Denied to the operate session.
   */
  getConsoleApp(consoleId: string, revision: string, gadgetId: WorkpieceId): Promise<RpcStub<GadgetClient>>;
  /**
   * Where console `consoleId` stands in the deployment's widget index (FAC-11): the InferOps
   * workspace it lists its widgets in, what InferOps answered for each widget its live publication
   * registers, and any withdrawal still owed; null for a console with none, as while the
   * deployment names no such service. Publishing and deleting a console write the index as the
   * person doing it, with their own sign-in. Needs build access.
   */
  getConsoleWidgetIndex(consoleId: string): Promise<ConsoleWidgetIndexReport | null>;
  /**
   * The InferOps workspaces the caller may list a console's widgets in, asked freshly with their
   * own sign-in: those where they hold InferOps' shared configuration `publish` permission. Empty
   * while the deployment names no such service. Needs build access.
   */
  listConsoleWidgetIndexWorkspaces(): Promise<WidgetIndexWorkspace[]>;
  /**
   * Sets the InferOps workspace console `consoleId` lists its widgets in, one of
   * `listConsoleWidgetIndexWorkspaces`, or clears it (null); the next publication writes there, and
   * nothing moves to another workspace on its own. Refused for a workspace the caller may not list
   * widgets in. Needs build access and, in a shared workspace, the shared configuration `publish`
   * permission.
   */
  setConsoleWidgetIndexTarget(consoleId: string, workspaceId: string | null): Promise<ConsoleWidgetIndexReport>;
  /**
   * The local states (FAC-86) a widget a console offers declares, as published revision
   * `revision` froze them, or null when it declares none. Checked as `getConsoleWidget` checks
   * the widget. This is what an operate session's widget state follows; it grants nothing.
   * Denied to the operate session.
   */
  getConsoleWidgetStates(consoleId: string, revision: string, gadgetId: WorkpieceId): Promise<WidgetStateMachine | null>;
  /**
   * The spec a builder's preview of draft bound view `entryId` of console `consoleId` at `revision`
   * shows: its source's `view.json` at `commitId`, or else at the source's current commit, read
   * strictly and checked as publication checks it. A pinned `commitId` must be the source's
   * current commit or one of its recent ancestors (the last 64 commits of its history), so another
   * gadget's commit is refused. The preview reaches it through
   * `OperateSession.getConsoleBoundView`, which checks the caller's session around it, but a build
   * client can also call it directly, with no operate session: that is acceptable, because build
   * access can already read the source's files. Needs build access; denied to the use role and the
   * operate session. Refused while bound views are off.
   */
  getConsoleBoundViewDraft(consoleId: string, revision: string, entryId: string, commitId?: string)
      : Promise<Pick<BoundViewDescription, "commitId" | "specText">>;

  // --- Agent artifact revisions (see `@gadgets/workshop-shared/agent-artifact`) ---
  //
  // Build access only. A draft is a permanent gadget's committed files; a published revision is
  // immutable, stored in this workspace under `<kind>/<name>@<N>`, and keeps the exact commit it
  // was published from. Every call on this capability is a signed-in person's: agents draft and
  // qualify through their own tools and never hold it.

  /**
   * Build the manifest for a gadget's committed code under `kind`, compute its digest and report
   * every refusal publishing it now would meet (pins, secrets), without storing anything.
   * Malformed input (an unsorted or duplicated pin list, a bad model requirement, a provisional or
   * code-less gadget) throws instead.
   */
  validateArtifact(gadgetId: WorkpieceId, kind: ArtifactKind, pins: ArtifactPin[],
      model: ArtifactModelRequirement | null): Promise<
      {manifest: ArtifactManifest, digest: ArtifactDigest, refusals: ArtifactRefusal[]}>;

  /**
   * Compare two published revisions of one kind and name by manifest: added, removed and modified
   * files, pin, model and binding changes. Throws `inexact_reference` for a non-exact reference
   * and a plain error for a missing revision or two different names.
   */
  diffArtifactRevisions(from: ArtifactRef, to: ArtifactRef): Promise<ArtifactChange[]>;

  /**
   * Publish an immutable revision from a gadget's committed code, recorded as published by the
   * calling person. The receiver rebuilds the manifest, recomputes the digest, checks the
   * qualification (bound to that digest, complete) and every pin, and only then stores it. An
   * identical republish of an existing name and number reports `created: false`. Publishing never
   * activates, schedules or binds anything.
   */
  publishArtifactRevision(gadgetId: WorkpieceId, kind: ArtifactKind, name: string, number: number,
      pins: ArtifactPin[], model: ArtifactModelRequirement | null,
      qualification: ArtifactQualification): Promise<ArtifactPublishResult>;

  /** Every published revision of one name, lowest number first, including superseded ones. */
  listArtifactRevisions(kind: ArtifactKind, name: string): Promise<ArtifactRevision[]>;

  /** One exact published revision, or null. Throws `inexact_reference` for a non-exact reference. */
  getArtifactRevision(ref: ArtifactRef): Promise<ArtifactRevision | null>;

  /**
   * Instantiate an exact revision as a new permanent gadget in this workspace, at the commit it
   * was published from, binding each requirement to a destination resource chosen now (the
   * assignment shape newGadgetFromBlueprint() takes). Every requirement must be assigned and no
   * other name may be; a mismatched type, vendor or exact model throws
   * `incompatible_requirement`. Nothing from the source environment is carried. Returns the new
   * gadget's id.
   */
  bindArtifactRevision(ref: ArtifactRef,
      bindings: Record<string, BlueprintBindingAssignment>): Promise<WorkpieceId>;

  /**
   * Create this workspace's artifact publisher connection: a built-in gatekeeper an agent uses to
   * validate a gadget as an artifact revision and to ask for it to be published. Every publish it
   * requests is queued as an action that a person must approve (never auto-approvable), and is
   * recorded as published by that person. Bind it into a gadget or an agent spawner's env like any
   * connection. Build access only.
   */
  newArtifactPublisherGatekeeper(): Promise<GatekeeperClient<any>>;

  /** Get metadata describing this workspace. */
  getMetadata(): Promise<GadgetMetadata>;

  /**
   * Get metadata describing this workspace and subscribe to changes.
   *
   * `callback` will be called once immediately with the current metadata, then again any time it
   * changes.
   *
   * Disposing the returned `RpcStub` will cancel the subscription.
   */
  subscribeToMetadata(
      callback: RpcStub<(metadata: GadgetMetadata) => void>)
      : Promise<RpcStub<{}>>;

  /**
   * Receive the current viewer roster, then incremental updates as viewers come and go.
   * A viewer is present for the lifetime of the openGadget() session.
   */
  subscribeToPresence(subscriber: RpcStub<PresenceSubscriber>): Promise<RpcStub<{}>>;

  /** Change the workspace title. */
  setTitle(title: string): Promise<void>;

  /** Change the workspace kind (see `WorkspaceKind`). Build role only. */
  setKind(kind: WorkspaceKind): Promise<void>;

  /**
   * Re-pin a blueprint install to `version` of the same blueprint, replacing the installed
   * gadget's code with that version's as a new commit. The install is gadget `gadgetId`'s, one
   * made by `installBlueprint` (see `GadgetSummary.installedFrom`), or, with no `gadgetId`, the
   * workspace's own (see `GadgetMetadata.installedFrom`), whose default gadget it replaces. The
   * explicit upgrade: nothing else moves an install. Bindings are kept as they are, and nothing is
   * copied from the source. Throws if there is no such install, the version doesn't exist, that
   * version's kind differs from the install's, or the two versions' data contracts are not both
   * declared and equal (see `BlueprintInstall.dataContract`). Build role only.
   */
  upgradeInstall(version: number, gadgetId?: WorkpieceId): Promise<void>;

  /**
   * Install a published blueprint version into this workspace as a new gadget, which is then an
   * install pinned to that version (see `GadgetSummary.installedFrom`) like the workspace one
   * `AuthenticatedApi.newGadgetFromBlueprint` makes. This is how an operate space (a workspace)
   * receives what Build published: the gadget can be placed on the space's screens and reached
   * through its consoles. Build role only; the workspace may be another person's.
   *
   * The caller must be able to read the blueprint (its id is the read capability). `bindings` are
   * resolved under the caller's own authority: accounts and models are the caller's, as with
   * `newGatekeeper`. `options` pins the version and kind exactly as for `newGadgetFromBlueprint`.
   * A binding that resolves to a mock dependency (a model registered as `mock`, or a resource
   * its gatekeeper reports as mock data) is refused, naming the binding, unless the workspace is
   * test-only (see `setTestOnly`). Every refusal happens before anything is created. Later, a
   * binding to a mock dependency added to the installed gadget is refused the same way. Returns
   * the new gadget's id.
   *
   * With `options.requestKey`, the install is idempotent per workspace: a repeated request with the
   * same key (a double submission, or a retry after a lost connection) creates nothing and returns
   * the gadget the first one created, waiting for it if it is still running.
   */
  installBlueprint(
    blueprintId: string,
    bindings: Record<string, BlueprintBindingAssignment>,
    options?: SpaceInstallOptions
  ): Promise<WorkpieceId>;

  /**
   * Mark this workspace test-only, or clear the mark (see `GadgetMetadata.testOnly`). A test-only
   * workspace accepts installs that depend on mock data or models; clearing the mark is refused
   * while one of its installs has such a dependency. The mark grants nothing. Build role only.
   */
  setTestOnly(testOnly: boolean): Promise<void>;

  /** Pin or unpin this workspace in the user's list. */
  setPinned(pinned: boolean): Promise<void>;

  /**
   * Instruct the workspace to delete itself, removing it from the User's workspace list and
   * deleting all data. Further method calls will fail.
   *
   * TODO: Implement undelete, maybe using PITR...
   */
  deleteSelf(): Promise<void>;

  /**
   * Subscribe to the workspace's workpiece list.
   *
   * The subscriber receives one entry() per existing workpiece, followed by ready(), then
   * incremental entry()/removed() calls as workpieces are created, renamed, or deleted, and
   * whenever a summary field changes (a gadget's head, a worktree's accepted or head commit).
   * Gadgets and worktrees are delivered (see WorkpieceSummary for which subscriptions see
   * worktrees).
   *
   * Disposing the returned `RpcStub` will cancel the subscription.
   */
  subscribeToWorkpieces(subscriber: RpcStub<WorkpiecesSubscriber>): Promise<RpcStub<{}>>;

  /**
   * Create a new gadget workpiece in this workspace. `title` is required -- gadgets have no
   * default title. The new gadget starts with no files and no bindings.
   *
   * If `chatId` is provided, the creation is provisional to that chat, exactly like code edits
   * made with a chat open: a `changes` message records it in the chat log (see
   * `createdGadgets`), and the gadget remains pending (see WorkpieceSummary.chatId) until
   * the user accepts the chat's changes through that message (merging deletes the pending marker;
   * reverting deletes the gadget). Without `chatId` the gadget is created permanently, with an
   * empty initial commit as its head (see WorkpieceSummary.commitId).
   *
   * `bindingName` is the name under which the gadget appears in chat envs and the workspace
   * default binding list (see validateBindingName()). When absent, the server chooses one from
   * the title (via the quick model when configured, else a generic fallback). Gadget binding
   * names are unique within the workspace: throws if the name is already taken by another
   * gadget -- including one still pending in another chat (retry after that chat's changes are
   * accepted or reverted).
   */
  createGadget(title: string, chatId?: number, bindingName?: string)
      : Promise<RpcStub<GadgetClient>>;

  /**
   * Get the gadget with the given workpiece ID. To allow for pipelining, this throws an
   * exception if there is no such gadget.
   */
  getGadget(id: WorkpieceId): Promise<RpcStub<GadgetClient>>;

  /**
   * Read a commit's whole tree as nested TreeNodes: the root directory's entries, each
   * directory carrying its own, in git tree order (byte order of names, a directory sorting as
   * if its name had a trailing `/`). Only tree objects are read -- never blobs -- so the
   * response is proportional to the commit's entry count. Commits are immutable, so responses
   * are cacheable client-side by commit ID. Like readFilesAtCommit(), the read may pull missing
   * trees through the gatekeeper that provided the commit.
   *
   * Together with readFilesAtCommit() this is how clients read committed code: a workpiece's
   * tree at its head or accepted commit (outside any chat, or when the open chat has no pin for
   * it), and the base content of a chat's pins (see ChatCodeBase), one file at a time as it is
   * opened or edited.
   */
  listTree(commitId: string): Promise<TreeNode[]>;

  /**
   * Read the content of the named files at a commit. Returns one `[path, FileAtCommit]` entry
   * per requested path, in request order (a list of pairs rather than a path-keyed object so
   * that file names like `__proto__`, which RPC deserialization drops from object keys, survive
   * in transit -- see CodeChange in `@gadgets/workshop-shared/code-change`). Blobs missing from
   * the workspace's git store are pulled in one batch through the gatekeeper that provided the
   * commit; a pull failure fails the whole call, since it is transient or actionable rather than
   * a fact about any one file, whereas per-file conditions -- absent path, symlink, submodule,
   * binary or oversized content -- are reported per entry (see FileAtCommit).
   *
   * At most MAX_READ_FILES_PER_CALL paths per call. The server stops decoding once the
   * accumulated text exceeds READ_FILES_RESPONSE_BUDGET and omits the remaining paths from the
   * result, so a missing entry means "not answered, ask again" -- never "absent", which is
   * always stated explicitly. Responses are cacheable by (commit ID, path).
   */
  readFilesAtCommit(commitId: string, paths: string[])
      : Promise<[path: string, FileAtCommit][]>;

  /**
   * Walk the commit graph from `fromCommit` (that commit first, then its ancestry), returning up
   * to `depth` commits' metadata -- all reachable commits when `depth` is omitted. Traversal
   * order for merge commits follows git log's default (reverse chronological). Like
   * listTree(), results are immutable and cacheable.
   */
  getCommitLog(fromCommit: string, depth?: number): Promise<CommitInfo[]>;

  /**
   * Submit one code change on a chat's branch. This is the only way to edit code: committed code
   * cannot be written directly -- gadget heads only advance when a chat's changes are accepted
   * (see mergeChanges()).
   *
   * `submission.change` is expressed against the chat's content as of
   * `(submission.generation, submission.revision)` -- that is, the submitter has applied every
   * accepted change of that generation's stream up to and including that revision (see
   * ChatCodeBase). The server transforms the change over any changes accepted since, validates it,
   * appends it to the stream, and broadcasts it (AiChatSubscriber.changeApplied()); the returned
   * `(generation, revision)` is where it landed.
   *
   * `submission.pins` must carry one declaration per *permanent* gadget the change touches that is
   * not yet pinned in the chat, each naming the head commit the client's content derives from.
   * The server checks that each declared base is the gadget's current head, or a parent of it
   * (tolerating a race with one concurrent merge), and establishes the pin atomically with the
   * change. A declaration identical to the existing pin is accepted idempotently; one naming a
   * different `baseCommit` (a race between two first editors) throws. Exception: a gadget still
   * pending in this chat has no head commit to pin (see WorkpieceSummary.commitId), so its changes
   * carry no declaration and build its content up from nothing (see ChatCodeBase). A worktree
   * declaration is accepted iff its `baseCommit` is the worktree's accepted commit -- the
   * content as of the chat's last accept, the analog of a gadget's head -- exactly, with no
   * parent tolerance (only this chat's accept moves it, and that closes the generation).
   *
   * Retries: `submission.clientId` names the client's editing session and `submission.seq`
   * numbers its submissions from 1. The server remembers each session's last accepted seq and
   * where it landed -- independently of the changes themselves, so recognition survives
   * materialization, epoch resets, and destructive generation bumps -- and answers a retry of
   * that seq with the recorded result instead of applying it twice. A transport failure must
   * therefore be retried with the *same* seq and an identical payload, never renumbered or
   * re-composed (OT, unlike a CRDT, does not tolerate double-application); a same-seq
   * submission whose content differs is a client bug and is rejected. A seq one past the last
   * accepted (or 1 from a new session) is the next change; anything else is rejected -- discard
   * local edits and rebuild under a fresh clientId. Only the last submission is remembered, so
   * keep at most one in flight.
   *
   * While an agent turn is active, the call throws a retryable error: keep the queued change and
   * resubmit after the turn ends. (The UI already locks editing during turns; this backstops
   * races.)
   *
   * A submission still rooted in the *previous* generation, when that generation was closed by
   * a merge (a content-preserving bump; see ChatCodeBase.generation), is transformed across the
   * boundary and lands in the current generation, so typing straight through someone's accept
   * is seamless. Such a submission's pin declarations are ignored (they describe pre-merge
   * heads; the server derives the new pins itself), and it is rejected if it touches a gadget
   * in ChatCodeBase.prior.discontinuousGadgets (the merge visibly changed that gadget's
   * content) or a gadget that has since been re-pinned at a different base.
   *
   * Every other rejection means the client's local state is unusable: a generation ended by a
   * destructive bump (revert, draft discard, turn abort), a revision older than the server's
   * retained transform window, or an invalid change all mean the client must discard its local
   * edits and rebuild from fresh metadata.
   */
  submitCodeChange(chatId: number, submission: CodeChangeSubmission)
      : Promise<{generation: number, revision: number}>;

  /** Get an existing gatekeeper by workpiece ID. Throws if the ID doesn't exist. */
  getGatekeeperById(id: WorkpieceId): Promise<GatekeeperClient<any>>;

  /**
   * Get the existing gatekeeper bound to a resource, by the canonical URL the gatekeeper itself
   * reports for it (ResourceDescription.url), or null if this workspace holds no connection to
   * that resource. When several connections name the same resource, the oldest is returned.
   *
   * This only finds a connection that newGatekeeper() created, so the URL grants nothing: the
   * capability was minted from the creator's connected account through the admin-policy
   * chokepoint, and a collaborator was verified against it with their own account at open(). A
   * null result is the cue to offer newGatekeeper(), never to connect on the caller's behalf.
   *
   * Denied to the use role, so an operator never reads through the workspace owner's connection.
   * An operator resolves a resource a console shows in their own operate session's workspace
   * (`OperateSession.getWorkspace()`) instead, where a connection exists only if they created it
   * from their own connected account.
   */
  getGatekeeperByResourceUrl(resourceUrl: string): Promise<GatekeeperClient<any> | null>;

  /**
   * Opens the connection this workspace holds for governed resource `ref` (FAC-9; a custom table or
   * a tickets queue, `governedResourceOf`), found as `getGatekeeperByResourceUrl` finds one, as the
   * caller: a session offering only the governed contract (`describe`, `list`, `get`, `command`),
   * never the connector's other methods. The connector validates each request and logs each read as
   * an observation; a command is proposed for a decision. Null when no connection serves `ref`;
   * refused for a reference that names no governed resource. Open to build sessions and forwarded
   * by operate; refused to a use collaborator.
   */
  openGovernedSession(ref: string): Promise<GovernedSessionHandle | null>;

  /**
   * Try to create a new gatekeeper for this URL.
   *
   * `accountId` is the user's connected account to use to access this resource. To determine an
   * appropriate account, use `subscribeConnectedAccounts()` with a `filter` for this URL, then
   * let the user choose one.
   *
   * The new gatekeeper is a workspace-level workpiece; it is not bound into any gadget's `env` by
   * default. Use GadgetClient.bind() / bindWithSuggestedName() to expose it to a gadget.
   */
  newGatekeeper(accountId: number, resourceUrl: string): Promise<GatekeeperClient<any> | null>;

  /**
   * Create a new gatekeeper for an AI model binding. The model can be any returned by
   * listModels().
   */
  newAiModelGatekeeper(modelId: string): Promise<GatekeeperClient<any>>;

  /**
   * Create a new gatekeeper for an agent spawner binding. This allows the gadget to
   * programmatically spawn AI agents to complete tasks. The config may hold only
   * AgentSpawnerConfig's fields and needs a name; the caller becomes the agent's creator.
   */
  newAgentSpawnerGatekeeper(config: AgentSpawnerConfig): Promise<GatekeeperClient<any>>;

  /**
   * Change an agent spawner's name, model or instructions, and nothing else: its `env` stays as it
   * is, and any other field is refused. `expected` is the configuration the caller last read (from
   * GatekeeperClient.getCreationSpec()); if the spawner has changed since, the update is refused, so
   * two editors never overwrite each other unseen. Only the agent's creator may change its model or
   * instructions, because spawned agents run on the creator's account and act with the creator's
   * authority; anyone else with build access may change its name. Agents already spawned keep the
   * configuration they started with. Returns the new configuration.
   */
  updateAgentSpawner(id: WorkpieceId, expected: AgentSpawnerConfig,
      behaviour: AgentSpawnerBehaviour): Promise<AgentSpawnerConfig>;

  /**
   * An agent spawner's saved configuration, and whether the caller created it (and so may change
   * its model, instructions and env). For reopening an agent to edit it.
   */
  getAgentSpawner(id: WorkpieceId): Promise<{config: AgentSpawnerConfig, createdByYou: boolean}>;

  /**
   * Replace what an agent spawner's agents can reach: its `env`, validated as
   * newAgentSpawnerGatekeeper validates it, and never including this spawner or another that
   * reaches it, so an agent can't spawn itself. Kept apart from updateAgentSpawner so a capability
   * change is always its own, explicit step. Only the agent's creator may make it, because spawned
   * agents reach these bindings with the creator's authority. `expected` is as for
   * updateAgentSpawner. Agents already spawned keep the bindings they started with. Returns the new
   * configuration.
   */
  setAgentSpawnerEnv(id: WorkpieceId, expected: AgentSpawnerConfig,
      env: Record<string, WorkpieceId>): Promise<AgentSpawnerConfig>;

  /**
   * Fetch one page of action history, newest first by id (creation order). "all" (the default)
   * pages every record and a record type pages that type — pending records included, each at its
   * creation position; `filter: "pending"` pages only the currently-pending records — the query
   * half of the query-for-state/subscribe-for-deltas contract (see subscribeToActions()).
   *
   * Page size is a server constant. Pages are full until the last: absence of `nextBeforeId`
   * means the history is exhausted; otherwise it is the id of the last returned entry, to pass
   * as `beforeId` for the next-older page.
   */
  listActions(options?: {beforeId?: number, filter?: ActionHistoryFilter})
      : Promise<ActionHistoryPage>;

  /**
   * Approve an action that is currently in the "pending" state. The action will be performed on
   * approval.
   */
  approveAction(id: number): Promise<void>;

  /** Open, answer or reconcile one explicit caller-bound AG-UI approval in this action journal. */
  operateApproval(request: OperateApprovalRequest): Promise<OperateApprovalSnapshot>;

  /**
   * Reject an action that is in the "pending" state. This notifies the gatekeeper that it will not
   * be approved in the future.
   */
  rejectAction(id: number): Promise<void>;

  /**
   * List information about bound hooks (which could wake up a gadget asynchronously).
   *
   * The list spans the whole workspace; each entry names the gadget it wakes (see
   * BoundHookInfo.gadgetId), so a per-gadget view must filter on that.
   */
  listHooks(): Promise<BoundHookInfo[]>;

  /** Enable the hook with the given ID. Callbacks will begin flowing. */
  enableHook(id: number): Promise<void>;

  /** Disable the hook with the given ID. Callbacks will stop. */
  disableHook(id: number): Promise<void>;

  /** Permanently delete the hook. Implies disabling it. */
  deleteHook(id: number): Promise<void>;

  /**
   * Enable auto-approval of actions carrying the given `actionKind` (the
   * ActionDescription.actionKind) on the gatekeeper identified by `gatekeeperId`. Future actions
   * with that kind's tag whose author marked them `autoApprovable` are then applied automatically
   * without manual approval, and any matching action(s) already pending are applied immediately.
   *
   * Auto-approval rules are workspace-wide per gatekeeper: approving an action kind approves it
   * no matter which gadget invokes it.
   *
   * Once the workspace has read restricted data (`GadgetMetadata.containsRestrictedData`), rules
   * are stored but never fire: every action pends for manual approval.
   */
  setAutoApprovedActionKind(gatekeeperId: WorkpieceId, actionKind: ActionKind): Promise<void>;

  /**
   * Remove the auto-approval rule for `tag` on the given gatekeeper; matching actions then
   * require manual approval again.
   */
  removeAutoApprovedActionKind(gatekeeperId: WorkpieceId, tag: string): Promise<void>;

  /** List the currently-enabled auto-approval rules. */
  listAutoApprovedActionKinds(): Promise<Array<{ gatekeeperId: WorkpieceId; actionKind: ActionKind }>>;

  /**
   * List the auto-approvable action kinds offered by gatekeepers bound in this workspace. Each
   * entry identifies its connection and reports whether a matching auto-approval rule is enabled.
   */
  listPreApprovableActions(): Promise<PreApprovableAction[]>;

  /**
   * Accept an agent's pending connection request (a "connectionRequest" chat message). The caller
   * is responsible for having actually created the gatekeeper (via newGatekeeper()) and passes the
   * resulting gatekeeper id. The gatekeeper is surfaced to the agent as a named binding in the
   * chat's env, under the name the agent chose when it made the request (see
   * `connectionRequest.bindingName`). This marks the request accepted, updates the inline card,
   * and resumes the agent so it can use the resource.
   */
  acceptConnectionRequest(requestId: string, result: {gatekeeperId: WorkpieceId}): Promise<void>;

  /**
   * Deny an agent's pending connection request. Updates the inline card. Does NOT resume the agent:
   * the turn stays ended so the user can decide what to tell the agent to do instead.
   */
  denyConnectionRequest(requestId: string): Promise<void>;

  /**
   * Subscribe to action adds/updates. Dispose the returned stub to unsubscribe.
   *
   * The subscription delivers live deltas only — nothing pre-existing is replayed. Query for
   * state, subscribe for deltas: fetch the current pending set via
   * listActions({filter: "pending"}) and resolved history via the other filters. As with
   * subscribeToChat(), initiate the subscribe call before those reads — there is no need to
   * await its return, only to start it first — so nothing can slip between the snapshot the
   * pages reflect and the stream.
   *
   * The `startAfter` parameter is intended to be used when resubscribing after a disconnect:
   * specify the time of the last action seen, in order to ensure no actions were missed during
   * the disconnect. The bound is inclusive -- records last changed at exactly that time are
   * re-delivered (entries are upserts) -- and the replay arrives in change-time order, not
   * creation order. If not specified, the subscription starts from the current time.
   *
   * Do NOT use `startAfter` as a way to enumerate historical data. Use `listActions()` instead.
   * To ensure no holes between a subscription and historical data, call `subscribeToActions()`
   * immediately before `listActions()`, similar to `subscribeToChat()`.
   */
  subscribeToActions(subscriber: RpcStub<ActionsSubscriber>, startAfter?: Date): Promise<RpcStub<{}>>;

  /** List past AI chats. */
  listChats(): Promise<AiChatMetadata[]>;

  /**
   * List available models. The first listed model should be the default, unless the user has
   * chosen something else.
   */
  listModels(): Promise<AiChatAuthorInfo[]>;

  /**
   * Fetch one page of messages in the chat history for the given chat thread. If `beforeSequence`
   * is absent, fetch the current tail. Otherwise, fetch messages before that sequence.
   *
   * Note that if you plan to subscribe to updates, you should initiate the subscription first,
   * before fetching history. Otherwise, you could theoretically miss a message that is sent
   * between when you fetch the history and when you subscribe.
   *
   * In typical usage, the client subscribes to all chat activity upfront, but only fetches
   * histories if and when the user opens a specific.
   */
  getChatHistory(chatId: number, beforeSequence?: number): Promise<AiChatHistoryPage>;

  /** Fetch a single message from a chat thread. */
  getChatMessage(chatId: number, sequence: number): Promise<AiChatMessage | undefined>;

  /**
   * Subscribe to all new chat messages (across all threads).
   *
   * If `startAt` is given, it must be a date in the past. All messages starting from that date
   * will be sent upfront. This is intended to allow resubscribing after being disconnected. If
   * `startAt` is omitted, only new messages will be sent.
   *
   * Generally, a client should subscribe to chats immediately on loading the gadget editor. If
   * the client needs to call any methods like `listChats()` to backfill content, it should make
   * these calls after `subscribeToChat()`, so that there's no chance of missing a message. (It is
   * not necessary to wait for `subscribeToChat()` to return -- only to initiate the call before
   * other read calls.)
   */
  subscribeToChat(subscriber: RpcStub<AiChatSubscriber>, startAfter?: Date): Promise<RpcStub<{}>>;

  /**
   * Lists slash commands available from Gatekeepers currently attached to this Gadget, including
   * ambient ones.
   */
  listSlashCommands(): Promise<SlashCommandChoice[]>;

  /** Start a durable read-only chat in the owner's Operate workspace, using their model.
   * consoleRead explicitly adds the flag-gated C6 read tools; omission remains page-only. */
  newOperateReadChat(message: string, consoleRead?: boolean): Promise<number>;

  /** Fresh authorized console projection for a console-read chat; marks taint before discovery.
   * Null means disabled, unavailable or no longer authorized. It grants no capabilities. */
  getReadConsole(chatId: number): Promise<OperateConsoleRead | null>;

  /**
   * Starts a new chat with the given initial message or slash-command request. A slash command
   * always creates a visible chat event, even when it does not produce a message for the agent.
   * Slash-command requests cannot include capsules or attachments.
   *
   * `modelId` is one of the IDs in the result of `listModels()`, or null to inhibit AI response
   * (useful when using chat to talk between humans).
   *
   * `formats` records where the message names one of the deployment's standard output formats, so
   * the transcript can draw it as a chip. Display only -- what the agent reads is the noun, which
   * is already in the text.
   */
  newChat(initialMessage: string | SlashCommandRequest, modelId: string | null,
          capsules?: CapsuleSpecifier[], attachments?: ChatAttachmentHandle[],
          formats?: MessageFormatRef[]): Promise<number>;

  /**
   * Send a message to the chat from this client. Sending a message causes the LLM to start
   * running if it isn't already.
   * If a slash command produces no message, only its visible invocation event is committed and the
   * agent does not run.
   * Slash-command requests cannot include capsules or attachments.
   *
   * `modelId` is one of the IDs in the result of `listModels()`, or null to inhibit AI response
   * (useful when using chat to talk between humans).
   *
   */
  sendChatMessage(chatId: number, message: string | SlashCommandRequest, modelId: string | null,
                  capsules?: CapsuleSpecifier[], attachments?: ChatAttachmentHandle[],
                  formats?: MessageFormatRef[]): Promise<void>;

  /**
   * Upload an attachment for use in a future chat message. This way by the time the user wants to
   * send the message, likely uploading is complete. `modelId` determines whether the
   * selected provider can receive a raw file attachment.
   *
   * Pass the returned handle to newChat() or sendChatMessage() to commit the attachment into chat history.
   */
  uploadChatAttachment(attachment: ChatAttachmentUpload, modelId: string | null): Promise<ChatAttachmentHandle>;

  /**
   * Fetch the bytes of a committed chat attachment over RPC. The canonical metadata is already
   * present in the message's ChatAttachmentRef. Images are inlined there, so this is normally used
   * only to download non-image attachments on demand.
   */
  getChatAttachmentContent(chatId: number, id: string): Promise<Uint8Array>;

  /** Delete an uploaded attachment that the user explicitly removed before sending the message. */
  deleteChatAttachment(id: string): Promise<void>;

  /**
   * Update the title of a chat. Usually not needed as a title is generated automatically from
   * the first message.
   */
  setChatTitle(chatId: number, title: string): Promise<void>;

  /**
   * Indicates that the user has requested that the chat's proposed changes be merged into the
   * mainline. Always merges *everything* the chat proposes -- changes not yet materialized into a
   * `changes` message are swept in first, and there is no way to accept only a subset.
   *
   * Accepting is only ever a fast-forward: every gadget touched by the merged changes must have
   * its chat pin equal to the gadget's current head commit (see
   * ChatGadgetPinState.mergedCommit). If mainline has advanced past any pin, nothing at all is
   * merged and the call returns a "stale" outcome (an expected result, not an exception; see
   * MergeChangesResult): call updateChatFromMainline(), resolve any conflicts, and retry.
   *
   * A successful merge closes the chat's current **epoch**: all merged content now lives in
   * commits, so the chat's code base resets to empty (every pin is dropped, the change stream
   * restarts at revision 0 under a new generation, and the merge message records
   * `epochBoundary`). Subsequent edits re-pin lazily against the new heads. The generation bump
   * is content-preserving: ChatCodeBase.prior describes the closed stream, and in-flight
   * submissions rooted in it are transformed onto the new generation rather than discarded (see
   * submitCodeChange()), so a client typing through someone's accept loses nothing.
   */
  mergeChanges(chatId: number): Promise<MergeChangesResult>;

  /**
   * Merge mainline commits that landed after this chat's pins into the chat's uncommitted state.
   *
   * Only *pinned* gadgets participate: an unpinned gadget's code was never modified in this
   * chat, so it tracks mainline head live and there is nothing to merge into. For each pinned
   * gadget whose ChatGadgetPinState.mergedCommit is behind the gadget's current head, the server
   * computes a 3-way text merge (base = the last merged commit, ours = the head, theirs = the
   * chat's current files) and applies the result to the chat as an ordinary change -- broadcast via
   * AiChatSubscriber.changeApplied(), so concurrent editors transform against it like any other
   * remote change -- recorded in a `changes` message carrying `mainlineMerge`, advancing the pin to
   * head. Conflicting hunks are left inline as 3-way conflict markers
   * (`<<<<<<<`/`|||||||`/`=======`/`>>>>>>>`) for the user or their agent to clean up; the
   * affected paths, each qualified by its gadget's binding name (`GADGET_NAME/path`), are
   * returned in sorted order and also recorded on the message. An empty `conflictPaths` means
   * every file merged cleanly (or there was nothing to merge).
   *
   * Once the chat is up to date (and mainline hasn't moved again), mergeChanges() succeeds as a
   * plain fast-forward.
   *
   * Whenever any pin advances, a `changes` message carrying `mainlineMerge` is recorded -- even
   * when the chat's content already matched mainline and there is no change to deliver -- so the
   * chat log always accounts for the advancement (see the revert restriction on
   * AiChatMessageBody.mainlineMerge).
   */
  updateChatFromMainline(chatId: number): Promise<{conflictPaths: string[]}>;

  /**
   * Indicates that the user has requested that proposed changes starting from the given sequence
   * number in the chat thread be reverted.
   *
   * Throws if the range covers a still-proposed mainline merge (see
   * AiChatMessageBody.mainlineMerge for why such a message cannot be erased), or if the range
   * erases the chat's conversion boundary while keeping an earlier still-proposed batch (see
   * AiChatMessageBody.conversionBoundary; a revert covering everything, `revertFrom` 0, always
   * satisfies this).
   *
   * Pins declared by reverted messages are removed from ChatCodeBase (a pin survives a revert
   * iff its declaring message survives), and changes not yet materialized into a message are erased
   * along with the reverted range. Erasing already-applied changes invalidates every client's local
   * state -- content they may have transformed against is gone -- so ChatCodeBase.generation is
   * bumped destructively: in-flight submitCodeChange() calls fail and clients rebuild instead of
   * corrupting the chat.
   */
  revertChanges(chatId: number, revertFrom: number): Promise<void>;

  /**
   * Materialize the chat's changes not yet covered by a durable `changes` message into one, without
   * merging anything into the mainline. (Materialization also happens automatically: at agent
   * turn start, at accept, and when the un-materialized changes grow past a size/age threshold. It
   * invalidates nothing -- the message's `watermark` tells clients which changes it absorbed.)
   */
  finalizeChatDraft(chatId: number): Promise<void>;

  /**
   * Discard the chat's changes not yet materialized into a durable `changes` message, without
   * affecting any messages. Pins those changes established (and no materialized message declared)
   * are removed with them, and ChatCodeBase.generation is bumped destructively, exactly as with
   * revertChanges(): clients' content contains the erased changes, so they must rebuild. A late
   * retry of an erased change is still recognized rather than applied as new (see
   * submitCodeChange()).
   */
  discardChatDraftChanges(chatId: number): Promise<void>;

  /** Delete a chat thread. */
  deleteChat(chatId: number): Promise<void>;

  /**
   * Request that any ongoing LLM session in the given chat immediately stop.
   *
   * If an LLM is running, the session is canceled subscribers will receive a metadata update
   * reflecting this before `stop()` returns.
   *
   * If no LLM is running, `stop()` does nothing and returns immediately.
   */
  stopAgent(chatId: number): Promise<void>;

  /**
   * Retry the agent on the given chat. This starts the agent without adding a new user message.
   * The agent will re-process the existing chat history using the specified model.
   *
   * Throws if an agent is already running on the chat.
   */
  retryAgent(chatId: number, modelId: string): Promise<void>;

  /**
   * Subscribe to the gadget worker's console logs. This allows the user to observe console logs
   * being produced by the gadget.
   *
   * At present, logs are not stored, so the only way to see them is to be subscribed when they
   * happen.
   *
   * To unsubscribe, dispose the returned stub.
   */
  subscribeToConsoleLogs(subscriber: RpcStub<ConsoleLogSubscriber>): Promise<RpcStub<{}>>;

  // --- Blueprint management ---
  //
  // Blueprint listing and maintenance are workspace-level (each blueprint record remembers which
  // gadget it exports). Creating a blueprint is per-gadget: see GadgetClient.createBlueprint().

  /** List blueprints created from this workspace's gadgets. */
  listBlueprints(): Promise<BlueprintGadgetSummary[]>;

  /**
   * Update an existing blueprint. Any combination of metadata and code can be updated
   * atomically in a single call with one propagation pass.
   *
   * - `title` / `description`: if provided, update the respective field.
   * - `updateCode`: if true, snapshot the source gadget's current committed code into the
   *   blueprint and increment the blueprint version.
   * - `updateBindings`: if true, refresh the blueprint's connection annotations from
   *   the source gadget's current bindings without changing the code snapshot.
   * - `dataContract`: the new version's data contract (see `BlueprintPublishOptions`). Only with
   *   `updateCode`; a version published without one has an unknown contract.
   *
   * At least one option must be provided.
   */
  updateBlueprint(blueprintId: string, options: {
    title?: string;
    description?: string;
    updateCode?: boolean;
    updateBindings?: boolean;
    screenshot?: BlueprintScreenshotUpload | null;
    dataContract?: number;
  }): Promise<void>;

  /** Delete a blueprint. Cleans up KV, R2, User DO, and local storage. */
  deleteBlueprint(blueprintId: string): Promise<void>;

  /**
   * Retry publishing a blueprint whose `dirty` flag is set (meaning a previous propagation
   * to User DO / KV / R2 failed).
   */
  retryBlueprintPublish(blueprintId: string): Promise<void>;

  // --- Collaborator management ---

  /**
   * List the connections a recipient with `role` must verify before opening this workspace, in
   * the order the connections were created. Reports what sharing will cost the recipient; it
   * grants nothing and mints no capability.
   */
  listObserverRequirements(role: CollaboratorRole): Promise<ObserverBindingNeed[]>;

  /** List all collaborators. Available to owner and all collaborators. */
  listCollaborators(): Promise<CollaboratorInfo[]>;

  /**
   * Add a collaborator by username/email. The caller must be the owner or an existing
   * collaborator. `role` is the access level to grant; the caller may not grant a role higher
   * than their own effective role. Returns the new collaborator's info, or null if the username
   * doesn't correspond to an existing account.
   */
  addCollaborator(username: string, role: CollaboratorRole,
                  note?: string): Promise<CollaboratorInfo | null>;

  /**
   * Remove a collaborator (identified by profile.id).
   *
   * Owner can remove anyone. A non-owner collaborator can only remove their own edge(s)
   * from the target. If the target still has edges from other sources, they keep access
   * and the return is an empty array. If no edges remain, the target is fully removed.
   *
   * When a target is fully removed, `keepUsers` lists the profile.ids of users who would
   * lose access transitively but should be retained. Their PermissionEdges through the
   * removed user are replaced with new edges from the caller. Users reachable only through
   * the removed user who are NOT in `keepUsers` are also removed.
   *
   * Returns the list of users whose access actually changed (removed or downgraded), including
   * the primary target. An empty array means the caller's edge was removed but no one's effective
   * access changed (the target retained their role through other edges).
   */
  removeCollaborator(profileId: string, keepUsers: string[]): Promise<AffectedCollaborator[]>;

  /**
   * Preview what would happen if a collaborator were removed. For a non-owner caller,
   * if the target has edges from other sources that would survive, returns an empty array
   * (the target would not actually be affected). Otherwise, returns the list of users whose
   * access would change (lose access or be downgraded to a lower role) as a consequence, so the
   * caller can present checkboxes for which to keep vs. remove.
   */
  previewRemoveCollaborator(profileId: string): Promise<AffectedCollaborator[]>;

  // --- Share link management ---
  //
  // A share *link* may back several keys: `createShareLink` mints the first and `newShareLinkKey`
  // mints more on demand. Renaming, revoking, and grants apply to the link.

  /**
   * Create a share link. The server generates a random 128-bit key, stores its HMAC-SHA-256
   * hash, and returns the raw key (hex-encoded) along with the id of the link it created. The
   * caller constructs a URL from the key. The raw key is never stored server-side. `role` is the
   * access level granted to anyone who redeems the link; the caller may not grant a role higher
   * than their own effective role.
   */
  createShareLink(role: CollaboratorRole, note?: string)
      : Promise<{ key: string; linkId: string }>;

  /**
   * Mint a fresh secret for an existing link so the user can copy a new URL without creating a
   * whole new link. The old secrets remain valid, and revoking the link revokes them all together.
   */
  newShareLinkKey(linkId: string): Promise<{ key: string }>;

  /** List active share links (for management UI). */
  listShareLinks(): Promise<ShareLinkInfo[]>;

  /**
   * Update a share link's management metadata. The raw secrets are not available after creation;
   * this only edits the stored note used by the management UI.
   */
  updateShareLink(linkId: string, note?: string): Promise<void>;

  /**
   * Revoke a share link by its `linkId`, which revokes every secret ever minted for it. Users who
   * gained access through the link may be transitively removed or downgraded. `keepUsers` lists
   * profile.ids of users who should be retained at their prior role with fresh edges from the
   * caller. Returns the list of users whose access actually changed (removed or downgraded).
   */
  revokeShareLink(linkId: string, keepUsers: string[]): Promise<AffectedCollaborator[]>;

  /**
   * Preview what would happen if a share link were revoked. Returns the list of users whose access
   * would change (lose access or be downgraded to a lower role) as a consequence, so the caller
   * can present checkboxes for which to keep vs. remove.
   */
  previewRevokeShareLink(linkId: string): Promise<AffectedCollaborator[]>;
}

export type AiChatMetadata = {
  id: number,
  title: string,
  started: Date,
  lastActive: Date,

  /**
   * If present, an LLM (described by the author info) is currently actively responding to the
   * chat.
   */
  activeAgent?: AiChatAuthorInfo,

  /**
   * The workpieces to which this chat has proposed changes that have not been accepted yet
   * (including changes not yet materialized into a durable `changes` message): gadgets and
   * worktrees whose code the chat modified (pinned in the current epoch -- for a worktree, an
   * explicit commit() counts as a modification), gadgets it provisionally created, and gadgets
   * it added a binding to. A worktree's creation alone is not listed: the worktree is private to
   * the chat either way, so a checkout made only to be read proposes nothing (see
   * AiChatMessageBody.createdWorktrees). Absent (or empty) when the chat proposes nothing --
   * the pending-changes accept/discard affordances and per-workpiece draft previews key off this
   * list. Derived server-side and delivered on metadata updates; never submitted by clients.
   * (This replaces the earlier `hasProposedChanges` boolean; values of that retired field may
   * linger in stored metadata but are never delivered as truth.)
   */
  proposedChangeWorkpieces?: WorkpieceId[];

  /** If this was started from an agent spawner, the spawner's display name. */
  spawnerName?: string;

  /**
   * Tokens the model reported for this conversation's last step, if known. Cleared when compaction
   * changes what the next prompt will contain, until a step measures it again.
   */
  totalTokens?: number;

  /** Total cost of this conversation so far, in dollars, if known. */
  totalCost?: number;

  /**
   * Prompt tokens this conversation has sent to the model so far, including the ones the
   * provider read from or wrote to its prompt cache, if known. A running total, like
   * `totalCost`: compaction does not reset it.
   */
  promptTokens?: number;

  /** How many of `promptTokens` the provider read from its prompt cache. */
  cacheReadTokens?: number;

  /** How many of `promptTokens` the provider wrote to its prompt cache. */
  cacheWriteTokens?: number;

  /**
   * First sequence this chat still replays. Everything before it is covered by a compaction
   * checkpoint; those messages remain in canonical history but no longer drive current-state reads.
   */
  compactedTo?: number;

  /**
   * The chat's code-branch state for its *current epoch*: which gadgets are pinned (and where),
   * plus the stream position and generation that submitCodeChange() validates against. Delivered
   * via AiChatSubscriber.metadata(), and re-delivered when its shape changes -- a pin
   * established or advanced, a generation bump -- but not on every accepted change: clients track
   * `revision` live via AiChatSubscriber.changeApplied().
   *
   * Absent until something first needs it; an absent record means
   * `{pins: [], generation: 0, revision: 0}`, and both sides use that reading -- a new chat's
   * first submitCodeChange() simply passes `generation: 0, revision: 0`.
   */
  codeBase?: ChatCodeBase;
};

/**
 * A chat's code-branch state (see AiChatMetadata.codeBase). A chat behaves like a branch: its
 * uncommitted changes are one revisioned stream of code changes (see
 * `@gadgets/workshop-shared/code-change`) applied on top of pinned commits, and accepting the
 * changes fast-forwards each touched gadget's head (see Overseer.mergeChanges()). A gadget
 * joins the stream only when its code is first *modified* in the chat -- at that moment it is
 * pinned at a commit, whose tree its changes apply on top of. Unpinned gadgets always track
 * mainline head, live, and are read via Overseer.listTree()/readFilesAtCommit(). One exception:
 * a gadget created within this chat and still pending has no head commit to pin, so it stays
 * unpinned while its changes build its content up from nothing (every file starts with a
 * `set`); the merge that makes it permanent ends the epoch anyway, and in later epochs it pins
 * like any other gadget. A worktree (see createdWorktrees) follows the same rule with its
 * accepted commit in the role of the head: unpinned it reads as that commit's tree, its first
 * modification pins it there, and an accept advances the accepted commit rather than creating a
 * mainline commit.
 *
 * Clients derive the chat's content themselves: for each pin, start from `baseCommit`'s tree
 * (Overseer.listTree(baseCommit), with each file's text read by path via readFilesAtCommit()
 * only when something needs it -- an `edit` to apply, or a file the user opens; a whole
 * repository tree is never fetched); apply the current epoch's non-reverted `changes` messages'
 * changes in log order; then apply the changes not yet materialized into a message, delivered
 * in revision order via AiChatSubscriber.changeApplied(). Accepting changes ends the epoch: the
 * pin set resets to empty and the change stream restarts.
 */
export type ChatCodeBase = {
  /**
   * Per-workpiece pins: every permanent gadget, and every worktree, whose code has been modified
   * in the current epoch.
   */
  pins: ChatGadgetPinState[];

  /**
   * Identifies the chat's current change stream. submitCodeChange() validates against this; it is
   * bumped by every operation that invalidates the stream clients are rooted in. Bumps come in
   * two classes. **Content-preserving** (a merge's epoch reset): the stream identity changes
   * but the content carries over -- `prior` describes the closed stream, and in-flight
   * submissions are transformed onto the new generation (see submitCodeChange()). **Destructive**
   * (a revert, draft discard, or agent turn abort erased already-applied changes): content other
   * clients may have transformed against is gone, so they must discard local state and rebuild.
   * Pin additions and updateChatFromMainline() do *not* bump -- they only append changes.
   */
  generation: number;

  /**
   * Sequence number of the message that opened the current epoch: an `epochBoundary` merge
   * message, or a migrated chat's `conversionBoundary` changes message. Absent when the epoch
   * runs from the start of the chat. Only `changes` messages after this point contribute to the
   * chat's current content.
   */
  epoch?: number;

  /**
   * Revision of the most recently accepted change of the current generation's stream (changes are
   * numbered sequentially from 1; 0 means none yet). Restarts with each generation, so
   * `(generation, revision)` identifies a point in the chat's uncommitted-change stream. This
   * field is a snapshot as of this metadata delivery; clients track the live position via
   * AiChatSubscriber.changeApplied().
   */
  revision: number;

  /**
   * Present after a content-preserving generation bump (a merge's epoch reset): describes the
   * closed generation so clients can hand off to the new one without losing anything. A client
   * still processing generation `prior.generation` first applies its remaining changeApplied()
   * deliveries -- that stream is complete once seen through `finalRevision` -- and then
   * switches. Content is identical across the boundary for every gadget except those listed in
   * `discontinuousGadgets`, which must be rebuilt from head (dropping pending local changes that
   * touch them; the server would reject those anyway). Absent after a destructive bump, whose
   * closed stream is unusable anyway.
   */
  prior?: {
    /** The closed generation. */
    generation: number;

    /** The closed generation's terminal revision: its stream is complete through here. */
    finalRevision: number;

    /**
     * Gadgets whose chat content did not carry across the epoch reset: the pin was dropped
     * while the chat's content for the gadget differed from the new head (it was pinned but had
     * no net change to commit, and mainline had moved past its pin). Usually empty.
     */
    discontinuousGadgets: WorkpieceId[];
  };
};

/**
 * One workpiece's pin within a chat (see ChatCodeBase): the record that the gadget's (or
 * worktree's) code was modified for the first time in the chat's current epoch, fixing the
 * commit its uncommitted changes apply on top of. A pin is established by that first
 * modification -- a submitCodeChange() pin declaration, or the agent's first write (for a
 * worktree, also its first commit()), which pins at the then-current head (a worktree's
 * accepted commit) -- and lasts until the epoch ends or the declaring message is reverted.
 *
 * This same shape is both the declaration a client submits with a first modification
 * (CodeChangeSubmission.pins) and the permanent record of it in the chat log (the `pins` field of
 * a "changes" message) and in compaction checkpoints. The log record is what a closed epoch's
 * content is reconstructed from: start from `baseCommit`'s tree, then apply the epoch's changes
 * in order. Nothing here ever changes once recorded; a pin's mutable state lives in
 * ChatGadgetPinState.
 */
export type ChatGadgetPin = {
  /** The pinned gadget. */
  gadgetId: WorkpieceId;

  /**
   * The commit whose tree the chat's uncommitted changes for this gadget apply on top of.
   * Immutable for the life of the pin: every change recorded for this gadget since is expressed
   * against content rooted here, so the base moving would invalidate them all. (Mainline movement
   * is merged into the chat as ordinary changes, advancing ChatGadgetPinState.mergedCommit --
   * never this.)
   */
  baseCommit: string;
};

/**
 * A pin's current state within a chat (see ChatCodeBase.pins): the immutable ChatGadgetPin the
 * epoch recorded, plus how far mainline has been merged into the chat since. That addition is
 * live state rather than history, which is why it is absent from the declaration a client submits
 * and from the record the chat log keeps.
 */
export type ChatGadgetPinState = ChatGadgetPin & {
  /**
   * The most recent mainline commit whose content has been merged into the chat for this gadget.
   * Starts equal to baseCommit and advances on updateChatFromMainline(). Accepting the chat's
   * changes requires this to equal the gadget's current head (WorkpieceSummary.commitId); a
   * difference means the chat is stale and the UI should offer updating from mainline.
   */
  mergedCommit: string;
};

/**
 * One client code-change submission (see Overseer.submitCodeChange() for the full validation and
 * retry contract).
 */
export type CodeChangeSubmission = {
  /**
   * The generation of the chat's change stream the submission is rooted in (see
   * ChatCodeBase.generation).
   */
  generation: number;

  /**
   * The revision within `generation` the change is expressed against: the submitter has applied
   * every accepted change up to and including this revision (0 = none). The server transforms the
   * change over any changes accepted since.
   */
  revision: number;

  /**
   * Identifies the client's editing session: a client-generated random token (e.g. a UUID),
   * minted fresh each time the client builds or rebuilds its local editing state and never
   * shared between concurrent sessions (two tabs are two clients). Together with `seq` this
   * makes submissions idempotent: the server remembers each session's last accepted submission
   * and recognizes retries. Sessions are scoped to the authenticated user, so the token only
   * needs to be unique among that user's own sessions. See Overseer.submitCodeChange() for the full
   * contract.
   */
  clientId: string;

  /**
   * This submission's sequence number within the client session, starting at 1 and incrementing
   * by 1 per change. Retry a transport failure with the same seq and an identical payload -- never
   * renumber or re-compose a submitted change; the server rejects a reused seq whose content
   * differs. Because the server remembers only the last accepted seq per session, at most one
   * submission may be in flight at a time (see Overseer.submitCodeChange()).
   */
  seq: number;

  /**
   * Pin declarations, one per permanent gadget this change touches that is not yet pinned in the
   * chat (a gadget still pending in the chat is never pinned or declared), and one per worktree
   * it touches that is not yet pinned -- pending or not, since a worktree's content is its
   * accepted commit's tree, never built up from nothing. The same shape is what the chat log
   * keeps permanently; see Overseer.submitCodeChange() for the validation rules.
   */
  pins?: ChatGadgetPin[];

  /** The change itself. */
  change: CodeChange;
};

/**
 * Result of Overseer.mergeChanges(). A stale chat is an expected outcome of the accept flow --
 * someone else's accept can land at any time -- so it is reported as a value for ordinary
 * control flow, not thrown as an error.
 */
export type MergeChangesResult = {
  /**
   * "merged": the changes were accepted; every touched gadget's head fast-forwarded (also the
   * outcome when there was nothing to merge). "stale": nothing was merged -- mainline advanced
   * past one of the chat's pins, so the accept could not fast-forward; call
   * updateChatFromMainline(), resolve any conflicts, and retry.
   */
  outcome: "merged" | "stale";
};

/**
 * One page of a chat's history, bounded below by a compaction checkpoint. Compaction doesn't delete
 * messages, so a long thread is read one checkpoint-delimited page at a time.
 */
export type AiChatHistoryPage = {
  /** The page's messages, ascending by sequence. */
  messages: AiChatMessage[];

  /** The checkpoint bounding this page below, absent once the page reaches the thread's start. */
  compacted?: {
    /** First sequence in this page. Pass as `getChatHistory`'s `beforeSequence` for the page before. */
    to: number;

    /**
     * Summary that replaces the messages before `to` in subsequent model prompts, exposed so the
     * user can inspect the context kept across the boundary.
     */
    summary: string;

    /**
     * Changes still proposed before `to`, composed into one code change, so the client can show
     * pending changes without loading the messages that recorded them. Composes over the base
     * trees of the pins the compacted messages established (which remain in ChatCodeBase.pins),
     * before any later messages' changes.
     */
    proposedChange?: CodeChange;
  };
};

/**
 * Filter for listActions(): "all" for every record, one specific record type, or "pending" for
 * only the currently-pending records (of any type). Pending records appear in the type views and
 * "all" too, so history shows everything the agent has attempted.
 */
export type ActionHistoryFilter = "all" | "pending" | ActionLogEntry["type"];

/**
 * Whether a record passes an ActionHistoryFilter. Used by the client's live-merge; the server's
 * listActions() answers the same question from its byHistoryFilter index, whose key derivation
 * must stay in lockstep with this function so the two ends of the wire can't drift.
 */
export function matchesActionHistoryFilter(
    record: {type: ActionLogEntry["type"], state: ActionState},
    filter: ActionHistoryFilter): boolean {
  return filter === "pending"
      ? record.state === "pending"
      : filter === "all" || record.type === filter;
}

/**
 * A record's last state-change time: appliedAt once a resolution has stamped it, else the time of
 * its last unsuccessful apply (a failed action has no appliedAt), else createdAt. The server's
 * byLastChanged resume index keys on this (actionLastChangedKey in overseer.ts) and the client's
 * resume watermark must reproduce it exactly — derive it only through this helper.
 */
export function actionChangeTime(record: Pick<ActionLogEntry, "appliedAt" | "createdAt">
    & { lastAttempt?: Pick<ActionAttempt, "at"> }): Date {
  return record.appliedAt ?? record.lastAttempt?.at ?? record.createdAt;
}

/** One page of action history from listActions(). */
export type ActionHistoryPage = {
  /** Matching records, descending id (creation order, newest first). */
  entries: ActionLogEntry[];

  /**
   * Id of the last returned entry; pass as `beforeId` for the next-older page. Absent when the
   * page reached the start of the history.
   */
  nextBeforeId?: number;
};

/**
 * Portable allow-list of a workspace's declared business records. It intentionally contains no
 * credentials, arbitrary Durable Object storage, or gadget-owned state. Pages are captured as
 * console/screen snapshots because the page API is scoped to those references.
 */
export type WorkspaceRecordExport = {
  /** Structural canvas projection; authored titles, targets and widget parameters are withheld. */
  canvases: {id: string; revision: string; schemaVersion: number; sections: {id: string; columns: 1 | 2 | 3; widgets: {id: string; kind: string; version: number; size: string}[]}[]}[];
  /** Console-referenced page projection; node labels, attachments, targets and parameters are withheld. */
  pages: {consoleId: string; screenId: string; source: ConsoleSource; page: {id: string; revision: string; schemaVersion: number; nodeCount: number; widgetCount: number}}[];
  /** Definition/revision references; titles and owner identity are withheld. */
  workflowDefinitions: {id: string; revisions: {revision: number; gadgetId: WorkpieceId; commitId: string; savedAt: Date}[]; published: {revision: number; at: Date} | null}[];
  /** Hook identifiers and pinned definition only; descriptions, URLs and display titles are withheld. */
  triggers: {hook: {id: number; gatekeeperId: WorkpieceId; gadgetId: WorkpieceId; enabled: boolean}; definition: WorkflowDefinitionRef | null}[];
  /** Control identifiers and reference only; labels, profile IDs and author identity are withheld. */
  triggerControls: {hookId: number; definition?: WorkflowDefinitionRef; configuredAt?: Date}[];
  /** Widget install references; refusal text and declared names are withheld. */
  widgetRegistry: {gadgetId: WorkpieceId; blueprintId: string; version: number; versionId: string; commitId: string | null; surfaces: {ui: boolean; toolCount: number; stateCount: number} | null}[];
  /**
   * Each gadget's id, the name of the Durable Object facet holding its storage, and the blueprint it
   * was installed from (null when built from scratch). The local company storage export reads that
   * facet's persisted state and applies its blueprint's allow-list; titles and binding names are withheld.
   */
  gadgets: {id: WorkpieceId; facet: string; blueprintId: string | null}[];
  /** Allow-listed action audit entries; actor identities use opaque IDs without names or emails. */
  actionLog: {id: number; gatekeeperId?: WorkpieceId; gatekeeper: string | null; method: string | null; outcome: import("./action-outcome.js").ActionOutcome; requestedBy?: {type: "user" | "agent" | "gadget" | "system"; id: string}; requestedAt: Date; decidedBy?: {type: AiChatAuthorInfo["type"]; id: string}; decidedAt?: Date; appliedRevision?: string; createdIdentifier?: string; runId?: string}[];
  /** Maximum number of newest action entries included in `actionLog`. */
  actionLogLimit: number;
  /** True only when more history exists than `actionLogLimit`; consumers must report this. */
  actionLogTruncated: boolean;
  /** Fixed reasons for omissions across the collections, safe to show in an exported artifact. */
  withheld: {canvases: string; pages: string; workflowDefinitions: string; triggers: string; triggerControls: string; widgetRegistry: string; gadgets: string; actionLog: string};
};

/** Lightweight attribution for a chat participant or configured model. */
export type AiChatAuthorInfo = {
  /** Original model choice when this author answered as its fallback; retry that choice next turn. */
  fallbackForModelId?: string;
  /** Model configuration is managed by the local runtime and cannot be edited or deleted in the UI. */
  managed?: boolean;
  /** Explicit subscription billing, when this model spends a connected ChatGPT allowance. */
  billing?: 'chatgpt-plan';
  /**
   * Is the author a human, AI, or Gadget?
   *
   * "gadget" means this is a prompt sent to an agent spawner -- i.e. a gadget spawned an
   * agent programmatically. In this case `id` is the gadget's owner's ID (for accounting purposes)
   * and `name` is the gadget title.
   */
  type: "user" | "agent" | "gadget";

  /** Unique user identifier, e.g. "kenton@cloudflare.com" or "gpt-5.1-pro". */
  id: string;

  /** Display name for author, e.g. "Kenton Varda" or "GPT" */
  name: string;

  /**
   * The user's preferred email address for git commits they author, set via
   * `AuthenticatedApi.setOwnCommitEmail()`. When absent, commits derive an address from `id`.
   * Self-asserted and unverified: it is attribution only and must never be read as identity.
   */
  commitEmail?: string;

  // Note: the avatar is intentionally not included here to keep this type lightweight (it's
  // embedded in every chat message). Fetch user avatars separately via
  // `AuthenticatedApi.getAvatar(userId)`.
};

export type AiChatMessage = {
  chatId: number;
  sequence: number;
  timestamp: Date;
  author: AiChatAuthorInfo;
} & AiChatMessageBody;

export type AiChatMessageBody = {
  /** A regular chat message. */
  type: "message";
  message: string;

  /**
   * The message may contain "capsules", which are embedded capabilities that reference external
   * resources. See `CapsuleSpecifier` for more.
   */
  capsules?: CapsuleSpecifier[];

  /**
   * Standard output formats the message names, e.g. "create a Doc for homework and Slides for the
   * presentation". See `MessageFormatRef`.
   */
  formats?: MessageFormatRef[];

  /**
   * If the AI produces any thinking/reasoning text, this is it. This should be hidden by default
   * but the user should have the option to expand it.
   */
  reasoning?: string;

  /** Messages from an AI agent can invoke tools. */
  toolCalls?: AiToolCall[];

  /** Attachments that were sent with this message. Actual bytes stored separately. */
  attachments?: ChatAttachmentRef[];

  /**
   * Sequence of the visible slash-command event that generated this agent-visible message.
   * Clients use this to group the two records for display.
   */
  generatedBySlashCommandSequence?: number;
} | {
  /**
   * A slash command exactly as requested by the client, retained for display and never included in
   * model context. A gatekeeper command does not itself start an agent turn -- the prompt it expands
   * to arrives as a separate `message`. A built-in command is handled by the Workshop, and this
   * record is what drives the turn it runs.
   */
  type: "slashCommand";
  request: SlashCommandRequest;

  /** Provider-supplied skill name for the display badge. Commands without one show no badge. */
  skillName?: string;
} | {
  /**
   * Represents changes made to the code by an agent tool call or by a collaborating user as part
   * of a chat. These changes are provisional until they are accepted.
   */
  type: "changes";

  /**
   * The code changes themselves, composed from the changes this batch materialized (see
   * `watermark`). Applies to the chat content produced by the current epoch's earlier messages,
   * with this message's own `pins` established first (see ChatGadgetPin). Absent when the
   * batch records only gadget creations and/or binding additions with no accompanying code
   * edits, and on pre-conversion messages (see `conversionBoundary`).
   */
  change?: CodeChange;

  /**
   * Obsolete. Before the git-storage migration this recorded the code version the message's
   * changes were built against. It survives only as stored data on old messages and drives
   * nothing.
   */
  observedCodeVersion?: number;

  /**
   * Pins this batch establishes: for each gadget listed, this message's `change` contains the
   * epoch's first modification of that gadget's code, applied on top of the pinned commit's
   * tree. Content reconstruction establishes each listed pin's base before applying the change (see
   * ChatGadgetPin).
   */
  pins?: ChatGadgetPin[];

  /**
   * The span of the change stream this batch materialized: this message's `change` is the
   * composition of generation `changesGeneration`'s changes from just past the previous
   * materialization's watermark through `throughRevision`. On receiving the message, clients drop
   * their local copies of the covered changes -- and a client that already applied them must not
   * apply `change` on top: the message re-records content those changes already delivered, it does
   * not add to it. The generation is included because revisions restart per generation; a delayed
   * message must never clear another generation's changes. Absent when the batch materialized no
   * changes (e.g. it records only creations/bindings), and on pre-conversion messages.
   */
  watermark?: {changesGeneration: number, throughRevision: number};

  /**
   * Present when this batch was produced by Overseer.updateChatFromMainline(): `change` merges
   * mainline commits into the chat. `conflictPaths` lists the files whose 3-way merge was not
   * clean, in sorted order, each qualified by its gadget's binding name
   * (`GADGET_NAME/path/to/file`); their merged contents carry inline conflict markers (or, for
   * delete-vs-modify, the surviving side's content) for the user or their agent to resolve.
   * `change` is absent when the chat's content already matched the merged mainline commits;
   * the batch then records only that the pins advanced.
   *
   * A batch carrying this cannot be reverted while still proposed (Overseer.revertChanges()
   * refuses): the merge advanced the chat's pins, and erasing its content while keeping the
   * advanced pins would let a later accept silently overwrite the mainline changes it
   * delivered.
   */
  mainlineMerge?: {conflictPaths: string[]};

  /**
   * Present on the synthetic message that converted this chat from the pre-git-storage
   * representation: its `change` collapses every uncommitted edit the chat had at migration time
   * into one diff against the chat's pinned commits. It acts as an epoch boundary: messages
   * before it are text-only history whose code payloads are no longer available. Present even
   * when the chat had nothing to convert (then with no `change` and no `pins`), because
   * ChatCodeBase.epoch needs a message to point at. The conversion change is all-or-nothing:
   * Overseer.revertChanges() refuses a range that erases this message while keeping any earlier
   * still-proposed batch (those batches' content was collapsed into this one and cannot survive
   * it), so the boundary and the pre-migration batches it collapsed are only ever discarded
   * together. Clients never display this message: the user took no action, and the migration it
   * records is not theirs to action.
   */
  conversionBoundary?: true;

  /**
   * Gadgets created as part of this batch of changes (by the agent's `createGadget` tool, or by
   * the user via Overseer.createGadget() with a chat open -- in the latter case `change` is
   * omitted). Like the code changes themselves, the creations are provisional: a merge
   * through this message makes them permanent, and a revert covering it deletes them. Titles are
   * denormalized for display, since a reverted creation's registry record is gone. `bindingName`
   * is the name under which the gadget appears in the creating chat's env (and, once merged, the
   * workspace default binding list); recording it here lets the creating chat pick the name back
   * up on replay.
   */
  createdGadgets?: {gadgetId: WorkpieceId, title: string, bindingName: string}[];

  /**
   * Worktrees created as part of this batch of changes (by the agent's `createWorktree` tool).
   * Deliberately separate from `createdGadgets` so a client can never mistake a worktree for a
   * gadget creation. Unlike a gadget creation, a worktree creation is not a proposed change (see
   * AiChatMetadata.proposedChangeWorkpieces), so it is not provisional either: recording this
   * message makes each worktree permanent (though private to this chat for life), nothing needs
   * accepting until the worktree is first modified, and a revert covering this message rolls
   * back the worktree's content and head but never deletes it. A creation pins nothing: like a
   * gadget, a worktree joins `pins` when it is first modified (see ChatGadgetPin). Batches
   * written before that was so carry the worktree's birth pin `{gadgetId: worktreeId,
   * baseCommit}` alongside the creation, which readers honor as an ordinary pin. `bindingName`
   * is the name in the creating chat's env, recorded so replay can pick it back up. The worktree
   * itself reaches the client as a WorktreeSummary on the workpiece subscription, and its
   * content rides `change` and `pins` like a gadget's.
   */
  createdWorktrees?: {worktreeId: WorkpieceId, title: string, bindingName: string}[];

  /**
   * Explicit worktree commits made as part of this batch: the agent's `commit()` calls on the
   * Worktree binding, each advancing the worktree's head from `previousHead` to `commit` (the
   * new head; also the call's return value). This is the durable, sequence-bearing record of the
   * advancement: the worktree registry record's head is updated in the same synchronous step
   * this message is written, and a revert covering this message rolls each affected worktree's
   * head back to its earliest reverted entry's `previousHead` (entries are ordered within the
   * message and messages by sequence, so multiple commits per step or per reverted range
   * compose). The commit objects themselves always remain -- content-addressed, and merely
   * dangling after a rollback -- so a queued push naming a rolled-back commit stays valid.
   */
  worktreeCommits?: {worktreeId: WorkpieceId, commit: string, previousHead: string}[];

  /**
   * Binding edges added to gadgets as part of this batch of changes (by the agent's
   * setGadgetBinding tool, or by the user binding a connection with a chat open -- in the latter
   * case `change` is omitted). Like `createdGadgets`, the additions are
   * provisional: the edge is visible only from this chat until a merge through this message
   * makes it permanent, and a revert covering it deletes the edge. `name` is the binding's name
   * within the gadget identified by `gadgetId`; `target` is the bound workpiece.
   */
  addedBindings?: {gadgetId: WorkpieceId, name: string, target: WorkpieceId}[];
} | {
  /**
   * Indicates that at this point in the chat, the user chose to merge all (non-reverted) changes
   * in this chat up to and including the given sequence number. `mergeThrough` is
   * server-computed: always the last sequence recorded before this message, since merges accept
   * everything (see Overseer.mergeChanges()).
   */
  type: "merge";
  mergeThrough: number;

  /**
   * Obsolete: the workspace-wide code version at which a pre-git-storage merge was applied.
   * Merges now record `commits` instead.
   */
  version?: number;

  /**
   * The commits this merge created: each touched gadget's new head (see
   * WorkpieceSummary.commitId). Empty when the merge created no commits (e.g. it covered only
   * gadget creations / binding additions, with no code changes). Present on every merge
   * message, including pre-migration ones: the git-storage migration synthesized a commit for
   * each historical merge and backfilled this field.
   */
  commits: {gadgetId: WorkpieceId, commitId: string}[];

  /**
   * This merge closed the chat's epoch: the chat's code base reset to empty and its change stream
   * restarted under a new generation, so content reconstruction starts fresh here (see
   * ChatCodeBase). Present on every merge message except pre-migration ones, which predate
   * epochs.
   */
  epochBoundary?: true;

  /**
   * No longer written; honored when read. Merges from when worktrees were pinned from birth
   * recorded here the re-pin of each live worktree in the new generation, at `baseCommit`: a
   * fresh local auto-commit capturing its uncommitted overlay when the closed epoch left it
   * dirty, else its unchanged base. Content reconstruction and compaction checkpoints still
   * re-root worktree content at these pins so the epochs they open fold as they were written.
   * Today a worktree pins on first modification like a gadget, and an accept merely advances
   * the worktree's accepted commit (to the same auto-commit) with no pin in the new generation,
   * so a merge written now carries no entry here. Auto-commits are internal bookkeeping,
   * squashed out of explicit history -- the worktree's reported head is untouched, and a later
   * explicit commit parents on that head, never on an auto-commit. Clients do not need to read
   * this field: a re-pin that is still in effect is mirrored in ChatCodeBase.pins, which is the
   * only pin source a client uses.
   */
  worktreePins?: {worktreeId: WorkpieceId, baseCommit: string}[];
} | {
  /**
   * Indicates that at this point in the chat, the user chose to revert all changes starting at the
   * given sequence number through the end of the chat as of that time. These changes are
   * completely erased from the chat's uncommitted state. Subsequent changes will be based only on
   * what existed before this point, and any later merge will not include the reverted changes.
   */
  type: "revert";
  revertFrom: number;
} | {
  /** Indicates that the agent in this chat performed an action. */
  type: "action",
  actionId: number;

  /**
   * Denormalized description of the action.
   *
   * This is inlined into the message at the time of query, so it is always present and always
   * current in messages delivered to the client. It is marked optional only because it is not
   * present in messages stored in the chat table on the server side.
   */
  actionLog?: ActionLogEntry;
} | {
  /**
   * Indicates that the AI agent accessed the gadget one or more times. This is logged in order
   * to track whether information known to the gadget may have tainted the agent session.
   */
  type: "useGadget";
} | {
  /**
   * Indicates that the agent run ended with an error (e.g. LLM API failure, abort, server
   * restart). This is displayed to the user with a "retry" button, but is NOT included in the
   * chat log sent to the LLM so the agent does not react to it.
   */
  type: "error";
  message: string;
  /**
   * Optional machine-readable code so the client can react specially (e.g. "usage_limit" opens
   * the "connect Cloudflare / add credits" modal instead of a generic error + retry).
   */
  code?: string;
} | {
  /**
   * Indicates that a call was delivered to the agent: a method was called on its `self` object
   * (which code run by the agent's `executeCode` tool receives, and may pass along or store) or on
   * the stub an agent spawner's `spawnCallable()` returned. The call activates the agent to
   * respond; nothing is returned to the caller.
   */
  type: "agentCallback";

  /** The method name that was called. */
  methodName: string;

  /** A depth-limited summary string of the arguments for the agent's context window. */
  argsSummary: string;

  /**
   * Name under which the arguments appear in the agent's `env`. Absent on messages from before
   * callable agents became durable, whose arguments are no longer available.
   */
  bindingName?: string;
} | {
  /**
   * **Obsolete.** A system-generated nudge message that was sent to the agent when it tried to
   * end its turn while agent callbacks were still unresolved. No longer emitted since callable
   * agents stopped returning values; retained so older chat logs remain readable.
   */
  type: "agentNudge";
  text: string;
} | {
  /**
   * The agent requested that the user connect a gatekeeper (e.g. "I need ClickHouse cluster X").
   * Rendered inline in the chat as an accept/deny card. State is mutated in-place when the user
   * accepts or denies; the message is re-delivered to subscribers so the card updates. On accept the
   * agent is resumed with the outcome (see the history builder in agent.ts); on deny the agent is
   * not resumed (the user drives what happens next).
   */
  type: "connectionRequest";

  /** Unique id used by acceptConnectionRequest()/denyConnectionRequest(). */
  requestId: string;

  /** The gatekeeper vendor the agent is requesting (id + denormalized display name). */
  vendorId: string;
  vendorName: string;

  /** Denormalized vendor logo URL, for the connection card icon. */
  vendorLogoUrl?: string;

  /**
   * Denormalized human-readable resource type/scope being requested (e.g. "Home Assistant
   * Instance", "Gmail Mailbox"), resolved from the vendor's supported resources at request time.
   */
  resourceTitle?: string;

  /**
   * A fully- or partially-specified resource URL, if the agent could infer one. When absent (or
   * incomplete) the accept flow opens the vendor's resource configurator to fill in the gaps.
   */
  resourceUrl?: string;

  /**
   * The urlPattern of the supported resource this request resolved to at request time (one of the
   * vendor's SupportedResource.urlPattern values, e.g. "https://github.com/:owner/:repo" or the
   * whole-instance "https://*"). The backend guarantees every connection request resolves to a
   * concrete resource (see resolveRequestedResource), and the accept modal pre-selects exactly this
   * resource — so accepting never opens a blank "create new connection" picker.
   */
  resourceUrlPattern?: string;

  /** Why the agent wants this connection. Shown to the user to inform their decision. */
  reason: string;

  /** Lifecycle state. Starts "pending"; set by the user's accept/deny. */
  state: "pending" | "accepted" | "denied";

  /**
   * Once accepted, the id of the created gatekeeper. The resource is surfaced to the agent as a
   * named binding in the chat's env; the agent can additionally bind it into a gadget via
   * setGadgetBinding if its gadget code needs it.
   */
  gatekeeperId?: WorkpieceId;

  /**
   * The name under which the resource will appear in the chat's env (`env.NAME` in executeCode)
   * once the request is accepted. Supplied by the agent as a required parameter of the
   * requestConnection tool -- the agent knows why it is requesting the resource, so it picks the
   * name itself -- and recorded here at request time. The name is claimed in the chat's scope
   * from that moment until the request is denied. Optional only because messages persisted
   * before named chat bindings existed lack it; those are named and stamped lazily at the
   * turn-start naming chokepoint.
   */
  bindingName?: string;
};

/**
 * Bytes to upload as a chat attachment.
 *
 * The server stores the bytes and returns the handle to pass when sending the message.
 */
export type ChatAttachmentUpload = {
  mimeType: string;
  content: Uint8Array;
  name?: string;
};

/**
 * Handle for an attachment that has been uploaded but not yet sent as part of a message.
 *
 * Pass this back unchanged when sending the chat message.
 */
export type ChatAttachmentHandle = {
  /** Clients must not infer storage paths from this ID or construct handles by hand. */
  id: string;
};

/**
 * Attachment metadata returned to clients.
 *
 * For image attachments, `content` carries the full image bytes inline so the client can render
 * them in the chat without an extra round trip. For other attachments, fetch the bytes on demand
 * via `Overseer.getChatAttachmentContent()`.
 */
export type ChatAttachmentRef = ChatAttachmentHandle & {
  mimeType: string;
  name?: string;
  size: number;

  /** Inlined bytes for small image attachments. Present only for images. */
  content?: Uint8Array;
};

/** Whether attachment bytes can be decoded and inlined into the agent's prompt as text. */
export function isTextLikeAttachmentMimeType(mimeType: string): boolean {
  if (mimeType.startsWith("image/")) return false;
  return mimeType.startsWith("text/") ||
      /\b(json|javascript|typescript|xml|yaml|csv|markdown)\b/.test(mimeType);
}

/**
 * Describes a tool call performed by an AI agent as part of a message.
 *
 * The agent addresses workpieces by their chat binding name (the `gadget`/`workpiece` parameters
 * on several variants), never by workpiece ID. Logs persisted before multi-gadget workspaces lack
 * these names; when a name is absent, the workspace's `defaultGadgetId` (from `GadgetMetadata`)
 * is assumed, and it is an error for it to be omitted when there is no default.
 */
export type AiToolCall = {
  /** ID of the original tool call, useful to reproduce the model messages. */
  toolCallId: string;

  /**
   * Obsolete. Before the git-storage migration this recorded the code version the tool call
   * observed. Its *presence* still marks the call as pre-migration -- history replay elides
   * such calls' observed content, which is no longer available -- but the value itself drives
   * nothing.
   */
  observedCodeVersion?: number;

  /** If the tool failed, the error. */
  error?: string;
} & ({
  /**
   * Any workpiece can potentially export files. Gadgets, in particular, export their source code
   * as files, but other workpieces may export other filesystems. Hence, a file is identified by
   * the pair of a workpiece reference (the `workpiece` chat binding name) and `filename`.
   */
  toolName: "readFile";
  input: {
    workpiece?: string;
    filename: string;

    /**
     * Optional line window: `startLine` is 1-based and `lineCount` is the number of lines to return
     * from there, each defaulting to the file's edge. A windowed read ends with a line stating the
     * range shown and where to continue. Absent on reads recorded before ranges existed.
     */
    startLine?: number;
    lineCount?: number;
  };

  /**
   * Present when the read was served from committed code rather than the chat's uncommitted
   * content: the workpiece was not pinned in the chat (see ChatGadgetPin), so the agent read the
   * file at its head -- a gadget's mainline head, a worktree's accepted commit -- and this is
   * the blob oid of the content it saw. History replay reproduces the read's exact text from
   * it, whatever the head holds now, and the agent's read-before-edit gate compares it against
   * the file's oid at the head an edit is about to pin at, refusing an edit anchored to content
   * another chat has since changed. Reads of pinned workpieces come from the chat's content,
   * which cannot go stale within an epoch, and carry no stamp.
   */
  observedOid?: string;

  /**
   * No longer written; honored when read. Before reads were stamped with the blob's oid
   * (`observedOid`), an unpinned read recorded the commit it read at; replay resolves the file's
   * blob from it by path.
   */
  observedCommit?: string;
} | {
  /**
   * Search a workpiece's files for lines matching a regular expression, in `grep -n` form. The
   * output, bounded as the model saw it, is recorded so replay doesn't re-run the search.
   */
  toolName: "grep";
  input: {
    workpiece: string;

    /** JavaScript regular expression, matched against each line. */
    pattern: string;

    /** A file to search, or a directory to search recursively. Absent means the whole workpiece. */
    path?: string;
  };
  output?: string;
} | {
  toolName: "writeFile";
  input: {
    workpiece?: string;
    filename: string;
    content: string;
  };
} | {
  toolName: "editFile";
  input: {
    workpiece?: string;
    filename: string;
    textToReplace: string;
    replacement: string;
  };
} | {
  /**
   * Describe a binding by name: one of the chat's bindings or, when `gadget` is given, one of
   * that gadget's own bindings. Numeric names appear only in logs persisted before named chat
   * bindings (they were capsule indices).
   */
  toolName: "describeBinding";
  input: {
    name: string | number;
    /** Chat binding name of a gadget; when present, `name` is a binding in that gadget's env. */
    gadget?: string;
  };

  /**
   * The description, exactly as the model saw it (already bounded), which history replay returns
   * verbatim rather than describing the binding again. Absent when the call failed, and in logs
   * persisted before descriptions were recorded, whose replay elides the result.
   */
  output?: string;
} | {
  toolName: "setBindingHook";
  input: {
    bindingName: string;
    entrypoint: string | null;
  };
} | {
  /**
   * Wire one of the chat's bindings into a gadget's own binding list. The addition is provisional
   * to the chat, recorded by a "changes" message (see `addedBindings`).
   */
  toolName: "setGadgetBinding";
  input: {
    /** Chat binding name of the target gadget. */
    gadget: string;
    /** Chat binding name of the resource to wire into the gadget. */
    source: string;
    /** Name to bind the resource under within the gadget; defaults to `source`. */
    name?: string;
  };

  /**
   * The added binding edge as resolved when the tool ran -- the durable record of what the call
   * did, which history replay reproduces instead of re-running the tool, mirroring createGadget's
   * recorded output. `changeId` is the change number of the batch that records the addition (see
   * `addedBindings`). Absent only when the call failed (`error` is set).
   */
  output?: {gadgetId: WorkpieceId, name: string, target: WorkpieceId, changeId: number};
} | {
  /**
   * Obsolete predecessor of `setGadgetBinding`, from before named chat bindings; appears only in
   * old chat logs. Its additions were immediate and permanent (nothing provisional to recover),
   * so replay is a recorded no-op.
   */
  toolName: "saveCapsuleAsBinding";
  input: {
    capsuleId: number;
    bindingName: string;
  };
} | {
  /** Create a new gadget workpiece in the workspace, either empty or instantiated from a blueprint. */
  toolName: "createGadget";
  input: {
    /** Human-readable title for the new gadget. Required: the agent always names its creations. */
    title: string;

    /**
     * Name under which the gadget appears in the chat's env and, once merged, the workspace
     * default binding list (see validateBindingName()).
     */
    bindingName: string;

    /**
     * If present, the new gadget starts with the named blueprint's files (copied into the chat's
     * proposed changes) instead of empty.
     */
    blueprintId?: string;
  };

  /**
   * The created gadget's workpiece ID, recorded when the gadget was actually created. History
   * replay reconstructs tool outputs by re-running persisted calls, but a creation tool can't be
   * re-run; replay returns this recorded result without creating anything.
   *
   * `changeId` is the change number of the "changes" batch that records the creation (see
   * `createdGadgets` on the "changes" message body), reported like writeFile/editFile report
   * theirs so reverts can be referred to precisely.
   *
   * `blueprintNotes` is present for blueprint instantiations: formatted text describing the files
   * copied in and the bindings the blueprint expects the agent to wire up. Recorded so replay
   * doesn't have to re-fetch the blueprint (whose content may have changed since).
   *
   * `starterNotes` is present when the gadget started from its workspace kind's starter files
   * instead (see `workspaceKindStarter`), naming the files copied in.
   */
  output?: {
    gadgetId: WorkpieceId, changeId?: number, blueprintNotes?: string, starterNotes?: string,
  };
} | {
  /**
   * Create a new worktree workpiece: a file tree rooted at a git commit, private to the creating
   * chat, whose files the agent then reads and edits with the regular file tools. Unlike a
   * gadget, a worktree has no output, no bindings, and cannot execute; its name lives only in
   * the chat's binding map, never in the workspace default binding list.
   */
  toolName: "createWorktree";
  input: {
    /** Human-readable title for the new worktree. Required, like a gadget's. */
    title: string;

    /**
     * Name under which the worktree appears in the chat's env (see validateBindingName()). The
     * chat's binding map is the only namespace a worktree name occupies.
     */
    bindingName: string;

    /**
     * The git commit to root the worktree at: a full 40-hex oid, resolved against the
     * workspace's local git store and its gatekeeper-provided metadata (never a remote lookup --
     * remote refs resolve through gatekeeper APIs first). Abbreviated ids are refused, since
     * knowing a commit's id is the capability to read it; logs written before that may carry an
     * unambiguous prefix.
     */
    commitId: string;
  };

  /**
   * The created worktree's workpiece ID, recorded when the worktree was actually created; like
   * createGadget's output, replay returns this recorded result instead of re-creating.
   *
   * `changeId` is the change number of the "changes" batch that records the creation (see
   * `createdWorktrees` on the "changes" message body), like createGadget's.
   *
   * `baseCommit` is the full oid `input.commitId` resolved to -- the commit the worktree is
   * rooted at, and its accepted commit until the chat's first accept of changes to it. Recorded
   * because the input of an older log may be a prefix and the model is told the resolved oid. The creation pins
   * nothing: the worktree reads as its accepted commit until its first modification pins it
   * (see ChatGadgetPin), so replay serves untouched files from the pin when there is one and
   * from the accepted commit otherwise, never from this field.
   */
  output?: {worktreeId: WorkpieceId, changeId?: number, baseCommit: string};
} | {
  toolName: "executeCode";
  input: {
    code: string;
  };

  /** Output, if the code actually ran. (Otherwise, `error` should be present.) */
  output?: string;
} | {
  /**
   * **Obsolete.** Rejected all of the agent's outstanding callbacks with an error. No longer
   * emitted since callable agents stopped returning values; retained so older chat logs remain
   * readable.
   */
  toolName: "giveUp";
  input: {
    error: string;
  };
} | {
  toolName: "webFetch";
  input: {
    url: string;
    /** If true, return the raw response body without Markdown conversion. */
    raw?: boolean;
  };

  /**
   * Output, if the fetch actually completed. (Otherwise, `error` should be present.) This is
   * stored so that the agent's chat history can be replayed without re-issuing the fetch.
   * Formatted as a YAML-frontmatter header followed by the body (see formatWebFetchResult).
   */
  output?: string;
} | {
  /** Read or navigate the Operate page. Restricted read chats accept only empty input. */
  toolName: "operatePage";
  input: {action?: string; workspaceId?: string; screenId?: string; step?: number; boardRef?: string};
  /** Recorded page projection returned to the model. */
  output?: string;
} | {
  /** This actually shouldn't ever appear in logs unless the agent misunderstands the tool. */
  toolName: "observeUserChanges";
  input: {};
} | {
  /**
   * List the blueprints the workspace owner could instantiate (their own blueprints, their
   * library, and the deployment's featured blueprints), so the agent can pass a blueprintId to
   * createGadget. The formatted text output is recorded so replay doesn't re-list.
   */
  toolName: "listBlueprints";
  input: {};
  output?: string;
} | {
  /**
   * List the resource types a gatekeeper vendor offers, so the agent can construct a resourceUrl
   * for requestConnection. Resource patterns are only surfaced on demand (not in the system prompt).
   */
  toolName: "listConnectableResources";
  input: {
    vendorId: string;
  };
  output?: string;
} | {
  /**
   * Ask the user to connect a gatekeeper, pre-configured as much as the agent can manage. Renders
   * an accept/deny card in the chat; non-blocking (the turn ends, and the agent is resumed if the
   * user accepts; on deny the agent is not resumed).
   */
  toolName: "requestConnection";
  input: {
    vendorId: string;
    resourceUrl?: string;
    reason: string;

    /**
     * Name under which the resource will appear in the chat's env once accepted (see
     * `connectionRequest.bindingName`). Optional only because logs persisted before named chat
     * bindings lack it.
     */
    bindingName?: string;
  };
  output?: string;
} | {
  /**
   * List the workspace's saved canvases and the deployment's composition catalog. The formatted
   * output is recorded so replay doesn't re-read.
   */
  toolName: "listCanvases";
  input: {};
  output?: string;
} | {
  /**
   * Create a canvas (no `canvasId`) or apply revision-checked operations to one. Applied when the
   * call runs; replay returns the recorded output rather than re-applying.
   */
  toolName: "editCanvas";
  input: {
    canvasId?: string;
    expectedRevision?: string;
    /** The written target the call named (`formatCanvasTarget`), if any (FAC-84). */
    target?: string;
    title?: string;
    templateId?: string;
    /**
     * The model's operations as sent, each carrying the remaining fields of its variant: typed page
     * operations (`CanvasPageOperation`) since FAC-84, version 1 `CanvasOperation`s in older logs.
     * Typed by discriminant only: the canvas engine validates them, and a rejected call is logged
     * with its input as received.
     */
    operations: {type: CanvasOperation["type"] | CanvasPageOperation["type"]}[];
  };
  output?: string;
} | {
  /**
   * List the tools of the published console open in the operate session (operate chats only, while
   * `CONSOLE_TOOLS` is on). The output is kernel-built text, each widget's block led by the
   * untrusted-output frame; it is recorded so replay never lists again.
   */
  toolName: "listConsoleTools";
  input: {};
  output?: string;
} | {
  /**
   * Call one tool of a widget the open published console offers (operate chats only, while
   * `CONSOLE_TOOLS` is on). The console and revision come from the person's page, never from the
   * agent. Success is recorded in `output` and a tool's own error or a refusal in `error`, both as
   * the agent saw them (authored text only inside the untrusted-output frame); replay re-emits the
   * record and never calls the tool again.
   */
  toolName: "callConsoleTool";
  input: {
    /** The widget's frozen install, as `listConsoleTools` named it. */
    widgetId: WorkpieceId;
    /** The declared tool name. */
    tool: string;
    /**
     * The tool's input as the agent sent it; `{}` when omitted. Shaped as a declared input
     * (`WidgetToolSchema` for inputs: flat, each value a builder-written enum string, a boolean or
     * an integer), which the tool's parameter schema enforces before the call; the console's
     * workspace checks the values against the declaration, and refuses a call that does not match.
     */
    input?: {[name: string]: string | number | boolean};
  };
  output?: string;
});

// TODO: Extend AiToolCall for code-mode tool calls.
// - Includes inline audit logs from the action.
// - Actions can be approved or rejected inline.

/**
 * A standard output format named inline in a chat message, recorded so the message can be redrawn
 * the way it was composed. Display only: the agent reads the noun as ordinary text and resolves it
 * against the deployment's live catalog, so no blueprint id is carried here.
 *
 * Shaped like `CapsuleSpecifier`, but carries no authority: naming a format grants nothing, so
 * there is no workpiece behind it.
 */
export type MessageFormatRef = {
  /**
   * Position and length of the format's name within the message text. Exists so we can render as
   * format with icon in chat UI.
   */
  position: number;
  length: number;

  /** Denormalized so an old message still displays after the format is renamed or un-promoted. */
  noun: string;
  icon: OutputIcon;
};

/**
 * Capsules are resource references that are embedded inline in a chat message. The name comes
 * from the fact that they are represented as a pill-shaped inline element, and that they represent
 * a capability (in the capability-based security sense).
 *
 * When the user is typing a chat message and inserts a link into the message, they will be
 * prompted to turn the link into a capsule. Doing so implicitly creates a gatekeeper and grants
 * the agent permission to use it.
 */
export type CapsuleSpecifier = {
  /**
   * Position and length of the text within the chat message which should be replaced by the
   * capsule. The chat message contains some placeholder text which the capsule replaces. This
   * placeholder text exists mostly for ease of debugging -- it is never actually displayed to
   * the user nor the agent. Typically, the placeholder text should be an integer in square
   * brackets, where the integer is the position of the capsule within the message's capsule
   * list, e.g. `[0]`, `[1]`, etc. However, nothing should actually depend on the placeholder
   * text's content; the CapsuleSpecifier itself is all that matters.
   */
  position: number;
  length: number;

  /**
   * ID of the workpiece, which should have been created using newGatekeeper() or similar.
   *
   * This can reference any workpiece, including gadgets. It should be called `workpieceId`, but
   * when it was introduced it could only point to gatekeepers, and a name change would break
   * existing storage.
   */
  gatekeeperId: WorkpieceId;

  /**
   * Denormalized resource description from calling GatekeeperClient.describe() at the time of
   * insertion. We store this in the chat message to avoid the need to start up the gatekeeper
   * to ask for it again every time the message is displayed.
   */
  description: ResourceDescription;

  /**
   * Vendor whose gatekeeper the resource came from, denormalized at insertion like `description`
   * and trusted no more than it is, so the message can show the vendor's logo without starting the
   * gatekeeper. Display metadata only, never authority.
   */
  vendorId?: string;

  /**
   * The name under which the pasted resource appears in the chat's env (`env.NAME` in
   * executeCode). Stamped onto the persisted message at the turn-start naming chokepoint; absent
   * until then. Messages from before named chat bindings existed are stamped lazily the same
   * way. If the same workpiece already has a name in the chat's scope, that name is reused
   * rather than minting a new one.
   */
  bindingName?: string;
};

/** Identifies a Gatekeeper slash command or the built-in `/compact` command. */
export type SlashCommandId = {
  gatekeeperId: WorkpieceId;
  commandId: string;
  builtin?: never;
} | {
  builtin: true;
  commandId: "compact";
};

/** A slash command invocation parsed by the client. */
export type SlashCommandRequest = {
  id: SlashCommandId;

  /**
   * Unparsed natural-language arguments surrounding the command, with the command itself removed.
   * The provider may consume or transform these into an agent-visible message.
   */
  args: string;

  /**
   * Index in `args` where the user typed the command, so a transcript can show it where they put it
   * rather than implying it led the line. Display only.
   */
  commandPosition?: number;
};

/** One slash command as shown in the Workshop picker. */
export type SlashCommandChoice = {
  /** Selection to pass back when invoking this command. */
  selection: SlashCommandId;

  /** Name shown after `/`. */
  name: string;

  /** Short description shown in the picker. */
  description: string;

  /**
   * Name of the command's provider: the offering Gatekeeper's title, or the Workshop itself for a
   * built-in command.
   */
  providerLabel: string;

  /** Optional resource label used when multiple commands share a name. */
  resourceLabel?: string;

};

/**
 * One provisional streaming event emitted while an agent step is still in progress.
 *
 * At most one provisional stream is active per chat at a time. The client should not persist
 * these events. Instead, it should display them temporarily and discard them as soon as the
 * corresponding durable `message()` and/or `changes` message arrives, or when the agent stops
 * running (`activeAgent` becomes unset in the chat metadata).
 */
export type AiChatStreamEvent = {
  /** The turn is summarizing older context before it can continue, or before `/compact` ends. */
  type: "compacting";
} | {
  /**
   * The compaction attempt ended, whether it compacted, failed, was cancelled, or found nothing to
   * do.
   */
  type: "compacted";

  /**
   * Set when the attempt made no checkpoint because nothing precedes the newest message to
   * summarize. Only `/compact` reports this, since an explicit command is otherwise silent.
   */
  nothingToCompact?: boolean;
} | {
  type: "textDelta";
  delta: string;
} | {
  type: "reasoningDelta";
  delta: string;
} | {
  type: "toolCallStarted";
  toolCallId: string;
  toolName: AiToolCall["toolName"];
} | {
  /**
   * For the executeCode tool specifically, we stream the code as the AI writes it. (writeFile and
   * editFile stream their in-progress content through the editPreview* events below instead; other
   * tool calls' inputs are not streamed.)
   */
  type: "toolCodeDelta";
  toolCallId: string;
  delta: string;
} | {
  /**
   * This is a provisional UI lifecycle event. For most tools it means the full tool call input has
   * been received, so the tool is no longer visually "in progress". executeCode does not emit this
   * during streaming; its provisional card is cleared when the final durable message arrives.
   */
  type: "toolCallFinished";
  toolCallId: string;
} | {
  /**
   * Indicates which file the agent is currently editing, if any. This is emitted while a
   * writeFile/editFile call is streaming, and set to null when a non-edit tool becomes active.
   */
  type: "setActiveFile";
  file: { workpieceId: WorkpieceId, filename: string } | null;
} | {
  /** Streaming write/edit target file, used by the UI before the finalized tool call arrives. */
  type: "toolCallTarget";
  toolCallId: string;
  file: { workpieceId: WorkpieceId, filename: string };
} | {
  /**
   * Opens a live preview of a writeFile/editFile call whose content the model is still
   * generating: the streamed value (delivered by editPreviewDelta events) progressively replaces
   * a span of the target file, so the user watches the edit appear as it is written. Emitted
   * once the call's input has streamed far enough to identify the target (which happens when the
   * content/replacement field begins, since it is the input's final field).
   *
   * The event carries no base content: the client locates the span in its own copy of the file
   * -- the chat's content, or the committed head (a worktree's accepted commit) for a workpiece
   * the chat doesn't cover, read via readFilesAtCommit() if not yet loaded -- which mirrors the
   * content the agent computes its edit against (both are the same change stream).
   * The preview is display-only provisional state, never entering the client's own change
   * tracking.
   *
   * At most one preview is *streaming* at a time (a new editPreviewStart ends the previous
   * call's delta stream), but a preview outlives its streaming: tool calls execute only after
   * the whole model response has streamed, so several previews can finish before any of their
   * durable rows exists. The client must keep displaying each finished preview's final text --
   * a call's edits would otherwise vanish until its row lands -- until the preview resolves,
   * which happens in one of two ways: the completed call's change row arrives via
   * AiChatSubscriber.changeApplied() carrying the same final content (the ordinary end), or an
   * editPreviewClear withdraws it because no row will come. Since rows arrive in call order,
   * per-file previews resolve oldest-first. As with all provisional state, the client should
   * also discard whatever remains when the agent stops running.
   */
  type: "editPreviewStart";
  toolCallId: string;
  file: { workpieceId: WorkpieceId, filename: string };
  /**
   * For editFile: the exact text being replaced. The client finds its unique match in the file
   * (skipping the preview if there isn't exactly one -- the call itself will then fail). Absent
   * for writeFile, whose streamed content replaces the whole file.
   */
  textToReplace?: string;
} | {
  /** Appends newly decoded characters to the streaming edit preview's content. */
  type: "editPreviewDelta";
  toolCallId: string;
  delta: string;
} | {
  /**
   * Withdraws an edit preview whose tool call will produce no change row -- its input failed to
   * parse or validate, the call failed, or the edit turned out to be a no-op. May name any call
   * of the current response, not just the one currently streaming (failures surface at
   * execution, after later calls' previews may have started). The client restores the previewed
   * file to its real content. (Successful calls emit no clear: the durable changeApplied row
   * supersedes the preview instead.)
   */
  type: "editPreviewClear";
  toolCallId: string;
} | {
  /**
   * Streaming createGadget output format, used by the UI before the finalized tool call arrives.
   * Has the deployment's overrides applied, so it matches what the gadget is stamped with.
   */
  type: "toolCallOutputFormat";
  toolCallId: string;
  output: BlueprintOutput;
} | {
  type: "toolOutputDelta";
  toolCallId: string;
  delta: string;
};

/** Interface implemented by the client to receive action-log upserts. */
export interface ActionsSubscriber {
  entry(record: ActionLogEntry): void;

  /**
   * @deprecated Fires after the subscription has caught up to the current time. However, this is
   * only a useful signal when a subscription is being used to enumerate past actions using a
   * distant-past `startAfter`. This is not the correct way to use `subscribeToActions()`; use
   * `listActions()` instead.
   */
  ready(): void;
}

/**
 * Interface implemented by the client to receive callback notifications whenever there is new
 * chat activity. Use Overseer.subscribeToChat() to register a subscriber.
 */
export interface AiChatSubscriber {
  /**
   * Sent exactly once, at the start of a subscription, before any other callbacks. Carries an
   * opaque value identifying the current server (Overseer DO) instance. If a resubscribing client
   * sees a different value than on its previous subscription, the DO has fully restarted since
   * then, meaning any in-flight provisional stream content was lost and will be re-streamed from
   * scratch; the client should discard its provisional streaming state. An unchanged value (a
   * plain network reconnect to the same live instance) means provisional state should be kept.
   */
  streamGeneration(generation: number): void;

  /** Metadata for the given chat thread has changed, or a new chat thread was created. */
  metadata(chat: AiChatMetadata): void;

  /** Indicates the chat thread was deleted. */
  deleted(chatId: number): void;

  /** Adds a message to the chat. */
  message(msg: AiChatMessage): void;

  /**
   * Delivers one accepted change of a chat's change stream: a human submitCodeChange(), an agent
   * tool edit (broadcast when the tool call completes, superseding the provisional editPreview*
   * stream of its in-progress content -- see AiChatStreamEvent), or an updateChatFromMainline()
   * merge. Changes must be applied in
   * revision order within a generation; a gap means events were lost and the client should
   * rebuild from fresh metadata and history. On a generation switch, first finish the old
   * generation's remaining changes -- complete once seen through
   * ChatCodeBase.prior.finalRevision -- before re-basing onto the new stream (see
   * ChatCodeBase.prior), and ignore stray events only for generations fully left behind.
   * Subscriptions replay each chat's not-yet-materialized changes, so newly-joined clients can
   * reconstruct uncommitted state without a separate fetch; changes a `changes` message has since
   * absorbed are dropped via the message's `watermark` instead (there is no separate "cleared"
   * event).
   *
   * Changes produced by submitCodeChange() echo the submitter's identity as `submission` (the
   * CodeChangeSubmission's clientId and seq), so the submitting client recognizes its own change
   * -- in the live feed and in subscribe-replay alike, without depending on ack/broadcast
   * ordering -- and drops its in-flight buffer instead of re-applying. The echo is informational
   * only; server-authored changes (agent edits, mainline merges) omit it.
   */
  changeApplied(chatId: number, generation: number, revision: number, author: AiChatAuthorInfo,
                change: CodeChange, submission?: {clientId: string, seq: number}): void;

  /** Delivers one provisional streaming event. Clients may ignore event types they don't support. */
  stream(chatId: number, event: AiChatStreamEvent): void;
}

/**
 * Interface implemented by the client to receive callback notifications about console logs written
 * by the gadget.
 */
export interface ConsoleLogSubscriber {
  /**
   * Deliver a batch of logs. Often just one log is delivered at a time, but for efficiency they
   * may be batched.
   *
   * If `chatId` is non-null, then the logs were generated while running the version of the gadget
   * code including the changes in the given chat. This can be used to associate the logs with
   * an ongoing agent session and report them to that session.
   */
  event(chatId: number | null, logs: ConsoleLogEvent[]): Promise<void>;
}

export type ConsoleLogEvent = {
  timestamp: Date;

  level: "debug" | "info" | "log" | "warn" | "error";

  /**
   * The parameters that were passed to the log function, represented as an array of serializable
   * values.
   */
  message: any[];
}

/**
 * Summary of one workpiece, delivered via Overseer.subscribeToWorkpieces(), discriminated by
 * `type`. Gadgets and worktrees are published (gatekeeper workpieces -- chat capsules, ambient
 * singletons, connections -- are not listed). Worktrees are published only to subscriptions that
 * include pending workpieces (build role): like a pending gadget, a worktree belongs to one chat
 * (its `chatId` is always set) and the UI shows it only while that chat is selected.
 */
export type WorkpieceSummary = GadgetSummary | WorktreeSummary;

/** The WorkpieceSummary of a gadget: an app built from code, with a committed mainline head. */
export type GadgetSummary = {
  id: WorkpieceId;
  type: "gadget";

  /** Display title: the gadget's user-renamable title. */
  title: string;

  /**
   * The format this workpiece was built as, inherited from the blueprint it was instantiated
   * from. Absent means a generic app. The UI names and draws the workpiece from this.
   */
  output?: BlueprintOutput;

  /**
   * The gadget's head commit (40-hex hash) in the workspace's git object store -- i.e. its
   * committed mainline code, readable via Overseer.listTree() / readFilesAtCommit() /
   * getCommitLog(). Advances when a chat's changes are accepted; subscribeToWorkpieces()
   * delivers a fresh entry() whenever it does. Absent only while the gadget is still pending in
   * a chat (see `chatId`): every permanent gadget has a head, even before it has any code (an
   * empty initial commit), so a chat's first edit always has a commit to pin (see ChatGadgetPin).
   */
  commitId?: string;

  /**
   * Set when the gadget was installed into its workspace from a blueprint by
   * `Overseer.installBlueprint`: what it runs, at which version.
   */
  installedFrom?: BlueprintInstall;

  /**
   * Set when the gadget is a frozen install: the copy of a registered widget that one published
   * console revision runs (see `ConsoleWidgetEntry`). Nothing may edit, bind, rename, upgrade or
   * remove it; publishing the console again replaces it.
   */
  frozenFor?: ConsoleWidgetFrozenFor;

  /**
   * If present, this workpiece exists only in the context of the given chat. The UI should display
   * it only while the given chat is open.
   *
   * For gadgets, this means the gadget is still provisional: it becomes permanent when the user
   * accepts the chat's changes through its creation message, and is deleted if those changes are
   * reverted (or the chat is deleted).
   */
  chatId?: number;
};

/**
 * The WorkpieceSummary of a worktree: a checkout of an external git repository that an agent
 * works in (see AiChatMessageBody.createdWorktrees). It has no app and no bindings; the UI shows
 * only its code. Its three commits are the worktree's state as the chat sees it; the OT rows of
 * the chat's current epoch compose on `pinBase`.
 */
export type WorktreeSummary = {
  id: WorkpieceId;
  type: "worktree";

  /** Display title: the name the worktree was created under. */
  title: string;

  /**
   * The chat this worktree belongs to, for its whole life (a worktree is never shared across
   * chats). Always set: the UI displays the worktree only while this chat is selected, as it
   * does a pending gadget, and the worktree is deleted with the chat.
   */
  chatId: number;

  /**
   * The accepted commit (40-hex hash): the worktree's content as of the chat's last accept, and
   * the worktree analog of a gadget's `commitId`. While the worktree is unpinned in its chat, its
   * content reads as this commit's tree (via Overseer.listTree()/readFilesAtCommit()), and a
   * client's pin declaration (CodeChangeSubmission.pins) is accepted iff its `baseCommit` equals
   * this. Advances when the chat's changes are accepted (to the accept's auto-commit of the
   * changed content); subscribeToWorkpieces() delivers a fresh entry() whenever it does.
   */
  pinBase: string;

  /**
   * The last explicit commit the agent made (initially `baseCommit`): what the worktree's own
   * API reports as HEAD. Header display only -- it plays no role in what the UI shows as changed,
   * which is always relative to `pinBase`. Re-delivered whenever it advances, and rolled back
   * with the changes that advanced it when they are reverted.
   */
  headCommit: string;

  /** The commit the worktree was created at. Immutable; informational. */
  baseCommit: string;
};

/** Callback interface used to receive workpiece-list updates. See Overseer.subscribeToWorkpieces(). */
export interface WorkpiecesSubscriber {
  /**
   * Upsert: called once per existing workpiece when the subscription starts, then again whenever
   * a workpiece is created or its summary changes (e.g. it is renamed).
   */
  entry(summary: WorkpieceSummary): void;

  /** The workpiece was deleted. */
  removed(id: WorkpieceId): void;

  /** Called after entry() has been called for all workpieces known so far. */
  ready(): void;
}

/**
 * Information about one of a gadget's bindings, for display in the Connections tab. Returned by
 * GadgetClient.listBindings().
 */
export type GadgetBindingInfo = {
  /** The binding name, as it appears in the gadget worker's `env`. */
  name: string;

  /** The workpiece that the binding points at. */
  target: WorkpieceId;

  /** Denormalized display info about the target. */
  resourceTitle: string;
  vendorId?: string;

  /**
   * If present, this binding is still provisional to the given chat (which is necessarily the
   * `chatId` passed to listBindings(); edges pending in other chats are never listed). It becomes
   * permanent when the user accepts that chat's changes through the message that recorded it, and
   * is deleted if those changes are reverted.
   */
  chatId?: number;
};

/**
 * An auto-approvable action kind offered by a specific connection. Aggregated from each bound
 * gatekeeper's getAutoApprovableActions(); `alreadyEnabled` reports whether a matching rule exists.
 */
export type PreApprovableAction = {
  gatekeeperId: WorkpieceId;
  resourceTitle: string;
  actionKind: ActionKind;
  alreadyEnabled: boolean;

  /** Vendor of the gatekeeper holding this connection. Absent for vendorless gatekeepers. */
  vendorId?: string;
};

// =======================================================================================
// Blueprint types
// =======================================================================================

/**
 * Describes how a gatekeeper was originally created. Stored on each GatekeeperRecord so that
 * bindings can be recreated and blueprint metadata can be derived.
 */
export type GatekeeperCreationSpec = {
  type: "gatekeeper";
  vendorId: string;        // identifies the gatekeeper adapter (e.g. "google")
  resourceUrl: string;
  typeUrlPattern: string;  // URL pattern from the vendor's SupportedResource (not the specific URL)
} | {
  type: "aiModel";
  modelId: string;         // the user's configured model ID
  provider: string;        // provider name (e.g. "anthropic")
  modelName: string;       // model name on the provider's API (e.g. "claude-sonnet-4-6")
} | {
  type: "agentSpawner";
  config: AgentSpawnerConfig;

  /**
   * Denormalized from the creating user's model config at binding creation time.
   * Absent when config.modelId is null. Used to populate blueprint suggestedModel
   * without requiring a live lookup.
   */
  modelProvider?: string;
  modelName?: string;
} | {
  /**
   * A singleton gatekeeper account (e.g. the Context Library) auto-provided to every gadget as an
   * unnamed capsule so the agent can read/search it in code. Not user-configured, so excluded from
   * blueprints; re-added automatically if missing.
   */
  type: "ambient";
  vendorId: string;        // the singleton gatekeeper's id (GATEKEEPER_<ID> suffix, lowercased)
  accountId: number;       // the owner's connected-account id for this singleton (in their user DO)

} | {
  /**
   * The workspace's artifact publisher (see Overseer.newArtifactPublisherGatekeeper()): lets an
   * agent ask a person to publish an artifact revision through the approval queue. Workspace-local
   * authority, so excluded from blueprints.
   */
  type: "artifactPublisher";
};

/**
 * User-provided metadata controlling how a gatekeeper binding should appear in blueprints.
 * Stored on the binding edge (a gadget's binding-name -> gatekeeper mapping), not on the
 * gatekeeper itself: two gadgets binding the same gatekeeper can annotate it differently for
 * their respective blueprints. Optional: when absent, the binding is included in the blueprint
 * with a generated title, empty description, and no resource suggestion.
 *
 * Legacy field `included` may still be present on records written by older versions of
 * the workshop. The backend still honors `included: false`, but new writes omit it.
 */
export type BlueprintBindingAnnotation = {
  title: string;           // friendly name shown to people using the blueprint
  description: string;     // explains what resource to connect (may be empty)
  suggestValue?: boolean;  // include the specific URL/model as a suggestion
};

/**
 * Symbolic target of one agent-spawner env entry in a blueprint. Workpiece IDs are
 * workspace-local, so a spawner's `env` (see AgentSpawnerConfig.env) can't transfer into a
 * blueprint as-is; instead each entry references either one of the blueprint's own bindings by
 * name -- the user fills it at instantiation time like any other binding, and the spawner env
 * entry resolves to the gatekeeper created for it -- or the blueprint's gadget itself, resolving
 * to the newly instantiated gadget.
 */
export type SpawnerEnvTarget = {
  type: "binding";

  /**
   * Key into BlueprintMetadata.bindings. May reference a binding that is also bound into the
   * gadget, or one synthesized purely to feed this spawner (see BlueprintBinding.spawnerOnly).
   */
  name: string;
} | {
  /**
   * This spawner binding refers back to the gadget itself (the one instantiated from the
   * blueprint).
   */
  type: "gadget";
};

/**
 * Describes one binding required by a blueprint. Stored in BlueprintMetadata.bindings as a
 * Record keyed by binding name. Consumers identify bindings by their key (the binding name)
 * while `title` and `description` provide user-facing text.
 */
export type BlueprintBinding = {
  title: string;        // friendly name shown to people using the blueprint
  description: string;  // explains what resource to connect here (may be empty)

  /**
   * If true, this binding exists only to satisfy an agent spawner's env (it is referenced by
   * some spawner's `env` entry as a SpawnerEnvTarget). The user fills it at instantiation time
   * like any other binding, but the created gatekeeper is fed only to the spawner(s) referencing
   * it -- it is not bound into the gadget itself.
   */
  spawnerOnly?: true;
} & ({
  /** A regular external-resource gatekeeper binding. */
  type: "gatekeeper";

  /**
   * Identifies the gatekeeper adapter (currently mapped to the workshop's
   * GATEKEEPER_<name> service binding).
   */
  gatekeeperName: string;

  /** URL pattern describing the type of resource this binding accepts. */
  typeUrlPattern: string;

  /** The specific resource URL from the source gadget (suggestion only). */
  resourceUrl?: string;
} | {
  /**
   * An AI model binding. The user instantiating the blueprint picks one of their own
   * configured models.
   */
  type: "aiModel";

  /**
   * The blueprint creator may suggest a particular model to use, or omit this to leave
   * it up to the recipient.
   */
  suggestedModel?: {provider: string, modelName: string};
} | {
  /** An agent spawner binding. */
  type: "agentSpawner";

  /**
   * The blueprint creator may suggest a particular model to use, or omit this. (The
   * value is `null` if the suggestion is that AgentSpawnerConfig.modelId should be
   * configured as `null`. This is different from `undefined`, which means no suggestion.)
   */
  suggestedModel?: {provider: string, modelName: string} | null;

  /**
   * Symbolic form of AgentSpawnerConfig.env: env name -> target, resolved to concrete workpiece
   * IDs at instantiation time (see SpawnerEnvTarget).
   */
  env: Record<string, SpawnerEnvTarget>;
});

export type BlueprintScreenshotUpload = {
  mimeType: "image/jpeg" | "image/png";
  content: Uint8Array;
};

/**
 * `Overseer.reconnectGatekeeper`'s one refusal, whatever the reason, so it reveals nothing of a
 * connection the caller may not reconnect.
 */
export const GATEKEEPER_RECONNECT_REFUSED =
    "This connection can't be reconnected from here. Reconnect its account in your connections.";

/**
 * The message the Workshop refuses with when the deployment's shared-configuration authority
 * (`AuthenticatedApi.holdsSharedConfiguration`) doesn't let the caller share, publish or change a
 * shared workspace, so a client can show it as is. It names no role.
 */
export const SHARED_CONFIGURATION_REFUSED =
    "You don't have permission to share or publish configuration other people use.";

export const BLUEPRINT_SCREENSHOT_R2_PREFIX = 'screenshots/';
export const BLUEPRINT_SCREENSHOT_PATH_PREFIX = '/blueprint-screenshot/';

export function blueprintScreenshotUrl(id: string, metadata: { screenshot?: true, lastUpdated: Date }): string | undefined {
  return metadata.screenshot ?
      `${BLUEPRINT_SCREENSHOT_PATH_PREFIX}${id}?v=${metadata.lastUpdated.valueOf()}` : undefined;
}

/**
 * General metadata about a blueprint. Stored (in slightly different wrapper records) in
 * three locations: Gadget DO, User DO, and KV.
 */
export type BlueprintMetadata = {
  title: string;
  description: string;  // longer-form description of what the blueprint does
  author: AiChatAuthorInfo;
  created: Date;

  version: number;       // increments every time the blueprint is updated
  lastUpdated: Date;

  /**
   * If present, a screenshot is stored separately from the metadata. The server uses this
   * to decide when to include a derived screenshotUrl.
   */
  screenshot?: true;

  /**
   * What instantiating this blueprint produces. Absent means a generic app. Inherited by gadgets
   * created from this blueprint, and preserved when such a gadget is republished as a blueprint.
   */
  output?: BlueprintOutput;

  /**
   * The source workspace's kind when the current version was published. Absent means "app".
   * Each version's kind is also stored with its content, which is what an install reads.
   */
  kind?: WorkspaceKind;

  /**
   * The persistence contract the current version declared when it was published: a non-negative
   * integer the publisher changes whenever the version's stored data stops being compatible with
   * the previous one's. Absent means undeclared, which counts as unknown. Each version's contract
   * is also stored with its content, which is what an install and an upgrade read.
   */
  dataContract?: number;

  /** Key = binding name. */
  bindings: Record<string, BlueprintBinding>;
};

/** Public view (returned by PublicApi.getBlueprint). */
export type BlueprintPublicInfo = {
  id: string;
  metadata: BlueprintMetadata;

  /**
   * If present, the screenshot's URL. Loadable without signing in only for a bundled blueprint or
   * one with an active `export` publication (or behind Cloudflare Access); signed-in surfaces use
   * `AuthenticatedApi.getBlueprintScreenshot`.
   */
  screenshotUrl?: string;
};

/**
 * Where a publication makes an artifact reachable: `deployment` lists it for this deployment's
 * signed-in people (the featured listing), `export` lets anyone holding the link read it and
 * download its `.gadget` archive.
 */
export type PublicationDestination = "deployment" | "export";

/** Every `PublicationDestination`. */
export const PUBLICATION_DESTINATIONS: readonly PublicationDestination[] = ["deployment", "export"];

/** The deployer's env switches for publication, by the workspace kind they cover. Off unless "true". */
export const PUBLICATION_FLAGS = {
  widget: "PUBLISH_CLOUDFLAREOS_WIDGET",
  app: "PUBLISH_CLOUDFLAREOS_APP",
} as const;

/** One of `PUBLICATION_FLAGS`. */
export type PublicationFlag = typeof PUBLICATION_FLAGS[keyof typeof PUBLICATION_FLAGS];

/** The flag covering a kind: the widget flag for widgets, the app flag for apps and workflows. */
export function publicationFlagFor(kind: WorkspaceKind): PublicationFlag {
  return kind === "widget" ? PUBLICATION_FLAGS.widget : PUBLICATION_FLAGS.app;
}

/** Exactly what a publication sends out: one pinned blueprint version. */
export type PublicationArtifact = {
  blueprintId: string;
  version: number;
  /** `sha256:<hex>` of the version's stored code snapshot, when it could be read. */
  digest?: string;
  /** The kind the version was published as, which picks its flag. */
  kind: WorkspaceKind;
  /** The blueprint's title when the publication was requested, as the reviewer saw it. */
  title: string;
};

/**
 * Where a publication record stands. `requested`: waiting for an admin. `active`: reaches its
 * audience while the blueprint stays at the pinned version. `suspended`: approved, but its flag is
 * off. `unconfirmed`: its flag was off and is on again, so an admin must re-confirm it.
 * `withdrawn`: withdrawn or refused; final.
 */
export type PublicationStatus = "requested" | "active" | "suspended" | "unconfirmed" | "withdrawn";

/**
 * One publication: what was published, where, to whom, by and for whom. Append-only: each field is
 * written once (the approval, each re-confirmation, the withdrawal), and a record is never deleted.
 * People are identified by user id (username or email).
 */
export type PublicationRecord = {
  id: string;
  artifact: PublicationArtifact;
  destination: PublicationDestination;
  /** What the destination reaches, in the words the reviewer saw. */
  audience: string;
  publishedBy: string;
  requestedAt: Date;
  approvedBy?: string;
  /** Set when the approver was the requester, which only `PUBLICATION_SELF_APPROVAL` permits. */
  selfApproved?: true;
  /** When the approval took effect. */
  at?: Date;
  /** Re-confirmations after the flag was turned off and on again, oldest first. */
  confirmations?: { by: string; at: Date; selfApproved?: true }[];
  withdrawnBy?: string;
  withdrawnAt?: Date;
  reason?: string;
  /** Derived when the record is read; never stored. */
  status: PublicationStatus;
};

/** Gadget-side summary (returned by Overseer.listBlueprints). */
export type BlueprintGadgetSummary = {
  id: string;
  title: string;
  description: string;
  version: number;
  codeVersionDate: Date;  // timestamp of the exported code version
  screenshotUrl?: string;
  dirty?: boolean;        // true if last publish failed and needs retry
};

/**
 * Where a blueprint the user owns came from. This distinguishes the case the UI cares about — the
 * source workspace still exists, so it can be opened and it owns deletion of the blueprint — from
 * the two cases where it does not, so no caller has to infer that from display text. `workspaceId`
 * is reachable only in the case where opening it is meaningful.
 */
export type BlueprintSource =
    // Published from a workspace that still exists. `workspaceTitle` is its current title.
    { type: "workspace"; workspaceId: string; workspaceTitle: string }
    // Published from a workspace that has since been deleted.
  | { type: "deletedWorkspace" }
    // Added to the user's library rather than published from one of their workspaces.
  | { type: "imported" };

/** User-side summary (returned by AuthenticatedApi.listOwnBlueprints and getOwnBlueprint). */
export type BlueprintUserSummary = {
  id: string;
  title: string;
  description: string;
  /** Where this blueprint came from, and whether that origin is still openable. */
  source: BlueprintSource;
  version: number;
  lastUpdated: Date;
  pinned?: boolean;
};

/** User-side library summary (returned by AuthenticatedApi.listLibraryBlueprints). */
export type BlueprintLibrarySummary = {
  id: string;
  metadata: BlueprintMetadata;
  addedAt: Date;
  uploaded: boolean;
  pinned?: boolean;
};

/**
 * Binding assignment (input to newGadgetFromBlueprint).
 * When instantiating a blueprint, the user provides a Record mapping binding name ->
 * assignment. Every required binding in the blueprint must have a corresponding entry.
 */
export type BlueprintBindingAssignment = {
  type: "gatekeeper";
  accountId: number;      // user's connected account ID
  resourceUrl: string;
} | {
  type: "aiModel";
  modelId: string;        // one of the user's configured models
} | {
  type: "agentSpawner";
  modelId: string | null; // model to run, or null for no agent
};

/**
 * Common base interface for per-workpiece capabilities. Each workpiece type has its own
 * subinterface (GadgetClient, GatekeeperClient<T>) for type-specific operations; this base holds
 * the shared identity/lifecycle surface.
 */
export interface WorkpieceClient extends RpcTarget {
  /** Get the workpiece's ID, unique among all workpieces in the workspace (of any type). */
  getId(): Promise<WorkpieceId>;

  /**
   * Human-readable title, for display. For a gadget this is its user-renamable title; for a
   * gatekeeper it is the connected resource's title.
   */
  getTitle(): Promise<string>;

  /**
   * Change the workpiece's title.
   *
   * (Note gatekeeper titles are initially based on the title of the underlying resource, but this
   * method does not change the remote resource, only the display name used locally within this
   * workspace.)
   */
  setTitle(title: string): Promise<void>;

  /**
   * Permanently remove this workpiece from the workspace.
   *
   * For a gadget, this deletes its registry entry (including its binding map) and hooks and
   * clears its files; gatekeepers it bound survive, possibly no longer bound by any gadget. For
   * a gatekeeper, this destroys the connection itself -- distinct from merely unbinding it from
   * one gadget (GadgetClient.unbind()).
   */
  remove(): Promise<void>;
}

/** Describes a file export format supported by a Gadget. */
export type GadgetExportFormat = {
  /** Unique, non-empty identifier for this format. */
  id: string;

  /** User-facing label for the format. */
  label: string;

  /** Whether the Workshop captures a browser or invokes a server-side handler. */
  mode: "browser" | "server";

  /** Media type of the exported file. */
  contentType: string;

  /** File extension, including the leading dot. */
  fileExtension: string;
};

/**
 * Capability representing one gadget workpiece within a workspace. Obtained from
 * Overseer.createGadget() or Overseer.getGadget(). Workspace-level concerns (code sync, chats,
 * sharing, actions, blueprint listing) stay on Overseer; this covers the per-gadget surface.
 */
export interface GadgetClient extends WorkpieceClient {
  /**
   * Get the gadget's deployed UI code, to be run inside an iframe sandbox.
   *
   * Returns null if the gadget has no deployed UI code (e.g. if it's new, or if it's just an AI
   * agent with no code).
   */
  getUiBundle(chatId?: number): Promise<UiBundle | null>;

  // Open an RPC interface to the gadget's server-side Durable Object facet. The frontend may pass
  // this stub into the gadget's iframe sandbox, so that the gadget UI can communicate with its
  // server side. It can also permit the coding agent to make direct calls.
  //
  // If `chatId` is specified, then the gadget will include changes currently proposed in the given
  // chat.
  //
  // @ts-ignore - TODO: Fix type instantiation issue
  connectToGadget(chatId?: number): Promise<RpcStub<any>>;

  /**
   * Lists the Gadget's supported file export formats. If `chatId` is specified,
   * the formats are read from the code currently proposed in that chat.
   */
  getExportFormats(chatId?: number): Promise<GadgetExportFormat[]>;

  /**
   * Exports the format with the given ID. If `chatId` is specified, the export
   * uses changes currently proposed in that chat.
   */
  export(id: string, chatId?: number): Promise<ReadableStream<Uint8Array>>;

  // --- Binding management ---
  //
  // A gadget's bindings are edges mapping a name (as it appears in the gadget worker's `env`) to
  // a target workpiece -- today always a gatekeeper. The same gatekeeper may be bound multiple
  // times in one gadget or by several gadgets, under independent names.

  /**
   * List this gadget's bindings.
   *
   * If `chatId` is specified, bindings which have been proposed but not yet accepted in the given
   * chat thread will be included.
   */
  listBindings(chatId?: number): Promise<GadgetBindingInfo[]>;

  /** Get the gatekeeper bound under the given name, or null if there is no such binding. */
  getBinding(name: string): Promise<GatekeeperClient<any> | null>;

  /**
   * Bind the given workpiece (a gatekeeper) into this gadget's `env` under `name`. Throws if the
   * name is invalid (see validateBindingName()), reserved, or already bound in this gadget
   * (including bound provisionally by another chat).
   *
   * If `chatId` is provided, the binding is treated like an edit made in the given chat -- it is
   * proposed, but someone needs to click "accept changes" (call `mergeChanges()`) to make it
   * final. Until then it exists only in the given chat.
   */
  bind(name: string, target: WorkpieceId, chatId?: number): Promise<void>;

  /**
   * Like bind(), but if the target isn't already bound in this gadget, choose a name based on the
   * resource's own suggestion (deduplicated against this gadget's existing binding names). If the
   * target is already bound, does nothing. Either way, returns the target's binding name.
   */
  bindWithSuggestedName(target: WorkpieceId, chatId?: number): Promise<string>;

  /**
   * Remove the binding with the given name. This only removes the edge from this gadget -- the
   * target gatekeeper itself survives (possibly no longer bound by any gadget); use
   * GatekeeperClient.remove() to destroy the connection itself.
   */
  unbind(name: string): Promise<void>;

  /**
   * Rename a binding while preserving its target and blueprint annotation. Throws if `oldName`
   * does not exist or `newName` is reserved or already bound in this gadget.
   */
  renameBinding(oldName: string, newName: string): Promise<void>;

  /**
   * Get the blueprint annotation for the named binding, if one has been set. Annotations live on
   * the binding edge, not on the target gatekeeper (see BlueprintBindingAnnotation).
   */
  getBlueprintAnnotation(name: string): Promise<BlueprintBindingAnnotation | null>;

  /** Set the blueprint annotation for the named binding. */
  setBlueprintAnnotation(name: string, annotation: BlueprintBindingAnnotation): Promise<void>;

  /**
   * Create a new blueprint from this gadget's current committed code.
   * `title` defaults to the gadget's title if omitted.
   *
   * The blueprint is always owned by the workspace owner, regardless of who calls this method.
   *
   * Steps: generate ID, snapshot code, collect binding metadata, store locally, propagate
   * to User DO + KV + R2. Maintenance of existing blueprints stays on Overseer (see
   * Overseer.updateBlueprint() etc.).
   */
  createBlueprint(title?: string, description?: string, screenshot?: BlueprintScreenshotUpload,
                  options?: BlueprintPublishOptions): Promise<BlueprintGadgetSummary>;
}

/**
 * Capability representing one gatekeeper (connection) workpiece. Note that binding-edge
 * operations -- binding names and blueprint annotations -- live on GadgetClient, since a
 * gatekeeper may be bound by several gadgets under different names.
 */
export interface GatekeeperClient<Session extends RpcCompatible<Session>> extends WorkpieceClient {
  /** Get the resource description, including the schema of its RPC interface. */
  describe(): Promise<ResourceDescription>;

  /**
   * Open a direct session to this gatekeeper. Particularly useful when using the AI agent to talk
   * to the resource directly.
   */
  openSession(): Promise<RpcStub<Session>>;

  /** Get the creation spec describing how this gatekeeper was originally created. */
  getCreationSpec(): Promise<GatekeeperCreationSpec>;

  // TODO: Get/set permissions.
}

/**
 * The level of access a collaborator (or share key) grants.
 *
 * - "build": full access -- edit code, use and participate in chats, manage bindings, etc. (the
 *   same access the owner has, modulo the owner-only exceptions documented in sharing.md).
 * - "use": may only render, interact with, and export the gadget's deployed UI (getUiBundle(),
 *   connectToGadget(), getExportFormats(), and export()), plus read basic metadata.
 *
 * Roles are ordered build > use. A collaborator's effective role is the maximum role reachable
 * from the owner through their valid permission edges, where each edge grants
 * min(edge role, sharer's effective role). The owner is the implicit root at "build".
 */
export type CollaboratorRole = "build" | "use";

/** One person currently connected to a gadget. */
export type PresenceParticipant = {
  /** Opaque key matching this participant across add/remove events. */
  key: string;
  user: AiChatAuthorInfo;
  role: CollaboratorRole;
};

/**
 * `init` delivers the full roster once on subscribe.
 * `add`/`remove` (keyed by `key`) report changes thereafter; an `add` for a key already present
 * replaces that participant. `P` is the roster's participant: a workspace's `PresenceParticipant`,
 * or an operate subject's `OperateSubjectParticipant`.
 */
export interface PresenceSubscriber<P extends { key: string } = PresenceParticipant> {
  init(participants: P[]): void;
  add(participant: P): void;
  remove(key: string): void;
}

/** One person who has an operate subject open (`OperateSession.subscribeToSubjectPresence`). */
export type OperateSubjectParticipant = {
  /** Opaque key matching this participant across add/remove events. */
  key: string;
  user: AiChatAuthorInfo;
  /** The issue they have open over the board, or null for the board itself. */
  issueId: string | null;
};

/** Describes how one user came to have collaborator access. */
export type PermissionEdge = {
  created: Date;

  /**
   * The role granted by this edge. Absent on edges created before roles were introduced; such
   * edges are treated as "build" for backwards compatibility.
   */
  role?: CollaboratorRole;
} & ({
  /** Granted directly by another user. */
  type: "user";
  sharer: string;  // profile.id of the person who shared
  note?: string;
} | {
  /** Gained by redeeming a share key. */
  type: "shareKey";

  /**
   * The id of the share link that was redeemed (the hash of its first key). Every key of the link
   * resolves to this id, so redeeming any of them yields this one edge.
   */
  keyId: string;
});

/** Information about a single collaborator, returned by list/add operations. */
export type CollaboratorInfo = {
  profile: AiChatAuthorInfo;
  addedBy: PermissionEdge[];

  /**
   * The collaborator's effective role (the maximum role reachable from the owner). Absent implies
   * "build" for backwards compatibility.
   */
  role?: CollaboratorRole;
};

/**
 * Describes a collaborator whose access would change (or did change) as a result of a removal or
 * share key revocation. Used by the preview/confirm flow, which must surface not only users who
 * lose access entirely but also users who would be downgraded to a lower role.
 */
export type AffectedCollaborator = {
  profile: AiChatAuthorInfo;
  addedBy: PermissionEdge[];

  /** The effective role before the change. */
  oldRole: CollaboratorRole;

  /** The effective role after the change, or null if the user loses access entirely. */
  newRole: CollaboratorRole | null;
};

/**
 * Information about a share link, for the management UI. Each link may have one or more keys.
 * When users "copy" an existing link, they are getting a new key.
 */
export type ShareLinkInfo = {
  linkId: string;
  note?: string;
  created: Date;
  createdBy: AiChatAuthorInfo;

  /**
   * The role granted to anyone who redeems this link. Absent implies "build" for links created
   * before roles were introduced.
   */
  role?: CollaboratorRole;
};
