// InferOps, as the two InferLab gatekeepers reach it from the integration harness (FAC-236): the
// central-auth token exchange for sign-in (gatekeeper-inferlab) and for a person's operations
// connection (gatekeeper-inferlabops), and the reads they make with that person's token. A handler
// module for the harness's NetworkInterceptor, with one company, one workspace, one Project and one
// Location, and grants the test can revoke.
//
// Sessions are central auth's (FAC-300), for the one person and the one browser the fake models.
// Signing in at `/authorize` (`authorize`) opens a root session for the browser, or reuses its live
// one; each code exchange opens a child session under that root, and a refresh rotates the child.
// `/authorize?prompt=none` answers with a code only while the browser holds a live root, and with
// `error=login_required` otherwise; any other prompt signs the person in. `POST /auth/logout` ends
// one child, and `POST /auth/sign-out` every root of the person and every child under them
// (idempotent; 401 for a dead refresh token). A code the fake did not issue (`throughOAuth`'s) opens
// a child under a root of its own.

import { createHmac } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { RpcStub } from "capnweb";
import type { AuthenticatedApi, PublicApi } from "@gadgets/workshop-shared/api";
import type { GatekeeperSpec, Harness } from "../src/harness.js";
import type { Handler } from "../src/network-interceptor.js";
import { listConnectedAccounts, waitFor } from "../src/rpc-client.js";

const PACKAGES = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const ORIGIN = "https://auth.inferops.test";
const discoveryScope = JSON.parse(process.env.INFEROS_DISCOVERY_FIXTURE_SCOPE ?? "null") as
  { tenantId: string; spaceId: string; principalId: string } | null;
if (discoveryScope && [discoveryScope.tenantId, discoveryScope.spaceId, discoveryScope.principalId]
    .some(id => typeof id !== "string" || !/^[0-9a-f-]{36}$/.test(id)))
  throw new Error("Invalid connected discovery fixture scope");
export const COMPANY = discoveryScope?.tenantId ?? "00000000-0000-4000-8000-000000000001";
export const WS = discoveryScope?.spaceId ?? "00000000-0000-4000-8000-000000000011";
export const PROJECT = "00000000-0000-4000-8000-00000000a201";
export const LOC = "00000000-0000-4000-8000-00000000a211";
export const OWNER = discoveryScope?.principalId ?? "00000000-0000-4000-8000-000000000103";
export const ADDRESS = `inferops://acme.operations/project/project/${PROJECT}`;
export const DESTINATION = "inferos-field-ops";
const SECRET = "integration-secret-0123456789abcdef0123456789";
export const SIGN_IN_WORKER = "gatekeeper-inferlab";
export const OPS_WORKER = "gatekeeper-inferlabops";
export const SIGN_IN_BASE = "https://workshop.test/gatekeeper/inferlab";
export const OPS_BASE = "https://workshop.test/gatekeeper/inferlabops";

const shared = { INFERLAB_AUTH_ORIGIN: ORIGIN, INFEROPS_COMPANY: COMPANY };

/** InferLab sign-in (FAC-214), against this fake. */
export const signInGatekeeper = (): GatekeeperSpec => ({
  binding: "INFERLAB",
  dir: resolve(PACKAGES, "gatekeeper-inferlab"),
  patch: config => { config.vars = { ...config.vars, ...shared, BASE_URL: SIGN_IN_BASE }; },
});

/**
 * InferLab operations (FAC-235/236), with one event destination for the workspace. Prebuilt rather
 * than built by the harness, as gatekeeper-github is: its validated tree imports the generated
 * configurator UI, which `build:integration-worker` produces (`test:prebuild`).
 */
export function operationsGatekeeper(): GatekeeperSpec {
  const dir = resolve(PACKAGES, "gatekeeper-inferlabops");
  const entry = resolve(dir, ".wrangler/validate/src/worker.ts");
  if (!existsSync(entry)) {
    throw new Error(`No validated InferLab operations gatekeeper at ${entry}: run ` +
      "`vp run -F @gadgets/gatekeeper-inferlabops build:integration-worker` first.");
  }
  return operationsSpec(dir);
}

const operationsSpec = (dir: string): GatekeeperSpec => ({
  binding: "INFERLABOPS",
  dir,
  patch: config => {
    delete config.build;
    config.vars = {
      ...config.vars, ...shared, BASE_URL: OPS_BASE,
      INFERLAB_EVENT_DESTINATIONS: JSON.stringify([{ key: DESTINATION, workspaceId: WS, secret: SECRET }]),
    };
  },
});

/** The Workshop's side: sign-in by subject at this issuer, and the attention authority. */
export function patchWorkshop(config: { vars?: Record<string, unknown>; services?: { binding: string; service: string; entrypoint?: string }[] }) {
  config.vars = { ...config.vars, AUTH_GATEKEEPERS: "inferlab", AUTH_GATEKEEPER_ISSUERS: `inferlab=${ORIGIN}` };
  config.services = [...config.services ?? [],
    { binding: "ATTENTION_AUTHORITY", service: OPS_WORKER, entrypoint: "InferLabAttentionAuthority" }];
}

const json = (body: unknown, status = 200) => Response.json(body, { status });
const notFound = () => json({ error: { code: "NOT_FOUND" } }, 404);
const jwt = () => `h.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 900 })).toString("base64url")}.s`;

/** A central-auth sign-in: the root every session it hands out is a child of. */
type Root = { live: boolean };
type Session = { root: Root; refresh: string; live: boolean };

export class FakeInferOps {
  /** The owner's InferOps grant in the workspace; revoking it refuses their next read. */
  granted = true;
  /** The `prompt` of every `/authorize` request `authorize` answered, in order (null for none). */
  readonly prompts: (string | null)[] = [];
  /** Refresh tokens InferLab was asked to end one session with (`/auth/logout`). */
  readonly logouts: string[] = [];
  /** Refresh tokens InferLab was asked to end the person's sign-in with (`/auth/sign-out`). */
  readonly signOuts: string[] = [];
  readonly #roots: Root[] = [];
  /** The root the one modelled browser holds, if it has signed in. */
  #browser: Root | null = null;
  readonly #codes = new Map<string, Root>();
  readonly #sessions: Session[] = [];
  /** Events InferOps committed, by id: what `verifyEvent` reads back. */
  readonly events = new Map<string, Record<string, unknown>>();
  /**
   * Open approval requests (FAC-409 round 1): `gate.approval_requests` lists those the owner may
   * approve, and `gate.record` answers each one's `viewer.mayApprove`.
   */
  readonly approvalRequests: { recordId: string; eventId: string; gateName: string; mayApprove: boolean }[] = [];
  /** Every request, as `METHOD path`. */
  readonly requests: string[] = [];
  #tokens = new Set<string>();
  #minted = 0;

  readonly handler: Handler = async (url, method, headers, request) => {
    if (url.origin !== ORIGIN) return null;
    this.requests.push(`${method} ${url.pathname}`);
    if (url.pathname === "/auth/token" && method === "POST") {
      const { code } = JSON.parse(await request.text()) as { code?: string };
      let root = this.#codes.get(code ?? "");
      this.#codes.delete(code ?? "");
      if (!root) this.#roots.push(root = { live: true });
      if (!root.live) return json({ error: "invalid_grant" }, 400);
      const { token, refresh } = this.#issue(root);
      return json({ token, refreshToken: refresh,
        user: { id: OWNER, email: "owner@acme.example", emailVerified: true, tenantId: COMPANY } });
    }
    if (url.pathname === "/auth/refresh" && method === "POST") {
      const session = this.#live(await request.text());
      if (!session) return json({ error: { code: "UNAUTHORIZED" } }, 401);
      session.live = false;
      const { token, refresh } = this.#issue(session.root);
      return json({ token, refreshToken: refresh });
    }
    if (url.pathname === "/auth/logout") {
      const { refreshToken } = JSON.parse(await request.text()) as { refreshToken: string };
      this.logouts.push(refreshToken);
      const session = this.#sessions.find(s => s.refresh === refreshToken);
      if (session) session.live = false;
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/auth/sign-out" && method === "POST") {
      const body = await request.text();
      this.signOuts.push((JSON.parse(body) as { refreshToken: string }).refreshToken);
      if (!this.#live(body)) return json({ error: { code: "UNAUTHORIZED" } }, 401);
      for (const root of this.#roots) root.live = false;
      for (const session of this.#sessions) session.live = false;
      return new Response(null, { status: 204 });
    }
    const bearer = headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
    if (!this.#tokens.has(bearer)) return json({ error: { code: "UNAUTHORIZED" } }, 401);
    if (url.pathname === "/auth/company") {
      return json({ tenantId: COMPANY, slug: "acme", principalId: OWNER,
        workspaces: [{ workspaceId: WS, workspaceName: "Operations", product: "inferops", role: "member" }] });
    }
    if (url.pathname === "/workspaces") {
      return json([{ id: WS, tenant_id: COMPANY, product: "inferops", name: "Operations", slug: "operations" }]);
    }
    if (!this.granted || headers.get("x-workspace-id") !== WS) return json({ error: { code: "FORBIDDEN" } }, 403);
    if (url.pathname === "/auth/permissions") {
      const permission = url.searchParams.get("permissions") ?? "";
      return json({ workspaceId: WS, role: "member", assumed: false, primaryRole: null, roleAllows: [], roleDenies: [],
        deniedPermissions: [], decisions: [{ permission, allowed: true, reason: "role-allow" }] });
    }
    const ref = (kind: string, id: string) => ({ v: 1, tenantId: COMPANY, kind, id });
    if (url.pathname === `/project/projects/${PROJECT}`) {
      return json({ v: 1, ref: ref("project/project", PROJECT), key: "PROOF", name: "Proof", revision: "7" });
    }
    if (url.pathname === `/project/locations/${LOC}`) {
      return json({ v: 1, ref: ref("project/location", LOC), project: ref("project/project", PROJECT),
        name: "Main yard", review: { status: "requested" }, revision: "4" });
    }
    if (url.pathname === "/project/gate-approval-requests") {
      return json({ requests: this.approvalRequests.filter(r => r.mayApprove).map(r => ({
        recordId: r.recordId, gateId: r.recordId, gateName: r.gateName, projectId: PROJECT, issueId: null,
        requestedAt: "2026-12-06T20:00:00.000Z", eventId: r.eventId })) });
    }
    const gateRecord = /^\/project\/gate-records\/([0-9a-f-]+)$/.exec(url.pathname)?.[1];
    if (gateRecord) {
      const r = this.approvalRequests.find(a => a.recordId === gateRecord);
      return r ? json({ record: { gateName: r.gateName, projectId: PROJECT, status: "waiting" },
        viewer: { mayApprove: r.mayApprove } }) : notFound();
    }
    const event = /^\/project\/locations\/[0-9a-f-]+\/events\/([0-9a-f-]+)$/.exec(url.pathname)?.[1];
    if (event) return this.events.has(event) ? json(this.events.get(event)) : notFound();
    return notFound();
  };

  /** A child session under `root`: an access token InferOps accepts, and its refresh token. */
  #issue(root: Root): { token: string; refresh: string } {
    const token = `${jwt()}.owner.${++this.#minted}`;
    this.#tokens.add(token);
    const refresh = `iexr_owner_${this.#minted}`;
    this.#sessions.push({ root, refresh, live: true });
    return { token, refresh };
  }

  /** The live session a `{refreshToken}` body names, under a live root. */
  #live(body: string): Session | null {
    const { refreshToken } = JSON.parse(body) as { refreshToken?: string };
    return this.#sessions.find(s => s.refresh === refreshToken && s.live && s.root.live) ?? null;
  }

  /**
   * The browser opens InferLab's `/authorize`: returns the redirect back to the gatekeeper. With
   * `prompt=none` the browser's live root answers with a code, and without one the redirect
   * carries `error=login_required`; any other prompt (or none at all) signs the owner in, reusing
   * the browser's live root.
   */
  authorize(authorizeUrl: string): string {
    const url = new URL(authorizeUrl);
    if (url.origin !== ORIGIN || url.pathname !== "/authorize") throw new Error(`Not an authorize URL: ${authorizeUrl}`);
    const prompt = url.searchParams.get("prompt");
    this.prompts.push(prompt);
    const back = new URL(url.searchParams.get("redirect_uri")!);
    back.searchParams.set("state", url.searchParams.get("state")!);
    if (prompt === "none" && !this.#browser?.live) {
      back.searchParams.set("error", "login_required");
      return back.toString();
    }
    if (!this.#browser?.live) this.#roots.push(this.#browser = { live: true });
    const code = `code-${++this.#minted}`;
    this.#codes.set(code, this.#browser);
    back.searchParams.set("code", code);
    return back.toString();
  }

  /** Whether the modelled browser holds a live central-auth sign-in. */
  browserSignedIn(): boolean {
    return this.#browser?.live === true;
  }

  /** Commit a review request on the Location, as InferOps would; returns the committed event. */
  commit(eventId: string): Record<string, unknown> {
    const event = {
      v: 1, eventId, type: "project.location.review_requested", occurredAt: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
      tenantId: COMPANY, workspaceId: WS, resource: { v: 1, tenantId: COMPANY, kind: "project/location", id: LOC },
      resourceRevision: "4", actor: { type: "user", subject: { issuer: ORIGIN, subject: OWNER } }, causationKey: `review-${eventId.slice(-8)}`,
    };
    this.events.set(eventId, event);
    return event;
  }

  /**
   * Deliver `event` to the gatekeeper's ingress as InferOps' dispatch does (FAC-234): the envelope,
   * signed `t=…,v1=…` over `<t>.<body>` with the destination's secret.
   */
  async deliver(harness: Harness, event: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
    const body = JSON.stringify({ v: 1, issuer: ORIGIN, destination: DESTINATION, tenantId: COMPANY, workspaceId: WS, event });
    const t = Math.floor(Date.now() / 1000);
    const signature = createHmac("sha256", SECRET).update(`${t}.${body}`).digest("hex");
    const response = await harness.fetchWorker(OPS_WORKER, `${OPS_BASE}/events/${DESTINATION}`, {
      method: "POST", body,
      headers: { "content-type": "application/json", "x-inferlab-event": String(event.type),
        "x-inferlab-delivery": String(event.eventId), "x-inferlab-signature": `t=${t},v1=${signature}` },
    });
    return { status: response.status, body: response.status === 202 ? await response.json() : null };
  }

  /** How many times `verifyEvent` read event `eventId`: once per raise that cites it. */
  verifyReads(eventId: string): number {
    return this.requests.filter(r => r.endsWith(`/events/${eventId}`)).length;
  }
}

/** The handoff page's ticket, as the kit's `connectHandoffPageHtml` embeds it. */
export async function ticketOf(page: { status: number; text(): Promise<string> }): Promise<string> {
  const ticket = /var ticket = (".*?");\n/.exec(await page.text());
  if (!ticket) throw new Error(`The handoff page (HTTP ${page.status}) carried no ticket`);
  return JSON.parse(ticket[1]!) as string;
}

/** Follow a gatekeeper's connect link through InferLab's `/authorize` back to its `/oauth`. */
async function throughOAuth(harness: Harness, worker: string, base: string, url: string): Promise<string> {
  const begun = await harness.fetchWorker(worker, url, { redirect: "manual" });
  if (begun.status !== 302) throw new Error(`The connect link answered ${begun.status}`);
  const state = new URL(begun.headers.get("Location")!).searchParams.get("state")!;
  return ticketOf(await harness.fetchWorker(worker, `${base}/oauth?code=owner&state=${encodeURIComponent(state)}`));
}

/** Sign the owner in by their InferLab subject (gatekeeper-inferlab), as the sign-in popup would. */
export async function signInOwner(harness: Harness, pub: RpcStub<PublicApi>, receiveToken?: (token: string) => void): Promise<RpcStub<AuthenticatedApi>> {
  const { url, nonce, attempt } = await pub.startGatekeeperLogin("inferlab");
  await pub.confirmLogin(await throughOAuth(harness, SIGN_IN_WORKER, SIGN_IN_BASE, url), nonce);
  const token = await waitFor("the sign-in token", async () => await attempt.receive());
  receiveToken?.(token);
  return await pub.authenticate(token);
}

/** Connect the owner's own InferLab operations account (gatekeeper-inferlabops). */
export async function connectOperations(harness: Harness, api: RpcStub<AuthenticatedApi>) {
  const { url, nonce } = await api.connectAccount("inferlabops");
  await api.completeConnectHandoff(await throughOAuth(harness, OPS_WORKER, OPS_BASE, url), nonce);
  return await waitFor("the connected InferLab operations account", async () =>
    (await listConnectedAccounts(api)).find(account => account.vendorId === "inferlabops") ?? null);
}
