// InferCRM's REST routes (under its `/rest` bridge), called with an InferOps delegation as the bearer
// (inferops ADR 0052 D2, inferCRM's delegation auth). One named function per route the connection's
// scope lists; nothing here builds a path from an agent's input beyond an encoded record id.
//
// Every response is read field by field into the agent's types. A response that doesn't have the
// shape is UNAVAILABLE, never passed through: the agent sees only what these mappers name.

import type { CrmDelegation } from "@inferos/gatekeeper-inferlab-kit/delegation";
import type {
  Company, CompanySummary, Contact, ContactDeal, ContactSummary, CrmContext, CrmEntity, CrmErrorCode,
  CrmField, CrmFieldValue, CrmMoney, CrmPage, CrmPipeline, CrmSearch, CrmStage, CrmUser, Deal, DealContact,
  DealSearch, DealSummary,
} from "./types";

/** A refusal or failure, with the code the agent's types name. Its message starts with the code. */
export class InferCrmError extends Error {
  constructor(readonly code: CrmErrorCode, detail: string) {
    super(`${code}: ${detail}`);
    this.name = "InferCrmError";
  }
}

const CODES: ReadonlySet<string> = new Set<CrmErrorCode>(
  ["NOT_FOUND", "FORBIDDEN", "INVALID_REQUEST", "CONFLICT", "UNAUTHORIZED", "UNAVAILABLE", "DISABLED"]);

/** The code a caught error carries, or null for any other failure. */
export function errorCode(error: unknown): CrmErrorCode | null {
  if (!(error instanceof Error)) return null;
  const match = /^([A-Z_]+): /.exec(error.message);
  return match && CODES.has(match[1]!) ? match[1] as CrmErrorCode : null;
}

/** At most this many nested records are returned with one record. */
export const NESTED_LIMIT = 50;
const TIMEOUT_MS = 15_000;
const MAX_BODY_BYTES = 4 * 1024 * 1024;

/** Thrown when the CRM refused the delegation itself: the caller mints a new one and retries once. */
export class DelegationRefused extends Error {
  constructor() {
    super("InferCRM refused the delegation.");
    this.name = "DelegationRefused";
  }
}

/** One REST call. Maps the CRM's status onto a code, never echoing its body. */
async function call(fetcher: typeof fetch, delegation: CrmDelegation, method: "GET" | "POST", path: string,
                    body?: unknown): Promise<unknown> {
  let response: Response;
  try {
    response = await fetcher(`${delegation.crmOrigin}/rest${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${delegation.token}`,
        Accept: "application/json",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new InferCrmError("UNAVAILABLE", "InferCRM didn't answer. Try again later.");
  }
  if (response.status === 401) {
    await response.body?.cancel();
    throw new DelegationRefused();
  }
  if (!response.ok) {
    await response.body?.cancel();
    switch (response.status) {
      case 400: case 422: throw new InferCrmError("INVALID_REQUEST", "InferCRM refused the request as malformed.");
      case 403: throw new InferCrmError("FORBIDDEN", "Your CRM role doesn't allow this.");
      case 404: throw new InferCrmError("NOT_FOUND", "No such record, or one you can't read.");
      default: throw new InferCrmError("UNAVAILABLE", `InferCRM failed (HTTP ${response.status}). Try again later.`);
    }
  }
  const length = Number(response.headers.get("content-length") ?? "0");
  if (length > MAX_BODY_BYTES) {
    await response.body?.cancel();
    throw unexpected();
  }
  try {
    return await response.json();
  } catch {
    throw unexpected();
  }
}

const unexpected = () => new InferCrmError("UNAVAILABLE", "InferCRM returned an unexpected response.");

/** How InferCRM answered one change: its body, or the HTTP status of a refusal, or no answer at all. */
export type Sent = { ok: true; body: unknown } | { ok: false; status: number | "unanswered" };

/** A change exactly as applying it sends it: a route the connection's scope lists, and its JSON body. */
export type CrmRequest = { method: "POST" | "PATCH"; path: string; body: Record<string, unknown> };

/**
 * Sends one change with `Idempotency-Key`, so a repeated send applies it at most once. Never throws
 * for a status: the caller decides what each means for the action. A refused delegation throws, for
 * `withDelegation` to retry with a fresh one.
 */
export async function send(crm: Crm, request: CrmRequest, idempotencyKey: string): Promise<Sent> {
  let response: Response;
  try {
    response = await crm.fetcher(`${crm.delegation.crmOrigin}/rest${request.path}`, {
      method: request.method,
      headers: {
        Authorization: `Bearer ${crm.delegation.token}`,
        Accept: "application/json",
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify(request.body),
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    return { ok: false, status: "unanswered" };
  }
  if (response.status === 401) {
    await response.body?.cancel();
    throw new DelegationRefused();
  }
  if (!response.ok) {
    await response.body?.cancel();
    return { ok: false, status: response.status };
  }
  try {
    return { ok: true, body: await response.json() };
  } catch {
    return { ok: true, body: null };
  }
}

/** The id a create answered with, or null when its answer names none. */
export function createdId(body: unknown): string | null {
  return body && typeof body === "object" && typeof (body as Obj).id === "string" ? (body as Obj).id as string : null;
}

/**
 * What InferCRM decided about an applied found value, read field by field into the agent's
 * outcome type. An answer of another shape still means the change applied, so it reads as `{}`
 * rather than failing the action.
 */
export function answerOf(kind: "fact" | "brief" | "jobChange", body: unknown): Record<string, unknown> {
  try {
    const o = obj(body);
    const reason = o.reason === undefined ? null : str(o.reason);
    switch (kind) {
      case "fact": {
        const band = o.band === null ? null : str(o.band);
        if (band !== null && !["VERIFIED", "PROBABLE", "POSSIBLE"].includes(band)) throw unexpected();
        return { stored: bool(o.stored), applied: bool(o.applied), score: num(o.score), band, rationale: str(o.rationale), reason };
      }
      case "brief":
        return { written: bool(o.written), score: num(o.score), reason };
      case "jobChange":
        return bool(o.raised)
          ? { raised: true, from: str(o.from), to: str(o.to), noteId: str(o.noteId), moved: bool(o.moved) }
          : { raised: false, reason: str(o.reason) };
    }
  } catch {
    return {};
  }
}

// ── Readers: each throws `unexpected()` on a shape it doesn't name ─────────────────────────────

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => {
  if (v && typeof v === "object" && !Array.isArray(v)) return v as Obj;
  throw unexpected();
};
const arr = (v: unknown): unknown[] => {
  if (Array.isArray(v)) return v;
  throw unexpected();
};
const str = (v: unknown): string => {
  if (typeof v === "string") return v;
  throw unexpected();
};
const strOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : str(v));
const num = (v: unknown): number => {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  throw unexpected();
};
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : num(v));
const bool = (v: unknown): boolean => {
  if (typeof v === "boolean") return v;
  throw unexpected();
};
const fieldValue = (v: unknown): CrmFieldValue => {
  if (v === null || typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) return v;
  throw unexpected();
};

const OUTCOMES = new Set(["OPEN", "WON", "LOST"]);
const outcome = (v: unknown): CrmStage["outcome"] => {
  const s = str(v);
  if (OUTCOMES.has(s)) return s as CrmStage["outcome"];
  throw unexpected();
};

const user = (v: unknown): CrmUser | null => {
  if (v === null || v === undefined) return null;
  const o = obj(v);
  return { id: str(o.id), name: str(o.name), email: str(o.email) };
};
const stage = (v: unknown): CrmStage => {
  const o = obj(v);
  return { id: str(o.id), name: str(o.name), pipelineId: str(o.pipelineId), outcome: outcome(o.outcome) };
};
const money = (cents: unknown, currency: unknown): CrmMoney | null => {
  const c = numOrNull(cents);
  return c === null ? null : { cents: c, currency: str(currency) };
};
const ref = (v: unknown): { id: string; name: string } | null => {
  if (v === null || v === undefined) return null;
  const o = obj(v);
  return { id: str(o.id), name: str(o.name) };
};
/** A row's fields, by key. */
const fieldRecord = (v: unknown): Record<string, CrmFieldValue> =>
  Object.fromEntries(Object.entries(obj(v)).map(([k, value]) => [k, fieldValue(value)]));
/** A detail's fields: its live ones, by key. */
const fieldList = (v: unknown): Record<string, CrmFieldValue> =>
  Object.fromEntries(arr(v).map(obj).filter(f => f.archived !== true).map(f => [str(f.key), fieldValue(f.value)]));

function companySummary(v: unknown): CompanySummary {
  const o = obj(v);
  return {
    id: str(o.id), name: str(o.name), domain: strOrNull(o.domain), industry: strOrNull(o.industry), owner: user(o.owner),
    contactCount: num(o.contactCount), openDealCount: num(o.openDealCount), lastActivityAt: strOrNull(o.lastActivityAt),
    createdAt: str(o.createdAt), archivedAt: strOrNull(o.archivedAt), fields: fieldRecord(o.fields ?? {}),
  };
}

function contactSummary(v: unknown): ContactSummary {
  const o = obj(v);
  return {
    id: str(o.id), firstName: str(o.firstName), lastName: strOrNull(o.lastName), email: strOrNull(o.email),
    title: strOrNull(o.title), company: ref(o.company), owner: user(o.owner), lastActivityAt: strOrNull(o.lastActivityAt),
    createdAt: str(o.createdAt), archivedAt: strOrNull(o.archivedAt), fields: fieldRecord(o.fields ?? {}),
  };
}

function dealSummary(v: unknown): DealSummary {
  const o = obj(v);
  return {
    id: str(o.id), name: str(o.name), stage: stage(o.stage), amount: money(o.amountCents, o.currency),
    company: ref(o.company), owner: user(o.owner), expectedCloseDate: strOrNull(o.expectedCloseDate),
    closedAt: strOrNull(o.closedAt), createdAt: str(o.createdAt), archivedAt: strOrNull(o.archivedAt),
    fields: fieldRecord(o.fields ?? {}),
  };
}

function contactDeal(v: unknown): ContactDeal {
  const o = obj(v);
  return {
    id: str(o.id), name: str(o.name), stage: stage(o.stage), amount: money(o.amountCents, o.currency),
    owner: user(o.owner), expectedCloseDate: strOrNull(o.expectedCloseDate), role: strOrNull(o.role),
  };
}

function toPage<T>(v: unknown, row: (r: unknown) => T, request: { page: number; pageSize: number }): CrmPage<T> {
  const o = obj(v);
  return { rows: arr(o.rows).map(row), total: num(o.total), page: request.page, pageSize: request.pageSize };
}

// ── Requests ────────────────────────────────────────────────────────────────────────────────

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const DATE = /^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:\d{2})$/;

/** A record id, refused before any call when it couldn't be one. */
export function recordId(id: unknown): string {
  if (typeof id !== "string" || !ID.test(id)) throw new InferCrmError("INVALID_REQUEST", "That isn't a record id.");
  return id;
}

function stringList(v: unknown, what: string, max = 100): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > max || !v.every(s => typeof s === "string" && s.length <= 200)) {
    throw new InferCrmError("INVALID_REQUEST", `${what} must be a list of at most ${max} strings.`);
  }
  return v as string[];
}

/** The list input every search shares, checked here so a bad one is refused before any call. */
function listBody(query: CrmSearch | undefined): { body: Obj; page: number; pageSize: number } {
  const q = query ?? {};
  if (typeof q !== "object" || q === null) throw new InferCrmError("INVALID_REQUEST", "The query must be an object.");
  const page = q.page ?? 1;
  const pageSize = q.pageSize ?? 25;
  if (!Number.isInteger(page) || page < 1) throw new InferCrmError("INVALID_REQUEST", "page must be a positive integer.");
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) {
    throw new InferCrmError("INVALID_REQUEST", "pageSize must be from 1 to 100.");
  }
  if (q.text !== undefined && (typeof q.text !== "string" || q.text.length > 500)) {
    throw new InferCrmError("INVALID_REQUEST", "text must be a string of at most 500 characters.");
  }
  if (q.archived !== undefined && typeof q.archived !== "boolean") {
    throw new InferCrmError("INVALID_REQUEST", "archived must be true or false.");
  }
  const fields: Record<string, string[]> = {};
  if (q.fields !== undefined) {
    if (typeof q.fields !== "object" || q.fields === null || Array.isArray(q.fields) || Object.keys(q.fields).length > 50) {
      throw new InferCrmError("INVALID_REQUEST", "fields must map at most 50 field keys to lists of values.");
    }
    for (const [key, values] of Object.entries(q.fields)) fields[key] = stringList(values, `fields.${key}`);
  }
  return {
    body: { q: q.text ?? "", page, pageSize, owner: stringList(q.ownerIds, "ownerIds"), fields, archived: q.archived ?? false },
    page, pageSize,
  };
}

// ── Operations ───────────────────────────────────────────────────────────────────────────────

/** What one call needs: how to reach InferCRM, and with which delegation. */
export type Crm = { fetcher: typeof fetch; delegation: CrmDelegation };

const ROLES = new Set(["owner", "admin", "member", "viewer"]);

/** The instance's own identity and the caller's role: `GET /workspace/identity`. */
export async function identity(crm: Crm): Promise<{ tenantId: string | null; spaceId: string | null; role: string | null }> {
  const o = obj(await call(crm.fetcher, crm.delegation, "GET", "/workspace/identity"));
  const caller = obj(o.caller);
  return { tenantId: strOrNull(o.tenantId), spaceId: strOrNull(o.spaceId), role: strOrNull(caller.role) };
}

export async function context(crm: Crm): Promise<CrmContext> {
  const who = await identity(crm);
  const role = who.role?.toLowerCase();
  if (!role || !ROLES.has(role)) throw new InferCrmError("FORBIDDEN", "You aren't a member of this CRM.");
  if (!who.tenantId || !who.spaceId) throw unexpected();
  return { role: role as CrmContext["role"], tenantId: who.tenantId, spaceId: who.spaceId };
}

export async function searchCompanies(crm: Crm, query?: CrmSearch): Promise<CrmPage<CompanySummary>> {
  const { body, ...request } = listBody(query);
  return toPage(await call(crm.fetcher, crm.delegation, "POST", "/companies/search", body), companySummary, request);
}

export async function getCompany(crm: Crm, id: string): Promise<Company> {
  const companyId = recordId(id);
  const [detail, contacts, deals] = await Promise.all([
    call(crm.fetcher, crm.delegation, "GET", `/companies/${encodeURIComponent(companyId)}`),
    searchContacts(crm, { pageSize: NESTED_LIMIT, companyIds: [companyId] }),
    searchDeals(crm, { pageSize: NESTED_LIMIT, companyIds: [companyId], status: "open" }),
  ]);
  const o = obj(detail);
  const pipeline = obj(o.openPipeline);
  return {
    revision: strOrNull(o.revision),
    id: str(o.id), name: str(o.name), domain: strOrNull(o.domain), industry: strOrNull(o.industry), owner: user(o.owner),
    contactCount: contacts.total, openDealCount: num(pipeline.count), lastActivityAt: strOrNull(o.lastActivityAt),
    createdAt: str(o.createdAt),
    archivedAt: strOrNull(o.archivedAt), fields: fieldList(o.fields),
    website: strOrNull(o.website), description: strOrNull(o.description), phone: strOrNull(o.phone),
    email: strOrNull(o.email), linkedinUrl: strOrNull(o.linkedinUrl),
    location: { city: strOrNull(o.city), region: strOrNull(o.stateCode), country: strOrNull(o.country) },
    primaryContactId: strOrNull(o.primaryContactId),
    contacts: contacts.rows, contactsTruncated: contacts.total > contacts.rows.length,
    deals: deals.rows, dealsTruncated: deals.total > deals.rows.length,
  };
}

export async function searchContacts(crm: Crm, query?: CrmSearch & { companyIds?: string[] })
    : Promise<CrmPage<ContactSummary>> {
  const { body, ...request } = listBody(query);
  body.company = stringList(query?.companyIds, "companyIds");
  return toPage(await call(crm.fetcher, crm.delegation, "POST", "/contacts/search", body), contactSummary, request);
}

export async function getContact(crm: Crm, id: string): Promise<Contact> {
  const o = obj(await call(crm.fetcher, crm.delegation, "GET", `/contacts/${encodeURIComponent(recordId(id))}`));
  const relationship = obj(o.relationship);
  const deals = arr(o.deals).map(contactDeal);
  return {
    revision: strOrNull(o.revision),
    id: str(o.id), firstName: str(o.firstName), lastName: strOrNull(o.lastName), email: strOrNull(o.email),
    title: strOrNull(o.title), company: ref(o.company), owner: user(o.owner),
    // The contact detail has no last activity; searchContacts' rows do.
    lastActivityAt: null,
    createdAt: str(o.createdAt), archivedAt: strOrNull(o.archivedAt), fields: fieldList(o.fields),
    phone: strOrNull(o.phone), linkedinUrl: strOrNull(o.linkedinUrl), twitterUrl: strOrNull(o.twitterUrl),
    githubUrl: strOrNull(o.githubUrl), isPrimaryContact: bool(o.isPrimaryContact),
    relationship: {
      emails: num(relationship.emails), threads: num(relationship.threads), meetings: num(relationship.meetings),
      lastReplyAt: strOrNull(relationship.lastReplyAt),
    },
    deals: deals.slice(0, NESTED_LIMIT), dealsTruncated: deals.length > NESTED_LIMIT,
  };
}

const STATUSES = new Set(["open", "closed", "all"]);

export async function searchDeals(crm: Crm, query?: DealSearch): Promise<CrmPage<DealSummary>> {
  const { body, ...request } = listBody(query);
  const status = query?.status ?? "all";
  if (!STATUSES.has(status)) throw new InferCrmError("INVALID_REQUEST", "status must be open, closed or all.");
  for (const [name, value] of [["createdFrom", query?.createdFrom], ["createdTo", query?.createdTo]] as const) {
    if (value !== undefined && (typeof value !== "string" || !DATE.test(value))) {
      throw new InferCrmError("INVALID_REQUEST", `${name} must be an ISO 8601 date and time.`);
    }
    if (value !== undefined) body[name] = value;
  }
  body.status = status;
  body.stage = stringList(query?.stageIds, "stageIds");
  body.company = stringList(query?.companyIds, "companyIds", NESTED_LIMIT);
  return toPage(await call(crm.fetcher, crm.delegation, "POST", "/deals/search", body), dealSummary, request);
}

export async function getDeal(crm: Crm, id: string): Promise<Deal> {
  const o = obj(await call(crm.fetcher, crm.delegation, "GET", `/deals/${encodeURIComponent(recordId(id))}`));
  const contacts: DealContact[] = arr(o.contacts).map(c => {
    const r = obj(c);
    return {
      id: str(r.id), firstName: str(r.firstName), lastName: strOrNull(r.lastName), email: strOrNull(r.email),
      title: strOrNull(r.title), role: strOrNull(r.role),
    };
  });
  return {
    revision: strOrNull(o.revision),
    id: str(o.id), name: str(o.name), stage: stage(o.stage), amount: money(o.amountCents, o.currency),
    company: ref(o.company), owner: user(o.owner), expectedCloseDate: strOrNull(o.expectedCloseDate),
    closedAt: strOrNull(o.closedAt), createdAt: str(o.createdAt), archivedAt: strOrNull(o.archivedAt),
    fields: fieldList(o.fields), description: strOrNull(o.description), closedReason: strOrNull(o.closedReason),
    stageChangedAt: str(o.stageChangedAt),
    contacts: contacts.slice(0, NESTED_LIMIT), contactsTruncated: contacts.length > NESTED_LIMIT,
  };
}

const ENTITIES: Record<CrmEntity, string> = { company: "COMPANY", contact: "CONTACT", deal: "DEAL" };
const FIELD_TYPES = new Set(["TEXT", "LONG_TEXT", "NUMBER", "DATE", "CHECKBOX", "SELECT", "URL", "EMAIL", "PHONE", "USER"]);

export async function listFields(crm: Crm, entity?: CrmEntity): Promise<CrmField[]> {
  if (entity !== undefined && !(entity in ENTITIES)) {
    throw new InferCrmError("INVALID_REQUEST", "entity must be company, contact or deal.");
  }
  const entities = entity ? [entity] : (Object.keys(ENTITIES) as CrmEntity[]);
  const lists = await Promise.all(entities.map(async e =>
    arr(await call(crm.fetcher, crm.delegation, "GET", `/fields?entity=${ENTITIES[e]}`)).map(obj)
      .filter(f => f.archived !== true)
      .map((f): CrmField => {
        const type = str(f.type);
        if (!FIELD_TYPES.has(type)) throw unexpected();
        return {
          entity: e, key: str(f.key), label: str(f.label), type: type as CrmField["type"], required: bool(f.required),
          options: arr(f.options).map(obj).toSorted((a, b) => num(a.position) - num(b.position)).map(option => str(option.label)),
          description: strOrNull(f.agentBrief),
        };
      })));
  return lists.flat();
}

export async function listPipelines(crm: Crm): Promise<CrmPipeline[]> {
  return arr(await call(crm.fetcher, crm.delegation, "GET", "/pipelines")).map(obj)
    .filter(p => p.archivedAt === null || p.archivedAt === undefined)
    .toSorted((a, b) => num(a.position) - num(b.position))
    .map(p => ({
      id: str(p.id), name: str(p.name),
      stages: arr(p.stages).map(obj).filter(s => s.archivedAt === null || s.archivedAt === undefined)
        .toSorted((a, b) => num(a.position) - num(b.position))
        .map(s => ({ id: str(s.id), name: str(s.name), outcome: outcome(s.outcome) })),
    }));
}
