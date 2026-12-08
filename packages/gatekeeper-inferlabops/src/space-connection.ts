// A person's read-only Space connection (FAC-408 D-13, inferops ADR 0047): InferOS's own token for
// one InferOps Space, apart from the person's company-wide connection.
//
// - Made only through InferLab's confirm: Settings → Connected apps shows the person exactly what it
//   reads and receives, and sends a one-time code to `<BASE_URL>/space-connection`. This server
//   exchanges it on the back channel with its PKCE verifier (`POST /auth/space-connection/token`).
// - Its tokens live only in the person's OperationsAccount, encrypted with
//   INFERLAB_SPACE_CONNECTION_KEY, in their own record keyed by connection id. Never in facet props,
//   a URL, a log or the Workshop.
// - InferOps caps the token to its Space, GET only, and its version's list; this gatekeeper only
//   ever calls those reads with it, and never the company-wide token for them.

import { inferLabFetch, originOf, type InferLabOriginLike } from "@gadgets/gatekeeper-kit/inferlab-edge";
import { readTextCapped } from "@gadgets/gatekeeper-kit/response-body";
import type { SupportedResource } from "@gadgets/workshop-shared/gatekeeper";
import { INFERLAB_CLIENT_ID, InferOpsApiError, tokenExpiry } from "./inferops-api";

const TIMEOUT_MS = 30_000;
const MAX_BODY_BYTES = 64 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * A binding (or a Space Hook) made through an earlier connection of a Space that has since been
 * connected again (FAC-408): it is inactive, on every read and delivery, until it is bound again.
 * Kept out of the worker entry: workerd takes every named export of the main module as an
 * entrypoint and refuses to start on one that isn't a handler.
 */
export const SPACE_REBOUND = "Bound before this Space was reconnected; bind it again to resume.";

/** The Space resource: one InferOps Space, read only through its own Space connection. */
export const SPACE_RESOURCE: SupportedResource = {
  urlPattern: "inferops://*.*/space",
  title: "InferOps Space (read-only)",
  description: "One Space's business summary, invoices and CRM deals, read with a Space connection you " +
    "confirm in InferLab. It reads only what you confirmed, and receives its invoice and deal events.",
  grantable: true,
};

/** `inferops://<company>.<space>/space`, by slug. */
export function parseSpaceAddress(url: string): { tenantSlug: string; spaceSlug: string } | null {
  const match = /^inferops:\/\/([a-z0-9-]+)\.([a-z0-9-]+)\/space$/.exec(url);
  if (!match || !SLUG.test(match[1]!) || !SLUG.test(match[2]!)) return null;
  return { tenantSlug: match[1]!, spaceSlug: match[2]! };
}

/**
 * The events a Space Hook may watch: the version-1 scope's events (inferops
 * `SPACE_CONNECTION_SCOPE`). InferOps refuses reading anything else with the token anyway.
 */
export const SPACE_HOOK_TYPES = ["invoice.invoice.paid", "invoice.invoice.overdue", "crm.deal.stage_changed"] as const;
export type SpaceHookType = (typeof SPACE_HOOK_TYPES)[number];

/** Where each type's resource is read again at delivery, with the connection's token. */
export const SPACE_RESOURCE_PATH: Record<SpaceHookType, (id: string) => string> = {
  "invoice.invoice.paid": id => `/invoices/${encodeURIComponent(id)}`,
  "invoice.invoice.overdue": id => `/invoices/${encodeURIComponent(id)}`,
  "crm.deal.stage_changed": id => `/crm/deals/${encodeURIComponent(id)}`,
};

/** A Space connection's tokens. Never leaves the account Durable Object, and only encrypted at rest. */
export type SpaceGrant = { accessToken: string; refreshToken: string; accessExpiresAt: number };

/**
 * What InferOps answered when the code was exchanged: the connection it is, and the InferLab person
 * who confirmed it (`principalId`). Ids only.
 */
export type SpaceConnectionInfo = {
  id: string; tenantId: string; spaceId: string; scopeVersion: number; principalId: string;
};

/** A CRM record id as InferOps takes one (inferops `CrmIdSchema`): case-sensitive, kept verbatim. */
export const CRM_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * The claims InferOps signed into a `space_connection` access token: its person (`sub`) and its
 * connection and Space (`scn`). Read only from a token this server just received from InferLab on
 * the back channel, never from one a browser handed in; the guard verifies the signature on use.
 */
function spaceTokenClaims(token: string): { sub?: unknown; scn?: { id?: unknown; ws?: unknown } } {
  try {
    const part = token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/");
    const claims = JSON.parse(atob(part)) as unknown;
    return claims && typeof claims === "object" ? claims as ReturnType<typeof spaceTokenClaims> : {};
  } catch {
    return {};
  }
}

/**
 * A failure whose message is safe to show the person connecting. `unused` is a session InferLab
 * issued that won't be kept: the caller ends it, and keeps it to retry until InferLab confirms.
 */
export class SpaceConnectFailure extends Error {
  constructor(message: string, readonly unused?: SpaceGrant) {
    super(message);
  }
}

function fetchInit(init: RequestInit): RequestInit {
  return { ...init, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) };
}

const post = (origin: InferLabOriginLike, path: string, body: unknown) =>
  inferLabFetch(origin)(`${originOf(origin)}${path}`, fetchInit({
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
  }));

/** Exchanges the one-time code on the back channel for the connection's session. */
export async function exchangeSpaceCode(origin: InferLabOriginLike, input: {
  code: string; codeVerifier: string; redirectUri: string; state: string;
}): Promise<{ grant: SpaceGrant; connection: SpaceConnectionInfo }> {
  const response = await post(origin, "/auth/space-connection/token", { clientId: INFERLAB_CLIENT_ID, ...input });
  const body = await readTextCapped(response, MAX_BODY_BYTES);
  // Never the body: one `invalid_grant` for every refusal, naming nothing.
  if (!response.ok) throw new SpaceConnectFailure(`InferLab refused the Space connection (HTTP ${response.status}).`);
  let parsed: { token?: unknown; refreshToken?: unknown; connection?: Record<string, unknown> };
  try {
    parsed = JSON.parse(body) as typeof parsed;
  } catch {
    throw new SpaceConnectFailure("InferLab returned an unreadable response.");
  }
  const c = parsed.connection ?? {};
  if (typeof parsed.token !== "string" || !parsed.token || typeof parsed.refreshToken !== "string" || !parsed.refreshToken
      || typeof c.id !== "string" || !UUID.test(c.id) || typeof c.tenantId !== "string" || !UUID.test(c.tenantId)
      || typeof c.spaceId !== "string" || !UUID.test(c.spaceId)
      || typeof c.scopeVersion !== "number" || !Number.isInteger(c.scopeVersion) || c.scopeVersion < 1) {
    throw new SpaceConnectFailure("InferLab returned an incomplete response.", unusedOf(parsed));
  }
  // Who confirmed it: the response's `principalId` when InferOps names it, else the person the token
  // was minted for. Either way it must name one person, and the token must be this connection's.
  const claims = spaceTokenClaims(parsed.token);
  const principal = typeof c.principalId === "string" ? c.principalId : claims.sub;
  const scn = claims.scn;
  // InferOps signs both into every space_connection token (`scn`); a token without them is not
  // capped to this connection and Space, so it is never kept.
  if (typeof principal !== "string" || !principal || principal.length > 256
      || (typeof c.principalId === "string" && claims.sub !== undefined && claims.sub !== c.principalId)
      || !scn || typeof scn !== "object"
      || typeof scn.id !== "string" || scn.id.toLowerCase() !== c.id.toLowerCase()
      || typeof scn.ws !== "string" || scn.ws.toLowerCase() !== c.spaceId.toLowerCase()) {
    throw new SpaceConnectFailure("InferLab returned an incomplete response.", unusedOf(parsed));
  }
  return {
    grant: { accessToken: parsed.token, refreshToken: parsed.refreshToken, accessExpiresAt: tokenExpiry(parsed.token) },
    connection: { id: c.id.toLowerCase(), tenantId: c.tenantId.toLowerCase(), spaceId: c.spaceId.toLowerCase(),
      scopeVersion: c.scopeVersion, principalId: principal },
  };
}

/** The session a refused response still carries, for the caller to end, or undefined when it has none. */
function unusedOf(parsed: { token?: unknown; refreshToken?: unknown }): SpaceGrant | undefined {
  if (typeof parsed.refreshToken !== "string" || !parsed.refreshToken) return undefined;
  return { accessToken: typeof parsed.token === "string" ? parsed.token : "", refreshToken: parsed.refreshToken,
    accessExpiresAt: 0 };
}

/** The refresh's verdict: new tokens, or `ended` when InferOps confirmed the connection gone (401). */
export async function refreshSpaceGrant(origin: InferLabOriginLike, current: SpaceGrant)
    : Promise<SpaceGrant | "ended"> {
  const response = await post(origin, "/auth/space-connection/refresh", { refreshToken: current.refreshToken });
  const body = await readTextCapped(response, MAX_BODY_BYTES);
  if (response.status === 401) return "ended";
  if (!response.ok) throw new InferOpsApiError(response.status, null, `InferLab refresh failed (HTTP ${response.status}).`);
  const parsed = JSON.parse(body) as { token?: unknown; refreshToken?: unknown };
  if (typeof parsed.token !== "string" || !parsed.token || typeof parsed.refreshToken !== "string" || !parsed.refreshToken) {
    throw new InferOpsApiError(502, null, "InferLab returned an incomplete refresh.");
  }
  return { accessToken: parsed.token, refreshToken: parsed.refreshToken, accessExpiresAt: tokenExpiry(parsed.token) };
}

/** Ends this connection only (`POST /auth/sign-out` with its own refresh token). Best effort. */
export async function signOutSpace(origin: InferLabOriginLike, refreshToken: string): Promise<boolean> {
  try {
    const response = await post(origin, "/auth/sign-out", { refreshToken });
    return response.ok || response.status === 401;
  } catch {
    return false;
  }
}

// ── At rest: AES-256-GCM, bound to the account and the connection ──────────────────────────────

export type Sealed = { iv: string; data: string };

const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const unb64 = (text: string) => Uint8Array.from(atob(text), c => c.charCodeAt(0));

async function aesKey(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

/** Encrypts `grant`; the account and connection ids are the associated data, so a record can't be moved. */
export async function seal(raw: Uint8Array, grant: SpaceGrant, bound: string): Promise<Sealed> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(bound) },
    await aesKey(raw), new TextEncoder().encode(JSON.stringify(grant)));
  return { iv: b64(iv), data: b64(new Uint8Array(data)) };
}

/** Decrypts a sealed grant; throws when the key, the record or its binding doesn't match. */
export async function unseal(raw: Uint8Array, sealed: Sealed, bound: string): Promise<SpaceGrant> {
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: unb64(sealed.iv), additionalData: new TextEncoder().encode(bound) },
    await aesKey(raw), unb64(sealed.data));
  return JSON.parse(new TextDecoder().decode(plain)) as SpaceGrant;
}
