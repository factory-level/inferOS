// A connected person's InferLab session, held for their InferOps gatekeeper account.
//
// - `InferOpsCredentials` is one Durable Object per connected account (`idFromName(accountId)`). It
//   stores the grant a PKCE connect produced -- access token, refresh token -- together with the
//   identity InferLab reported (email, tenant, InferOps workspaces) and the Workshop's callback.
// - Storage, refresh and expiry go through gatekeeper-kit's `CredentialCoordinator`: a refresh is
//   `POST /auth/refresh {refreshToken}` at InferLab, which rotates both tokens; a 401 there is the
//   session's death, which is recorded, announced to the Workshop once, and refused ever after
//   until a reconnect replaces it. Revoking the account signs the session out (`POST /auth/logout`).
// - When the account backs a Workshop sign-in (FAC-300), the Workshop checks the session by
//   refreshing it (`checkSession`), and signing out of InferOS ends the person's InferLab sign-in
//   everywhere (`POST /auth/sign-out`, `signOutEverywhere`), not only this session.
// - What leaves this object is an `InferOpsAuthority` (the access token and one workspace id): the
//   refresh token never crosses the RPC boundary. The workspace is always one the person is a
//   member of; a binding in another workspace is refused here, before any request is made.
// - A resource URL names its workspace by slug (`inferops://<tenant>.<workspace>/…`), and
//   `resolveWorkspace` maps it onto the person's memberships. The slugs are read from InferOps at
//   connect time and stored with the identity; a slug is only ever matched, never trusted to widen
//   the membership list InferLab reported.
//
// Nothing here logs a token, a header or a body.

import { DurableObject } from "cloudflare:workers";
import { skipRpcValidation, validateRpc } from "capnweb-validate";
import {
  CredentialCoordinator, CredentialsExpiredError, isCredentialsExpired, type CredentialsWithIdentity,
  type RejectionVerdict,
} from "@gadgets/gatekeeper-kit/credentials";
import { notifyCredentialsExpiredOnce } from "@gadgets/gatekeeper-kit/credential-expiry";
import {
  commitStagedCredentials, discardStagedCredentials, stageCredentials,
} from "@gadgets/gatekeeper-kit/credential-stage";
import { readTextCapped } from "@gadgets/gatekeeper-kit/response-body";
import { createLogger } from "@gadgets/observability/logger";
import type { GatekeeperConnectCallback } from "@gadgets/workshop-shared/gatekeeper";
import type { InferOpsAuthority } from "./http-inferops";
import { inferLabFetch } from "@inferos/gatekeeper-inferlab-kit/edge";
import { InferOpsError } from "./inferops-client";
import { COMPANY_MISCONFIGURED, OTHER_COMPANY, companyAdmits, deploymentCompany } from "@inferos/gatekeeper-inferlab-kit/deployment-company";

const VENDOR_ID = "inferops";
type LogFields = { vendorId: string; status: number };
const logger = createLogger<LogFields>({
  component: "gatekeeper.inferops.credentials", vendorId: VENDOR_ID,
});

const SESSION_TIMEOUT_MS = 30_000;
/** How long a sign-out everywhere (`POST /auth/sign-out`) may take: a person is waiting on it. */
const SIGN_OUT_TIMEOUT_MS = 5_000;
const MAX_RESPONSE_BYTES = 256 * 1024;
const CALLBACK_KEY = "callback";
const IDENTITY_KEY = "identity";

/** The tokens one InferLab session issued. Stored whole; only the access token is served. */
export type InferOpsGrant = {
  accessToken: string;
  /** When the access token expires (epoch ms, from its `exp` claim), or 0 when it says nothing. */
  accessExpiresAt: number;
  refreshToken: string;
};

/** The InferLab products a workspace can belong to: InferOps boards, or the InferMind Wiki. */
export type WorkspaceProduct = "inferops" | "infermind";

/** One InferOps workspace the person belongs to, as InferLab reported it at connect time. */
export type InferOpsWorkspace = {
  workspaceId: string;
  workspaceName: string;
  /**
   * `"infermind"` for an InferMind workspace (its Wiki); absent for an InferOps one, which is what
   * every identity stored before InferMind workspaces were kept holds.
   */
  product?: "infermind";
  /**
   * The workspace's slug, the `<workspace>` of a resource URL, as InferOps listed it at connect
   * time. Absent for a workspace InferOps did not list, or for an identity stored before slugs
   * were kept; such a workspace cannot be named by a URL until the person reconnects.
   */
  workspaceSlug?: string;
};

/** Who connected, as InferLab reported it. `email` is kept for display and sign-in only. */
export type InferOpsIdentity = {
  userId: string;
  email: string;
  tenantId: string;
  /** The person's InferOps and InferMind workspaces, in InferLab's order. */
  workspaces: InferOpsWorkspace[];
};

/** A grant and the identity it came with, as one connect or reconnect produced them. */
export type InferOpsConnection = { grant: InferOpsGrant; identity: InferOpsIdentity };

/** What InferLab's session endpoints need. */
export type InferLabSessionEnv = { INFERLAB_AUTH_ORIGIN?: string };

/** A refresh that failed for a reason other than the session's death. */
class RefreshFailed extends Error {}

/** The `exp` claim of a JWT, as epoch ms, or 0 when the token carries none. Nothing is verified. */
export function accessTokenExpiry(token: string): number {
  const payload = token.split(".")[1];
  if (!payload) return 0;
  try {
    const json = atob(payload.replace(/-/g, "+").replace(/_/g, "/"));
    const exp = (JSON.parse(json) as { exp?: unknown }).exp;
    return typeof exp === "number" && Number.isFinite(exp) && exp > 0 ? exp * 1000 : 0;
  } catch {
    return 0;
  }
}

/** The access token and rotated refresh token of a `/auth/refresh` response body, or throws. */
export function grantFromRefreshResponse(body: string): InferOpsGrant {
  let parsed: { token?: unknown; refreshToken?: unknown } | null;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new RefreshFailed("InferLab returned an unreadable refresh response.");
  }
  if (typeof parsed?.token !== "string" || !parsed.token ||
      typeof parsed.refreshToken !== "string" || !parsed.refreshToken) {
    throw new RefreshFailed("InferLab returned an incomplete refresh response.");
  }
  return {
    accessToken: parsed.token, accessExpiresAt: accessTokenExpiry(parsed.token),
    refreshToken: parsed.refreshToken,
  };
}

async function postSession(origin: string, path: string, refreshToken: string,
                           fetcher: typeof fetch, timeoutMs = SESSION_TIMEOUT_MS): Promise<Response> {
  return fetcher(`${origin}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ refreshToken }),
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });
}

/**
 * Rotates the session at InferLab. A 401 proves the session dead (signed out, expired, or already
 * rotated elsewhere); any other failure leaves the stored grant as it is.
 */
export async function refreshInferLabSession(origin: string, current: InferOpsGrant,
                                             fetcher: typeof fetch): Promise<InferOpsGrant> {
  let response: Response;
  try {
    response = await postSession(origin, "/auth/refresh", current.refreshToken, fetcher);
  } catch (error) {
    throw new RefreshFailed("InferLab could not be reached to refresh the session.", { cause: error });
  }
  const body = await readTextCapped(response, MAX_RESPONSE_BYTES);
  if (response.status === 401) {
    throw new CredentialsExpiredError("Your InferLab session has ended. Reconnect InferOps.");
  }
  if (!response.ok) {
    logger.warn("InferLab refresh failed", { event: "session.refresh.failed", status: response.status });
    throw new RefreshFailed(`InferLab refused to refresh the session (HTTP ${response.status}).`);
  }
  return grantFromRefreshResponse(body);
}

/** Signs the session out at InferLab. Best effort: a failure is logged and the local copy goes anyway. */
export async function logoutInferLabSession(origin: string, refreshToken: string,
                                            fetcher: typeof fetch): Promise<void> {
  try {
    const response = await postSession(origin, "/auth/logout", refreshToken, fetcher);
    if (!response.ok && response.status !== 401) {
      logger.warn("InferLab logout failed", { event: "session.logout.failed", status: response.status });
    }
  } catch (error) {
    logger.warn("InferLab logout failed", { event: "session.logout.failed", status: 0, error });
  }
}

/**
 * Ends the person's InferLab sign-in everywhere: every central-auth session of theirs and every
 * session under them, the one `refreshToken` names included (`POST /auth/sign-out`, idempotent).
 * Throws when InferLab could not be reached in SIGN_OUT_TIMEOUT_MS or refused for any reason but an
 * already-dead session (401), since a sign-out that did not happen must not read as done.
 */
export async function signOutInferLabEverywhere(origin: string, refreshToken: string,
                                                fetcher: typeof fetch): Promise<void> {
  const response = await postSession(origin, "/auth/sign-out", refreshToken, fetcher, SIGN_OUT_TIMEOUT_MS);
  await response.body?.cancel();
  if (!response.ok && response.status !== 401) {
    logger.warn("InferLab sign-out failed", { event: "session.sign_out.failed", status: response.status });
    throw new Error(`InferLab refused to sign out (HTTP ${response.status}).`);
  }
}

/** The configured InferLab origin for session calls, or null. Kept local so the DO has no cycle. */
function sessionOrigin(env: InferLabSessionEnv): string | null {
  const raw = env.INFERLAB_AUTH_ORIGIN?.trim();
  if (!raw) return null;
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
}

/** Wiki searches one account may run in any minute (decision 9). */
export const WIKI_SEARCHES_PER_MINUTE = 30;
const SEARCH_WINDOW_MS = 60_000;
const SEARCH_WINDOW_KEY = "wiki-search-window";

/** The account's per-account credential store. One object per connected account. */
@validateRpc()
export class InferOpsCredentials extends DurableObject<Cloudflare.Env> {
  #coordinator = new CredentialCoordinator<InferOpsGrant>(this.ctx.storage.kv, {
    expiresAt: grant => grant.accessExpiresAt || undefined,
    vendorId: VENDOR_ID,
  });

  #refresh = (current: InferOpsGrant): Promise<InferOpsGrant> => {
    const origin = sessionOrigin(this.env);
    if (!origin) throw new RefreshFailed("InferLab sign-in is not configured on this deployment.");
    return refreshInferLabSession(origin, current, inferLabFetch(this.env));
  };

  #notify = (): Promise<void> => notifyCredentialsExpiredOnce(
    this.ctx.storage.kv,
    this.ctx.storage.kv.get<Fetcher<GatekeeperConnectCallback>>(CALLBACK_KEY),
    VENDOR_ID);

  /** Installs the grant a connect flow produced, with the Workshop callback that owns the account. */
  @skipRpcValidation()
  async install(connection: InferOpsConnection,
                callback: Fetcher<GatekeeperConnectCallback>): Promise<void> {
    this.ctx.storage.kv.put(CALLBACK_KEY, callback);
    this.ctx.storage.kv.put(IDENTITY_KEY, connection.identity);
    this.#coordinator.connect(connection.grant);
  }

  /**
   * Stages a reconnect's grant and tells the Workshop, whose `commitReconnect` makes it live. The
   * reconnect URL is a bearer capability, so nothing bound to this account reads the new grant
   * until the Workshop has verified the browser that finished the flow.
   */
  async completeReconnect(connection: InferOpsConnection): Promise<{ targetOrigin: string; ticket: string }> {
    const callback = this.ctx.storage.kv.get<Fetcher<GatekeeperConnectCallback>>(CALLBACK_KEY);
    if (!callback) throw new Error("This InferOps account is not connected.");
    const stageId = stageCredentials(this.ctx.storage.kv, connection, Date.now());
    try {
      return await callback.reconnectComplete(stageId);
    } catch (error) {
      const dropped = discardStagedCredentials<InferOpsConnection>(this.ctx.storage.kv, stageId);
      const origin = sessionOrigin(this.env);
      if (dropped && origin) {
        await logoutInferLabSession(origin, dropped.grant.refreshToken, inferLabFetch(this.env));
      }
      throw error;
    }
  }

  /** Makes the grant staged under `stageId` live; see `GatekeeperUser.commitReconnect`. */
  async commitReconnect(stageId: string): Promise<void> {
    const staged = commitStagedCredentials<InferOpsConnection>(this.ctx.storage.kv, Date.now(), stageId);
    if (!staged) throw new Error("No InferOps reconnect is awaiting confirmation. Please try again.");
    const previous = this.#coordinator.stored();
    this.ctx.storage.kv.put(IDENTITY_KEY, staged.identity);
    this.#coordinator.connect(staged.grant);
    // The old session is a separate InferLab session; ending it cannot touch the new one.
    const origin = sessionOrigin(this.env);
    if (previous && origin) {
      await logoutInferLabSession(origin, previous.refreshToken, inferLabFetch(this.env));
    }
  }

  /**
   * Admit one InferMind Wiki search for this account, across all its bindings (decision 9 of the
   * knowledge read and search contract): at most `WIKI_SEARCHES_PER_MINUTE` in any 60 seconds.
   * Returns null when admitted, or how many seconds until the next search may run. Counts
   * searches, not results, and holds no query.
   */
  async admitWikiSearch(): Promise<number | null> {
    const now = Date.now();
    const recent = (this.ctx.storage.kv.get<number[]>(SEARCH_WINDOW_KEY) ?? [])
      .filter(at => at > now - SEARCH_WINDOW_MS);
    if (recent.length >= WIKI_SEARCHES_PER_MINUTE) {
      return Math.max(1, Math.ceil((recent[0]! + SEARCH_WINDOW_MS - now) / 1000));
    }
    this.ctx.storage.kv.put(SEARCH_WINDOW_KEY, [...recent, now]);
    return null;
  }

  /** Who connected, or null before a connect. */
  async identity(): Promise<InferOpsIdentity | null> {
    return this.ctx.storage.kv.get<InferOpsIdentity>(IDENTITY_KEY) ?? null;
  }

  /**
   * The id of the person's `product` workspace whose slug is `slug`, the `<workspace>` of a
   * resource URL, or null when the person holds no such workspace of that product. Null says
   * nothing about whether it exists. Boards resolve InferOps workspaces, the Wiki InferMind ones.
   */
  async resolveWorkspace(slug: string, product: WorkspaceProduct = "inferops"): Promise<string | null> {
    const identity = this.ctx.storage.kv.get<InferOpsIdentity>(IDENTITY_KEY);
    return identity?.workspaces.find(w => w.workspaceSlug === slug &&
      (w.product ?? "inferops") === product)?.workspaceId ?? null;
  }

  /**
   * The access token and workspace for one request, refreshing the token first when it is about to
   * expire. `workspaceId` names a binding's workspace, which must be one of the person's. Throws a
   * `CredentialsExpiredError` once InferLab has confirmed the session dead, after announcing it to
   * the Workshop once.
   */
  async getCredentials(workspaceId: string): Promise<CredentialsWithIdentity<InferOpsAuthority>> {
    // The connection first, so a disconnected account reads as such rather than as no membership.
    const { creds, identity, generation } =
      await this.#coordinator.snapshot(this.#refresh, { notify: this.#notify });
    this.#ownCompany();
    const target = this.#membership(workspaceId).workspaceId;
    return { creds: { token: creds.accessToken, workspaceId: target }, identity, generation };
  }

  /** The account's verdict on a token InferOps rejected; see `CredentialCoordinator`. */
  async reportCredentialsRejected(identity: string): Promise<RejectionVerdict> {
    return this.#coordinator.adjudicateRejection(identity, {
      refresh: this.#refresh, notify: this.#notify,
    });
  }

  /**
   * Whether the session is still live, found by refreshing it now (`CredentialCoordinator.rotate`):
   * false once InferLab has refused it (or nothing is connected), and the death is recorded so every
   * binding refuses the grant. Any other failure throws; it says nothing about the session.
   */
  async checkSession(): Promise<boolean> {
    try {
      await this.#coordinator.rotate(this.#refresh);
      return true;
    } catch (error) {
      if (isCredentialsExpired(error)) return false;
      throw error;
    }
  }

  /**
   * Ends the person's InferLab sign-in everywhere, this session included (`POST /auth/sign-out`).
   * The stored grant is kept, dead: the next use finds it refused and reports it, as for any ended
   * session, and a later sign-in replaces it. A staged reconnect's session is signed out too.
   */
  async signOutEverywhere(): Promise<void> {
    const origin = sessionOrigin(this.env);
    if (!origin) throw new Error("InferLab sign-in is not configured on this deployment.");
    const current = this.#coordinator.stored();
    const staged = discardStagedCredentials<InferOpsConnection>(this.ctx.storage.kv);
    const fetcher = inferLabFetch(this.env);
    // The sign-out everywhere goes first, under its own short bound, so a slow logout of a staged
    // reconnect can never use up the user DO's wait before it is even sent. The staged session (it
    // may be another InferLab account's) is logged out after, whatever the sign-out answered; the
    // sign-out's own failure is the one reported.
    let failure: unknown;
    try {
      if (current) await signOutInferLabEverywhere(origin, current.refreshToken, fetcher);
    } catch (err) {
      failure = err;
    }
    if (staged) {
      try {
        await logoutInferLabSession(origin, staged.grant.refreshToken, fetcher);
      } catch (err) {
        failure ??= err;
      }
    }
    if (failure !== undefined) throw failure;
  }

  /** Signs the session out at InferLab and forgets everything held for this account. */
  async revoke(): Promise<void> {
    const current = this.#coordinator.stored();
    const staged = discardStagedCredentials<InferOpsConnection>(this.ctx.storage.kv);
    this.#coordinator.clear();
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    const origin = sessionOrigin(this.env);
    if (!origin) return;
    const fetcher = inferLabFetch(this.env);
    if (current) await logoutInferLabSession(origin, current.refreshToken, fetcher);
    if (staged) await logoutInferLabSession(origin, staged.grant.refreshToken, fetcher);
  }

  /**
   * Refuses a connection from another company than this deployment's (`INFEROPS_COMPANY`), such
   * as one stored before the deployment named its company. Its session is left for the person to
   * disconnect; nothing here sends it anywhere.
   */
  #ownCompany(): void {
    const identity = this.ctx.storage.kv.get<InferOpsIdentity>(IDENTITY_KEY);
    const company = deploymentCompany(this.env);
    if (!company) throw new Error(COMPANY_MISCONFIGURED);
    // Coded (FAC-135), so it reaches the facet across RPC as a refusal that stands, never as a
    // transient failure to retry: the facet then declines what it was deciding.
    if (identity && !companyAdmits(company, identity.tenantId)) throw new InferOpsError("OTHER_COMPANY", OTHER_COMPANY);
  }

  #membership(workspaceId: string): InferOpsWorkspace {
    const identity = this.ctx.storage.kv.get<InferOpsIdentity>(IDENTITY_KEY);
    const member = identity?.workspaces.find(w => w.workspaceId === workspaceId);
    if (!member) {
      throw new Error("You are not a member of that InferOps workspace, so it cannot be used here.");
    }
    return member;
  }
}
