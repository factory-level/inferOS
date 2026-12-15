// One person's InferLab operations connection (FAC-235): their own tokens and who they are, kept in
// this account's own Durable Object storage and nowhere else. Tokens never cross the account's RPC
// boundary except as a short-lived access token for one InferOps call.
//
// Ported from the archived fork's data-connection gatekeeper (archive/main-2026-11-14, 24f5d885,
// inferops-credentials.ts): the CredentialCoordinator wiring, the once-only expiry notice and the revoke. Left
// behind: the wiki search budget, the stored workspace list (resolved live here instead), staged
// reconnects (v1 reconnects by disconnecting and connecting again) and the system credential lane.

import { DurableObject } from "cloudflare:workers";
import { skipRpcValidation, validateRpc } from "capnweb-validate";
import { notifyCredentialsExpiredOnce } from "@gadgets/gatekeeper-kit/credential-expiry";
import {
  CredentialCoordinator, type CredentialsWithIdentity, type RejectionVerdict,
} from "@gadgets/gatekeeper-kit/credentials";
import type { DiscoveryEditorAction, DiscoveryEditorReply } from "@gadgets/workshop-shared/discovery-editor";
import type { ConnectHandoff, GatekeeperConnectCallback } from "@gadgets/workshop-shared/gatekeeper";
import { CONNECTION_ENDED, discoveryEditorRequest } from "./discovery-editor";
import type { InferLabTarget } from "@gadgets/gatekeeper-kit/inferlab-edge";
import { inferLabTarget, readConfig, readSpaceConfig } from "./config";
import { createPkce } from "@gadgets/gatekeeper-kit/oauth-client";
import {
  type Sealed, type SpaceConnectionInfo, type SpaceGrant, SpaceConnectFailure, exchangeSpaceCode, refreshSpaceGrant,
  seal, signOutSpace, unseal,
} from "./space-connection";
import {
  type Company, type Grant, type Identity, InferOpsApiError, OTHER_COMPANY, apiRequest, companyOf,
  logout, refreshGrant,
} from "./inferops-api";

export const VENDOR_ID = "inferlabops";
const CALLBACK_KEY = "callback";
const IDENTITY_KEY = "identity";

// A Space connection's records (FAC-408 D-13), all in this account's own storage.
const SPACE_CHOICE_KEY = "space-choice";
const SPACE_ATTEMPT = "space-attempt:";
const SPACE_STAGE = "space-stage:";
const SPACE_CONN = "space-conn:";
const SPACE_OF = "space-of:";
/**
 * A Space connection disconnect could not end in InferLab (no key to open it, or InferLab didn't
 * confirm). Kept, sealed, apart from every live key, so nothing reads with it and a later
 * disconnect can still end it; the person is told to revoke it in Connected apps meanwhile.
 */
const SPACE_UNENDED = "space-unended:";
/** How long a hand-off may take, from the configurator to InferLab's confirm and back. */
export const SPACE_ATTEMPT_MS = 10 * 60 * 1000;
/** How long a staged connection waits for the Workshop to commit it. */
export const SPACE_STAGE_MS = 10 * 60 * 1000;
/** A token this close to expiring is refreshed before it is used. */
const REFRESH_EARLY_MS = 60 * 1000;

type SpaceChoice = { spaceId: string; at: number };
type SpaceAttempt = { spaceId: string; codeVerifier: string; state: string; redirectUri: string; expiresAt: number };
type SpaceRecord = { connection: SpaceConnectionInfo; sealed: Sealed; at: number };

/** The connection is gone: InferOps refused its refresh, or it was never made or was removed. */
export const SPACE_CONNECTION_ENDED = "This Space connection has ended. Connect the Space again from the Workshop.";

/** A key for a refused session whose response named no connection this server accepted. */
const UNNAMED_CONNECTION = (): SpaceConnectionInfo => ({ id: crypto.randomUUID(), tenantId: "", spaceId: "",
  scopeVersion: 0, principalId: "" });
const DISCONNECTED_WHILE_CONNECTING = "This connection was disconnected while the Space was connecting. Connect it again.";
const spaceEnded = () => Object.assign(new Error(SPACE_CONNECTION_ENDED), { name: "ConnectionExpired" });

/** What a facet or verifier gets for one call: a short-lived token and whose it is. */
export type CallCredentials = { token: string; tenantId: string; subject: string };

function originOrThrow(env: Cloudflare.Env): InferLabTarget {
  const config = readConfig(env);
  if ("off" in config) throw new Error(config.off);
  return inferLabTarget(config);
}

function companyOrThrow(env: Cloudflare.Env): string {
  const config = readConfig(env);
  if ("off" in config) throw new Error(config.off);
  return config.tenantId;
}

/** The InferOps answer for a record the person can't see, or can't do this to: a definite no. */
export const isDefiniteNo = (error: unknown): boolean =>
  error instanceof InferOpsApiError && (error.status === 403 || error.status === 404);

@validateRpc()
export class OperationsAccount extends DurableObject<Cloudflare.Env> {
  // InferLab rotates the refresh token inside one session, so revoking a fenced-out mint would end
  // the session the winning connection uses: no `discardMint` (gatekeeper-kit USAGE, "Revoke
  // discarded token rotations").
  #coordinator = new CredentialCoordinator<Grant>(this.ctx.storage.kv, {
    expiresAt: grant => grant.accessExpiresAt || undefined,
    vendorId: VENDOR_ID,
  });

  #refresh = (current: Grant): Promise<Grant> => refreshGrant(originOrThrow(this.env), current);

  #notify = (): Promise<void> => notifyCredentialsExpiredOnce(
    this.ctx.storage.kv,
    this.ctx.storage.kv.get<Fetcher<GatekeeperConnectCallback>>(CALLBACK_KEY),
    VENDOR_ID);

  /** Installs the grant a connect produced, with the Workshop callback that owns the account. */
  @skipRpcValidation()
  async install(grant: Grant, identity: Identity, callback: Fetcher<GatekeeperConnectCallback>): Promise<void> {
    this.ctx.storage.kv.put(CALLBACK_KEY, callback);
    this.ctx.storage.kv.put(IDENTITY_KEY, identity);
    this.#coordinator.connect(grant);
  }

  /** Who connected, or null once revoked. */
  async identity(): Promise<Identity | null> {
    return this.ctx.storage.kv.get<Identity>(IDENTITY_KEY) ?? null;
  }

  /**
   * A short-lived access token for one call, refreshing first when it is about to expire. Refuses
   * a connection of another company than this deployment's. Throws `CredentialsExpiredError` once
   * InferLab has confirmed the session dead.
   */
  async getCredentials(): Promise<CredentialsWithIdentity<CallCredentials>> {
    const { creds, identity, generation } = await this.#coordinator.snapshot(this.#refresh, { notify: this.#notify });
    const who = this.#ownCompany();
    return { creds: { token: creds.accessToken, tenantId: who.tenantId, subject: who.subject }, identity, generation };
  }

  /** The account's verdict on a token InferOps rejected; see `CredentialCoordinator`. */
  async reportCredentialsRejected(identity: string): Promise<RejectionVerdict> {
    return this.#coordinator.adjudicateRejection(identity, { refresh: this.#refresh, notify: this.#notify });
  }

  /** The person's company and workspaces, read live with their own token. */
  async company(): Promise<Company> {
    const { creds } = await this.getCredentials();
    const company = await companyOf(originOrThrow(this.env), creds.token);
    // The live answer must be the company this connection was made in (and so this deployment's).
    if (company.tenantId !== this.#ownCompany().tenantId.toLowerCase()) {
      throw Object.assign(new Error(OTHER_COMPANY), { name: "Forbidden" });
    }
    return company;
  }

  /**
   * Whether this person can read `path` in `workspaceId` now, with their own token: a 200 is yes, a
   * 403 or 404 is a definite no. Anything else (an outage, a session InferLab has ended) throws,
   * since access can't be determined. Reads no data back to anyone.
   */
  async canRead(path: string, workspaceId: string): Promise<boolean> {
    const { creds } = await this.getCredentials();
    try {
      await apiRequest(originOrThrow(this.env), creds.token, path, { workspaceId });
      return true;
    } catch (error) {
      if (isDefiniteNo(error)) return false;
      throw error;
    }
  }

  /**
   * GET `path` in `workspaceId` with this person's own token: InferOps' answer, or `null` when it
   * definitely refuses (403/404). Anything else (an outage, an ended session) throws.
   */
  async readIfVisible(path: string, workspaceId: string): Promise<unknown> {
    const { creds } = await this.getCredentials();
    try {
      return await apiRequest(originOrThrow(this.env), creds.token, path, { workspaceId });
    } catch (error) {
      if (isDefiniteNo(error)) return null;
      throw error;
    }
  }

  /** Whether this person holds `permission` in `workspaceId` now, as InferOps' guard decides it. */
  async holds(permission: string, workspaceId: string): Promise<boolean> {
    const { creds } = await this.getCredentials();
    try {
      const answer = await apiRequest(originOrThrow(this.env), creds.token,
        `/auth/permissions?permissions=${encodeURIComponent(permission)}`, { workspaceId });
      const decisions = (answer as { decisions?: { permission?: unknown; allowed?: unknown }[] } | null)?.decisions;
      return Array.isArray(decisions) && decisions.some(d => d.permission === permission && d.allowed === true);
    } catch (error) {
      // No grant in that workspace: the guard refuses before deciding anything.
      if (isDefiniteNo(error)) return false;
      throw error;
    }
  }

  /**
   * One discovery editor operation (FAC-479) for the app `objectKey` in `spaceId`, sent to the
   * configured discovery owner with this connection's own short-lived token. The connection must
   * stay installed throughout: a disconnect that starts meanwhile stops it before the next request
   * and discards the answer. InferOps decides, per call, what the person may do in that Space.
   */
  async discoveryEditor(spaceId: string, objectKey: string, sourceInstance: string,
      action: DiscoveryEditorAction): Promise<DiscoveryEditorReply> {
    const live = () => this.#disconnecting === null && this.ctx.storage.kv.get<Identity>(IDENTITY_KEY) !== undefined;
    if (!live()) throw new Error(CONNECTION_ENDED);
    const { creds } = await this.getCredentials();
    return discoveryEditorRequest(originOrThrow(this.env), this.env.INFERLAB_DISCOVERY_OWNER, creds.token,
      spaceId, objectKey, sourceInstance, action, live);
  }

  /**
   * Ends this connection: signs its own InferLab session out and deletes every token at once, so
   * nothing can read with it again, then drops it from its person's subject index.
   */
  async revoke(): Promise<void> {
    // Overlapping disconnects share one: a second never reports success while the first is still
    // ending something, and both report what it couldn't end.
    this.#disconnecting ??= this.#disconnect().finally(() => { this.#disconnecting = null; });
    return this.#disconnecting;
  }

  /** The disconnect `revoke` runs, once at a time. */
  #disconnecting: Promise<void> | null = null;

  async #disconnect(): Promise<void> {
    const current = this.#coordinator.stored();
    const identity = this.ctx.storage.kv.get<Identity>(IDENTITY_KEY);
    // A refresh rotates the tokens: signing out the old ones would then end nothing (InferOps answers
    // a retired token as signed out). So everything running (refreshes, exchanges, commits, pruning)
    // settles first, and writes what it got to storage, where it is captured below. New refreshes and
    // exchanges are refused from now until this disconnect ends.
    while (this.#refreshing.size > 0 || this.#pending.size > 0) {
      await Promise.allSettled([...this.#refreshing.values(), ...this.#pending]);
    }
    // Every Space connection (FAC-408 D-13), staged one, and one an earlier disconnect couldn't end.
    // Captured and deleted with nothing awaited between.
    const spaces = [SPACE_CONN, SPACE_STAGE, SPACE_UNENDED].flatMap(prefix =>
      [...this.ctx.storage.kv.list<SpaceRecord>({ prefix })].map(([, record]) => record));
    this.#coordinator.clear();
    await this.ctx.storage.deleteAll();
    // Both steps are always attempted, logout first, so a failure in one never skips the other;
    // any failure is then reported, with both when both failed.
    const failures: unknown[] = [];
    const config = readConfig(this.env);
    if (current && !("off" in config)) {
      try {
        if (!await logout(inferLabTarget(config), current.refreshToken)) {
          failures.push(new Error(
            "InferLab didn't confirm signing this connection out; its session may stay live until it expires."));
        }
      } catch (error) {
        failures.push(error);
      }
    }
    // Each Space connection is ended in InferLab, or kept (sealed, unreadable) and reported: a
    // missing or changed key, or no confirmation, is never a silent success.
    const unended: SpaceRecord[] = [];
    for (const record of spaces) {
      let ended = false;
      try {
        const grant = await this.#grantOf(record);
        ended = !("off" in config) && await signOutSpace(inferLabTarget(config), grant.refreshToken);
      } catch {
        ended = false;
      }
      if (!ended) unended.push(record);
    }
    for (const record of unended) this.ctx.storage.kv.put(SPACE_UNENDED + record.connection.id, record);
    if (unended.length > 0) {
      failures.push(new Error(
        `InferLab didn't confirm ending ${unended.length === 1 ? "a Space connection" : `${unended.length} Space connections`}; ` +
        "revoke it in InferLab Settings, Connected apps. It may stay live until it expires or is revoked there."));
    }
    if (identity) {
      try {
        const index = this.ctx.exports.SubjectIndex.get(this.ctx.exports.SubjectIndex.idFromName(subjectIndexName(identity)));
        await index.forget(this.ctx.id.toString());
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, "Disconnecting failed to log out and to forget the connection.");
  }

  // ── The Space connection (FAC-408 D-13) ────────────────────────────────────────────────────

  /** Records which Space the configurator is connecting; the hand-off reads it. */
  async chooseSpace(spaceId: string): Promise<void> {
    this.ctx.storage.kv.put(SPACE_CHOICE_KEY, { spaceId: spaceId.toLowerCase(), at: Date.now() } satisfies SpaceChoice);
  }

  /**
   * The InferLab confirm URL for the chosen Space, or null when this account already holds a live
   * connection to it (nothing to do). Its PKCE verifier and `state` stay here; `state` names this
   * account and a fresh nonce, and is accepted once, within SPACE_ATTEMPT_MS.
   */
  async beginSpaceHandoff(redirectUri: string): Promise<string | null> {
    const space = this.#spaceConfig();
    await this.#pruneStages();
    const choice = this.ctx.storage.kv.get<SpaceChoice>(SPACE_CHOICE_KEY);
    if (!choice || choice.at < Date.now() - SPACE_ATTEMPT_MS) {
      throw new Error("Choose the Space to connect first.");
    }
    if (this.#liveRecordFor(choice.spaceId)) return null;
    const pkce = await createPkce();
    const nonce = Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, "0")).join("");
    const state = `${this.ctx.id.toString()}.${nonce}`;
    this.ctx.storage.kv.put(SPACE_ATTEMPT + nonce, {
      spaceId: choice.spaceId, codeVerifier: pkce.codeVerifier, state, redirectUri, expiresAt: Date.now() + SPACE_ATTEMPT_MS,
    } satisfies SpaceAttempt);
    const url = new URL("/settings/connected-apps", space.appOrigin);
    url.searchParams.set("client_id", "inferos");
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("code_challenge", pkce.codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
    url.searchParams.set("state", state);
    url.searchParams.set("space", choice.spaceId);
    return url.toString();
  }

  /**
   * The callback leg: claims the attempt once, exchanges the code on the back channel, checks that
   * InferOps made the connection for this deployment's company and the chosen Space, and stages it
   * encrypted. The Workshop commits it (`commitSpaceConnection`) once it has checked that the browser
   * finishing the flow is the account's owner. Null for an unknown, spent or expired attempt.
   */
  @skipRpcValidation()
  async completeSpaceConnection(nonce: string, code: string)
      : Promise<{ handoff: ConnectHandoff } | { error: string } | null> {
    const attempt = this.ctx.storage.kv.get<SpaceAttempt>(SPACE_ATTEMPT + nonce);
    if (!attempt) return null;
    this.ctx.storage.kv.delete(SPACE_ATTEMPT + nonce);
    if (attempt.expiresAt <= Date.now()) return null;
    const callback = this.ctx.storage.kv.get<Fetcher<GatekeeperConnectCallback>>(CALLBACK_KEY);
    if (!callback) return null;
    if (this.#disconnecting) return { error: DISCONNECTED_WHILE_CONNECTING };
    return this.#track(() => this.#completeSpace(attempt, code, callback));
  }

  async #completeSpace(attempt: SpaceAttempt, code: string, callback: Fetcher<GatekeeperConnectCallback>)
      : Promise<{ handoff: ConnectHandoff } | { error: string }> {
    await this.#pruneStages();
    let unkept: { grant: SpaceGrant; connection: SpaceConnectionInfo } | null = null;
    try {
      // Everything that can refuse without InferLab is settled first, so no exchange happens for it.
      const space = this.#spaceConfig();
      const target = originOrThrow(this.env);
      const own = this.#ownCompany();
      const { grant, connection } = await exchangeSpaceCode(target, {
        code, codeVerifier: attempt.codeVerifier, redirectUri: attempt.redirectUri, state: attempt.state,
      });
      // From here, until it is staged, any failure ends this session in InferLab (below).
      unkept = { grant, connection };
      if (connection.tenantId !== own.tenantId || connection.spaceId !== attempt.spaceId) {
        throw new SpaceConnectFailure("InferLab connected another Space or company than the one chosen. Try again.");
      }
      // The person who confirmed in InferLab must be this account's person. PKCE binds the attempt
      // and the Workshop's commit checks the account's owner; neither says who was signed in to
      // InferLab when they confirmed. Someone else's grant would read here as theirs.
      if (connection.principalId.toLowerCase() !== own.subject.toLowerCase()) {
        throw new SpaceConnectFailure(
          "InferLab confirmed this as another person than the one this connection belongs to. " +
          "Sign in to InferLab as yourself, then connect the Space again.");
      }
      const stageId = crypto.randomUUID();
      const staged = {
        connection, sealed: await seal(space.key, grant, this.#bound(connection.id)), at: Date.now(),
      } satisfies SpaceRecord;
      this.ctx.storage.kv.put(SPACE_STAGE + stageId, staged);
      // A disconnect began while this exchanged: it waits for this, captures the stage, ends it and
      // reports it. Nothing is handed to the Workshop to commit.
      if (this.#disconnecting) return { error: DISCONNECTED_WHILE_CONNECTING };
      try {
        return { handoff: await callback.reconnectComplete(stageId) };
      } catch (error) {
        // No hand-off: the stage can never be committed, so it goes now with its session.
        this.ctx.storage.kv.delete(SPACE_STAGE + stageId);
        throw error;
      }
    } catch (error) {
      // A session InferLab issued and this won't keep is ended, or kept to retry until InferLab
      // confirms: a disconnect waiting on this then reports it, and a later one retries it.
      if (unkept) await this.#endOrKeepGrant(unkept.connection, unkept.grant);
      else if (error instanceof SpaceConnectFailure && error.unused) {
        // The response was refused, so nothing in it names the connection: a fresh key holds it.
        await this.#endOrKeepGrant(UNNAMED_CONNECTION(), error.unused);
      }
      if (error instanceof SpaceConnectFailure) return { error: error.message };
      return { error: "Connecting the Space failed. Close this window and try again." };
    }
  }

  /**
   * Ends staged connections the person never confirmed: past SPACE_STAGE_MS they can't be committed,
   * so each is signed out and deleted. One that InferLab doesn't confirm ending is kept as unended.
   */
  #pruneStages(): Promise<void> {
    return this.#track(async () => {
      const cutoff = Date.now() - SPACE_STAGE_MS;
      for (const [key, record] of this.ctx.storage.kv.list<SpaceRecord>({ prefix: SPACE_STAGE })) {
        if (record.at >= cutoff) continue;
        this.ctx.storage.kv.delete(key);
        await this.#endOrKeep(record);
      }
    });
  }

  /** Whether `stageId` is a staged Space connection of this account. */
  async hasSpaceStage(stageId: string): Promise<boolean> {
    return this.ctx.storage.kv.get(SPACE_STAGE + stageId) !== undefined;
  }

  /**
   * Makes a staged connection live, replacing (and signing out) any earlier one for the same Space,
   * so a Space has one connection here. Refuses an unknown or stale stage.
   */
  async commitSpaceConnection(stageId: string): Promise<void> {
    return this.#track(() => this.#commitSpace(stageId));
  }

  async #commitSpace(stageId: string): Promise<void> {
    const staged = this.ctx.storage.kv.get<SpaceRecord>(SPACE_STAGE + stageId);
    this.ctx.storage.kv.delete(SPACE_STAGE + stageId);
    if (!staged) throw new Error("That Space connection was not staged here.");
    if (staged.at < Date.now() - SPACE_STAGE_MS) {
      await this.#endOrKeep(staged);
      throw new Error("That Space connection took too long to confirm. Connect it again.");
    }
    const earlier = this.#liveRecordFor(staged.connection.spaceId);
    this.ctx.storage.kv.put(SPACE_CONN + staged.connection.id, { ...staged, at: Date.now() });
    this.ctx.storage.kv.put(SPACE_OF + staged.connection.spaceId, staged.connection.id);
    if (earlier && earlier.connection.id !== staged.connection.id) {
      this.ctx.storage.kv.delete(SPACE_CONN + earlier.connection.id);
      await this.#endOrKeep(earlier);
    }
  }

  /** The live Space connection's id for `spaceId`, or null. Ids only. */
  async spaceConnectionFor(spaceId: string): Promise<string | null> {
    return this.#liveRecordFor(spaceId.toLowerCase())?.connection.id ?? null;
  }

  /**
   * One GET with the Space connection's own token, in its own Space. Refreshes first when the token
   * is about to expire, and once more after a 401. The outcome, not a thrown error, so its kind
   * survives RPC:
   * - `body`: InferOps' answer;
   * - `refused`: InferOps refused it (403 or 404): not readable through this connection now;
   * - `ended`: there is no connection, or InferOps refused its refresh, so its record is deleted.
   * Anything else (an outage) throws. Never the company-wide token.
   */
  async spaceRead(connectionId: string, path: string)
      : Promise<{ body: unknown } | { refused: 403 | 404 } | { ended: true }> {
    const record = this.ctx.storage.kv.get<SpaceRecord>(SPACE_CONN + connectionId);
    if (!record) return { ended: true };
    const target = originOrThrow(this.env);
    type Outcome = { body: unknown } | { refused: 403 | 404 } | { ended: true };
    const read = async (token: string): Promise<Outcome | null> => {
      try {
        return { body: await apiRequest(target, token, path, { workspaceId: record.connection.spaceId }) };
      } catch (error) {
        if (error instanceof InferOpsApiError && (error.status === 403 || error.status === 404)) {
          return { refused: error.status as 403 | 404 };
        }
        if (error instanceof InferOpsApiError && error.status === 401) return null;
        throw error;
      }
    };
    try {
      let grant = await this.#grantOf(record);
      if (grant.accessExpiresAt && grant.accessExpiresAt - REFRESH_EARLY_MS <= Date.now()) {
        grant = await this.#refreshSpace(record, grant);
      }
      return await read(grant.accessToken) ?? await read((await this.#refreshSpace(record, grant)).accessToken)
        ?? { ended: true };
    } catch (error) {
      if ((error as Error).message === SPACE_CONNECTION_ENDED) return { ended: true };
      throw error;
    }
  }

  /** One refresh at a time per connection: a second caller waits for the first's tokens (D-9). */
  #refreshing = new Map<string, Promise<SpaceGrant>>();

  /** Space work that can produce or end a grant (exchanges, commits, pruning): a disconnect waits for it. */
  #pending = new Set<Promise<unknown>>();

  #track<T>(work: () => Promise<T>): Promise<T> {
    const running = work();
    this.#pending.add(running);
    void running.then(() => this.#pending.delete(running), () => this.#pending.delete(running));
    return running;
  }

  #refreshSpace(record: SpaceRecord, current: SpaceGrant): Promise<SpaceGrant> {
    const id = record.connection.id;
    const running = this.#refreshing.get(id);
    if (running) return running;
    // A read that began before a disconnect never starts a refresh during or after it: the disconnect
    // may already have captured the tokens a refresh would retire.
    if (this.#disconnecting || this.ctx.storage.kv.get(SPACE_CONN + id) === undefined) {
      return Promise.reject(spaceEnded());
    }
    const next = (async () => {
      const refreshed = await refreshSpaceGrant(originOrThrow(this.env), current);
      if (refreshed === "ended") {
        this.#forgetSpace(record.connection);
        throw spaceEnded();
      }
      const sealed = await seal(this.#spaceConfig().key, refreshed, this.#bound(id));
      // Replaced while InferLab answered: the record is gone, so these new tokens are ended, never
      // written back where a deleted connection would come alive again.
      if (this.ctx.storage.kv.get(SPACE_CONN + id) === undefined) {
        if (!await signOutSpace(originOrThrow(this.env), refreshed.refreshToken)) {
          this.ctx.storage.kv.put(SPACE_UNENDED + id, { ...record, sealed } satisfies SpaceRecord);
        }
        throw spaceEnded();
      }
      this.ctx.storage.kv.put(SPACE_CONN + id, { ...record, sealed } satisfies SpaceRecord);
      return refreshed;
    })().finally(() => this.#refreshing.delete(id));
    this.#refreshing.set(id, next);
    return next;
  }

  /** Deletes a connection's record and, when it is the Space's current one, its index entry. */
  #forgetSpace(connection: SpaceConnectionInfo): void {
    this.ctx.storage.kv.delete(SPACE_CONN + connection.id);
    if (this.ctx.storage.kv.get<string>(SPACE_OF + connection.spaceId) === connection.id) {
      this.ctx.storage.kv.delete(SPACE_OF + connection.spaceId);
    }
  }

  #liveRecordFor(spaceId: string): SpaceRecord | null {
    const id = this.ctx.storage.kv.get<string>(SPACE_OF + spaceId);
    return id ? this.ctx.storage.kv.get<SpaceRecord>(SPACE_CONN + id) ?? null : null;
  }

  async #grantOf(record: SpaceRecord): Promise<SpaceGrant> {
    return unseal(this.#spaceConfig().key, record.sealed, this.#bound(record.connection.id));
  }

  /** Ends a connection this account no longer uses; one InferLab doesn't confirm ending is kept as unended. */
  async #endOrKeep(record: SpaceRecord): Promise<void> {
    if (!await this.#signOutRecord(record)) this.ctx.storage.kv.put(SPACE_UNENDED + record.connection.id, record);
  }

  /** Ends a session never recorded; one InferLab doesn't confirm ending is sealed and kept as unended. */
  async #endOrKeepGrant(connection: SpaceConnectionInfo, grant: SpaceGrant): Promise<void> {
    if (await signOutSpace(originOrThrow(this.env), grant.refreshToken)) return;
    const sealed = await seal(this.#spaceConfig().key, grant, this.#bound(connection.id));
    this.ctx.storage.kv.put(SPACE_UNENDED + connection.id, { connection, sealed, at: Date.now() } satisfies SpaceRecord);
  }

  async #signOutRecord(record: SpaceRecord): Promise<boolean> {
    try {
      return await signOutSpace(originOrThrow(this.env), (await this.#grantOf(record)).refreshToken);
    } catch {
      return false;
    }
  }

  /** What a record is bound to: this account and its connection, as the cipher's associated data. */
  #bound(connectionId: string): string {
    return `${this.ctx.id.toString()}:${connectionId}`;
  }

  #spaceConfig() {
    const config = readSpaceConfig(this.env);
    if ("off" in config) throw new Error(config.off);
    return config;
  }

  /** The identity, refusing one of another company than this deployment's. */
  #ownCompany(): Identity {
    const identity = this.ctx.storage.kv.get<Identity>(IDENTITY_KEY);
    if (!identity) throw new Error("This InferLab operations connection is not connected.");
    if (identity.tenantId !== companyOrThrow(this.env)) {
      throw Object.assign(new Error(OTHER_COMPANY), { name: "Forbidden" });
    }
    return identity;
  }
}

/** The index name for a person: their stable subject, as the contract keys it. */
export function subjectIndexName(subject: { issuer: string; subject: string }): string {
  const part = (s: string) => encodeURIComponent(s).replaceAll("~", "%7E");
  return `subject~${part(subject.issuer)}~${part(subject.subject)}`;
}

/** At most this many live connections are kept per person; the oldest beyond it is dropped. */
const SUBJECT_INDEX_LIMIT = 16;

/**
 * Which connections belong to a person, by their stable subject: the attention authority answers
 * with the most recent one still live. Every live connection is kept, so revoking one leaves the
 * others: a second connect the Workshop deduplicates (it keeps the first and revokes the new one)
 * must not leave the person with no connection. Holds ids only.
 */
@validateRpc()
export class SubjectIndex extends DurableObject<Cloudflare.Env> {
  #ids(): string[] {
    const ids = this.ctx.storage.kv.get<string[]>("accounts");
    if (ids) return ids;
    // Before FAC-242 the index held one id under "account".
    const legacy = this.ctx.storage.kv.get<string>("account");
    return legacy ? [legacy] : [];
  }

  #store(ids: string[]): void {
    this.ctx.storage.kv.delete("account");
    if (ids.length === 0) this.ctx.storage.kv.delete("accounts");
    else this.ctx.storage.kv.put("accounts", ids);
  }

  async remember(accountId: string): Promise<void> {
    this.#store([...this.#ids().filter(id => id !== accountId), accountId].slice(-SUBJECT_INDEX_LIMIT));
  }

  async forget(accountId: string): Promise<void> {
    this.#store(this.#ids().filter(id => id !== accountId));
  }

  async account(): Promise<string | null> {
    return this.#ids().at(-1) ?? null;
  }
}
