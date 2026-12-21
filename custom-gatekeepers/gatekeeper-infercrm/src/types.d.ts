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

  /**
   * The same operations as generic tools, one per method above, named by the CRM's operation id
   * (for example `contacts.byId`). For a caller that works from a tool list rather than these types.
   */
  listTools(): Promise<CrmToolInfo[]>;
  /** Calls one tool from `listTools()` with its JSON input. A read answers `ok` with its result. */
  callTool(name: string, input: unknown): Promise<CrmCallResult>;
  /** The current outcome of a change an earlier `callTool` answered `pending` for. */
  getActionResult(actionId: number): Promise<CrmCallResult>;
}

/** A kind of CRM record. */
export type CrmEntity = "company" | "contact" | "deal";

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
 * - `UNAUTHORIZED`: this connection has ended; reconnect it in Connections.
 * - `UNAVAILABLE`: the CRM or InferLab didn't answer, or this Space has no CRM connected. Retry later.
 * - `DISABLED`: this deployment has turned the CRM connection off.
 */
export type CrmErrorCode = "NOT_FOUND" | "FORBIDDEN" | "INVALID_REQUEST" | "UNAUTHORIZED" | "UNAVAILABLE" | "DISABLED";

