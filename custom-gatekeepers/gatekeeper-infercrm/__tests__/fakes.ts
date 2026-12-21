// A fake InferLab (the Space connection exchange, refresh, sign-out and delegations) and a fake
// InferCRM (its `/rest` reads), served from one stubbed `fetch`. Everything the gatekeeper sends is
// recorded, so a test can say what left the Worker and with which credential.

export const AUTH = "http://auth.inferlab.test";
export const APP = "http://app.inferlab.test";
export const CRM = "http://crm.acme.test";
export const BASE = "http://localhost:8787/gatekeeper/infercrm";

/** The revision every record the fake CRM holds starts at. */
export const REVISION = "2026-12-20T10:00:00.000Z";

export const TENANT = "1b2c3d4e-5f60-4718-8293-a4b5c6d7e8f9";
export const OTHER_TENANT = "9b2c3d4e-5f60-4718-8293-a4b5c6d7e8f9";
export const PERSON = "3d4e5f60-7182-4930-a4b5-c6d7e8f90123";
export const OTHER_PERSON = "4d4e5f60-7182-4930-a4b5-c6d7e8f90123";

/** The Spaces the fake knows, by the code InferLab's page would hand back for each. */
export const SPACES = {
  ops: { id: "2c3d4e5f-6071-4829-93a4-b5c6d7e8f901", slug: "operations", name: "Field Ops" },
  sales: { id: "2c3d4e5f-6071-4829-93a4-b5c6d7e8f902", slug: "sales", name: "Sales" },
} as const;
export type SpaceKey = keyof typeof SPACES;

const b64url = (value: unknown) => btoa(JSON.stringify(value)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const jwt = (claims: Record<string, unknown>) => `${b64url({ alg: "HS256" })}.${b64url(claims)}.sig`;

/** How the next exchange of a code answers. */
export type CodePlan = { space: SpaceKey; person?: string; tenant?: string; target?: string; unnamed?: boolean };

type Connection = { id: string; space: SpaceKey; person: string; tenant: string; refresh: string; access: string; live: boolean };

export class FakeInferLab {
  readonly calls: Array<{ method: string; url: string; auth: string | null; body: string; key: string | null }> = [];
  readonly signedOut: string[] = [];
  /** The code each exchange redeems, and how it answers. */
  readonly codes = new Map<string, CodePlan>();
  readonly connections: Connection[] = [];
  /** How the next delegation mints answer, consumed in order; then `ok`. */
  readonly mints: Array<"refused" | "crm_not_connected" | "unavailable"> = [];
  /** How the next CRM calls answer, consumed in order; then normally. */
  readonly crm: number[] = [];
  /** How the next changes fail: refused before committing, or committed with the answer lost. */
  readonly writeFaults: Array<"fail" | "lose"> = [];
  /** Every change the CRM committed, in order; a replayed key commits nothing. */
  readonly committed: Array<{ method: string; path: string; body: Record<string, unknown> }> = [];
  /** Each record's current revision. */
  readonly revisions = new Map<string, string>([["c1", REVISION], ["d1", REVISION]]);
  readonly #replies = new Map<string, unknown>();
  /** What InferCRM's evidence rules answer to the next found value, by route. */
  readonly answers: Record<"facts" | "brief" | "job-change", unknown> = {
    facts: {
      stored: true, applied: false, score: 0.8, band: "PROBABLE", rationale: "A signature block names them.",
      reason: "The record already carries a value here, so this is kept as a proposal for a rep.",
    },
    brief: { written: true, score: 0.85 },
    "job-change": { raised: true, from: "Acme", to: "Globex", noteId: "n1", moved: false },
  };
  /** What the CRM's identity says about itself. */
  identity: { tenantId: string; spaceId: string; role: string | null } = { tenantId: TENANT, spaceId: SPACES.ops.id, role: "MEMBER" };
  #delegations = 0;

  readonly fetch = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const body = request.method === "GET" ? "" : await request.text();
    this.calls.push({
      method: request.method, url: request.url, auth: request.headers.get("Authorization"), body,
      key: request.headers.get("Idempotency-Key"),
    });
    if (url.origin === AUTH) return this.#auth(url.pathname, request, body);
    if (url.origin === CRM) return this.#crm(url, request, body);
    return new Response("unexpected host", { status: 599 });
  };

  /** The delegations minted so far. */
  get delegations(): number {
    return this.#delegations;
  }

  crmCalls() {
    return this.calls.filter(c => c.url.startsWith(CRM));
  }

  /** The CRM calls that change something. */
  crmWrites() {
    return this.crmCalls().filter(c => c.method !== "GET" && !c.url.endsWith("/search"));
  }

  #auth(path: string, request: Request, body: string): Response {
    const json = body ? JSON.parse(body) as Record<string, unknown> : {};
    if (path === "/auth/space-connection/token") {
      const plan = this.codes.get(String(json.code));
      if (!plan || json.clientId !== "inferos") return Response.json({ error: "invalid_grant" }, { status: 400 });
      this.codes.delete(String(json.code));
      const space = SPACES[plan.space];
      const id = crypto.randomUUID();
      const person = plan.person ?? PERSON;
      const n = this.connections.length + 1;
      const connection: Connection = {
        id, space: plan.space, person, tenant: plan.tenant ?? TENANT, refresh: `refresh-${n}`,
        access: jwt({ sub: person, exp: Math.floor(Date.now() / 1000) + 3600, scn: { id, ws: space.id }, n }), live: true,
      };
      this.connections.push(connection);
      return Response.json({
        token: connection.access, refreshToken: connection.refresh,
        connection: {
          id, tenantId: connection.tenant, spaceId: space.id, principalId: person, target: plan.target ?? "infercrm",
          scopeVersion: 1, reads: ["GET /workspace/identity"], writes: [], events: [],
          ...(plan.unnamed ? {} : { tenantSlug: "acme", spaceSlug: space.slug, spaceName: space.name }),
        },
      });
    }
    if (path === "/auth/sign-out") {
      this.signedOut.push(String(json.refreshToken));
      const connection = this.connections.find(c => c.refresh === json.refreshToken);
      if (connection) connection.live = false;
      return new Response(null, { status: 204 });
    }
    if (path === "/auth/space-connection/refresh") {
      const connection = this.connections.find(c => c.refresh === json.refreshToken && c.live);
      if (!connection) return Response.json({ error: "invalid_grant" }, { status: 401 });
      connection.refresh = `${connection.refresh}+`;
      connection.access = `${connection.access.slice(0, -4)}.si2`;
      return Response.json({ token: connection.access, refreshToken: connection.refresh });
    }
    if (path === "/auth/delegations") {
      const bearer = request.headers.get("Authorization")?.replace(/^Bearer /, "");
      const connection = this.connections.find(c => c.access === bearer && c.live);
      const next = this.mints.shift();
      if (next === "unavailable") return new Response("down", { status: 503 });
      if (!connection || next === "refused") return Response.json({ error: "invalid_grant" }, { status: 401 });
      if (next === "crm_not_connected") return Response.json({ code: "CRM_NOT_CONNECTED" }, { status: 409 });
      this.#delegations++;
      return Response.json({
        token: `delegation-${this.#delegations}`, expiresAt: new Date(Date.now() + 300_000).toISOString(),
        crm: { origin: CRM, connectionId: "crm-pairing-1" }, scopeVersion: 1, reads: [], writes: [],
      });
    }
    return new Response("not found", { status: 404 });
  }

  #crm(url: URL, request: Request, body: string): Response {
    const status = this.crm.shift();
    if (status !== undefined && status !== 200) return new Response("no", { status });
    if (!request.headers.get("Authorization")?.startsWith("Bearer delegation-")) return new Response("no", { status: 401 });
    const path = url.pathname.replace(/^\/rest/, "");
    if (request.method !== "GET" && !path.endsWith("/search")) return this.#change(request, path, body);
    if (path === "/workspace/identity") {
      return Response.json({
        spaceId: this.identity.spaceId, tenantId: this.identity.tenantId, environmentId: null,
        caller: { role: this.identity.role, onlyMember: false, apiKeyExpiresAt: null },
      });
    }
    if (path === "/companies/search") return Response.json({ rows: [COMPANY_ROW], total: 7, facetCounts: {} });
    if (path === "/companies/c1") return Response.json({ ...COMPANY_DETAIL, revision: this.revisions.get("c1") });
    if (path === "/contacts/search") return Response.json({ rows: [CONTACT_ROW], total: 1, facetCounts: {} });
    if (path === "/contacts/p1") return Response.json(CONTACT_DETAIL);
    if (path === "/deals/search") return Response.json({ rows: [DEAL_ROW], total: 1, facetCounts: {}, openValueCents: 0, reportingCurrency: "USD", unconverted: 0 });
    if (path === "/deals/d1") return Response.json({ ...DEAL_DETAIL, revision: this.revisions.get("d1") });
    if (path === "/fields") return Response.json(url.searchParams.get("entity") === "DEAL" ? [FIELD, ARCHIVED_FIELD] : []);
    if (path === "/pipelines") return Response.json(PIPELINES);
    return new Response("not found", { status: 404 });
  }

  /** A change, as InferCRM's REST bridge applies one: at most once per idempotency key, refused when stale. */
  #change(request: Request, path: string, body: string): Response {
    const key = request.headers.get("Idempotency-Key");
    if (key && this.#replies.has(key)) return Response.json(this.#replies.get(key));
    const fault = this.writeFaults.shift();
    if (fault === "fail") return new Response("down", { status: 503 });
    const json = (body ? JSON.parse(body) : {}) as Record<string, unknown>;
    const id = path.split("/")[2];
    if (id && json.expectedRevision !== undefined && json.expectedRevision !== this.revisions.get(id)) {
      return new Response("stale", { status: 412 });
    }
    this.committed.push({ method: request.method, path, body: json });
    if (id && request.method === "PATCH") this.revisions.set(id, new Date(Date.UTC(2027, 0, this.committed.length)).toISOString());
    const route = path.split("/")[3];
    const reply = route === "facts" || route === "brief" || route === "job-change" ? this.answers[route]
      : id ? { id, name: "changed" } : { id: `${path.slice(1, 3)}-new`, name: "created" };
    if (key) this.#replies.set(key, reply);
    if (fault === "lose") return new Response("lost", { status: 503 });
    return Response.json(reply);
  }
}

const OWNER = { id: "u1", name: "Ada Lovelace", email: "ada@acme.test", image: null };
const STAGE = { id: "s1", name: "Discovery", outcome: "OPEN", pipelineId: "pl1", position: 0 };

export const COMPANY_ROW = {
  id: "c1", name: "Globex", domain: "globex.test", iconUrl: null, iconDarkUrl: null, iconTone: null, logoUrl: null,
  brandColor: null, industry: "SaaS", enrichmentStatus: "DONE", queued: false, source: "MANUAL", owner: OWNER,
  contactCount: 3, openDealCount: 1, lastActivityAt: "2026-12-01T00:00:00.000Z", createdAt: "2026-01-01T00:00:00.000Z",
  archivedAt: null, fields: { tier: "gold" },
};

const COMPANY_DETAIL = {
  id: "c1", name: "Globex", domain: "globex.test", website: "https://globex.test", description: "Widgets.",
  logoUrl: null, logoDarkUrl: null, iconUrl: null, iconDarkUrl: null, iconTone: null, brandColor: null, industry: "SaaS",
  subIndustry: null, city: "Springfield", stateCode: "IL", country: "United States", countryCode: "US", phone: null,
  email: null, linkedinUrl: null, twitterUrl: null, githubUrl: null, pricingUrl: null, careersUrl: null,
  enrichmentStatus: "DONE", enrichmentError: null, source: "MANUAL", owner: OWNER, contacts: [], contactSections: {},
  fields: [{ key: "tier", archived: false, value: "gold" }, { key: "old", archived: true, value: "x" }], queued: false,
  createdAt: "2026-01-01T00:00:00.000Z", archivedAt: null, enrichedAt: null, lastActivityAt: "2026-12-02T00:00:00.000Z",
  primaryContactId: "p1", primaryContact: null,
  reportingCurrency: "USD", openPipeline: { count: 1, totalCents: 125000, unconverted: 0, nextClose: null },
  deals: [
    { id: "d1", name: "Renewal", stage: STAGE, currency: "USD", expectedCloseDate: null, owner: OWNER, amountCents: 125000, baseAmountCents: 125000 },
    { id: "d0", name: "Pilot", stage: { ...STAGE, id: "s9", outcome: "WON" }, currency: "USD", expectedCloseDate: null, owner: null, amountCents: null, baseAmountCents: null },
  ],
};

export const CONTACT_ROW = {
  id: "p1", firstName: "Hank", lastName: "Scorpio", email: "hank@globex.test", title: "CEO", imageUrl: null,
  source: "MANUAL", company: { id: "c1", name: "Globex" }, owner: OWNER, lastActivityAt: null,
  createdAt: "2026-01-02T00:00:00.000Z", archivedAt: null, fields: {},
};

const CONTACT_DETAIL = {
  ...CONTACT_ROW, phone: null, linkedinUrl: null, twitterUrl: null, githubUrl: null, enrichmentStatus: "DONE",
  enrichmentError: null, company: { id: "c1", name: "Globex", industry: "SaaS", primaryContactId: "p1" },
  fields: [], queued: false, brief: null, facts: [{ id: "f1", field: "title", value: "SECRET-FACT" }],
  relationship: { emails: 4, threads: 2, lastReplyAt: null, meetings: 1, nextMeeting: null, colleagues: [] },
  isPrimaryContact: true,
  deals: [{ id: "d1", name: "Renewal", stage: STAGE, currency: "USD", expectedCloseDate: null, owner: OWNER, role: "Champion", amountCents: 125000 }],
};

const DEAL_ROW = {
  id: "d1", name: "Renewal", stage: STAGE, currency: "USD", company: { id: "c1", name: "Globex", domain: null, iconUrl: null },
  owner: OWNER, amountCents: 125000, baseAmountCents: 125000, expectedCloseDate: "2027-01-31", closedAt: null,
  lastActivityAt: null, createdAt: "2026-02-01T00:00:00.000Z", archivedAt: null, fields: { probability: 40 },
};

const DEAL_DETAIL = {
  id: "d1", name: "Renewal", description: null, stage: STAGE, currency: "USD", closedReason: null,
  company: { id: "c1", name: "Globex", industry: "SaaS" }, owner: OWNER, fields: [{ key: "probability", archived: false, value: 40 }],
  amountCents: 125000, baseAmountCents: 125000, reportingCurrency: "USD", fxRate: null, fxRateAt: null,
  stageChangedAt: "2026-03-01T00:00:00.000Z", expectedCloseDate: "2027-01-31", closedAt: null,
  createdAt: "2026-02-01T00:00:00.000Z", archivedAt: null,
  contacts: [{ id: "p1", firstName: "Hank", lastName: "Scorpio", email: "hank@globex.test", title: "CEO", imageUrl: null, role: "Champion" }],
};

const FIELD = {
  id: "fd1", entity: "DEAL", key: "probability", label: "Probability", type: "NUMBER", typeLabel: "Number",
  agentFilled: false, agentBrief: "How likely, in percent.", required: false, showOnSheet: true, showOnTable: true,
  showOnFilter: true, position: 0, archived: false, options: [],
};
const ARCHIVED_FIELD = { ...FIELD, id: "fd2", key: "old", archived: true };

const PIPELINES = [
  {
    id: "pl2", name: "Partners", position: 1, archivedAt: null,
    stages: [{ id: "s5", name: "Signed", outcome: "WON", pipelineId: "pl2", position: 0, archivedAt: null }],
  },
  {
    id: "pl1", name: "Sales", position: 0, archivedAt: null,
    stages: [
      { id: "s2", name: "Won", outcome: "WON", pipelineId: "pl1", position: 1, archivedAt: null },
      { id: "s1", name: "Discovery", outcome: "OPEN", pipelineId: "pl1", position: 0, archivedAt: null },
      { id: "s3", name: "Old", outcome: "OPEN", pipelineId: "pl1", position: 2, archivedAt: "2026-01-01T00:00:00.000Z" },
    ],
  },
  { id: "pl0", name: "Gone", position: 2, archivedAt: "2026-01-01T00:00:00.000Z", stages: [] },
];
