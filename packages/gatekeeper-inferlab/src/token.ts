// The code exchange with InferLab central-auth (`POST /auth/token`), and what happens to the session
// it opens: ended at once for a transient sign-in (`POST /auth/logout`), or kept for a sign-in the
// Workshop asked to keep (FAC-300), which is refreshed to check it (`POST /auth/refresh`) and ended
// everywhere on sign-out (`POST /auth/sign-out`). Ported from the archived fork's
// `custom-gatekeepers/gatekeeper-inferops/src/inferlab-login.ts` (24f5d885), sign-in only: no
// workspace list, no InferOps API call, and no access token kept.

import { type InferLabOriginLike, inferLabFetch, originOf } from "@gadgets/gatekeeper-kit/inferlab-edge";
import { readTextCapped } from "@gadgets/gatekeeper-kit/response-body";
import type { GatekeeperSubject } from "@gadgets/workshop-shared/gatekeeper";

/** InferLab's registered client id for InferOS: a public client, no secret. */
export const INFERLAB_CLIENT_ID = "inferos";

const EXCHANGE_TIMEOUT_MS = 30_000;
const LOGOUT_TIMEOUT_MS = 10_000;
const REFRESH_TIMEOUT_MS = 10_000;
/** How long a sign-out everywhere may take: a person is waiting on it. */
const SIGN_OUT_TIMEOUT_MS = 5_000;
/**
 * How long a kept sign-in's session is held after it was last confirmed live (FAC-300), matching the
 * Workshop's own session lifetime (`SESSION_LIFETIME_MS`); then its attempt object ends it. InferLab
 * ends the session sooner on its own: 30 days after sign-in however often it is refreshed
 * (`refreshTtl`, absolute), and after 7 days without a refresh (`idleTimeout`). The hold only bounds
 * how long a dead token lingers here. Here rather than in worker.ts, whose exports are entrypoints
 * only.
 */
export const KEPT_SIGN_IN_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_TOKEN_RESPONSE_BYTES = 256 * 1024;
/** OpenID Connect's rule for `sub`, which the InferLab contract adopts. */
const SUBJECT = /^[\x21-\x7e]{1,255}$/;

/** What a sign-in keeps from the exchange: whom it names, and nothing that grants access. */
export type SignedIn = {
  subject: GatekeeperSubject;
  tenantId: string;
  /** Present only when InferLab vouches for it (`emailVerified: true`). Display data. */
  email?: string;
  /**
   * Ended at once for a transient sign-in; for a kept one, stored in its attempt's Durable Object
   * and nowhere else, and never handed to the Workshop.
   */
  refreshToken: string;
};

/** A failure whose message is safe to show the person signing in. */
export class SignInFailure extends Error {}

/** InferOps' answer for a session in another company than this deployment's. */
const COMPANY_NOT_THIS_DEPLOYMENT = "company_not_this_deployment";

/** Shown when a session belongs to another company. Names neither company. */
export const OTHER_COMPANY =
  "This InferOS belongs to another company. In InferLab, choose the company this InferOS is for, " +
  "then sign in again.";

/** Parses a `POST /auth/token` body into what a sign-in keeps, or throws a `SignInFailure`. */
export function signedInFrom(issuer: string, body: string): SignedIn {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new SignInFailure("InferLab returned an unreadable sign-in response.");
  }
  const response = (parsed ?? {}) as { refreshToken?: unknown; user?: unknown };
  const user = (response.user ?? {}) as {
    id?: unknown; email?: unknown; emailVerified?: unknown; tenantId?: unknown;
  };
  if (typeof response.refreshToken !== "string" || !response.refreshToken ||
      typeof user.id !== "string" || !SUBJECT.test(user.id) ||
      typeof user.tenantId !== "string" || !user.tenantId) {
    throw new SignInFailure("InferLab returned an incomplete sign-in response.");
  }
  const email = typeof user.email === "string" ? user.email.trim().toLowerCase() : "";
  return {
    subject: { issuer, subject: user.id },
    tenantId: user.tenantId.toLowerCase(),
    ...(user.emailVerified === true && email.includes("@") && email.length <= 320 ? { email } : {}),
    refreshToken: response.refreshToken,
  };
}

/**
 * Exchanges an authorization code at InferLab, never following a redirect. `target` is the issuer,
 * with InferLab's edge secret when the deployment has one (FAC-296).
 */
export async function exchangeCode(target: InferLabOriginLike, code: string, codeVerifier: string,
                                   redirectUri: string): Promise<SignedIn> {
  const issuer = originOf(target);
  const response = await inferLabFetch(target)(`${issuer}/auth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ clientId: INFERLAB_CLIENT_ID, code, codeVerifier, redirectUri }),
    // A redirect would carry the code elsewhere.
    redirect: "manual",
    signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS),
  });
  const body = await readTextCapped(response, MAX_TOKEN_RESPONSE_BYTES);
  if (!response.ok) {
    if (response.status === 403 && errorCode(body) === COMPANY_NOT_THIS_DEPLOYMENT) {
      throw new SignInFailure(OTHER_COMPANY);
    }
    // The body may echo request details; never show it.
    throw new SignInFailure(`InferLab refused the sign-in (HTTP ${response.status}).`);
  }
  return signedInFrom(issuer, body);
}

/**
 * Ends the InferLab session a sign-in opened, since signing in grants nothing to keep. Best effort:
 * the caller already has what it needs, and a failure only leaves the session to expire.
 */
export async function endSession(target: InferLabOriginLike, refreshToken: string): Promise<boolean> {
  try {
    const response = await inferLabFetch(target)(`${originOf(target)}/auth/logout`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken }),
      redirect: "manual",
      signal: AbortSignal.timeout(LOGOUT_TIMEOUT_MS),
    });
    return response.ok || response.status === 401;
  } catch {
    return false;
  }
}

/** The `error` field of a failed token response, compared and never shown. */
function errorCode(body: string): string | null {
  try {
    const parsed: unknown = JSON.parse(body);
    const error = parsed && typeof parsed === "object" ? (parsed as { error?: unknown }).error : undefined;
    return typeof error === "string" ? error : null;
  } catch {
    return null;
  }
}

/** The outcome of a refresh: the rotated refresh token, or the session's end (401). */
export type Refreshed = { refreshToken: string; accessToken?: string } | { ended: true };

/**
 * Refreshes a kept session (`POST /auth/refresh`, which rotates the refresh token). A 401 is the
 * session's end: signed out anywhere, revoked or expired. Anything else that isn't a rotation
 * throws, and says nothing about the session. The access token InferLab returns is not kept.
 */
export async function refreshSession(target: InferLabOriginLike, refreshToken: string, retainAccess = false): Promise<Refreshed> {
  const response = await inferLabFetch(target)(`${originOf(target)}/auth/refresh`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ refreshToken }),
    redirect: "manual",
    signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
  });
  const body = await readTextCapped(response, MAX_TOKEN_RESPONSE_BYTES);
  if (response.status === 401) return { ended: true };
  if (!response.ok) throw new Error(`InferLab refresh failed (HTTP ${response.status}).`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new Error("InferLab returned an unreadable refresh.");
  }
  const rotated = (parsed ?? {}) as { refreshToken?: unknown; token?: unknown };
  if (typeof rotated.refreshToken !== "string" || !rotated.refreshToken) {
    throw new Error("InferLab returned an incomplete refresh.");
  }
  return { refreshToken: rotated.refreshToken, ...(retainAccess && typeof rotated.token === "string" &&
    rotated.token.length <= 16384 ? {accessToken: rotated.token} : {}) };
}

/**
 * Ends the person's InferLab sign-in everywhere: every central-auth session of theirs, across every
 * company, and every session under them, the one `refreshToken` names included (`POST
 * /auth/sign-out`, idempotent, 204). A 401 (that session had already ended) counts as done. Throws
 * when InferLab could not be reached within SIGN_OUT_TIMEOUT_MS or refused for any other reason,
 * since a sign-out that did not happen must not read as done.
 */
export async function signOutEverywhere(target: InferLabOriginLike, refreshToken: string): Promise<void> {
  const response = await inferLabFetch(target)(`${originOf(target)}/auth/sign-out`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ refreshToken }),
    redirect: "manual",
    signal: AbortSignal.timeout(SIGN_OUT_TIMEOUT_MS),
  });
  await response.body?.cancel();
  if (!response.ok && response.status !== 401) {
    throw new Error(`InferLab refused to sign out (HTTP ${response.status}).`);
  }
}
