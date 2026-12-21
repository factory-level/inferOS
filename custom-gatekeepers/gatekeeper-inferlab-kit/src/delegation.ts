// An InferCRM delegation (inferops ADR 0052 D2): a five-minute token, audience `infercrm`, that
// InferOps mints from a live `infercrm` Space connection's access token. The CRM it names accepts it
// as a bearer on its REST bridge, introspects it with InferOps on every request, and runs the request
// as the connection's person with their live role and permissions (D3).
//
// - Minted only from a connection's own session (`POST /auth/delegations`, no body), never from the
//   person's company-wide sign-in, which InferOps refuses.
// - The answer names the CRM to call (`crm.origin`) and the connection it is for; a caller checks
//   both against the connection it holds before sending anything.
// - Never logged and never kept past its expiry.

import { readTextCapped } from "@gadgets/gatekeeper-kit/response-body";

const TIMEOUT_MS = 30_000;
const MAX_BODY_BYTES = 64 * 1024;

/** InferOps' mint route. */
export const DELEGATION_PATH = "/auth/delegations";

/** A delegation, as InferOps minted it. */
export type CrmDelegation = {
  token: string;
  /** Epoch milliseconds. */
  expiresAt: number;
  /** The paired InferCRM's origin, with no trailing slash. */
  crmOrigin: string;
  /** The InferCRM pairing it is for (InferOps' `crm_connections` id). */
  crmConnectionId: string;
  scopeVersion: number;
  reads: string[];
  writes: string[];
};

/**
 * The mint's verdict: a delegation; `refused` when the connection or its person is no longer
 * permitted (401), so the caller ends the connection's use until it is made again; or
 * `crm_not_connected` when the Space has no paired InferCRM in this environment (409).
 */
export type CrmDelegationResult =
  | { kind: "delegation"; delegation: CrmDelegation }
  | { kind: "refused" }
  | { kind: "crm_not_connected" };

/** InferOps answered with something other than a verdict. Retryable. */
export class CrmDelegationUnavailable extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "CrmDelegationUnavailable";
  }
}

const isRouteList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length <= 256 && value.every(v => typeof v === "string" && v.length <= 256);

function crmOriginOf(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return url.origin;
  } catch {
    return null;
  }
}

/** Mints a delegation with a connection's access token. */
export async function mintCrmDelegation(fetcher: typeof fetch, authOrigin: string, accessToken: string)
    : Promise<CrmDelegationResult> {
  const response = await fetcher(`${authOrigin}${DELEGATION_PATH}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
    redirect: "manual",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await readTextCapped(response, MAX_BODY_BYTES);
  if (response.status === 401) return { kind: "refused" };
  if (response.status === 409) return { kind: "crm_not_connected" };
  if (!response.ok) {
    throw new CrmDelegationUnavailable(response.status, `InferLab delegation failed (HTTP ${response.status}).`);
  }
  let body: { token?: unknown; expiresAt?: unknown; crm?: { origin?: unknown; connectionId?: unknown };
    scopeVersion?: unknown; reads?: unknown; writes?: unknown };
  try {
    body = JSON.parse(text) ?? {};
  } catch {
    throw new CrmDelegationUnavailable(502, "InferLab returned an unreadable delegation.");
  }
  const expiresAt = typeof body.expiresAt === "string" ? Date.parse(body.expiresAt) : Number.NaN;
  const crmOrigin = crmOriginOf(body.crm?.origin);
  if (typeof body.token !== "string" || !body.token || !Number.isFinite(expiresAt) || crmOrigin === null
      || typeof body.crm?.connectionId !== "string" || !body.crm.connectionId
      || typeof body.scopeVersion !== "number" || !Number.isInteger(body.scopeVersion) || body.scopeVersion < 1
      || !isRouteList(body.reads) || !isRouteList(body.writes)) {
    throw new CrmDelegationUnavailable(502, "InferLab returned an incomplete delegation.");
  }
  return {
    kind: "delegation",
    delegation: {
      token: body.token, expiresAt, crmOrigin, crmConnectionId: body.crm.connectionId,
      scopeVersion: body.scopeVersion, reads: [...body.reads], writes: [...body.writes],
    },
  };
}
