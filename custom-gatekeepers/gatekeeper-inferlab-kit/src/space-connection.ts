// A person's Space connection (inferops ADR 0047, and ADR 0052 for InferCRM): a recorded grant to
// this InferOS for one InferOps Space, apart from the person's company-wide sign-in, which the person
// confirms in InferLab and a Space admin can revoke.
//
// - Made only through InferLab's confirm. Settings → Connected apps shows the person exactly what
//   it reaches, and sends a one-time code to this gatekeeper's callback. The callback path decides
//   the connection's target: InferOps records `infercrm` for `/gatekeeper/infercrm/space-connection`.
// - The code is exchanged on the back channel with its PKCE verifier
//   (`POST /auth/space-connection/token`). A connection for another target, or a token InferOps
//   did not cap to this connection and Space, is never kept.
// - Its tokens stay in the account Durable Object that made it, sealed with the gatekeeper's key and
//   bound to the account and the connection. Never in facet props, a URL, a log or the Workshop.

import { readTextCapped } from "@gadgets/gatekeeper-kit/response-body";

const TIMEOUT_MS = 30_000;
const MAX_BODY_BYTES = 64 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The one client a Space connection is granted to. */
export const SPACE_CONNECTION_CLIENT = "inferos";

/** What a connection reaches: InferOps' own Space reads, or one InferCRM's routes (ADR 0052). */
export type SpaceConnectionTarget = "inferops" | "infercrm";

/** The callback path InferOps derives each target from (inferops `SPACE_CONNECTION_CALLBACK_PATHS`). */
export const SPACE_CONNECTION_CALLBACK_PATHS: Readonly<Record<SpaceConnectionTarget, string>> = {
  inferops: "/gatekeeper/inferlabops/space-connection",
  infercrm: "/gatekeeper/infercrm/space-connection",
};

/** InferLab's Settings → Connected apps, where the person confirms a connection. */
export const CONNECTED_APPS_PATH = "/settings/connected-apps";

/** A Space connection's tokens. Never leaves the account Durable Object, and only sealed at rest. */
export type SpaceGrant = { accessToken: string; refreshToken: string; accessExpiresAt: number };

/** What InferOps answered when the code was exchanged. Ids and route lists only. */
export type SpaceConnectionInfo = {
  id: string;
  tenantId: string;
  spaceId: string;
  /** The InferLab person who confirmed it, and whom its session runs as. */
  principalId: string;
  target: SpaceConnectionTarget;
  scopeVersion: number;
  reads: string[];
  writes: string[];
  /**
   * The company's and the Space's slugs and the Space's name, as InferOps named them at the
   * exchange (inferops ADR 0052 D1b). Absent from an InferOps that predates them.
   */
  tenantSlug?: string;
  spaceSlug?: string;
  spaceName?: string;
};

/**
 * A failure whose message is safe to show the person connecting. `unused` is a session InferLab
 * issued that won't be kept: the caller ends it with {@link signOutSpace}.
 */
export class SpaceConnectFailure extends Error {
  constructor(message: string, readonly unused?: SpaceGrant) {
    super(message);
    this.name = "SpaceConnectFailure";
  }
}

/** A refresh or sign-out InferLab answered with something other than a verdict. */
export class SpaceConnectionUnavailable extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "SpaceConnectionUnavailable";
  }
}

/**
 * Where the configurator sends the person to confirm a connection for `spaceId`. With no `spaceId`
 * (an `infercrm` connection only, inferops ADR 0052 D1b), InferLab asks the person to pick one.
 */
export function spaceConnectionRequestUrl(input: {
  appOrigin: string; redirectUri: string; codeChallenge: string; state: string; spaceId?: string;
}): string {
  const url = new URL(CONNECTED_APPS_PATH, input.appOrigin);
  url.searchParams.set("client_id", SPACE_CONNECTION_CLIENT);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("code_challenge", input.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", input.state);
  if (input.spaceId) url.searchParams.set("space", input.spaceId);
  return url.toString();
}

/** The `exp` of a JWT, in epoch milliseconds, or 0 when it has none this can read. */
export function tokenExpiry(token: string): number {
  const exp = jwtClaims(token).exp;
  return typeof exp === "number" && Number.isFinite(exp) ? exp * 1000 : 0;
}

/**
 * The claims of a token this server just received from InferLab on the back channel, never one a
 * browser handed in. Only shape is read here: InferOps verifies the signature on every use.
 */
function jwtClaims(token: string): { sub?: unknown; exp?: unknown; scn?: { id?: unknown; ws?: unknown } } {
  try {
    const part = token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/");
    const claims: unknown = JSON.parse(atob(part));
    return claims && typeof claims === "object" ? claims : {};
  } catch {
    return {};
  }
}

function post(fetcher: typeof fetch, url: string, body: unknown): Promise<Response> {
  return fetcher(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
    redirect: "manual",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

function parseJson(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

const isRouteList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length <= 256 && value.every(v => typeof v === "string" && v.length <= 256);

/**
 * Exchanges the one-time code on the back channel. Refuses, and hands back the session to end, a
 * connection for any target but `expected`, or one whose token isn't capped to it.
 */
export async function exchangeSpaceCode(fetcher: typeof fetch, authOrigin: string, expected: SpaceConnectionTarget,
    input: { code: string; codeVerifier: string; redirectUri: string; state: string })
    : Promise<{ grant: SpaceGrant; connection: SpaceConnectionInfo }> {
  const response = await post(fetcher, `${authOrigin}/auth/space-connection/token`,
    { clientId: SPACE_CONNECTION_CLIENT, ...input });
  const text = await readTextCapped(response, MAX_BODY_BYTES);
  // Never the body: InferOps answers one `invalid_grant` for every refusal, naming nothing.
  if (!response.ok) throw new SpaceConnectFailure(`InferLab refused the connection (HTTP ${response.status}).`);
  const parsed = parseJson(text);
  if (!parsed) throw new SpaceConnectFailure("InferLab returned an unreadable response.");
  const unused = unusedOf(parsed);
  const c = parsed.connection && typeof parsed.connection === "object"
    ? parsed.connection as Record<string, unknown> : {};
  const token = parsed.token;
  if (typeof token !== "string" || !token || typeof parsed.refreshToken !== "string" || !parsed.refreshToken
      || typeof c.id !== "string" || !UUID.test(c.id) || typeof c.tenantId !== "string" || !UUID.test(c.tenantId)
      || typeof c.spaceId !== "string" || !UUID.test(c.spaceId)
      || typeof c.principalId !== "string" || !UUID.test(c.principalId)
      || typeof c.scopeVersion !== "number" || !Number.isInteger(c.scopeVersion) || c.scopeVersion < 1
      || !isRouteList(c.reads) || !isRouteList(c.writes)) {
    throw new SpaceConnectFailure("InferLab returned an incomplete response.", unused);
  }
  if (c.target !== expected) {
    throw new SpaceConnectFailure("InferLab made this connection for another app. Connect again from here.", unused);
  }
  const claims = jwtClaims(token);
  const scn = claims.scn;
  if (claims.sub !== c.principalId || !scn || typeof scn !== "object"
      || typeof scn.id !== "string" || scn.id.toLowerCase() !== c.id.toLowerCase()
      || typeof scn.ws !== "string" || scn.ws.toLowerCase() !== c.spaceId.toLowerCase()) {
    throw new SpaceConnectFailure("InferLab returned an incomplete response.", unused);
  }
  return {
    grant: { accessToken: token, refreshToken: parsed.refreshToken, accessExpiresAt: tokenExpiry(token) },
    connection: {
      id: c.id.toLowerCase(), tenantId: c.tenantId.toLowerCase(), spaceId: c.spaceId.toLowerCase(),
      principalId: c.principalId.toLowerCase(), target: expected, scopeVersion: c.scopeVersion,
      reads: [...c.reads], writes: [...c.writes],
      ...naming(c),
    },
  };
}

const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** The slugs and Space name InferOps named, each only when well formed. */
function naming(c: Record<string, unknown>): Pick<SpaceConnectionInfo, "tenantSlug" | "spaceSlug" | "spaceName"> {
  return {
    ...(typeof c.tenantSlug === "string" && SLUG.test(c.tenantSlug) ? { tenantSlug: c.tenantSlug } : {}),
    ...(typeof c.spaceSlug === "string" && SLUG.test(c.spaceSlug) ? { spaceSlug: c.spaceSlug } : {}),
    ...(typeof c.spaceName === "string" && c.spaceName.length > 0 && c.spaceName.length <= 200
      ? { spaceName: c.spaceName } : {}),
  };
}

/** The session a refused response still carries, for the caller to end, or undefined when it has none. */
function unusedOf(parsed: Record<string, unknown>): SpaceGrant | undefined {
  if (typeof parsed.refreshToken !== "string" || !parsed.refreshToken) return undefined;
  return { accessToken: typeof parsed.token === "string" ? parsed.token : "", refreshToken: parsed.refreshToken,
    accessExpiresAt: 0 };
}

/** New tokens, or `ended` when InferOps confirmed the connection gone (401). */
export async function refreshSpaceGrant(fetcher: typeof fetch, authOrigin: string, current: SpaceGrant)
    : Promise<SpaceGrant | "ended"> {
  const response = await post(fetcher, `${authOrigin}/auth/space-connection/refresh`,
    { refreshToken: current.refreshToken });
  const text = await readTextCapped(response, MAX_BODY_BYTES);
  if (response.status === 401) return "ended";
  if (!response.ok) throw new SpaceConnectionUnavailable(response.status, `InferLab refresh failed (HTTP ${response.status}).`);
  const parsed = parseJson(text);
  if (!parsed || typeof parsed.token !== "string" || !parsed.token
      || typeof parsed.refreshToken !== "string" || !parsed.refreshToken) {
    throw new SpaceConnectionUnavailable(502, "InferLab returned an incomplete refresh.");
  }
  return { accessToken: parsed.token, refreshToken: parsed.refreshToken, accessExpiresAt: tokenExpiry(parsed.token) };
}

/** Ends this connection's session only (`POST /auth/sign-out` with its own refresh token). Best effort. */
export async function signOutSpace(fetcher: typeof fetch, authOrigin: string, refreshToken: string): Promise<boolean> {
  try {
    const response = await post(fetcher, `${authOrigin}/auth/sign-out`, { refreshToken });
    await response.body?.cancel();
    return response.ok || response.status === 401;
  } catch {
    return false;
  }
}

// ── At rest: AES-256-GCM, bound to the account and the connection ──────────────────────────────

/** A sealed grant, as the account keeps it. */
export type Sealed = { iv: string; data: string };

const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const unb64 = (text: string) => Uint8Array.from(atob(text), c => c.charCodeAt(0));

/** The 32-byte key from its base64 setting, or null when it is missing or the wrong length. */
export function sealingKey(raw: string | undefined): Uint8Array | null {
  if (!raw?.trim()) return null;
  try {
    const key = unb64(raw.trim());
    return key.length === 32 ? key : null;
  } catch {
    return null;
  }
}

async function aesKey(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

/** Encrypts `grant`; `bound` (the account and connection ids) is the associated data. */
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
  const grant = parseJson(new TextDecoder().decode(plain));
  if (!grant || typeof grant.accessToken !== "string" || typeof grant.refreshToken !== "string"
      || typeof grant.accessExpiresAt !== "number") {
    throw new Error("The sealed grant is malformed.");
  }
  return { accessToken: grant.accessToken, refreshToken: grant.refreshToken, accessExpiresAt: grant.accessExpiresAt };
}
