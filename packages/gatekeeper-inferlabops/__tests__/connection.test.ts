// FAC-235's acceptance suite: the InferLab operations connection against a fake InferOps, faked at
// `fetch` (mock mode: no network, no real provider). Each person's token decides what the fake
// answers, live, as InferOps' own grants would.
import { env, evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/worker.js";
import { inferlabMcpEndpoint, parseInferlabMcpResource } from "../src/mcp-resource.js";
import { mcpToolSubresource } from "../src/mcp.js";
import { parseReported } from "../src/worker.js";
import { NO_SPACE_CONNECTION } from "../src/space-access.js";
import { visibleName } from "../src/label.js";
import { ATTENTION_LABEL_CASES } from "./attention-label-cases.js";
import {
  GATEKEEPER_PATH, ISSUER_PATTERN, NOT_CONFIGURED, OPERATIONS_CALLBACK_PATH, inferLabTarget, readConfig, readDestinations,
  receivesEventsFor,
} from "../src/config.js";
import { apiRequest, exchangeCode, logout, refreshGrant } from "../src/inferops-api.js";
import {
  BUSINESS_EVENT_KINDS, CONTRACT_PATTERNS, MAX_EVENT_BYTES, PROJECT_HOOK_TYPES, TOLERANCE_SECONDS, isCommittedEvent,
  isCommittedEventV2, isCommittedEventV3, BUSINESS_EVENT_KINDS_V3, parseEnvelope, workspaceNotInSpace, delivers,
  type EventRegistration, type StoredEvent,
} from "../src/events.js";
import committedEventSchema from "../../../scripts/inferlab-contracts/schemas/inferlab.committed-event.v1.schema.json";
import committedEventFixtures from "../../../scripts/inferlab-contracts/fixtures/inferlab.committed-event.v1.json";
import committedEventV2Schema from "../../../scripts/inferlab-contracts/schemas/inferlab.committed-event.v2.schema.json";
import committedEventV2Fixtures from "../../../scripts/inferlab-contracts/fixtures/inferlab.committed-event.v2.json";
import committedEventV3Fixtures from "../../../scripts/inferlab-contracts/fixtures/inferlab.committed-event.v3.json";
import { ISSUER_PATTERN as SIGN_IN_ISSUER_PATTERN } from "../../gatekeeper-inferlab/src/config.js";

// Vite's static `import.meta.glob` (the FAC-296 source guard), which this package's worker types don't declare.
declare global {
  interface ImportMeta {
    glob(pattern: string, options: { query: "?raw"; import: "default"; eager: true }): Record<string, string>;
  }
}

const ORIGIN = "http://localhost:23380";
const BASE = `http://localhost:8787${GATEKEEPER_PATH}`;
const COMPANY = "00000000-0000-4000-8000-000000000001";
const OTHER_COMPANY = "00000000-0000-4000-8000-0000000000f2";
const WS = "00000000-0000-4000-8000-000000000011";
const PROJECT = "00000000-0000-4000-8000-00000000a201";
const OTHER_PROJECT = "00000000-0000-4000-8000-00000000a202";
const LOC = "00000000-0000-4000-8000-00000000a211";
const LOC_ELSEWHERE = "00000000-0000-4000-8000-00000000a212";
const ADDRESS = `inferops://acme.operations/project/project/${PROJECT}`;
const EVENT = "00000000-0000-4000-8000-0000000000e1";
/** A second workspace only the owner holds, with a Location of its own. */
const WS2 = "00000000-0000-4000-8000-000000000021";
const LOC2 = "00000000-0000-4000-8000-00000000a231";
/** A work item and an invoice of PROJECT, and a CRM deal (FAC-408's business events). */
const ISSUE = "00000000-0000-4000-8000-00000000a241";
const INVOICE = "00000000-0000-4000-8000-00000000a251";
const DEAL = "00000000-0000-4000-8000-00000000a261";
const GATE_RECORD = "00000000-0000-4000-8000-00000000a271";

type Who = "owner" | "observer" | "nomember" | "other";
const PRINCIPAL: Record<Who, string> = {
  owner: "00000000-0000-4000-8000-000000000103",
  observer: "00000000-0000-4000-8000-000000000104",
  nomember: "00000000-0000-4000-8000-00000000a221",
  other: "00000000-0000-4000-8000-00000000a233",
};

// ── The fake InferOps ──────────────────────────────────────────────────────────────────────────
type Seen = { method: string; path: string; headers: Record<string, string>; body: unknown };
let seen: Seen[] = [];
/** Access tokens alive now, by token. */
let tokens = new Map<string, Who>();
/** Refresh tokens alive now. */
let refreshes = new Map<string, Who>();
/** People whose InferOps grant was revoked since connecting. */
let grantRevoked = new Set<Who>();
/** The event of the one open approval request InferOps lists for the owner, if any (FAC-409 round 1). */
let approvalRequestEvent: string | null = null;
let malformedNextReview = false;
let recordedDecision: unknown = null;
const committedReviews = new Map<string, unknown>();
let reviewStatus: "none" | "requested" = "none";
let revision = 3;
let minted = 0;
/** An answer the fake gives instead of a normal one, for outage tests. */
let outage = false;
/** Idempotency keys InferOps has committed, with the request each was for. */
let usedKeys = new Map<string, string>();
/** Fail the next review request with a 503, after nothing was committed. */
let failNextReview = false;
/** Who asked the resolver for what, and whether it refuses everything. */
let resolveCalls: { who: Who | null; address: string }[] = [];
let resolveRefused = false;
/** Make `/auth/logout` fail. */
let logoutFails = false;
/** The next company-wide exchange names another company (InferOps refuses this itself; the gatekeeper checks again). */
let tokenOtherCompany = false;
/** The next token answer opens a session but omits the user (FAC-408): an incomplete response. */
let tokenIncomplete = false;
/** A company id `/auth/company` answers instead of the person's own. */
let companyAnswer: string | null = null;
/** Set: /auth/company answers 503, as an InferOps outage would. */
let companyDown = false;
let mcpRevoked = false;
let mcpWrites = 0;
/** FAC-413: InferOps' tools/list facts are left out (an InferOps from before them). */
let mcpNoMeta = false;
/** FAC-413: the MCP server answers 503. */
let mcpOutage = false;
/**
 * FAC-413: what InferOps lists, per person, with its `_meta` facts. `widget_search` is an InferOps
 * tool that needs a knowledge permission, so InferOps says it is lens-scoped. The observer can't
 * call `issue_update`.
 */
type FakeTool = {
  name: string; product: "inferops" | "infermind"; lensScoped: boolean; who: Who[];
  /** Round 1: InferOps' `resultDependsOnlyOnDeclaredPermission`; `undefined` leaves it out. */
  bounded?: boolean; readOnly?: boolean;
};
const MCP_TOOLS: FakeTool[] = [
  { name: "read_wiki", product: "infermind", lensScoped: true, bounded: false, readOnly: true, who: ["owner", "observer"] },
  { name: "write_section", product: "infermind", lensScoped: true, bounded: false, who: ["owner"] },
  { name: "issue_list", product: "inferops", lensScoped: false, bounded: true, readOnly: true, who: ["owner", "observer"] },
  { name: "project_read", product: "inferops", lensScoped: false, bounded: true, readOnly: true, who: ["owner", "observer"] },
  // InferOps leaves project_list out of its reviewed list (in a company's own database it reads
  // with the caller's whole permission set), so it states false and a binding naming it is owner-only.
  // The facts here mirror InferOps' RESULT_BOUNDED_TOOLS (app/ts/inferlab-mcp/src/tool-meta.ts);
  // a change to that list is reviewed there, and these fixtures follow it.
  { name: "project_list", product: "inferops", lensScoped: false, bounded: false, readOnly: true, who: ["owner", "observer"] },
  { name: "issue_update", product: "inferops", lensScoped: false, bounded: false, who: ["owner"] },
  { name: "widget_search", product: "inferops", lensScoped: true, bounded: false, readOnly: true, who: ["owner", "observer"] },
  // Round 1's probe: listed by a collaborator who can't read invoices or issues, and shaped by them.
  { name: "crm_customer_get", product: "inferops", lensScoped: false, bounded: false, readOnly: true, who: ["owner", "observer"] },
  // A tool from an InferOps that doesn't say yet.
  { name: "fresh_tool", product: "inferops", lensScoped: false, readOnly: true, who: ["owner", "observer"] },
  // A write InferOps (wrongly) called bounded: still never shared.
  { name: "issue_close", product: "inferops", lensScoped: false, bounded: true, who: ["owner", "observer"] },
  // Facts that contradict each other: InferOS never trusts "bounded" alone.
  { name: "lens_bounded", product: "inferops", lensScoped: true, bounded: true, readOnly: true, who: ["owner", "observer"] },
  { name: "mind_bounded", product: "infermind", lensScoped: false, bounded: true, readOnly: true, who: ["owner", "observer"] },
];
/** Changes to the committed event the fake answers, for mismatch tests (`null`: malformed). */
let eventEdit: Record<string, unknown> | null = {};
/** The v2 events InferOps answers at `GET /dispatch/events/:id` (FAC-408), by id; all in WS. */
let busEvents = new Map<string, Record<string, unknown>>();

/** The app the discovery editor tests edit, and the Workshop's native source instance. */
const APP = `${"a".repeat(64)}.7`;
const SOURCE = "00000000-0000-4000-8000-0000000000aa";

/**
 * The discovery owner (FAC-479), as InferOps answers it: only the owner, in WS, with a live grant.
 * Everyone else gets the 404 InferOps gives for a Space they can't edit discovery in.
 */
function discoveryAnswer(method: string, path: string, query: URLSearchParams, who: Who,
                         headers: Record<string, string>): Response {
  if (who !== "owner" || headers["x-space-id"] !== WS || grantRevoked.has(who) || query.get("owner") !== "native") {
    return Response.json({ error: { code: "NOT_FOUND" } }, { status: 404 });
  }
  // The editor's management reads (lane D, FAC-482): a preview of the app, which has no entry yet.
  if (method === "GET" && path === "/knowledge/discovery-target-management" && query.get("gadgetIds") === APP) {
    const scope = { environment: "local", branch: null };
    return Response.json({ management: {
      target: { source: "inferos", object_key: APP, target: { kind: "app", key: "root", parameters: {} } },
      current_binding: { source_instance: SOURCE, container_key: APP.split(".")[0], object_key: APP, target_key: "root",
        binding_version: 1, source_revision: "source", audience: "native", native_ref: null },
      source: { label: "InferOS app", target_label: "App", owner_label: null },
      space: { id: WS, label: "Operations" }, scope, audience_summary: "Current sharing and Space access",
      capabilities: { edit: true, publish: true, remove: true }, procedures: [],
    } });
  }
  if (method === "GET" && path === "/knowledge/discovery-management" && query.get("gadgetIds") === APP)
    return Response.json({ entries: [], next_cursor: null });
  return Response.json({ error: { code: "NOT_FOUND" } }, { status: 404 });
}

const jwt = (exp: number) => `h.${btoa(JSON.stringify({ exp })).replace(/=+$/, "")}.s`;

function mint(who: Who): { token: string; refreshToken: string } {
  const n = ++minted;
  const token = `${jwt(Math.floor(Date.now() / 1000) + 900)}.${who}.${n}`;
  const refreshToken = `iexr_${who}_${n}`;
  tokens.set(token, who);
  refreshes.set(refreshToken, who);
  return { token, refreshToken };
}

const ref = (kind: string, id: string) => ({ v: 1, tenantId: COMPANY, kind, id });
const location = (id: string, project: string) => ({
  v: 1, ref: ref("project/location", id), project: ref("project/project", project),
  name: id === LOC ? "Main yard" : "Elsewhere", review: { status: reviewStatus }, revision: String(revision),
});
const reads = (who: Who) => who === "owner" || who === "observer";

function answer(method: string, path: string, query: URLSearchParams, who: Who | null,
                headers: Record<string, string>, body: unknown): Response {
  if (outage && /^\/(project|resources|dispatch|invoices)\//.test(path)) return new Response("down", { status: 503 });
  if (path === "/auth/token") {
    const code = (body as { code?: string }).code ?? "";
    const person = code.replace(/^code-/, "") as Who;
    if (person === "other") return Response.json({ error: "company_not_this_deployment" }, { status: 403 });
    const t = mint(person);
    const elsewhere = tokenOtherCompany;
    tokenOtherCompany = false;
    if (tokenIncomplete) {
      tokenIncomplete = false;
      return Response.json({ ...t });
    }
    return Response.json({ ...t, user: { id: PRINCIPAL[person], tenantId: elsewhere ? OTHER_COMPANY : COMPANY } });
  }
  if (path === "/auth/refresh") {
    const rt = (body as { refreshToken?: string }).refreshToken ?? "";
    const person = refreshes.get(rt);
    if (!person) return Response.json({ error: "invalid_grant" }, { status: 401 });
    refreshes.delete(rt);
    return Response.json(mint(person));
  }
  if (path === "/auth/logout" && logoutFails) return new Response("down", { status: 500 });
  if (path === "/auth/logout") {
    const rt = (body as { refreshToken?: string }).refreshToken ?? "";
    const person = refreshes.get(rt);
    refreshes.delete(rt);
    // The session's access tokens stay valid until they expire, as InferOps' do.
    void person;
    return new Response(null, { status: 204 });
  }
  if (!who) return Response.json({ error: { code: "UNAUTHORIZED" } }, { status: 401 });
  if (path.startsWith("/knowledge/discovery-")) return discoveryAnswer(method, path, query, who, headers);
  const member = who !== "nomember";
  if (path === "/auth/company") {
    if (companyDown) return Response.json({ error: { code: "UNAVAILABLE" } }, { status: 503 });
    return Response.json({ tenantId: companyAnswer ?? COMPANY, slug: "acme", principalId: PRINCIPAL[who],
      // The Space the tests bind carries the legacy `infermind` label on purpose: a live grant
      // decides, never the label (inferops ADR 0027, ADR 0028).
      workspaces: member && !mcpRevoked ? [{ workspaceId: WS, workspaceName: "Operations", product: "infermind", role: who === "owner" ? "member" : "viewer" },
        ...(who === "owner" ? [{ workspaceId: WS2, workspaceName: "Field", product: "inferops", role: "member" }] : [])] : [] });
  }
  if (path === "/workspaces") {
    return Response.json([{ id: WS, tenant_id: COMPANY, product: "infermind", name: "Operations", slug: "operations" },
      { id: WS2, tenant_id: COMPANY, product: "inferops", name: "Field", slug: "field" }]);
  }
  const ws = headers["x-workspace-id"];
  const allowed = member && ws === WS && !grantRevoked.has(who) && reads(who);
  if (path === "/mcp") {
    if (mcpOutage) return new Response("down", { status: 503 });
    if (!allowed) return new Response(null, { status: 403 });
    const rpc = body as { id?: string; method: string; params?: { name: string } };
    if (rpc.method.startsWith("notifications/")) return new Response(null, { status: 202 });
    if (method === "DELETE") return new Response(null, { status: 200 });
    const result = rpc.method === "initialize"
      ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "inferlab", version: "test" } }
      : rpc.method === "tools/list"
        ? { tools: MCP_TOOLS.filter(tool => tool.who.includes(who)).map(tool => ({
          name: tool.name, inputSchema: { type: "object" },
          ...(tool.readOnly ? { annotations: { readOnlyHint: true } } : {}),
          ...(mcpNoMeta ? {} : { _meta: { "inferlab.io/product": tool.product, "inferlab.io/lensScoped": tool.lensScoped,
            ...(tool.bounded === undefined ? {} : { "inferlab.io/resultDependsOnlyOnDeclaredPermission": tool.bounded }) } }),
        })) }
        : { content: [{ type: "text", text: rpc.params?.name === "write_section" ? `write ${++mcpWrites}` : "wiki" }] };
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result });
  }
  if (path === "/auth/permissions") {
    if (!member || ws !== WS || grantRevoked.has(who)) return Response.json({ error: { code: "FORBIDDEN" } }, { status: 403 });
    const permission = query.get("permissions") ?? "";
    const has = permission === "location:read" || (permission === "location:write" && who === "owner");
    return Response.json({ workspaceId: WS, role: "x", assumed: false, primaryRole: null, roleAllows: [], roleDenies: [],
      deniedPermissions: [], decisions: [{ permission, allowed: has, reason: has ? "role-allow" : "no-allow" }] });
  }
  if (grantRevoked.has(who)) return Response.json({ error: { code: "FORBIDDEN" } }, { status: 403 });
  if (path.startsWith("/dispatch/events/") && method === "GET") {
    const event = busEvents.get(path.slice("/dispatch/events/".length));
    return allowed && event ? Response.json(event) : Response.json({ error: { code: "NOT_FOUND" } }, { status: 404 });
  }
  if (path === `/project/issues/${ISSUE}` && method === "GET") {
    return allowed ? Response.json({ id: ISSUE, identifier: "PROOF-12", title: "Wire the panel", projectId: PROJECT })
      : Response.json({ error: { code: "NOT_FOUND" } }, { status: 404 });
  }
  if (path === `/project/gate-records/${GATE_RECORD}` && method === "GET") {
    return allowed ? Response.json({ record: { gateId: "00000000-0000-4000-8000-00000000a272", gateName: "Owner sign-off",
      kind: "approval", projectId: PROJECT, issueId: ISSUE, status: "waiting", failure: "Needs approval",
      approvalRequestedAt: "2026-12-06T16:00:00.000Z", approvalRequestedBy: null, approvedAt: null, approvedBy: null,
      approvedRole: null },
      // FAC-409 round 1: InferOps decides who may give the approval; here, only the owner.
      viewer: { mayApprove: who === "owner" } })
      : Response.json({ error: { code: "NOT_FOUND" } }, { status: 404 });
  }
  if (path === "/project/gate-approval-requests" && method === "GET") {
    if (!allowed) return Response.json({ error: { code: "FORBIDDEN" } }, { status: 403 });
    return Response.json({ requests: who === "owner" && approvalRequestEvent ? [{ recordId: GATE_RECORD,
      gateId: "00000000-0000-4000-8000-00000000a272", gateName: "Owner sign-off", projectId: PROJECT, issueId: ISSUE,
      requestedAt: "2026-12-06T16:00:00.000Z", eventId: approvalRequestEvent }] : [] });
  }
  if (path === `/invoices/${INVOICE}` && method === "GET") {
    return allowed ? Response.json({ id: INVOICE, invoiceNumber: "1042", customerName: "Acme" })
      : Response.json({ error: { code: "NOT_FOUND" } }, { status: 404 });
  }
  if (path === `/project/projects/${PROJECT}` && method === "GET") {
    return allowed ? Response.json({ v: 1, ref: ref("project/project", PROJECT), key: "PROOF", name: "Proof", revision: "7" })
      : Response.json({ error: { code: "NOT_FOUND" } }, { status: 404 });
  }
  if (path === "/project/locations" && method === "GET") {
    if (!allowed || query.get("project") !== PROJECT) return Response.json({ error: { code: "NOT_FOUND" } }, { status: 404 });
    // The fake also slips in another Project's Location, which the gatekeeper must drop.
    return Response.json({ v: 1, items: [location(LOC, PROJECT), location(LOC_ELSEWHERE, OTHER_PROJECT)] });
  }
  if (path === `/project/locations/${LOC}/review-decision` && method === "GET") {
    return allowed ? Response.json({ decision: recordedDecision }) : Response.json({ error: { code: "NOT_FOUND" } }, { status: 404 });
  }
  if (path === `/project/locations/${LOC}` && method === "GET") {
    return allowed ? Response.json(location(LOC, PROJECT)) : Response.json({ error: { code: "NOT_FOUND" } }, { status: 404 });
  }
  if (path === `/project/locations/${LOC_ELSEWHERE}` && method === "GET") {
    return allowed ? Response.json(location(LOC_ELSEWHERE, OTHER_PROJECT)) : Response.json({ error: { code: "NOT_FOUND" } }, { status: 404 });
  }
  if (path === `/project/locations/${LOC2}` && method === "GET") {
    return who === "owner" && ws === WS2 && !grantRevoked.has(who)
      ? Response.json({ ...location(LOC2, PROJECT), name: "Field depot" })
      : Response.json({ error: { code: "NOT_FOUND" } }, { status: 404 });
  }
  if (path === "/resources/resolve/v2" && method === "GET") {
    const address = query.get("address") ?? "";
    resolveCalls.push({ who, address });
    if (!allowed || resolveRefused || address !== `inferops://acme.operations/project/issue/${ISSUE}` || query.get("destination") !== "page")
      return Response.json({ error: { code: "NOT_FOUND" } }, { status: 404 });
    return Response.json({
      v: 2, destination: "page", href: `https://work.example.test/r?${new URLSearchParams({ ref: address })}`,
      descriptor: {
        v: 2, ref: { v: 2, tenantId: COMPANY, kind: "project/issue", id: ISSUE },
        label: "Wire the panel", revision: "8", destinations: ["page"],
      },
    });
  }
  if (path === "/resources/resolve" && method === "GET") {
    resolveCalls.push({ who, address: query.get("address") ?? "" });
    if (resolveRefused) return Response.json({ error: { code: "NOT_FOUND" } }, { status: 404 });
    if (query.get("address") === `inferops://acme.operations/project/project/${PROJECT}`) {
      return reads(who) && member && query.get("destination") === "page"
        ? Response.json({ v: 1, href: `https://work.example.test/r/project/project/${PROJECT}` })
        : Response.json({ error: { code: "NOT_FOUND" } }, { status: 404 });
    }
    const m = /^inferops:\/\/acme\.([a-z]+)\/project\/location\/([0-9a-f-]+)$/.exec(query.get("address") ?? "");
    const ok = m && query.get("destination") === "page" && (
      (m[1] === "operations" && m[2] === LOC && reads(who) && member) ||
      (m[1] === "field" && m[2] === LOC2 && who === "owner"));
    return ok ? Response.json({ v: 1, href: `https://work.example.test/r/project/location/${m![2]}` })
      : Response.json({ error: { code: "NOT_FOUND" } }, { status: 404 });
  }
  if (path === `/project/locations/${LOC}/events/${EVENT}` && method === "GET") {
    if (!allowed) return Response.json({ error: { code: "NOT_FOUND" } }, { status: 404 });
    if (eventEdit === null) return Response.json({ v: 1, eventId: EVENT });
    return Response.json({
      v: 1, eventId: EVENT, type: "project.location.review_requested", occurredAt: "2026-11-14T20:00:00.000Z",
      tenantId: COMPANY, workspaceId: WS, resource: ref("project/location", LOC), resourceRevision: "4",
      actor: { type: "user", subject: { issuer: ORIGIN, subject: PRINCIPAL.owner } }, causationKey: "k_test0001",
      ...eventEdit,
    });
  }
  if (path === `/project/locations/${LOC}/review-request` && method === "POST") {
    if (!allowed) return Response.json({ error: { code: "NOT_FOUND" } }, { status: 404 });
    if (who !== "owner") return Response.json({ error: { code: "FORBIDDEN" } }, { status: 403 });
    if (failNextReview) {
      failNextReview = false;
      return new Response("down", { status: 503 });
    }
    // InferOps' idempotency: the same key for the same request replays; for another, it refuses.
    const key = headers["x-idempotency-key"] ?? "";
    const request = `${LOC}@${(body as { expectedRevision?: string }).expectedRevision}`;
    const prior = usedKeys.get(key);
    if (prior === request) return Response.json(committedReviews.get(key));
    if (prior !== undefined) return Response.json({ error: { code: "IDEMPOTENCY_CONFLICT" } }, { status: 409 });
    if ((body as { expectedRevision?: string }).expectedRevision !== String(revision)) {
      return Response.json({ error: { code: "STALE_REVISION" } }, { status: 409 });
    }
    usedKeys.set(key, request);
    reviewStatus = "requested";
    revision += 1;
    const receipt = { v: 1, status: "committed", operation: "location.review.request", idempotencyKey: key,
      at: "2026-11-29T20:00:00.000Z", resource: ref("project/location", LOC), revision: String(revision), eventId: EVENT };
    committedReviews.set(key, receipt);
    if (malformedNextReview) { malformedNextReview = false; return Response.json({ status: "committed" }); }
    return Response.json(receipt);
  }
  return Response.json({ error: { code: "NOT_FOUND" } }, { status: 404 });
}

// ── The fake InferOps' Space connection (FAC-408 D-13, inferops ADR 0047) ──────────────────────
type SpaceCode = { who: Who; challenge: string; redirectUri: string; state: string; spaceId: string; used: boolean };
/** Codes InferLab's Connected apps issued when the person confirmed, by code. */
let spaceCodes = new Map<string, SpaceCode>();
/** Each connection: whose, which Space, and whether it was revoked in Settings. */
let spaceConnections = new Map<string, { who: Who; spaceId: string; revoked: boolean }>();
let spaceTokens = new Map<string, string>();
let spaceRefreshes = new Map<string, string>();
const SPACE_READS = [/^\/metrics\/business-summary$/, /^\/invoices$/, /^\/invoices\/[0-9a-f-]{36}$/,
  /^\/crm\/deals\/[A-Za-z0-9_-]{1,128}$/, /^\/dispatch\/events\/[0-9a-f-]{36}$/];
/** A CRM deal whose id is a CRM id, not a UUID (inferops `CrmIdSchema` is case-sensitive). */
const CRM_DEAL = "Deal_123";
/** A CRM id that happens to look like a UUID, in capitals: still a CRM id, so never lowercased. */
const CRM_UUIDISH_DEAL = "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA";
/** How the next exchanged Space token's claims are bent, to test what the gatekeeper accepts. */
let spaceClaimsBend: "none" | "no-sub" | "other-connection" | "no-scn" = "none";
/** The next Space exchange answers a connection without its scope version: a malformed response. */
let spaceNoScopeVersion = false;
/** Refuse (403) a Space connection's invoice and deal reads only; its event reads still pass. */
let refuseSpaceResource = false;
/** Answer the Space connection's next read 401, so the gatekeeper refreshes. */
let spaceUnauthorizedOnce = false;
/** When set, a Space refresh rotates the tokens, then waits on this before answering. */
let holdSpaceRefresh: Promise<void> | null = null;
/** InferLab doesn't confirm ending a Space connection (an outage at sign-out). */
let spaceSignOutFails = false;
/** Calls held until released: the next call whose `METHOD path` starts with a key waits for its release. */
let holds: [string, Promise<void>][] = [];
function holdNext(key: string): () => void {
  let release!: () => void;
  holds.push([key, new Promise<void>(r => { release = r; })]);
  return release;
}
/** Waits, a little at a time, until `ready` holds (or gives up, and the caller's expectation says so). */
async function until(ready: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !ready(); i++) await new Promise(r => setTimeout(r, 5));
}

/** A space_connection token as InferOps signs it: `sub` the person, `scn` the connection and Space. */
function spaceJwt(connectionId: string, bend: typeof spaceClaimsBend = "none"): string {
  const c = spaceConnections.get(connectionId)!;
  const claims: Record<string, unknown> = { exp: Math.floor(Date.now() / 1000) + 900,
    sub: PRINCIPAL[c.who], scn: { id: connectionId, ws: c.spaceId } };
  if (bend === "no-sub") delete claims.sub;
  if (bend === "other-connection") claims.scn = { id: crypto.randomUUID(), ws: c.spaceId };
  if (bend === "no-scn") delete claims.scn;
  return `h.${btoa(JSON.stringify(claims)).replace(/=+$/, "")}.s`;
}

function mintSpace(connectionId: string, bend: typeof spaceClaimsBend = "none"): { token: string; refreshToken: string } {
  const n = ++minted;
  const token = `${spaceJwt(connectionId, bend)}.space.${n}`;
  const refreshToken = `iexr_space_${n}`;
  spaceTokens.set(token, connectionId);
  spaceRefreshes.set(refreshToken, connectionId);
  return { token, refreshToken };
}

async function s256(verifier: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  return btoa(String.fromCharCode(...digest)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** InferOps' answer to a Space connection's call, or null when it isn't one. */
function spaceAnswer(method: string, path: string, bearer: string, headers: Record<string, string>,
                     body: unknown): Response | Promise<Response> | null {
  if (path === "/auth/space-connection/token" && method === "POST") return (async () => {
    const b = body as { clientId: string; code: string; codeVerifier: string; redirectUri: string; state: string };
    const issued = spaceCodes.get(b.code);
    if (!issued || issued.used || b.clientId !== "inferos" || b.redirectUri !== issued.redirectUri
        || b.state !== issued.state || await s256(b.codeVerifier) !== issued.challenge) {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }
    issued.used = true;
    const id = crypto.randomUUID();
    spaceConnections.set(id, { who: issued.who, spaceId: issued.spaceId, revoked: false });
    const bend = spaceClaimsBend;
    spaceClaimsBend = "none";
    const scopeVersion = spaceNoScopeVersion ? undefined : 1;
    spaceNoScopeVersion = false;
    return Response.json({ ...mintSpace(id, bend), connection: { id, tenantId: COMPANY, spaceId: issued.spaceId,
      scopeVersion, reads: [], events: [] } });
  })();
  if (path === "/auth/space-connection/refresh" && method === "POST") {
    const rt = (body as { refreshToken?: string }).refreshToken ?? "";
    const id = spaceRefreshes.get(rt);
    if (!id || spaceConnections.get(id)?.revoked) return Response.json({ error: "invalid_grant" }, { status: 401 });
    spaceRefreshes.delete(rt);
    const rotated = mintSpace(id);
    const held = holdSpaceRefresh;
    return held ? held.then(() => Response.json(rotated)) : Response.json(rotated);
  }
  if (path === "/auth/sign-out" && method === "POST" && spaceSignOutFails
      && ((body as { refreshToken?: string }).refreshToken ?? "").startsWith("iexr_space_")) {
    return Response.json({ error: "unavailable" }, { status: 503 });
  }
  if (path === "/auth/sign-out" && method === "POST") {
    // As InferOps: only the current refresh token ends the session; a retired one answers 204 and ends nothing.
    const id = spaceRefreshes.get((body as { refreshToken?: string }).refreshToken ?? "");
    if (id) spaceConnections.get(id)!.revoked = true;
    return new Response(null, { status: 204 });
  }
  const id = spaceTokens.get(bearer);
  if (id === undefined) return null;
  const connection = spaceConnections.get(id)!;
  const ws = headers["x-workspace-id"];
  // The connection's ceiling: GET only, its own Space, its version's reads, while it is live.
  if (connection.revoked || method !== "GET" || ws !== connection.spaceId || !SPACE_READS.some(r => r.test(path))
      || grantRevoked.has(connection.who)) {
    return Response.json({ error: { code: "SESSION_CEILING", reason: "connection" } }, { status: 403 });
  }
  if (spaceUnauthorizedOnce) {
    spaceUnauthorizedOnce = false;
    return Response.json({ error: { code: "UNAUTHENTICATED" } }, { status: 401 });
  }
  if (refuseSpaceResource && (path.startsWith("/invoices/") || path.startsWith("/crm/deals/"))) {
    return Response.json({ error: { code: "FORBIDDEN" } }, { status: 403 });
  }
  if (path === "/metrics/business-summary") return Response.json({ label: "Acme summary", overdueInvoices: 1 });
  if (path === "/invoices") return Response.json({ invoices: [{ id: INVOICE, invoiceNumber: "1042" }] });
  if (path === `/invoices/${INVOICE}`) return Response.json({ id: INVOICE, invoiceNumber: "1042", status: "overdue" });
  if (path === `/crm/deals/${DEAL}`) return Response.json({ id: DEAL, stageId: "won" });
  if (path === `/crm/deals/${CRM_DEAL}`) return Response.json({ id: CRM_DEAL, stageId: "won" });
  if (path === `/crm/deals/${CRM_UUIDISH_DEAL}`) return Response.json({ id: CRM_UUIDISH_DEAL, stageId: "won" });
  if (path.startsWith("/dispatch/events/")) {
    const event = busEvents.get(path.slice("/dispatch/events/".length));
    return event ? Response.json(event) : Response.json({ error: { code: "NOT_FOUND" } }, { status: 404 });
  }
  return Response.json({ error: { code: "NOT_FOUND" } }, { status: 404 });
}

beforeEach(() => {
  mcpRevoked = false; mcpWrites = 0; mcpNoMeta = false; mcpOutage = false;
  seen = []; tokens = new Map(); refreshes = new Map(); grantRevoked = new Set(); approvalRequestEvent = null;
  malformedNextReview = false; recordedDecision = null; committedReviews.clear();
  reviewStatus = "none"; revision = 3; outage = false; eventEdit = {};
  usedKeys = new Map(); failNextReview = false; logoutFails = false; tokenOtherCompany = false; tokenIncomplete = false; companyAnswer = null; companyDown = false;
  resolveCalls = []; resolveRefused = false; busEvents = new Map();
  spaceCodes = new Map(); spaceTokens = new Map(); spaceRefreshes = new Map(); spaceConnections = new Map(); holds = []; spaceNoScopeVersion = false;
  spaceClaimsBend = "none"; refuseSpaceResource = false; spaceUnauthorizedOnce = false; holdSpaceRefresh = null; spaceSignOutFails = false;
  vi.stubGlobal("fetch", async (input: RequestInfo, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (url.origin !== ORIGIN) throw new Error(`unexpected fetch to ${url.origin}`);
    if (init?.redirect !== "manual") throw new Error("every call must refuse redirects");
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    seen.push({ method: init?.method ?? "GET", path: url.pathname, headers, body });
    const bearer = headers.authorization?.replace(/^Bearer /, "") ?? "";
    const respond = () => spaceAnswer(init?.method ?? "GET", url.pathname, bearer, headers, body)
      ?? answer(init?.method ?? "GET", url.pathname, url.searchParams, tokens.get(bearer) ?? null, headers, body);
    const held = holds.findIndex(([key]) => `${init?.method ?? "GET"} ${url.pathname}`.startsWith(key));
    if (held >= 0) {
      const [[, wait]] = holds.splice(held, 1);
      return wait.then(respond);
    }
    return respond();
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// ── Helpers ────────────────────────────────────────────────────────────────────────────────────
type Env = Parameters<typeof worker.fetch>[1];
const ctx = { exports: { ConnectAttempt: env.CONNECT_ATTEMPT } } as unknown as Parameters<typeof worker.fetch>[2];
const get = (url: string) => worker.fetch(new Request(url, { redirect: "manual" }), env as Env, ctx);
const hooks = () => env.TEST_HOOKS.getByName("hooks");
/** A session call's outcome; the stub's typing loses `unknown`, so it is restated here. */
type Outcome = { value?: any; error?: string };
const call = (key: string, method: string, ...args: unknown[]) =>
  hooks().call(key, method, ...args) as unknown as Promise<Outcome>;
/** What the authority threw (the test worker returns it as `{thrown}`), or "(resolved)". */
const refusalOf = async (answer: Promise<unknown>) => {
  const value = await answer as { thrown?: string } | null;
  return typeof value === "object" && value !== null && "thrown" in value ? value.thrown : "(resolved)";
};
const attention = (method: "approves" | "eligible" | "visible" | "verifyEvent" | "describe" | "open" | "requested" | "holdsSpace" | "spacesOfAddresses", ...args: unknown[]) =>
  hooks().attention(method, ...args) as unknown as Promise<any>;

let counter = 0;
/** Every attempt label made for each person, across the suite (storage outlives a test). */
const made: Record<Who, string[]> = { owner: [], observer: [], nomember: [], other: [] };
/**
 * Revokes every connection `who` made earlier in the suite, so the next connect is their only one:
 * the subject index keeps every live connection, and a test about a person's last connection needs
 * it to be the last.
 */
async function withoutEarlierConnections(who: Who): Promise<void> {
  for (const label of made[who].splice(0)) await hooks().revoke(label).catch(() => undefined);
}
/** Connects `who` end to end through the browser legs; returns the attempt label. */
async function connect(who: Who): Promise<{ label: string; page: Response; authorize: URL }> {
  const attemptId = env.CONNECT_ATTEMPT.newUniqueId().toString();
  const nonce = (++counter).toString(16).padStart(64, "b");
  const label = `${who}-${counter}`;
  made[who].push(label);
  await hooks().startAttempt(attemptId, nonce, label);
  const first = await get(`${BASE}/${attemptId}/${nonce}`);
  expect(first.status).toBe(302);
  const authorize = new URL(first.headers.get("location")!);
  const state = authorize.searchParams.get("state")!;
  const page = await get(`${BASE}/oauth?code=code-${who}&state=${encodeURIComponent(state)}`);
  return { label, page, authorize };
}

const projectId = (id = PROJECT) => `tenant/${COMPANY}/workspace/${WS}/project/${id}`;
const locationId = (id = LOC) => `tenant/${COMPANY}/workspace/${WS}/location/${id}`;

// ── Configuration ──────────────────────────────────────────────────────────────────────────────
describe("configuration", () => {
  it("uses the InferLab contract's issuer rule, exactly as sign-in does", () => {
    expect(ISSUER_PATTERN.source).toBe(SIGN_IN_ISSUER_PATTERN.source);
  });

  it("fails closed on every missing or malformed setting", () => {
    const ok = { INFERLAB_AUTH_ORIGIN: ORIGIN, INFEROPS_COMPANY: COMPANY, BASE_URL: BASE };
    expect(readConfig(ok)).toEqual({ origin: ORIGIN, tenantId: COMPANY, baseUrl: BASE, authorizeOrigin: null });
    expect(readConfig({ ...ok, INFERLAB_AUTH_ORIGIN: "http://evil.example" })).toEqual({ off: NOT_CONFIGURED.origin });
    expect(readConfig({ ...ok, INFEROPS_COMPANY: "acme" })).toEqual({ off: NOT_CONFIGURED.company });
    expect(readConfig({ ...ok, BASE_URL: "http://localhost:8787/gatekeeper/inferlab" })).toEqual({ off: NOT_CONFIGURED.baseUrl });
    expect(OPERATIONS_CALLBACK_PATH).toBe("/gatekeeper/inferlabops/oauth");
    // FAC-435: the operations secret is optional; set, it must be 32 to 512 characters with no
    // surrounding whitespace (InferOps' rule too), never trimmed. Anything else turns it off.
    expect(readConfig({ ...ok, INFERLAB_OPERATIONS_SECRET: "" })).not.toHaveProperty("operationsSecret");
    for (const secret of ["s".repeat(32), "s".repeat(512), `${"s".repeat(16)} ${"s".repeat(16)}`]) {
      expect(readConfig({ ...ok, INFERLAB_OPERATIONS_SECRET: secret })).toMatchObject({ operationsSecret: secret });
    }
    for (const secret of ["s".repeat(31), "s".repeat(513), ` ${"s".repeat(32)}`, `${"s".repeat(32)}\n`]) {
      expect(readConfig({ ...ok, INFERLAB_OPERATIONS_SECRET: secret })).toEqual({ off: NOT_CONFIGURED.operationsSecret });
    }
  });
});

// ── Connecting: explicit, separate from sign-in, company-bound ─────────────────────────────────
// ── Callback tampering (FAC-235 live QA): only the exact state of a live attempt completes ──────
describe("callback state tampering", () => {
  /** An attempt sent to InferLab but not yet returned: its genuine state, and the parts of it. */
  async function begun(who: Who) {
    const attemptId = env.CONNECT_ATTEMPT.newUniqueId().toString();
    const nonce = (++counter).toString(16).padStart(64, "c");
    const label = `${who}-${counter}`;
    await hooks().startAttempt(attemptId, nonce, label);
    const first = await get(`${BASE}/${attemptId}/${nonce}`);
    expect(first.status).toBe(302);
    const state = new URL(first.headers.get("location")!).searchParams.get("state")!;
    const [id, oauthNonce] = state.split(".") as [string, string];
    return { label, state, id, oauthNonce };
  }
  const callback = (state: string, who: Who = "owner") =>
    get(`${BASE}/oauth?code=code-${who}&state=${encodeURIComponent(state)}`);
  const flip = (hex: string, at: number) =>
    hex.slice(0, at) + (hex[at] === "0" ? "1" : "0") + hex.slice(at + 1);
  const exchanges = () => seen.filter(s => s.path === "/auth/token").length;

  it("refuses every altered state with the invalid-link page, exchanges no code and connects no one", async () => {
    const a = await begun("owner");
    const other = await begun("owner");
    const fresh = env.CONNECT_ATTEMPT.newUniqueId().toString();
    const tampered: [string, string][] = [
      ["one nonce digit changed", `${a.id}.${flip(a.oauthNonce, 10)}`],
      ["the nonce's case changed", `${a.id}.${a.oauthNonce.toUpperCase()}`],
      ["one attempt-id digit changed", `${flip(a.id, 5)}.${a.oauthNonce}`],
      ["another live attempt's id", `${other.id}.${a.oauthNonce}`],
      ["an unused but valid attempt id", `${fresh}.${a.oauthNonce}`],
      ["another live attempt's nonce", `${a.id}.${other.oauthNonce}`],
      ["the parts swapped", `${a.oauthNonce}.${a.id}`],
      ["an extra segment", `${a.state}.00`],
      ["no nonce", `${a.id}.`],
      ["no attempt id", `.${a.oauthNonce}`],
      ["empty", ""],
      ["the nonce truncated", `${a.id}.${a.oauthNonce.slice(0, 63)}`],
      ["the nonce padded", `${a.id}.${a.oauthNonce}0`],
    ];
    for (const [name, state] of tampered) {
      const res = await callback(state);
      expect(res.status, name).toBe(400);
      expect(await res.text(), name).toContain("link");
    }
    expect(exchanges()).toBe(0);
    expect(await hooks().received(a.label)).toBeNull();
    expect(await hooks().received(other.label)).toBeNull();

    // Nothing tampered burned the real attempts: each genuine state still completes, once.
    expect((await callback(a.state)).status).toBe(200);
    expect(await hooks().received(a.label)).not.toBeNull();
    expect((await callback(other.state)).status).toBe(200);
    expect(await hooks().received(other.label)).not.toBeNull();
    expect(exchanges()).toBe(2);
    // A replay of a spent state is refused like any other.
    expect((await callback(a.state)).status).toBe(400);
    expect(exchanges()).toBe(2);
  });
});

describe("connecting", () => {
  it("is never a sign-in: a connect asking for auth scopes is refused", async () => {
    expect(await hooks().vendorConnect("auth")).toMatch(/doesn't sign you in/);
    expect(await hooks().vendorConnect("full")).toBe("started");
  });

  it("authorizes the inferos client with PKCE at its own exact callback, account chooser kept", async () => {
    const { authorize, page, label } = await connect("owner");
    expect(authorize.origin + authorize.pathname).toBe(`${ORIGIN}/authorize`);
    expect(authorize.searchParams.get("client_id")).toBe("inferos");
    expect(authorize.searchParams.get("redirect_uri")).toBe(`${BASE}/oauth`);
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorize.searchParams.get("prompt")).toBe("select_account");
    expect(page.status).toBe(200);
    expect(JSON.parse((await hooks().received(label))!)).toEqual({ issuer: ORIGIN, subject: PRINCIPAL.owner });
    // FAC-435: the code exchange carries the operations secret, so InferOps opens an operations
    // connection that no sign-out ends. It goes in the exchange's body only.
    const exchange = seen.find(s => s.path === "/auth/token")!;
    expect(exchange.body).toMatchObject({
      clientId: "inferos", redirectUri: `${BASE}/oauth`, clientSecret: "test-operations-secret-0123456789abcdef",
    });
    for (const s of seen.filter(s => s.path !== "/auth/token")) {
      expect(JSON.stringify(s.body ?? null)).not.toContain("test-operations-secret");
    }
    // The tokens are kept (no logout), and no token ever travels in a URL.
    expect(seen.filter(s => s.path === "/auth/logout")).toHaveLength(0);
    for (const s of seen) expect(s.path).not.toMatch(/iexr_|\.s\./);
  });

  it("refuses another company's session, in the person's words, and keeps nothing", async () => {
    const { page, label } = await connect("other");
    expect(page.status).toBe(502);
    expect(await page.text()).toMatch(/belongs to another company/);
    expect(await hooks().received(label)).toBeNull();
  });

  it("an incomplete token answer is refused, and the session it opened is ended, not dropped (FAC-408)", async () => {
    for (const fails of [false, true]) {
      logoutFails = fails;
      tokenIncomplete = true;
      const before = seen.filter(r => r.path === "/auth/logout").length;
      const { page, label } = await connect("owner");
      expect(page.status).toBe(502);
      const text = await page.text();
      expect(text).toMatch(/incomplete response/);
      expect(/confirm ending the session it opened/.test(text), `logout fails: ${fails}`).toBe(fails);
      // The refresh token InferLab issued is the one sent to end the session.
      const ends = seen.filter(r => r.path === "/auth/logout").slice(before);
      expect(ends).toHaveLength(1);
      expect((ends[0]!.body as { refreshToken?: string }).refreshToken).toMatch(/^iexr_owner_\d+$/);
      expect(await hooks().received(label)).toBeNull();
    }
  });

  it("ends a session naming another company, and says so when InferLab doesn't confirm ending it", async () => {
    for (const fails of [false, true]) {
      logoutFails = fails;
      tokenOtherCompany = true;
      const { page, label } = await connect("owner");
      expect(page.status).toBe(502);
      const text = await page.text();
      expect(text).toMatch(/belongs to another company/);
      expect(/confirm ending the session it opened/.test(text), `logout fails: ${fails}`).toBe(fails);
      expect(seen.filter(r => r.path === "/auth/logout")).toHaveLength(fails ? 2 : 1);
      expect(await hooks().received(label)).toBeNull();
    }
  });
});

// ── Binding one Project ────────────────────────────────────────────────────────────────────────
describe("binding a Project", () => {
  it("refuses when InferOps' live company isn't the one this connection was made in", async () => {
    const { label } = await connect("owner");
    companyAnswer = OTHER_COMPANY;
    expect((await hooks().bind(label, ADDRESS)).error).toMatch(/^Forbidden/);
  });

  it("binds the person's own Project, and refuses another company, an unheld workspace or an unreadable Project", async () => {
    const { label } = await connect("owner");
    expect((await hooks().bind(label, ADDRESS)).props?.url).toBe(ADDRESS);
    expect((await hooks().bind(label, `inferops://rival.operations/project/project/${PROJECT}`)).error).toMatch(/^NotFound/);
    expect((await hooks().bind(label, `inferops://acme.knowledge/project/project/${PROJECT}`)).error).toMatch(/^NotFound/);
    expect((await hooks().bind(label, `inferops://acme.operations/project/project/${OTHER_PROJECT}`)).error).toMatch(/^NotFound/);
    expect((await hooks().bind(label, "inferops://acme.operations/project/board/PROOF")).error).toMatch(/isn't an InferOps Project address/);
    const nomember = await connect("nomember");
    expect((await hooks().bind(nomember.label, ADDRESS)).error).toMatch(/^NotFound/);
  });
});

// ── Reads: live, as the person, every disclosure reported ──────────────────────────────────────
describe("reads", () => {
  it("reads recorded decisions with live source authority and complete observer requirements", async () => {
    const { label } = await connect("observer");
    await hooks().open(label, ADDRESS, "decision-read");
    expect((await call("decision-read", "getLocationReviewDecision", LOC)).value).toBe(null);
    const decision = {
      outcome: "rejected", decisionReason: "Missing survey evidence", reviewedRevision: "3",
      reviewerId: PRINCIPAL.owner, requestEventId: EVENT,
      receipt: { v: 1, operation: "location.review.decide", status: "recorded", idempotencyKey: "decision-test-1",
        at: "2026-12-01T00:00:00.000Z", resource: ref("project/location", LOC), revision: "4", decisionId: EVENT },
    };
    recordedDecision = decision;
    expect((await call("decision-read", "getLocationReviewDecision", LOC)).value).toEqual(decision);
    const log = await hooks().log("decision-read");
    expect(log.observations.map(o => o.subresources)).toEqual([[projectId(), locationId()], [projectId(), locationId()]]);
    expect(log.observations.every(o => o.containsRestrictedData)).toBe(true);
    const reads = () => seen.filter(r => r.path.endsWith("/review-decision")).length;
    const before = reads();
    expect((await call("decision-read", "getLocationReviewDecision", LOC_ELSEWHERE)).error).toMatch(/^NotFound/);
    expect(reads()).toBe(before);
    recordedDecision = { ...decision, receipt: { ...decision.receipt, resource: ref("project/location", LOC_ELSEWHERE) } };
    expect((await call("decision-read", "getLocationReviewDecision", LOC)).error).toContain("did not match");
    recordedDecision = { ...decision, receipt: { ...decision.receipt, at: "2026-02-30T00:00:00Z" } };
    expect((await call("decision-read", "getLocationReviewDecision", LOC)).error).toContain("invalid decision timestamp");
    recordedDecision = { outcome: "approved" };
    expect((await call("decision-read", "getLocationReviewDecision", LOC)).error).toContain("invalid review decision");
    recordedDecision = decision;
    grantRevoked.add("observer");
    expect((await call("decision-read", "getLocationReviewDecision", LOC)).error).toMatch(/^Forbidden/);
    expect((await hooks().log("decision-read")).observations).toHaveLength(2);
  });

  it("reads the Project and its Locations, reporting every resource disclosed as restricted", async () => {
    const { label } = await connect("owner");
    await hooks().open(label, ADDRESS, "r1");
    expect((await call("r1", "getProject")).value).toMatchObject({ key: "PROOF" });
    const page = (await call("r1", "listLocations")).value as { items: { ref: { id: string } }[] };
    // Another Project's Location the API slipped in is dropped.
    expect(page.items.map(l => l.ref.id)).toEqual([LOC]);
    expect((await call("r1", "getLocation", LOC)).value).toMatchObject({ name: "Main yard" });
    expect((await call("r1", "getLocation", LOC_ELSEWHERE)).error).toMatch(/^NotFound/);
    const log = await hooks().log("r1");
    expect(log.observations.map(o => o.subresources)).toEqual([
      [projectId()],
      [projectId(), locationId()],
      [projectId(), locationId()],
    ]);
    expect(log.observations.every(o => o.containsRestrictedData === true)).toBe(true);
    // Every call carried the person's bearer and the bound workspace, and refused redirects.
    for (const s of seen.filter(s => s.path.startsWith("/project/"))) {
      expect(s.headers.authorization).toMatch(/^Bearer /);
      expect(s.headers["x-workspace-id"]).toBe(WS);
    }
  });

  it("follows the person's grants: an observer reads; a revoked grant stops the next read at once", async () => {
    const { label } = await connect("observer");
    await hooks().open(label, ADDRESS, "r2");
    expect((await call("r2", "getLocation", LOC)).value).toMatchObject({ name: "Main yard" });
    grantRevoked.add("observer");
    expect((await call("r2", "getLocation", LOC)).error).toMatch(/^Forbidden/);
    expect((await call("r2", "listLocations")).error).toMatch(/^Forbidden/);
  });

  it("an outage is an error, never an empty answer", async () => {
    const { label } = await connect("owner");
    await hooks().open(label, ADDRESS, "r3");
    outage = true;
    const listed = await call("r3", "listLocations");
    expect(listed.value).toBeUndefined();
    expect(listed.error).toMatch(/503/);
  });
});

// ── Requesting a review: an approved action ────────────────────────────────────────────────────
describe("requestReview", () => {
  it("is an action; reads show it pending; applying it sends the revision and an idempotency key", async () => {
    const { label } = await connect("owner");
    await hooks().open(label, ADDRESS, "a1");
    expect((await call("a1", "requestReview", LOC, "3")).error).toBeUndefined();
    const log = await hooks().log("a1");
    expect(log.actions).toHaveLength(1);
    expect(log.actions[0]!.description).toMatchObject({ actionKind: { tag: "request-review" }, autoApprovable: true });
    expect(seen.some(s => s.method === "POST" && s.path.startsWith("/project/"))).toBe(false);
    expect((await call("a1", "getLocation", LOC)).value).toMatchObject({ review: { status: "requested" } });
    expect(await hooks().apply("a1", log.actions[0]!.id)).toBeNull();
    const post = seen.find(s => s.method === "POST" && s.path.endsWith("/review-request"))!;
    expect(post.body).toEqual({ expectedRevision: "3" });
    expect(post.headers["x-idempotency-key"]).toMatch(/^inferos-[0-9a-f]{32}-1$/);
    expect(reviewStatus).toBe("requested");
  });

  it("an observer's request is Forbidden by InferOps when applied; a stale revision is StaleRevision", async () => {
    const observer = await connect("observer");
    await hooks().open(observer.label, ADDRESS, "a2");
    await call("a2", "requestReview", LOC, "3");
    const id = (await hooks().log("a2")).actions[0]!.id;
    expect(await hooks().apply("a2", id)).toMatch(/^Forbidden/);
    const owner = await connect("owner");
    await hooks().open(owner.label, ADDRESS, "a3");
    await call("a3", "requestReview", LOC, "2");
    expect(await hooks().apply("a3", (await hooks().log("a3")).actions[0]!.id)).toMatch(/^StaleRevision/);
  });

  it("two bindings in one workspace never send the same key; a retried action sends its own again", async () => {
    // Both facets live in one parent, as the overseer's do, so they share its id.
    const { label } = await connect("owner");
    await hooks().open(label, ADDRESS, "k1");
    await hooks().open(label, ADDRESS, "k2");
    await call("k1", "requestReview", LOC, "3");
    await call("k2", "requestReview", LOC, "3");
    const keys = () => seen.filter(s => s.method === "POST" && s.path.endsWith("/review-request"))
      .map(s => s.headers["x-idempotency-key"]!);

    // The first apply hits an outage after nothing committed; its retry sends the same key.
    failNextReview = true;
    const first = (await hooks().log("k1")).actions[0]!.id;
    expect(await hooks().apply("k1", first)).toMatch(/503/);
    expect(await hooks().apply("k1", first)).toBeNull();
    expect(keys()[0]).toBe(keys()[1]);

    // The other binding's request is its own, with its own key: InferOps sees no reuse.
    revision = 3; reviewStatus = "none";
    expect(await hooks().apply("k2", (await hooks().log("k2")).actions[0]!.id)).toBeNull();
    expect(new Set(keys()).size).toBe(2);
    expect(keys().every(k => /^inferos-[0-9a-f]{32}-1$/.test(k))).toBe(true);
  });

  it("a key InferOps already used for another request is IdempotencyConflict, in its own words", async () => {
    const { label } = await connect("owner");
    await hooks().open(label, ADDRESS, "k3");
    await call("k3", "requestReview", LOC, "3");
    const id = (await hooks().log("k3")).actions[0]!.id;
    // Make InferOps hold this binding's next key for a different request.
    failNextReview = true;
    expect(await hooks().apply("k3", id)).toMatch(/503/);
    const sent = seen.filter(s => s.path.endsWith("/review-request")).at(-1)!.headers["x-idempotency-key"]!;
    usedKeys.set(sent, `${LOC}@99`);
    expect(await hooks().apply("k3", id)).toBe(
      "IdempotencyConflict: InferOps already used this request's key for a different request, so it changed nothing.");
  });

  it("a rejected request leaves no simulated state behind", async () => {
    const { label } = await connect("owner");
    await hooks().open(label, ADDRESS, "a4");
    await call("a4", "requestReview", LOC, "3");
    await hooks().reject("a4", (await hooks().log("a4")).actions[0]!.id);
    expect((await call("a4", "getLocation", LOC)).value).toMatchObject({ review: { status: "none" } });
  });
});

// ── Observers: a collaborator inherits nothing ─────────────────────────────────────────────────
describe("observer access", () => {
  it("admits a collaborator only when their OWN connection can read every reported resource now", async () => {
    const owner = await connect("owner");
    const observer = await connect("observer");
    const nomember = await connect("nomember");
    await hooks().open(owner.label, ADDRESS, "o1");
    const all = [projectId(), locationId()];
    expect(await hooks().verify("o1", [observer.label, nomember.label], all)).toEqual([observer.label]);
    // The owner's Gadget read it earlier; that is no reason to admit anyone later.
    grantRevoked.add("observer");
    expect(await hooks().verify("o1", [observer.label], all)).toEqual([]);
  });

  it("admits through the verifier each person's own user entrypoint hands out, as the Workshop takes it", async () => {
    const owner = await connect("owner");
    const observer = await connect("observer");
    const nomember = await connect("nomember");
    await hooks().open(owner.label, ADDRESS, "o1");
    const all = [projectId(), locationId()];
    expect(await hooks().verifyThroughUsers("o1", [observer.label, nomember.label], all)).toEqual([observer.label]);
  });

  it("can't be told during an outage, so it throws rather than admit or deny", async () => {
    const owner = await connect("owner");
    const observer = await connect("observer");
    await hooks().open(owner.label, ADDRESS, "o2");
    outage = true;
    expect(await hooks().verify("o2", [observer.label], [projectId()])).toMatch(/503/);
  });

  it("refuses ids it never reports, or of another workspace or company", async () => {
    const owner = await connect("owner");
    await hooks().open(owner.label, ADDRESS, "o3");
    expect(await hooks().verify("o3", [owner.label], ["global"])).toMatch(/never reports/);
    expect(await hooks().verify("o3", [owner.label], [`tenant/${OTHER_COMPANY}/workspace/${WS}/project/${PROJECT}`]))
      .toMatch(/never reports/);
  });
});

// ── Revoking the connection ────────────────────────────────────────────────────────────────────
describe("revoking", () => {
  it("signs its own session out and deletes the tokens, so the very next read fails", async () => {
    const { label } = await connect("owner");
    await hooks().open(label, ADDRESS, "v1");
    expect((await call("v1", "getProject")).value).toBeDefined();
    await hooks().revoke(label);
    const logout = seen.find(s => s.path === "/auth/logout")!;
    expect((logout.body as { refreshToken: string }).refreshToken).toMatch(/^iexr_owner_/);
    const after = await call("v1", "getProject");
    expect(after.value).toBeUndefined();
    expect(after.error).toMatch(/^ConnectionExpired|not connected/);
  });

  it("still forgets the connection and deletes the tokens when the logout fails, and says so", async () => {
    await withoutEarlierConnections("owner");
    const { label } = await connect("owner");
    const subject = (await hooks().subjectOf(label))!;
    await hooks().open(label, ADDRESS, "v3");
    logoutFails = true;
    await expect((async () => { await hooks().revoke(label); })()).rejects.toThrow(/didn't confirm signing this connection out/);
    // Forgotten: the attention authority no longer finds a connection for this person.
    expect(await attention("visible", subject, [{ v: 1, tenantId: COMPANY, kind: "project/location", id: LOC }]))
      .toEqual([false]);
    expect((await call("v3", "getProject")).error).toMatch(/^ConnectionExpired|not connected/);
  });

  it("a session InferLab ended (refresh refused) reads as ConnectionExpired and tells the Workshop once", async () => {
    const { label } = await connect("owner");
    await hooks().open(label, ADDRESS, "v2");
    // Signed out everywhere: every token of the session is gone.
    tokens.clear(); refreshes.clear();
    const after = await call("v2", "getProject");
    expect(after.error).toMatch(/^ConnectionExpired/);
    expect(await hooks().expiredLabels()).toContain(label);
  });
});

// ── The discovery editor (FAC-479, H2 on inferOS#549): the operations connection, not sign-in ──
describe("discovery editor", () => {
  const load = { kind: "load" } as const;
  const discovery = () => seen.filter(s => s.path.startsWith("/knowledge/"));

  it("reads and writes with the person's own operations token, at the owner, in the app's Space", async () => {
    await withoutEarlierConnections("owner");
    const { label } = await connect("owner");
    const subject = (await hooks().subjectOf(label))!;
    const reply = await hooks().discoveryEditor(await hooks().accountIdOf(label), subject, WS, APP, SOURCE, load);
    expect(reply.value).toMatchObject({ spaceId: WS, environment: "local", branch: null, entry: null,
      context: { target: { kind: "app", objectKey: APP }, spaceLabel: "Operations" } });
    const sent = discovery();
    expect(sent.map(s => s.path)).toEqual(["/knowledge/discovery-target-management", "/knowledge/discovery-management"]);
    for (const request of sent) {
      // The token the connect's code exchange (with the operations secret) issued: never a sign-in's.
      expect(tokens.get(request.headers.authorization!.replace(/^Bearer /, ""))).toBe("owner");
      expect(request.headers["x-space-id"]).toBe(WS);
    }
    const exchange = seen.find(s => s.path === "/auth/token")!;
    expect((exchange.body as { clientSecret?: string }).clientSecret).toBe("test-operations-secret-0123456789abcdef");
  });

  it("acts only for the person who connected it: another subject is refused before anything is sent", async () => {
    await withoutEarlierConnections("owner");
    const { label } = await connect("owner");
    const reply = await hooks().discoveryEditor(await hooks().accountIdOf(label),
      { issuer: ORIGIN, subject: PRINCIPAL.observer }, WS, APP, SOURCE, load);
    expect(reply.error).toMatch(/belongs to another person/);
    expect(discovery()).toEqual([]);
  });

  it("never widens the person's access: InferOps' refusal for their grant is the answer", async () => {
    await withoutEarlierConnections("observer");
    const { label } = await connect("observer");
    const subject = (await hooks().subjectOf(label))!;
    const reply = await hooks().discoveryEditor(await hooks().accountIdOf(label), subject, WS, APP, SOURCE, load);
    expect(reply.error).toMatch(/not permitted for this target and Space/);
  });

  it("a Space outside the person's grant is refused by InferOps", async () => {
    await withoutEarlierConnections("owner");
    const { label } = await connect("owner");
    const subject = (await hooks().subjectOf(label))!;
    const reply = await hooks().discoveryEditor(await hooks().accountIdOf(label), subject, WS2, APP, SOURCE, load);
    expect(reply.error).toMatch(/not permitted for this target and Space/);
  });

  it("a disconnected connection sends nothing", async () => {
    await withoutEarlierConnections("owner");
    const { label } = await connect("owner");
    const subject = (await hooks().subjectOf(label))!;
    const accountId = await hooks().accountIdOf(label);
    await hooks().revoke(label);
    seen = [];
    const reply = await hooks().discoveryEditor(accountId, subject, WS, APP, SOURCE, load);
    expect(reply.error).toMatch(/operations connection has ended/);
    expect(discovery()).toEqual([]);
  });
});

// ── The attention authority (FAC-237): each person's own connection, live ──────────────────────
describe("attention authority", () => {
  const target = { v: 1, tenantId: COMPANY, kind: "project/location", id: LOC };
  const intent = {
    v: 1, sourceEventId: EVENT, reason: "review_requested", target,
    audience: { kind: "permission-holders", workspaceId: WS, permission: "location:read" },
  };

  // FAC-438: attention for a Space comes only from a workspace in that Space.
  it("approves only a workspace in the intent's Space", async () => {
    const owner = await connect("owner");
    const ownerS = (await hooks().subjectOf(owner.label))!;
    expect(await attention("approves", { workspaceId: "w", spaceId: WS, owner: ownerS }, intent)).toBe(true);
    expect(await attention("approves", { workspaceId: "w", spaceId: null, owner: ownerS }, intent)).toBe(false);
    expect(await attention("approves", { workspaceId: "w", spaceId: WS2, owner: ownerS }, intent)).toBe(false);
  });

  it("holdsSpace answers from the person's own live grants", async () => {
    const owner = await connect("owner");
    const observer = await connect("observer");
    const ownerS = (await hooks().subjectOf(owner.label))!;
    expect(await attention("holdsSpace", ownerS, WS)).toBe(true);
    expect(await attention("holdsSpace", ownerS, WS2.toUpperCase())).toBe(true);
    expect(await attention("holdsSpace", ownerS, OTHER_WS)).toBe(false);
    expect(await attention("holdsSpace", (await hooks().subjectOf(observer.label))!, WS2)).toBe(false);
    expect(await refusalOf(attention("holdsSpace", { issuer: ORIGIN, subject: "00000000-0000-4000-8000-0000000000aa" }, WS)))
      .toBe(NO_SPACE_CONNECTION);
  });

  // FAC-438 round 3: a workspace made before Space links is linked only to the Space its bindings name.
  it("spacesOfAddresses names each binding's Space as the person can see it", async () => {
    const owner = await connect("owner");
    const ownerS = (await hooks().subjectOf(owner.label))!;
    const project = (company: string, space: string) =>
      `inferops://${company}.${space}/project/project/00000000-0000-4000-8000-0000000000a1`;
    expect(await attention("spacesOfAddresses", ownerS, [
      project("acme", "operations"), "inferops://acme.field/space", project("acme", "nowhere"),
      project("other", "operations"), "https://example.com/not-an-address",
    ])).toEqual([WS, WS2, null, null, null]);
    expect(await refusalOf(attention("spacesOfAddresses", { issuer: ORIGIN, subject: "00000000-0000-4000-8000-0000000000aa" },
      [project("acme", "operations")]))).toBe(NO_SPACE_CONNECTION);
    companyDown = true;
    const refused = await refusalOf(attention("spacesOfAddresses", ownerS, [project("acme", "operations")]));
    companyDown = false;
    expect(refused).not.toBe("(resolved)");
    expect(refused).not.toBe(NO_SPACE_CONNECTION);
  });

  // FAC-438 round 2: an outage is never read as "no grant", so a refused link says why.
  it("holdsSpace throws when InferOps can't answer", async () => {
    const owner = await connect("owner");
    const ownerS = (await hooks().subjectOf(owner.label))!;
    companyDown = true;
    const refused = await refusalOf(attention("holdsSpace", ownerS, WS));
    expect(refused).not.toBe("(resolved)");
    expect(refused).not.toBe(NO_SPACE_CONNECTION);
    companyDown = false;
    expect(await attention("holdsSpace", ownerS, WS)).toBe(true);
  });

  it("answers with each person's own access: no connection or no grant sees nothing", async () => {
    const owner = await connect("owner");
    const observer = await connect("observer");
    const nomember = await connect("nomember");
    const subj = async (l: string) => (await hooks().subjectOf(l))!;
    const stranger = { issuer: ORIGIN, subject: "00000000-0000-4000-8000-0000000000aa" };
    const ownerS = await subj(owner.label);
    expect(await attention("approves", { workspaceId: "w", spaceId: WS, owner: ownerS }, intent)).toBe(true);
    expect(await attention("eligible", intent, [ownerS, await subj(observer.label), await subj(nomember.label), stranger]))
      .toEqual([ownerS, await subj(observer.label)]);
    expect(await attention("visible", await subj(observer.label), [target, { ...target, tenantId: OTHER_COMPANY }]))
      .toEqual([true, false]);
    expect(await attention("visible", stranger, [target])).toEqual([false]);
  });

  it("a revoked recipient gets nothing at once: neither eligible nor visible", async () => {
    await withoutEarlierConnections("observer");
    const owner = await connect("owner");
    const observer = await connect("observer");
    const observerS = (await hooks().subjectOf(observer.label))!;
    expect(await attention("visible", observerS, [target])).toEqual([true]);
    grantRevoked.add("observer");
    expect(await attention("visible", observerS, [target])).toEqual([false]);
    expect(await attention("eligible", intent, [observerS])).toEqual([]);
    grantRevoked.delete("observer");
    await hooks().revoke(observer.label);
    expect(await attention("visible", observerS, [target])).toEqual([false]);
    void owner;
  });

  it("a second connect the Workshop deduplicates keeps the person's attention (FAC-242)", async () => {
    // The Workshop keeps the first connection of an identity and revokes the duplicate.
    await withoutEarlierConnections("owner");
    const first = await connect("owner");
    const again = await connect("owner");
    const ownerS = (await hooks().subjectOf(first.label))!;
    await hooks().revoke(again.label);
    expect(await attention("approves", { workspaceId: "w", spaceId: WS, owner: ownerS }, intent)).toBe(true);
    expect(await attention("eligible", intent, [ownerS])).toEqual([ownerS]);
    expect(await attention("visible", ownerS, [target])).toEqual([true]);
    // The other order (the Workshop keeps the new one and revokes the old) still answers too.
    const third = await connect("owner");
    await hooks().revoke(first.label);
    expect(await attention("approves", { workspaceId: "w", spaceId: WS, owner: ownerS }, intent)).toBe(true);
    // Revoking the last live one leaves nothing.
    await hooks().revoke(third.label);
    expect(await attention("approves", { workspaceId: "w", spaceId: WS, owner: ownerS }, intent)).toBe(false);
    expect(await attention("visible", ownerS, [target])).toEqual([false]);
  });

  it("verifyEvent: true only for a committed event the OWNER can read that matches the intent", async () => {
    const owner = await connect("owner");
    const ws = { workspaceId: "w", spaceId: WS, owner: (await hooks().subjectOf(owner.label))! };
    expect(await attention("verifyEvent", ws, intent)).toBe(true);
    // The request went to the event read, with the audience workspace, on the owner's own token.
    const read = seen.find(r => r.path === `/project/locations/${LOC}/events/${EVENT}`)!;
    expect(read.headers["x-workspace-id"]).toBe(WS);
    expect(read.headers.authorization).toMatch(/\.owner\./);

    // Not found, or another reason, kind, company or workspace: false.
    expect(await attention("verifyEvent", ws, { ...intent, sourceEventId: "00000000-0000-4000-8000-0000000000e2" })).toBe(false);
    expect(await attention("verifyEvent", ws, { ...intent, reason: "mentioned" })).toBe(false);
    expect(await attention("verifyEvent", ws, { ...intent, target: { ...target, kind: "project/project", id: PROJECT } })).toBe(false);
    expect(await attention("verifyEvent", ws, { ...intent, target: { ...target, tenantId: OTHER_COMPANY } })).toBe(false);
    expect(await attention("verifyEvent", ws, { ...intent, audience: { ...intent.audience, workspaceId: "00000000-0000-4000-8000-0000000000ff" } })).toBe(false);
    // InferOps' event disagreeing with the intent on any point: false.
    for (const edit of [
      { type: "project.location.renamed" },
      { workspaceId: "00000000-0000-4000-8000-0000000000ff" },
      { tenantId: OTHER_COMPANY },
      { resource: ref("project/location", LOC_ELSEWHERE) },
      { resource: { ...ref("project/location", LOC), tenantId: OTHER_COMPANY } },
      { resource: ref("project/project", LOC) },
      { eventId: "00000000-0000-4000-8000-0000000000e2" },
    ]) {
      eventEdit = edit;
      expect(await attention("verifyEvent", ws, intent), JSON.stringify(edit)).toBe(false);
    }
    eventEdit = {};
    // An owner with no connection, or whose grant is gone, can cite nothing.
    const stranger = { issuer: ORIGIN, subject: "00000000-0000-4000-8000-0000000000aa" };
    expect(await attention("verifyEvent", { workspaceId: "w", spaceId: WS, owner: stranger }, intent)).toBe(false);
    grantRevoked.add("owner");
    expect(await attention("verifyEvent", ws, intent)).toBe(false);
  });

  it("verifyEvent: an outage or an unreadable answer throws", async () => {
    const owner = await connect("owner");
    const ws = { workspaceId: "w", spaceId: WS, owner: (await hooks().subjectOf(owner.label))! };
    eventEdit = null;
    expect(await attention("verifyEvent", ws, intent)).toEqual({ thrown: expect.stringMatching(/unreadable/) });
    eventEdit = {};
    outage = true;
    expect(await attention("verifyEvent", ws, intent)).toEqual({ thrown: expect.stringMatching(/503/) });
  });

  const loc2 = { v: 1, tenantId: COMPANY, kind: "project/location", id: LOC2 };
  const stranger = { issuer: ORIGIN, subject: "00000000-0000-4000-8000-0000000000aa" };

  it("describe: each label with the person's OWN connection, across their workspaces; null when not theirs", async () => {
    const owner = await connect("owner");
    const observer = await connect("observer");
    const ownerS = (await hooks().subjectOf(owner.label))!;
    const observerS = (await hooks().subjectOf(observer.label))!;
    // LOC is in the first workspace, LOC2 only in the owner's second: found there.
    expect(await attention("describe", ownerS, [target, loc2])).toEqual(["Main yard", "Field depot"]);
    // The observer holds only the first workspace: LOC2 is null for them, never the owner's label.
    expect(await attention("describe", observerS, [target, loc2])).toEqual(["Main yard", null]);
    // Each read used the asker's own token: the observer's never reached the owner's workspace.
    const reads = seen.filter(s => s.path === `/project/locations/${LOC2}`);
    expect(reads.filter(r => r.headers["x-workspace-id"] === WS2).every(r => /\.owner\./.test(r.headers.authorization!)))
      .toBe(true);
    expect(reads.filter(r => /\.observer\./.test(r.headers.authorization!)).every(r => r.headers["x-workspace-id"] === WS))
      .toBe(true);
    // No connection; a foreign company or kind; a revoked grant: null.
    expect(await attention("describe", stranger, [target])).toEqual([null]);
    expect(await attention("describe", ownerS, [{ ...target, tenantId: OTHER_COMPANY }, { ...target, kind: "knowledge/page" }]))
      .toEqual([null, null]);
    grantRevoked.add("observer");
    expect(await attention("describe", observerS, [target])).toEqual([null]);
  });

  it("describe and open: an outage or an unreadable answer throws, never an empty answer", async () => {
    const owner = await connect("owner");
    const ownerS = (await hooks().subjectOf(owner.label))!;
    outage = true;
    expect(await attention("describe", ownerS, [target])).toEqual({ thrown: expect.stringMatching(/503/) });
    outage = false;
    // Wrap the fake InferOps: two answers without the field they must carry.
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : (input as Request).url);
      if (url.pathname === `/project/locations/${LOC}`) return Response.json({ v: 1 });
      if (url.pathname === "/resources/resolve") return Response.json({ v: 1 });
      return realFetch(input, init);
    });
    expect(await attention("describe", ownerS, [target])).toEqual({ thrown: expect.stringMatching(/unreadable/) });
    expect(await attention("open", ownerS, target)).toEqual({ thrown: expect.stringMatching(/unreadable/) });
    // A name with nothing visible in it is unreadable too, never "no longer available": every name
    // the shared case table says shows as nothing (the host would null it), zero-width ones included.
    for (const name of ATTENTION_LABEL_CASES.filter(([, visible]) => visible === "").map(([input]) => input)) {
      vi.stubGlobal("fetch", async (input: RequestInfo, init?: RequestInit) => {
        const url = new URL(typeof input === "string" ? input : (input as Request).url);
        if (url.pathname === `/project/locations/${LOC}`) return Response.json({ id: LOC, name });
        return realFetch(input, init);
      });
      expect(await attention("describe", ownerS, [target])).toEqual({ thrown: expect.stringMatching(/unreadable/) });
    }
  });

  it("names show exactly what the host's label would: the shared case table", () => {
    for (const [input, visible] of ATTENTION_LABEL_CASES) expect(visibleName(input), JSON.stringify(input)).toBe(visible);
  });

  it("describe: reads at most a few targets at once, answering every one in order", async () => {
    const owner = await connect("owner");
    const ownerS = (await hooks().subjectOf(owner.label))!;
    const realFetch = globalThis.fetch;
    let inFlight = 0;
    let peak = 0;
    vi.stubGlobal("fetch", async (input: RequestInfo, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : (input as Request).url);
      if (!url.pathname.startsWith("/project/locations/")) return realFetch(input, init);
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise(r => setTimeout(r, 5));
      inFlight--;
      return realFetch(input, init);
    });
    const many = Array.from({ length: 40 }, (_, i) => (i % 2 ? loc2 : target));
    const labels = await attention("describe", ownerS, many);
    expect(labels).toEqual(many.map(t => (t === target ? "Main yard" : "Field depot")));
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(8);
  });

  it("open: the resolver's own link, asked with the person's OWN token, in the workspace that has it", async () => {
    const owner = await connect("owner");
    const observer = await connect("observer");
    const ownerS = (await hooks().subjectOf(owner.label))!;
    const observerS = (await hooks().subjectOf(observer.label))!;
    expect(await attention("open", ownerS, target)).toEqual({ url: `https://work.example.test/r/project/location/${LOC}` });
    expect(await attention("open", ownerS, loc2)).toEqual({ url: `https://work.example.test/r/project/location/${LOC2}` });
    // The owner's LOC2 was found in the second workspace, after the first said no.
    expect(resolveCalls.filter(c => c.address.endsWith(LOC2)).map(c => c.address))
      .toEqual([`inferops://acme.operations/project/location/${LOC2}`, `inferops://acme.field/project/location/${LOC2}`]);
    expect(resolveCalls.every(c => c.who === "owner")).toBe(true);
    // Not theirs, no connection, another company, a refused resolve: null.
    expect(await attention("open", observerS, loc2)).toBeNull();
    expect(await attention("open", stranger, target)).toBeNull();
    expect(await attention("open", ownerS, { ...target, tenantId: OTHER_COMPANY })).toBeNull();
    resolveRefused = true;
    expect(await attention("open", ownerS, target)).toBeNull();
    resolveRefused = false;
    outage = true;
    expect(await attention("open", ownerS, target)).toEqual({ thrown: expect.stringMatching(/503/) });
  });

  it("an answer InferOps can't give throws, so nothing is delivered on a guess", async () => {
    const observer = await connect("observer");
    const observerS = (await hooks().subjectOf(observer.label))!;
    outage = true;
    expect(await attention("visible", observerS, [target])).toEqual({ thrown: expect.stringMatching(/503/) });
  });
});

// ── The configurator's copy of the address grammar matches the server's ─────────────────────────
describe("Project picker", () => {
  it("accepts exactly the addresses the server binds", async () => {
    const { parseProjectAddress } = await import("../src/worker.js");
    const source = await import("../src/configurator/project-configurator-ui.js");
    const spec = source.default as unknown as { isReady(c: { values: { address: string } }): boolean };
    for (const address of [
      ADDRESS, `inferops://acme.knowledge/project/project/${PROJECT}`, "inferops://acme.operations/project/board/PROOF",
      `inferops://ACME.operations/project/project/${PROJECT}`, `inferops://acme.operations/project/project/${PROJECT}/x`,
      `https://acme.operations/project/project/${PROJECT}`, "",
    ]) {
      expect(spec.isReady({ values: { address } }), address).toBe(parseProjectAddress(address) !== null);
    }
  });
});

// ── Events and hooks (FAC-236) ─────────────────────────────────────────────────────────────────

const SECRET = "test-secret-0123456789abcdef0123456789abcdef";
const DESTINATION = "inferos-field-ops";
const OTHER_WS = "00000000-0000-4000-8000-0000000000aa";
let eventCounter = 0;
const nextEventId = () => `6f1c2a8e-4b1d-4c55-9a3e-${(++eventCounter).toString(16).padStart(12, "0")}`;
const eventsCtx = { exports: { ConnectAttempt: env.CONNECT_ATTEMPT, ProjectEventDriver: env.PROJECT_EVENT_DRIVER } } as unknown as Parameters<typeof worker.fetch>[2];
const driver = () => env.PROJECT_EVENT_DRIVER.getByName("events");

/** A committed event on `locationId`, and FAC-234's envelope around it. */
function envelope(eventId: string, over: Record<string, unknown> = {}, eventOver: Record<string, unknown> = {},
                  locationId = LOC): Record<string, unknown> {
  const event = {
    v: 1, eventId, type: "project.location.review_requested", occurredAt: "2026-11-15T04:00:00Z",
    tenantId: COMPANY, workspaceId: WS, resource: ref("project/location", locationId), resourceRevision: "4",
    actor: { type: "user", subject: { issuer: ORIGIN, subject: PRINCIPAL.owner } }, causationKey: "review-LOC-0001",
    ...eventOver,
  };
  return { v: 1, issuer: ORIGIN, destination: DESTINATION, tenantId: COMPANY, workspaceId: WS, event, ...over };
}

const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("");
/** dispatch's `signInferlabPayload`, restated: `t=<s>,v1=<hex hmac_sha256(secret, "<t>.<body>")>`. */
async function sign(body: string, secret = SECRET, at = Math.floor(Date.now() / 1000)): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return `t=${at},v1=${hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${at}.${body}`)))}`;
}

/** The same signature over raw bytes, for a body that isn't text. */
async function signBytes(body: Uint8Array, at = Math.floor(Date.now() / 1000)): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const prefix = new TextEncoder().encode(`${at}.`);
  const message = new Uint8Array(prefix.length + body.length);
  message.set(prefix);
  message.set(body, prefix.length);
  return `t=${at},v1=${hex(await crypto.subtle.sign("HMAC", key, message))}`;
}

/** One delivery to the ingress; `signature: null` sends none. */
async function deliver(body: string | Uint8Array, options: { signature?: string | null; deliveryId?: string | null;
  key?: string; method?: string } = {}): Promise<{ status: number; json: unknown }> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  const text = typeof body === "string" ? body : null;
  const signature = options.signature === undefined ? await sign(text ?? "") : options.signature;
  if (signature !== null) headers["x-inferlab-signature"] = signature;
  if (options.deliveryId !== null) {
    headers["x-inferlab-delivery"] = options.deliveryId ?? (text ? (JSON.parse(text) as { event?: { eventId?: string } }).event?.eventId ?? "" : "");
  }
  const response = await worker.fetch(new Request(`${BASE}/events/${options.key ?? DESTINATION}`, {
    method: options.method ?? "POST", headers, ...(options.method === "GET" ? {} : { body }),
  }), env as Env, eventsCtx);
  return { status: response.status, json: response.status === 202 ? await response.json() : null };
}

/** Deliver a signed, valid event for `locationId` with a fresh id; returns the id. */
async function deliverEvent(eventId = nextEventId(), locationId = LOC): Promise<string> {
  const body = JSON.stringify(envelope(eventId, {}, {}, locationId));
  const { status } = await deliver(body);
  expect(status).toBe(202);
  return eventId;
}

/** Whether the driver holds a checkpoint for `eventId`. */
const checkpointed = (eventId: string) => runInDurableObject(driver(), (_i, state) =>
  state.storage.kv.get(`seen:${eventId}`) !== undefined);

/**
 * Wait until what is due has been delivered. The runtime fires the driver's alarm by itself, so a
 * delivery may already be in flight; calling `alarm()` joins it (`HookRegistry.run`), then runs
 * anything still due.
 */
const drain = async () => {
  await runDurableObjectAlarm(driver());
  await runInDurableObject(driver(), (instance: { alarm(): Promise<void> }) => instance.alarm());
};

describe("the committed-event contract", () => {
  it("checks every field with the pinned schema's own patterns", () => {
    const props = (committedEventSchema as { properties: Record<string, any> }).properties;
    expect(CONTRACT_PATTERNS.uuid).toBe(props.eventId.pattern);
    expect(CONTRACT_PATTERNS.uuid).toBe(props.tenantId.pattern);
    expect(CONTRACT_PATTERNS.occurredAt).toBe(props.occurredAt.pattern);
    expect(CONTRACT_PATTERNS.resourceId).toBe(props.resource.properties.id.pattern);
    expect(CONTRACT_PATTERNS.revision).toBe(props.resourceRevision.pattern);
    expect(CONTRACT_PATTERNS.subject).toBe(props.actor.oneOf[0].properties.subject.properties.subject.pattern);
    expect(CONTRACT_PATTERNS.causationKey).toBe(props.causationKey.pattern);
  });

  it("accepts the contract's valid events and refuses its invalid ones", () => {
    for (const { name, value } of committedEventFixtures.valid) expect(isCommittedEvent(value), name).toBe(true);
    for (const { name, value } of committedEventFixtures.invalid) expect(isCommittedEvent(value), name).toBe(false);
  });

  it("reads destinations whole: anything malformed turns every one off", () => {
    const one = { key: DESTINATION, workspaceId: WS, secret: SECRET };
    expect([...readDestinations({ INFERLAB_EVENT_DESTINATIONS: JSON.stringify([one]) }).keys()]).toEqual([DESTINATION]);
    for (const bad of ["not json", "{}", JSON.stringify([{ ...one, secret: "short" }]), JSON.stringify([one, one]),
        JSON.stringify([{ ...one, key: "Bad_Key" }]), JSON.stringify([{ ...one, workspaceId: "ws" }]),
        JSON.stringify([one, { key: "x" }])]) {
      expect(readDestinations({ INFERLAB_EVENT_DESTINATIONS: bad }).size, bad).toBe(0);
    }
    expect(readDestinations({}).size).toBe(0);
    expect(receivesEventsFor({ INFERLAB_EVENT_DESTINATIONS: JSON.stringify([one]) }, WS)).toBe(true);
    expect(receivesEventsFor({ INFERLAB_EVENT_DESTINATIONS: JSON.stringify([one]) }, OTHER_WS)).toBe(false);
  });

  it("takes the scope from the destination, never from the payload", () => {
    const expected = { key: DESTINATION, issuer: ORIGIN, tenantId: COMPANY, workspaceId: WS, deliveryId: "" };
    const id = nextEventId();
    expect(parseEnvelope(envelope(id), { ...expected, deliveryId: id })).toMatchObject({ eventId: id, workspaceId: WS, locationId: LOC });
    expect(parseEnvelope(envelope(id, { workspaceId: OTHER_WS }, { workspaceId: OTHER_WS }), { ...expected, deliveryId: id }))
      .toEqual({ refused: "scope" });
  });
});

describe("event ingress", () => {
  it("refuses a forged, altered, stale, unknown, oversized, malformed or out-of-scope delivery, and records none", async () => {
    await hooks().resetHook();
    const id = nextEventId();
    const body = JSON.stringify(envelope(id));
    const now = Math.floor(Date.now() / 1000);
    const cases: [string, Promise<{ status: number }>, number][] = [
      ["forged signature", deliver(body, { signature: await sign(body, "another-secret-0123456789abcdef0123") }), 401],
      ["body altered after signing", deliver(body.replace("\"43\"", "\"44\"").replace("review-LOC-0001", "review-LOC-0002"),
        { signature: await sign(body), deliveryId: id }), 401],
      ["stale timestamp", deliver(body, { signature: await sign(body, SECRET, now - TOLERANCE_SECONDS - 1) }), 401],
      ["future timestamp", deliver(body, { signature: await sign(body, SECRET, now + TOLERANCE_SECONDS + 1) }), 401],
      ["no signature", deliver(body, { signature: null }), 401],
      // Nothing is read before the signature: an unsigned or forged body is 401 however malformed.
      ["no signature, not JSON", deliver("not json", { signature: null, deliveryId: id }), 401],
      ["forged, schema-invalid", deliver(JSON.stringify({ v: 9 }), { signature: await sign("{}"), deliveryId: id }), 401],
      ["forged, another workspace", deliver(JSON.stringify(envelope(id, { workspaceId: OTHER_WS }, { workspaceId: OTHER_WS })),
        { signature: await sign(body) }), 401],
      ["malformed signature", deliver(body, { signature: `t=${now},v2=abc` }), 401],
      ["one hex digit of the signature changed", deliver(body, { signature: (await sign(body)).replace(/v1=(.)/, (_m, c: string) => `v1=${c === "0" ? "1" : "0"}`) }), 401],
      ["unknown destination key", deliver(body, { key: "inferos-elsewhere" }), 404],
      ["oversized body", deliver(JSON.stringify({ ...envelope(id), pad: "x".repeat(MAX_EVENT_BYTES) })), 413],
      ["signed, not JSON", deliver("not json", { deliveryId: id }), 400],
      ["signed, not UTF-8", deliver(new Uint8Array([0xff, 0xfe, 0x7b]), { signature: await signBytes(new Uint8Array([0xff, 0xfe, 0x7b])), deliveryId: id }), 400],
      ["envelope v2", deliver(JSON.stringify(envelope(id, { v: 2 }))), 400],
      ["delivery header names another event", deliver(body, { deliveryId: nextEventId() }), 400],
      ["a Project, not a Location", deliver(JSON.stringify(envelope(id, {}, { resource: ref("project/project", PROJECT) }))), 400],
      ["another company", deliver(JSON.stringify(envelope(id, { tenantId: OTHER_COMPANY },
        { tenantId: OTHER_COMPANY, resource: { ...ref("project/location", LOC), tenantId: OTHER_COMPANY } }))), 403],
      ["another workspace", deliver(JSON.stringify(envelope(id, { workspaceId: OTHER_WS }, { workspaceId: OTHER_WS }))), 403],
      ["envelope and event disagree", deliver(JSON.stringify(envelope(id, {}, { workspaceId: OTHER_WS }))), 403],
      ["another destination named inside", deliver(JSON.stringify(envelope(id, { destination: "inferos-other" }))), 403],
      ["another issuer", deliver(JSON.stringify(envelope(id, { issuer: "https://auth.elsewhere.example" }))), 403],
    ];
    for (const fixture of committedEventFixtures.invalid) {
      cases.push([`invalid event: ${fixture.name}`, deliver(JSON.stringify({ ...envelope(id), event: fixture.value }),
        { deliveryId: (fixture.value as { eventId?: string }).eventId ?? id }), 400]);
    }
    for (const [name, outcome, status] of cases) expect((await outcome).status, name).toBe(status);
    expect((await deliver(body, { method: "GET" })).status).toBe(405);
    expect(await checkpointed(id)).toBe(false);
  });

  it("is a retryable 503 while the receiver is off, never a terminal 404; 404 only for an unknown key", async () => {
    const body = JSON.stringify(envelope(nextEventId()));
    const signature = await sign(body);
    const headers = { "content-type": "application/json", "x-inferlab-signature": signature,
      "x-inferlab-delivery": (JSON.parse(body) as { event: { eventId: string } }).event.eventId };
    const post = (overrides: Record<string, string | undefined>, key = DESTINATION) =>
      worker.fetch(new Request(`${BASE}/events/${key}`, { method: "POST", headers, body }),
        { ...env, ...overrides } as Env, eventsCtx).then(r => r.status);
    expect(await post({ INFEROPS_COMPANY: "" }), "connection settings off").toBe(503);
    expect(await post({ INFERLAB_AUTH_ORIGIN: "http://evil.example" }), "bad origin").toBe(503);
    for (const bad of ["not json", "[]", JSON.stringify([{ key: DESTINATION, workspaceId: WS, secret: "short" }]),
        JSON.stringify([{ key: DESTINATION, workspaceId: WS, secret: SECRET }, { key: DESTINATION, workspaceId: WS, secret: SECRET }])]) {
      expect(await post({ INFERLAB_EVENT_DESTINATIONS: bad }), bad).toBe(503);
    }
    expect(await post({ INFERLAB_EVENT_DESTINATIONS: undefined }), "no destinations configured").toBe(404);
    expect(await post({}, "inferos-elsewhere"), "unknown key, valid configuration").toBe(404);
  });

  it("acknowledges a signed delivery once it is recorded; the same event again changes nothing", async () => {
    const id = nextEventId();
    const body = JSON.stringify(envelope(id));
    expect(await deliver(body)).toEqual({ status: 202, json: { accepted: true, duplicate: false } });
    expect(await deliver(body)).toEqual({ status: 202, json: { accepted: true, duplicate: true } });
    // Re-signed later, as a retry would be: still the same event.
    expect(await deliver(body, { signature: await sign(body, SECRET, Math.floor(Date.now() / 1000) + 5) }))
      .toEqual({ status: 202, json: { accepted: true, duplicate: true } });
    expect(await checkpointed(id)).toBe(true);
  });
});

describe("hooks on a Project's events", () => {
  /** The owner connects and binds the Project; their session subscribes a hook (still disabled). */
  async function subscribed(): Promise<{ label: string; key: string }> {
    await hooks().resetHook();
    const owner = await connect("owner");
    const key = `ev-${++eventCounter}`;
    await hooks().open(owner.label, ADDRESS, key);
    const bound = await hooks().subscribe(key);
    expect(bound.description?.title).toBe(`Watch InferOps Project ${PROJECT}`);
    return { label: owner.label, key };
  }
  const received = async () => (await hooks().readHook()).received;
  /** Wait for the automatically fired alarm's delivery, without calling `alarm()` ourselves. */
  const waitForReceived = async (count: number) => {
    for (let i = 0; i < 100 && (await received()).length < count; i++) await new Promise(r => setTimeout(r, 50));
  };

  it("starts disabled: an event before it is enabled reaches nobody, one after reaches it once", async () => {
    await subscribed();
    await deliverEvent();
    await drain();
    expect(await received()).toEqual([]);
    expect(await hooks().enableHook(WS)).toBeNull();
    const id = await deliverEvent();
    const body = JSON.stringify(envelope(id));
    expect((await deliver(body)).json).toEqual({ accepted: true, duplicate: true });
    await drain();
    await deliver(body);
    await drain();
    expect(await received()).toEqual([{
      eventId: id, type: "project.location.review_requested", workspaceId: WS, location: "Main yard",
      locationProject: PROJECT, revision: "4", projectRead: "PROOF",
    }]);
    // The firing observed the Project and the Location, as a read does.
    expect((await hooks().readHook()).observations[0]).toEqual({
      title: "Received an InferOps event", subresources: [projectId(), locationId()],
    });
    // The Location was re-read with the owner's own token when the event arrived.
    expect(seen.filter(r => r.path === `/project/locations/${LOC}`).every(r => /\.owner\./.test(r.headers.authorization!)))
      .toBe(true);
  });

  // FAC-438: events for a Space reach only a workspace in that Space.
  it("refuses to enable a hook in a workspace outside the binding's Space", async () => {
    await subscribed();
    expect(await hooks().enableHook(null)).toBe(workspaceNotInSpace(WS, null));
    expect(await hooks().enableHook(WS2)).toBe(workspaceNotInSpace(WS, WS2));
    await deliverEvent();
    await drain();
    expect(await received()).toEqual([]);
    expect(await hooks().enableHook(WS)).toBeNull();
    await deliverEvent();
    await waitForReceived(1);
    expect((await received()).length).toBe(1);
  });

  // FAC-438 round 2: the link is checked again when a queued delivery drains, not only on arrival.
  it("drops a queued delivery when the workspace has left the Space before it drains", async () => {
    await subscribed();
    expect(await hooks().enableHook(WS)).toBeNull();
    // Every attempt fails until the workspace has moved, so the event is still queued then.
    await hooks().setHook({ failures: 1000 });
    await deliverEvent();
    await hooks().moveWorkspace(WS2);
    await hooks().setHook({ failures: 0 });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1000);
    await drain();
    await drain();
    vi.useRealTimers();
    expect(await received()).toEqual([]);
    await hooks().moveWorkspace(WS);
    await deliverEvent();
    await waitForReceived(1);
    expect((await received()).length).toBe(1);
  });

  it("drops a delivery queued for a registration stored before Space links, and logs it once", async () => {
    await subscribed();
    expect(await hooks().enableHook(WS)).toBeNull();
    await hooks().setHook({ failures: 2 });
    const warn = vi.spyOn(console, "warn");
    await deliverEvent();
    await deliverEvent();
    // As an upgrade finds it: the stored registration has no link, and its deliveries are queued.
    await runInDurableObject(driver(), (_i, state) => {
      for (const [name, value] of state.storage.kv.list<Record<string, unknown>>({ prefix: "reg:" })) {
        const { linkedSpaceId: _, ...legacy } = value;
        state.storage.kv.put(name, legacy);
      }
    });
    await drain();
    await drain();
    await deliverEvent();
    await drain();
    expect(await received()).toEqual([]);
    const held = warn.mock.calls.filter(args => JSON.stringify(args).includes("events.delivery.unlinked"));
    expect(held.length).toBe(1);
    warn.mockRestore();
  });

  it("re-checks admission at delivery: a revoked grant receives nothing", async () => {
    await subscribed();
    expect(await hooks().enableHook(WS)).toBeNull();
    grantRevoked.add("owner");
    await deliverEvent();
    await drain();
    expect(await received()).toEqual([]);
    expect((await hooks().readHook()).observations).toEqual([]);
  });

  it("never delivers another Project's Location", async () => {
    await subscribed();
    expect(await hooks().enableHook(WS)).toBeNull();
    await deliverEvent(nextEventId(), LOC_ELSEWHERE);
    await drain();
    expect(await received()).toEqual([]);
  });

  it("a disabled hook receives nothing, and a deleted hook's firing discloses nothing", async () => {
    await subscribed();
    expect(await hooks().enableHook(WS)).toBeNull();
    await hooks().disableHook();
    await deliverEvent();
    await drain();
    expect(await received()).toEqual([]);
    // Enabled again, then deleted in the Workshop: its firings are refused.
    expect(await hooks().enableHook(WS)).toBeNull();
    await hooks().setHook({ refuse: true });
    await deliverEvent();
    await drain();
    expect(await received()).toEqual([]);
    expect((await hooks().readHook()).observations).toEqual([]);
  });

  it("a restart before delivery still delivers exactly once", async () => {
    await subscribed();
    expect(await hooks().enableHook(WS)).toBeNull();
    const id = await deliverEvent();
    await evictDurableObject(driver());
    await drain();
    await deliver(JSON.stringify(envelope(id)));
    await evictDurableObject(driver());
    await drain();
    expect((await received()).map(r => r.eventId)).toEqual([id]);
  });

  it("acknowledges once recorded, not when the hook has run: a slow hook doesn't delay the 202", async () => {
    await subscribed();
    expect(await hooks().enableHook(WS)).toBeNull();
    await hooks().setHook({ slowMs: 4000 });
    const started = Date.now();
    const id = nextEventId();
    expect((await deliver(JSON.stringify(envelope(id)))).status).toBe(202);
    expect(Date.now() - started).toBeLessThan(2000);
    await drain();
    expect((await received()).map(r => r.eventId)).toEqual([id]);
  }, 20_000);

  it("an alarm lost after the commit is restored by the sender's retry: the hook fires once", async () => {
    // A driver of its own: earlier tests' hooks, checkpoints and retry alarms would schedule it anyway.
    await runInDurableObject(driver(), async (_i, state) => {
      await state.storage.deleteAlarm();
      await state.storage.deleteAll();
    });
    await subscribed();
    expect(await hooks().enableHook(WS)).toBeNull();
    await drain();
    // The next setAlarm fails, as an interrupted object or a failed write would leave it: the event
    // and its queued delivery are committed, but nothing is scheduled to deliver them.
    await runInDurableObject(driver(), (_i, state) => {
      const storage = state.storage as unknown as { setAlarm(at: number): Promise<void> };
      const real = storage.setAlarm.bind(storage);
      let failNext = true;
      storage.setAlarm = async (at: number) => {
        if (failNext) {
          failNext = false;
          throw new Error("injected: setAlarm failed after the commit");
        }
        return real(at);
      };
    });
    const id = nextEventId();
    const body = JSON.stringify(envelope(id));
    expect((await deliver(body)).status).toBe(503);
    expect(await checkpointed(id)).toBe(true);
    const alarmAt = () => runInDurableObject(driver(), (_i, state) => state.storage.getAlarm());
    // Nothing is scheduled: the delivery would wait forever.
    expect(await alarmAt()).toBeNull();
    expect(await received()).toEqual([]);
    // The sender retries the same event: a duplicate, which reconciles the alarm before it is acked.
    expect(await deliver(body)).toEqual({ status: 202, json: { accepted: true, duplicate: true } });
    // Reconciled: due now, so the runtime fires it by itself; nothing here calls alarm().
    await waitForReceived(1);
    expect((await received()).map(r => r.eventId)).toEqual([id]);
  });

  it("disconnecting drops the connection's hooks, and refuses enabling them again", async () => {
    const { label } = await subscribed();
    expect(await hooks().enableHook(WS)).toBeNull();
    await hooks().revoke(label);
    await deliverEvent();
    await drain();
    expect(await received()).toEqual([]);
    expect(await hooks().enableHook(WS)).toBe("This InferLab operations connection has been disconnected.");
  });
});

// ── FAC-408: business events (`inferlab.committed-event` v2) ─────────────────────────────────

/** A v2 business event, as InferOps sends and answers it. */
function eventV2(eventId: string, type: string, kind: string, id: string, data: Record<string, unknown>,
                 over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 2, eventId, type, dataVersion: 1, occurredAt: "2026-12-06T16:00:00Z", tenantId: COMPANY, workspaceId: WS,
    resource: { tenantId: COMPANY, kind, id }, resourceRevision: "5", actor: { type: "system" },
    causationKey: "fac408-k0001", data, ...over,
  };
}
const stateChanged = (eventId: string, project = PROJECT) => eventV2(eventId, "project.work_item.state_changed",
  "project/issue", ISSUE, { projectId: project, workflow: "default", fromStateId: null, fromGroup: null,
    toStateId: "00000000-0000-4000-8000-00000000b001", toGroup: "started", blockId: null });
const invoicePaid = (eventId: string) =>
  eventV2(eventId, "invoice.invoice.paid", "invoice/invoice", INVOICE, { projectId: PROJECT, workItemId: null });
const dealWon = (eventId: string) => eventV2(eventId, "crm.deal.stage_changed", "crm/deal", DEAL,
  { dealId: "deal_123", dealRevision: 3, pipelineId: "pipe_1", stageId: "won", outcome: "won", previousStageId: null });

/** InferOps commits `event` (so it answers it) and delivers it signed; the delivery's status. */
async function deliverV2(event: Record<string, unknown>, over: Record<string, unknown> = {}): Promise<number> {
  busEvents.set(event.eventId as string, event);
  return (await deliver(JSON.stringify(envelope(event.eventId as string, { event, ...over })))).status;
}

describe("business events (FAC-408)", () => {
  /** The owner connects and binds the Project; their session subscribes a hook to `types`. */
  async function subscribed(types?: string[]): Promise<{ description?: string; error?: string }> {
    await hooks().resetHook();
    const owner = await connect("owner");
    const key = `ev-${++eventCounter}`;
    await hooks().open(owner.label, ADDRESS, key);
    const bound = await hooks().subscribe(key, types);
    return { description: bound.description?.description, error: bound.error };
  }

  it("checks v2 with the pinned schema's own patterns, its fixtures, and type and kind together", () => {
    const props = (committedEventV2Schema as { properties: Record<string, any> }).properties;
    expect(CONTRACT_PATTERNS.uuid).toBe(props.eventId.pattern);
    expect(CONTRACT_PATTERNS.occurredAt).toBe(props.occurredAt.pattern);
    expect(CONTRACT_PATTERNS.resourceId).toBe(props.resource.properties.id.pattern);
    expect(CONTRACT_PATTERNS.revision).toBe(props.resourceRevision.pattern);
    expect(CONTRACT_PATTERNS.causationKey).toBe(props.causationKey.pattern);
    expect(props.data.propertyNames.pattern).toBe("^[a-z][A-Za-z0-9]{0,63}$");
    for (const { name, value } of committedEventV2Fixtures.valid) expect(isCommittedEventV2(value), name).toBe(true);
    for (const { name, value } of committedEventV2Fixtures.invalid) expect(isCommittedEventV2(value), name).toBe(false);
    const id = nextEventId();
    expect(isCommittedEventV2(stateChanged(id))).toBe(true);
    // The kind must be the type's, and the review request stays v1.
    expect(isCommittedEventV2({ ...stateChanged(id), resource: { tenantId: COMPANY, kind: "invoice/invoice", id: ISSUE } })).toBe(false);
    expect(isCommittedEventV2(eventV2(id, "project.location.review_requested", "project/location", LOC, {}))).toBe(false);
    expect(isCommittedEventV2({ ...stateChanged(id), data: { projectId: PROJECT, amount: Number.NaN } })).toBe(false);
    expect(isCommittedEvent(stateChanged(id))).toBe(false);
  });

  it("accepts a signed v2 delivery once, and refuses a malformed or out-of-scope one", async () => {
    const id = nextEventId();
    expect(await deliverV2(stateChanged(id))).toBe(202);
    expect(await deliver(JSON.stringify(envelope(id, { event: stateChanged(id) }))))
      .toEqual({ status: 202, json: { accepted: true, duplicate: true } });
    expect(await checkpointed(id)).toBe(true);
    const refused = nextEventId();
    for (const [name, event, status] of [
      ["kind not the type's", { ...stateChanged(refused), resource: { tenantId: COMPANY, kind: "project/project", id: PROJECT } }, 400],
      ["nested data", { ...stateChanged(refused), data: { projectId: { id: PROJECT } } }, 400],
      ["a type v2 doesn't list", { ...stateChanged(refused), type: "invoice.report.imported" }, 400],
      ["another workspace", { ...stateChanged(refused), workspaceId: OTHER_WS }, 403],
      ["another company", { ...stateChanged(refused), tenantId: OTHER_COMPANY,
        resource: { tenantId: OTHER_COMPANY, kind: "project/issue", id: ISSUE } }, 403],
    ] as const) {
      expect(await deliverV2(event as Record<string, unknown>), name).toBe(status);
    }
    expect(await checkpointed(refused)).toBe(false);
  });

  it("a hook that asked for work item changes receives its Project's, read again as the person", async () => {
    const bound = await subscribed(["project.work_item.state_changed"]);
    expect(bound.description).toMatch(/a work item changes State in this Project/);
    expect(await hooks().enableHook(WS)).toBeNull();

    const id = nextEventId();
    expect(await deliverV2(stateChanged(id))).toBe(202);
    // Not this hook's: another Project's change, a type it didn't ask for, a CRM deal, a review request.
    expect(await deliverV2(stateChanged(nextEventId(), OTHER_PROJECT))).toBe(202);
    expect(await deliverV2(invoicePaid(nextEventId()))).toBe(202);
    expect(await deliverV2(dealWon(nextEventId()))).toBe(202);
    await deliverEvent();
    await drain();
    expect((await hooks().readHook()).received).toEqual([{
      eventId: id, type: "project.work_item.state_changed", workspaceId: WS,
      resource: { kind: "project/issue", id: ISSUE }, revision: "5", dataVersion: 1,
      data: stateChanged(id).data, projectRead: "PROOF",
    }]);
    expect((await hooks().readHook()).observations[0]).toEqual({
      title: "Received an InferOps event",
      subresources: [projectId(), `tenant/${COMPANY}/workspace/${WS}/event/${id}`],
    });
    // The event was read again from InferOps, in its workspace, with the owner's own token.
    const read = seen.find(r => r.path === `/dispatch/events/${id}`)!;
    expect(read.headers["x-workspace-id"]).toBe(WS);
    expect(read.headers.authorization).toMatch(/\.owner\./);
  });

  it("the default hook still receives only review requests", async () => {
    await subscribed();
    expect(await hooks().enableHook(WS)).toBeNull();
    expect(await deliverV2(stateChanged(nextEventId()))).toBe(202);
    await drain();
    expect((await hooks().readHook()).received).toEqual([]);
  });

  it("delivers nothing the person can't read now, or that InferOps no longer answers the same", async () => {
    await subscribed(["project.work_item.state_changed", "invoice.invoice.paid"]);
    expect(await hooks().enableHook(WS)).toBeNull();
    // InferOps doesn't answer it (another Space, or gone).
    const gone = nextEventId();
    expect(await deliverV2(stateChanged(gone))).toBe(202);
    busEvents.delete(gone);
    // InferOps answers it for another Project than the delivery said.
    const moved = nextEventId();
    expect(await deliverV2(invoicePaid(moved))).toBe(202);
    busEvents.set(moved, { ...invoicePaid(moved), data: { projectId: OTHER_PROJECT, workItemId: null } });
    await drain();
    expect((await hooks().readHook()).received).toEqual([]);
    // A revoked grant: nothing either.
    grantRevoked.add("owner");
    expect(await deliverV2(invoicePaid(nextEventId()))).toBe(202);
    await drain();
    expect((await hooks().readHook()).received).toEqual([]);
    expect((await hooks().readHook()).observations).toEqual([]);
  });

  it("D-13: a Project hook may subscribe to exactly these types; the CRM types are accepted but never hookable", () => {
    expect(PROJECT_HOOK_TYPES.toSorted()).toEqual([
      "invoice.invoice.overdue", "invoice.invoice.paid", "project.gate.approval_requested", "project.gate.failed",
      "project.gate.passed", "project.location.review_requested", "project.project.created",
      "project.work_item.created", "project.work_item.state_changed",
    ]);
    expect(Object.keys(BUSINESS_EVENT_KINDS)).toContain("crm.deal.stage_changed");
    expect(Object.keys(BUSINESS_EVENT_KINDS)).toContain("crm.lead.proposed");
    expect(PROJECT_HOOK_TYPES).not.toContain("crm.deal.stage_changed");
    expect(PROJECT_HOOK_TYPES).not.toContain("crm.lead.proposed");
  });

  it("D-13: a CRM deal and an invoice with no project are acknowledged, and no hook receives them", async () => {
    await subscribed([...PROJECT_HOOK_TYPES]);
    expect(await hooks().enableHook(WS)).toBeNull();
    const deal = nextEventId();
    const unprojected = nextEventId();
    expect(await deliverV2(dealWon(deal))).toBe(202);
    expect(await deliverV2(eventV2(unprojected, "invoice.invoice.paid", "invoice/invoice", INVOICE,
      { projectId: null, workItemId: null }))).toBe(202);
    // The control: this Project's paid invoice, delivered after them, is the only one received.
    const paid = nextEventId();
    expect(await deliverV2(invoicePaid(paid))).toBe(202);
    await drain();
    expect((await hooks().readHook()).received.map((r: { eventId: string }) => r.eventId)).toEqual([paid]);
    // Acknowledged once: the same id again is a duplicate, so InferOps doesn't retry it.
    expect(await deliverV2(dealWon(deal))).toBe(202);
  });

  it("refuses a subscription to types it doesn't list, before the user is asked", async () => {
    for (const types of [[], ["crm.deal.stage_changed"], ["project.work_item.state_changed", "nope"]]) {
      expect((await subscribed(types)).error, JSON.stringify(types)).toMatch(/types must name/);
    }
  });

  describe("the attention authority on business targets", () => {
    const issue = { tenantId: COMPANY, kind: "project/issue", id: ISSUE };
    it("opens an issue under the recipient's connection and stops when the grant disappears", async () => {
      const owner = await connect("owner");
      const ownerS = (await hooks().subjectOf(owner.label))!;
      const address = `inferops://acme.operations/project/issue/${ISSUE}`;
      expect(await attention("open", ownerS, issue)).toEqual({
        url: `https://work.example.test/r?${new URLSearchParams({ ref: address })}`,
      });
      expect(resolveCalls).toEqual([{ who: "owner", address }]);
      expect(await attention("open", ownerS, { ...issue, tenantId: OTHER_COMPANY })).toBeNull();
      expect(await attention("open", ownerS, { ...issue, id: INVOICE })).toBeNull();
      grantRevoked.add("owner");
      expect(await attention("open", ownerS, issue)).toBeNull();
    });

    // InferOS ships before InferOps serves v2 (inferops#3244): the issue can't open yet, and every
    // version 1 record still does.
    it("an InferOps without the v2 resolver refuses the issue and still opens version 1 records", async () => {
      const owner = await connect("owner");
      const ownerS = (await hooks().subjectOf(owner.label))!;
      const realFetch = globalThis.fetch;
      const asked: string[] = [];
      vi.stubGlobal("fetch", async (input: RequestInfo, init?: RequestInit) => {
        const { pathname } = new URL(typeof input === "string" ? input : (input as Request).url);
        if (pathname.startsWith("/resources/")) asked.push(pathname);
        return pathname === "/resources/resolve/v2"
          ? Response.json({ error: { code: "NOT_FOUND" } }, { status: 404 })
          : realFetch(input, init);
      });
      expect(await attention("open", ownerS, { tenantId: COMPANY, kind: "project/location", id: LOC }))
        .toEqual({ url: `https://work.example.test/r/project/location/${LOC}` });
      expect(await attention("open", ownerS, { tenantId: COMPANY, kind: "project/project", id: PROJECT }))
        .toEqual({ url: `https://work.example.test/r/project/project/${PROJECT}` });
      expect(asked).toEqual(["/resources/resolve", "/resources/resolve"]);
      expect(await attention("open", ownerS, issue)).toBeNull();
      // Never retried on version 1, which would answer for a kind it doesn't know.
      expect(new Set(asked.slice(2))).toEqual(new Set(["/resources/resolve/v2"]));
      // Still theirs, so the reminder stays and opens once InferOps serves v2.
      expect(await attention("visible", ownerS, [issue])).toEqual([true]);
      vi.stubGlobal("fetch", realFetch);
      expect(await attention("open", ownerS, issue)).toMatchObject({ url: expect.stringContaining("/r?ref=") });
    });
    const intent = (sourceEventId: string, reason = "work_item_changed", target: Record<string, unknown> = issue) => ({
      v: 2, sourceEventId, reason, target,
      audience: { kind: "permission-holders", workspaceId: WS, permission: "issue:read" },
    });

    it("verifyEvent: through event.get, true only for an event of the reason's types about the target", async () => {
      const owner = await connect("owner");
      const ws = { workspaceId: "w", spaceId: WS, owner: (await hooks().subjectOf(owner.label))! };
      const id = nextEventId();
      busEvents.set(id, stateChanged(id));
      expect(await attention("verifyEvent", ws, intent(id))).toBe(true);
      const read = seen.find(r => r.path === `/dispatch/events/${id}`)!;
      expect(read.headers["x-workspace-id"]).toBe(WS);
      expect(read.headers.authorization).toMatch(/\.owner\./);
      expect(await attention("verifyEvent", ws, intent(id, "invoice_paid"))).toBe(false);
      expect(await attention("verifyEvent", ws, intent(id, "mentioned"))).toBe(false);
      expect(await attention("verifyEvent", ws, intent(id, "work_item_changed", { ...issue, id: INVOICE }))).toBe(false);
      expect(await attention("verifyEvent", ws, intent(nextEventId()))).toBe(false);
      const paid = nextEventId();
      busEvents.set(paid, invoicePaid(paid));
      expect(await attention("verifyEvent", ws,
        intent(paid, "invoice_overdue", { tenantId: COMPANY, kind: "invoice/invoice", id: INVOICE }))).toBe(false);
      expect(await attention("verifyEvent", ws,
        intent(paid, "invoice_paid", { tenantId: COMPANY, kind: "invoice/invoice", id: INVOICE }))).toBe(true);
      grantRevoked.add("owner");
      expect(await attention("verifyEvent", ws, intent(id))).toBe(false);
    });

    it("sees and labels a work item and an invoice with the person's own rights; a deal is seen by nobody", async () => {
      const owner = await connect("owner");
      const ownerS = (await hooks().subjectOf(owner.label))!;
      const invoice = { tenantId: COMPANY, kind: "invoice/invoice", id: INVOICE };
      const deal = { tenantId: COMPANY, kind: "crm/deal", id: DEAL };
      expect(await attention("visible", ownerS, [issue, invoice, deal])).toEqual([true, true, false]);
      expect(await attention("describe", ownerS, [issue, invoice, deal]))
        .toEqual(["PROOF-12 Wire the panel", "Invoice 1042", null]);
      grantRevoked.add("owner");
      expect(await attention("visible", ownerS, [issue, invoice])).toEqual([false, false]);
    });
  });
});

/** A gate approval request (FAC-409): the one type InferOps sends as committed-event v3. */
const approvalRequested = (eventId: string, over: Record<string, unknown> = {}) => ({
  ...eventV2(eventId, "project.gate.approval_requested", "project/gate-record", GATE_RECORD,
    { gateId: "00000000-0000-4000-8000-00000000a272", kind: "approval", projectId: PROJECT, workItemId: ISSUE }),
  v: 3, ...over,
});

describe("gate approval requests (FAC-409)", () => {
  async function subscribed(types?: string[]) {
    await hooks().resetHook();
    const owner = await connect("owner");
    const key = `ev-${++eventCounter}`;
    await hooks().open(owner.label, ADDRESS, key);
    const bound = await hooks().subscribe(key, types);
    return { description: bound.description?.description, error: bound.error };
  }

  it("checks v3 against the pinned fixtures: only v3's own types, and a v2 type stays v2", () => {
    expect(Object.keys(BUSINESS_EVENT_KINDS_V3)).toEqual(["project.gate.approval_requested"]);
    let own = 0;
    for (const { name, value } of committedEventV3Fixtures.valid) {
      const v3Only = Object.hasOwn(BUSINESS_EVENT_KINDS_V3, (value as { type: string }).type);
      if (v3Only) own++;
      expect(isCommittedEventV3(value), name).toBe(v3Only);
    }
    expect(own).toBeGreaterThan(0);
    for (const { name, value } of committedEventV3Fixtures.invalid) expect(isCommittedEventV3(value), name).toBe(false);
    const id = nextEventId();
    expect(isCommittedEventV3(approvalRequested(id))).toBe(true);
    expect(isCommittedEventV2(approvalRequested(id))).toBe(false);
    expect(isCommittedEventV3({ ...approvalRequested(id), v: 2 })).toBe(false);
    expect(isCommittedEventV3({ ...stateChanged(id), v: 3 })).toBe(false);
    expect(isCommittedEventV3(approvalRequested(id, { resource: { tenantId: COMPANY, kind: "project/issue", id: ISSUE } })))
      .toBe(false);
  });

  it("a hook that asked for approval requests receives its Project's, and a v2 type sent as v3 is refused", async () => {
    const bound = await subscribed(["project.gate.approval_requested"]);
    expect(bound.description).toMatch(/an approval is asked for on a gate in this Project/);
    expect(await hooks().enableHook(WS)).toBeNull();
    const id = nextEventId();
    expect(await deliverV2(approvalRequested(id))).toBe(202);
    expect(await deliverV2(approvalRequested(nextEventId(), { v: 2 }))).toBe(400);
    expect(await deliverV2({ ...stateChanged(nextEventId()), v: 3 })).toBe(400);
    await drain();
    const received = (await hooks().readHook()).received as { eventId: string; type: string; resource: unknown }[];
    expect(received.map(r => [r.eventId, r.type])).toEqual([[id, "project.gate.approval_requested"]]);
    expect(received[0]!.resource).toEqual({ kind: "project/gate-record", id: GATE_RECORD });
  });

  describe("the attention authority on a gate record", () => {
    const gate = { tenantId: COMPANY, kind: "project/gate-record", id: GATE_RECORD };
    const intent = (sourceEventId: string, reason = "gate_approval_requested") => ({
      v: 3, sourceEventId, reason, target: gate,
      audience: { kind: "permission-holders", workspaceId: WS, permission: "gate:approve" },
    });

    it("verifyEvent: true only for the approval request on that record, never its outcome", async () => {
      const owner = await connect("owner");
      const ws = { workspaceId: "w", spaceId: WS, owner: (await hooks().subjectOf(owner.label))! };
      const id = nextEventId();
      busEvents.set(id, approvalRequested(id));
      expect(await attention("verifyEvent", ws, intent(id))).toBe(true);
      expect(await attention("verifyEvent", ws, intent(id, "review_reply_drafted"))).toBe(false);
      const passed = nextEventId();
      busEvents.set(passed, eventV2(passed, "project.gate.passed", "project/gate-record", GATE_RECORD,
        { gateId: "00000000-0000-4000-8000-00000000a272", kind: "approval", projectId: PROJECT, workItemId: ISSUE }));
      expect(await attention("verifyEvent", ws, intent(passed))).toBe(false);
      expect(await attention("verifyEvent", ws, { ...intent(id), target: { ...gate, id: ISSUE } })).toBe(false);
    });

    it("sees, labels and opens it with the person's own rights: the gate's name, and its Project's page", async () => {
      const owner = await connect("owner");
      const ownerS = (await hooks().subjectOf(owner.label))!;
      const draft = { tenantId: COMPANY, kind: "review/reply-draft", id: GATE_RECORD };
      expect(await attention("visible", ownerS, [gate, draft])).toEqual([true, false]);
      expect(await attention("describe", ownerS, [gate, draft])).toEqual(["Gate: Owner sign-off", null]);
      expect(await attention("open", ownerS, gate))
        .toEqual({ url: `https://work.example.test/r/project/project/${PROJECT}` });
      grantRevoked.add("owner");
      expect(await attention("visible", ownerS, [gate])).toEqual([false]);
      expect(await attention("open", ownerS, gate)).toBeNull();
    });

    it("eligible: the gate's approvers as InferOps says, whatever permission the intent names (round 1)", async () => {
      const ownerS = (await hooks().subjectOf((await connect("owner")).label))!;
      const observerS = (await hooks().subjectOf((await connect("observer")).label))!;
      const id = nextEventId();
      // A permission both hold (location:read): still only the owner, who may approve.
      const readOnly = { ...intent(id), audience: { ...intent(id).audience, permission: "location:read" } };
      expect(await attention("eligible", readOnly, [ownerS, observerS])).toEqual([ownerS]);
      // A permission neither holds here: the owner may approve, so is still told.
      expect(await attention("eligible", intent(id), [ownerS, observerS])).toEqual([ownerS]);
      // Another reason keeps its own rule: the permission it names, and seeing the target.
      const other = { ...readOnly, reason: "review_reply_drafted" };
      expect(await attention("eligible", other, [ownerS, observerS])).toEqual([ownerS, observerS]);
    });

    it("requested: the open approval requests a person may give, from each of their workspaces", async () => {
      const ownerS = (await hooks().subjectOf((await connect("owner")).label))!;
      const observerS = (await hooks().subjectOf((await connect("observer")).label))!;
      expect(await attention("requested", ownerS)).toEqual([]);
      const id = nextEventId();
      approvalRequestEvent = id;
      expect(await attention("requested", ownerS)).toEqual([{ v: 3, sourceEventId: id,
        reason: "gate_approval_requested", target: gate, createdAt: "2026-12-06T16:00:00.000Z" }]);
      expect(await attention("requested", observerS)).toEqual([]);
      const stranger = { issuer: "https://elsewhere.test", subject: "nobody" };
      expect(await attention("requested", stranger)).toEqual([]);
      grantRevoked.add("owner");
      expect(await attention("requested", ownerS)).toEqual([]);
    });
  });
});

// ── FAC-296 part 2: the InferLab edge ─────────────────────────────────────────────────────────
// The connect popup goes to the dev sign-in proxy when one is set (gatekeeper-inferlab serves it),
// and every call to InferLab and InferOps carries the edge secret when the deployment has one:
// the code exchange, refresh, logout and every API request. Same tokens, same pipeline.
describe("the InferLab edge (FAC-296)", () => {
  const PROXY = "http://127.0.0.1:23381";
  const SECRET = "edge_secret-0123456789abcdefABCDEF0123";
  const getWith = (url: string, e: Partial<Env>) =>
    worker.fetch(new Request(url, { redirect: "manual" }), { ...env, ...e } as Env, ctx);

  it("sends the connect popup to the proxy when set; the redirect URI stays this gatekeeper's", async () => {
    const attemptId = env.CONNECT_ATTEMPT.newUniqueId().toString();
    const nonce = (++counter).toString(16).padStart(64, "c");
    await hooks().startAttempt(attemptId, nonce, `edge-${counter}`);
    const first = await getWith(`${BASE}/${attemptId}/${nonce}`, { INFERLAB_AUTHORIZE_ORIGIN: PROXY });
    expect(first.status).toBe(302);
    const authorize = new URL(first.headers.get("location")!);
    expect(authorize.origin).toBe(PROXY);
    expect(authorize.pathname).toBe("/authorize");
    expect(authorize.searchParams.get("redirect_uri")).toBe(`${BASE}/oauth`);
  });

  it("every call to InferLab carries the edge secret when set, and only then", async () => {
    const seen: { path: string; edge: string | null }[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input.url);
      seen.push({ path: url.pathname, edge: new Headers(init?.headers).get("x-inferos-edge") });
      if (url.pathname === "/auth/token" || url.pathname === "/auth/refresh") {
        return Response.json({
          token: "a.eyJleHAiOjF9.s", refreshToken: "r2",
          user: { id: "00000000-0000-4000-8000-000000000101", tenantId: COMPANY },
        });
      }
      if (url.pathname === "/auth/logout") return new Response(null, { status: 204 });
      return Response.json({ ok: true });
    });
    for (const edge of [SECRET, undefined]) {
      seen.length = 0;
      const target = { origin: ORIGIN, ...(edge ? { edge } : {}) };
      const { grant, identity } = await exchangeCode(target, "code", "verifier", `${BASE}/oauth`);
      expect(identity.issuer).toBe(ORIGIN);
      await refreshGrant(target, grant);
      await logout(target, "r2");
      await apiRequest(target, "a", "/workspaces");
      expect(seen.map(s => s.path)).toEqual(["/auth/token", "/auth/refresh", "/auth/logout", "/workspaces"]);
      expect(seen.every(s => s.edge === (edge ?? null))).toBe(true);
    }
  });

  it("a set but malformed proxy origin, or the InferLab origin itself, turns the connection off", () => {
    const base = { INFERLAB_AUTH_ORIGIN: ORIGIN, INFEROPS_COMPANY: COMPANY, BASE_URL: BASE };
    for (const bad of ["not a url", `${PROXY}/path`, ORIGIN]) {
      expect(readConfig({ ...base, INFERLAB_AUTHORIZE_ORIGIN: bad }), bad)
        .toEqual({ off: NOT_CONFIGURED.authorizeOrigin });
    }
    const config = readConfig({ ...base, INFERLAB_AUTHORIZE_ORIGIN: PROXY, INFEROPS_EDGE_SECRET: SECRET });
    expect(config).toMatchObject({ authorizeOrigin: PROXY, edge: SECRET });
    expect("off" in config ? null : inferLabTarget(config)).toEqual({ origin: ORIGIN, edge: SECRET });
    expect(readConfig({ ...base, INFEROPS_EDGE_SECRET: "short" })).not.toHaveProperty("edge");
  });

  // Every request to InferLab goes through the kit's inferLabFetch: a new `fetch(` call in this
  // package would reach InferLab without the edge header, so it fails here first.
  it("no source file calls the global fetch directly", () => {
    const sources = import.meta.glob("../src/**/*.ts", { query: "?raw", import: "default", eager: true });
    expect(Object.keys(sources).length).toBeGreaterThan(4);
    const offenders = Object.entries(sources)
      .filter(([path]) => !path.includes("/generated/"))
      .filter(([, text]) => /(?<![.\w]|async )fetch\s*\(|globalThis\.fetch|=\s*fetch\b/m.test(text))
      .map(([path]) => path);
    expect(offenders).toEqual([]);
  });
});


describe("built-in inferlab MCP", () => {
  it("defaults to the same environment and refuses unsafe endpoint overrides", () => {
    expect(inferlabMcpEndpoint({ INFERLAB_AUTH_ORIGIN: "https://auth.dev.inferlab.io" }))
      .toBe("https://mcp.dev.inferlab.io/mcp");
    for (const endpoint of ["http://example.com/mcp", "https://user:secret@example.com/mcp", "https://example.com/mcp?space=other"]) {
      expect(() => inferlabMcpEndpoint({ INFERLAB_AUTH_ORIGIN: ORIGIN, INFERLAB_MCP_URL: endpoint })).toThrow();
    }
    expect(parseInferlabMcpResource("inferlab-mcp://acme.operations/#tool=read_wiki")?.scope.tools).toEqual(["read_wiki"]);
    expect(parseInferlabMcpResource("inferlab-mcp://acme.operations/other")).toBeNull();
    expect(parseInferlabMcpResource("infercrm://acme.operations/")?.scope.tools)
      .toContain("crm_company_list");
    expect(() => parseInferlabMcpResource("infercrm://acme.operations/#tool=read_wiki")).toThrow(/non-CRM/);
    expect(parseInferlabMcpResource("infercrm://acme.operations/#tool=crm_contact_get")?.scope.tools)
      .toEqual(["crm_contact_get"]);
  });

  it("uses the owner's Space and queues an exact write until approval", async () => {
    const { label } = await connect("owner");
    const h = hooks();
    await h.open(label, "inferlab-mcp://acme.operations/", "mcp");
    expect(await h.call("mcp", "callTool", "read_wiki", {})).toMatchObject({ value: { status: "ok", text: "wiki" } });
    expect(await h.call("mcp", "callTool", "write_section", { text: "draft" })).toMatchObject({ value: { status: "pending" } });
    expect(mcpWrites).toBe(0);
    const log = await h.log("mcp");
    expect(log.observations[0]?.subresources).toEqual([`space/${WS}`]);
    expect(log.actions).toHaveLength(1);
    expect(await h.apply("mcp", log.actions[0]!.id)).toBeNull();
    expect(mcpWrites).toBe(1);
    expect(seen.filter(request => request.path === "/mcp").every(request => request.headers["x-workspace-id"] === WS)).toBe(true);
  });

  it("refuses other Spaces, tools outside the grant, and revoked cached or queued work", async () => {
    const { label } = await connect("owner");
    const h = hooks();
    expect(await h.bind(label, "inferlab-mcp://other.operations/")).toHaveProperty("error");
    expect(await h.bind(label, "inferlab-mcp://acme.missing/")).toHaveProperty("error");
    await h.open(label, "inferlab-mcp://acme.operations/#tool=write_section", "scoped-mcp");
    expect(await h.call("scoped-mcp", "callTool", "read_wiki", {})).toHaveProperty("error");
    await h.call("scoped-mcp", "callTool", "write_section", { text: "draft" });
    const log = await h.log("scoped-mcp");
    mcpRevoked = true;
    expect(await h.call("scoped-mcp", "listTools")).toHaveProperty("error");
    expect(await h.call("scoped-mcp", "getActionResult", log.actions[0]!.id)).toHaveProperty("error");
    expect(await h.apply("scoped-mcp", log.actions[0]!.id)).toMatch(/Space|access/);
    expect(mcpWrites).toBe(0);
  });
});


describe("sharing an MCP app's reads with a collaborator (FAC-413)", () => {
  const tool = (name: string, ws = WS, company = COMPANY) => mcpToolSubresource(company, ws, name);
  /** Binds `url` as the owner, makes one read, and returns what that read reported. */
  async function readAsOwner(url: string, key: string, read = "issue_list"): Promise<string[]> {
    const owner = await connect("owner");
    await hooks().open(owner.label, url, key);
    expect(await hooks().call(key, "callTool", read, {})).toMatchObject({ value: { status: "ok" } });
    const log = await hooks().log(key);
    return log.observations.at(-1)!.subresources!;
  }
  const listedBy = (who: Who) => seen.filter(r => r.path === "/mcp" && (r.body as { method?: string })?.method === "tools/list"
    && tokens.get(r.headers.authorization?.replace(/^Bearer /, "") ?? "") === who);

  it("shows a named InferOps tool's reads to a collaborator whose own connection lists it, and to nobody else", async () => {
    const subresources = await readAsOwner("inferlab-mcp://acme.operations/#tool=issue_list", "share-1");
    expect(subresources).toEqual([tool("issue_list")]);
    const observer = await connect("observer");
    const nomember = await connect("nomember");
    seen = [];
    expect(await hooks().verifyThroughUsers("share-1", [observer.label, nomember.label], subresources))
      .toEqual([observer.label]);
    // Asked with the observer's own token, in the binding's Space.
    expect(listedBy("observer").length).toBeGreaterThan(0);
    expect(listedBy("observer").every(r => r.headers["x-workspace-id"] === WS)).toBe(true);
    expect(listedBy("owner")).toEqual([]);
    // The owner's binding works as before.
    expect(await hooks().call("share-1", "callTool", "issue_list", {})).toMatchObject({ value: { status: "ok" } });
  });

  it("needs every named tool: one the collaborator can't call admits nobody", async () => {
    const observer = await connect("observer");
    const both = await readAsOwner("inferlab-mcp://acme.operations/#tool=issue_list&tool=issue_update", "share-3");
    expect(both).toEqual([tool("issue_list"), tool("issue_update")]);
    expect(await hooks().verify("share-3", [observer.label], both)).toEqual([]);
  });

  it("never shares a lens-scoped or InferMind tool, even to someone who lists it", async () => {
    const observer = await connect("observer");
    for (const [name, key] of [["widget_search", "share-4"], ["read_wiki", "share-5"]] as const) {
      const subresources = await readAsOwner(`inferlab-mcp://acme.operations/#tool=${name}`, key, name);
      expect(await hooks().verify(key, [observer.label], subresources)).toEqual([]);
    }
  });

  it("admits for an app using only tools whose result depends only on their declared permission", async () => {
    const subresources = await readAsOwner("inferlab-mcp://acme.operations/#tool=issue_list&tool=project_read", "share-r1a");
    const observer = await connect("observer");
    expect(await hooks().verify("share-r1a", [observer.label], subresources)).toEqual([observer.label]);
  });

  it("round 1: never shares a tool whose result the owner's other permissions shape", async () => {
    // The collaborator lists crm_customer_get (they hold crm-company:read), but its result includes
    // the owner's work items and invoices, which their grant may deny.
    const subresources = await readAsOwner("inferlab-mcp://acme.operations/#tool=crm_customer_get", "share-r1b",
      "crm_customer_get");
    const observer = await connect("observer");
    expect(await hooks().verify("share-r1b", [observer.label], subresources)).toEqual([]);
    // One such tool beside a bounded one admits nobody either.
    const both = await readAsOwner("inferlab-mcp://acme.operations/#tool=issue_list&tool=crm_customer_get", "share-r1c");
    expect(await hooks().verify("share-r1c", [observer.label], both)).toEqual([]);
  });

  it("round 1: a tool InferOps leaves out of its reviewed list (project_list) is owner-only", async () => {
    const observer = await connect("observer");
    const alone = await readAsOwner("inferlab-mcp://acme.operations/#tool=project_list", "share-r1h", "project_list");
    expect(await hooks().verify("share-r1h", [observer.label], alone)).toEqual([]);
    const both = await readAsOwner("inferlab-mcp://acme.operations/#tool=issue_list&tool=project_list", "share-r1i");
    expect(await hooks().verify("share-r1i", [observer.label], both)).toEqual([]);
  });

  it("round 1: a bounded claim never outweighs lens scope or the product", async () => {
    const observer = await connect("observer");
    const lens = await readAsOwner("inferlab-mcp://acme.operations/#tool=lens_bounded", "share-r1f", "lens_bounded");
    expect(await hooks().verify("share-r1f", [observer.label], lens)).toEqual([]);
    const mind = await readAsOwner("inferlab-mcp://acme.operations/#tool=mind_bounded", "share-r1g", "mind_bounded");
    expect(await hooks().verify("share-r1g", [observer.label], mind)).toEqual([]);
  });

  it("round 1: a tool InferOps says nothing about, or a write, is never shared", async () => {
    const observer = await connect("observer");
    const fresh = await readAsOwner("inferlab-mcp://acme.operations/#tool=fresh_tool", "share-r1d", "fresh_tool");
    expect(await hooks().verify("share-r1d", [observer.label], fresh)).toEqual([]);
    const write = await readAsOwner("inferlab-mcp://acme.operations/#tool=issue_list&tool=issue_close", "share-r1e");
    expect(await hooks().verify("share-r1e", [observer.label], write)).toEqual([]);
  });

  it("never shares when InferOps doesn't state the facts", async () => {
    const subresources = await readAsOwner("inferlab-mcp://acme.operations/#tool=issue_list", "share-6");
    const observer = await connect("observer");
    mcpNoMeta = true;
    expect(await hooks().verify("share-6", [observer.label], subresources)).toEqual([]);
  });

  it("keeps whole-Space and InferCRM bindings owner-only", async () => {
    const observer = await connect("observer");
    const space = await readAsOwner("inferlab-mcp://acme.operations/", "share-7");
    expect(space).toEqual([`space/${WS}`]);
    expect(await hooks().verify("share-7", [observer.label], space)).toEqual([]);
  });

  it("treats a refused grant as no and an outage as unknown", async () => {
    const subresources = await readAsOwner("inferlab-mcp://acme.operations/#tool=issue_list", "share-8");
    const observer = await connect("observer");
    grantRevoked.add("observer");
    expect(await hooks().verify("share-8", [observer.label], subresources)).toEqual([]);
    grantRevoked.delete("observer");
    mcpOutage = true;
    expect(await hooks().verify("share-8", [observer.label], subresources)).toMatch(/503/);
  });

  it("refuses ids the binding never reported: another tool, Space or company", async () => {
    await readAsOwner("inferlab-mcp://acme.operations/#tool=issue_list", "share-9");
    const observer = await connect("observer");
    for (const id of [tool("issue_update"), tool("issue_list", WS2), tool("issue_list", WS, OTHER_COMPANY), `space/${WS}`]) {
      expect(await hooks().verify("share-9", [observer.label], [id])).toMatch(/Unknown MCP resource/);
    }
  });

  it("decodes only well-formed tool ids", () => {
    expect(parseReported(tool("issue_list"))).toEqual({ kind: "mcp-tool", tenantId: COMPANY, workspaceId: WS, id: "issue_list" });
    expect(() => parseReported(tool("x".repeat(10_000)))).toThrow(/never reports/);
    expect(() => parseReported(`tenant/${COMPANY}/workspace/not-a-uuid/mcp-tool/issue_list`)).toThrow(/never reports/);
  });
});

describe("requestReviewWithReceipt", () => {
  const intent = "00000000-0000-4000-8000-00000000b101";
  it("deduplicates the intent and returns the exact committed source receipt across reads", async () => {
    const { label } = await connect("owner");
    await hooks().open(label, ADDRESS, "receipt-1");
    const first = await call("receipt-1", "requestReviewWithReceipt", LOC, "3", intent);
    expect(first.error).toBeUndefined();
    expect(first.value).toMatchObject({ id: intent, result: { status: "pending" } });
    await call("receipt-1", "requestReviewWithReceipt", LOC, "3", intent);
    expect((await hooks().log("receipt-1")).actions).toHaveLength(1);
    expect((await call("receipt-1", "requestReviewWithReceipt", LOC, "2", intent)).error).toMatch(/IdempotencyConflict/);
    const id = (await hooks().log("receipt-1")).actions[0]!.id;
    expect(await hooks().apply("receipt-1", id)).toBeNull();
    expect((await call("receipt-1", "getReviewRequest", intent)).value).toMatchObject({ result: {
      status: "committed", receipt: { status: "committed", eventId: EVENT, revision: "4", resource: ref("project/location", LOC) },
    } });
    expect(await hooks().apply("receipt-1", id)).toBeNull();
    expect(seen.filter(s => s.method === "POST" && s.path.endsWith("/review-request"))).toHaveLength(1);
    await hooks().revoke(label);
    expect((await call("receipt-1", "getReviewRequest", intent)).error).toMatch(/ConnectionExpired|not connected/);
  });
  it("keeps malformed commit outcomes unknown and retries the same source key without a second effect", async () => {
    const { label } = await connect("owner");
    await hooks().open(label, ADDRESS, "receipt-2");
    await call("receipt-2", "requestReviewWithReceipt", LOC, "3", intent);
    const id = (await hooks().log("receipt-2")).actions[0]!.id;
    malformedNextReview = true;
    expect(await hooks().apply("receipt-2", id)).toMatch(/unknown/);
    expect((await call("receipt-2", "getReviewRequest", intent)).value).toMatchObject({ result: { status: "unknown" } });
    await call("receipt-2", "requestReviewWithReceipt", LOC, "3", intent);
    expect(await hooks().apply("receipt-2", id)).toBeNull();
    expect(revision).toBe(4);
    const posts = seen.filter(s => s.method === "POST" && s.path.endsWith("/review-request"));
    expect(posts).toHaveLength(2);
    expect(posts[0]!.headers["x-idempotency-key"]).toBe(posts[1]!.headers["x-idempotency-key"]);
  });
});

// ── A Space connection, read-only (FAC-408 D-13) ───────────────────────────────────────────────
describe("Space connections (FAC-408 D-13)", () => {
  const SPACE_ADDRESS = "inferops://acme.operations/space";
  const SPACE_PATTERN = "inferops://*.*/space";
  const spaceCtx = { exports: { ConnectAttempt: env.CONNECT_ATTEMPT, OperationsAccount: env.OPERATIONS_ACCOUNT } } as
    unknown as Parameters<typeof worker.fetch>[2];
  const getSpace = (url: string) => worker.fetch(new Request(url, { redirect: "manual" }), env as Env, spaceCtx);
  let codes = 0;

  /**
   * The owner chooses the Space in the configurator and asks for it; InferLab's Connected apps (the
   * fake) issues a code for what the hand-off URL carried, as a person confirming would; the browser
   * returns to the callback. Returns what each leg saw; nothing is committed.
   */
  async function handoff(label: string, who: Who = "owner") {
    expect((await hooks().spaceConfigurator(label, "choose", SPACE_ADDRESS)).error).toBeUndefined();
    const ensured = await hooks().ensureResources(label, [SPACE_PATTERN]);
    const url = new URL(ensured.url!);
    const code = `space-code-${++codes}`;
    spaceCodes.set(code, { who, challenge: url.searchParams.get("code_challenge")!, used: false,
      redirectUri: url.searchParams.get("redirect_uri")!, state: url.searchParams.get("state")!,
      spaceId: url.searchParams.get("space")! });
    const before = (await hooks().stagedFor(label)).length;
    const page = await getSpace(`${BASE}/space-connection?code=${code}&state=${encodeURIComponent(url.searchParams.get("state")!)}`);
    const stages = await hooks().stagedFor(label);
    return { url, code, page, stageId: stages.length > before ? stages.at(-1)! : null };
  }

  /**
   * A later disconnect of an account a disconnect already emptied: the Workshop keeps the account's
   * stub, so it calls the account directly. The error it reports, or null.
   */
  async function revokeAgain(accountId: string): Promise<string | null> {
    return runInDurableObject(env.OPERATIONS_ACCOUNT.get(env.OPERATIONS_ACCOUNT.idFromString(accountId)),
      (instance: { revoke(): Promise<void> }) => instance.revoke().then(() => null, (e: Error) => e.message));
  }

  /** The owner, connected company-wide, then to the Space, committed. */
  async function connected() {
    const owner = await connect("owner");
    const leg = await handoff(owner.label);
    expect(await hooks().commitReconnect(owner.label, leg.stageId!)).toBeNull();
    return { label: owner.label, ...leg };
  }

  it("is offered only where it is configured, and its picker accepts exactly the addresses the server binds", async () => {
    const { readSpaceConfig, SPACE_NOT_CONFIGURED } = await import("../src/config.js");
    const { parseSpaceAddress } = await import("../src/space-connection.js");
    expect(readSpaceConfig({})).toEqual({ off: SPACE_NOT_CONFIGURED.appOrigin });
    expect(readSpaceConfig({ INFERLAB_APP_ORIGIN: "http://localhost:3000", INFERLAB_SPACE_CONNECTION_KEY: btoa("short") }))
      .toEqual({ off: SPACE_NOT_CONFIGURED.key });
    const source = await import("../src/configurator/space-configurator-ui.js");
    const spec = source.default as unknown as { isReady(c: { values: { address: string; connected?: string } }): boolean };
    for (const address of [SPACE_ADDRESS, "inferops://acme.field/space", "inferops://ACME.operations/space",
      "inferops://acme.operations/space/x", `inferops://acme.operations/project/project/${PROJECT}`, ""]) {
      expect(spec.isReady({ values: { address, connected: "yes" } }), address).toBe(parseSpaceAddress(address) !== null);
      // Never ready before the connection is confirmed.
      expect(spec.isReady({ values: { address } })).toBe(false);
    }
  });

  it("hands off to InferLab's confirm with PKCE, exchanges on the back channel, and stays unusable until committed", async () => {
    const owner = await connect("owner");
    expect((await hooks().spaceConfigurator(owner.label, "status", SPACE_ADDRESS)).value).toEqual({ state: "needsConnection" });
    // Another company's or an unheld Space is refused before anything is recorded.
    expect((await hooks().spaceConfigurator(owner.label, "choose", "inferops://other.operations/space")).error).toMatch(/^NotFound/);
    const leg = await handoff(owner.label);
    expect(leg.url.origin + leg.url.pathname).toBe("http://localhost:3000/settings/connected-apps");
    expect(Object.fromEntries(leg.url.searchParams)).toMatchObject({
      client_id: "inferos", redirect_uri: `${BASE}/space-connection`, code_challenge_method: "S256", space: WS,
    });
    expect(leg.url.searchParams.get("state")).toMatch(/^[0-9a-f]{64}\.[0-9a-f]{64}$/);
    expect(leg.page.status).toBe(200);
    const exchange = seen.find(r => r.path === "/auth/space-connection/token")!;
    expect(exchange.body).toMatchObject({ clientId: "inferos", code: leg.code, redirectUri: `${BASE}/space-connection` });
    // Staged, not live: no binding, and the status still asks for it.
    expect(leg.stageId).toMatch(/^[0-9a-f-]{36}$/);
    expect((await hooks().bind(owner.label, SPACE_ADDRESS)).error).toMatch(/Connect this Space in InferLab first/);
    expect(await hooks().commitReconnect(owner.label, leg.stageId!)).toBeNull();
    expect((await hooks().spaceConfigurator(owner.label, "status", SPACE_ADDRESS)).value).toEqual({ state: "connected" });
    expect((await hooks().bind(owner.label, SPACE_ADDRESS)).props).toEqual({ url: SPACE_ADDRESS });
    // A stage commits once; a made-up one is refused.
    expect(await hooks().commitReconnect(owner.label, leg.stageId!)).toMatch(/Disconnect InferLab operations/);
    // Nothing more to ask for once connected.
    expect(await hooks().ensureResources(owner.label, [SPACE_PATTERN])).toEqual({});
  });

  it("the callback completes only the exact state of a live attempt, once", async () => {
    const owner = await connect("owner");
    const leg = await handoff(owner.label);
    // Replayed: the attempt is spent.
    const again = await getSpace(`${BASE}/space-connection?code=${leg.code}&state=${encodeURIComponent(leg.url.searchParams.get("state")!)}`);
    expect(again.status).toBe(400);
    for (const query of ["code=x", "state=nope&code=x", `state=${"a".repeat(64)}.${"b".repeat(64)}&code=x`,
      `state=${encodeURIComponent(leg.url.searchParams.get("state")!)}&state=x&code=y`]) {
      expect((await getSpace(`${BASE}/space-connection?${query}`)).status, query).toBe(400);
    }
    // InferLab refusing the exchange (a code it didn't issue) stages nothing.
    expect((await hooks().spaceConfigurator(owner.label, "choose", SPACE_ADDRESS)).error).toBeUndefined();
    const url = new URL((await hooks().ensureResources(owner.label, [SPACE_PATTERN])).url!);
    const before = (await hooks().stagedFor(owner.label)).length;
    const refused = await getSpace(`${BASE}/space-connection?code=forged&state=${encodeURIComponent(url.searchParams.get("state")!)}`);
    expect(refused.status).toBe(502);
    expect((await hooks().stagedFor(owner.label)).length).toBe(before);
  });

  it("refuses a connection InferLab made for another Space than the one chosen, and signs it out", async () => {
    const owner = await connect("owner");
    expect((await hooks().spaceConfigurator(owner.label, "choose", SPACE_ADDRESS)).error).toBeUndefined();
    const url = new URL((await hooks().ensureResources(owner.label, [SPACE_PATTERN])).url!);
    const code = `space-code-${++codes}`;
    // The owner also holds WS2; InferLab answering for it is not what was chosen.
    spaceCodes.set(code, { who: "owner", challenge: url.searchParams.get("code_challenge")!, used: false,
      redirectUri: url.searchParams.get("redirect_uri")!, state: url.searchParams.get("state")!, spaceId: WS2 });
    const before = (await hooks().stagedFor(owner.label)).length;
    const page = await getSpace(`${BASE}/space-connection?code=${code}&state=${encodeURIComponent(url.searchParams.get("state")!)}`);
    expect(page.status).toBe(502);
    expect(await page.text()).toMatch(/another Space or company/);
    expect((await hooks().stagedFor(owner.label)).length).toBe(before);
    expect([...spaceConnections.values()].at(-1)!.revoked).toBe(true);
  });

  it("refuses a Space connection another InferLab person confirmed, and ends it", async () => {
    // Two people in the same company and Space: the owner's account, the observer signed in to
    // InferLab when the confirm was given. The observer's grant must never read as the owner's.
    const owner = await connect("owner");
    const leg = await handoff(owner.label, "observer");
    expect(leg.page.status).toBe(502);
    expect(await leg.page.text()).toMatch(/another person than the one this connection belongs to/);
    expect(leg.stageId).toBeNull();
    const made = [...spaceConnections.values()].at(-1)!;
    expect(made.who).toBe("observer");
    expect(made.revoked).toBe(true);
    // The owner confirming is still accepted.
    const again = await handoff(owner.label);
    expect(again.stageId).not.toBeNull();
    expect(await hooks().commitReconnect(owner.label, again.stageId!)).toBeNull();
  });

  it("refuses a Space token that doesn't name its person, its connection and Space, or is another connection's, and ends it", async () => {
    const owner = await connect("owner");
    for (const bend of ["no-sub", "other-connection", "no-scn"] as const) {
      spaceClaimsBend = bend;
      const leg = await handoff(owner.label);
      expect(leg.page.status, bend).toBe(502);
      expect(await leg.page.text()).toMatch(/incomplete response/);
      expect(leg.stageId).toBeNull();
      expect([...spaceConnections.values()].at(-1)!.revoked, bend).toBe(true);
    }
  });

  it("ends the session when the Workshop can't stage the hand-off, and keeps nothing", async () => {
    const owner = await connect("owner");
    await hooks().failNextReconnect(owner.label);
    const leg = await handoff(owner.label);
    expect(leg.page.status).toBe(502);
    expect(leg.stageId).toBeNull();
    expect([...spaceConnections.values()].at(-1)!.revoked).toBe(true);
    const accountId = await hooks().accountIdOf(owner.label);
    const keys = await runInDurableObject(env.OPERATIONS_ACCOUNT.get(env.OPERATIONS_ACCOUNT.idFromString(accountId)),
      (_i, state) => [...state.storage.kv.list()].map(([k]) => k));
    expect(keys.filter(k => k.startsWith("space-stage:") || k.startsWith("space-conn:"))).toEqual([]);
  });

  it("ends a staged connection nobody confirmed once it can't be committed", async () => {
    const owner = await connect("owner");
    const first = await handoff(owner.label);
    const accountId = await hooks().accountIdOf(owner.label);
    const account = env.OPERATIONS_ACCOUNT.get(env.OPERATIONS_ACCOUNT.idFromString(accountId));
    await runInDurableObject(account, (_i, state) => {
      const key = `space-stage:${first.stageId}`;
      const record = state.storage.kv.get<{ at: number }>(key)!;
      state.storage.kv.put(key, { ...record, at: Date.now() - 11 * 60 * 1000 });
    });
    const firstConnection = [...spaceConnections.values()].at(-1)!;
    expect(firstConnection.revoked).toBe(false);
    await handoff(owner.label);
    expect(firstConnection.revoked).toBe(true);
    expect(await runInDurableObject(account, (_i, state) => state.storage.kv.get(`space-stage:${first.stageId}`)))
      .toBeUndefined();
  });

  it("a sealed grant opens only for its own account and connection", async () => {
    const { seal, unseal } = await import("../src/space-connection.js");
    const key = Uint8Array.from({ length: 32 }, (_, i) => i);
    const grant = { accessToken: "a", refreshToken: "r", accessExpiresAt: 1 };
    const sealed = await seal(key, grant, "account-1:connection-1");
    expect(await unseal(key, sealed, "account-1:connection-1")).toEqual(grant);
    for (const moved of ["account-1:connection-2", "account-2:connection-1", ""]) {
      await expect(unseal(key, sealed, moved), moved).rejects.toThrow();
    }
  });

  it("a disconnect that can't end a Space connection says so, and keeps it to end later", async () => {
    const { label } = await connected();
    const accountId = await hooks().accountIdOf(label);
    const account = env.OPERATIONS_ACCOUNT.get(env.OPERATIONS_ACCOUNT.idFromString(accountId));
    // As with a missing or changed key: the record no longer opens.
    await runInDurableObject(account, (_i, state) => {
      for (const [key, record] of state.storage.kv.list<{ sealed: { iv: string; data: string } }>({ prefix: "space-conn:" })) {
        state.storage.kv.put(key, { ...record, sealed: { ...record.sealed, data: btoa("not this") } });
      }
    });
    expect(await hooks().revokeOutcome(label)).toMatch(/Connected apps/);
    const connection = [...spaceConnections.values()].at(-1)!;
    expect(connection.revoked).toBe(false);
    const keys = await runInDurableObject(account, (_i, state) => [...state.storage.kv.list()].map(([k]) => k));
    expect(keys.filter(k => k.startsWith("space-unended:"))).toHaveLength(1);
    expect(keys.filter(k => k.startsWith("space-conn:") || k.startsWith("space-of:"))).toEqual([]);
  });

  it("a refresh that finishes after a disconnect ends its new tokens, never writes them back", async () => {
    const { label } = await connected();
    const accountId = await hooks().accountIdOf(label);
    await hooks().open(label, SPACE_ADDRESS, "sp-race");
    let release!: () => void;
    holdSpaceRefresh = new Promise<void>(r => { release = r; });
    spaceUnauthorizedOnce = true;
    const reading = call("sp-race", "getBusinessSummary");
    for (let i = 0; i < 200 && !seen.some(r => r.path === "/auth/space-connection/refresh"); i++) {
      await new Promise(r => setTimeout(r, 5));
    }
    expect(seen.some(r => r.path === "/auth/space-connection/refresh")).toBe(true);
    // Disconnect waits for the refresh, then ends the current (rotated) tokens: it can't report
    // done while the refresh still holds tokens InferLab hasn't ended.
    let settled = false;
    const disconnecting = hooks().revokeOutcome(label).finally(() => { settled = true; });
    for (let i = 0; i < 20; i++) await new Promise(r => setTimeout(r, 10));
    expect(settled).toBe(false);
    expect([...spaceConnections.values()].at(-1)!.revoked).toBe(false);
    release();
    await reading;
    expect(await disconnecting).toBeNull();
    const connection = [...spaceConnections.values()].at(-1)!;
    expect(connection.revoked).toBe(true);
    const keys = await runInDurableObject(env.OPERATIONS_ACCOUNT.get(env.OPERATIONS_ACCOUNT.idFromString(accountId)),
      (_i, state) => [...state.storage.kv.list()].map(([k]) => k));
    expect(keys.filter(k => k.startsWith("space-conn:"))).toEqual([]);
  });

  it("a disconnect racing a refresh that InferLab can't confirm ending keeps the current tokens to retry", async () => {
    const { label } = await connected();
    const accountId = await hooks().accountIdOf(label);
    await hooks().open(label, SPACE_ADDRESS, "sp-race2");
    let release!: () => void;
    holdSpaceRefresh = new Promise<void>(r => { release = r; });
    spaceUnauthorizedOnce = true;
    const reading = call("sp-race2", "getBusinessSummary");
    for (let i = 0; i < 200 && !seen.some(r => r.path === "/auth/space-connection/refresh"); i++) {
      await new Promise(r => setTimeout(r, 5));
    }
    spaceSignOutFails = true;
    const disconnecting = hooks().revokeOutcome(label);
    release();
    await reading;
    expect(await disconnecting).toMatch(/Connected apps/);
    const connection = [...spaceConnections.values()].at(-1)!;
    expect(connection.revoked).toBe(false);
    // InferLab answers again: the next disconnect ends it with the kept, current tokens.
    spaceSignOutFails = false;
    expect(await revokeAgain(accountId)).toBeNull();
    expect(connection.revoked).toBe(true);
  });

  it("a replaced connection InferLab doesn't confirm ending is kept to retry, then ended", async () => {
    // Two hand-offs staged before either is confirmed; the second confirm replaces the first.
    const { label } = await connect("owner");
    const one = await handoff(label);
    const first = [...spaceConnections.values()].at(-1)!;
    const two = await handoff(label);
    expect(await hooks().commitReconnect(label, one.stageId!)).toBeNull();
    spaceSignOutFails = true;
    expect(await hooks().commitReconnect(label, two.stageId!)).toBeNull();
    expect(first.revoked).toBe(false);
    const accountId = await hooks().accountIdOf(label);
    const keys = await runInDurableObject(env.OPERATIONS_ACCOUNT.get(env.OPERATIONS_ACCOUNT.idFromString(accountId)),
      (_i, state) => [...state.storage.kv.list()].map(([k]) => k));
    expect(keys.filter(k => k.startsWith("space-unended:"))).toHaveLength(1);
    spaceSignOutFails = false;
    expect(await hooks().revokeOutcome(label)).toBeNull();
    expect(first.revoked).toBe(true);
  });

  it("a read that began before a disconnect never refreshes after it started", async () => {
    const { label } = await connected();
    await hooks().open(label, SPACE_ADDRESS, "sp-pending");
    const connection = [...spaceConnections.values()].at(-1)!;
    // The read is on the wire before the disconnect, and answers 401 only once it has started.
    const releaseRead = holdNext("GET /metrics/business-summary");
    spaceUnauthorizedOnce = true;
    const reading = call("sp-pending", "getBusinessSummary").catch(() => null);
    await until(() => seen.some(r => r.path === "/metrics/business-summary"));
    // The disconnect has captured the tokens and is signing the company-wide session out.
    const releaseLogout = holdNext("POST /auth/logout");
    const disconnecting = hooks().revokeOutcome(label);
    await until(() => seen.some(r => r.path === "/auth/logout"));
    releaseRead();
    await reading;
    // No refresh: one now would retire the very tokens the disconnect is about to end.
    expect(seen.filter(r => r.path === "/auth/space-connection/refresh")).toEqual([]);
    releaseLogout();
    expect(await disconnecting).toBeNull();
    expect(connection.revoked).toBe(true);
  });

  it("a disconnect during a Space exchange waits for it, then ends what it made, and reports what it couldn't", async () => {
    const { label } = await connect("owner");
    const accountId = await hooks().accountIdOf(label);
    const account = env.OPERATIONS_ACCOUNT.get(env.OPERATIONS_ACCOUNT.idFromString(accountId));
    expect((await hooks().spaceConfigurator(label, "choose", SPACE_ADDRESS)).error).toBeUndefined();
    const url = new URL((await hooks().ensureResources(label, [SPACE_PATTERN])).url!);
    const code = `space-code-${++codes}`;
    spaceCodes.set(code, { who: "owner", challenge: url.searchParams.get("code_challenge")!, used: false,
      redirectUri: url.searchParams.get("redirect_uri")!, state: url.searchParams.get("state")!,
      spaceId: url.searchParams.get("space")! });
    const releaseExchange = holdNext("POST /auth/space-connection/token");
    const page = getSpace(`${BASE}/space-connection?code=${code}&state=${encodeURIComponent(url.searchParams.get("state")!)}`);
    await until(() => seen.some(r => r.path === "/auth/space-connection/token"));
    let settled = false;
    const disconnecting = hooks().revokeOutcome(label).finally(() => { settled = true; });
    for (let i = 0; i < 20; i++) await new Promise(r => setTimeout(r, 10));
    // It can't finish while the exchange may still return a live session it would never see.
    expect(settled).toBe(false);
    spaceSignOutFails = true;
    releaseExchange();
    // The person is told; nothing is handed to the Workshop to commit.
    const answered = await (await page).text();
    expect(answered).toMatch(/disconnected while the Space was connecting/);
    // The session that exchange made is the disconnect's to end; InferLab doesn't confirm, so it says so.
    expect(await disconnecting).toMatch(/Connected apps/);
    const [madeId, made] = [...spaceConnections.entries()].at(-1)!;
    expect(made.revoked).toBe(false);
    const keys = await runInDurableObject(account, (_i, state) => [...state.storage.kv.list()].map(([k]) => k));
    expect(keys.filter(k => k.startsWith("space-stage:") || k.startsWith("space-conn:"))).toEqual([]);
    expect(keys).toContain(`space-unended:${madeId}`);
    spaceSignOutFails = false;
    expect(await revokeAgain(accountId)).toBeNull();
    expect(made.revoked).toBe(true);
  });

  it("a callback that arrives while a disconnect is under way exchanges nothing", async () => {
    const { label } = await connect("owner");
    expect((await hooks().spaceConfigurator(label, "choose", SPACE_ADDRESS)).error).toBeUndefined();
    // Two hand-offs begun; the first's exchange is held, so the disconnect is still waiting on it
    // when the second's callback arrives.
    const legs = [];
    for (let i = 0; i < 2; i++) {
      const url = new URL((await hooks().ensureResources(label, [SPACE_PATTERN])).url!);
      const code = `space-code-${++codes}`;
      spaceCodes.set(code, { who: "owner", challenge: url.searchParams.get("code_challenge")!, used: false,
        redirectUri: url.searchParams.get("redirect_uri")!, state: url.searchParams.get("state")!,
        spaceId: url.searchParams.get("space")! });
      legs.push(`${BASE}/space-connection?code=${code}&state=${encodeURIComponent(url.searchParams.get("state")!)}`);
    }
    const releaseExchange = holdNext("POST /auth/space-connection/token");
    const first = getSpace(legs[0]!);
    await until(() => seen.some(r => r.path === "/auth/space-connection/token"));
    const disconnecting = hooks().revokeOutcome(label);
    for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 10));
    const second = await getSpace(legs[1]!);
    expect(await second.text()).toMatch(/disconnected while the Space was connecting/);
    expect(seen.filter(r => r.path === "/auth/space-connection/token")).toHaveLength(1);
    releaseExchange();
    await first;
    expect(await disconnecting).toBeNull();
    expect([...spaceConnections.values()].every(c => c.revoked)).toBe(true);
  });

  /**
   * One refusal after the exchange, landing while a disconnect waits on it, with InferLab not
   * confirming the sign-out. The disconnect must report it; a later one must end it.
   */
  async function refusalDuringDisconnect(
      refuse: "hand-off" | "another person" | "incomplete response" | "malformed connection") {
    const { label } = await connect("owner");
    const accountId = await hooks().accountIdOf(label);
    expect((await hooks().spaceConfigurator(label, "choose", SPACE_ADDRESS)).error).toBeUndefined();
    const url = new URL((await hooks().ensureResources(label, [SPACE_PATTERN])).url!);
    const code = `space-code-${++codes}`;
    spaceCodes.set(code, { who: refuse === "another person" ? "observer" : "owner",
      challenge: url.searchParams.get("code_challenge")!, used: false,
      redirectUri: url.searchParams.get("redirect_uri")!, state: url.searchParams.get("state")!,
      spaceId: url.searchParams.get("space")! });
    if (refuse === "incomplete response") spaceClaimsBend = "no-scn";
    if (refuse === "malformed connection") spaceNoScopeVersion = true;
    if (refuse === "hand-off") await hooks().failNextReconnect(label);
    // Hold the step just before the refusal, so the disconnect is waiting on it when it lands.
    let releaseHandoff = () => {};
    const releaseExchange = refuse === "hand-off" ? () => {} : holdNext("POST /auth/space-connection/token");
    if (refuse === "hand-off") {
      (globalThis as { reconnectHold?: Promise<void> }).reconnectHold = new Promise<void>(r => { releaseHandoff = r; });
    }
    const page = getSpace(`${BASE}/space-connection?code=${code}&state=${encodeURIComponent(url.searchParams.get("state")!)}`);
    const hold = globalThis as { reconnectHold?: Promise<void>; reconnectHeld?: boolean };
    if (refuse === "hand-off") await until(() => hold.reconnectHeld === true);
    else await until(() => seen.some(r => r.path === "/auth/space-connection/token"));
    spaceSignOutFails = true;
    const disconnecting = hooks().revokeOutcome(label);
    for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 10));
    releaseExchange();
    releaseHandoff();
    delete hold.reconnectHold;
    delete hold.reconnectHeld;
    expect((await page).status, refuse).toBe(502);
    const made = [...spaceConnections.values()].at(-1)!;
    expect(await disconnecting, refuse).toMatch(/Connected apps/);
    expect(made.revoked, refuse).toBe(false);
    spaceSignOutFails = false;
    expect(await revokeAgain(accountId), refuse).toBeNull();
    expect(made.revoked, refuse).toBe(true);
  }

  it("a hand-off the Workshop refuses during a disconnect: an unconfirmed end is reported, then retried", async () => {
    await refusalDuringDisconnect("hand-off");
  });

  it("another person's confirmation refused during a disconnect: an unconfirmed end is reported, then retried", async () => {
    await refusalDuringDisconnect("another person");
  });

  it("an incomplete response refused during a disconnect: an unconfirmed end is reported, then retried", async () => {
    await refusalDuringDisconnect("incomplete response");
  });

  it("a malformed connection refused during a disconnect: an unconfirmed end is reported, then retried", async () => {
    await refusalDuringDisconnect("malformed connection");
  });

  it("a refused connection InferLab doesn't confirm ending is kept for the next disconnect, outside one too", async () => {
    const { label } = await connect("owner");
    spaceSignOutFails = true;
    await hooks().failNextReconnect(label);
    const leg = await handoff(label);
    expect(leg.page.status).toBe(502);
    const made = [...spaceConnections.values()].at(-1)!;
    expect(made.revoked).toBe(false);
    expect(await hooks().revokeOutcome(label)).toMatch(/Connected apps/);
  });

  it("overlapping disconnects share one outcome: neither reports success while the other can't end a connection", async () => {
    const { label } = await connected();
    const accountId = await hooks().accountIdOf(label);
    spaceSignOutFails = true;
    // The first has captured and deleted everything, and waits on InferLab to end the Space
    // connection, when the second arrives to an empty account.
    const releaseSignOut = holdNext("POST /auth/sign-out");
    const first = hooks().revokeOutcome(label);
    await until(() => seen.some(r => r.path === "/auth/sign-out"));
    const second = revokeAgain(accountId);
    for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 10));
    releaseSignOut();
    expect(await first).toMatch(/Connected apps/);
    expect(await second).toMatch(/Connected apps/);
  });

  it("a disconnect after an earlier one finished starts afresh, and retries what that one couldn't end", async () => {
    const { label } = await connected();
    const accountId = await hooks().accountIdOf(label);
    const connection = [...spaceConnections.values()].at(-1)!;
    spaceSignOutFails = true;
    expect(await hooks().revokeOutcome(label)).toMatch(/Connected apps/);
    spaceSignOutFails = false;
    expect(await revokeAgain(accountId)).toBeNull();
    expect(connection.revoked).toBe(true);
  });


  it("a connection replaced while it refreshes ends its new tokens, or keeps them to retry; never writes them back", async () => {
    const { label } = await connect("owner");
    const accountId = await hooks().accountIdOf(label);
    const account = env.OPERATIONS_ACCOUNT.get(env.OPERATIONS_ACCOUNT.idFromString(accountId));
    const one = await handoff(label);
    const [firstId, first] = [...spaceConnections.entries()].at(-1)!;
    const two = await handoff(label);
    expect(await hooks().commitReconnect(label, one.stageId!)).toBeNull();
    await hooks().open(label, SPACE_ADDRESS, "sp-replaced");
    let release!: () => void;
    holdSpaceRefresh = new Promise<void>(r => { release = r; });
    spaceUnauthorizedOnce = true;
    const reading = call("sp-replaced", "getBusinessSummary").catch(() => null);
    for (let i = 0; i < 200 && !seen.some(r => r.path === "/auth/space-connection/refresh"); i++) {
      await new Promise(r => setTimeout(r, 5));
    }
    expect(seen.some(r => r.path === "/auth/space-connection/refresh")).toBe(true);
    // The first is replaced mid-refresh: its old refresh token is already retired, so ending it
    // there ends nothing. Only the refresh, finishing, holds the tokens that can, and InferLab
    // doesn't answer then.
    expect(await hooks().commitReconnect(label, two.stageId!)).toBeNull();
    spaceSignOutFails = true;
    release();
    await reading;
    expect(first.revoked).toBe(false);
    const keys = await runInDurableObject(account, (_i, state) => [...state.storage.kv.list()].map(([k]) => k));
    expect(keys).not.toContain(`space-conn:${firstId}`);
    expect(keys).toContain(`space-unended:${firstId}`);
    // InferLab answers again: the next disconnect ends the first with its current tokens.
    spaceSignOutFails = false;
    expect(await hooks().revokeOutcome(label)).toBeNull();
    expect(first.revoked).toBe(true);
  });

  it("an expired stage InferLab doesn't confirm ending is kept to retry, then ended", async () => {
    const owner = await connect("owner");
    const leg = await handoff(owner.label);
    const accountId = await hooks().accountIdOf(owner.label);
    const account = env.OPERATIONS_ACCOUNT.get(env.OPERATIONS_ACCOUNT.idFromString(accountId));
    await runInDurableObject(account, (_i, state) => {
      const key = `space-stage:${leg.stageId}`;
      state.storage.kv.put(key, { ...state.storage.kv.get<{ at: number }>(key)!, at: Date.now() - 11 * 60 * 1000 });
    });
    const made = [...spaceConnections.values()].at(-1)!;
    spaceSignOutFails = true;
    expect(await hooks().commitReconnect(owner.label, leg.stageId!)).toMatch(/took too long/);
    expect(made.revoked).toBe(false);
    const keys = await runInDurableObject(account, (_i, state) => [...state.storage.kv.list()].map(([k]) => k));
    expect(keys.filter(k => k.startsWith("space-unended:"))).toHaveLength(1);
    spaceSignOutFails = false;
    expect(await hooks().revokeOutcome(owner.label)).toBeNull();
    expect(made.revoked).toBe(true);
  });

  it("reads a CRM deal by its CRM id, verbatim", async () => {
    const { label } = await connected();
    await hooks().open(label, SPACE_ADDRESS, "sp-deal");
    seen = [];
    expect((await call("sp-deal", "getDeal", CRM_DEAL)).value).toMatchObject({ id: CRM_DEAL, stageId: "won" });
    expect(seen.map(r => r.path)).toContain(`/crm/deals/${CRM_DEAL}`);
    expect((await call("sp-deal", "getDeal", "../invoices")).error).toMatch(/NotFound|Not found/);
  });

  it("keeps the tokens encrypted in the person's account, never in the clear", async () => {
    const { label } = await connected();
    const accountId = await hooks().accountIdOf(label);
    const tokenSeen = [...spaceTokens.keys(), ...spaceRefreshes.keys()];
    const stored = await runInDurableObject(env.OPERATIONS_ACCOUNT.get(env.OPERATIONS_ACCOUNT.idFromString(accountId)),
      (_i, state) => JSON.stringify([...state.storage.kv.list()]));
    expect(stored).toContain("space-conn:");
    for (const token of tokenSeen) expect(stored).not.toContain(token);
  });

  it("reads the Space only with the connection's own token, in its Space", async () => {
    const { label } = await connected();
    await hooks().open(label, SPACE_ADDRESS, "sp1");
    seen = [];
    expect((await call("sp1", "getBusinessSummary")).value).toEqual({ label: "Acme summary", overdueInvoices: 1 });
    expect((await call("sp1", "getInvoice", INVOICE)).value).toMatchObject({ invoiceNumber: "1042" });
    expect((await call("sp1", "getDeal", DEAL)).value).toMatchObject({ stageId: "won" });
    expect((await call("sp1", "listInvoices")).value).toMatchObject({ invoices: [{ id: INVOICE }] });
    const spaceReads = seen.filter(r => !r.path.startsWith("/auth/"));
    expect(spaceReads.map(r => r.path)).toEqual(["/metrics/business-summary", `/invoices/${INVOICE}`, `/crm/deals/${DEAL}`, "/invoices"]);
    for (const read of spaceReads) {
      expect(read.method).toBe("GET");
      expect(read.headers["x-workspace-id"]).toBe(WS);
      expect(read.headers.authorization).toMatch(/\.space\./);
    }
    // Each read was observed against the Space.
    expect((await hooks().log("sp1")).observations.map(o => o.subresources))
      .toEqual(Array.from({ length: 4 }, () => [`tenant/${COMPANY}/workspace/${WS}/space/${WS}`]));
    // The company-wide connection is untouched: a Project still reads with the person's own token.
    await hooks().open(label, ADDRESS, "sp1p");
    seen = [];
    expect((await call("sp1p", "getProject")).value).toBeDefined();
    expect(seen.find(r => r.path === `/project/projects/${PROJECT}`)!.headers.authorization).toMatch(/\.owner\./);
  });

  it("is owner-only: no observer is admitted, whatever they can read", async () => {
    const { label } = await connected();
    await connect("observer");
    await hooks().open(label, SPACE_ADDRESS, "sp2");
    expect(await hooks().verify("sp2", [made.observer.at(-1)!], [`tenant/${COMPANY}/workspace/${WS}/space/${WS}`])).toEqual([]);
  });

  it("refreshes an expired token once, and a refused refresh ends the connection", async () => {
    const { label } = await connected();
    await hooks().open(label, SPACE_ADDRESS, "sp3");
    // InferOps forgets the access token: the read refreshes and retries.
    spaceTokens.clear();
    expect((await call("sp3", "getBusinessSummary")).value).toBeDefined();
    expect(seen.filter(r => r.path === "/auth/space-connection/refresh")).toHaveLength(1);
    // Revoked in Settings: the refresh is refused, so the connection has ended here too.
    for (const c of spaceConnections.values()) c.revoked = true;
    spaceTokens.clear();
    expect((await call("sp3", "getBusinessSummary")).error).toMatch(/^ConnectionExpired/);
    expect((await hooks().spaceConfigurator(label, "status", SPACE_ADDRESS)).value).toEqual({ state: "needsConnection" });
  });

  it("disconnecting signs the Space connection out too", async () => {
    const { label } = await connected();
    const [connection] = [...spaceConnections.values()].slice(-1);
    await hooks().revoke(label);
    expect(seen.some(r => r.path === "/auth/sign-out" && (r.body as { refreshToken: string }).refreshToken.startsWith("iexr_space_")))
      .toBe(true);
    expect(connection!.revoked).toBe(true);
  });

  describe("Space Hooks", () => {
    /** The owner binds the Space and subscribes a hook to `types` (still disabled). */
    async function subscribed(types?: string[]) {
      await hooks().resetHook();
      const { label } = await connected();
      const key = `sh-${++eventCounter}`;
      await hooks().open(label, SPACE_ADDRESS, key);
      return { label, key, bound: await hooks().subscribe(key, types) };
    }
    const overdueUnmatched = (eventId: string) => eventV2(eventId, "invoice.invoice.overdue", "invoice/invoice", INVOICE,
      { dueDate: "2026-12-01", projectId: null, workItemId: null });

    it("an overdue invoice with no Project reaches a Space Hook, re-read with the connection's token", async () => {
      const { bound } = await subscribed(["invoice.invoice.overdue", "crm.deal.stage_changed"]);
      expect(bound.description?.title).toBe(`Watch InferOps Space ${WS}`);
      expect(bound.description?.description).toMatch(/an invoice becomes overdue, or when a CRM deal changes stage/);
      expect(await hooks().enableHook(WS)).toBeNull();
      const overdue = nextEventId();
      const deal = nextEventId();
      expect(await deliverV2(overdueUnmatched(overdue))).toBe(202);
      expect(await deliverV2(dealWon(deal))).toBe(202);
      // Not this hook's: a type it didn't ask for.
      expect(await deliverV2(invoicePaid(nextEventId()))).toBe(202);
      seen = [];
      await drain();
      const received = (await hooks().readHook()).received;
      expect(received.map(r => [r.eventId, r.type, r.projectRead])).toEqual([
        [overdue, "invoice.invoice.overdue", "Acme summary"], [deal, "crm.deal.stage_changed", "Acme summary"],
      ]);
      expect(received[0]!.record).toEqual({ id: INVOICE, invoiceNumber: "1042", status: "overdue" });
      expect(received[0]!.data).toEqual({ dueDate: "2026-12-01", projectId: null, workItemId: null });
      // The connection's company, so a gadget can name the invoice as an attention target (FAC-421).
      expect(received.map(r => r.tenantId)).toEqual([COMPANY, COMPANY]);
      for (const path of [`/dispatch/events/${overdue}`, `/invoices/${INVOICE}`, `/dispatch/events/${deal}`, `/crm/deals/${DEAL}`]) {
        const read = seen.find(r => r.path === path)!;
        expect(read.headers.authorization, path).toMatch(/\.space\./);
        expect(read.headers["x-workspace-id"]).toBe(WS);
      }
      expect((await hooks().readHook()).observations[0]).toEqual({
        title: "Received an InferOps event", subresources: [`tenant/${COMPANY}/workspace/${WS}/space/${WS}`],
      });
    });

    it("a Project hook is unchanged: the same unmatched invoice and deal never reach it", async () => {
      await hooks().resetHook();
      const owner = await connect("owner");
      const key = `ev-${++eventCounter}`;
      await hooks().open(owner.label, ADDRESS, key);
      expect((await hooks().subscribe(key, [...PROJECT_HOOK_TYPES])).error).toBeUndefined();
      expect(await hooks().enableHook(WS)).toBeNull();
      expect(await deliverV2(overdueUnmatched(nextEventId()))).toBe(202);
      expect(await deliverV2(dealWon(nextEventId()))).toBe(202);
      await drain();
      expect((await hooks().readHook()).received).toEqual([]);
      // A Project hook still can't ask for the CRM type.
      expect((await hooks().subscribe(key, ["crm.deal.stage_changed"])).error).toMatch(/types must name/);
    });

    it("refuses types a Space Hook can't watch, before the user is asked", async () => {
      for (const types of [[], ["project.work_item.state_changed"], ["invoice.invoice.paid", "nope"]]) {
        expect((await subscribed(types)).bound.error, JSON.stringify(types)).toMatch(/types must name/);
      }
    });

    it("a hook bound before the Space was connected again is inactive, says why, and is bound again (FAC-408)", async () => {
      await hooks().resetHook();
      const { label } = await connect("owner");
      // Two confirms staged; the first is committed and the hook bound through it.
      const one = await handoff(label);
      const two = await handoff(label);
      expect(await hooks().commitReconnect(label, one.stageId!)).toBeNull();
      const first = `sh-${++eventCounter}`;
      await hooks().open(label, SPACE_ADDRESS, first);
      expect((await hooks().subscribe(first, ["invoice.invoice.overdue"])).error).toBeUndefined();
      expect(await hooks().enableHook(WS)).toBeNull();
      expect((await hooks().spaceConfigurator(label, "hooks", SPACE_ADDRESS)).value)
        .toEqual([{ types: ["invoice.invoice.overdue"], active: true }]);
      // Connected again: the earlier connection is replaced and signed out.
      expect(await hooks().commitReconnect(label, two.stageId!)).toBeNull();
      const { SPACE_REBOUND } = await import("../src/space-connection.js");
      expect((await hooks().spaceConfigurator(label, "hooks", SPACE_ADDRESS)).value)
        .toEqual([{ types: ["invoice.invoice.overdue"], active: false, reason: SPACE_REBOUND }]);
      // A delivery to it is not quietly refused as a gone Space: it is logged as inactive, with why.
      const warn = vi.spyOn(console, "warn");
      const log = vi.spyOn(console, "log");
      expect(await deliverV2(overdueUnmatched(nextEventId()))).toBe(202);
      await drain();
      expect((await hooks().readHook()).received).toEqual([]);
      const lines = [...warn.mock.calls, ...log.mock.calls].flat().map(a => typeof a === "string" ? a : JSON.stringify(a)).join("\n");
      expect(lines).toMatch(/events\.delivery\.inactive/);
      expect(lines).toContain(SPACE_REBOUND);
      expect(lines).not.toMatch(/events\.delivery\.dropped/);
      // Bound again through the current connection, the new hook is active and receives.
      const key = `sh-${++eventCounter}`;
      await hooks().open(label, SPACE_ADDRESS, key);
      expect((await hooks().subscribe(key, ["invoice.invoice.overdue"])).error).toBeUndefined();
      expect(await hooks().enableHook(WS)).toBeNull();
      const listed = (await hooks().spaceConfigurator(label, "hooks", SPACE_ADDRESS)).value as { active: boolean }[];
      expect(listed.map(h => h.active).toSorted()).toEqual([false, true]);
      const id = nextEventId();
      expect(await deliverV2(overdueUnmatched(id))).toBe(202);
      await drain();
      expect((await hooks().readHook()).received.map(r => r.eventId)).toEqual([id]);
    });

    it("a hook of a Space whose connection ended is inactive with the ended reason", async () => {
      const { label } = await subscribed(["invoice.invoice.overdue"]);
      expect(await hooks().enableHook(WS)).toBeNull();
      // Revoked in Settings, and the access token forgotten: the next read's refresh is refused,
      // which ends the connection here. The list then says so.
      for (const c of spaceConnections.values()) c.revoked = true;
      spaceTokens.clear();
      expect(await deliverV2(overdueUnmatched(nextEventId()))).toBe(202);
      await drain();
      const listed = (await hooks().spaceConfigurator(label, "hooks", SPACE_ADDRESS)).value as
        { active: boolean; reason?: string }[];
      expect(listed).toHaveLength(1);
      expect(listed[0]!.active).toBe(false);
      expect(listed[0]!.reason).toMatch(/has ended, or was revoked/);
    });

    it("a connection revoked in InferLab drops the delivery", async () => {
      await subscribed(["invoice.invoice.overdue"]);
      expect(await hooks().enableHook(WS)).toBeNull();
      for (const c of spaceConnections.values()) c.revoked = true;
      const info = vi.spyOn(console, "info");
      const log = vi.spyOn(console, "log");
      expect(await deliverV2(overdueUnmatched(nextEventId()))).toBe(202);
      await drain();
      expect((await hooks().readHook()).received).toEqual([]);
      expect((await hooks().readHook()).observations).toEqual([]);
      // Dropped as refused, not failed and retried.
      const lines = [...info.mock.calls, ...log.mock.calls].flat().map(a => typeof a === "string" ? a : JSON.stringify(a)).join("\n");
      expect(lines).toMatch(/events\.delivery\.refused/);
      expect(lines).not.toMatch(/events\.delivery\.dropped/);
    });

    it("a resource InferOps refuses to the connection drops the delivery as refused, before the hook runs", async () => {
      await subscribed(["invoice.invoice.overdue"]);
      expect(await hooks().enableHook(WS)).toBeNull();
      refuseSpaceResource = true;
      const info = vi.spyOn(console, "info");
      const log = vi.spyOn(console, "log");
      const id = nextEventId();
      expect(await deliverV2(overdueUnmatched(id))).toBe(202);
      seen = [];
      await drain();
      // The event itself still reads; only the invoice is refused. The hook never runs.
      expect(seen.some(r => r.path === `/dispatch/events/${id}`)).toBe(true);
      expect(seen.some(r => r.path === `/invoices/${INVOICE}`)).toBe(true);
      expect((await hooks().readHook()).arrived).toEqual([]);
      expect((await hooks().readHook()).received).toEqual([]);
      // Dropped, not failed: it is finished, and nothing of it is due to be tried again.
      const queue = await runInDurableObject(driver(), (_i, state) =>
        [...state.storage.kv.list()].map(([k]) => k).filter(k => k.startsWith("queue:") && k.endsWith(`:${id}`)));
      expect(queue.filter(k => k.startsWith("queue:due:"))).toEqual([]);
      expect(queue.filter(k => k.startsWith("queue:finished:")).length).toBeGreaterThan(0);
      expect((await hooks().readHook()).observations).toEqual([]);
      const lines = [...info.mock.calls, ...log.mock.calls].flat().map(a => typeof a === "string" ? a : JSON.stringify(a)).join("\n");
      expect(lines).toMatch(/events\.delivery\.refused/);
      expect(lines).not.toMatch(/events\.delivery\.dropped/);
      // The refused delivery is finished, not stuck or queued to retry: once InferOps answers again,
      // the next event is delivered and the refused one never is, with any record.
      refuseSpaceResource = false;
      const next = nextEventId();
      expect(await deliverV2(overdueUnmatched(next))).toBe(202);
      await drain();
      await drain();
      const received = (await hooks().readHook()).received;
      expect(received.map(r => r.eventId)).toEqual([next]);
      expect(received[0]!.record).toEqual({ id: INVOICE, invoiceNumber: "1042", status: "overdue" });
      // Nothing of the refused delivery ever reached the hook, with any record.
      const arrived = (await hooks().readHook()).arrived;
      expect(arrived.map(a => a.eventId)).toEqual([next]);
    });

    it("a deal with a CRM id reaches a Space Hook, re-read by that id verbatim", async () => {
      await subscribed(["crm.deal.stage_changed"]);
      expect(await hooks().enableHook(WS)).toBeNull();
      const ids: string[] = [];
      for (const dealId of [CRM_DEAL, CRM_UUIDISH_DEAL]) {
        const id = nextEventId();
        ids.push(id);
        expect(await deliverV2(eventV2(id, "crm.deal.stage_changed", "crm/deal", dealId,
          { dealId, dealRevision: 3, pipelineId: "pipe_1", stageId: "won", outcome: "won", previousStageId: null }))).toBe(202);
      }
      seen = [];
      await drain();
      for (const dealId of [CRM_DEAL, CRM_UUIDISH_DEAL]) {
        expect(seen.some(r => r.path === `/crm/deals/${dealId}`), dealId).toBe(true);
      }
      const received = (await hooks().readHook()).received;
      expect(received.map(r => r.eventId)).toEqual(ids);
      expect(received.map(r => r.resource)).toEqual([
        expect.objectContaining({ id: CRM_DEAL }), expect.objectContaining({ id: CRM_UUIDISH_DEAL })]);
      expect(received[1]!.record).toEqual({ id: CRM_UUIDISH_DEAL, stageId: "won" });
    });

    it("a replay is delivered once, and each delivery is checked again with InferOps", async () => {
      await subscribed(["invoice.invoice.overdue"]);
      expect(await hooks().enableHook(WS)).toBeNull();
      const id = nextEventId();
      const event = overdueUnmatched(id);
      expect(await deliverV2(event)).toBe(202);
      expect(await deliver(JSON.stringify(envelope(id, { event })))).toEqual({ status: 202, json: { accepted: true, duplicate: true } });
      await drain();
      expect((await hooks().readHook()).received.map(r => r.eventId)).toEqual([id]);
      // Checked again: the delivery said one invoice, InferOps now answers the event for another
      // (readable) one. Not what was stored, so it is dropped, never delivered as InferOps' answer.
      const moved = nextEventId();
      const said = { ...overdueUnmatched(moved), resource: { tenantId: COMPANY, kind: "invoice/invoice",
        id: "00000000-0000-4000-8000-00000000a259" } };
      expect(await deliverV2(said)).toBe(202);
      busEvents.set(moved, overdueUnmatched(moved));
      await drain();
      expect((await hooks().readHook()).received.map(r => r.eventId)).toEqual([id]);
    });
  });
});

describe("the worker entry module", () => {
  // workerd takes every named export of the main module as an entrypoint and refuses to start on one
  // that is neither a function (a class or handler) nor an object (an ExportedHandler); a string
  // constant exported from here stopped the runtime in every test that loads this gatekeeper.
  it("exports only entrypoints: no string, number or other plain value", async () => {
    const entry = await import("../src/worker.js");
    const plain = Object.entries(entry)
      .filter(([, v]) => typeof v !== "function" && (typeof v !== "object" || v === null))
      .map(([name, v]) => `${name}: ${typeof v}`);
    expect(plain).toEqual([]);
  });
});

// FAC-438: a hook delivers only events of the Space its workspace was in when it was enabled.
describe("Space link on delivery", () => {
  const registration: EventRegistration = {
    accountId: "a", tenantId: COMPANY, workspaceId: WS, projectId: PROJECT,
    types: ["project.location.review_requested"], linkedSpaceId: WS,
  };
  const event = {
    eventId: "00000000-0000-4000-8000-0000000000e1", type: "project.location.review_requested",
    occurredAt: "2026-12-01T00:00:00.000Z", tenantId: COMPANY, workspaceId: WS, locationId: LOC, revision: "1",
  } as StoredEvent;

  it("delivers to a hook linked to the event's Space", () => {
    expect(delivers(registration, event)).toBe(true);
  });

  it("delivers nothing to a hook stored without a link, or linked elsewhere", () => {
    const { linkedSpaceId: _, ...legacy } = registration;
    expect(delivers(legacy, event)).toBe(false);
    expect(delivers({ ...registration, linkedSpaceId: WS2 }, event)).toBe(false);
  });
});
