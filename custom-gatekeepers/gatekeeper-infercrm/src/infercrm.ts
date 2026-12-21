// The InferCRM gatekeeper's Worker: vendor, account, verifier, and one facet per bound Space.
//
// It reaches a company's InferCRM the way inferops ADR 0052 specifies, never with a CRM key: the
// person connects an InferOps Space to this InferOS (an `infercrm` Space connection, picked on
// InferLab's Connected apps page), and every read runs on a five-minute delegation minted from that
// connection, which InferCRM checks with InferOps and runs as the person's own CRM account. The
// account is the person; it holds one connection per Space they connected.
//
// Every read is an observation titled by its CRM operation and record id, carrying no field value,
// and reads show only what the CRM holds. Every change is an action (writes.ts): proposed, approved
// in InferOS, then applied as the person; archiving is person-only. The private-only sharing
// strategy (A) applies: a CRM read under one person's own role is never shown to a collaborator.

import { DurableObject, RpcStub, RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
import { skipRpcValidation, validateRpc } from "capnweb-validate";
import { ActionJournal, applyActionOutcome, type TaggedAction } from "@gadgets/gatekeeper-kit/actions";
import { INVALID_LINK_HTML, connectHandoffPageHtml, errorPageHtml, htmlResponse } from "@gadgets/gatekeeper-kit/connect-pages";
import { createLogger } from "@gadgets/observability/logger";
import type {
  AccountDescription, ActionApplied, ActionApplyFailure, ActionKind, ApprovalQueue, Gatekeeper,
  GatekeeperCaptureScope, GatekeeperConnectCallback, GatekeeperConnectOptions, GatekeeperUser,
  GatekeeperUserVerifier, GitCache, ResourceConfiguratorFrame, ResourceDescription, SupportedResource,
  VendorDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import { inferLabFetch } from "@inferos/gatekeeper-inferlab-kit/edge";
import { CONNECT_PATH, SPACE_CONNECTION_CALLBACK, readConfig } from "./config";
import { InferCrmConnections, type ConnectionSummary } from "./connections";
import * as crm from "./crm-client";
import { DelegationRefused, InferCrmError, errorCode, type Crm } from "./crm-client";
import type {
  ActivityCreate, Company, CompanyChanges, CompanyCreate, CompanySummary, Contact, ContactChanges, ContactCreate,
  ContactSummary, CrmBrief, CrmCallOrigin, CrmCallResult, CrmChange, CrmContext, CrmEntity, CrmFact, CrmField, CrmPage, CrmPipeline,
  CrmSearch, CrmToolInfo, Deal, DealChanges, DealCreate, DealSearch, DealSummary, InferCrmSession,
} from "./types";
import { failureKind, proposals, writes, type CrmWrite, type WriteHost, type WriteKind, type WriteKinds } from "./writes";
import TYPES_CODE from "./types.txt";

export { InferCrmConnections };

const VENDOR_ID = "infercrm";

type LogFields = { vendorId: string; event: string; operation: string; code: string };
const logger = createLogger<LogFields>({ component: "gatekeeper.infercrm", vendorId: VENDOR_ID });

const ICON = {
  url: "data:image/svg+xml," + encodeURIComponent(
    "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 256 256' fill='currentColor'>" +
    "<circle cx='96' cy='96' r='40'/><circle cx='176' cy='112' r='32'/>" +
    "<path d='M24 216c0-44 32-72 72-72s72 28 72 72z'/><path d='M150 216c0-30-10-52-26-66 14-8 32-10 52-10 40 0 64 28 64 76z'/></svg>"),
};

/** The one resource kind: the CRM of one InferOps Space the account connected. */
export const CRM_RESOURCE: SupportedResource = {
  urlPattern: "infercrm://*/crm",
  title: "InferCRM",
  description: "Your company's CRM in one InferOps Space: companies, contacts, deals, fields and pipelines, " +
    "read as you with your own CRM role.",
  icon: ICON,
};

const SLUG = "[a-z0-9][a-z0-9-]{0,62}";
const CRM_URL = new RegExp(`^infercrm://(${SLUG})\\.(${SLUG})/crm$`);

/** The company and Space a resource URL names by slug. */
export function parseCrmUrl(url: string): { tenantSlug: string; spaceSlug: string } {
  const match = CRM_URL.exec(url);
  if (!match) throw new Error("Not an InferCRM URL: expected infercrm://<company>.<space>/crm.");
  return { tenantSlug: match[1]!, spaceSlug: match[2]! };
}

/** The resource URL of one connection's Space. */
export const crmUrl = (c: Pick<ConnectionSummary, "tenantSlug" | "spaceSlug">) => `infercrm://${c.tenantSlug}.${c.spaceSlug}/crm`;

const CONNECT_FIRST = "Connect this Space first: in Connections, choose \"Connect another Space\" on your InferCRM " +
  "account and pick it in InferLab.";

/** What the Workshop bakes into one binding when it mints it; the session never takes these. */
type BindingProps = ConnectionSummary & { accountId: string };

/** The props of one account, as the Workshop's stub for it carries them. */
type AccountProps = { accountId: string };

const connections = (exports: Cloudflare.Exports, accountId: string) => exports.InferCrmConnections.getByName(accountId);

/** Refuses with DISABLED when the deployment has the connection off, and answers its config otherwise. */
function configOrRefuse(env: Cloudflare.Env) {
  const config = readConfig(env);
  if ("off" in config) throw new InferCrmError("DISABLED", config.off);
  return config;
}

// ---------------------------------------------------------------------------
// HTTP: the two legs of a connect

const CONNECT_LEG = new RegExp(`${CONNECT_PATH}/([0-9a-f-]{36})/([0-9a-f]{64})$`);
const STATE = /^([0-9a-f-]{36})\.([0-9a-f]{64})$/;

export default {
  async fetch(request: Request, env: Cloudflare.Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (request.method !== "GET") return new Response("Not Found", { status: 404 });
    if ("off" in readConfig(env)) return htmlResponse(INVALID_LINK_HTML, 404);

    const leg = CONNECT_LEG.exec(url.pathname);
    if (leg) {
      const [, accountId, nonce] = leg;
      const target = await connections(ctx.exports, accountId!).begin(nonce!, accountId!);
      return target ? Response.redirect(target, 302) : htmlResponse(INVALID_LINK_HTML, 400);
    }

    if (url.pathname.endsWith(SPACE_CONNECTION_CALLBACK)) {
      const state = STATE.exec(url.searchParams.get("state") ?? "");
      const code = url.searchParams.get("code");
      if (!state || !code || code.length > 512) {
        const denied = url.searchParams.get("error") === "access_denied";
        return htmlResponse(denied
          ? errorPageHtml("Connection cancelled", "Nothing was connected. You can close this window.", true)
          : INVALID_LINK_HTML, 400);
      }
      const [, accountId, oauthNonce] = state;
      const account = ctx.exports.InferCrmAccount({ props: { accountId: accountId! } }) as unknown as Fetcher<GatekeeperUser>;
      const result = await connections(ctx.exports, accountId!).complete(oauthNonce!, code, account);
      if (!result) return htmlResponse(INVALID_LINK_HTML, 400);
      if ("error" in result) return htmlResponse(errorPageHtml("InferCRM wasn't connected", result.error, true), 400);
      return htmlResponse(connectHandoffPageHtml(result.handoff));
    }
    return new Response("Not Found", { status: 404 });
  },
};

// ---------------------------------------------------------------------------
// Vendor

@validateRpc()
export class GatekeeperVendor extends WorkerEntrypoint<Cloudflare.Env> {
  async describe(): Promise<VendorDescription> {
    return {
      displayName: "InferCRM",
      url: "https://inferlab.ai",
      logo: ICON,
      tagline: "Read your company's CRM, as you, in each InferOps Space you connect",
      description:
        "Gives Gadgets and agents your company's InferCRM in one InferOps Space at a time: search and read " +
        "companies, contacts and deals, and their fields and pipelines. Every read runs as you, with your own " +
        "CRM role at that moment, and is shown to you as an observation. You pick each Space in InferLab, and " +
        "a Space admin can end the connection there at any time.",
    };
  }

  /**
   * Starts a connect: a new account, and a single-use link to InferLab's Connected apps, where the
   * person picks the Space. The link is a bearer capability, so the flow ends on the kit's handoff
   * page and the Workshop redeems the account only for the browser that started it.
   */
  @skipRpcValidation()
  async connectAccount(callback: Fetcher<GatekeeperConnectCallback>, _options?: GatekeeperConnectOptions)
      : Promise<{ url: string }> {
    const config = configOrRefuse(this.env);
    const accountId = crypto.randomUUID();
    const nonce = await connections(this.ctx.exports, accountId).beginConnect("connect", callback);
    return { url: `${config.baseUrl}${CONNECT_PATH}/${accountId}/${nonce}` };
  }

  async getSupportedResources(_options?: { userId?: string }): Promise<SupportedResource[]> {
    return "off" in readConfig(this.env) ? [] : [CRM_RESOURCE];
  }

  async getTypeScriptTypes(): Promise<string> {
    return TYPES_CODE;
  }
}

// ---------------------------------------------------------------------------
// Account: the person, with one connection per Space

@validateRpc()
export class InferCrmAccount extends WorkerEntrypoint<Cloudflare.Env, AccountProps> implements GatekeeperUser {
  #connections() {
    return connections(this.ctx.exports, this.ctx.props.accountId);
  }

  async describe(): Promise<AccountDescription> {
    const spaces = await this.#connections().connections();
    const names = spaces.map(s => s.spaceName);
    return {
      displayName: names.length === 0 ? "InferCRM" : `InferCRM: ${names.join(", ")}`,
      avatar: ICON,
    };
  }

  /** One resource per connected Space, each with its own URL. */
  async getSupportedResources(): Promise<SupportedResource[]> {
    if ("off" in readConfig(this.env)) return [];
    return (await this.#connections().connections()).map(c => ({
      ...CRM_RESOURCE,
      urlPattern: crmUrl(c),
      title: `InferCRM: ${c.spaceName}`,
    }));
  }

  /**
   * Binds the CRM of one Space this account connected. Verified before anything is minted: a
   * delegation for the connection, and the CRM's own identity naming that company and Space, so a
   * binding never points at another instance. The verified scope is the capture scope.
   */
  @skipRpcValidation()
  async getGatekeeperClassFor(url: string): Promise<{
    class: DurableObjectClass<Gatekeeper<any>>;
    resource: SupportedResource;
    captureScope?: GatekeeperCaptureScope;
  }> {
    configOrRefuse(this.env);
    const { tenantSlug, spaceSlug } = parseCrmUrl(url);
    const connection = await this.#connections().connectionFor(tenantSlug, spaceSlug);
    if (!connection) throw new Error(CONNECT_FIRST);
    const who = await withDelegation(this.ctx.exports, this.env, this.ctx.props.accountId, connection.id, crm.identity);
    if (who.tenantId !== connection.tenantId || who.spaceId !== connection.spaceId) {
      throw new InferCrmError("UNAVAILABLE", "The CRM paired with this Space answered for another Space. Ask an admin " +
        "to check the Space's InferCRM connection in InferLab.");
    }
    const props: BindingProps = { ...connection, accountId: this.ctx.props.accountId };
    return {
      class: this.ctx.exports.InferCrmSpaceGatekeeper({ props }),
      resource: { ...CRM_RESOURCE, urlPattern: crmUrl(connection), title: `InferCRM: ${connection.spaceName}` },
      captureScope: { companyId: connection.tenantId, spaceId: connection.spaceId, principalId: connection.principalId },
    };
  }

  /** No picker: the account's own Spaces are offered as resources. */
  @skipRpcValidation()
  async startResourceConfigurator(_resourceUrlPattern: string): Promise<ResourceConfiguratorFrame> {
    throw new Error("InferCRM has no resource picker; choose one of your connected Spaces.");
  }

  /** Ends every Space connection in InferLab and forgets the account. */
  async revoke(): Promise<void> {
    await this.#connections().revoke();
  }

  /**
   * "Connect another Space": a single-use link to Connected apps. The Space it connects is staged,
   * and becomes live only when the Workshop commits it for the owner's browser.
   */
  async reconnect(): Promise<{ url: string }> {
    const config = configOrRefuse(this.env);
    const nonce = await this.#connections().beginConnect("add");
    return { url: `${config.baseUrl}${CONNECT_PATH}/${this.ctx.props.accountId}/${nonce}` };
  }

  async commitReconnect(stageId: string): Promise<void> {
    await this.#connections().commit(stageId);
  }

  async getAuthenticatedEmail(): Promise<string | null> {
    return null;
  }

  /** Resources are Spaces the person connects one at a time, not a grant to widen. */
  async ensureResources(_resourceUrlPatterns: string[]): Promise<{ url?: string }> {
    return {};
  }

  @skipRpcValidation()
  async getVerifier(): Promise<Fetcher<GatekeeperUserVerifier>> {
    return this.ctx.exports.InferCrmVerifier({ props: this.ctx.props });
  }
}

/** Never consulted: strategy A admits no observer. The overseer still mints it. */
@validateRpc()
export class InferCrmVerifier extends WorkerEntrypoint<Cloudflare.Env, AccountProps> implements GatekeeperUserVerifier {}

/**
 * Runs one CRM call with a delegation for `connectionId`: a refused delegation is dropped and the
 * call made once more with a fresh one. An ended connection is UNAUTHORIZED; a Space whose CRM was
 * unpaired is UNAVAILABLE.
 */
async function withDelegation<T>(exports: Cloudflare.Exports, env: Cloudflare.Env, accountId: string,
                                 connectionId: string, run: (crm: Crm) => Promise<T>): Promise<T> {
  configOrRefuse(env);
  const store = connections(exports, accountId);
  const fetcher = inferLabFetch(env);
  for (let attempt = 0; ; attempt++) {
    let outcome;
    try {
      outcome = await store.delegation(connectionId);
    } catch (error) {
      if (errorCode(error) === "DISABLED") throw error;
      throw new InferCrmError("UNAVAILABLE", "InferLab didn't answer. Try again later.");
    }
    if (outcome.kind === "ended") {
      throw new InferCrmError("UNAUTHORIZED", "This Space's InferCRM connection has ended; connect it again in Connections.");
    }
    if (outcome.kind === "crm_not_connected") {
      throw new InferCrmError("UNAVAILABLE", "This Space has no InferCRM connected now.");
    }
    try {
      return await run({ fetcher, delegation: outcome.delegation });
    } catch (error) {
      if (!(error instanceof DelegationRefused)) throw error;
      await store.dropDelegation(connectionId);
      if (attempt > 0) throw new InferCrmError("UNAUTHORIZED", "InferCRM refused this connection; connect the Space again.");
    }
  }
}

// ---------------------------------------------------------------------------
// The Space facet (one per binding, a facet of the overseer)

/** How many decided changes' outcomes `getActionResult` keeps, newest first. */
const KEPT_RESULTS = 1000;
const WAITING = "Waiting for approval in InferOS. Read its outcome with getActionResult(actionId).";

@validateRpc()
export class InferCrmSpaceGatekeeper extends DurableObject<Cloudflare.Env, BindingProps> implements Gatekeeper<InferCrmSession> {
  readonly #journal = new ActionJournal<TaggedAction<WriteKinds>>(this.ctx.storage.kv, { namespace: "changes" });

  // One host per journal: the action set refuses to be rebound to a different one.
  readonly #host: WriteHost = {
    send: (request, key) => withDelegation(this.ctx.exports, this.env, this.ctx.props.accountId, this.ctx.props.id,
      c => crm.send(c, request, key)),
    idempotencyKey: actionId => `${this.#bindingId()}:${actionId}`,
    applied: (actionId, result) => this.#keep(actionId, { status: "ok", result }),
    rejected: actionId => this.#keep(actionId, { status: "rejected", message: "A person rejected this change." }),
  };

  /** A random id for this binding, so two bindings of one person never share an idempotency key. */
  #bindingId(): string {
    let id = this.ctx.storage.kv.get<string>("binding-id");
    if (!id) this.ctx.storage.kv.put("binding-id", id = crypto.randomUUID());
    return id;
  }

  #changes() {
    return writes.bind(this.#journal, this.#host);
  }

  /** Keeps a decided change's outcome, forgetting the one `KEPT_RESULTS` older. */
  #keep(actionId: number, result: CrmCallResult): void {
    this.ctx.storage.kv.put(`result:${actionId}`, result);
    this.ctx.storage.kv.delete(`result:${actionId - KEPT_RESULTS}`);
  }

  /** Where a change stands now. */
  #result(actionId: number): CrmCallResult {
    if (!Number.isInteger(actionId) || actionId < 1) {
      return { status: "failed", code: "INVALID_REQUEST", message: "INVALID_REQUEST: That isn't a change's id." };
    }
    const kept = this.ctx.storage.kv.get<CrmCallResult>(`result:${actionId}`);
    if (kept) return kept;
    const record = this.#journal.get(actionId);
    if (record?.state === "failed") {
      return { status: "failed", code: errorCode(new Error(record.error)) ?? "UNAVAILABLE", message: record.error };
    }
    if (record) return { status: "pending", actionId, message: WAITING };
    if (this.#journal.wasApplied(actionId)) return { status: "ok", result: {} };
    return { status: "failed", code: "NOT_FOUND", message: "NOT_FOUND: No such InferCRM change, or one decided long ago." };
  }

  async describe(): Promise<ResourceDescription> {
    const { spaceName } = this.ctx.props;
    return {
      url: crmUrl(this.ctx.props),
      title: `InferCRM: ${spaceName}`,
      snippet: `Your company's CRM in the ${spaceName} Space: search and read companies, contacts and deals, ` +
        "and propose changes to them for approval.",
      suggestedBindingName: "INFERCRM",
      tsType: "InferCrmSession",
    };
  }

  async getTypeScriptTypes(): Promise<string> {
    return TYPES_CODE;
  }

  /** Every kind but archiving, which only a person approves. */
  async getAutoApprovableActions(): Promise<ActionKind[]> {
    return this.#changes().autoApprovableKinds();
  }

  async startSession(approvalQueue: RpcStub<ApprovalQueue>): Promise<InferCrmSession> {
    const { accountId, id } = this.ctx.props;
    const queue = approvalQueue.dup();
    return new CrmSessionImpl(this.ctx.props, queue,
      run => withDelegation(this.ctx.exports, this.env, accountId, id, run),
      {
        submit: (kind, write) => this.#changes().submit(queue, kind, write),
        result: actionId => this.#result(actionId),
      });
  }

  /** Strategy A: a CRM read under one person's role is never shared. */
  async addObserver(_id: string, _user: Fetcher<GatekeeperUserVerifier>): Promise<void> {
    throw new Error("InferCRM reads are private to the person who connected the Space, so this workspace " +
      "can't be shared while it holds them.");
  }

  async removeObserver(_id: string): Promise<void> {}

  /**
   * Applies once: the journal answers a repeated apply of an applied change as a no-op, and the CRM
   * answers a repeated send by its idempotency key. A terminal failure reaches the overseer with the
   * kind of reason it was; any other error is rethrown and stays retryable.
   */
  async applyAction(actionId: number, _cache: RpcStub<GitCache>): Promise<void | { failed: ActionApplyFailure } | ActionApplied> {
    const outcome = await applyActionOutcome(async () => {
      await this.#changes().apply(actionId);
      const kept = this.ctx.storage.kv.get<CrmCallResult>(`result:${actionId}`);
      const created = kept?.status === "ok" ? (kept.result as { id?: string }).id : undefined;
      return created ? { id: created } : undefined;
    });
    if (outcome && "failed" in outcome) {
      return { failed: { ...outcome.failed, kind: failureKind(errorCode(new Error(outcome.failed.message))) } };
    }
    return outcome;
  }

  async rejectAction(actionId: number): Promise<void> {
    await this.#changes().reject(actionId);
  }

  /** Submitted as not revertible. */
  async revertAction(_actionId: number): Promise<void | { message?: string; canRetry?: boolean; restart?: boolean }> {
    return { message: "InferCRM changes aren't undone automatically; propose the change that undoes it.", canRetry: false };
  }
}

// ---------------------------------------------------------------------------
// Session: what the agent holds

/** One generic tool: a CRM operation id, its input schema, and the session method it runs. */
/** How capnweb-validate begins the message of an input its types refuse. */
const CHECKED = "capnweb-validate:";

type Tool = { info: CrmToolInfo; run(session: InferCrmSession, input: Record<string, unknown>): Promise<unknown> };

const SEARCH_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    text: { type: "string", maxLength: 500 },
    fields: { type: "object", additionalProperties: { type: "array", items: { type: "string" } } },
    ownerIds: { type: "array", items: { type: "string" } },
    archived: { type: "boolean" },
    page: { type: "integer", minimum: 1 },
    pageSize: { type: "integer", minimum: 1, maximum: 100 },
  },
} as const;
const ID_SCHEMA = { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string" } } } as const;
const EMPTY_SCHEMA = { type: "object", additionalProperties: false, properties: {} } as const;

const read = (name: string, description: string, inputSchema: unknown,
              run: Tool["run"]): [string, Tool] => [name, { info: { name, description, inputSchema, readOnlyHint: true }, run }];
const change = (name: string, description: string, inputSchema: unknown,
                run: (session: InferCrmSession, input: Record<string, unknown>) => Promise<CrmChange>): [string, Tool] =>
  [name, { info: { name, description, inputSchema, readOnlyHint: false }, run }];

const TEXT = { type: "string", maxLength: 10000 } as const;
const ID = { type: "string", maxLength: 64 } as const;
const ID_OR_NULL = { type: ["string", "null"], maxLength: 64 } as const;
const DAY_OR_NULL = { type: ["string", "null"], pattern: "^\\d{4}-\\d{2}-\\d{2}$" } as const;
const MONEY = {
  type: ["object", "null"], additionalProperties: false, required: ["cents", "currency"],
  properties: { cents: { type: "integer", minimum: 0 }, currency: { type: "string", pattern: "^[A-Z]{3}$" } },
} as const;
const FIELD_VALUES = {
  type: "object", maxProperties: 50, additionalProperties: { type: ["string", "number", "boolean", "null"] },
} as const;
const REVISION = { type: "string", description: "The record's revision from its read." } as const;
const object = (properties: Record<string, unknown>, required: string[] = []) =>
  ({ type: "object", additionalProperties: false, required, properties }) as const;
const update = (changes: Record<string, unknown>) =>
  object({ id: ID, changes: object(changes), expectedRevision: REVISION }, ["id", "changes"]);

const COMPANY_VALUES = {
  name: TEXT, domain: TEXT, website: TEXT, description: TEXT, industry: TEXT, phone: TEXT, email: TEXT, linkedinUrl: TEXT,
  city: TEXT, region: TEXT, country: TEXT, ownerId: ID_OR_NULL, fields: FIELD_VALUES,
};
const CONTACT_VALUES = {
  firstName: TEXT, lastName: TEXT, email: TEXT, phone: TEXT, title: TEXT, linkedinUrl: TEXT, twitterUrl: TEXT,
  githubUrl: TEXT, companyId: ID_OR_NULL, ownerId: ID_OR_NULL, fields: FIELD_VALUES,
};
const DEAL_VALUES = {
  name: TEXT, description: { type: ["string", "null"], maxLength: 10000 }, companyId: ID, ownerId: ID, amount: MONEY,
  expectedCloseDate: DAY_OR_NULL, fields: FIELD_VALUES,
};

const ID_OF = (i: Record<string, unknown>) => i.id as string;
const withoutId = ({ id: _id, ...rest }: Record<string, unknown>) => rest;

const BRIEF_TEXT = { type: "string", minLength: 1, maxLength: 500 } as const;
const URL_SCHEMA = { type: "string", format: "uri", maxLength: 2000 } as const;
const EVIDENCE = {
  type: "array", minItems: 1, maxItems: 20,
  items: object({
    kind: { enum: [
      "profile.email-match", "linkedin.employer-and-name", "crm.thread-reply", "crm.signature-block",
      "github.account-identity", "crm.meeting-attendance", "web.cited-claim", "handle.name-form",
      "search.cites-profile", "employer-only", "contradiction",
    ] },
    detail: { type: "string", minLength: 1, maxLength: 500 },
    sourceUrl: URL_SCHEMA,
  }, ["kind", "detail"]),
} as const;

/** The tools, named by InferCRM's REST operation ids (its tRPC procedure paths) so evidence joins on them. */
export const TOOLS: ReadonlyMap<string, Tool> = new Map([
  read("workspace.identity", "Who you are in this CRM, and which Space it belongs to.", EMPTY_SCHEMA, s => s.getContext()),
  read("companies.list", "Search companies, a page at a time.", SEARCH_SCHEMA, (s, i) => s.searchCompanies(i)),
  read("companies.byId", "One company with its contacts and open deals.", ID_SCHEMA, (s, i) => s.getCompany(i.id as string)),
  read("contacts.list", "Search contacts, a page at a time.", {
    ...SEARCH_SCHEMA, properties: { ...SEARCH_SCHEMA.properties, companyIds: { type: "array", items: { type: "string" } } },
  }, (s, i) => s.searchContacts(i)),
  read("contacts.byId", "One contact with their company and deals.", ID_SCHEMA, (s, i) => s.getContact(i.id as string)),
  read("deals.list", "Search deals, a page at a time.", {
    ...SEARCH_SCHEMA,
    properties: {
      ...SEARCH_SCHEMA.properties,
      companyIds: { type: "array", items: { type: "string" }, maxItems: 50 },
      status: { enum: ["open", "closed", "all"] },
      stageIds: { type: "array", items: { type: "string" } },
      createdFrom: { type: "string", format: "date-time" },
      createdTo: { type: "string", format: "date-time" },
    },
  }, (s, i) => s.searchDeals(i)),
  read("deals.byId", "One deal with its company and contacts.", ID_SCHEMA, (s, i) => s.getDeal(i.id as string)),
  read("fields.list", "The custom fields records carry.", {
    type: "object", additionalProperties: false, properties: { entity: { enum: ["company", "contact", "deal"] } },
  }, (s, i) => s.listFields(i.entity as CrmEntity | undefined)),
  read("pipelines.list", "The deal pipelines and their stages, in order.", EMPTY_SCHEMA, s => s.listPipelines()),

  change("companies.create", "Propose a new company.", object({
    name: TEXT, domain: TEXT, description: TEXT, city: TEXT, ownerId: ID_OR_NULL,
  }, ["name"]), (s, i) => s.createCompany(i as CompanyCreate)),
  change("companies.update", "Propose changes to a company.", update(COMPANY_VALUES),
    (s, i) => s.updateCompany(ID_OF(i), i.changes as CompanyChanges, i.expectedRevision as string | undefined)),
  change("companies.archive", "Propose archiving a company. Only a person can approve it.", ID_SCHEMA,
    (s, i) => s.archiveCompany(ID_OF(i))),
  change("contacts.create", "Propose a new contact.", object({
    firstName: TEXT, lastName: TEXT, email: TEXT, phone: TEXT, title: TEXT, companyId: ID_OR_NULL, ownerId: ID_OR_NULL,
  }, ["firstName"]), (s, i) => s.createContact(i as ContactCreate)),
  change("contacts.update", "Propose changes to a contact.", update(CONTACT_VALUES),
    (s, i) => s.updateContact(ID_OF(i), i.changes as ContactChanges, i.expectedRevision as string | undefined)),
  change("contacts.archive", "Propose archiving a contact. Only a person can approve it.", ID_SCHEMA,
    (s, i) => s.archiveContact(ID_OF(i))),
  change("deals.create", "Propose a new deal.", object({
    name: TEXT, companyId: ID, ownerId: ID, stageId: ID, amount: MONEY, expectedCloseDate: DAY_OR_NULL,
  }, ["name", "companyId", "ownerId"]), (s, i) => s.createDeal(i as DealCreate)),
  change("deals.update", "Propose changes to a deal.", update(DEAL_VALUES),
    (s, i) => s.updateDeal(ID_OF(i), i.changes as DealChanges, i.expectedRevision as string | undefined)),
  change("deals.setStage", "Propose moving a deal to another stage.", object({
    id: ID, stageId: ID, closedReason: TEXT, expectedRevision: REVISION,
  }, ["id", "stageId"]), (s, i) => s.moveDealToStage(ID_OF(i), i.stageId as string, i.closedReason as string | undefined,
    i.expectedRevision as string | undefined)),
  change("deals.archive", "Propose archiving a deal. Only a person can approve it.", ID_SCHEMA,
    (s, i) => s.archiveDeal(ID_OF(i))),
  change("contacts.recordFact", "Propose a value found about a contact, with its evidence. InferCRM's evidence " +
    "rules decide whether it applies, stays a proposal for a rep, or isn't kept; the result says which.", object({
    id: ID,
    field: { enum: ["name", "title", "linkedinUrl", "twitterUrl", "githubUrl", "employer", "seniority", "function",
      "location", "tenure"] },
    value: { type: "string", minLength: 1, maxLength: 2000 },
    evidence: EVIDENCE,
    method: { type: "string", minLength: 1, maxLength: 100 },
    sourceUrl: URL_SCHEMA,
  }, ["id", "field", "value", "evidence", "method"]),
  (s, i) => s.recordFact(ID_OF(i), withoutId(i) as CrmFact)),
  change("contacts.writeBrief", "Propose a contact's sourced brief, replacing the last one.", object({
    id: ID,
    narrative: { type: "string", minLength: 1, maxLength: 4000 },
    sections: object({
      currentRole: BRIEF_TEXT, tenure: BRIEF_TEXT, previousRoles: { type: "array", maxItems: 20, items: BRIEF_TEXT },
      seniority: BRIEF_TEXT, function: BRIEF_TEXT, location: BRIEF_TEXT,
    }),
    evidence: EVIDENCE,
    sourceUrl: URL_SCHEMA,
  }, ["id", "narrative", "sections", "evidence"]),
  (s, i) => s.writeBrief(ID_OF(i), withoutId(i) as CrmBrief)),
  change("contacts.jobChange", "Propose raising the employer change already on a contact's facts, optionally " +
    "moving them to a company. Only a person can approve it.", object({ id: ID, moveToCompanyId: ID }, ["id"]),
  (s, i) => s.recordJobChange(ID_OF(i), i.moveToCompanyId as string | undefined)),
  change("activities.create", "Propose a note, or a task, on a company, contact or deal.", object({
    kind: { enum: ["NOTE", "TASK"] }, subject: TEXT, body: TEXT, dueAt: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
    about: object({ entity: { enum: ["company", "contact", "deal"] }, id: ID }, ["entity", "id"]),
  }, ["kind", "about"]), (s, i) => s.createActivity(i as ActivityCreate)),
]);

type Run = <T>(call: (crm: Crm) => Promise<T>) => Promise<T>;

/** What a session reaches of its binding's changes. */
type Changes = { submit(kind: WriteKind, write: CrmWrite): Promise<number>; result(actionId: number): CrmCallResult };

@validateRpc()
class CrmSessionImpl extends RpcTarget implements InferCrmSession {
  readonly #props: BindingProps;
  readonly #queue: RpcStub<ApprovalQueue>;
  readonly #run: Run;
  readonly #changes: Changes;
  /** The outside client a tool call relayed, for that call's observations; see `#relaying`. */
  readonly #origin: CrmCallOrigin | undefined;

  constructor(props: BindingProps, queue: RpcStub<ApprovalQueue>, run: Run, changes: Changes, origin?: CrmCallOrigin) {
    super();
    this.#props = props;
    this.#queue = queue;
    this.#run = run;
    this.#changes = changes;
    this.#origin = origin;
  }

  [Symbol.dispose]() {
    this.#queue[Symbol.dispose]();
  }

  /**
   * This session for one tool call whose observations carry `origin`. It shares the queue and owns
   * nothing, so it is never disposed: a call's view, not a session of its own.
   */
  #relaying(origin: CrmCallOrigin): CrmSessionImpl {
    return new CrmSessionImpl(this.#props, this.#queue, this.#run, this.#changes, origin);
  }

  /**
   * One read and its observation. The observation names the CRM operation and, for a record, its
   * id, and says how much came back; never a field value or a query.
   */
  async #observe<T>(operation: string, recordId: string | null, call: (crm: Crm) => Promise<T>,
                    describe: (result: T) => string): Promise<T> {
    let result: T;
    try {
      result = await this.#run(call);
    } catch (error) {
      const code = errorCode(error);
      if (code !== "NOT_FOUND" && code !== "INVALID_REQUEST") {
        logger.warn("crm read failed", { event: "crm.read.failed", operation, code: code ?? "UNEXPECTED" });
      }
      if (code) throw error;
      throw new InferCrmError("UNAVAILABLE", "InferCRM failed unexpectedly.");
    }
    await this.#queue.authorizeObservation({
      title: `InferCRM ${operation}${recordId ? ` ${recordId}` : ""}`,
      description: `${describe(result)} In the ${this.#props.spaceName} Space.`,
      ...(this.#origin ? { origin: this.#origin } : {}),
    });
    return result;
  }

  async getContext(): Promise<CrmContext> {
    return this.#observe("workspace.identity", null, crm.context, c => `Read your CRM role (${c.role}).`);
  }

  async searchCompanies(query?: CrmSearch): Promise<CrmPage<CompanySummary>> {
    return this.#observe("companies.list", null, c => crm.searchCompanies(c, query), listed("companies"));
  }

  async getCompany(id: string): Promise<Company> {
    return this.#observe("companies.byId", id, c => crm.getCompany(c, id),
      r => `Read company ${r.id} with ${r.contacts.length} contacts and ${r.deals.length} open deals.`);
  }

  async searchContacts(query?: CrmSearch & { companyIds?: string[] }): Promise<CrmPage<ContactSummary>> {
    return this.#observe("contacts.list", null, c => crm.searchContacts(c, query), listed("contacts"));
  }

  async getContact(id: string): Promise<Contact> {
    return this.#observe("contacts.byId", id, c => crm.getContact(c, id), r => `Read contact ${r.id} with ${r.deals.length} deals.`);
  }

  async searchDeals(query?: DealSearch): Promise<CrmPage<DealSummary>> {
    return this.#observe("deals.list", null, c => crm.searchDeals(c, query), listed("deals"));
  }

  async getDeal(id: string): Promise<Deal> {
    return this.#observe("deals.byId", id, c => crm.getDeal(c, id), r => `Read deal ${r.id} with ${r.contacts.length} contacts.`);
  }

  async listFields(entity?: CrmEntity): Promise<CrmField[]> {
    return this.#observe("fields.list", null, c => crm.listFields(c, entity), r => `Listed ${r.length} custom fields.`);
  }

  async listPipelines(): Promise<CrmPipeline[]> {
    return this.#observe("pipelines.list", null, crm.listPipelines, r => `Listed ${r.length} pipelines.`);
  }

  /** Checks a change into its request and proposes it; nothing reaches the CRM until it is approved. */
  async #propose(kind: WriteKind, build: () => CrmWrite): Promise<CrmChange> {
    const write = build();
    return { actionId: await this.#changes.submit(kind, write), message: WAITING };
  }

  async createCompany(input: CompanyCreate): Promise<CrmChange> {
    return this.#propose("companyCreate", () => proposals.companyCreate(input));
  }

  async updateCompany(id: string, changes: CompanyChanges, expectedRevision?: string): Promise<CrmChange> {
    return this.#propose("companyUpdate", () => proposals.companyUpdate(id, changes, expectedRevision));
  }

  async archiveCompany(id: string): Promise<CrmChange> {
    return this.#propose("companyArchive", () => proposals.archive("company", id));
  }

  async createContact(input: ContactCreate): Promise<CrmChange> {
    return this.#propose("contactCreate", () => proposals.contactCreate(input));
  }

  async updateContact(id: string, changes: ContactChanges, expectedRevision?: string): Promise<CrmChange> {
    return this.#propose("contactUpdate", () => proposals.contactUpdate(id, changes, expectedRevision));
  }

  async archiveContact(id: string): Promise<CrmChange> {
    return this.#propose("contactArchive", () => proposals.archive("contact", id));
  }

  async createDeal(input: DealCreate): Promise<CrmChange> {
    return this.#propose("dealCreate", () => proposals.dealCreate(input));
  }

  async updateDeal(id: string, changes: DealChanges, expectedRevision?: string): Promise<CrmChange> {
    return this.#propose("dealUpdate", () => proposals.dealUpdate(id, changes, expectedRevision));
  }

  async moveDealToStage(id: string, stageId: string, closedReason?: string, expectedRevision?: string): Promise<CrmChange> {
    return this.#propose("dealStage", () => proposals.dealStage(id, stageId, closedReason, expectedRevision));
  }

  async archiveDeal(id: string): Promise<CrmChange> {
    return this.#propose("dealArchive", () => proposals.archive("deal", id));
  }

  async recordFact(contactId: string, fact: CrmFact): Promise<CrmChange> {
    return this.#propose("contactFact", () => proposals.contactFact(contactId, fact));
  }

  async writeBrief(contactId: string, brief: CrmBrief): Promise<CrmChange> {
    return this.#propose("contactBrief", () => proposals.contactBrief(contactId, brief));
  }

  async recordJobChange(contactId: string, moveToCompanyId?: string): Promise<CrmChange> {
    return this.#propose("contactJobChange", () => proposals.contactJobChange(contactId, moveToCompanyId));
  }

  async createActivity(input: ActivityCreate): Promise<CrmChange> {
    return this.#propose("activityCreate", () => proposals.activityCreate(input));
  }

  async listTools(): Promise<CrmToolInfo[]> {
    return [...TOOLS.values()].map(t => t.info);
  }

  @skipRpcValidation()
  async callTool(name: string, input: unknown, origin?: CrmCallOrigin): Promise<CrmCallResult> {
    const tool = typeof name === "string" ? TOOLS.get(name) : undefined;
    if (!tool) return { status: "failed", code: "INVALID_REQUEST", message: "INVALID_REQUEST: No such InferCRM tool." };
    if (input !== undefined && (typeof input !== "object" || input === null || Array.isArray(input))) {
      return { status: "failed", code: "INVALID_REQUEST", message: "INVALID_REQUEST: A tool's input is an object." };
    }
    try {
      const result = await tool.run(origin ? this.#relaying(origin) : this, (input ?? {}) as Record<string, unknown>);
      if (tool.info.readOnlyHint) return { status: "ok", result };
      const proposed = result as CrmChange;
      return { status: "pending", actionId: proposed.actionId, message: proposed.message };
    } catch (error) {
      // A tool's input reaches the session method it names, whose RPC types check it first.
      if (error instanceof TypeError && error.message.startsWith(CHECKED)) {
        return { status: "failed", code: "INVALID_REQUEST", message: `INVALID_REQUEST: ${error.message.slice(CHECKED.length).trim()}` };
      }
      const code = errorCode(error);
      if (!code) throw error;
      return { status: "failed", code, message: (error as Error).message };
    }
  }

  async getActionResult(actionId: number): Promise<CrmCallResult> {
    return this.#changes.result(actionId);
  }
}

const listed = (what: string) => (page: CrmPage<unknown>) =>
  `Listed ${page.rows.length} of ${page.total} matching ${what} (page ${page.page}).`;
