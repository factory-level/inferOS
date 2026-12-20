// One InferCRM account's Space connections (inferops ADR 0052): one Durable Object per account,
// named by the account's random id.
//
// The account is the person. Each InferOps Space they connect is one `infercrm` Space connection:
// its tokens sealed at rest under INFERCRM_CONNECTION_KEY, bound to this account and connection.
// `connectAccount` makes the first; "Connect another Space" (`reconnect`) stages another, which the
// Workshop commits once the completing browser is the owner's. Every one must be the same person
// in this deployment's company: InferLab says who confirmed it, and a different person's grant is
// refused and signed out. There is no company-wide InferLab sign-in, at any point.
//
// A read never sees a token. It asks for a delegation (`delegation`), minted from the Space
// connection's own session and reused until shortly before it expires.

import { DurableObject } from "cloudflare:workers";
import { skipRpcValidation, validateRpc } from "capnweb-validate";
import { createPkce } from "@gadgets/gatekeeper-kit/oauth-client";
import { INITIATION_NONCE_LIFETIME_MS, OAUTH_NONCE_LIFETIME_MS, generateNonce } from "@gadgets/gatekeeper-kit/connect-nonce";
import { createLogger } from "@gadgets/observability/logger";
import type { ConnectHandoff, GatekeeperConnectCallback, GatekeeperUser } from "@gadgets/workshop-shared/gatekeeper";
import { companyAdmits } from "@inferos/gatekeeper-inferlab-kit/deployment-company";
import { CrmDelegationUnavailable, mintCrmDelegation, type CrmDelegation } from "@inferos/gatekeeper-inferlab-kit/delegation";
import { inferLabFetch } from "@inferos/gatekeeper-inferlab-kit/edge";
import {
  SpaceConnectFailure, exchangeSpaceCode, refreshSpaceGrant, seal, signOutSpace, spaceConnectionRequestUrl, unseal,
  type Sealed, type SpaceConnectionInfo, type SpaceGrant,
} from "@inferos/gatekeeper-inferlab-kit/space-connection";
import { SPACE_CONNECTION_CALLBACK, readConfig, type InferCrmConfig } from "./config";

type LogFields = { vendorId: string; event: string; connectionId: string };
const logger = createLogger<LogFields>({ component: "gatekeeper.infercrm", vendorId: "infercrm" });

/** A Space connection as this account keeps it: what InferOps said, and its sealed tokens. */
export type SpaceRecord = { connection: NamedConnection; sealed: Sealed; at: number };

/** A connection InferOps named fully: its slugs and Space name are required here. */
export type NamedConnection = SpaceConnectionInfo & { tenantSlug: string; spaceSlug: string; spaceName: string };

/** What the account and its bindings may know about a connection. No token. */
export type ConnectionSummary = Pick<NamedConnection,
  "id" | "tenantId" | "tenantSlug" | "spaceId" | "spaceSlug" | "spaceName" | "principalId">;

/** The verdict of `delegation`, kept as a value so its kind survives RPC. */
export type DelegationOutcome =
  | { kind: "delegation"; delegation: CrmDelegation }
  /** The connection is gone, or InferLab refused it: reconnect that Space. */
  | { kind: "ended" }
  /** The Space has no InferCRM paired now. */
  | { kind: "crm_not_connected" };

/** Why a connect is being made: the account's first Space, or another one. */
export type ConnectPurpose = "connect" | "add";

type Initiation = { purpose: ConnectPurpose; expiresAt: number };
type OAuthAttempt = { purpose: ConnectPurpose; codeVerifier: string; redirectUri: string; state: string; expiresAt: number };

const CALLBACK_KEY = "callback";
const INIT = "attempt:init:";
const OAUTH = "attempt:oauth:";
const CONN = "conn:";
const SPACE_OF = "space:";
const STAGE = "stage:";
/** A staged Space the Workshop hasn't committed within this is ended. */
const STAGE_MS = 15 * 60 * 1000;
/** A delegation is reused until this long before it expires. */
const DELEGATION_EARLY_MS = 30_000;
/** An access token is refreshed this long before it expires. */
const REFRESH_EARLY_MS = 60_000;

const DIFFERENT_PERSON =
  "InferLab confirmed this as another person than the one this InferCRM connection belongs to. " +
  "Sign in to InferLab as yourself, then connect the Space again.";
const OTHER_COMPANY = "InferLab connected a Space of another company than this deployment's.";
const UNNAMED = "InferLab didn't name the Space it connected. Ask an admin to update InferLab, then try again.";

@validateRpc()
export class InferCrmConnections extends DurableObject<Cloudflare.Env> {
  /** Delegations minted this activation, by connection id. Never stored. */
  readonly #delegations = new Map<string, CrmDelegation>();
  readonly #refreshing = new Map<string, Promise<SpaceGrant | "ended">>();

  /**
   * Starts a connect for this account: keeps the Workshop's callback for the first connect, and
   * returns the single-use nonce the connect URL carries.
   */
  @skipRpcValidation()
  async beginConnect(purpose: ConnectPurpose, callback?: Fetcher<GatekeeperConnectCallback>): Promise<string> {
    if (purpose === "connect") {
      if (!callback) throw new Error("A connect needs the Workshop's callback.");
      this.ctx.storage.kv.put(CALLBACK_KEY, callback);
    } else if (!this.ctx.storage.kv.get(CALLBACK_KEY)) {
      throw new Error("Connect InferCRM first.");
    }
    const nonce = generateNonce();
    this.ctx.storage.kv.put(INIT + nonce, { purpose, expiresAt: Date.now() + INITIATION_NONCE_LIFETIME_MS } satisfies Initiation);
    return nonce;
  }

  /**
   * The connect URL's leg: claims the initiation once and answers where the browser goes (InferLab's
   * Connected apps, naming no Space, so the person picks one there). Null for a spent, unknown or
   * expired link.
   */
  async begin(nonce: string, accountId: string): Promise<string | null> {
    const config = this.#config();
    const initiation = this.ctx.storage.kv.get<Initiation>(INIT + nonce);
    if (!initiation) return null;
    this.ctx.storage.kv.delete(INIT + nonce);
    if (initiation.expiresAt <= Date.now()) return null;
    const pkce = await createPkce();
    const oauthNonce = generateNonce();
    const state = `${accountId}.${oauthNonce}`;
    const redirectUri = `${config.baseUrl}${SPACE_CONNECTION_CALLBACK}`;
    this.ctx.storage.kv.put(OAUTH + oauthNonce, {
      purpose: initiation.purpose, codeVerifier: pkce.codeVerifier, redirectUri, state,
      expiresAt: Date.now() + OAUTH_NONCE_LIFETIME_MS,
    } satisfies OAuthAttempt);
    return spaceConnectionRequestUrl({ appOrigin: config.appOrigin, redirectUri, codeChallenge: pkce.codeChallenge, state });
  }

  /**
   * The callback leg: claims the attempt once, exchanges the code on the back channel, and checks
   * the connection is InferCRM's, in this deployment's company, named, and this account's person.
   * The first Space is kept and the account handed to the Workshop; another is staged for the
   * Workshop to commit. Null for an unknown, spent or expired attempt.
   */
  @skipRpcValidation()
  async complete(oauthNonce: string, code: string, account: Fetcher<GatekeeperUser>)
      : Promise<{ handoff: ConnectHandoff } | { error: string } | null> {
    const attempt = this.ctx.storage.kv.get<OAuthAttempt>(OAUTH + oauthNonce);
    if (!attempt) return null;
    this.ctx.storage.kv.delete(OAUTH + oauthNonce);
    if (attempt.expiresAt <= Date.now()) return null;
    const callback = this.ctx.storage.kv.get<Fetcher<GatekeeperConnectCallback>>(CALLBACK_KEY);
    if (!callback) return null;
    const config = this.#config();
    const fetcher = inferLabFetch(this.env);
    let unkept: SpaceGrant | null = null;
    try {
      const { grant, connection } = await exchangeSpaceCode(fetcher, config.authOrigin, "infercrm", {
        code, codeVerifier: attempt.codeVerifier, redirectUri: attempt.redirectUri, state: attempt.state,
      });
      unkept = grant;
      if (!companyAdmits(config.company, connection.tenantId)) throw new SpaceConnectFailure(OTHER_COMPANY);
      if (!connection.tenantSlug || !connection.spaceSlug || !connection.spaceName) throw new SpaceConnectFailure(UNNAMED);
      const person = this.#person();
      if (person && person !== connection.principalId) throw new SpaceConnectFailure(DIFFERENT_PERSON);
      const record: SpaceRecord = {
        connection: connection as NamedConnection,
        sealed: await seal(config.key, grant, this.#bound(connection.id)),
        at: Date.now(),
      };
      if (attempt.purpose === "connect" && !person) {
        this.#keep(record);
        unkept = null;
        return { handoff: await callback.complete(account) };
      }
      const stageId = crypto.randomUUID();
      this.ctx.storage.kv.put(STAGE + stageId, record);
      unkept = null;
      try {
        return { handoff: await callback.reconnectComplete(stageId) };
      } catch (error) {
        this.ctx.storage.kv.delete(STAGE + stageId);
        unkept = grant;
        throw error;
      }
    } catch (error) {
      const unused = unkept ?? (error instanceof SpaceConnectFailure ? error.unused ?? null : null);
      if (unused) await signOutSpace(fetcher, config.authOrigin, unused.refreshToken);
      if (error instanceof SpaceConnectFailure) return { error: error.message };
      logger.warn("space connection failed", { event: "space_connection.complete.failed", error });
      return { error: "Connecting the Space failed. Close this window and try again." };
    }
  }

  /** Whether `stageId` names a Space this account staged. */
  async hasStage(stageId: string): Promise<boolean> {
    return this.ctx.storage.kv.get(STAGE + stageId) !== undefined;
  }

  /**
   * Makes a staged Space live, replacing and signing out an earlier connection to the same Space.
   * Refuses an unknown or stale stage.
   */
  async commit(stageId: string): Promise<void> {
    const staged = this.ctx.storage.kv.get<SpaceRecord>(STAGE + stageId);
    this.ctx.storage.kv.delete(STAGE + stageId);
    if (!staged) throw new Error("That Space connection was not staged here.");
    if (staged.at < Date.now() - STAGE_MS) {
      await this.#signOut(staged);
      throw new Error("That Space connection took too long to confirm. Connect it again.");
    }
    this.#keep(staged);
  }

  /** The account's live connections, by Space name. Ids, slugs and names only. */
  async connections(): Promise<ConnectionSummary[]> {
    return [...this.ctx.storage.kv.list<SpaceRecord>({ prefix: CONN })]
      .map(([, record]) => summary(record.connection))
      .toSorted((a, b) => a.spaceName.localeCompare(b.spaceName));
  }

  /** The live connection to the Space a resource URL names by slug, or null. */
  async connectionFor(tenantSlug: string, spaceSlug: string): Promise<ConnectionSummary | null> {
    return (await this.connections()).find(c => c.tenantSlug === tenantSlug && c.spaceSlug === spaceSlug) ?? null;
  }

  /**
   * A delegation for one connection's Space: the one already minted while it has more than
   * DELEGATION_EARLY_MS left, else a new one. A refused mint refreshes the session once and tries
   * again; refused again, or a refresh InferLab refuses, ends the connection here.
   */
  async delegation(connectionId: string): Promise<DelegationOutcome> {
    const cached = this.#delegations.get(connectionId);
    if (cached && cached.expiresAt - DELEGATION_EARLY_MS > Date.now()) return { kind: "delegation", delegation: cached };
    const record = this.ctx.storage.kv.get<SpaceRecord>(CONN + connectionId);
    if (!record) return { kind: "ended" };
    const config = this.#config();
    const fetcher = inferLabFetch(this.env);
    let grant: SpaceGrant | "ended" = await unseal(config.key, record.sealed, this.#bound(connectionId));
    if (grant.accessExpiresAt && grant.accessExpiresAt - REFRESH_EARLY_MS <= Date.now()) grant = await this.#refresh(record, grant);
    for (let attempt = 0; attempt < 2 && grant !== "ended"; attempt++) {
      const minted = await mintCrmDelegation(fetcher, config.authOrigin, grant.accessToken);
      if (minted.kind === "delegation") {
        this.#delegations.set(connectionId, minted.delegation);
        return minted;
      }
      if (minted.kind === "crm_not_connected") return minted;
      grant = attempt === 0 ? await this.#refresh(record, grant) : "ended";
    }
    this.#forget(record);
    return { kind: "ended" };
  }

  /** Drops a delegation the CRM refused, so the next read mints a fresh one. */
  async dropDelegation(connectionId: string): Promise<void> {
    this.#delegations.delete(connectionId);
  }

  /** Signs every connection out and forgets the account. Fails only if InferLab never answered. */
  async revoke(): Promise<void> {
    const records = [...this.ctx.storage.kv.list<SpaceRecord>({ prefix: CONN })].map(([, r]) => r);
    const staged = [...this.ctx.storage.kv.list<SpaceRecord>({ prefix: STAGE })].map(([, r]) => r);
    const ended = await Promise.all([...records, ...staged].map(r => this.#signOut(r)));
    this.#delegations.clear();
    await this.ctx.storage.deleteAll();
    if (ended.includes(false)) {
      throw new Error("InferLab didn't confirm ending every InferCRM Space connection; revoke them in InferLab " +
        "Settings → Connected apps.");
    }
  }

  #keep(record: SpaceRecord): void {
    const earlierId = this.ctx.storage.kv.get<string>(SPACE_OF + record.connection.spaceId);
    const earlier = earlierId && earlierId !== record.connection.id
      ? this.ctx.storage.kv.get<SpaceRecord>(CONN + earlierId) : undefined;
    this.ctx.storage.kv.put(CONN + record.connection.id, { ...record, at: Date.now() });
    this.ctx.storage.kv.put(SPACE_OF + record.connection.spaceId, record.connection.id);
    if (earlier) {
      this.ctx.storage.kv.delete(CONN + earlier.connection.id);
      this.#delegations.delete(earlier.connection.id);
      this.ctx.waitUntil(this.#signOut(earlier));
    }
  }

  #forget(record: SpaceRecord): void {
    const id = record.connection.id;
    this.ctx.storage.kv.delete(CONN + id);
    this.#delegations.delete(id);
    if (this.ctx.storage.kv.get<string>(SPACE_OF + record.connection.spaceId) === id) {
      this.ctx.storage.kv.delete(SPACE_OF + record.connection.spaceId);
    }
    logger.info("space connection ended", { event: "space_connection.ended", connectionId: id });
    if ([...this.ctx.storage.kv.list({ prefix: CONN })].length === 0) {
      const callback = this.ctx.storage.kv.get<Fetcher<GatekeeperConnectCallback>>(CALLBACK_KEY);
      if (callback) this.ctx.waitUntil(callback.credentialsExpired().catch(() => {}));
    }
  }

  /** One refresh at a time per connection; the new tokens are sealed back. */
  #refresh(record: SpaceRecord, current: SpaceGrant): Promise<SpaceGrant | "ended"> {
    const id = record.connection.id;
    const running = this.#refreshing.get(id);
    if (running) return running;
    const next = (async () => {
      const config = this.#config();
      const refreshed = await refreshSpaceGrant(inferLabFetch(this.env), config.authOrigin, current);
      if (refreshed === "ended") return "ended" as const;
      if (this.ctx.storage.kv.get(CONN + id) !== undefined) {
        this.ctx.storage.kv.put(CONN + id, { ...record, sealed: await seal(config.key, refreshed, this.#bound(id)) });
      }
      return refreshed;
    })().finally(() => this.#refreshing.delete(id));
    this.#refreshing.set(id, next);
    return next;
  }

  async #signOut(record: SpaceRecord): Promise<boolean> {
    try {
      const config = this.#config();
      const grant = await unseal(config.key, record.sealed, this.#bound(record.connection.id));
      return await signOutSpace(inferLabFetch(this.env), config.authOrigin, grant.refreshToken);
    } catch {
      return false;
    }
  }

  /** The person every connection of this account runs as, or null before the first. */
  #person(): string | null {
    for (const [, record] of this.ctx.storage.kv.list<SpaceRecord>({ prefix: CONN })) return record.connection.principalId;
    return null;
  }

  /** What a record is sealed to: this account and its connection. */
  #bound(connectionId: string): string {
    return `${this.ctx.id.toString()}:${connectionId}`;
  }

  #config(): InferCrmConfig {
    const config = readConfig(this.env);
    if ("off" in config) throw new Error(`DISABLED: ${config.off}`);
    return config;
  }
}

export function summary(c: NamedConnection): ConnectionSummary {
  return {
    id: c.id, tenantId: c.tenantId, tenantSlug: c.tenantSlug, spaceId: c.spaceId, spaceSlug: c.spaceSlug,
    spaceName: c.spaceName, principalId: c.principalId,
  };
}

export { CrmDelegationUnavailable };
