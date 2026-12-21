/**
 * Your company's CRM, as you see it in one InferOps Space. Every call runs as you, with your own CRM
 * role and permissions at the moment of the call: a record you can't read is answered exactly like
 * an unknown id.
 */
export interface InferCrmSession {
  /** Who you are in this CRM, and which Space it belongs to. */
  getContext(): Promise<CrmContext>;

  /** Companies matching `query`, a page at a time. */
  searchCompanies(query?: CrmSearch): Promise<CrmPage<CompanySummary>>;
  /** One company with its contacts and open deals. Throws `NOT_FOUND` for an id you can't read. */
  getCompany(id: string): Promise<Company>;

  /** Contacts matching `query`, a page at a time. */
  searchContacts(query?: CrmSearch & { companyIds?: string[] }): Promise<CrmPage<ContactSummary>>;
  /** One contact with their company and deals. Throws `NOT_FOUND` for an id you can't read. */
  getContact(id: string): Promise<Contact>;

  /** Deals matching `query`, a page at a time. */
  searchDeals(query?: DealSearch): Promise<CrmPage<DealSummary>>;
  /** One deal with its company and contacts. Throws `NOT_FOUND` for an id you can't read. */
  getDeal(id: string): Promise<Deal>;

  /** The custom fields records carry, optionally for one kind of record. Archived fields are left out. */
  listFields(entity?: CrmEntity): Promise<CrmField[]>;
  /** The deal pipelines and their stages, in order. */
  listPipelines(): Promise<CrmPipeline[]>;

  // ── Changes ──────────────────────────────────────────────────────────────────────────────
  // Each change is proposed, not made: it waits for approval in InferOS and is then applied as you,
  // with your own CRM role at that moment. A read never shows a change that is waiting or was
  // refused; it shows one once it has been applied. Read the outcome with `getActionResult`.
  // Pass `expectedRevision` (a record's `revision` from its read) so a record changed since you read
  // it is never overwritten: the change then fails with `CONFLICT`.

  createCompany(input: CompanyCreate): Promise<CrmChange>;
  updateCompany(id: string, changes: CompanyChanges, expectedRevision?: string): Promise<CrmChange>;
  /** Only a person can approve this: never a rule. */
  archiveCompany(id: string): Promise<CrmChange>;

  createContact(input: ContactCreate): Promise<CrmChange>;
  updateContact(id: string, changes: ContactChanges, expectedRevision?: string): Promise<CrmChange>;
  /** Only a person can approve this: never a rule. */
  archiveContact(id: string): Promise<CrmChange>;

  createDeal(input: DealCreate): Promise<CrmChange>;
  updateDeal(id: string, changes: DealChanges, expectedRevision?: string): Promise<CrmChange>;
  /** Moves a deal to a stage of its pipeline; `closedReason` for a won or lost stage. */
  moveDealToStage(id: string, stageId: string, closedReason?: string, expectedRevision?: string): Promise<CrmChange>;
  /** Only a person can approve this: never a rule. */
  archiveDeal(id: string): Promise<CrmChange>;

  /** Logs a note, or adds a task, on a company, contact or deal. */
  createActivity(input: ActivityCreate): Promise<CrmChange>;

  // ── Found values ─────────────────────────────────────────────────────────────────────────
  // What research finds about a contact goes through InferCRM's own evidence rules, never a plain
  // update: a value below the evidence floor is not kept, a value a person entered is never
  // overridden, VERIFIED evidence (or an empty field) applies, and anything else is kept as a
  // proposal for a rep. So an applied change can still have changed nothing: its result says what
  // InferCRM decided, and `applied: false` is a normal outcome, not a failure.

  /** Records a value found about a contact. Its result is a `CrmFactOutcome`. */
  recordFact(contactId: string, fact: CrmFact): Promise<CrmChange>;
  /** Writes a contact's sourced brief, replacing the last one. Its result is a `CrmBriefOutcome`. */
  writeBrief(contactId: string, brief: CrmBrief): Promise<CrmChange>;
  /**
   * Raises the employer change already on a contact's facts: a note on their timeline, and a move
   * to `moveToCompanyId` when it names a company. Its result is a `CrmJobChangeOutcome`.
   * Only a person can approve this: never a rule.
   */
  recordJobChange(contactId: string, moveToCompanyId?: string): Promise<CrmChange>;

  /**
   * The same operations as generic tools, one per method above, named by the CRM's operation id
   * (for example `contacts.byId`). For a caller that works from a tool list rather than these types.
   */
  listTools(): Promise<CrmToolInfo[]>;
  /**
   * Calls one tool from `listTools()` with its JSON input. A read answers `ok` with its result.
   * `origin` is an outside client's own run and tool-call ids (inferAgent's, through its bridge
   * Gadget): a read's observation carries them, so InferEval joins it to the client's run. Labels
   * only, never authority.
   */
  callTool(name: string, input: unknown, origin?: CrmCallOrigin): Promise<CrmCallResult>;
  /**
   * The current outcome of a change: `pending` while it waits, `ok` once applied (a created record's
   * `{ id }`, or what InferCRM decided about a found value, as its result), `rejected` once a person
   * refused it, `failed` with a code otherwise.
   */
  getActionResult(actionId: number): Promise<CrmCallResult>;
}

/** An outside client's run and tool-call ids, relayed into a read's observation. */
export type CrmCallOrigin = { runId: string; callId: string };

/** A proposed change: read its outcome with `getActionResult(actionId)`. */
export type CrmChange = { actionId: number; message: string };

/** A custom field value to write, by field key; `null` clears it. */
export type CrmFieldValues = Record<string, CrmFieldValue>;

export type CompanyCreate = {
  name: string;
  domain?: string;
  description?: string;
  city?: string;
  ownerId?: string | null;
};

/** Only the values named change; an empty string clears a text value. */
export type CompanyChanges = {
  name?: string;
  domain?: string;
  website?: string;
  description?: string;
  industry?: string;
  phone?: string;
  email?: string;
  linkedinUrl?: string;
  city?: string;
  region?: string;
  country?: string;
  ownerId?: string | null;
  fields?: CrmFieldValues;
};

export type ContactCreate = {
  firstName: string;
  lastName?: string;
  email?: string;
  phone?: string;
  title?: string;
  companyId?: string | null;
  ownerId?: string | null;
};

/** Only the values named change; an empty string clears a text value. */
export type ContactChanges = {
  firstName?: string;
  lastName?: string;
  email?: string;
  phone?: string;
  title?: string;
  linkedinUrl?: string;
  twitterUrl?: string;
  githubUrl?: string;
  companyId?: string | null;
  ownerId?: string | null;
  fields?: CrmFieldValues;
};

export type DealCreate = {
  name: string;
  companyId: string;
  ownerId: string;
  /** A stage of the default pipeline when absent. */
  stageId?: string;
  amount?: CrmMoney | null;
  /** `YYYY-MM-DD`. */
  expectedCloseDate?: string | null;
};

/** Only the values named change. */
export type DealChanges = {
  name?: string;
  description?: string | null;
  companyId?: string;
  ownerId?: string;
  amount?: CrmMoney | null;
  /** `YYYY-MM-DD`. */
  expectedCloseDate?: string | null;
  fields?: CrmFieldValues;
};

export type ActivityCreate = {
  kind: "NOTE" | "TASK";
  /** Required for a task: the thing to do. */
  subject?: string;
  body?: string;
  /** A task's due day, `YYYY-MM-DD`. */
  dueAt?: string;
  about: { entity: CrmEntity; id: string };
};

/** A kind of CRM record. */
export type CrmEntity = "company" | "contact" | "deal";

/** A contact field research can fill. `employer`, `location` and `tenure` are kept as facts only. */
export type CrmFactField =
  | "name" | "title" | "linkedinUrl" | "twitterUrl" | "githubUrl" | "employer" | "seniority" | "function"
  | "location" | "tenure";

/**
 * Why a value is believed, strongest first. The CRM weighs each kind; `contradiction` caps the score.
 * Primary kinds (the first six) are needed for VERIFIED.
 */
export type CrmEvidenceKind =
  | "profile.email-match" | "linkedin.employer-and-name" | "crm.thread-reply" | "crm.signature-block"
  | "github.account-identity" | "crm.meeting-attendance" | "web.cited-claim" | "handle.name-form"
  | "search.cites-profile" | "employer-only" | "contradiction";

/** One piece of evidence: what was seen, at most 500 characters, and where. */
export type CrmEvidence = { kind: CrmEvidenceKind; detail: string; sourceUrl?: string };

export type CrmFact = {
  field: CrmFactField;
  /** At most 2,000 characters. */
  value: string;
  /** 1 to 20 items. */
  evidence: CrmEvidence[];
  /** How it was found, such as `web-search`: at most 100 characters. */
  method: string;
  sourceUrl?: string;
};

export type CrmBrief = {
  /** At most 4,000 characters. */
  narrative: string;
  /** Each at most 500 characters; at most 20 previous roles. */
  sections: {
    currentRole?: string; tenure?: string; previousRoles?: string[]; seniority?: string; function?: string;
    location?: string;
  };
  /** 1 to 20 items. */
  evidence: CrmEvidence[];
  sourceUrl?: string;
};

/** What InferCRM decided about a found value. `reason` says why when it wasn't applied. */
export type CrmFactOutcome = {
  stored: boolean;
  applied: boolean;
  score: number;
  band: "VERIFIED" | "PROBABLE" | "POSSIBLE" | null;
  rationale: string;
  reason: string | null;
};

export type CrmBriefOutcome = { written: boolean; score: number; reason: string | null };

export type CrmJobChangeOutcome =
  | { raised: false; reason: string }
  | { raised: true; from: string; to: string; noteId: string; moved: boolean };

export type CrmContext = {
  /** Your role in this CRM. */
  role: "owner" | "admin" | "member" | "viewer";
  /** The InferOps company and Space this CRM belongs to. */
  tenantId: string;
  spaceId: string;
};

export type CrmSearch = {
  /** Free text, matched against names, emails and domains. */
  text?: string;
  /** Only records with these values, by custom field key: `{ industry: ["SaaS"] }`. */
  fields?: Record<string, string[]>;
  /** Only records owned by these CRM user ids. */
  ownerIds?: string[];
  /** Archived records instead of live ones. Default false. */
  archived?: boolean;
  /** 1-based. Default 1. */
  page?: number;
  /** 1 to 100. Default 25. */
  pageSize?: number;
};

export type DealSearch = CrmSearch & {
  /** Only these companies' deals, at most 50. */
  companyIds?: string[];
  /** Default "all". */
  status?: "open" | "closed" | "all";
  stageIds?: string[];
  /** Only deals created in this range (ISO 8601, `to` exclusive). */
  createdFrom?: string;
  createdTo?: string;
};

export type CrmPage<T> = {
  rows: T[];
  /** How many records match in all, across every page. */
  total: number;
  page: number;
  pageSize: number;
};

/** A custom field's value on a record. */
export type CrmFieldValue = string | number | boolean | null;

/** A CRM user, as an owner. */
export type CrmUser = { id: string; name: string; email: string };

/** An amount in a currency's minor unit (`cents: 125000, currency: "USD"` is $1,250.00). */
export type CrmMoney = { cents: number; currency: string };

export type CompanySummary = {
  id: string;
  name: string;
  domain: string | null;
  industry: string | null;
  owner: CrmUser | null;
  contactCount: number;
  openDealCount: number;
  lastActivityAt: string | null;
  createdAt: string;
  archivedAt: string | null;
  /** By field key. */
  fields: Record<string, CrmFieldValue>;
};

export type Company = CompanySummary & {
  /** Pass as `expectedRevision` to change this company only if nobody changed it since; null from a CRM that has none. */
  revision: string | null;
  website: string | null;
  description: string | null;
  phone: string | null;
  email: string | null;
  linkedinUrl: string | null;
  location: { city: string | null; region: string | null; country: string | null };
  primaryContactId: string | null;
  /** At most 50; `contactsTruncated` is true when there are more (use `searchContacts`). */
  contacts: ContactSummary[];
  contactsTruncated: boolean;
  /** Open deals, at most 50; `dealsTruncated` is true when there are more (use `searchDeals`). */
  deals: DealSummary[];
  dealsTruncated: boolean;
};

export type ContactSummary = {
  id: string;
  firstName: string;
  lastName: string | null;
  email: string | null;
  title: string | null;
  company: { id: string; name: string } | null;
  owner: CrmUser | null;
  lastActivityAt: string | null;
  createdAt: string;
  archivedAt: string | null;
  fields: Record<string, CrmFieldValue>;
};

export type Contact = ContactSummary & {
  /** Pass as `expectedRevision` to change this contact only if nobody changed it since; null from a CRM that has none. */
  revision: string | null;
  phone: string | null;
  linkedinUrl: string | null;
  twitterUrl: string | null;
  githubUrl: string | null;
  isPrimaryContact: boolean;
  /** Counts only; message bodies are never included. */
  relationship: { emails: number; threads: number; meetings: number; lastReplyAt: string | null };
  /** At most 50; `dealsTruncated` is true when there are more. */
  deals: ContactDeal[];
  dealsTruncated: boolean;
};

export type DealSummary = {
  id: string;
  name: string;
  stage: CrmStage;
  amount: CrmMoney | null;
  company: { id: string; name: string } | null;
  owner: CrmUser | null;
  expectedCloseDate: string | null;
  closedAt: string | null;
  createdAt: string;
  archivedAt: string | null;
  fields: Record<string, CrmFieldValue>;
};

export type Deal = DealSummary & {
  /** Pass as `expectedRevision` to change this deal only if nobody changed it since; null from a CRM that has none. */
  revision: string | null;
  description: string | null;
  closedReason: string | null;
  stageChangedAt: string;
  /** At most 50; `contactsTruncated` is true when there are more. */
  contacts: DealContact[];
  contactsTruncated: boolean;
};

/** The stage a deal is in. */
export type CrmStage = { id: string; name: string; pipelineId: string; outcome: "OPEN" | "WON" | "LOST" };

/** A deal as a contact lists it. */
type ContactDealSummary = {
  id: string;
  name: string;
  stage: CrmStage;
  amount: CrmMoney | null;
  owner: CrmUser | null;
  expectedCloseDate: string | null;
};

/** A deal as a contact lists it, with the contact's role on it. */
export type ContactDeal = ContactDealSummary & { role: string | null };

/** A contact as a deal lists it, with their role on it. */
export type DealContact = {
  id: string;
  firstName: string;
  lastName: string | null;
  email: string | null;
  title: string | null;
  role: string | null;
};

export type CrmField = {
  entity: CrmEntity;
  /** The key `fields` and `CrmSearch.fields` use. */
  key: string;
  label: string;
  type: "TEXT" | "LONG_TEXT" | "NUMBER" | "DATE" | "CHECKBOX" | "SELECT" | "URL" | "EMAIL" | "PHONE" | "USER";
  required: boolean;
  /** For SELECT, in order. */
  options: string[];
  /** What the field is for, as the CRM's admins described it. */
  description: string | null;
};

export type CrmPipeline = {
  id: string;
  name: string;
  stages: { id: string; name: string; outcome: "OPEN" | "WON" | "LOST" }[];
};

export type CrmToolInfo = {
  /** The CRM operation id, passed to `callTool`. */
  name: string;
  description: string;
  /** JSON Schema of the tool's input. */
  inputSchema: unknown;
  /** True for a read; false for a change, which answers `pending` until it is decided. */
  readOnlyHint: boolean;
};

export type CrmCallResult =
  | { status: "ok"; result: unknown }
  | { status: "pending"; actionId: number; message: string }
  | { status: "rejected"; message: string }
  | { status: "failed"; code: CrmErrorCode; message: string };

/**
 * Thrown as `Error` with `name: "InferCrmError"` and one of these as `code`:
 * - `NOT_FOUND`: no such record, or one you can't read.
 * - `FORBIDDEN`: your CRM role doesn't allow this.
 * - `INVALID_REQUEST`: the input is malformed.
 * - `CONFLICT`: the record changed since you read it; read it again before proposing the change.
 * - `UNAUTHORIZED`: this connection has ended; reconnect it in Connections.
 * - `UNAVAILABLE`: the CRM or InferLab didn't answer, or this Space has no CRM connected. Retry later.
 * - `DISABLED`: this deployment has turned the CRM connection off.
 */
export type CrmErrorCode =
  | "NOT_FOUND" | "FORBIDDEN" | "INVALID_REQUEST" | "CONFLICT" | "UNAUTHORIZED" | "UNAVAILABLE" | "DISABLED";

