// A connected InferOps account acts with the person's own InferLab session: the connect flow stores
// it, every InferOps request carries that person's token and one of their workspaces, the session
// is refreshed and rotated at InferLab, its death is reported once, revoking signs it out, and a
// board URL (`inferops://<tenant>.<workspace>/…`) resolves only to a workspace the person belongs
// to, by its slug; anything else is refused before any request.
//
// The Workshop holds an account as a stub rebuilt from its props, and a stub cannot leave the
// Durable Object that made it, so the tests learn each account's id by fixing `crypto.randomUUID`
// for the callback leg and drive the account through `TestHooks`, as the overseer would.

import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleInferLabLogin } from "../src/inferlab-login.js";
import DEMO_WORKFLOW from "../src/fixtures/demo-workflow.json";
import type { HostBoardFence, HostBoardRead } from "@gadgets/gatekeeper-kit/host-board";
import {
  REPORT_SENTINEL, expired, reconnects, signIns, type AccountProps, type InferLabLogin, type SignInExports,
} from "./worker.js";

const LOGIN_ENV = {
  INFERLAB_AUTH_ORIGIN: "http://localhost:8080",
  BASE_URL: "http://localhost:8787/gatekeeper/inferops",
};
const REDIRECT_URI = "http://localhost:8787/gatekeeper/inferops/oauth";
const API_HOST = "localhost:8080";
const BOARD_URL = "inferops://acme.operations/project/board/DEMO";
const SALES_URL = "inferops://acme.sales/project/board/DEMO";

const OPS = "90000000-0000-4000-8000-000000000001";
const DOT_CONVERSATION_ID = "70000000-0000-4000-8000-000000000001";
const SALES = "90000000-0000-4000-8000-000000000002";
const OTHER = "90000000-0000-4000-8000-00000000ffff";
const MIND = "90000000-0000-4000-8000-000000000003";
const HANDBOOK = "60000000-0000-4000-8000-000000000001";
const DEMO = { id: "10000000-0000-4000-8000-000000000001", identifier: "DEMO", name: "Demo" };
const READY = "20000000-0000-4000-8000-000000000001";
const DEMO_1 = "30000000-0000-4000-8000-000000000001";

const TABLE = "70000000-0000-4000-8000-000000000001";
const TABLE_ROW = "71000000-0000-4000-8000-000000000001";
const TABLE_URL = `inferops://acme.operations/object/table/${TABLE}`;
/** The InferOps definition of the fake's one table: every column, the personal one included. */
const TABLE_TYPE = {
  id: TABLE, name: "assets", label: "Assets", version: 2, starter: null, relations: [],
  columns: [
    { key: "c1", name: "serial", label: "Serial", type: "text", required: true, indexed: true, personal: false },
    { key: "c2", name: "custodian", label: "Custodian", type: "text", required: false, indexed: false, personal: true },
  ],
};
const TABLE_RECORD = {
  id: TABLE_ROW, typeId: TABLE, typeVersion: 2, headSeq: "7", relations: [],
  values: { serial: "SN-1", custodian: "Ada Lovelace" },
};

/** The bound board as InferOps' `project.board_snapshot` answers it. */
const SNAPSHOT = {
  project: { identifier: "DEMO", name: "Demo" },
  columns: [{
    label: "Ready", group: "unstarted",
    issues: [{ identifier: "DEMO-1", title: "First", priority: "high", targetDate: null, blocked: false }],
  }],
};

const HOUR = 60 * 60 * 1000;

/** An unsigned JWT whose only claim is `exp`; nothing here verifies signatures. */
function jwt(expiresAt: number): string {
  const part = (value: unknown) => btoa(JSON.stringify(value)).replace(/=+$/, "")
    .replace(/\+/g, "-").replace(/\//g, "_");
  return `${part({ alg: "HS256" })}.${part({ exp: Math.floor(expiresAt / 1000) })}.sig`;
}

/** The routes whose answers a test can hold in flight. */
type HeldRoute = "embed" | "snapshot" | "members" | "workflow";

/**
 * One InferOps request. `issuer` is the test whose fake minted the request's access token (null for
 * none or one no fake minted), so a request a previous test left in flight is told apart from one
 * this test's own read sent.
 */
type ApiCall = {
  path: string; token: string | null; workspaceId: string | null; issuer: string | null; method?: string;
};

/** Every fake's token tag, by the test that made it. */
const issuers = new Map<string, string>();
let fakes = 0;
/** Requests that reached a fake after its test's teardown retired it; each teardown reports them. */
const strays: ApiCall[] = [];
/** `calls` as a list naming each request's path and the test that issued it, for failure messages. */
const attributed = (calls: ApiCall[]) =>
  calls.map(c => `${c.path} issued by ${JSON.stringify(c.issuer)}`).join("; ") || "(none)";
/** The test that minted `token`: its fake's tag is the segment after the JWT's three. */
const issuerOf = (token: string | null) => token === null ? null : issuers.get(token.split(".")[3] ?? "") ?? null;
/** A refresh token on the wire is `refresh-<n>.<tag>`: the session it names, and the minting fake's tag. */
const refreshParts = (wire: string | undefined) => {
  const [session = "", tag = ""] = (wire ?? "").split(".");
  return { session, tag };
};

/**
 * One fake behind `fetch`: InferLab central-auth (token exchange, refresh, logout) and the InferOps
 * API (projects and board), sharing the sessions the former issues.
 */
class FakeInferLab {
  /** Live sessions by refresh token. */
  sessions = new Map<string, { access: string }>();
  /** Live access tokens. */
  access = new Set<string>();
  /** Workspaces InferOps lets this person into; the token's user is a member of these. */
  memberships = new Set<string>([OPS]);
  /** Workspaces whose product is InferMind: the only ones InferOps serves `/knowledge/*` in. */
  infermind = new Set<string>([MIND]);
  /** Whether the person lacks `knowledge:read`. */
  knowledgeDenied = false;
  /** Whether the person lacks `member:read` (or holds an explicit deny on it). */
  memberReadDenied = false;
  /** Whether `workflow.get` refuses the person (no `project:read`, or an explicit deny on it). */
  workflowReadDenied = false;
  /** Whether the person's workspace lists no projects at all. */
  noProjects = false;
  /** DEMO's `workflow.get` answer: the gatekeeper's canary fixture, which is about this project id. */
  workflowAnswer: unknown = structuredClone(DEMO_WORKFLOW.projects.DEMO);
  /** The handbook page's body and version, and the page body writes InferOps took. */
  page = { body: "The handbook.", version: 3 };
  pageWrites: Array<{ body: string; idempotencyKey: string | null }> = [];
  /** The issue updates InferOps took, with the workspace each was sent in. */
  issueWrites: Array<{ workspaceId: string | null; title: string | undefined }> = [];
  /**
   * `auth.permissions`: the workspaces whose grant allows `configuration:*` (an Admin's), the ones
   * InferOps refuses the question in, and how it answers otherwise.
   */
  configurationAdmin = new Set<string>();
  /** `auth.me`: the tokens that are service-account keys, and the company each is in (FAC-102). */
  serviceKeys = new Map<string, string>();
  /** `auth.permissions`: the workspaces whose grant allows `workflow:invoke` (FAC-102). */
  workflowInvokers = new Set<string>();
  /** The company InferLab reports the session in. */
  tenantId = "t1";
  /** `GET /evaluation/capture-policy`'s answer (FAC-451); null answers 404, none declared. */
  capturePolicy: { mode: string; revision: string } | null = null;
  permissionsRefused = new Set<string>();
  permissionsAnswer: ((permission: string) => Response) | null = null;
  /** Workspaces InferLab reports at sign-in. */
  workspaces: Array<{ workspaceId: string; workspaceName: string; product: string }> = [
    { workspaceId: OPS, workspaceName: "Ops", product: "inferops" },
  ];
  /** Every workspace of the tenant and its slug, as `GET /workspaces` lists them. */
  slugs = new Map<string, string>([
    [OPS, "operations"], [SALES, "sales"], [OTHER, "knowledge"], [MIND, "mind"],
  ]);
  /** Whether `GET /workspaces` fails. */
  workspaceListDown = false;
  workspaceLists = 0;
  emailVerified = true;
  accessTtlMs = HOUR;
  logouts: string[] = [];
  /** Refresh tokens `/auth/sign-out` was presented, and whether it answers 503. */
  signOuts: string[] = [];
  signOutDown = false;
  refreshes: string[] = [];
  exchanges = 0;
  apiCalls: ApiCall[] = [];
  /** FAC-135: the person's Dot: one conversation, its proposals, and a turn whose stream is cut. */
  dotProposals: Record<string, unknown>[] = [];

  #dot(url: URL, method: string): Response {
    const base = `/chatbot/conversations/${DOT_CONVERSATION_ID}`;
    if (method === "POST" && url.pathname === "/chatbot/conversations") return Response.json({ id: DOT_CONVERSATION_ID, title: "New conversation" });
    if (method === "GET" && url.pathname === base) {
      return Response.json({ id: DOT_CONVERSATION_ID, title: "New conversation", panel: {}, updatedAt: "2026-11-10T12:00:00.000Z",
        messages: [], nextCursor: null, activeRunId: null, proposals: this.dotProposals });
    }
    if (method === "GET" && url.pathname === `${base}/proposals`) return Response.json({ proposals: this.dotProposals });
    if (method === "POST" && url.pathname === `${base}/runs`) {
      // The stream is cut before its proposal's result is relayed: the browser closed mid-turn.
      const frames = [{ type: "RUN_STARTED", threadId: DOT_CONVERSATION_ID, runId: "71000000-0000-4000-8000-000000000001" },
        { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "Let me file that" }];
      return new Response(frames.map(f => `data: ${JSON.stringify(f)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
    }
    return Response.json({ error: { code: "NOT_FOUND", message: "no such Dot route" } }, { status: 404 });
  }
  /** Refreshes and logouts presented with another fake's refresh token: refused, never applied. */
  #foreignAuth: ApiCall[] = [];
  /** What `GET /project/board-snapshot` answers instead of the bound board, when set. */
  snapshotAnswer: (() => Response) | null = null;
  /** Requests that have reached a gate, by route. */
  held: Record<HeldRoute, number> = { embed: 0, snapshot: 0, members: 0, workflow: 0 };
  /** The open gate per route: a request reaching it waits there, after reading its answer. */
  #gates: Partial<Record<HeldRoute, { arrive: (path: string) => void; released: Promise<void> }>> = {};
  /** Releases every gate this fake has opened, whether or not anything reached it. */
  #releases: Array<() => void> = [];
  #serial = 0;
  /** Set by teardown: from then on every request is refused and recorded as a stray. */
  #retired = false;
  readonly #tag = `fake${++fakes}`;

  /** `test` names the test this fake serves; every access token it mints carries its tag. */
  constructor(readonly test = expect.getState().currentTestName ?? "(outside a test)") {
    issuers.set(this.#tag, this.test);
  }

  /**
   * Holds the next requests to `route` in flight until `release()`. `arrived` settles when the
   * first reaches the gate, and `path()` is then what it asked. Release is idempotent, and
   * `releaseAll` performs it too.
   */
  hold(route: HeldRoute): { arrived: Promise<void>; release: () => void; path: () => string | null } {
    let reached: string | null = null;
    let arrive!: () => void;
    let open!: () => void;
    const arrived = new Promise<void>(resolve => { arrive = resolve; });
    const gate = {
      arrive: (path: string) => { reached ??= path; arrive(); },
      released: new Promise<void>(resolve => { open = resolve; }),
    };
    this.#gates[route] = gate;
    const release = () => {
      if (this.#gates[route] === gate) delete this.#gates[route];
      open();
    };
    this.#releases.push(release);
    return { arrived, release, path: () => reached };
  }

  /** Ends this fake's test: it answers nothing more, so a late request cannot pass as live. */
  retire(): void {
    this.#retired = true;
  }

  /** Opens every gate, so nothing this test held stays in flight past it. */
  releaseAll(): void {
    for (const release of this.#releases.splice(0)) release();
  }

  async #pass(route: HeldRoute, path: string): Promise<void> {
    const gate = this.#gates[route];
    if (!gate) return;
    this.held[route]++;
    gate.arrive(path);
    await gate.released;
  }

  /** The requests this fake took with another test's token: work a previous test left in flight. */
  foreign(): ApiCall[] {
    return [...this.apiCalls.filter(c => c.issuer !== null && c.issuer !== this.test), ...this.#foreignAuth];
  }

  /** The access token of the session `refreshToken` (`refresh-<n>`) names. */
  accessOf(refreshToken: string): string {
    return this.sessions.get(refreshToken)!.access;
  }

  #issue(): { token: string; refreshToken: string } {
    const n = ++this.#serial;
    const token = `${jwt(Date.now() + this.accessTtlMs)}.${this.#tag}.${n}`;
    this.access.add(token);
    this.sessions.set(`refresh-${n}`, { access: token });
    // Tagged on the wire, so a refresh another test's account sends here cannot rotate this test's
    // session of the same number; sessions, refreshes and logouts record the plain `refresh-<n>`.
    return { token, refreshToken: `refresh-${n}.${this.#tag}` };
  }

  /** Ends a session: its refresh token stops rotating and its access token stops working. */
  endSession(refreshToken: string): void {
    const session = this.sessions.get(refreshToken);
    this.sessions.delete(refreshToken);
    if (session) this.access.delete(session.access);
  }

  fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const headers = new Headers(init.headers);
    const token = headers.get("authorization")?.replace(/^Bearer /, "") ?? null;
    const body = init.body ? JSON.parse(String(init.body)) as Record<string, string> : {};
    if (this.#retired) {
      const issuer = issuerOf(token) ?? issuers.get(refreshParts(body.refreshToken).tag) ?? null;
      strays.push({ path: url.pathname + url.search, token, workspaceId: headers.get("x-workspace-id"), issuer });
      return Response.json({ error: { code: "UNAUTHORIZED", message: "this test has ended" } }, { status: 401 });
    }
    if (url.pathname === "/auth/refresh" || url.pathname === "/auth/logout" || url.pathname === "/auth/sign-out") {
      const { tag } = refreshParts(body.refreshToken);
      if (tag !== this.#tag) {
        this.#foreignAuth.push({ path: url.pathname, token: null, workspaceId: null, issuer: issuers.get(tag) ?? null });
        return Response.json({ error: "unauthorized" }, { status: 401 });
      }
      body.refreshToken = refreshParts(body.refreshToken).session;
    }
    if (url.pathname === "/auth/token") {
      this.exchanges++;
      return Response.json({
        ...this.#issue(),
        user: {
          id: "u1", email: "ada@example.com", emailVerified: this.emailVerified, name: "Ada",
          tenantId: this.tenantId,
          workspaces: this.workspaces.map(w => ({ ...w, role: "member", deniedPermissions: [] })),
        },
      });
    }
    if (url.pathname === "/auth/refresh") {
      this.refreshes.push(body.refreshToken!);
      if (!this.sessions.has(body.refreshToken!)) {
        return Response.json({ error: "unauthorized" }, { status: 401 });
      }
      this.endSession(body.refreshToken!);
      return Response.json(this.#issue());
    }
    if (url.pathname === "/auth/logout") {
      this.logouts.push(body.refreshToken!);
      this.endSession(body.refreshToken!);
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/auth/sign-out") {
      // Every session of the person ends: this fake's sessions are all one person's (FAC-300).
      this.signOuts.push(body.refreshToken!);
      if (this.signOutDown) return new Response("down", { status: 503 });
      if (!this.sessions.has(body.refreshToken!)) return Response.json({ error: "unauthorized" }, { status: 401 });
      for (const session of this.sessions.keys()) this.endSession(session);
      return new Response(null, { status: 204 });
    }
    const workspaceId = headers.get("x-workspace-id");
    if (url.pathname === "/auth/me") {
      // Who the credential is: a service account's key, or a person's token.
      if (!token || !this.access.has(token) || !workspaceId) {
        return Response.json({ error: { code: "UNAUTHORIZED", message: "bad token" } }, { status: 401 });
      }
      const serviceTenant = this.serviceKeys.get(token);
      return Response.json({
        principalType: serviceTenant ? "service_account" : "user",
        tenantId: serviceTenant ?? "c0000000-0000-4000-8000-00000000000c",
        workspaceId, role: "member",
      });
    }
    if (url.pathname === "/workspaces") {
      // The principal lane: a valid token, no workspace header.
      this.workspaceLists++;
      if (this.workspaceListDown) return new Response("down", { status: 502 });
      if (!token || !this.access.has(token) || workspaceId) {
        return Response.json({ error: { code: "UNAUTHORIZED", message: "bad token" } }, { status: 401 });
      }
      return Response.json([...this.slugs].map(([id, slug]) => ({
        id, tenant_id: "t1", product: "inferops", name: slug, slug,
      })));
    }
    this.apiCalls.push({
      path: url.pathname + url.search, token, workspaceId, issuer: issuerOf(token), method: init.method ?? "GET",
    });
    if (!token || !this.access.has(token)) {
      return Response.json({ error: { code: "UNAUTHORIZED", message: "bad token" } }, { status: 401 });
    }
    if (url.pathname === "/evaluation/capture-policy") {
      return this.capturePolicy === null
        ? Response.json({ error: { code: "NOT_FOUND", message: "no policy" } }, { status: 404 })
        : Response.json({ app: url.searchParams.get("app"), ...this.capturePolicy });
    }
    if (url.pathname === "/project/board-snapshot") {
      // InferOps' principal lane: the reference names its own tenant and workspace, which must be
      // the reader's; any miss is one generic NOT_FOUND.
      const answer = this.snapshotAnswer?.() ?? (url.searchParams.get("ref") === BOARD_URL &&
        this.memberships.has(OPS) && url.searchParams.size === 1
        ? Response.json({ scope: { workspaceId: OPS, projectId: DEMO.id }, snapshot: SNAPSHOT })
        : Response.json({ error: { code: "NOT_FOUND", message: "Resource not found" } }, { status: 404 }));
      await this.#pass("snapshot", url.pathname + url.search);
      return answer;
    }
    if (!workspaceId || !this.memberships.has(workspaceId)) {
      return Response.json({ error: { code: "FORBIDDEN", message: "not a member" } }, { status: 403 });
    }
    if (url.pathname.startsWith("/chatbot/")) return this.#dot(url, init.method ?? "GET");
    if (url.pathname.startsWith("/knowledge/")) {
      // InferOps' product gate, then the permission check: both answer 403 FORBIDDEN.
      if (!this.infermind.has(workspaceId)) {
        return Response.json({ error: { code: "FORBIDDEN", message: "Wrong product for this route" } }, { status: 403 });
      }
      if (this.knowledgeDenied) {
        return Response.json({ error: { code: "FORBIDDEN", message: "Missing permission: knowledge:read" } }, { status: 403 });
      }
      const handbook = {
        id: HANDBOOK, workspaceId, slug: "handbook", title: "Handbook", summary: null, pathway: null,
        parentId: null, siblingOrder: 0,
      };
      if (url.pathname === "/knowledge/documents") return Response.json([handbook]);
      if (url.pathname === `/knowledge/documents/${HANDBOOK}`) {
        return Response.json({ ...handbook, ...this.page, masterRole: null });
      }
      if (url.pathname === `/knowledge/wiki/pages/${HANDBOOK}` && init.method === "PATCH") {
        if (Number(body.expectedVersion) !== this.page.version) {
          return Response.json({ error: { code: "STALE_VERSION", message: "stale" } }, { status: 409 });
        }
        this.pageWrites.push({ body: body.body!, idempotencyKey: headers.get("x-idempotency-key") });
        this.page = { body: body.body!, version: this.page.version + 1 };
        return Response.json({ document: { id: HANDBOOK, version: this.page.version } });
      }
    }
    if (url.pathname === "/object/embed") {
      // InferOps' principal-lane read: the reference names its own tenant and workspace, and both
      // must be the reader's (the person is in tenant `acme`); anything else is one NOT_FOUND.
      const ref = new URL((url.searchParams.get("ref") ?? "").replace(/^inferops:/, "https:"));
      const [tenant, workspace] = ref.hostname.split(".");
      const held = [...this.slugs].find(([id, slug]) => slug === workspace && this.memberships.has(id));
      const [, widget, id] = ref.pathname.split("/").filter(Boolean);
      if (tenant !== "acme" || !held) {
        return Response.json({ success: false, error: { code: "NOT_FOUND", message: "no such widget target" } }, { status: 404 });
      }
      if (widget === "table-view" && id === TABLE) {
        const answer = Response.json({ widget: "table-view", type: TABLE_TYPE, records: [TABLE_RECORD] });
        await this.#pass("embed", url.pathname + url.search);
        return answer;
      }
      if (widget === "record-card" && id === TABLE_ROW) {
        return Response.json({ widget: "record-card", type: TABLE_TYPE, record: TABLE_RECORD });
      }
      return Response.json({ success: false, error: { code: "NOT_FOUND", message: "no such widget target" } }, { status: 404 });
    }
    if (url.pathname === "/auth/permissions") {
      // InferOps' auth.permissions: the X-Workspace-Id workspace's grant decides each name asked.
      const permission = url.searchParams.get("permissions") ?? "";
      if (this.permissionsAnswer) return this.permissionsAnswer(permission);
      if (!workspaceId || !this.memberships.has(workspaceId) || this.permissionsRefused.has(workspaceId)) {
        return Response.json({ error: { code: "FORBIDDEN", message: "No grant in this workspace" } }, { status: 403 });
      }
      const allowed = permission.startsWith("configuration:") ? this.configurationAdmin.has(workspaceId)
        : permission === "workflow:invoke" ? this.workflowInvokers.has(workspaceId) : false;
      return Response.json({
        workspaceId, role: allowed ? "admin" : "member", assumed: false,
        primaryRole: allowed ? "admin" : "operator", roleAllows: [], roleDenies: [], deniedPermissions: [],
        decisions: [{ permission, allowed, reason: allowed ? "role-allow" : "no-allow" }],
      });
    }
    if (url.pathname === "/workspace/members") {
      // InferOps' member.list: the X-Workspace-Id workspace only, under member:read.
      if (this.memberReadDenied) {
        return Response.json({ error: { code: "FORBIDDEN", message: "Missing permission: member:read" } }, { status: 403 });
      }
      const answer = Response.json({
        workspace: { workspaceId, workspaceName: "Ops", product: "inferops" },
        members: [
          { principalId: "00000000-0000-4000-8000-000000000101", type: "user", name: "Ada Admin",
            email: "ada@acme.test", role: "admin", deniedPermissions: [] },
          { principalId: "00000000-0000-4000-8000-000000000022", type: "service_account", name: "sre-agent",
            email: null, role: "operations", deniedPermissions: ["billing:*"] },
        ],
      });
      await this.#pass("members", url.pathname + url.search);
      return answer;
    }
    if (url.pathname === "/object/types") return Response.json({ types: [TABLE_TYPE] });
    if (url.pathname === `/project/projects/${DEMO.id}/workflow`) {
      // InferOps' workflow.get: the X-Workspace-Id workspace's project, under project:read.
      if (this.workflowReadDenied) {
        return Response.json({ error: { code: "FORBIDDEN", message: "Missing permission: project:read" } }, { status: 403 });
      }
      const answer = Response.json(this.workflowAnswer);
      await this.#pass("workflow", url.pathname + url.search);
      return answer;
    }
    if (url.pathname === "/project/projects") return Response.json({ projects: this.noProjects ? [] : [DEMO] });
    if (url.pathname === "/project/board") {
      return Response.json({
        projectId: DEMO.id, projects: [DEMO],
        columns: [{
          state: { id: READY, name: "Ready", group: "unstarted", position: 1, workflow: "software" },
          issues: [{
            id: DEMO_1, identifier: "DEMO-1", title: "First", priority: "high", stateId: READY,
            targetDate: null, workflow: "software", revision: "1041", assigneeId: null,
            blockedReason: null,
          }],
        }],
      });
    }
    if (url.pathname === `/project/issues/${DEMO_1}` && init.method === "PATCH") {
      this.issueWrites.push({ workspaceId, title: body.title });
      return Response.json({
        issue: {
          id: DEMO_1, identifier: "DEMO-1", title: body.title ?? "First", priority: "high", stateId: READY,
          targetDate: null, workflow: "software", revision: "1042", assigneeId: null,
          blockedReason: null, projectId: DEMO.id,
        },
      });
    }
    if (url.pathname === `/project/issues/${DEMO_1}` && (init.method ?? "GET") === "GET") {
      return Response.json({
        issue: {
          id: DEMO_1, identifier: "DEMO-1", title: "First", priority: "high", stateId: READY,
          targetDate: null, workflow: "software", revision: "1041", assigneeId: null,
          blockedReason: null, projectId: DEMO.id,
        },
      });
    }
    return Response.json({ error: { code: "NOT_FOUND", message: "no route" } }, { status: 404 });
  };
}

/** `fetch` as the runtime provides it, before any test stubs it. */
const realFetch = globalThis.fetch;

/**
 * Opt-in reproduction of the loaded-runner flake; off by default, and it changes no assertion. With
 * `GK_REPRO_DELAY_MS` set (see `vitest.config.ts`), the revoke test's host-board snapshot requests
 * reach `fetch` that many ms late, then go to whichever `fetch` is current by then, as a request
 * the runtime was slow to send would.
 */
const REPRO_DELAY_MS = Number((env as unknown as { GK_REPRO_DELAY_MS?: string }).GK_REPRO_DELAY_MS) || 0;
const REPRO_TEST = "discards an answer held in flight across a revoke as stale";

/** `fake.fetch`, with the reproduction's delay when it is on and `fake` serves the revoke test. */
function fetchFor(fake: FakeInferLab): typeof fake.fetch {
  if (REPRO_DELAY_MS <= 0 || !fake.test.includes(REPRO_TEST)) return fake.fetch;
  const delayed = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (!String(input).includes("/project/board-snapshot")) return fake.fetch(input, init);
    await new Promise(resolve => setTimeout(resolve, REPRO_DELAY_MS));
    const current = globalThis.fetch as typeof fake.fetch;
    return current === delayed ? fake.fetch(input, init) : current(input, init);
  };
  return delayed;
}

let inferlab: FakeInferLab;
let accounts = 0;
beforeEach(() => {
  inferlab = new FakeInferLab();
  vi.stubGlobal("fetch", fetchFor(inferlab));
});
afterEach(() => teardown(inferlab, inFlight));

/** A read `heldRead` started: its route, the test that started it, what it asked, and its end. */
type HeldEntry = { route: HeldRoute; issuer: string; request: () => string; settled: Promise<unknown> };

/** The reads the current test started with `heldRead`, for the teardown to drain. */
const inFlight: HeldEntry[] = [];

/** How long teardown waits for held reads: well inside vitest's 10s hook timeout. */
const TEARDOWN_DEADLINE_MS = 5_000;

/**
 * Every test's teardown, callable directly so its stuck-read path is itself tested. Opens every gate
 * `fake` holds and waits up to `deadlineMs` for `reads` to settle while `fake` still answers
 * `fetch`, so none lands in the next test's fake. Whatever happens, it then restores the globals
 * and retires `fake`. It fails naming each read still unsettled (route, issuer and request), any
 * request `fake` took with another test's session, and any that reached a retired fake.
 */
async function teardown(fake: FakeInferLab, reads: HeldEntry[], deadlineMs = TEARDOWN_DEADLINE_MS): Promise<void> {
  const pending = reads.splice(0);
  const done = new Set<HeldEntry>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    fake.releaseAll();
    await Promise.race([
      Promise.all(pending.map(entry => entry.settled.then(() => { done.add(entry); }))),
      new Promise<void>(resolve => { timer = setTimeout(resolve, deadlineMs); }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    fake.retire();
  }
  const problems: string[] = [];
  const unsettled = pending.filter(entry => !done.has(entry));
  if (unsettled.length) {
    problems.push(`held reads still unsettled after ${deadlineMs}ms: ` + unsettled
      .map(entry => `${entry.route} read issued by ${JSON.stringify(entry.issuer)}, request ${entry.request()}`).join("; "));
  }
  const foreign = fake.foreign();
  if (foreign.length) {
    problems.push(`InferOps requests made with another test's session: ${attributed(foreign)}` +
      ` (every request this test's fake took: ${attributed(fake.apiCalls)})`);
  }
  const late = strays.splice(0);
  if (late.length) problems.push(`requests that reached a fake after its test ended: ${attributed(late)}`);
  if (problems.length) throw new Error(problems.join("\n"));
}

/**
 * Starts `read` with its InferOps answer held at `route` until `settle()`, and returns once the
 * request has reached InferOps. The read is registered for teardown and the release handle exists
 * before anything is awaited, so a read that is slow to arrive, or fails, is still released and
 * drained (or named) before the next test. Arrival is awaited, not polled: a loaded runner only
 * makes it slower.
 */
async function heldRead<T>(
  route: HeldRoute, read: () => Promise<T>, fake = inferlab, reads = inFlight,
): Promise<{ settle: () => Promise<T> }> {
  const gate = fake.hold(route);
  const before = fake.held[route];
  const outcome = read();
  const settled = outcome.then(value => ({ value }), (error: unknown) => ({ error }));
  reads.push({ route, issuer: fake.test, request: () => gate.path() ?? "(never reached InferOps)", settled });
  const first = await Promise.race([gate.arrived.then(() => null), settled]);
  if (first !== null) throw new Error(`the read settled before reaching InferOps: ${String(JSON.stringify(first))}`);
  expect(fake.held[route]).toBe(before + 1);
  return {
    settle: async () => {
      gate.release();
      return outcome;
    },
  };
}

/** Runs `body` with the test worker's exports, from inside a throwaway sign-in object. */
async function withExports<R>(body: (exports: SignInExports) => Promise<R>): Promise<R> {
  const stub = env.INFERLAB_LOGIN.get(env.INFERLAB_LOGIN.newUniqueId());
  return runInDurableObject(stub, (_: InferLabLogin, state) =>
    body(state.exports as unknown as SignInExports));
}

function get(url: string): Promise<Response | null> {
  return handleInferLabLogin(new Request(url), LOGIN_ENV, env.INFERLAB_LOGIN);
}

/** Drives a popup URL through InferLab's authorize redirect and the callback leg. */
async function finish(url: string): Promise<Response> {
  const redirect = await get(url);
  expect(redirect?.status).toBe(302);
  const state = new URL(redirect!.headers.get("Location")!).searchParams.get("state");
  const response = await get(`${REDIRECT_URI}?code=the-code&state=${state}`);
  expect(response).not.toBeNull();
  return response!;
}

/** Connects a fresh account under `label` and returns the props the Workshop would hold for it. */
async function connect(label: string): Promise<AccountProps> {
  const url = await withExports(async exports => {
    const vendor = exports.GatekeeperVendor({});
    const callback = exports.TestConnectCallback({ props: { label } });
    return (await vendor.connectAccount(callback as never, { scopes: "full" })).url;
  });
  const accountId = `00000000-0000-4000-8000-${String(++accounts).padStart(12, "0")}`;
  // The connect leg mints exactly one id: the account's.
  const minted = vi.spyOn(crypto, "randomUUID").mockReturnValueOnce(accountId as `${string}-${string}-${string}-${string}-${string}`);
  const response = await finish(url);
  minted.mockRestore();
  expect(response.status, await response.text()).toBe(200);
  const email = signIns.find(s => s.label === label)?.email ?? undefined;
  return { accountId, connected: true, email };
}

const hooks = () => env.TEST_HOOKS.get(env.TEST_HOOKS.idFromName("accounts"));

/** A board session over the binding `account` mints for `url`, named `name`. */
async function bindBoard(account: AccountProps, name: string, url = BOARD_URL) {
  expect(await hooks().bindAccount(name, account, url)).toBeNull();
  return hooks().startBoundSession(name);
}

const lastApiCall = () => inferlab.apiCalls[inferlab.apiCalls.length - 1]!;

/** The message an awaited call failed with, or "" when it succeeded. */
async function failure(call: PromiseLike<unknown>): Promise<string> {
  try {
    await call;
    return "";
  } catch (error) {
    return String(error);
  }
}

describe("connecting", () => {
  it("is a real connect flow once an InferLab origin is configured", async () => {
    await withExports(async exports => {
      expect(await exports.GatekeeperVendor({}).describe())
        .toMatchObject({ providesAuth: true, autoProvisionsAccount: false });
    });
  });

  it("keeps the person's session and backs the account with it", async () => {
    const account = await connect("keep");

    expect(inferlab.exchanges).toBe(1);
    // Unlike a sign-in, a connect keeps the session: nothing is signed out.
    expect(inferlab.logouts).toEqual([]);
    expect(signIns).toContainEqual({ label: "keep", email: "ada@example.com" });
    expect(await hooks().describeAccount(account)).toMatchObject({
      displayName: `InferOps (${API_HOST})`, uniqueName: "ada@example.com",
    });
  });

  it("does not vouch for an email InferLab has not verified, but still connects", async () => {
    inferlab.emailVerified = false;
    const account = await connect("unverified");
    expect(account.email).toBeUndefined();
    expect(await hooks().authenticatedEmail(account)).toBeNull();
    expect(await hooks().describeAccount(account)).toMatchObject({ uniqueName: "ada@example.com" });
  });

  // ADR 0019 (FAC-165): the Workshop keys a person's account on the InferLab principal. An account
  // connected before it was recorded names the principal its stored identity holds, so the one-off
  // subject pass can bind it; an auto-provisioned one names none.
  it("names the principal behind it, even when connected before the principal was recorded", async () => {
    await withExports(async exports => {
      expect(await exports.GatekeeperVendor({}).describe()).toMatchObject({ providesSubject: true });
    });
    const account = await connect("subject");
    expect(account).not.toHaveProperty("subject");
    expect(await hooks().authenticatedSubject(account)).toEqual({ issuer: "http://localhost:8080", subject: "u1" });
    expect(await hooks().authenticatedSubject({ accountId: crypto.randomUUID() })).toBeNull();
  });
});

describe("requests as the person", () => {
  it("carries the person's token and their workspace on every InferOps request", async () => {
    const account = await connect("headers");
    const token = inferlab.accessOf("refresh-1");

    const session = await bindBoard(account, "headers");
    const board = await session.readBoard();

    expect(board.project.identifier).toBe("DEMO");
    expect(inferlab.apiCalls.length).toBeGreaterThan(0);
    for (const call of inferlab.apiCalls) {
      expect(call.token).toBe(token);
      expect(call.workspaceId).toBe(OPS);
    }
    expect(inferlab.refreshes).toEqual([]);
  });

  it("refreshes an access token about to expire, rotating the session once", async () => {
    inferlab.accessTtlMs = 30_000;
    const account = await connect("refresh");
    const first = inferlab.accessOf("refresh-1");
    inferlab.accessTtlMs = HOUR;

    const session = await bindBoard(account, "refresh");
    await session.readBoard();

    expect(inferlab.refreshes).toEqual(["refresh-1"]);
    for (const call of inferlab.apiCalls) expect(call.token).not.toBe(first);
    expect(inferlab.sessions.has("refresh-2")).toBe(true);
  });

  it("heals a token InferOps rejects by refreshing, and retries once", async () => {
    const account = await connect("rejected");
    const session = await bindBoard(account, "rejected");
    // The access token stops working while the session itself stays refreshable.
    inferlab.access.delete(inferlab.accessOf("refresh-1"));

    const board = await session.readBoard();

    expect(board.project.identifier).toBe("DEMO");
    expect(inferlab.refreshes).toEqual(["refresh-1"]);
    expect(lastApiCall().token).toBe(inferlab.accessOf("refresh-2"));
    expect(expired).not.toContain("rejected");
  });

  it("reports a dead session once and refuses the account until it is reconnected", async () => {
    const account = await connect("dead");
    const session = await bindBoard(account, "dead");
    inferlab.endSession("refresh-1");

    expect(await failure(session.readBoard())).toContain("UNAUTHORIZED");
    expect(await failure(session.readBoard())).toContain("UNAUTHORIZED");

    expect(inferlab.refreshes).toEqual(["refresh-1"]);
    expect(expired.filter(label => label === "dead")).toEqual(["dead"]);
  });
});

describe("writes as the person", () => {
  it("does not apply a create or update proposed before the person's session ended", async () => {
    const account = await connect("ended-write");
    const session = await bindBoard(account, "ended-write");
    await session.createIssue({ title: "Proposed while signed in" });
    await session.openIssue(DEMO_1).update({ title: "Renamed" }, "1041");
    const proposed = (await hooks().log()).actions.slice(-2);
    expect(proposed.map(a => a.title))
      .toEqual(["Create issue: Proposed while signed in", "Update DEMO-1: title"]);
    inferlab.endSession("refresh-1");
    const writesBefore = inferlab.apiCalls.length;

    for (const action of proposed) {
      expect(await hooks().applyBound("ended-write", action.id))
        .toContain("does not permit it for this connection");
    }
    // Nothing reached InferOps' write endpoints with the dead token.
    expect(inferlab.apiCalls.slice(writesBefore).every(c => !c.path.startsWith("/project/issues")))
      .toBe(true);
  });
});

describe("revoking", () => {
  it("signs the session out at InferLab and forgets it", async () => {
    const account = await connect("revoke");
    const session = await bindBoard(account, "revoke");
    await session.readBoard();

    await hooks().revokeAccount(account);

    expect(inferlab.logouts).toEqual(["refresh-1"]);
    expect(await failure(session.readBoard())).toContain("not connected");
    // A disconnect is the person's own action, not an expiry.
    expect(expired).not.toContain("revoke");
  });
});

// FAC-300: the account a sign-in connects backs the Workshop session, which checks the InferLab
// session through it and ends the person's sign-in everywhere through it.
describe("the sign-in behind a Workshop session", () => {
  it("is live while InferLab refreshes the session, which rotates it", async () => {
    const account = await connect("check-live");

    expect(await hooks().checkSignIn(account)).toBe(true);

    expect(inferlab.refreshes).toEqual(["refresh-1"]);
    expect(inferlab.sessions.has("refresh-2")).toBe(true);
    expect(await hooks().checkSignIn(account)).toBe(true);
    expect(inferlab.refreshes).toEqual(["refresh-1", "refresh-2"]);
  });

  it("has ended once InferLab refuses the refresh, and the account refuses its bindings", async () => {
    const account = await connect("check-ended");
    const session = await bindBoard(account, "check-ended");
    inferlab.endSession("refresh-1");

    expect(await hooks().checkSignIn(account)).toBe(false);
    expect(await failure(session.readBoard())).toContain("UNAUTHORIZED");
    // The death is recorded: a second check asks InferLab nothing.
    expect(await hooks().checkSignIn(account)).toBe(false);
    expect(inferlab.refreshes).toEqual(["refresh-1"]);
  });

  it("says nothing either way when InferLab cannot answer", async () => {
    const account = await connect("check-down");
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) =>
      String(input).endsWith("/auth/refresh") ? new Response("down", { status: 503 }) : real(input, init));

    expect(await hooks().checkSignIn(account)).toMatch(/HTTP 503/);
    vi.stubGlobal("fetch", real);
    expect(await hooks().checkSignIn(account)).toBe(true);
  });

  it("is ended everywhere with /auth/sign-out, not only this session with /auth/logout", async () => {
    const account = await connect("sign-out");
    const session = await bindBoard(account, "sign-out");
    await session.readBoard();

    expect(await hooks().endSignIn(account)).toBeNull();

    expect(inferlab.signOuts).toEqual(["refresh-1"]);
    expect(inferlab.logouts).toEqual([]);
    expect(inferlab.sessions.size).toBe(0);
    expect(await failure(session.readBoard())).toContain("UNAUTHORIZED");
    expect(await hooks().checkSignIn(account)).toBe(false);
    // Idempotent: an ended session's sign-out is not a failure.
    expect(await hooks().endSignIn(account)).toBeNull();
  });

  it("reports a sign-out InferLab refused, so it never reads as done", async () => {
    const account = await connect("sign-out-down");
    inferlab.signOutDown = true;

    expect(await hooks().endSignIn(account)).toContain("HTTP 503");
    expect(inferlab.sessions.has("refresh-1")).toBe(true);
  });
});

describe("reconnecting", () => {
  it("stages the new session until the Workshop commits it, then signs the old one out", async () => {
    const account = await connect("reconnect");
    const session = await bindBoard(account, "reconnect");
    const first = inferlab.accessOf("refresh-1");

    const response = await finish(await hooks().reconnectAccount(account));
    const html = await response.text();
    expect(response.status, html).toBe(200);
    expect(html).toContain("reticket-reconnect");
    const stageId = reconnects.find(r => r.label === "reconnect")!.stageId;

    // Staged, not live: reads still use the first session.
    await session.readBoard();
    expect(lastApiCall().token).toBe(first);

    expect(await hooks().commitReconnect(account, stageId)).toBeNull();
    await session.readBoard();
    expect(lastApiCall().token).toBe(inferlab.accessOf("refresh-2"));
    expect(inferlab.logouts).toEqual(["refresh-1"]);
    expect(await hooks().commitReconnect(account, stageId)).toContain("awaiting confirmation");
  });
});

describe("workspaces named by board URLs", () => {
  it("stores each membership's slug at connect time and offers them by slug", async () => {
    const account = await connect("slugs");
    expect(inferlab.workspaceLists).toBe(1);
    expect(await hooks().listWorkspaces(account))
      .toEqual([{ value: "operations", title: "Ops", subtitle: "operations" }]);
    // A connected person names organization and workspace; only demo data has a default.
    expect(await hooks().defaultHost(account)).toBeNull();
  });

  it("resolves the URL's workspace slug to the person's own workspace and its credentials", async () => {
    const account = await connect("resolve");
    const session = await bindBoard(account, "resolve");
    await session.readBoard();
    expect(inferlab.apiCalls.length).toBeGreaterThan(0);
    for (const call of inferlab.apiCalls) {
      expect(call.workspaceId).toBe(OPS);
      expect(call.token).toBe(inferlab.accessOf("refresh-1"));
    }    expect(await hooks().mockOf(account, BOARD_URL)).toBe(false);
  });

  it("binds each of several workspaces by its own slug", async () => {
    inferlab.workspaces.push({ workspaceId: SALES, workspaceName: "Sales", product: "inferops" });
    inferlab.memberships.add(SALES);
    const account = await connect("several");

    expect(await hooks().listProjects(account, "acme.sales")).toEqual(["DEMO"]);
    expect(lastApiCall().workspaceId).toBe(SALES);
    const sales = await bindBoard(account, "several-sales", SALES_URL);
    const ops = await bindBoard(account, "several-ops", BOARD_URL);

    await sales.readBoard();
    expect(lastApiCall().workspaceId).toBe(SALES);
    await ops.readBoard();
    expect(lastApiCall().workspaceId).toBe(OPS);
  });

  it("refuses a workspace the person does not hold exactly like a missing project, before any request", async () => {
    const account = await connect("outside");
    // `knowledge` is a workspace of the tenant the person is not a member of; `nowhere` does not exist.
    const outside = await hooks().bindAccount("outside-1", account,
      "inferops://acme.knowledge/project/board/DEMO");
    const missing = await hooks().bindAccount("outside-2", account,
      "inferops://acme.nowhere/project/board/DEMO");
    const unknownProject = await hooks().bindAccount("outside-3", account,
      "inferops://acme.operations/project/board/NOPE");
    expect(outside).toBe("No InferOps project DEMO is available on acme.knowledge.");
    expect(missing).toBe("No InferOps project DEMO is available on acme.nowhere.");
    expect(unknownProject).toBe("No InferOps project NOPE is available on acme.operations.");
    expect(await hooks().listProjects(account, "acme.knowledge")).toEqual([]);
    // Only the unknown project's lookup reached InferOps, in the person's own workspace.
    for (const call of inferlab.apiCalls) expect(call.workspaceId).toBe(OPS);
  });

  it("takes no authority from the tenant label: a tampered tenant still means the person's own workspace", async () => {
    const account = await connect("tenant");
    // The identity carries a tenant id, never its slug, so the label is not compared (as in
    // InferOps); the workspace still resolves only among the person's own memberships.
    const session = await bindBoard(account, "tenant", "inferops://globex.operations/project/board/DEMO");
    await session.readBoard();
    for (const call of inferlab.apiCalls) expect(call.workspaceId).toBe(OPS);
    expect(await hooks().bindAccount("tenant-2", account, "inferops://globex.knowledge/project/board/DEMO"))
      .toBe("No InferOps project DEMO is available on globex.knowledge.");
  });

  it.each([
    "inferops://localhost:8080/project/board/DEMO",
    "inferops://operations/project/board/DEMO",
    "inferops://acme.operations.extra/project/board/DEMO",
    "inferops://ACME.operations/project/board/DEMO",
  ])("rejects the malformed authority of %s without a request", async url => {
    const account = await connect(`malformed-${url}`);
    expect(await hooks().bindAccount("malformed", account, url)).toContain("Not an InferOps project board URL");
    expect(inferlab.apiCalls).toEqual([]);
  });

  it("keeps demo.local the built-in demo data, never InferOps", async () => {
    const account = await connect("demo");
    const session = await bindBoard(account, "demo", "inferops://demo.local/project/board/DEMO");
    const board = await session.readBoard();
    expect(board.project.identifier).toBe("DEMO");
    expect(inferlab.apiCalls).toEqual([]);
    // Reported as mock data, so the Workshop refuses it in a space that is not test-only.
    expect(await hooks().mockOf(account, "inferops://demo.local/project/board/DEMO")).toBe(true);
  });

  it("fails the connect and signs the session out when InferOps cannot list the workspaces", async () => {
    inferlab.workspaceListDown = true;
    const url = await withExports(async exports => {
      const vendor = exports.GatekeeperVendor({});
      const callback = exports.TestConnectCallback({ props: { label: "list-down" } });
      return (await vendor.connectAccount(callback as never, { scopes: "full" })).url;
    });
    const response = await finish(url);
    expect(response.status).toBe(502);
    expect(await response.text()).toContain("could not list your workspaces");
    expect(inferlab.logouts).toEqual(["refresh-1"]);
    expect(signIns.find(s => s.label === "list-down")).toBeUndefined();
  });

  it("is denied by InferOps for a workspace the token cannot enter, without expiring the account", async () => {
    // InferLab listed Sales at sign-in, but InferOps no longer admits this person there.
    inferlab.workspaces.push({ workspaceId: SALES, workspaceName: "Sales", product: "inferops" });
    const account = await connect("denied");

    expect(await hooks().bindAccount("denied", account, SALES_URL)).toContain("FORBIDDEN");
    expect(lastApiCall().workspaceId).toBe(SALES);
    expect(inferlab.refreshes).toEqual([]);
    expect(expired).not.toContain("denied");

    // In a workspace the person belongs to, the same account works.
    await bindBoard(account, "denied");
  });

  it("admits a collaborator only when their own account reaches the project in the binding's workspace", async () => {
    inferlab.workspaces.push({ workspaceId: SALES, workspaceName: "Sales", product: "inferops" });
    inferlab.memberships.add(SALES);
    const owner = await connect("owner");
    await bindBoard(owner, "shared", SALES_URL);

    // A collaborator who belongs to Sales too.
    const member = await connect("member");
    expect(await hooks().addObserverFrom("shared", member)).toBeNull();

    // A collaborator whose InferLab account never listed Sales: refused before any request.
    inferlab.workspaces = inferlab.workspaces.filter(w => w.workspaceId !== SALES);
    const outsider = await connect("outsider");
    const calls = inferlab.apiCalls.length;
    expect(await hooks().addObserverFrom("shared", outsider)).toContain("cannot open");
    expect(inferlab.apiCalls.length).toBe(calls);
  });
});

describe("the InferMind Wiki of a connected person", () => {
  const WIKI = "inferops://acme.mind/knowledge/wiki";

  /** A person who belongs to the InferOps workspace `operations` and the InferMind workspace `mind`. */
  async function mindPerson(label: string) {
    inferlab.workspaces.push({ workspaceId: MIND, workspaceName: "Mind", product: "infermind" });
    inferlab.memberships.add(MIND);
    return connect(label);
  }

  it("binds the person's InferMind workspace by slug and reads it with their own token there", async () => {
    const account = await mindPerson("mind");
    expect((await hooks().listWikiWorkspaces(account)).map(w => w.value)).toEqual(["mind"]);
    expect((await hooks().listWorkspaces(account)).map(w => w.value)).toEqual(["operations"]);

    expect(await hooks().bindAccount("mind-wiki", account, WIKI)).toBeNull();
    const pages = await hooks().startBoundWikiSession("mind-wiki").listDocuments();
    expect(pages.map(p => p.slug)).toEqual(["handbook"]);
    expect(lastApiCall()).toMatchObject({ path: "/knowledge/documents", workspaceId: MIND });
    expect(lastApiCall().token).toBe(inferlab.accessOf("refresh-1"));
  });

  it("refuses an InferOps workspace as having no Wiki, before any request", async () => {
    const account = await mindPerson("nomind");
    const before = inferlab.apiCalls.length;
    expect(await hooks().bindAccount("ops-wiki", account, "inferops://acme.operations/knowledge/wiki"))
      .toBe("FORBIDDEN: acme.operations is an InferOps workspace without InferMind, so it has no Wiki.");
    // And an InferMind workspace is no board workspace.
    expect(await hooks().bindAccount("mind-board", account, "inferops://acme.mind/project/board/DEMO"))
      .toBe("No InferOps project DEMO is available on acme.mind.");
    expect(inferlab.apiCalls.length).toBe(before);
  });

  it("refuses a workspace the person does not hold like a missing Wiki, and takes nothing from the tenant label", async () => {
    const account = await mindPerson("elsewhere");
    const before = inferlab.apiCalls.length;
    expect(await hooks().bindAccount("w1", account, "inferops://acme.knowledge/knowledge/wiki"))
      .toBe("No InferMind Wiki is available on acme.knowledge.");
    expect(await hooks().bindAccount("w2", account, "inferops://acme.nowhere/knowledge/wiki"))
      .toBe("No InferMind Wiki is available on acme.nowhere.");
    expect(inferlab.apiCalls.length).toBe(before);

    // A tampered tenant label still means the person's own `mind` workspace.
    expect(await hooks().bindAccount("w3", account, "inferops://globex.mind/knowledge/wiki")).toBeNull();
    await hooks().startBoundWikiSession("w3").listDocuments();
    expect(lastApiCall().workspaceId).toBe(MIND);
  });

  it("reports InferOps' refusal (product or knowledge permission) as FORBIDDEN, without expiring the account", async () => {
    const account = await mindPerson("denied");
    expect(await hooks().bindAccount("denied-wiki", account, WIKI)).toBeNull();

    inferlab.knowledgeDenied = true;
    const message = await failure(hooks().startBoundWikiSession("denied-wiki").listDocuments());
    expect(message).toContain("FORBIDDEN: InferOps refused the Wiki for this connection");
    expect(message).not.toContain("Missing permission");
    expect(await hooks().bindAccount("denied-again", account, WIKI)).toContain("FORBIDDEN");
    expect(expired).not.toContain("denied");

    // The workspace stops being an InferMind one in InferOps after the connect.
    inferlab.knowledgeDenied = false;
    inferlab.infermind.delete(MIND);
    expect(await failure(hooks().startBoundWikiSession("denied-wiki").listDocuments()))
      .toContain("FORBIDDEN: InferOps refused the Wiki");
  });

  it("sends nothing for a page edit once the session is dead, and applies the same edit after a reconnect", async () => {
    const account = await mindPerson("dead-wiki");
    expect(await hooks().bindAccount("dead-wiki", account, WIKI)).toBeNull();
    await hooks().startBoundWikiSession("dead-wiki").updateDocumentBody(HANDBOOK, "Rewritten.", 3);
    const [action] = (await hooks().log()).actions.slice(-1);
    expect(action!.title).toContain("Handbook");

    // The session dies; the account learns it, so its credentials now fail before any request.
    inferlab.endSession("refresh-1");
    expect(await failure(hooks().startBoundWikiSession("dead-wiki").listDocuments())).toContain("UNAUTHORIZED");
    const callsBefore = inferlab.apiCalls.length;

    // Known not applied, not "possibly applied": nothing was sent, so it is not reconcile-only.
    const refused = await hooks().applyBound("dead-wiki", action!.id);
    expect(refused).toContain("was not applied");
    expect(refused).not.toContain("may or may not");
    expect(inferlab.apiCalls.slice(callsBefore)).toEqual([]);
    expect(inferlab.pageWrites).toEqual([]);

    const stageId = await (async () => {
      const response = await finish(await hooks().reconnectAccount(account));
      expect(response.status, await response.text()).toBe(200);
      return reconnects.find(r => r.label === "dead-wiki")!.stageId;
    })();
    expect(await hooks().commitReconnect(account, stageId)).toBeNull();

    expect(await hooks().applyBound("dead-wiki", action!.id)).toBeNull();
    expect(inferlab.pageWrites).toEqual([{ body: "Rewritten.", idempotencyKey: expect.stringMatching(/:\d+$/) }]);
    expect(inferlab.page.version).toBe(4);
  });

  it("admits a Wiki observer only when their own account reads the binding's Wiki", async () => {
    const owner = await mindPerson("wikiowner");
    expect(await hooks().bindAccount("shared-wiki", owner, WIKI)).toBeNull();
    const member = await connect("wikimember");
    expect(await hooks().addWikiObserverFrom("shared-wiki", member)).toBeNull();

    inferlab.memberships.delete(MIND);
    const outsider = await connect("wikioutsider");
    expect(await hooks().addWikiObserverFrom("shared-wiki", outsider))
      .toContain("cannot read the InferMind Wiki of acme.mind");
  });
});

describe("custom tables as the person", () => {
  const tables = env as unknown as { INFEROPS_TABLES_ENABLED?: string };
  beforeEach(() => { tables.INFEROPS_TABLES_ENABLED = "true"; });
  afterEach(() => { delete tables.INFEROPS_TABLES_ENABLED; });

  it("reads with the person's own token, through object.embed for the whole tenant.workspace, GET only", async () => {
    const account = await connect("table");
    expect(await hooks().bindAccount("table", account, TABLE_URL)).toBeNull();
    const { table, records } = await hooks().startBoundTableSession("table").listRecords();
    expect(table.columns.map(c => c.name)).toEqual(["serial"]);
    expect(records).toEqual([{ id: TABLE_ROW, tableVersion: 2, values: { serial: "SN-1" }, links: [] }]);
    expect(JSON.stringify({ table, records })).not.toContain("Ada");
    const embeds = inferlab.apiCalls.filter(c => c.path.startsWith("/object/embed"));
    expect(embeds.length).toBeGreaterThanOrEqual(2);
    for (const call of embeds) {
      expect(new URLSearchParams(call.path.split("?")[1]).get("ref"))
        .toMatch(new RegExp(`^inferops://acme\\.operations/object/table-view/${TABLE}\\?limit=`));
      expect(call.workspaceId).toBe(OPS);
      expect(call.token).toBe(inferlab.accessOf("refresh-1"));
    }
    expect(await hooks().listPickerTables(account, "acme.operations")).toEqual([
      expect.objectContaining({ value: TABLE, title: "Assets" }),
    ]);
  });

  it("refuses a colliding tenant label: InferOps checks the whole tenant.workspace on every read", async () => {
    const account = await connect("table-collide");
    // `operations` is the person's workspace slug, but `globex` is not their tenant. Unlike a board,
    // the label reaches InferOps in the reference, which refuses it, so the binding is refused.
    expect(await hooks().bindAccount("collide", account, `inferops://globex.operations/object/table/${TABLE}`))
      .toBe("No such InferOps custom table is available to you on globex.operations.");
    const probe = inferlab.apiCalls.find(c => c.path.startsWith("/object/embed"))!;
    expect(new URLSearchParams(probe.path.split("?")[1]).get("ref")).toContain("inferops://globex.operations/");
  });

  it("refuses a workspace the person does not hold, before any request, as it refuses a missing table", async () => {
    const account = await connect("table-outside");
    const outside = await hooks().bindAccount("t-outside", account, `inferops://acme.knowledge/object/table/${TABLE}`);
    const missing = await hooks().bindAccount("t-missing", account,
      "inferops://acme.operations/object/table/70000000-0000-4000-8000-0000000000ff");
    expect(outside).toBe("No such InferOps custom table is available to you on acme.knowledge.");
    expect(missing).toBe("No such InferOps custom table is available to you on acme.operations.");
    expect(inferlab.apiCalls.every(c => c.workspaceId === OPS)).toBe(true);
  });

  it("refuses reads once the session has ended, and once the account is revoked", async () => {
    const ended = await connect("table-ended");
    expect(await hooks().bindAccount("t-ended", ended, TABLE_URL)).toBeNull();
    inferlab.endSession("refresh-1");
    expect(await failure(hooks().startBoundTableSession("t-ended").listRecords())).toContain("UNAUTHORIZED");

    const revoked = await connect("table-revoked");
    expect(await hooks().bindAccount("t-revoked", revoked, TABLE_URL)).toBeNull();
    const session = hooks().startBoundTableSession("t-revoked");
    await session.describeTable();
    await hooks().revokeAccount(revoked);
    expect(await failure(session.listRecords())).toContain("not connected");
  });

  it("reads with the reconnected session once the Workshop commits it", async () => {
    const account = await connect("table-reconnect");
    expect(await hooks().bindAccount("t-reconnect", account, TABLE_URL)).toBeNull();
    const session = hooks().startBoundTableSession("t-reconnect");
    await session.listRecords();
    const first = inferlab.accessOf("refresh-1");
    expect((await finish(await hooks().reconnectAccount(account))).status).toBe(200);
    const stageId = reconnects.find(r => r.label === "table-reconnect")!.stageId;
    // Staged, not live: reads still use the first session.
    await session.listRecords();
    expect(lastApiCall().token).toBe(first);
    expect(await hooks().commitReconnect(account, stageId)).toBeNull();
    await session.listRecords();
    expect(lastApiCall().token).toBe(inferlab.accessOf("refresh-2"));
    expect(inferlab.logouts).toEqual(["refresh-1"]);
  });

  /** Starts a table read whose InferOps answer is held until `settle()`, which gives its failure. */
  const heldTableRead = (name: string) =>
    heldRead("embed", () => failure(hooks().startBoundTableSession(name).listRecords()));

  const tableObservations = async () =>
    (await hooks().log()).observations.filter(title => title === "List InferOps custom table rows").length;

  it("discards an answer that arrives after a reconnect committed while it was in flight", async () => {
    const account = await connect("table-fence-reconnect");
    expect(await hooks().bindAccount("t-fence-reconnect", account, TABLE_URL)).toBeNull();
    const observed = await tableObservations();
    const read = await heldTableRead("t-fence-reconnect");

    expect((await finish(await hooks().reconnectAccount(account))).status).toBe(200);
    const stageId = reconnects.find(r => r.label === "table-fence-reconnect")!.stageId;
    expect(await hooks().commitReconnect(account, stageId)).toBeNull();

    // InferOps answered the old session's request successfully; the answer is still discarded.
    expect(await read.settle()).toBe("InferOpsError: UNAVAILABLE: This InferOps connection changed. Try again.");
    expect(await tableObservations()).toBe(observed);
    // The next read runs under the new session.
    expect((await hooks().startBoundTableSession("t-fence-reconnect").listRecords()).records).toHaveLength(1);
    expect(lastApiCall().token).toBe(inferlab.accessOf("refresh-2"));
  });

  it("discards an answer that arrives after the account was revoked while it was in flight", async () => {
    const account = await connect("table-fence-revoke");
    expect(await hooks().bindAccount("t-fence-revoke", account, TABLE_URL)).toBeNull();
    const observed = await tableObservations();
    const read = await heldTableRead("t-fence-revoke");

    await hooks().revokeAccount(account);

    const outcome = await read.settle();
    expect(outcome).toMatch(/^InferOpsError: (UNAVAILABLE|UNAUTHORIZED): /);
    expect(outcome).not.toContain("SN-1");
    expect(await tableObservations()).toBe(observed);
    expect(await failure(hooks().startBoundTableSession("t-fence-revoke").listRecords())).not.toBe("");
  });

  it("never admits a collaborator, even one who holds the workspace", async () => {
    const owner = await connect("table-owner");
    expect(await hooks().bindAccount("t-shared", owner, TABLE_URL)).toBeNull();
    const member = await connect("table-member");
    expect(await hooks().addTableObserverFrom("t-shared", member)).toContain("cannot be shared");
  });
});

describe("workspace members as the person", () => {
  const vars = env as unknown as { INFEROPS_MEMBERS_ENABLED?: string; INFEROPS_COMPANY?: string };
  beforeEach(() => { vars.INFEROPS_MEMBERS_ENABLED = "true"; });
  afterEach(() => {
    delete vars.INFEROPS_MEMBERS_ENABLED;
    delete vars.INFEROPS_COMPANY;
  });
  const MEMBERS_URL = "inferops://acme.operations/portal/members";
  const unavailable = (host: string) => `No InferOps member list is available to you on ${host}.`;

  it("reads member.list with the person's own token in the bound workspace, GET only, no email", async () => {
    const account = await connect("members");
    expect(await hooks().bindAccount("members", account, MEMBERS_URL)).toBeNull();
    const result = await hooks().startBoundMembersSession("members").listMembers();
    expect(result.workspace).toEqual({ workspaceId: OPS, workspaceName: "Ops", product: "inferops" });
    expect(result.members.map(m => [m.name, m.role])).toEqual([["Ada Admin", "admin"], ["sre-agent", "operations"]]);
    expect(JSON.stringify(result)).not.toContain("ada@acme.test");
    expect(JSON.stringify(result)).not.toContain("email");
    const reads = inferlab.apiCalls.filter(c => c.path.startsWith("/workspace/members"));
    // The binding's probe and the session's read: nothing else, and nothing outside the workspace.
    expect(reads.map(c => c.path)).toEqual(["/workspace/members", "/workspace/members"]);
    for (const call of reads) {
      expect(call.workspaceId).toBe(OPS);
      expect(call.token).toBe(inferlab.accessOf("refresh-1"));
    }
    expect(await hooks().listWorkspaces(account)).toEqual([expect.objectContaining({ value: "operations" })]);
  });

  it("refuses every unavailable list with one message per host, whatever the cause", async () => {
    // No member:read (or an explicit deny): InferOps' 403.
    const denied = await connect("members-denied");
    inferlab.memberReadDenied = true;
    const noPermission = await hooks().bindAccount("m-denied", denied, MEMBERS_URL);
    inferlab.memberReadDenied = false;
    // Membership lost in InferOps since the sign-in: InferOps' 403 for the workspace.
    const gone = await connect("members-gone");
    inferlab.memberships.delete(OPS);
    const notMember = await hooks().bindAccount("m-gone", gone, MEMBERS_URL);
    inferlab.memberships.add(OPS);
    expect(noPermission).toBe(unavailable("acme.operations"));
    expect(notMember).toBe(noPermission);

    // A workspace the person does not hold, and an InferMind one: refused before any request.
    const outside = await connect("members-outside");
    const before = inferlab.apiCalls.filter(c => c.path.startsWith("/workspace/members")).length;
    expect(await hooks().bindAccount("m-outside", outside, "inferops://acme.sales/portal/members"))
      .toBe(unavailable("acme.sales"));
    inferlab.workspaces.push({ workspaceId: MIND, workspaceName: "Mind", product: "infermind" });
    inferlab.memberships.add(MIND);
    const mind = await connect("members-mind");
    expect(await hooks().bindAccount("m-mind", mind, "inferops://acme.mind/portal/members"))
      .toBe(unavailable("acme.mind"));
    expect(inferlab.apiCalls.filter(c => c.path.startsWith("/workspace/members")).length).toBe(before);
  });

  it("treats the tenant label as inert, as boards do: it only ever reads the person's own workspace", async () => {
    // `operations` is the person's slug; `globex` is not their tenant. The label never reaches
    // InferOps (member.list takes no reference), so the binding reads their own workspace only.
    const account = await connect("members-label");
    expect(await hooks().bindAccount("m-label", account, "inferops://globex.operations/portal/members")).toBeNull();
    const result = await hooks().startBoundMembersSession("m-label").listMembers();
    expect(result.workspace.workspaceId).toBe(OPS);
    expect(inferlab.apiCalls.filter(c => c.path.startsWith("/workspace/members")).every(c => c.workspaceId === OPS))
      .toBe(true);
  });

  it("refuses a portal/members binding backed by another company's stored account", async () => {
    const companyA = "a0000000-0000-4000-8000-00000000000a";
    const companyB = "b0000000-0000-4000-8000-00000000000b";
    inferlab.tenantId = companyA;
    vars.INFEROPS_COMPANY = companyA;
    const account = await connect("members-other-company");

    // Model a connection saved before this deployment was assigned to company B. The guard must
    // run before the resource probe, without revealing anything about company A's member list.
    vars.INFEROPS_COMPANY = companyB;
    const before = inferlab.apiCalls.length;
    const refused = await hooks().bindAccount("m-other-company", account, MEMBERS_URL);
    expect(refused).toContain("belongs to another company");
    expect(inferlab.apiCalls.slice(before)).toEqual([]);
  });

  it("refuses reads once the session has ended, and once the account is revoked", async () => {
    const ended = await connect("members-ended");
    expect(await hooks().bindAccount("m-ended", ended, MEMBERS_URL)).toBeNull();
    inferlab.endSession("refresh-1");
    expect(await failure(hooks().startBoundMembersSession("m-ended").listMembers())).toContain("UNAUTHORIZED");

    const revoked = await connect("members-revoked");
    expect(await hooks().bindAccount("m-revoked", revoked, MEMBERS_URL)).toBeNull();
    const session = hooks().startBoundMembersSession("m-revoked");
    await session.listMembers();
    await hooks().revokeAccount(revoked);
    expect(await failure(session.listMembers())).toContain("not connected");
  });

  /** Starts a members read whose InferOps answer is held until `settle()`, which gives its failure. */
  const heldMembersRead = (name: string) =>
    heldRead("members", () => failure(hooks().startBoundMembersSession(name).listMembers()));

  const membersObservations = async () =>
    (await hooks().log()).observations.filter(title => title === "List InferOps workspace members").length;

  it("discards an answer that arrives after a reconnect committed while it was in flight", async () => {
    const account = await connect("members-fence-reconnect");
    expect(await hooks().bindAccount("m-fence-reconnect", account, MEMBERS_URL)).toBeNull();
    const observed = await membersObservations();
    const read = await heldMembersRead("m-fence-reconnect");

    expect((await finish(await hooks().reconnectAccount(account))).status).toBe(200);
    const stageId = reconnects.find(r => r.label === "members-fence-reconnect")!.stageId;
    expect(await hooks().commitReconnect(account, stageId)).toBeNull();

    expect(await read.settle()).toBe("InferOpsError: UNAVAILABLE: This InferOps connection changed. Try again.");
    expect(await membersObservations()).toBe(observed);
    expect((await hooks().startBoundMembersSession("m-fence-reconnect").listMembers()).members).toHaveLength(2);
    expect(lastApiCall().token).toBe(inferlab.accessOf("refresh-2"));
  });

  it("discards an answer that arrives after the account was revoked while it was in flight", async () => {
    const account = await connect("members-fence-revoke");
    expect(await hooks().bindAccount("m-fence-revoke", account, MEMBERS_URL)).toBeNull();
    const observed = await membersObservations();
    const read = await heldMembersRead("m-fence-revoke");

    await hooks().revokeAccount(account);

    const outcome = await read.settle();
    expect(outcome).toMatch(/^InferOpsError: (UNAVAILABLE|UNAUTHORIZED): /);
    expect(outcome).not.toContain("Ada");
    expect(await membersObservations()).toBe(observed);
  });

  it("never admits a collaborator, even one who holds the workspace", async () => {
    const owner = await connect("members-owner");
    expect(await hooks().bindAccount("m-shared", owner, MEMBERS_URL)).toBeNull();
    const member = await connect("members-member");
    expect(await hooks().addMembersObserverFrom("m-shared", member)).toContain("cannot be shared");
  });
});

describe("dispatch company boundary", () => {
  const vars = env as unknown as {
    CODING_WORKBENCH_ENABLED?: string;
    CODING_WORKBENCH_REPOS?: string;
    INFEROPS_COMPANY?: string;
  };
  afterEach(() => {
    delete vars.CODING_WORKBENCH_ENABLED;
    delete vars.CODING_WORKBENCH_REPOS;
    delete vars.INFEROPS_COMPANY;
  });

  it("refuses a dispatch binding backed by another company's stored account before project lookup", async () => {
    const companyA = "a0000000-0000-4000-8000-00000000000a";
    const companyB = "b0000000-0000-4000-8000-00000000000b";
    inferlab.tenantId = companyA;
    vars.INFEROPS_COMPANY = companyA;
    vars.CODING_WORKBENCH_ENABLED = "true";
    vars.CODING_WORKBENCH_REPOS = "40000000-0000-4000-8000-000000000001";
    const account = await connect("dispatch-other-company");

    // An existing account cannot keep using its credentials after the deployment's company
    // changes. In particular, the project existence probe must not reach the other company's API.
    vars.INFEROPS_COMPANY = companyB;
    const before = inferlab.apiCalls.length;
    const refused = await hooks().bindAccount(
      "dispatch-other-company", account, "inferops://acme.operations/project/dispatch/DEMO",
    );
    expect(refused).toContain("belongs to another company");
    expect(inferlab.apiCalls.slice(before)).toEqual([]);
  });
});

describe("workflow policies as the person", () => {
  const vars = env as unknown as { INFEROPS_WORKFLOW_POLICY_ENABLED?: string };
  beforeEach(() => { vars.INFEROPS_WORKFLOW_POLICY_ENABLED = "true"; });
  afterEach(() => { delete vars.INFEROPS_WORKFLOW_POLICY_ENABLED; });
  const WORKFLOW_URL = "inferops://acme.operations/project/workflow/DEMO";
  const unavailable = (host: string) => `No InferOps workflow policy is available to you on ${host}.`;
  const workflowCalls = () => inferlab.apiCalls.filter(c => c.path.startsWith("/project/projects"));
  const CANARIES = ["canary", "c0a9e700-0000-4000-8000-0000000a9e71", "c0b1b500-0000-4000-8000-0000000b1b51"];

  it("reads with the person's own token in the bound workspace: two GETs per read, no reasons, agents or publisher", async () => {
    const account = await connect("workflow");
    expect(await hooks().bindAccount("workflow", account, WORKFLOW_URL)).toBeNull();
    const result = await hooks().startBoundWorkflowPolicySession("workflow").readWorkflowPolicy();
    expect(result).toMatchObject({ projectId: DEMO.id, workflow: "content", configured: true, revision: "3" });
    expect(result.policy!.rules!.map(rule => rule.id)).toEqual(["owners-all", "no-agent-publish"]);
    for (const canary of CANARIES) expect(JSON.stringify(result)).not.toContain(canary);
    // The probe's two GETs and the read's two: nothing else, and nothing outside the workspace.
    expect(workflowCalls().map(c => c.path)).toEqual([
      "/project/projects", `/project/projects/${DEMO.id}/workflow?workflow=content`,
      "/project/projects", `/project/projects/${DEMO.id}/workflow?workflow=content`,
    ]);
    for (const call of workflowCalls()) {
      expect(call.workspaceId).toBe(OPS);
      expect(call.token).toBe(inferlab.accessOf("refresh-1"));
    }
    const text = (await hooks().log()).observationTexts.at(-1)!;
    expect(text).toBe("Read the configured workflow policy of DEMO on acme.operations at revision 3.");
  });

  it("refuses every unavailable policy with one message per host, whatever the cause", async () => {
    // An explicit project:read deny (or no grant): InferOps' 403 on workflow.get.
    const denied = await connect("workflow-denied");
    inferlab.workflowReadDenied = true;
    const noPermission = await hooks().bindAccount("w-denied", denied, WORKFLOW_URL);
    inferlab.workflowReadDenied = false;
    // Membership lost in InferOps since the sign-in: InferOps' 403 for the workspace.
    const gone = await connect("workflow-gone");
    inferlab.memberships.delete(OPS);
    const notMember = await hooks().bindAccount("w-gone", gone, WORKFLOW_URL);
    inferlab.memberships.add(OPS);
    // A key that is not in the bound workspace's list (it exists only in another workspace).
    const elsewhere = await connect("workflow-elsewhere");
    const otherKey = await hooks().bindAccount("w-elsewhere", elsewhere, "inferops://acme.operations/project/workflow/SALES");
    // A workspace with no projects at all.
    const empty = await connect("workflow-empty");
    inferlab.noProjects = true;
    const noProjects = await hooks().bindAccount("w-empty", empty, WORKFLOW_URL);
    inferlab.noProjects = false;
    for (const outcome of [noPermission, notMember, otherKey, noProjects]) {
      expect(outcome).toBe(unavailable("acme.operations"));
    }

    // A workspace the person does not hold, and an InferMind one: refused before any request.
    const outside = await connect("workflow-outside");
    const before = workflowCalls().length;
    expect(await hooks().bindAccount("w-outside", outside, "inferops://acme.sales/project/workflow/DEMO"))
      .toBe(unavailable("acme.sales"));
    inferlab.workspaces.push({ workspaceId: MIND, workspaceName: "Mind", product: "infermind" });
    inferlab.memberships.add(MIND);
    const mind = await connect("workflow-mind");
    expect(await hooks().bindAccount("w-mind", mind, "inferops://acme.mind/project/workflow/DEMO"))
      .toBe(unavailable("acme.mind"));
    expect(workflowCalls().length).toBe(before);
  });

  it("turns a deny that arrives after the bind into the one NOT_FOUND on the next read", async () => {
    const account = await connect("workflow-later");
    expect(await hooks().bindAccount("w-later", account, WORKFLOW_URL)).toBeNull();
    inferlab.workflowReadDenied = true;
    expect(await failure(hooks().startBoundWorkflowPolicySession("w-later").readWorkflowPolicy()))
      .toBe("InferOpsError: NOT_FOUND: No such workflow policy is available to you.");
  });

  it("treats the tenant label as inert: a second tenant's label only ever reads the person's own workspace", async () => {
    const account = await connect("workflow-label");
    expect(await hooks().bindAccount("w-label", account, "inferops://globex.operations/project/workflow/DEMO")).toBeNull();
    await hooks().startBoundWorkflowPolicySession("w-label").readWorkflowPolicy();
    expect(workflowCalls().every(c => c.workspaceId === OPS)).toBe(true);
  });

  it("fails a malformed answer closed with no data and no value", async () => {
    const account = await connect("workflow-malformed");
    expect(await hooks().bindAccount("w-malformed", account, WORKFLOW_URL)).toBeNull();
    const broken = structuredClone(DEMO_WORKFLOW.projects.DEMO) as { head: Record<string, any> };
    broken.head.policy.lanes[0].color = "canary-new-provider-field";
    inferlab.workflowAnswer = broken;
    const outcome = await failure(hooks().startBoundWorkflowPolicySession("w-malformed").readWorkflowPolicy());
    expect(outcome).toMatch(/^InferOpsError: UNAVAILABLE: /);
    expect(outcome).not.toContain("canary");
  });

  it("refuses reads once the session has ended (401, adjudicated by the account), and once the account is revoked", async () => {
    const ended = await connect("workflow-ended");
    expect(await hooks().bindAccount("w-ended", ended, WORKFLOW_URL)).toBeNull();
    inferlab.endSession("refresh-1");
    expect(await failure(hooks().startBoundWorkflowPolicySession("w-ended").readWorkflowPolicy())).toContain("UNAUTHORIZED");

    const revoked = await connect("workflow-revoked");
    expect(await hooks().bindAccount("w-revoked", revoked, WORKFLOW_URL)).toBeNull();
    const session = hooks().startBoundWorkflowPolicySession("w-revoked");
    await session.readWorkflowPolicy();
    await hooks().revokeAccount(revoked);
    expect(await failure(session.readWorkflowPolicy())).toContain("not connected");
  });

  it("refuses the next read once the switch is turned off mid-session, and resumes when it is back on", async () => {
    const account = await connect("workflow-switch");
    expect(await hooks().bindAccount("w-switch", account, WORKFLOW_URL)).toBeNull();
    const session = hooks().startBoundWorkflowPolicySession("w-switch");
    await session.readWorkflowPolicy();
    const before = workflowCalls().length;
    delete vars.INFEROPS_WORKFLOW_POLICY_ENABLED;
    expect(await failure(session.readWorkflowPolicy())).toContain("DISABLED");
    expect(workflowCalls().length).toBe(before);
    vars.INFEROPS_WORKFLOW_POLICY_ENABLED = "true";
    expect((await session.readWorkflowPolicy()).revision).toBe("3");
  });

  /** Starts a workflow read whose InferOps answer is held until `settle()`, which gives its failure. */
  const heldWorkflowRead = (name: string) =>
    heldRead("workflow", () => failure(hooks().startBoundWorkflowPolicySession(name).readWorkflowPolicy()));

  const workflowObservations = async () =>
    (await hooks().log()).observations.filter(title => title === "Read InferOps workflow policy").length;

  it("discards an answer that arrives after a reconnect committed while it was in flight", async () => {
    const account = await connect("workflow-fence-reconnect");
    expect(await hooks().bindAccount("w-fence-reconnect", account, WORKFLOW_URL)).toBeNull();
    const observed = await workflowObservations();
    const read = await heldWorkflowRead("w-fence-reconnect");

    expect((await finish(await hooks().reconnectAccount(account))).status).toBe(200);
    const stageId = reconnects.find(r => r.label === "workflow-fence-reconnect")!.stageId;
    expect(await hooks().commitReconnect(account, stageId)).toBeNull();

    expect(await read.settle()).toBe("InferOpsError: UNAVAILABLE: This InferOps connection changed. Try again.");
    expect(await workflowObservations()).toBe(observed);
    expect((await hooks().startBoundWorkflowPolicySession("w-fence-reconnect").readWorkflowPolicy()).revision).toBe("3");
    expect(lastApiCall().token).toBe(inferlab.accessOf("refresh-2"));
  });

  it("discards an answer that arrives after the account was revoked while it was in flight", async () => {
    const account = await connect("workflow-fence-revoke");
    expect(await hooks().bindAccount("w-fence-revoke", account, WORKFLOW_URL)).toBeNull();
    const observed = await workflowObservations();
    const read = await heldWorkflowRead("w-fence-revoke");

    await hooks().revokeAccount(account);

    const outcome = await read.settle();
    expect(outcome).toMatch(/^InferOpsError: (UNAVAILABLE|UNAUTHORIZED): /);
    expect(outcome).not.toContain("owners-all");
    expect(await workflowObservations()).toBe(observed);
  });

  it("never admits a collaborator, even one who holds the workspace", async () => {
    const owner = await connect("workflow-owner");
    expect(await hooks().bindAccount("w-shared", owner, WORKFLOW_URL)).toBeNull();
    const member = await connect("workflow-member");
    expect(await hooks().addWorkflowPolicyObserverFrom("w-shared", member)).toContain("cannot be shared");
  });

  it("sends nothing but GETs, ever", async () => {
    const account = await connect("workflow-gets");
    expect(await hooks().bindAccount("w-gets", account, WORKFLOW_URL)).toBeNull();
    await hooks().startBoundWorkflowPolicySession("w-gets").readWorkflowPolicy();
    expect(workflowCalls()).toHaveLength(4);
    expect(workflowCalls().every(call => call.method === "GET")).toBe(true);
  });
});

describe("host boards, the kernel-only read of a board binding's fixed target", () => {
  const vars = env as unknown as { INFEROPS_HOST_BOARDS?: string; INFEROPS_ENABLED?: string };
  beforeEach(() => { vars.INFEROPS_HOST_BOARDS = "true"; });
  afterEach(() => {
    delete vars.INFEROPS_HOST_BOARDS;
    delete vars.INFEROPS_ENABLED;
  });

  // The hooks' RPC typing loses the union, so the answers are typed back here.
  type BindingProps = { accountId: string; host: string; projectKey: string; connected?: boolean; workspaceId?: string };
  const boardOf = async (name: string) => await hooks().boundHostBoard(name) as unknown as HostBoardRead;
  const fenceOf = async (name: string) => await hooks().boundHostFence(name) as unknown as HostBoardFence | null;
  const boardFor = async (props: BindingProps) => await hooks().hostBoard(props) as unknown as HostBoardRead;
  const fenceFor = async (props: BindingProps) => await hooks().hostFence(props) as unknown as HostBoardFence | null;
  const okRead = (read: HostBoardRead) => {
    if (read.status !== "ok") throw new Error(`expected ok, got ${JSON.stringify(read)}`);
    return read;
  };

  const snapshotCalls = () => inferlab.apiCalls.filter(c => c.path.startsWith("/project/board-snapshot"));

  /** Connects `label`, binds the board and returns the account and the API calls the binding made. */
  async function bound(label: string) {
    const account = await connect(label);
    expect(await hooks().bindAccount(label, account, BOARD_URL)).toBeNull();
    return { account, before: inferlab.apiCalls.length };
  }

  /** Only board snapshot reads were sent since `before`: never project.board, the project list or anything else. */
  function expectOnlySnapshotsSince(before: number) {
    for (const call of inferlab.apiCalls.slice(before)) expect(call.path).toMatch(/^\/project\/board-snapshot\?ref=/);
  }

  it("reads the binding's own board on the principal lane, with its scope and the fence of the attempt", async () => {
    const { before } = await bound("hb-ok");
    const observed = (await hooks().log()).observations.length;

    const read = await boardOf("hb-ok");

    expect(read).toEqual({
      status: "ok",
      scope: { workspaceId: OPS, projectId: DEMO.id },
      snapshot: SNAPSHOT,
      fence: await fenceOf("hb-ok"),
    });
    expect(okRead(read).fence.identity).not.toBe("");
    expect(snapshotCalls()).toHaveLength(1);
    const [call] = snapshotCalls();
    expect(new URLSearchParams(call!.path.split("?")[1]).get("ref")).toBe(BOARD_URL);
    expect(call!.workspaceId).toBeNull();
    expect(call!.token).toBe(inferlab.accessOf("refresh-1"));
    expectOnlySnapshotsSince(before);
    // The kernel owns the audit: the gatekeeper records no observation.
    expect((await hooks().log()).observations).toHaveLength(observed);
  });

  it("is unreachable while INFEROPS_HOST_BOARDS is off, or while InferOps is off whatever it says", async () => {
    const { before } = await bound("hb-off");
    delete vars.INFEROPS_HOST_BOARDS;
    expect(await boardOf("hb-off")).toEqual({ status: "unavailable", reason: "disabled" });
    expect(await fenceOf("hb-off")).toBeNull();
    vars.INFEROPS_HOST_BOARDS = "yes";
    expect(await boardOf("hb-off")).toEqual({ status: "unavailable", reason: "disabled" });
    vars.INFEROPS_HOST_BOARDS = "true";
    vars.INFEROPS_ENABLED = "false";
    expect(await boardOf("hb-off")).toEqual({ status: "unavailable", reason: "disabled" });
    expect(await fenceOf("hb-off")).toBeNull();
    expect(inferlab.apiCalls.length).toBe(before);
    // Back on, the same binding reads again: the switch deletes nothing.
    delete vars.INFEROPS_ENABLED;
    expect((await boardOf("hb-off")).status).toBe("ok");
  });

  it("takes its target from the props alone and refuses a key outside InferOps' bound before any request", async () => {
    const account = await connect("hb-key");
    const before = inferlab.apiCalls.length;
    const props = { accountId: account.accountId, connected: true, host: "acme.operations", workspaceId: OPS };
    for (const projectKey of ["DEMOKEY0001", "demo", "Demo", "1DEMO", ""]) {
      expect(await boardFor({ ...props, projectKey }), projectKey)
        .toEqual({ status: "unavailable", reason: "invalid-target" });
    }
    expect(await boardFor({ ...props, host: "acme", projectKey: "DEMO" }))
      .toEqual({ status: "unavailable", reason: "invalid-target" });
    expect(inferlab.apiCalls.length).toBe(before);
    // The ten-character bound itself is a target: the reference is built from exactly these props.
    expect(await boardFor({ ...props, projectKey: "DEMOKEY001" }))
      .toEqual({ status: "unavailable", reason: "not-found" });
    expect(new URLSearchParams(lastApiCall().path.split("?")[1]).get("ref"))
      .toBe("inferops://acme.operations/project/board/DEMOKEY001");
  });

  it("never reads for a demo, unconnected or unresolved binding, and never falls back to anything", async () => {
    const account = await connect("hb-demo");
    const before = { api: inferlab.apiCalls.length, refreshes: inferlab.refreshes.length };
    expect(await boardFor({ accountId: account.accountId, connected: true, host: "demo.local", projectKey: "DEMO" }))
      .toEqual({ status: "not-connected" });
    expect(await boardFor({ accountId: crypto.randomUUID(), host: "demo.local", projectKey: "DEMO" }))
      .toEqual({ status: "not-connected" });
    expect(await boardFor({ accountId: crypto.randomUUID(), host: "acme.operations", projectKey: "DEMO" }))
      .toEqual({ status: "not-connected" });
    expect(await boardFor({ accountId: account.accountId, connected: true, host: "acme.operations", projectKey: "DEMO" }))
      .toEqual({ status: "not-connected" });
    expect(await fenceFor({ accountId: account.accountId, connected: true, host: "demo.local", projectKey: "DEMO" }))
      .toBeNull();
    expect(inferlab.apiCalls.length).toBe(before.api);
    expect(inferlab.refreshes.length).toBe(before.refreshes);
  });

  it("reduces every refusal and malformed answer to a status, with nothing InferOps said", async () => {
    const { before } = await bound("hb-refusals");
    const said = "server detail that must not leak";
    const cases: Array<[() => Response, unknown]> = [
      [() => Response.json({ error: { code: "NOT_FOUND", message: said } }, { status: 404 }), { status: "unavailable", reason: "not-found" }],
      [() => Response.json({ error: { code: "SNAPSHOT_TOO_LARGE", message: said, details: { bound: "issues", limit: 500 } } }, { status: 422 }),
        { status: "unavailable", reason: "too-large" }],
      [() => Response.json({ error: { code: "FORBIDDEN", message: said } }, { status: 403 }), { status: "unavailable", reason: "forbidden" }],
      [() => Response.json({ error: { code: "VALIDATION", message: said } }, { status: 400 }), { status: "unavailable", reason: "invalid-target" }],
      [() => new Response(said, { status: 502 }), { status: "unavailable", reason: "provider" }],
      [() => Response.json({ scope: { workspaceId: OPS, projectId: DEMO.id }, snapshot: SNAPSHOT, said }), { status: "unavailable", reason: "provider" }],
      [() => Response.json({ error: { code: "NOT_FOUND", message: said } }), { status: "unavailable", reason: "provider" }],
      // Another workspace's or project's board is never shown as this binding's.
      [() => Response.json({ scope: { workspaceId: SALES, projectId: DEMO.id }, snapshot: SNAPSHOT }), { status: "unavailable", reason: "provider" }],
      [() => Response.json({ scope: { workspaceId: OPS, projectId: DEMO.id }, snapshot: { ...SNAPSHOT, project: { identifier: "OTHER", name: "Other" } } }),
        { status: "unavailable", reason: "provider" }],
    ];
    for (const [answer, expected] of cases) {
      inferlab.snapshotAnswer = answer;
      const read = await boardOf("hb-refusals");
      expect(read).toEqual(expected);
      expect(JSON.stringify(read)).not.toContain(said);
    }
    expect(snapshotCalls()).toHaveLength(cases.length);
    expectOnlySnapshotsSince(before);
  });

  it("is not-connected once the session has ended, or the account is revoked", async () => {
    const { account, before } = await bound("hb-dead");
    inferlab.endSession("refresh-1");
    expect(await boardOf("hb-dead")).toEqual({ status: "not-connected" });
    expect(await fenceOf("hb-dead")).toBeNull();
    expectOnlySnapshotsSince(before);

    const revoked = await bound("hb-revoked");
    await hooks().revokeAccount(revoked.account);
    const sent = inferlab.apiCalls.length;
    expect(await boardOf("hb-revoked")).toEqual({ status: "not-connected" });
    expect(inferlab.apiCalls.length).toBe(sent);
    expect(account.accountId).not.toBe(revoked.account.accountId);
  });

  it("heals a token InferOps rejects and fences on the retry's own read", async () => {
    const { before } = await bound("hb-retry");
    const first = await fenceOf("hb-retry");
    inferlab.access.delete(inferlab.accessOf("refresh-1"));

    const read = await boardOf("hb-retry");

    const { fence } = okRead(read);
    // The refresh superseded the credential the first attempt used: the fence is the retry's.
    expect(fence.identity).not.toBe(first!.identity);
    expect(fence.generation).toBe(first!.generation);
    expect(await fenceOf("hb-retry")).toEqual(fence);
    const tokens = snapshotCalls().map(c => c.token);
    expect(tokens).toHaveLength(2);
    expect(tokens[0]).not.toBe(tokens[1]);
    expect(tokens[1]).toBe(inferlab.accessOf("refresh-2"));
    expect(inferlab.refreshes).toEqual(["refresh-1"]);
    expectOnlySnapshotsSince(before);
  });

  /** Starts a host-board read whose InferOps answer is held until `settle()`. */
  const heldBoardRead = (name: string) => heldRead("snapshot", () => boardOf(name));

  it("discards an answer held in flight across a reconnect as stale, then reads as the new session", async () => {
    const { account, before } = await bound("hb-reconnect");
    const read = await heldBoardRead("hb-reconnect");
    expect((await finish(await hooks().reconnectAccount(account))).status).toBe(200);
    const stageId = reconnects.find(r => r.label === "hb-reconnect")!.stageId;
    expect(await hooks().commitReconnect(account, stageId)).toBeNull();

    // InferOps answered the old session's request successfully; the answer is still discarded.
    expect(await read.settle()).toEqual({ status: "stale" });
    const next = await boardOf("hb-reconnect");
    expect(lastApiCall().token).toBe(inferlab.accessOf("refresh-2"));
    expect(okRead(next).fence).toEqual(await fenceOf("hb-reconnect"));
    expectOnlySnapshotsSince(before);
  });

  it("discards an answer held in flight across a revoke as stale, then reads as not-connected", async () => {
    const { account, before } = await bound("hb-revoke");
    const read = await heldBoardRead("hb-revoke");
    await hooks().revokeAccount(account);

    const outcome = await read.settle();
    expect(outcome).toEqual({ status: "stale" });
    expect(JSON.stringify(outcome)).not.toContain("DEMO-1");
    expect(await boardOf("hb-revoke")).toEqual({ status: "not-connected" });
    expectOnlySnapshotsSince(before);
  });

  describe("normalization boundaries", () => {
    const SENTINEL = "PRIVATE_CUSTOMER_SENTINEL";
    const config = env as unknown as { INFEROPS_BASE_URL?: string; INFERLAB_AUTH_ORIGIN?: string };
    const origin = config.INFERLAB_AUTH_ORIGIN;
    let logged: string[];
    beforeEach(() => {
      logged = [];
      for (const level of ["debug", "info", "log", "warn", "error"] as const) {
        vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
          logged.push(args.map(a => a instanceof Error ? `${a.message} ${a.stack}` : JSON.stringify(a)).join(" "));
        });
      }
    });
    afterEach(() => {
      delete config.INFEROPS_BASE_URL;
      config.INFERLAB_AUTH_ORIGIN = origin;
    });

    it("logs only fixed classifications for a 401 whose adjudication RPC throws a sentinel error, and answers provider", async () => {
      const { account, before } = await bound("hb-report-fails");
      inferlab.snapshotAnswer = () => Response.json(
        { error: { code: SENTINEL, message: SENTINEL, details: { [SENTINEL]: SENTINEL } } }, { status: 401 });
      await env.INFEROPS_CREDENTIALS.get(env.INFEROPS_CREDENTIALS.idFromName(account.accountId)).failNextReport();

      const read = await boardOf("hb-report-fails");

      expect(read).toEqual({ status: "unavailable", reason: "provider" });
      expect(JSON.stringify(read)).not.toContain(SENTINEL);
      expect(JSON.stringify(read)).not.toContain(REPORT_SENTINEL);
      // The only diagnostics: the HTTP client's fixed 401 entry and the source's fixed classification.
      const serialized = logged.join("\n");
      expect(serialized).toContain('"event":"credentials.rejection.report.failed"');
      expect(serialized).toContain('"classification":"account_rpc_failed"');
      for (const line of logged) {
        expect(line).toMatch(/"code":"UNAUTHORIZED"|"classification":"account_rpc_failed"/);
      }
      for (const raw of [SENTINEL, REPORT_SENTINEL, "Durable Object reset", "credentials.js", "    at ", '"error"', '"stack"']) {
        expect(serialized, raw).not.toContain(raw);
      }
      // Not adjudicated: no retry, no refresh, no expiry notice.
      expect(snapshotCalls(), attributed(snapshotCalls())).toHaveLength(1);
      expect(inferlab.refreshes).toEqual([]);
      expect(expired).not.toContain("hb-report-fails");
      expectOnlySnapshotsSince(before);
    });

    it("answers a malformed INFEROPS_BASE_URL as provider, and null for the fence, without a request", async () => {
      const { before } = await bound("hb-bad-base");
      config.INFEROPS_BASE_URL = `${SENTINEL} is not a url`;
      const read = await boardOf("hb-bad-base");
      expect(read).toEqual({ status: "unavailable", reason: "provider" });
      expect(await fenceOf("hb-bad-base")).toBeNull();
      expect(inferlab.apiCalls.length).toBe(before);
      expect(JSON.stringify(read) + logged.join("\n")).not.toContain(SENTINEL);
      expect(logged.join("\n")).not.toContain("INFEROPS_BASE_URL");
    });

    it("answers an invalid InferLab origin, with no base URL, as provider, and null for the fence, without a request", async () => {
      const { before } = await bound("hb-bad-origin");
      for (const bad of [`ftp://${SENTINEL.toLowerCase()}.example`, `https://${SENTINEL.toLowerCase()}.example/path`, SENTINEL]) {
        config.INFERLAB_AUTH_ORIGIN = bad;
        const read = await boardOf("hb-bad-origin");
        expect(read, bad).toEqual({ status: "unavailable", reason: "provider" });
        expect(await fenceOf("hb-bad-origin")).toBeNull();
        expect(JSON.stringify(read) + logged.join("\n")).not.toContain(SENTINEL.toLowerCase());
        expect(logged.join("\n")).not.toContain(SENTINEL);
      }
      expect(inferlab.apiCalls.length).toBe(before);
    });
  });

  it("is absent from the board session and from the agent types", async () => {
    await bound("hb-session");
    const session = hooks().startBoundSession("hb-session") as unknown as {
      readHostBoardSnapshot(): Promise<unknown>; connectionIdentity(): Promise<unknown>;
      readBoard(): Promise<Record<string, unknown>>;
    };
    expect(await failure(session.readHostBoardSnapshot())).not.toBe("");
    expect(await failure(session.connectionIdentity())).not.toBe("");
    const board = await session.readBoard();
    expect(Object.keys(board)).not.toContain("scope");
    expect(Object.keys(board)).not.toContain("fence");
    // The agent's documentation is `types.d.ts` verbatim (through the `types.txt` symlink).
    const agentTypes = (await import("../src/types.d.ts?raw" as string) as { default: string }).default;
    expect(agentTypes).toContain("interface InferOpsProjectSession");
    for (const name of ["readHostBoardSnapshot", "connectionIdentity", "HostBoard", "board-snapshot", "board_snapshot"]) {
      expect(agentTypes).not.toContain(name);
    }
  });
});

describe("the suite's teardown", () => {
  it("names a held read that outlives its deadline, restores the globals, and catches the read's late request", async () => {
    const name = expect.getState().currentTestName!;
    const stuck = new FakeInferLab(`${name} [stuck]`);
    const next = new FakeInferLab(`${name} [next]`);
    vi.stubGlobal("fetch", stuck.fetch);
    const { token } = await (await fetch("http://localhost:8080/auth/token", { method: "POST", body: "{}" }))
      .json() as { token: string };
    const snapshot = `http://localhost:8080/project/board-snapshot?ref=${encodeURIComponent(BOARD_URL)}`;
    const auth = { headers: { authorization: `Bearer ${token}` } };

    // A read that reaches InferOps, then stays unsettled past the deadline, then sends once more
    // through whichever `fetch` is current, as a request held up past its test would.
    let sendLate!: () => void;
    const lateTurn = new Promise<void>(resolve => { sendLate = resolve; });
    let answerLate!: (response: Response) => void;
    const lateAnswer = new Promise<Response>(resolve => { answerLate = resolve; });
    const reads: HeldEntry[] = [];
    await heldRead("snapshot", async () => {
      await fetch(snapshot, auth);
      await lateTurn;
      const response = await fetch(snapshot, auth);
      answerLate(response);
      return response;
    }, stuck, reads);

    const failed = await teardown(stuck, reads, 50).then(() => "", (error: unknown) => String(error));
    expect(failed).toContain("held reads still unsettled after 50ms");
    expect(failed).toContain(`snapshot read issued by ${JSON.stringify(`${name} [stuck]`)}`);
    expect(failed).toContain(`request /project/board-snapshot?ref=${encodeURIComponent(BOARD_URL)}`);
    // The globals were restored even though the drain timed out.
    expect(globalThis.fetch).toBe(realFetch);

    // The next test's fake: the late request lands in it, is refused, and is attributed to the stuck
    // test rather than passing as one of the next test's own.
    vi.stubGlobal("fetch", next.fetch);
    sendLate();
    expect((await lateAnswer).status).toBe(401);
    expect(next.foreign()).toEqual([expect.objectContaining({
      path: `/project/board-snapshot?ref=${encodeURIComponent(BOARD_URL)}`, issuer: `${name} [stuck]`,
    })]);
    const caught = await teardown(next, [], 50).then(() => "", (error: unknown) => String(error));
    expect(caught).toContain("InferOps requests made with another test's session");
    expect(caught).toContain(`issued by ${JSON.stringify(`${name} [stuck]`)}`);
    expect(globalThis.fetch).toBe(realFetch);

    // A request reaching the retired fake itself is refused and reported, never answered as live.
    expect((await stuck.fetch(snapshot, auth)).status).toBe(401);
    const stray = await teardown(next, [], 50).then(() => "", (error: unknown) => String(error));
    expect(stray).toContain("requests that reached a fake after its test ended");
    expect(stray).toContain(`issued by ${JSON.stringify(`${name} [stuck]`)}`);
    expect(stuck.apiCalls).toHaveLength(1);
  });
});

describe("an InferOps account binding of a connected person", () => {
  const ACCOUNT = "inferops://acme/account";
  const NO_SUCH_BOARD = "No such InferOps board is available to this connection.";
  const NO_SUCH_WIKI = "No such InferMind Wiki is available to this connection.";

  /** A person in the InferOps workspaces `operations` and `sales` and the InferMind workspace `mind`. */
  async function person(label: string) {
    inferlab.workspaces.push({ workspaceId: SALES, workspaceName: "Sales", product: "inferops" },
                            { workspaceId: MIND, workspaceName: "Mind", product: "infermind" });
    inferlab.memberships.add(SALES).add(MIND);
    const account = await connect(label);
    expect(await hooks().bindAccount(label, account, ACCOUNT)).toBeNull();
    return { account, session: hooks().startBoundAccountSession(label) };
  }

  it("opens each of the person's boards and Wikis in its own workspace, with their own token", async () => {
    const { session } = await person("account-open");
    const token = inferlab.accessOf("refresh-1");

    await session.openBoard(SALES_URL).readBoard();
    expect(lastApiCall()).toMatchObject({ path: "/project/board?projectId=" + DEMO.id, workspaceId: SALES, token });
    await session.openBoard(BOARD_URL).readBoard();
    expect(lastApiCall()).toMatchObject({ workspaceId: OPS, token });
    await session.openWiki("inferops://acme.mind/knowledge/wiki").listDocuments();
    expect(lastApiCall()).toMatchObject({ path: "/knowledge/documents", workspaceId: MIND, token });
    expect((await session.listWorkspaces()).map(w => `${w.product}:${w.slug}`))
      .toEqual(["inferops:operations", "inferops:sales", "infermind:mind"]);
    expect(await hooks().mockOf((await connect("account-mock")), ACCOUNT)).toBe(false);
  });

  it("refuses another organization, a workspace the person does not hold and a missing project alike", async () => {
    const { session } = await person("account-refuse");
    const before = inferlab.apiCalls.length;
    expect(await failure(session.openBoard("inferops://globex.operations/project/board/DEMO"))).toContain(NO_SUCH_BOARD);
    expect(await failure(session.openBoard("inferops://acme.knowledge/project/board/DEMO"))).toContain(NO_SUCH_BOARD);
    expect(await failure(session.openBoard("inferops://acme.mind/project/board/DEMO"))).toContain(NO_SUCH_BOARD);
    expect(await failure(session.openBoard("inferops://demo.local/project/board/DEMO"))).toContain(NO_SUCH_BOARD);
    // None of those asked InferOps anything; only a held workspace's project lookup does.
    expect(inferlab.apiCalls.length).toBe(before);
    expect(await failure(session.openBoard("inferops://acme.operations/project/board/NOPE"))).toContain(NO_SUCH_BOARD);
    expect(lastApiCall().workspaceId).toBe(OPS);
  });

  it("refuses one of the person's InferOps workspaces as having no Wiki, before any request", async () => {
    const { session } = await person("account-nowiki");
    const before = inferlab.apiCalls.length;
    expect(await failure(session.openWiki("inferops://acme.operations/knowledge/wiki"))).toContain(NO_SUCH_WIKI);
    expect(await failure(session.openWiki("inferops://globex.mind/knowledge/wiki"))).toContain(NO_SUCH_WIKI);
    expect(inferlab.apiCalls.length).toBe(before);
    // InferOps' own refusal of the Wiki reads the same.
    inferlab.knowledgeDenied = true;
    expect(await failure(session.openWiki("inferops://acme.mind/knowledge/wiki"))).toContain(NO_SUCH_WIKI);
  });

  it("does not apply an action once the person no longer holds the workspace it was proposed in", async () => {
    const { account, session } = await person("account-lost");
    await session.openBoard(SALES_URL).openIssue(DEMO_1).update({ title: "Renamed in Sales" }, "1041");
    const [action] = (await hooks().log()).actions.slice(-1);
    expect(action!.fields.Target).toBe("Board DEMO on acme.sales");

    // The person reconnects; InferLab no longer lists Sales for them.
    inferlab.workspaces = inferlab.workspaces.filter(w => w.workspaceId !== SALES);
    const response = await finish(await hooks().reconnectAccount(account));
    expect(response.status, await response.text()).toBe(200);
    const stageId = reconnects.find(r => r.label === "account-lost")!.stageId;
    expect(await hooks().commitReconnect(account, stageId)).toBeNull();

    const before = inferlab.apiCalls.length;
    const refused = await hooks().applyBound("account-lost", action!.id);
    expect(refused).toBe("The update of DEMO-1 was not applied: Board DEMO on acme.sales is no longer one of your workspaces.");
    expect(inferlab.apiCalls.slice(before).filter(c => c.method !== "GET")).toEqual([]);
  });

  it("does not revert an applied action once the person no longer holds its workspace", async () => {
    const { account, session } = await person("account-revert");
    await session.openBoard(SALES_URL).openIssue(DEMO_1).update({ title: "Renamed in Sales" }, "1041");
    const [action] = (await hooks().log()).actions.slice(-1);
    expect(await hooks().applyBound("account-revert", action!.id)).toBeNull();
    expect(inferlab.issueWrites).toEqual([{ workspaceId: SALES, title: "Renamed in Sales" }]);

    inferlab.workspaces = inferlab.workspaces.filter(w => w.workspaceId !== SALES);
    const response = await finish(await hooks().reconnectAccount(account));
    expect(response.status, await response.text()).toBe(200);
    const stageId = reconnects.find(r => r.label === "account-revert")!.stageId;
    expect(await hooks().commitReconnect(account, stageId)).toBeNull();

    const before = inferlab.apiCalls.length;
    expect(await hooks().revertBound("account-revert", action!.id))
      .toBe("The update of DEMO-1 was not reverted: Board DEMO on acme.sales is no longer one of your workspaces.");
    expect(inferlab.apiCalls.slice(before)).toEqual([]);
    expect(inferlab.issueWrites).toHaveLength(1);
  });
});

describe("shared configuration authority", () => {
  const COMPANY_A = "a0000000-0000-4000-8000-00000000000a";
  const COMPANY_B = "b0000000-0000-4000-8000-00000000000b";
  const vars = env as unknown as { INFEROPS_COMPANY?: string };
  afterEach(() => { delete vars.INFEROPS_COMPANY; });
  const asked = () => inferlab.apiCalls.filter(c => c.path.startsWith("/auth/permissions"));
  const answer = (holds: boolean, scope: string | null) => ({ holds, scope });

  it("asks auth.permissions with the person's own token, and an Operator holds neither", async () => {
    const account = await connect("operator");
    expect(await hooks().holdsSharedConfiguration(account, "build")).toEqual(answer(false, "t1"));
    expect(await hooks().holdsSharedConfiguration(account, "publish")).toEqual(answer(false, "t1"));
    expect(asked().map(c => [c.method, c.path, c.workspaceId])).toEqual([
      ["GET", "/auth/permissions?permissions=configuration%3Abuild", OPS],
      ["GET", "/auth/permissions?permissions=configuration%3Apublish", OPS],
    ]);
    expect(asked().every(c => c.issuer === inferlab.test)).toBe(true);
  });

  it("is a yes, about the session's company, where any of its workspaces' grants holds it", async () => {
    inferlab.workspaces.push({ workspaceId: SALES, workspaceName: "Sales", product: "inferops" });
    inferlab.memberships.add(SALES);
    inferlab.configurationAdmin.add(SALES);
    const account = await connect("admin elsewhere");
    expect(await hooks().holdsSharedConfiguration(account, "publish")).toEqual(answer(true, "t1"));
    expect(asked().map(c => c.workspaceId)).toEqual([OPS, SALES]);
  });

  it("answers for nothing in a deployment that names another company, without asking", async () => {
    inferlab.tenantId = COMPANY_A;
    inferlab.configurationAdmin.add(OPS);
    const admin = await connect("admin of A");
    vars.INFEROPS_COMPANY = COMPANY_B;
    expect(await hooks().holdsSharedConfiguration(admin, "publish")).toEqual(answer(false, null));
    expect(asked()).toEqual([]);
    vars.INFEROPS_COMPANY = COMPANY_A;
    expect(await hooks().holdsSharedConfiguration(admin, "publish")).toEqual(answer(true, COMPANY_A));
  });

  it("fails on a malformed INFEROPS_COMPANY instead of answering", async () => {
    const account = await connect("misconfigured");
    vars.INFEROPS_COMPANY = "acme";
    expect(typeof await hooks().holdsSharedConfiguration(account, "build")).toBe("string");
  });

  it("treats a workspace InferOps refuses the question in as a no", async () => {
    inferlab.configurationAdmin.add(OPS);
    inferlab.permissionsRefused.add(OPS);
    const account = await connect("refused");
    expect(await hooks().holdsSharedConfiguration(account, "build")).toEqual(answer(false, "t1"));
  });

  it("fails rather than guessing on an outage or an answer about something else", async () => {
    const account = await connect("unsure");
    inferlab.permissionsAnswer = () => new Response("down", { status: 502 });
    expect(typeof await hooks().holdsSharedConfiguration(account, "build")).toBe("string");
    inferlab.permissionsAnswer = () => Response.json({
      decisions: [{ permission: "configuration:publish", allowed: true, reason: "role-allow" }],
    });
    expect(typeof await hooks().holdsSharedConfiguration(account, "build")).toBe("string");
    inferlab.permissionsAnswer = () => Response.json({
      decisions: [{ permission: "configuration:build", allowed: "yes", reason: "role-allow" }],
    });
    expect(typeof await hooks().holdsSharedConfiguration(account, "build")).toBe("string");
  });

  it("answers for nothing without a connected person, and asks nobody", async () => {
    const before = asked().length;
    expect(await hooks().holdsSharedConfiguration(
      { accountId: "00000000-0000-4000-8000-0000000000ff", connected: false }, "build")).toEqual(answer(false, null));
    expect(asked().length).toBe(before);
  });
});

const permissionQuestions = () => inferlab.apiCalls.filter(c => c.path.startsWith("/auth/permissions"));
const invokeAnswer = (holds: boolean, scope: string | null) => ({ holds, scope });

describe("workflow:invoke authority (FAC-102)", () => {
  // The workflow's board: its connection's target InferOps workspace is acme.operations (OPS).
  const OPS_BOARD = BOARD_URL;

  it("asks exactly workflow:invoke, with the person's own token, in the board's workspace only", async () => {
    inferlab.workspaces.push({ workspaceId: SALES, workspaceName: "Sales", product: "inferops" });
    inferlab.memberships.add(SALES);
    inferlab.workflowInvokers.add(OPS);
    const account = await connect("operator with invoke");
    expect(await hooks().holdsWorkflowInvoke(account, OPS_BOARD)).toEqual(invokeAnswer(true, "t1"));
    expect(permissionQuestions().map(c => [c.method, c.path, c.workspaceId])).toEqual([
      ["GET", "/auth/permissions?permissions=workflow%3Ainvoke", OPS],
    ]);
    expect(permissionQuestions().every(c => c.issuer === inferlab.test)).toBe(true);
    // Holding it is no Admin authority.
    expect(await hooks().holdsSharedConfiguration(account, "build")).toEqual(invokeAnswer(false, "t1"));
  });

  it("refuses on a deny in the board's workspace, whatever an InferMind or other workspace grant says (QA 3d)", async () => {
    inferlab.workspaces.push({ workspaceId: MIND, workspaceName: "Mind", product: "infermind" },
                            { workspaceId: SALES, workspaceName: "Sales", product: "inferops" });
    inferlab.memberships.add(MIND);
    inferlab.memberships.add(SALES);
    inferlab.workflowInvokers.add(MIND);
    inferlab.workflowInvokers.add(SALES);
    const account = await connect("denied in operations");
    expect(await hooks().holdsWorkflowInvoke(account, OPS_BOARD)).toEqual(invokeAnswer(false, "t1"));
    expect(permissionQuestions().map(c => c.workspaceId)).toEqual([OPS]);
  });

  it("refuses, asking nothing, a board in a workspace that isn't one of the person's InferOps workspaces", async () => {
    inferlab.workspaces.push({ workspaceId: MIND, workspaceName: "Mind", product: "infermind" });
    inferlab.memberships.add(MIND);
    inferlab.workflowInvokers.add(MIND);
    const account = await connect("knowledge only");
    const before = permissionQuestions().length;
    for (const url of ["inferops://acme.mind/project/board/DEMO", "inferops://acme.sales/project/board/DEMO", "not a board"]) {
      expect(await hooks().holdsWorkflowInvoke(account, url)).toEqual(invokeAnswer(false, "t1"));
    }
    expect(permissionQuestions().length).toBe(before);
  });

  it("fails rather than guessing on an outage or an answer about another permission", async () => {
    const account = await connect("unsure invoker");
    inferlab.permissionsAnswer = () => new Response("down", { status: 502 });
    expect(typeof await hooks().holdsWorkflowInvoke(account, OPS_BOARD)).toBe("string");
    inferlab.permissionsAnswer = () => Response.json({
      decisions: [{ permission: "configuration:build", allowed: true, reason: "role-allow" }],
    });
    expect(typeof await hooks().holdsWorkflowInvoke(account, OPS_BOARD)).toBe("string");
  });

  it("answers for nothing without a connected person, and asks nobody", async () => {
    const before = permissionQuestions().length;
    expect(await hooks().holdsWorkflowInvoke(
      { accountId: "00000000-0000-4000-8000-0000000000fe", connected: false }, OPS_BOARD)).toEqual(invokeAnswer(false, null));
    expect(permissionQuestions().length).toBe(before);
  });

  it("leaves shared configuration as it was: a yes from any workspace of the company (FAC-44)", async () => {
    inferlab.workspaces.push({ workspaceId: SALES, workspaceName: "Sales", product: "inferops" });
    inferlab.memberships.add(SALES);
    inferlab.configurationAdmin.add(SALES);
    const account = await connect("admin in sales");
    expect(await hooks().holdsSharedConfiguration(account, "publish")).toEqual(invokeAnswer(true, "t1"));
  });
});

describe("the company the person works in (FAC-88)", () => {
  const COMPANY_A = "a0000000-0000-4000-8000-00000000000a";
  const COMPANY_B = "b0000000-0000-4000-8000-00000000000b";
  const vars = env as unknown as { INFEROPS_COMPANY?: string };
  afterEach(() => { delete vars.INFEROPS_COMPANY; });

  it("is the session's company, read without asking InferOps", async () => {
    inferlab.tenantId = COMPANY_A.toUpperCase();
    const account = await connect("presentation company");
    const before = inferlab.apiCalls.length;
    expect(await hooks().presentationCompany(account)).toBe(COMPANY_A);
    expect(inferlab.apiCalls.length).toBe(before);
  });

  it("is none for another company's session, or without a connected person", async () => {
    inferlab.tenantId = COMPANY_A;
    const account = await connect("other company");
    vars.INFEROPS_COMPANY = COMPANY_B;
    expect(await hooks().presentationCompany(account)).toBeNull();
    vars.INFEROPS_COMPANY = COMPANY_A;
    expect(await hooks().presentationCompany(account)).toBe(COMPANY_A);
    expect(await hooks().presentationCompany(
      { accountId: "00000000-0000-4000-8000-0000000000fe", connected: false })).toBeNull();
  });

  it("fails on a malformed INFEROPS_COMPANY instead of answering", async () => {
    const account = await connect("presentation misconfigured");
    vars.INFEROPS_COMPANY = "acme";
    expect(await hooks().presentationCompany(account)).toHaveProperty("failed");
  });

  // FAC-14 K2: a board connection's own company, which the Workshop compares with the person's.
  it("names a board connection's company as its connected account's, without asking InferOps", async () => {
    inferlab.tenantId = COMPANY_A.toUpperCase();
    const account = await connect("connection company");
    expect(await hooks().bindAccount("company-board", account, BOARD_URL)).toBeNull();
    const before = inferlab.apiCalls.length;
    expect(await hooks().boundConnectionCompany("company-board")).toBe(COMPANY_A);
    expect(inferlab.apiCalls.length).toBe(before);
    vars.INFEROPS_COMPANY = COMPANY_B;
    expect(await hooks().boundConnectionCompany("company-board")).toBeNull();
    vars.INFEROPS_COMPANY = "acme";
    expect(await hooks().boundConnectionCompany("company-board")).toHaveProperty("failed");
  });
});

describe("system credentials (FAC-102)", () => {
  const REF = "5b2c1d8e-0000-4000-8000-0000000000a1";
  const COMPANY = "a0000000-0000-4000-8000-00000000000a";
  const KEY = "iex_test_system_key_for_the_refund_workflow";
  const vars = env as unknown as { INFEROPS_COMPANY?: string };
  afterEach(() => { delete vars.INFEROPS_COMPANY; });
  const serviceKey = (key = KEY) => { inferlab.access.add(key); inferlab.serviceKeys.set(key, COMPANY); return key; };
  /** Reads the board through the system class for REF, returning "" or the failure. */
  const systemRead = async (name: string, url = BOARD_URL, ref = REF) => {
    expect(await hooks().bindSystem(name, ref, url)).toBeNull();
    return failure((await hooks().startBoundSession(name)).readBoard());
  };

  it("checks a service account's key with InferOps, stores it, and reads as it, never as anyone else", async () => {
    serviceKey();
    expect(await hooks().provisionSystem(REF, BOARD_URL, KEY)).toBeNull();
    expect(await systemRead("system-ok")).toBe("");
    expect(lastApiCall()).toMatchObject({ token: KEY, workspaceId: OPS });
  });

  it("refuses a person's token, an unknown key, a key outside the board's workspace and another company's account, in fixed words", async () => {
    // A reference nothing was ever provisioned for: each Durable Object outlives a test.
    const FRESH = "5b2c1d8e-0000-4000-8000-0000000000a2";
    const person = "person_access_token";
    inferlab.access.add(person);
    const outsider = serviceKey("iex_test_outsider_key");
    // A person's own token lists the workspace, but isn't a service account.
    const refusals = [
      await hooks().provisionSystem(FRESH, BOARD_URL, person),
      await hooks().provisionSystem(FRESH, BOARD_URL, "iex_unknown_key"),
    ];
    // A service account that can't see the board's workspace.
    const slugs = new Map(inferlab.slugs);
    inferlab.slugs.clear();
    refusals.push(await hooks().provisionSystem(FRESH, BOARD_URL, outsider));
    for (const [id, slug] of slugs) inferlab.slugs.set(id, slug);
    serviceKey();
    vars.INFEROPS_COMPANY = "b0000000-0000-4000-8000-00000000000b";
    refusals.push(await hooks().provisionSystem(FRESH, BOARD_URL, KEY));
    expect(refusals).toEqual(Array(4).fill("The key wasn't accepted."));
    // Nothing was stored, so a run has no authority at all.
    expect(await systemRead("system-none", BOARD_URL, FRESH)).toContain("No service account is provisioned");
  });

  it("serves only the board host the key was checked for", async () => {
    serviceKey();
    expect(await hooks().provisionSystem(REF, BOARD_URL, KEY)).toBeNull();
    expect(await systemRead("system-other", "inferops://acme.sales/project/board/DEMO"))
      .toContain("No service account is provisioned");
  });

  it("rotates on a second provisioning and is gone once forgotten", async () => {
    serviceKey();
    const rotated = serviceKey("iex_test_rotated_key");
    expect(await hooks().provisionSystem(REF, BOARD_URL, KEY)).toBeNull();
    expect(await hooks().provisionSystem(REF, BOARD_URL, rotated)).toBeNull();
    expect(await systemRead("system-rotated")).toBe("");
    expect(lastApiCall().token).toBe(rotated);
    await hooks().forgetSystem(REF);
    expect(await systemRead("system-forgotten")).toContain("No service account is provisioned");
  });

  // FAC-102 follow-up C: a refused service-account key is named as such, with no person-oriented
  // reconnect hint and no class-name prefix.
  it("names a refused service-account key as the assignment's, not a person's connection", async () => {
    const REFUSED = "5b2c1d8e-0000-4000-8000-0000000000a6";
    serviceKey();
    expect(await hooks().provisionSystem(REFUSED, BOARD_URL, KEY)).toBeNull();
    inferlab.access.delete(KEY);
    const refused = await systemRead("system-key-refused", BOARD_URL, REFUSED);
    expect(refused).toContain("The assignment's service-account key was refused. An Admin needs to assign it again.");
    expect(refused).not.toContain("Reconnect InferOps");
    expect(refused).not.toContain("InferOpsError");
  });

  it("fails a run's call once InferOps revokes the key, and falls back to nothing", async () => {
    // REF was forgotten above, and a forgotten reference never stores again.
    const REVOKED = "5b2c1d8e-0000-4000-8000-0000000000a3";
    serviceKey();
    expect(await hooks().provisionSystem(REVOKED, BOARD_URL, KEY)).toBeNull();
    inferlab.access.delete(KEY);
    const before = inferlab.apiCalls.length;
    expect(await systemRead("system-revoked", BOARD_URL, REVOKED)).not.toBe("");
    expect(inferlab.apiCalls.slice(before).every(call => call.token === KEY)).toBe(true);
  });

  // #375 round 2: the Workshop forgets a reference when it retires the assignment, and that can
  // reach here before a provisioning still checking the key stores it. A store after the forget
  // must not land, whatever the order the two arrive in.
  // #375 round 3: a store and a forget for one reference, issued together in either order, never
  // leave a key behind once the forget has returned.
  it("never keeps a key past a forget issued at the same time as a store, in either order", async () => {
    type Credentials = { store: (c: unknown) => Promise<boolean>; forget: () => Promise<void>; authority: (h: string) => Promise<unknown> };
    const ns = (env as unknown as { INFEROPS_SYSTEM_CREDENTIALS: DurableObjectNamespace }).INFEROPS_SYSTEM_CREDENTIALS;
    const credential = { key: KEY, workspaceId: OPS, host: "acme.operations", tenantId: COMPANY, provisionedAt: 0 };
    for (let round = 0; round < 20; round++) {
      const stub = ns.get(ns.newUniqueId()) as unknown as Credentials;
      const [stored] = round % 2 === 0
        ? await Promise.all([stub.store(credential), stub.forget()])
        : (await Promise.all([stub.forget(), stub.store(credential)])).toReversed() as [boolean, void];
      expect(await stub.authority("acme.operations")).toBeNull();
      // Whichever ran first, a later store is refused.
      expect(await stub.store(credential)).toBe(false);
      expect(typeof stored).toBe("boolean");
    }
  });

  it("never stores a key for a reference once it is forgotten, even a store that arrives late", async () => {
    const RETIRED = "5b2c1d8e-0000-4000-8000-0000000000a5";
    serviceKey();
    expect(await hooks().provisionSystem(RETIRED, BOARD_URL, KEY)).toBeNull();
    await hooks().forgetSystem(RETIRED);
    expect(await hooks().provisionSystem(RETIRED, BOARD_URL, KEY)).toBe("The key wasn't accepted.");
    expect(await systemRead("system-retired", BOARD_URL, RETIRED)).toContain("No service account is provisioned");
  });
});

// FAC-135 (r1 on #493): the production entry. A real Dot connection, bound through the account,
// entered through the facet's own `startSession`: a turn cut mid-stream leaves a proposal, and the
// next session start stages it in the background with the person's own token, never delaying the
// session, with no read of the conversation.
describe("the Dot's session start (FAC-135)", () => {
  const vars = env as unknown as { INFEROPS_DOT_ENABLED?: string; INFEROPS_COMPANY?: string };
  beforeEach(() => { vars.INFEROPS_DOT_ENABLED = "true"; });
  afterEach(() => { delete vars.INFEROPS_DOT_ENABLED; delete vars.INFEROPS_COMPANY; });
  const PROPOSAL = {
    id: "72000000-0000-4000-8000-000000000001", tool: "issue_create", input: { projectId: "p1", title: "Fix the gate" },
    status: "proposed", outcome: null, run: null, createdAt: "2026-11-10T12:00:00.000Z",
    expiresAt: "2099-11-10T12:00:00.000Z", decidedAt: null, runStatus: "awaiting_decision",
  };

  it("refuses the shared connection and the demo through its own startSession, sending nothing (QA on #493)", async () => {
    const before = inferlab.apiCalls.length;
    const shared = await hooks().dotRefusal({ accountId: "dot-shared", connected: false, host: "acme.operations", workspaceId: OPS });
    expect(shared).toContain("needs your own InferLab sign-in");
    const demo = await hooks().dotRefusal({ accountId: "dot-demo", connected: true, host: "demo.local", workspaceId: OPS });
    expect(demo).toContain("needs your own InferLab sign-in");
    expect(inferlab.apiCalls.slice(before)).toEqual([]);
  });

  it("ends a decision as final, refused before sending, when the connection belongs to another company (QA on #493)", async () => {
    const companyA = "a0000000-0000-4000-8000-00000000000a";
    const companyB = "b0000000-0000-4000-8000-00000000000b";
    inferlab.tenantId = companyA;
    vars.INFEROPS_COMPANY = companyA;
    const account = await connect("dot-other-company");
    expect(await hooks().bindAccount("dot-co", account, "inferops://acme.operations/chatbot/dot")).toBeNull();
    inferlab.dotProposals = [{ ...PROPOSAL }];
    const staged = (await hooks().log()).actions.length;
    const session = await hooks().startBoundDotSession("dot-co");
    await (await session.openConversation(DOT_CONVERSATION_ID)).read();
    const actions = (await hooks().log()).actions;
    expect(actions).toHaveLength(staged + 1);
    const actionId = actions.at(-1)!.id;

    // The deployment now names another company: the person's credential refuses before sending.
    vars.INFEROPS_COMPANY = companyB;
    const before = inferlab.apiCalls.length;
    const failure = await hooks().applyBoundDot("dot-co", actionId);
    expect(failure).toMatchObject({ outcome: "notApplied", retryable: false, code: "OTHER_COMPANY", kind: "permission" });
    // Declined by the rule for a refusal that stands, which that connection can't reach either: nothing was sent.
    expect(inferlab.apiCalls.slice(before)).toEqual([]);
    // Final: approving again sends nothing and answers the same.
    expect(await hooks().applyBoundDot("dot-co", actionId)).toMatchObject({ outcome: "notApplied", retryable: false });
    expect(inferlab.apiCalls.slice(before)).toEqual([]);
  });

  it("stages a proposal a cut turn left, in the background of the next session start, as the person", async () => {
    const account = await connect("dot-session-start");
    expect(await hooks().bindAccount("dot", account, "inferops://acme.operations/chatbot/dot")).toBeNull();
    inferlab.dotProposals = [{
      id: "72000000-0000-4000-8000-000000000001", tool: "issue_create", input: { projectId: "p1", title: "Fix the gate" },
      status: "proposed", outcome: null, run: null, createdAt: "2026-11-10T12:00:00.000Z",
      expiresAt: "2099-11-10T12:00:00.000Z", decidedAt: null, runStatus: "awaiting_decision",
    }];
    // The log is this file's own, shared by its tests: count from here.
    const staged = (await hooks().log()).actions.length;
    const first = await hooks().startBoundDotSession("dot");
    await (await first.startConversation()).ask("File it");
    expect((await hooks().log()).actions).toHaveLength(staged);

    const before = inferlab.apiCalls.length;
    await hooks().startBoundDotSession("dot");
    await vi.waitFor(async () => expect((await hooks().log()).actions).toHaveLength(staged + 1));
    expect((await hooks().log()).actions.at(-1)).toMatchObject({ kind: "inferops.dot-confirm", title: "Your Dot proposes: issue_create" });
    const swept = inferlab.apiCalls.slice(before);
    expect(swept.map(c => `${c.method} ${c.path}`)).toEqual([`GET /chatbot/conversations/${DOT_CONVERSATION_ID}/proposals`]);
    expect(swept[0]!.token).toBe(inferlab.accessOf("refresh-1"));
    expect(swept[0]!.workspaceId).toBe(OPS);
  });
});

// InferEval capture (FAC-451): a binding reports the company, Space and person it verified, and only
// those, so the Workshop attributes a run's evidence to nothing it was not told by the account.
describe("InferEval capture scope", () => {
  const vars = env as unknown as { INFEROPS_COMPANY?: string };
  const COMPANY_A = "a0000000-0000-4000-8000-00000000000a";
  afterEach(() => { delete vars.INFEROPS_COMPANY; });

  it("is the session's company, the URL's resolved workspace and the person", async () => {
    inferlab.tenantId = COMPANY_A.toUpperCase();
    vars.INFEROPS_COMPANY = COMPANY_A;
    const account = await connect("capture-scope");
    expect(await hooks().captureScopeOf(account, BOARD_URL))
      .toEqual({ companyId: COMPANY_A, spaceId: OPS, principalId: expect.any(String) });
  });

  it("is none for demo data, for an unconnected account, or under a malformed company setting", async () => {
    const account = await connect("capture-none");
    expect(await hooks().captureScopeOf(account, "inferops://demo.local/project/board/DEMO")).toBeNull();
    vars.INFEROPS_COMPANY = "not-a-tenant-id";
    expect(await hooks().captureScopeOf({ accountId: account.accountId }, BOARD_URL).catch(() => null)).toBeNull();
  });

  it("relays InferOps' capture policy under the person's own token, in that workspace only", async () => {
    inferlab.capturePolicy = { mode: "filtered", revision: "r7" };
    const account = await connect("capture-policy");
    const answer = await hooks().readCapturePolicy(account, "inferos", OPS);
    expect(answer).toEqual({ status: 200, body: expect.any(String) });
    expect(JSON.parse((answer as { body: string }).body)).toEqual({ app: "inferos", mode: "filtered", revision: "r7" });
    const call = lastApiCall();
    expect(call).toMatchObject({ path: "/evaluation/capture-policy?app=inferos", workspaceId: OPS });
    expect(call.token).toBe(inferlab.accessOf("refresh-1"));
  });

  it("relays a declared-none answer as it is, and refuses for an account with no connected person", async () => {
    const account = await connect("capture-undeclared");
    expect(await hooks().readCapturePolicy(account, "inferos", OPS)).toEqual({ status: 404, body: "" });
    expect(typeof await hooks().readCapturePolicy({ accountId: account.accountId }, "inferos", OPS)).toBe("string");
  });
});
