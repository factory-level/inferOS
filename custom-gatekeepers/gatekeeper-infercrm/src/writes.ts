// The CRM changes an agent can propose (inferops ADR 0052 D4). Each is checked here into the exact
// request applying it sends, stored in the binding's action journal, and sent only once a person,
// or a rule they set, approves it. Nothing is simulated: a read shows only what the CRM holds.
//
// Every send carries `Idempotency-Key: <binding>:<action>`, so InferCRM applies a change at most
// once however often it is sent; a lost answer is therefore retried, and InferCRM's own "this key's
// first attempt hasn't finished" (409) is the one answer that leaves the outcome unknown.
//
// Archiving a record and raising a job change are person-only by design: those kinds never set
// `autoApprovable`, so a stored auto-approval rule for one never fires, and
// `getAutoApprovableActions` doesn't offer them.
//
// A found value (a fact, a brief) goes through InferCRM's own evidence rules, so an applied change
// can still have changed nothing; what InferCRM decided is the action's result, not a failure.

import { buildDescription } from "@gadgets/gatekeeper-kit/action-description";
import { ActionApplyError, ActionOutcomeUnknownError, defineActions } from "@gadgets/gatekeeper-kit/actions";
import type { ActionFailureKind } from "@gadgets/workshop-shared/gatekeeper";
import { answerOf, createdId, InferCrmError, recordId, type CrmRequest, type Sent } from "./crm-client";
import type {
  ActivityCreate, CompanyChanges, CompanyCreate, ContactChanges, ContactCreate, CrmBrief, CrmErrorCode, CrmEvidence,
  CrmEvidenceKind, CrmFact, CrmFactField, CrmFieldValue, DealChanges, DealCreate,
} from "./types";

/** A change as stored until it is decided: the request applying it sends, and what it is about. */
export type CrmWrite = CrmRequest & { recordId: string | null; noun: string };

/** What a change's handler reaches: the send under a key stable for this binding and action, and where outcomes are kept. */
export type WriteHost = {
  send(request: CrmRequest, idempotencyKey: string): Promise<Sent>;
  idempotencyKey(actionId: number): string;
  /** Keeps an applied change's result (a create's `{ id }`, or what InferCRM decided) for `getActionResult`. */
  applied(actionId: number, result: Record<string, unknown>): void;
  /** Keeps that a person rejected the change, for `getActionResult`. */
  rejected(actionId: number): void;
};

type Kind =
  | "companyCreate" | "companyUpdate" | "companyArchive"
  | "contactCreate" | "contactUpdate" | "contactArchive"
  | "dealCreate" | "dealUpdate" | "dealStage" | "dealArchive"
  | "activityCreate"
  | "contactFact" | "contactBrief" | "contactJobChange";

export type WriteKinds = Record<Kind, CrmWrite>;

// ── Input: checked before anything is stored ─────────────────────────────────────────────────

const invalid = (detail: string) => new InferCrmError("INVALID_REQUEST", detail);

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const REVISION = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
const CURRENCY = /^[A-Z]{3}$/;
const MAX_TEXT = 10_000;
const MAX_FIELDS = 50;

type Shape = Record<string, "text" | "id" | "idOrNull" | "textOrNull" | "dayOrNull" | "money" | "fields">;

function object(input: unknown, what: string): Record<string, unknown> {
  if (input === null || typeof input !== "object" || Array.isArray(input)) throw invalid(`${what} must be an object.`);
  return input as Record<string, unknown>;
}

function text(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length > MAX_TEXT) throw invalid(`${name} must be a string of at most ${MAX_TEXT} characters.`);
  return value;
}

function fieldValues(value: unknown): Record<string, CrmFieldValue> {
  const given = object(value, "fields");
  const entries = Object.entries(given);
  if (entries.length > MAX_FIELDS) throw invalid(`fields may set at most ${MAX_FIELDS} fields.`);
  for (const [key, v] of entries) {
    if (key.length === 0 || key.length > 100) throw invalid("A field key is 1 to 100 characters.");
    const ok = v === null || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v)) ||
      (typeof v === "string" && v.length <= MAX_TEXT);
    if (!ok) throw invalid(`fields.${key} must be a string, a number, true or false, or null.`);
  }
  return given as Record<string, CrmFieldValue>;
}

/** The named values of `input`, each checked by `shape`, keyed by `rename` where InferCRM names it differently. */
function values(input: unknown, shape: Shape, required: readonly string[], rename: Record<string, string> = {}): Record<string, unknown> {
  const o = object(input, "The input");
  for (const key of Object.keys(o)) if (!(key in shape)) throw invalid(`Unknown value ${key}.`);
  for (const key of required) if (o[key] === undefined) throw invalid(`${key} is required.`);
  const out: Record<string, unknown> = {};
  for (const [key, kind] of Object.entries(shape)) {
    const v = o[key];
    if (v === undefined) continue;
    const name = rename[key] ?? key;
    switch (kind) {
      case "text": out[name] = text(v, key); break;
      case "textOrNull": out[name] = v === null ? null : text(v, key); break;
      case "id": out[name] = recordId(v); break;
      case "idOrNull": out[name] = v === null ? null : recordId(v); break;
      case "dayOrNull":
        if (v !== null && (typeof v !== "string" || !DAY.test(v))) throw invalid(`${key} must be a day, YYYY-MM-DD, or null.`);
        out[name] = v;
        break;
      case "money": {
        if (v === null) { out.amountCents = null; break; }
        const m = object(v, key);
        if (!Number.isInteger(m.cents) || (m.cents as number) < 0) throw invalid(`${key}.cents must be a whole number of cents, 0 or more.`);
        if (typeof m.currency !== "string" || !CURRENCY.test(m.currency)) throw invalid(`${key}.currency must be a currency code like USD.`);
        out.amountCents = m.cents;
        out.currency = m.currency;
        break;
      }
      case "fields": out[name] = fieldValues(v); break;
    }
  }
  return out;
}

function revision(expected: unknown): { expectedRevision?: string } {
  if (expected === undefined) return {};
  if (typeof expected !== "string" || !REVISION.test(expected)) throw invalid("expectedRevision must be a record's revision, as its read gave it.");
  return { expectedRevision: expected };
}

function changes(input: unknown, shape: Shape, rename?: Record<string, string>): Record<string, unknown> {
  const data = values(input, shape, [], rename);
  if (Object.keys(data).length === 0) throw invalid("Name at least one value to change.");
  return data;
}

const COMPANY_CREATE: Shape = { name: "text", domain: "text", description: "text", city: "text", ownerId: "idOrNull" };
const COMPANY_CHANGES: Shape = {
  name: "text", domain: "text", website: "text", description: "text", industry: "text", phone: "text", email: "text",
  linkedinUrl: "text", city: "text", region: "text", country: "text", ownerId: "idOrNull", fields: "fields",
};
const CONTACT_CREATE: Shape = {
  firstName: "text", lastName: "text", email: "text", phone: "text", title: "text", companyId: "idOrNull", ownerId: "idOrNull",
};
const CONTACT_CHANGES: Shape = {
  firstName: "text", lastName: "text", email: "text", phone: "text", title: "text", linkedinUrl: "text",
  twitterUrl: "text", githubUrl: "text", companyId: "idOrNull", ownerId: "idOrNull", fields: "fields",
};
const DEAL_CREATE: Shape = { name: "text", companyId: "id", ownerId: "id", stageId: "id", amount: "money", expectedCloseDate: "dayOrNull" };
const DEAL_CHANGES: Shape = {
  name: "text", description: "textOrNull", companyId: "id", ownerId: "id", amount: "money", expectedCloseDate: "dayOrNull",
  fields: "fields",
};

const path = (base: string, id: string, suffix = "") => `${base}/${encodeURIComponent(id)}${suffix}`;

const FACT_FIELDS: readonly CrmFactField[] = [
  "name", "title", "linkedinUrl", "twitterUrl", "githubUrl", "employer", "seniority", "function", "location", "tenure",
];
const EVIDENCE_KINDS: readonly CrmEvidenceKind[] = [
  "profile.email-match", "linkedin.employer-and-name", "crm.thread-reply", "crm.signature-block",
  "github.account-identity", "crm.meeting-attendance", "web.cited-claim", "handle.name-form", "search.cites-profile",
  "employer-only", "contradiction",
];

/** A string of 1 to `max` characters once trimmed, as InferCRM accepts it. */
function bounded(value: unknown, name: string, max: number): string {
  if (typeof value !== "string" || value.trim() === "" || value.trim().length > max) {
    throw invalid(`${name} must be text of 1 to ${max} characters.`);
  }
  return value.trim();
}

function webUrl(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length > 2000) throw invalid(`${name} must be an http or https URL.`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalid(`${name} must be an http or https URL.`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw invalid(`${name} must be an http or https URL.`);
  return value;
}

function only(o: Record<string, unknown>, keys: readonly string[]): void {
  for (const key of Object.keys(o)) if (!keys.includes(key)) throw invalid(`Unknown value ${key}.`);
}

function evidence(value: unknown): CrmEvidence[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 20) throw invalid("evidence must list 1 to 20 items.");
  return value.map((item, i) => {
    const e = object(item, `evidence[${i}]`);
    only(e, ["kind", "detail", "sourceUrl"]);
    if (!EVIDENCE_KINDS.includes(e.kind as CrmEvidenceKind)) {
      throw invalid(`evidence[${i}].kind must be one of ${EVIDENCE_KINDS.join(", ")}.`);
    }
    return {
      kind: e.kind as CrmEvidenceKind,
      detail: bounded(e.detail, `evidence[${i}].detail`, 500),
      ...(e.sourceUrl === undefined ? {} : { sourceUrl: webUrl(e.sourceUrl, `evidence[${i}].sourceUrl`) }),
    };
  });
}

function sections(value: unknown): Record<string, unknown> {
  const o = object(value, "sections");
  only(o, ["currentRole", "tenure", "previousRoles", "seniority", "function", "location"]);
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(o)) {
    if (v === undefined) continue;
    if (key !== "previousRoles") { out[key] = bounded(v, `sections.${key}`, 500); continue; }
    if (!Array.isArray(v) || v.length > 20) throw invalid("sections.previousRoles must list at most 20 roles.");
    out[key] = v.map((role, i) => bounded(role, `sections.previousRoles[${i}]`, 500));
  }
  return out;
}

/** Each proposal's input, checked into the request applying it would send. */
export const proposals = {
  companyCreate: (input: CompanyCreate): CrmWrite => ({
    method: "POST", path: "/companies", body: values(input, COMPANY_CREATE, ["name"]), recordId: null, noun: "company",
  }),
  companyUpdate: (id: string, input: CompanyChanges, expected?: string): CrmWrite => ({
    method: "PATCH", path: path("/companies", recordId(id)), recordId: id, noun: "company",
    body: { data: changes(input, COMPANY_CHANGES, { region: "stateCode" }), ...revision(expected) },
  }),
  contactCreate: (input: ContactCreate): CrmWrite => ({
    method: "POST", path: "/contacts", body: values(input, CONTACT_CREATE, ["firstName"]), recordId: null, noun: "contact",
  }),
  contactUpdate: (id: string, input: ContactChanges, expected?: string): CrmWrite => ({
    method: "PATCH", path: path("/contacts", recordId(id)), recordId: id, noun: "contact",
    body: { data: changes(input, CONTACT_CHANGES), ...revision(expected) },
  }),
  dealCreate: (input: DealCreate): CrmWrite => ({
    method: "POST", path: "/deals", body: values(input, DEAL_CREATE, ["name", "companyId", "ownerId"]), recordId: null, noun: "deal",
  }),
  dealUpdate: (id: string, input: DealChanges, expected?: string): CrmWrite => ({
    method: "PATCH", path: path("/deals", recordId(id)), recordId: id, noun: "deal",
    body: { data: changes(input, DEAL_CHANGES), ...revision(expected) },
  }),
  dealStage: (id: string, stageId: string, closedReason?: string, expected?: string): CrmWrite => ({
    method: "PATCH", path: path("/deals", recordId(id), "/stage"), recordId: id, noun: "deal",
    body: {
      stageId: recordId(stageId),
      ...(closedReason === undefined ? {} : { closedReason: text(closedReason, "closedReason") }),
      ...revision(expected),
    },
  }),
  archive: (noun: "company" | "contact" | "deal", id: string): CrmWrite => ({
    method: "POST", path: path(`/${noun === "company" ? "companies" : `${noun}s`}`, recordId(id), "/archive"), recordId: id,
    noun, body: {},
  }),
  contactFact: (contactId: string, input: CrmFact): CrmWrite => {
    const o = object(input, "The fact");
    only(o, ["field", "value", "evidence", "method", "sourceUrl"]);
    if (!FACT_FIELDS.includes(o.field as CrmFactField)) throw invalid(`field must be one of ${FACT_FIELDS.join(", ")}.`);
    return {
      method: "POST", path: path("/contacts", recordId(contactId), "/facts"), recordId: contactId, noun: "contact",
      body: {
        field: o.field,
        value: bounded(o.value, "value", 2000),
        evidence: evidence(o.evidence),
        method: bounded(o.method, "method", 100),
        ...(o.sourceUrl === undefined ? {} : { sourceUrl: webUrl(o.sourceUrl, "sourceUrl") }),
      },
    };
  },
  contactBrief: (contactId: string, input: CrmBrief): CrmWrite => {
    const o = object(input, "The brief");
    only(o, ["narrative", "sections", "evidence", "sourceUrl"]);
    return {
      method: "POST", path: path("/contacts", recordId(contactId), "/brief"), recordId: contactId, noun: "contact",
      body: {
        narrative: bounded(o.narrative, "narrative", 4000),
        sections: sections(o.sections),
        evidence: evidence(o.evidence),
        ...(o.sourceUrl === undefined ? {} : { sourceUrl: webUrl(o.sourceUrl, "sourceUrl") }),
      },
    };
  },
  contactJobChange: (contactId: string, moveToCompanyId?: string): CrmWrite => ({
    method: "POST", path: path("/contacts", recordId(contactId), "/job-change"), recordId: contactId, noun: "contact",
    body: moveToCompanyId === undefined ? {} : { moveToCompanyId: recordId(moveToCompanyId) },
  }),
  activityCreate: (input: ActivityCreate): CrmWrite => {
    const o = object(input, "The input");
    for (const key of Object.keys(o)) if (!["kind", "subject", "body", "dueAt", "about"].includes(key)) throw invalid(`Unknown value ${key}.`);
    if (o.kind !== "NOTE" && o.kind !== "TASK") throw invalid("kind must be NOTE or TASK.");
    if (o.kind === "TASK" && (typeof o.subject !== "string" || o.subject.trim() === "")) throw invalid("A task needs a subject.");
    if (o.dueAt !== undefined && (o.kind !== "TASK" || typeof o.dueAt !== "string" || !DAY.test(o.dueAt))) {
      throw invalid("dueAt is a task's due day, YYYY-MM-DD.");
    }
    const about = object(o.about, "about");
    const entity = about.entity;
    if (entity !== "company" && entity !== "contact" && entity !== "deal") throw invalid("about.entity must be company, contact or deal.");
    return {
      method: "POST", path: "/activities", recordId: null, noun: o.kind === "TASK" ? "task" : "note",
      body: {
        type: o.kind,
        ...(o.subject === undefined ? {} : { subject: text(o.subject, "subject") }),
        ...(o.body === undefined ? {} : { body: text(o.body, "body") }),
        ...(o.dueAt === undefined ? {} : { dueAt: o.dueAt }),
        [`${entity}Id`]: recordId(about.id),
      },
    };
  },
};

// ── Apply: what each answer means for the action ─────────────────────────────────────────────

/** A refusal known to have changed nothing; terminal. */
const refused = (code: CrmErrorCode, detail: string) => new ActionApplyError(`${code}: ${detail}`);

/**
 * Sends one approved change. Answers that a retry can fix (no answer, a server error, a busy CRM)
 * leave it pending, and resending is safe: the key makes InferCRM apply it at most once.
 */
async function apply(kind: Kind, write: CrmWrite, host: WriteHost, id: number): Promise<void> {
  const sent = await host.send(write, host.idempotencyKey(id));
  if (sent.ok) {
    host.applied(id, resultOf(kind, write, sent.body));
    return;
  }
  switch (sent.status) {
    case 400: case 422: throw refused("INVALID_REQUEST", "InferCRM refused this change as invalid.");
    case 403: throw refused("FORBIDDEN", "Your CRM role doesn't allow this change.");
    case 404: throw refused("NOT_FOUND", `The ${write.noun} no longer exists, or you can't see it.`);
    case 412: throw refused("CONFLICT", `This ${write.noun} changed since it was read. Read it again.`);
    case 409:
      throw new ActionOutcomeUnknownError("UNAVAILABLE: InferCRM hasn't finished this change's first attempt, or " +
        "that attempt ended without an answer, or the change conflicts with another record. It may or may not " +
        "have been applied: check the record in InferCRM.");
    default:
      throw new Error(`UNAVAILABLE: InferCRM didn't apply the change (${sent.status === "unanswered" ? "no answer" :
        `HTTP ${sent.status}`}). It is safe to try again.`);
  }
}

/** What an applied change reports: a create's new id, or InferCRM's decision about a found value. */
function resultOf(kind: Kind, write: CrmWrite, body: unknown): Record<string, unknown> {
  switch (kind) {
    case "contactFact": return answerOf("fact", body);
    case "contactBrief": return answerOf("brief", body);
    case "contactJobChange": return answerOf("jobChange", body);
    default: {
      const id = write.recordId === null ? createdId(body) : null;
      return id ? { id } : {};
    }
  }
}

/** How a failure's code tells a person what to do about it. */
export function failureKind(code: CrmErrorCode | null): ActionFailureKind {
  switch (code) {
    case "CONFLICT": return "conflict";
    case "FORBIDDEN": return "permission";
    case "UNAUTHORIZED": return "sign-in";
    case "INVALID_REQUEST": case "NOT_FOUND": return "invalid";
    default: return "unavailable";
  }
}

const TITLES: Record<Kind, (w: CrmWrite) => string> = {
  companyCreate: () => "Create a company in InferCRM",
  companyUpdate: w => `Update company ${w.recordId} in InferCRM`,
  companyArchive: w => `Archive company ${w.recordId} in InferCRM`,
  contactCreate: () => "Create a contact in InferCRM",
  contactUpdate: w => `Update contact ${w.recordId} in InferCRM`,
  contactArchive: w => `Archive contact ${w.recordId} in InferCRM`,
  dealCreate: () => "Create a deal in InferCRM",
  dealUpdate: w => `Update deal ${w.recordId} in InferCRM`,
  dealStage: w => `Move deal ${w.recordId} to another stage in InferCRM`,
  dealArchive: w => `Archive deal ${w.recordId} in InferCRM`,
  activityCreate: w => `Add a ${w.noun} in InferCRM`,
  contactFact: w => `Record a found ${String(w.body.field)} for contact ${w.recordId} in InferCRM`,
  contactBrief: w => `Write the brief for contact ${w.recordId} in InferCRM`,
  contactJobChange: w => `Raise a job change for contact ${w.recordId} in InferCRM`,
};

const LABELS: Record<Kind, string> = {
  companyCreate: "Create an InferCRM company", companyUpdate: "Update an InferCRM company",
  companyArchive: "Archive an InferCRM company", contactCreate: "Create an InferCRM contact",
  contactUpdate: "Update an InferCRM contact", contactArchive: "Archive an InferCRM contact",
  dealCreate: "Create an InferCRM deal", dealUpdate: "Update an InferCRM deal",
  dealStage: "Move an InferCRM deal to another stage", dealArchive: "Archive an InferCRM deal",
  activityCreate: "Add a note or task in InferCRM",
  contactFact: "Record a found value on an InferCRM contact",
  contactBrief: "Write an InferCRM contact's brief",
  contactJobChange: "Raise an InferCRM contact's job change",
};

/** Archiving and a job change are never left to a rule. */
const PERSON_ONLY: ReadonlySet<Kind> = new Set(["companyArchive", "contactArchive", "dealArchive", "contactJobChange"]);

/** Found values go through InferCRM's evidence rules, which the description says. */
const EVIDENCE_RULED: ReadonlySet<Kind> = new Set(["contactFact", "contactBrief"]);

/** The tag each kind's auto-approval rules key on. */
export const tagOf = (kind: Kind) => `infercrm.${kind}`;

function definition(kind: Kind) {
  return {
    kind: { tag: tagOf(kind), label: LABELS[kind] },
    ...(PERSON_ONLY.has(kind) ? {} : { autoApprovable: true }),
    // No simulation: reads show only what the CRM holds, so the agent reads the outcome instead.
    delivery: "await-decision" as const,
    describe: (write: CrmWrite) => {
      const builder = buildDescription(
        "Applied as you, with your own CRM role when it is applied." +
        (PERSON_ONLY.has(kind) ? " Only a person can approve this change." : "") +
        (EVIDENCE_RULED.has(kind)
          ? " InferCRM's evidence rules decide whether it applies, stays a proposal for a rep, or isn't kept; " +
            "a value a person entered is never overridden."
          : "") +
        ("expectedRevision" in write.body
          ? " If the record changed since it was read, the change is refused rather than overwriting it." : ""));
      if (write.recordId) builder.inline("Record", write.recordId);
      if (!write.path.endsWith("/archive")) {
        const shown = { ...write.body };
        delete shown.expectedRevision;
        if (Object.keys(shown).length > 0) builder.json("Values", "data" in shown ? shown.data : shown);
      }
      if (typeof write.body.expectedRevision === "string") builder.inline("Read at revision", write.body.expectedRevision);
      return { title: TITLES[kind](write), ...builder.finish(), implementsRevert: false };
    },
    apply: (write: CrmWrite, host: WriteHost, { id }: { id: number }) => apply(kind, write, host, id),
    reject: async (_write: CrmWrite, host: WriteHost, { id }: { id: number }) => host.rejected(id),
  };
}

const KINDS = Object.keys(LABELS) as Kind[];

/** Every change this gatekeeper proposes, on the kit's action journal. */
export const writes = defineActions<WriteHost, WriteKinds>(
  Object.fromEntries(KINDS.map(kind => [kind, definition(kind)])) as never,
  // A binding is one person's one Space connection, so there is no other authority to fence on.
  { fence: "none", vendorId: "infercrm" },
);

export type { Kind as WriteKind };
