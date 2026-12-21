import { parseServiceQuery, serviceQuerySearch } from "./service-queries";
// LIVE InferOps data source: `InferOpsClient` over the InferOps HTTP API (the contract in
// InferOps docs/human/architecture/inferos/inferops-gatekeeper.md). The only module that talks HTTP.
//
// - Every response is parsed field by field; nothing is cast. A response that does not match is a
//   provider failure (`UNAVAILABLE`), never partial data.
// - InferOps authorizes an issue read, transition or update against the workspace, not a project,
//   so this client checks the issue's `projectId` against the bound project itself before every
//   one, and answers an issue of another project exactly as an unknown one. A create names the
//   bound project's UUID, resolved from its key on every use.
// - Every write carries `X-Idempotency-Key`. InferOps replays a known key per operation but does
//   not compare bodies; the gatekeeper's action fingerprint (actions.ts) is what keeps one key to
//   one request.
// - The board response also lists every workspace project and each card's lease and run, and the
//   issue response the description and comments; the parsers copy only the `Issue` fields.
// - Coding runs carry an issue id, not a project: a run is in scope only when its issue is, checked
//   the same way, and a run of another project is answered exactly as an unknown one. The runs list
//   is the workspace's, filtered here to the bound project's issues.
// - `listWorkspaceSlugs` reads the workspace slugs a connect stores beside the person's memberships
//   (`GET /workspaces`), since a resource URL names a workspace by slug.
// - The InferMind Wiki (`/knowledge/*`) is workspace-scoped by InferOps itself (row-level security on
//   the workspace header), so no extra scope check is made. Its responses are bare (no envelope),
//   a missing page or section is answered `200 null` (or an empty body), and a 403 means either
//   that the workspace is not an InferMind workspace or that the person lacks `knowledge:*`;
//   InferOps says which only in its message text, which is not read, so both get one message.
//   A page body edit (`PATCH /knowledge/wiki/pages/<id>`) is InferOps' strict compare-and-swap on
//   the page version: its 409 `STALE_VERSION` is reported as `STALE_REVISION`, and InferOps alone
//   decides when a retry under the same key is replayed.
// - `fetchBoardSnapshot` is the kernel-only host-board read (`GET /project/board-snapshot`, see
//   host-board.ts): principal lane (bearer only, no workspace header, since the reference names its
//   own workspace), bodies streamed under a byte cap before anything is parsed (256 KiB for a
//   success, 4 KiB for an error envelope), every field and bound of the answer re-checked with no
//   field more or less, and every refusal returned as a bounded reason rather than thrown. Only a
//   401 throws, so the account can adjudicate the token and the read retry once.
// - Nothing here logs a token, a header or a body, and InferOps' own error text is never passed on:
//   failures are reported by operation name, status and code.
//
// Two ways to be authorized (see `clientFor` in inferops.ts):
// - A connected account's own InferOps token and workspace (`InferOpsAuthorizedEndpoint`): the
//   authority is fetched per request, so a refreshed or replaced token is picked up and a rejected
//   one is adjudicated by the account before the gatekeeper gives up on it.
// - STOPGAP: a connection from worker vars (`connectionFromEnv`), shared by every account of the
//   deployment. Local development only; it never backs a connected person.

import { createLogger } from "@gadgets/observability/logger";
import type { WidgetMetadata, WidgetSearchResult } from "@gadgets/workshop-shared/gatekeeper";
import { ResponseTooLargeError, readTextCapped } from "@gadgets/gatekeeper-kit/response-body";
import {
  HOST_BOARD_LIMITS, type HostBoardColumn, type HostBoardIssue, type HostBoardScope,
  type HostBoardSnapshot, type HostBoardUnavailableReason,
} from "@gadgets/gatekeeper-kit/host-board";
import {
  InferOpsError, atStage, type DispatchRequest, type InferOpsClient, type InferOpsErrorCode,
  type IssueChanges, type NewIssueRequest, type ProjectSnapshot, type ProjectSummary,
  type RepoRecord, type RunRecord, type WikiDocumentHead, type WikiDocumentRecord,
  type TableColumnRecord, type TableRead, type TableReadOptions, type TableRecordSchema,
  type TableRowRecord, type TableSummary, type WidgetDefinitionWrite, type WikiPageChanges, type WikiPageWrite,
  type WorkspaceMemberRecord, type WorkspaceMembersRead,
  type WikiSearchRecord, type WikiSectionRecord, type WikiStructureRecord, type WikiProposalApproval, type WikiProposalRead,
  type WikiProposalRecord, type WikiProposalState, PROPOSAL_APPROVE_REFUSED,
  ActivityWindow, type HistoryEntryRecord,
  type DotConversationWire, type DotDecisionWire, type DotEvent, type DotProposalWire, type DotRunOutcomeWire, type DotRunEnd, type DotRunRequest,
} from "./inferops-client";
import { DOT_RELAY_LIMITS, DotMalformed, parseDotConversation, parseDotDecision, parseDotProposal, relayDotStream } from "./dot-relay";
import { membersNotFound } from "./members";
import { readWorkflowPolicyAnswer, workflowPolicyNotFound, type WorkflowHeadRecord } from "./workflow-policy";
import { isSlug } from "./resources";
import type {
  Issue, IssueActivity, Project, Revision, RunPatch, RunReasonCode, RunResult, RunStatus, RunTestCommand, RunTests,
  State, StateGroup, TableTargetKind, WikiPillar, WikiPillarMember, WikiProposalFreshness,
  WikiProposalSource, WikiStructurePage, Workflow,
} from "./types";

type LogFields = { vendorId: string; operation: string; status: number; code: string };
const logger = createLogger<LogFields>({ component: "gatekeeper.inferops.http", vendorId: "inferops" });

/** Where the client calls InferOps. */
export type InferOpsEndpoint = {
  /** API base URL without a trailing slash. */
  baseUrl: string;
  /** The base URL's host (with port), for display only: a resource URL never names a deployment. */
  host: string;
};

/** As whom one request is made: a bearer token and the workspace it is made in. Never logged. */
export type InferOpsAuthority = { token: string; workspaceId: string };

/**
 * Runs one request under the current authority. The account's credential source implements it:
 * it fetches (and refreshes) the token, and when InferOps rejects it, asks the account whether the
 * grant is dead before failing the request.
 */
export type Authorize = <T>(operation: (authority: InferOpsAuthority) => Promise<T>) => Promise<T>;

/** An endpoint whose authority is fetched per request: a connected person's own token. */
export type InferOpsAuthorizedEndpoint = InferOpsEndpoint & { authorize: Authorize };

/**
 * Where and as whom the stopgap client calls InferOps: one fixed credential, and the slug of its
 * workspace, which is the `<workspace>` a resource URL must name to use it.
 */
export type InferOpsConnection = InferOpsEndpoint & InferOpsAuthority & { workspaceSlug: string };

/** The worker vars that configure the API endpoint and the stopgap connection. */
export type InferOpsConnectionVars = {
  INFEROPS_BASE_URL?: string;
  INFEROPS_API_TOKEN?: string;
  INFEROPS_WORKSPACE_ID?: string;
  INFEROPS_WORKSPACE_SLUG?: string;
};

/** Normalizes an API base URL, or throws naming the variable (never its value). */
export function parseInferOpsBaseUrl(raw: string, name: string): InferOpsEndpoint {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${name} is not a URL.`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`${name} must be an http(s) URL.`);
  }
  return { baseUrl: (url.origin + url.pathname).replace(/\/+$/, ""), host: url.host };
}

/**
 * The API endpoint configured through `INFEROPS_BASE_URL`, or null when unset. Connected accounts
 * call it with their own authority; it needs no token of its own.
 */
export function endpointFromEnv(env: InferOpsConnectionVars): InferOpsEndpoint | null {
  return env.INFEROPS_BASE_URL ? parseInferOpsBaseUrl(env.INFEROPS_BASE_URL, "INFEROPS_BASE_URL") : null;
}

/**
 * The stopgap connection configured through worker vars, or null when `INFEROPS_API_TOKEN` is
 * unset. A token without its base URL, workspace id or workspace slug throws, naming the missing
 * variable, rather than silently serving demo data. Local-development stopgap; see the module
 * comment.
 */
export function connectionFromEnv(env: InferOpsConnectionVars): InferOpsConnection | null {
  if (!env.INFEROPS_API_TOKEN) return null;
  for (const name of ["INFEROPS_BASE_URL", "INFEROPS_WORKSPACE_ID", "INFEROPS_WORKSPACE_SLUG"] as const) {
    if (!env[name]) throw new Error(`INFEROPS_API_TOKEN is set but ${name} is not.`);
  }
  const workspaceSlug = env.INFEROPS_WORKSPACE_SLUG!.trim();
  if (!isSlug(workspaceSlug)) throw new Error("INFEROPS_WORKSPACE_SLUG is not a workspace slug.");
  return {
    ...parseInferOpsBaseUrl(env.INFEROPS_BASE_URL!, "INFEROPS_BASE_URL"),
    token: env.INFEROPS_API_TOKEN,
    workspaceId: env.INFEROPS_WORKSPACE_ID!,
    workspaceSlug,
  };
}

const REQUEST_TIMEOUT_MS = 15_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REVISION = /^\d+$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const WIRE_CODE = /^[A-Z_]{1,40}$/;

const STATE_GROUPS: readonly StateGroup[] = ["backlog", "unstarted", "started", "completed", "cancelled"];
const WORKFLOWS: readonly Workflow[] = ["content", "software", "service"];
const PRIORITIES: readonly Issue["priority"][] = ["urgent", "high", "medium", "low", "none"];
const RUN_STATUSES: readonly RunStatus[] = ["queued", "running", "succeeded", "failed", "cancelled", "unknown"];
const RUN_REASON_CODES: readonly RunReasonCode[] = ["AUTH_BLOCKED", "QUOTA_BLOCKED", "TESTS_FAILED"];
const MASTER_ROLES: readonly NonNullable<WikiDocumentHead["masterRole"]>[] = ["root", "pillar"];
const MEMBER_SOURCES: readonly WikiPillarMember["source"][] = ["intake", "human"];
/** InferOps' pillar key rule (`PillarKeySchema`). */
const PILLAR_KEY = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** InferOps' own bound on the test commands one run reports. */
const RUN_TEST_COMMANDS_MAX = 100;
/** How many of the workspace's newest runs `listRuns` reads before keeping the project's. */
const RUN_LIST_LIMIT = 200;

// One message for "no such issue" and "issue of another project", so a caller cannot probe.
function issueNotFound(): InferOpsError {
  return new InferOpsError("NOT_FOUND", "No such issue in this project.");
}

/** The one message for a Wiki call InferOps refused with 403, whichever of the two causes it was. */
export const WIKI_FORBIDDEN =
  "InferOps refused the Wiki for this connection: the workspace is not an InferMind workspace, or " +
  "your access lacks knowledge permission (knowledge:read to read, knowledge:write to edit).";

/** The code of a data-source failure this client raised, or null. */
function inferOpsCode(error: unknown): InferOpsErrorCode | null {
  return error instanceof InferOpsError ? error.code : null;
}

/** One message for a table or row that is missing, refused, or outside the bound table. */
export function tableNotFound(): InferOpsError {
  return new InferOpsError("NOT_FOUND", "No such table or row is available to you.");
}

function documentNotFound(): InferOpsError {
  return new InferOpsError("NOT_FOUND", "No such page in this Wiki.");
}

function sectionNotFound(): InferOpsError {
  return new InferOpsError("NOT_FOUND", "No such section in this Wiki.");
}

// The same for runs: an unknown run and a run of another project's issue read alike.
function runNotFound(): InferOpsError {
  return new InferOpsError("NOT_FOUND", "No such run in this project.");
}

// ---------------------------------------------------------------------------
// Response parsing. Each parser copies the fields it names and nothing else.

class Malformed extends Error {}

/**
 * One activity read's bounds. A page is one `issue.history` request whose body is read through the
 * streaming cap of HISTORY_PAGE_BYTES (HOST_BOARD_LIMITS.bytes, 256 KiB) before it is parsed.
 *
 * Why the page size adapts rather than being fixed: InferOps allows a comment or a description of
 * 20,000 characters, which JSON can make up to 6 bytes each (a `\u00XX` escape), so one entry is
 * at most about 120 KB with its other fields, and always fits a page alone. Only 2 such entries
 * are certain to fit, while a typical entry (a state change) is a few hundred bytes. So a read
 * asks for up to HISTORY_PAGE_SIZE entries, sizes each next page from the bytes per entry of the
 * last (aiming at 3/4 of the cap), and asks again for half as many at the same cursor when a page
 * goes over the cap. A legitimate page therefore never fails the read; only a single entry larger
 * than the cap, which InferOps' own limits rule out, does (UNAVAILABLE).
 *
 * HISTORY_REQUESTS bounds the requests, retries included: about 5,000 typical entries, and at
 * least 50 of the largest. `ActivityWindow` bounds what is kept across pages to the newest
 * ISSUE_ACTIVITY_LIMIT, shortened.
 */
const HISTORY_PAGE_SIZE = 100;
const HISTORY_PAGE_BYTES = HOST_BOARD_LIMITS.bytes;
const HISTORY_REQUESTS = 50;

/** How many entries to ask for next, after a page of `entries` took `bytes`. */
function nextHistoryPageSize(entries: number, bytes: number): number {
  if (entries === 0 || bytes === 0) return HISTORY_PAGE_SIZE;
  const fit = Math.floor((HISTORY_PAGE_BYTES * 3) / 4 / (bytes / entries));
  return Math.min(HISTORY_PAGE_SIZE, Math.max(1, fit));
}

/** One `issue.history` page: its entries, and the cursor to the next page (null on the last). */
function parseHistoryPage(raw: unknown): { entries: HistoryEntryRecord[]; nextCursor: string | null } {
  const response = record(raw, "response");
  if (!Array.isArray(response.entries)) throw new Error("entries is not an array");
  const entries = response.entries.map((item): HistoryEntryRecord => {
    const entry = record(item, "entry");
    const actor = entry.actorType;
    return {
      kind: entry.kind === "comment" ? "comment" : "claim",
      at: text(entry.at, "entry.at"),
      actorType: actor === "user" || actor === "service_account" || actor === "system" ? actor : null,
      field: typeof entry.field === "string" ? entry.field : null,
      value: entry.value ?? null,
      body: typeof entry.body === "string" ? entry.body : null,
    };
  });
  const cursor = response.nextCursor;
  return { entries, nextCursor: typeof cursor === "string" && /^\d+$/.test(cursor) ? cursor : null };
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Malformed(`${what} is not an object`);
  }
  return value as Record<string, unknown>;
}

function list(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) throw new Malformed(`${what} is not an array`);
  return value;
}

function text(value: unknown, what: string, pattern?: RegExp): string {
  if (typeof value !== "string" || (pattern && !pattern.test(value))) {
    throw new Malformed(`${what} is not valid`);
  }
  return value;
}

function nullable(value: unknown, what: string, pattern?: RegExp): string | null {
  return value === null ? null : text(value, what, pattern);
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], what: string): T {
  const match = allowed.find(candidate => candidate === value);
  if (match === undefined) throw new Malformed(`${what} is not valid`);
  return match;
}

function parseProject(value: unknown): Project {
  const project = record(value, "project");
  return {
    id: text(project.id, "project.id", UUID),
    identifier: text(project.identifier, "project.identifier"),
    name: text(project.name, "project.name"),
  };
}

function parseProjects(body: unknown): Project[] {
  return list(record(body, "response").projects, "projects").map(parseProject);
}

function parseState(value: unknown): State {
  const state = record(value, "state");
  if (typeof state.position !== "number" || !Number.isInteger(state.position)) {
    throw new Malformed("state.position is not valid");
  }
  return {
    id: text(state.id, "state.id", UUID),
    name: text(state.name, "state.name"),
    group: oneOf(state.group, STATE_GROUPS, "state.group"),
    position: state.position,
    workflow: oneOf(state.workflow, WORKFLOWS, "state.workflow"),
  };
}

/** The card fields of an issue; lease, run, description, comments and the rest are dropped. */
function parseIssue(value: unknown): Issue {
  const issue = record(value, "issue");
  return {
    id: text(issue.id, "issue.id", UUID),
    identifier: text(issue.identifier, "issue.identifier"),
    title: text(issue.title, "issue.title"),
    priority: oneOf(issue.priority, PRIORITIES, "issue.priority"),
    stateId: text(issue.stateId, "issue.stateId", UUID),
    targetDate: nullable(issue.targetDate, "issue.targetDate", DATE),
    workflow: oneOf(issue.workflow, WORKFLOWS, "issue.workflow"),
    revision: text(issue.revision, "issue.revision", REVISION),
    assigneeId: nullable(issue.assigneeId, "issue.assigneeId", UUID),
    blockedReason: nullable(issue.blockedReason, "issue.blockedReason"),
  };
}

function int(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new Malformed(`${what} is not valid`);
  return value;
}

/** A listed Wiki page; `summary`, `pathway` and the rest are dropped. */
function parseDocument(value: unknown): WikiDocumentRecord {
  const document = record(value, "document");
  return {
    id: text(document.id, "document.id", UUID).toLowerCase(),
    slug: text(document.slug, "document.slug"),
    title: text(document.title, "document.title"),
    parentId: nullable(document.parentId, "document.parentId", UUID)?.toLowerCase() ?? null,
    siblingOrder: int(document.siblingOrder, "document.siblingOrder"),
  };
}

/**
 * A page as read on its own: the listed fields, its authored body and version, and its Master role
 * (absent on a page InferOps reports without one, which is no Master).
 */
function parseDocumentHead(value: unknown): WikiDocumentHead {
  const { id, slug, title } = parseDocument(value);
  const document = record(value, "document");
  return {
    id, slug, title,
    body: text(document.body, "document.body"),
    version: int(document.version, "document.version"),
    masterRole: document.masterRole === undefined || document.masterRole === null
      ? null : oneOf(document.masterRole, MASTER_ROLES, "document.masterRole"),
  };
}

/** A page a structure read names; nothing else of InferOps' is on it. */
function parseStructurePage(value: unknown, what: string): WikiStructurePage {
  const page = record(value, what);
  return {
    id: text(page.documentId, `${what}.documentId`, UUID).toLowerCase(),
    slug: text(page.slug, `${what}.slug`),
    title: text(page.title, `${what}.title`),
    parentId: nullable(page.parentId, `${what}.parentId`, UUID)?.toLowerCase() ?? null,
  };
}

function parsePillar(value: unknown): WikiPillar {
  const pillar = record(value, "pillar");
  return {
    key: text(pillar.key, "pillar.key", PILLAR_KEY),
    title: text(pillar.title, "pillar.title"),
    position: int(pillar.position, "pillar.position"),
    master: pillar.master === null ? null : parseStructurePage(pillar.master, "pillar.master"),
    members: list(pillar.members, "pillar.members").map(member => ({
      ...parseStructurePage(member, "pillar.member"),
      source: oneOf(record(member, "pillar.member").source, MEMBER_SOURCES, "pillar.member.source"),
    })),
  };
}

/** `GET /knowledge/wiki/structure`, bare: the root, the pillars in order and the unfiled pages. */
function parseStructure(value: unknown): WikiStructureRecord {
  const structure = record(value, "structure");
  return {
    root: structure.root === null ? null : parseStructurePage(structure.root, "structure.root"),
    pillars: list(structure.pillars, "structure.pillars").map(parsePillar),
    unfiled: list(structure.unfiled, "structure.unfiled").map(page => parseStructurePage(page, "structure.unfiled")),
  };
}

/** A section; nothing else of InferOps' is on it. */
function parseSection(value: unknown): WikiSectionRecord {
  const section = record(value, "section");
  return {
    id: text(section.id, "section.id", UUID).toLowerCase(),
    documentId: text(section.documentId, "section.documentId", UUID).toLowerCase(),
    tag: text(section.tag, "section.tag"),
    body: text(section.body, "section.body"),
    version: int(section.version, "section.version"),
  };
}

/** The longest snippet `knowledge.search` returns, in code points. */
const SNIPPET_MAX = 300;

/** One `knowledge.search` hit; its `score` is dropped (decision 5), any other extra field ignored. */
function parseSearchHit(value: unknown): WikiSearchRecord {
  const hit = record(value, "hit");
  const snippet = text(hit.snippet, "hit.snippet");
  if ([...snippet].length > SNIPPET_MAX) throw new Malformed("hit.snippet is longer than the contract allows");
  return {
    sectionId: text(hit.sectionId, "hit.sectionId", UUID).toLowerCase(),
    sectionVersion: int(hit.sectionVersion, "hit.sectionVersion"),
    tag: text(hit.tag, "hit.tag"),
    documentId: text(hit.documentId, "hit.documentId", UUID).toLowerCase(),
    documentSlug: text(hit.documentSlug, "hit.documentSlug"),
    documentTitle: text(hit.documentTitle, "hit.documentTitle"),
    snippet,
  };
}

/**
 * A workspace where InferOps gives the person no `knowledge:read` (FAC-13): searched, and it adds
 * nothing. Only that refusal reads so; any other 403 is a workspace that could not be searched.
 */
export const WIDGET_SEARCH_DENIED = "InferOps gives you no permission to search widgets in this workspace.";

/** Why a widget search failed when it could not run (FAC-13): never shown as "nothing found". */
export const WIDGET_SEARCH_UNAVAILABLE =
  "Widget search is unavailable right now, so this is not an empty result. Try again shortly.";

/** A relevance score: a finite number. */
function score(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Malformed(`${what} is not valid`);
  return value;
}

/** A permission id, as InferOps names one (`resource:action`). */
const PERMISSION = /^[a-z][a-z0-9-]{0,63}:[a-z][a-z0-9-]{0,63}$/;
/** An action id or a widget size. */
const WORD = /^[a-z][a-z0-9_-]{0,63}$/;

/**
 * A built-in widget's declared metadata (FAC-14), or undefined. The field is new in InferOps, so a
 * shape that doesn't match is left out rather than failing the whole search: the widget is then
 * described without it, and nothing is granted or refused by it either way.
 */
function parseWidgetMetadata(value: unknown): WidgetMetadata | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const raw = value as Record<string, unknown>;
  const sizes = raw.supportedSizes;
  const actions = raw.actions;
  if (typeof raw.permission !== "string" || !PERMISSION.test(raw.permission) ||
      typeof raw.freshnessSeconds !== "number" || !Number.isSafeInteger(raw.freshnessSeconds) || raw.freshnessSeconds < 0 ||
      !Array.isArray(sizes) || sizes.length > 3 || !sizes.every(size => size === "small" || size === "half" || size === "large") ||
      !Array.isArray(actions) || actions.length > 32) {
    return undefined;
  }
  const parsed: WidgetMetadata["actions"] = [];
  for (const action of actions) {
    if (typeof action !== "object" || action === null) return undefined;
    const { id, label, reversibility, permission } = action as Record<string, unknown>;
    if (typeof id !== "string" || !WORD.test(id) || typeof label !== "string" || label.length === 0 || label.length > 120 ||
        (reversibility !== "reversible" && reversibility !== "irreversible") ||
        typeof permission !== "string" || !PERMISSION.test(permission)) {
      return undefined;
    }
    parsed.push({ id, label, reversibility, permission });
  }
  return { permission: raw.permission, freshnessSeconds: raw.freshnessSeconds, supportedSizes: sizes, actions: parsed };
}

/** `widget.search`'s answer (FAC-13): its built-in kinds and definitions, each within `k`. */
function parseWidgetSearch(raw: unknown, k: number): WidgetSearchResult {
  const response = record(raw, "response");
  const hits = list(response.hits, "hits");
  const definitions = list(response.definitions, "definitions");
  if (hits.length > k || definitions.length > k) throw new Malformed("more results than asked for");
  const ranking = response.ranking;
  if (ranking !== "semantic" && ranking !== "keyword") throw new Malformed("ranking is not valid");
  return {
    hits: hits.map(value => {
      const hit = record(value, "hit");
      const metadata = parseWidgetMetadata(hit.metadata);
      return { kind: text(hit.kind, "hit.kind"), description: text(hit.description, "hit.description"), score: score(hit.score, "hit.score"),
        ...(metadata ? { metadata } : {}) };
    }),
    definitions: definitions.map(value => {
      const definition = record(value, "definition");
      if (definition.source !== "inferos.blueprint") throw new Malformed("definition.source is not valid");
      return {
        sourceId: text(definition.sourceId, "definition.sourceId"),
        sourceVersion: int(definition.sourceVersion, "definition.sourceVersion"),
        title: text(definition.title, "definition.title"),
        purpose: text(definition.purpose, "definition.purpose"),
        score: score(definition.score, "definition.score"),
      };
    }),
    ranking,
  };
}

/** Why a Wiki search failed when it could not run: never shown as "no results". */
export const SEARCH_UNAVAILABLE =
  "InferMind Wiki search is unavailable right now, so this is not an empty result. Try again shortly.";

function parseRepo(value: unknown): RepoRecord {
  const repo = record(value, "repo");
  if (typeof repo.enabled !== "boolean") throw new Malformed("repo.enabled is not valid");
  return {
    id: text(repo.id, "repo.id", UUID).toLowerCase(),
    slug: text(repo.slug, "repo.slug"),
    defaultBaseRef: text(repo.defaultBaseRef, "repo.defaultBaseRef"),
    enabled: repo.enabled,
  };
}

const count = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 0;

/**
 * The patch a result names, or undefined. The field is new in InferOps and still settling, so a
 * shape that does not match is left out rather than failing the whole run read.
 */
function parsePatch(value: unknown): RunPatch | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const patch = value as Record<string, unknown>;
  if (typeof patch.path !== "string" || typeof patch.sha256 !== "string" || !count(patch.files) ||
      !count(patch.insertions) || !count(patch.deletions)) {
    return undefined;
  }
  return {
    path: patch.path, sha256: patch.sha256, files: patch.files as number,
    insertions: patch.insertions as number, deletions: patch.deletions as number,
  };
}

function parseTestCommand(value: unknown): RunTestCommand | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const command = value as Record<string, unknown>;
  const artifacts = command.artifacts as Record<string, unknown> | null | undefined;
  if (!count(command.index) || (command.index as number) < 1 || !Array.isArray(command.argv) ||
      command.argv.length === 0 || !command.argv.every(arg => typeof arg === "string") ||
      !(command.exitCode === null || (typeof command.exitCode === "number" && Number.isInteger(command.exitCode))) ||
      typeof command.timedOut !== "boolean" || !count(command.durationMs) || typeof command.truncated !== "boolean" ||
      typeof artifacts !== "object" || artifacts === null || typeof artifacts.stdout !== "string" ||
      typeof artifacts.stderr !== "string" || typeof artifacts.record !== "string") {
    return undefined;
  }
  return {
    index: command.index as number, argv: [...command.argv as string[]], exitCode: command.exitCode as number | null,
    timedOut: command.timedOut, durationMs: command.durationMs as number, truncated: command.truncated,
    artifacts: { stdout: artifacts.stdout, stderr: artifacts.stderr, record: artifacts.record },
  };
}

/**
 * The test evidence a result names, or undefined. Like the patch it is new in InferOps, so a shape
 * that does not match is left out whole: a partial copy would misstate what ran.
 */
function parseTests(value: unknown): RunTests | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const tests = value as Record<string, unknown>;
  if (typeof tests.directory !== "string" || !count(tests.passed) || !count(tests.failed) ||
      !Array.isArray(tests.commands) || tests.commands.length > RUN_TEST_COMMANDS_MAX) {
    return undefined;
  }
  const commands = tests.commands.map(parseTestCommand);
  if (commands.some(command => command === undefined)) return undefined;
  return {
    directory: tests.directory, passed: tests.passed as number, failed: tests.failed as number,
    commands: commands as RunTestCommand[],
  };
}

/** A run's result: the summary is required; the optional fields are copied only when well formed. */
function parseResult(value: unknown): RunResult | null {
  if (value === null) return null;
  const result = record(value, "run.result");
  const optional = (key: "branch" | "commitSha" | "prUrl" | "testSummary") =>
    typeof result[key] === "string" ? { [key]: result[key] } : {};
  const patch = parsePatch(result.patch);
  const tests = parseTests(result.tests);
  // An unknown reason is left out rather than guessed at; the run's status still says how it ended.
  const reasonCode = RUN_REASON_CODES.find(code => code === result.reasonCode);
  return {
    summary: text(result.summary, "run.result.summary"),
    ...optional("testSummary"), ...(patch ? { patch } : {}), ...(tests ? { tests } : {}),
    ...(reasonCode ? { reasonCode } : {}),
    ...optional("branch"), ...optional("commitSha"), ...optional("prUrl"),
  };
}

/** A run, before its issue's key is known; requestedBy, the lease generation and the rest are dropped. */
function parseRun(value: unknown): Omit<RunRecord, "issueIdentifier"> {
  const run = record(value, "run");
  return {
    id: text(run.id, "run.id", UUID).toLowerCase(),
    issueId: text(run.issueId, "run.issueId", UUID).toLowerCase(),
    repoId: text(run.repoId, "run.repoId", UUID).toLowerCase(),
    status: oneOf(run.status, RUN_STATUSES, "run.status"),
    baseRef: nullable(run.baseRef, "run.baseRef"),
    externalRunId: nullable(run.externalRunId, "run.externalRunId"),
    result: parseResult(run.result),
    error: nullable(run.error, "run.error"),
    queuedAt: text(run.queuedAt, "run.queuedAt"),
    startedAt: nullable(run.startedAt, "run.startedAt"),
    finishedAt: nullable(run.finishedAt, "run.finishedAt"),
  };
}

/** A board response for `project`: its states and issues only, never the workspace project list. */
function parseBoard(body: unknown, project: Project): ProjectSnapshot {
  const board = record(body, "response");
  if (board.projectId !== project.id) throw new Malformed("the board is not the requested project's");
  const states: State[] = [];
  const issues: Issue[] = [];
  for (const value of list(board.columns, "columns")) {
    const column = record(value, "column");
    const state = parseState(column.state);
    states.push(state);
    for (const card of list(column.issues, "column.issues")) {
      const issue = parseIssue(card);
      if (issue.stateId !== state.id) throw new Malformed("an issue is in the wrong column");
      issues.push(issue);
    }
  }
  return { project, states, issues };
}

/** The InferOps error code of an error body, when it has a well-formed one. */
const COLUMN_NAME = /^[a-z][a-z0-9_]{0,62}$/;
const COLUMN_KEY = /^c[1-9][0-9]*$/;
const COLUMN_TYPES: readonly TableColumnRecord["type"][] =
  ["text", "number", "integer", "boolean", "date", "timestamp"];
const TABLE_TARGET_KINDS: readonly TableTargetKind[] = ["project/issue", "project/project", "object/record"];
const INFEROPS_REF = /^inferops:\/\/[^\s]{1,1990}$/;

function bool(value: unknown, what: string): boolean {
  if (typeof value !== "boolean") throw new Malformed(`${what} is not valid`);
  return value;
}

const PROPOSAL_STATES: readonly WikiProposalState[] =
  ["in_review", "approved", "publishing", "published", "rejected", "superseded", "stale", "blocked"];
const BLOCKED_REASONS = ["integrity", "access", "grounding", "feedback"] as const;
const SHA256 = /^[0-9a-f]{64}$/;

function nullableInt(value: unknown, what: string): number | null {
  return value === null ? null : int(value, what);
}

function proposalSource(value: unknown, what: string): WikiProposalSource {
  const source = record(value, what);
  return {
    sectionId: text(source.sectionId, `${what}.sectionId`, UUID).toLowerCase(),
    version: int(source.version, `${what}.version`),
  };
}

/**
 * A Wiki proposal (`WikiProposalRecordSchema`), field by field: the principals (`requestedBy`,
 * `draftedBy`, `revisedBy`, `decidedBy`), the decision note, the grounding and the approved
 * source copy are dropped.
 */
function parseProposal(value: unknown): WikiProposalRecord {
  const p = record(value, "proposal");
  return {
    id: text(p.id, "proposal.id", UUID).toLowerCase(),
    runId: text(p.runId, "proposal.runId", UUID).toLowerCase(),
    revision: int(p.revision, "proposal.revision"),
    state: oneOf(p.state, PROPOSAL_STATES, "proposal.state"),
    proposalHash: text(p.proposalHash, "proposal.proposalHash", SHA256),
    targetDocumentId: nullable(p.targetDocumentId, "proposal.targetDocumentId", UUID)?.toLowerCase() ?? null,
    expectedVersion: nullableInt(p.expectedVersion, "proposal.expectedVersion"),
    targetSlug: text(p.targetSlug, "proposal.targetSlug"),
    parentId: nullable(p.parentId, "proposal.parentId", UUID)?.toLowerCase() ?? null,
    pathwayType: nullable(p.pathwayType, "proposal.pathwayType"),
    title: text(p.title, "proposal.title"),
    content: text(p.content, "proposal.content"),
    summary: text(p.summary, "proposal.summary"),
    sources: list(p.sources, "proposal.sources").map(source => proposalSource(source, "proposal.source")),
    contradictions: list(p.contradictions, "proposal.contradictions")
      .map(item => text(item, "proposal.contradiction")),
    approvedHash: nullable(p.approvedHash, "proposal.approvedHash", SHA256),
    decidedAt: nullable(p.decidedAt, "proposal.decidedAt"),
    blockedReason: p.blockedReason === null ? null : oneOf(p.blockedReason, BLOCKED_REASONS, "proposal.blockedReason"),
    lastError: nullable(p.lastError, "proposal.lastError"),
    publishedDocumentId: nullable(p.publishedDocumentId, "proposal.publishedDocumentId", UUID)?.toLowerCase() ?? null,
    publishedVersion: nullableInt(p.publishedVersion, "proposal.publishedVersion"),
    publishedAt: nullable(p.publishedAt, "proposal.publishedAt"),
    createdAt: text(p.createdAt, "proposal.createdAt"),
    updatedAt: text(p.updatedAt, "proposal.updatedAt"),
  };
}

/** A proposal's freshness for this reader (`WikiProposalFreshnessSchema`). */
function parseFreshness(value: unknown): WikiProposalFreshness {
  const f = record(value, "freshness");
  return {
    targetVersion: nullableInt(f.targetVersion, "freshness.targetVersion"),
    sources: list(f.sources, "freshness.sources").map(raw => {
      const source = record(raw, "freshness.source");
      return {
        sectionId: text(source.sectionId, "freshness.source.sectionId", UUID).toLowerCase(),
        proposedVersion: int(source.proposedVersion, "freshness.source.proposedVersion"),
        currentVersion: nullableInt(source.currentVersion, "freshness.source.currentVersion"),
      };
    }),
    stale: bool(f.stale, "freshness.stale"),
  };
}

function proposalNotFound(): InferOpsError {
  return new InferOpsError("NOT_FOUND", PROPOSAL_APPROVE_REFUSED.notFound);
}

/**
 * What a refused `proposal.approve` means, from its status and InferOps' code; undefined leaves
 * the shared mapping. Only this request reads these codes: the 403 split (a self-approval no grant
 * fixes, apart from a missing permission) and a 422 `NEEDS_PLACEMENT`, which InferOps raises
 * before anything is written, counted as a refusal here alone.
 */
function approveFailure(status: number, wire: string | null): SendFailure | undefined {
  const R = PROPOSAL_APPROVE_REFUSED;
  if (status === 409) {
    return wire === "STALE_PROPOSAL" ? { code: "STALE_REVISION", detail: R.stale } : { code: "CONFLICT", detail: R.conflict };
  }
  if (status === 403) {
    return wire === "SELF_APPROVAL_DENIED" ? { code: "CONFLICT", detail: R.self } : { code: "FORBIDDEN", detail: R.forbidden };
  }
  if (status === 422 && wire === "NEEDS_PLACEMENT") return { code: "INVALID_REQUEST", detail: R.placement, refusal: true };
  if (status === 404) return { code: "NOT_FOUND", detail: R.notFound };
  return undefined;
}

/**
 * A custom table's definition; storage details (slots, keys of moved values) are dropped. An
 * ambiguous one is refused before anything is projected from it: a column name or key that
 * appears twice, or a relation sharing a name with a column or another relation, could otherwise
 * let a value through under a non-personal twin of a personal column.
 */
function parseTableSchema(value: unknown): TableRecordSchema {
  const parsed = parseTableSchemaFields(value);
  const unique = (names: string[]) => new Set(names).size === names.length;
  const columnNames = parsed.columns.map(c => c.name);
  if (!unique(columnNames) || !unique(parsed.columns.map(c => c.key)) ||
      !unique([...columnNames, ...parsed.relations.map(r => r.name)])) {
    throw new Malformed("type has duplicate or colliding names");
  }
  return parsed;
}

function parseTableSchemaFields(value: unknown): TableRecordSchema {
  const table = record(value, "type");
  const version = int(table.version, "type.version");
  if (version < 1) throw new Malformed("type.version is not valid");
  return {
    id: text(table.id, "type.id", UUID).toLowerCase(),
    label: text(table.label, "type.label"),
    version,
    columns: list(table.columns, "type.columns").map(raw => {
      const column = record(raw, "column");
      const enumValues = column.enum === undefined
        ? undefined : list(column.enum, "column.enum").map(v => text(v, "column.enum"));
      return {
        key: text(column.key, "column.key", COLUMN_KEY),
        name: text(column.name, "column.name", COLUMN_NAME),
        label: text(column.label, "column.label"),
        type: oneOf(column.type, COLUMN_TYPES, "column.type"),
        required: bool(column.required, "column.required"),
        personal: bool(column.personal, "column.personal"),
        ...(enumValues ? { enum: enumValues } : {}),
      };
    }),
    relations: list(table.relations, "type.relations").map(raw => {
      const relation = record(raw, "relation");
      return {
        name: text(relation.name, "relation.name", COLUMN_NAME),
        toKind: oneOf(relation.toKind, TABLE_TARGET_KINDS, "relation.toKind"),
      };
    }),
  };
}

/** One row; each link keeps its relation, kind and reference only (its label and href are dropped). */
function parseTableRow(value: unknown): TableRowRecord {
  const row = record(value, "record");
  const values: TableRowRecord["values"] = {};
  for (const [name, cell] of Object.entries(record(row.values, "record.values"))) {
    if (!COLUMN_NAME.test(name)) throw new Malformed("record.values is not valid");
    if (cell === null || typeof cell === "string" || typeof cell === "boolean" ||
        (typeof cell === "number" && Number.isFinite(cell))) {
      values[name] = cell;
    } else {
      throw new Malformed("record.values is not valid");
    }
  }
  return {
    id: text(row.id, "record.id", UUID).toLowerCase(),
    typeId: text(row.typeId, "record.typeId", UUID).toLowerCase(),
    typeVersion: int(row.typeVersion, "record.typeVersion"),
    values,
    links: list(row.relations, "record.relations").map(raw => {
      const link = record(raw, "relation");
      return {
        relation: text(link.relation, "relation.relation", COLUMN_NAME),
        toKind: oneOf(link.toKind, TABLE_TARGET_KINDS, "relation.toKind"),
        ref: text(link.ref, "relation.ref", INFEROPS_REF),
      };
    }),
  };
}

/**
 * An `object.embed` answer for `widget`: the definition and its rows, each row of that table and
 * that version (InferOps checks this too; a mismatch is not trusted either way).
 */
function parseTableRead(body: unknown, widget: "table-view" | "record-card"): TableRead {
  const answer = record(body, "response");
  if (answer.widget !== widget) throw new Malformed("another widget was returned");
  const table = parseTableSchema(answer.type);
  const rows = widget === "table-view"
    ? list(answer.records, "records").map(parseTableRow)
    : [parseTableRow(answer.record)];
  if (rows.some(r => r.typeId !== table.id || r.typeVersion !== table.version)) {
    throw new Malformed("a record of another table or version was returned");
  }
  return { table, rows };
}

/** The message of InferOps' error envelope, if it has one (`{error: {message}}`). */
function wireMessage(body: unknown): string | null {
  try {
    let message = record(record(body, "response").error, "error").message;
    return typeof message === "string" ? message : null;
  } catch {
    return null;
  }
}

function wireCode(body: unknown): string | null {
  try {
    return text(record(record(body, "response").error, "error").code, "error.code", WIRE_CODE);
  } catch {
    return null;
  }
}

/** Whether a 403 body is a workflow-policy refusal (`details.decision`) rather than a permission. */
function isPolicyRefusalBody(body: unknown): boolean {
  try {
    const details = record(record(record(body, "response").error, "error").details, "details");
    return "decision" in details;
  } catch {
    return false;
  }
}

const POLICY_REFUSED = "InferOps' workflow policy does not allow this change.";

const FAILURE_DETAIL: Record<InferOpsErrorCode, string> = {
  NOT_FOUND: "InferOps has no such item.",
  STALE_REVISION: "The issue changed in InferOps. Read it again.",
  WORKFLOW_MISMATCH: "The target state belongs to another workflow than the issue.",
  INVALID_STATE: "The target state is not part of this project.",
  IDEMPOTENCY_CONFLICT: "This idempotency key was already used for a different change.",
  INVALID_REQUEST: "InferOps rejected the request as malformed.",
  CONFLICT: "InferOps refused the change in the issue's current condition.",
  RUN_ACTIVE: "The issue already has a queued or running coding run.",
  UNAUTHORIZED: "InferOps rejected this connection's credential. Reconnect InferOps.",
  FORBIDDEN: "This connection is not permitted to do that in InferOps.",
  UNAVAILABLE: "InferOps could not be reached or returned an unusable response.",
  // Never mapped from a response: the gatekeeper raises it itself (enablement.ts).
  DISABLED: "InferOps is turned off for this deployment.",
  EXPIRED: "This proposal expired before it was decided. Ask the Dot again.",
  // Never mapped from a response: the person's credential refuses it before sending (FAC-135).
  OTHER_COMPANY: "This InferOS belongs to another company. In InferLab, choose the company this InferOS is for, then sign in again.",
};

/** The Dot's own refusals (FAC-133), each in one fixed sentence: never InferOps' words. */
const DOT_DETAIL = {
  conversation: "No such Dot conversation of yours.",
  selection: "The page or record isn't one you can open.",
  forbidden: "Your InferOps access doesn't allow this here.",
  running: "Another turn of this conversation is still running. Wait for it, or cancel it.",
  unavailable: "Your Dot can't run now. Try again later.",
  proposal: "No such proposal in this conversation.",
  decided: "This proposal was already decided.",
} as const;

/** A Dot request's failure: its own sentence per cause, so nothing from InferOps is passed on. */
function dotFailure(status: number, wire: string | null): SendFailure | undefined {
  if (status === 404) {
    return wire === "RESOURCE_UNAVAILABLE"
      ? { code: "NOT_FOUND", detail: DOT_DETAIL.selection, refusal: true }
      : wire === "PROPOSAL_NOT_FOUND"
        ? { code: "NOT_FOUND", detail: DOT_DETAIL.proposal, refusal: true }
        : { code: "NOT_FOUND", detail: DOT_DETAIL.conversation, refusal: true };
  }
  if (status === 403) return { code: "FORBIDDEN", detail: DOT_DETAIL.forbidden, refusal: true };
  if (status === 409) {
    if (wire === "PROPOSAL_EXPIRED") return { code: "EXPIRED", detail: FAILURE_DETAIL.EXPIRED, refusal: true };
    if (wire === "PROPOSAL_DECIDED") return { code: "CONFLICT", detail: DOT_DETAIL.decided, refusal: true };
    return { code: "CONFLICT", detail: DOT_DETAIL.running, refusal: true };
  }
  if (status === 503) return { code: "UNAVAILABLE", detail: DOT_DETAIL.unavailable };
  return undefined;
}

/** Refuse an id that isn't a UUID before it can reach a Dot request's path. */
function dotIds(...ids: string[]): void {
  for (const value of ids) if (!UUID.test(value)) throw new InferOpsError("NOT_FOUND", DOT_DETAIL.conversation);
}

/** `{proposal}` naming exactly `proposalId`, else the answer is malformed. */
function onlyProposal(raw: unknown, proposalId: string): DotProposalWire {
  const proposal = parseDotProposal((raw as { proposal?: unknown } | null)?.proposal);
  if (proposal.id !== proposalId.toLowerCase()) throw new DotMalformed("another proposal was returned");
  return proposal;
}

/** A Dot answer's parse: a shape InferOps didn't declare is UNAVAILABLE, never read as data. */
function dotParsed<T>(operation: string, body: unknown, parse: (body: unknown) => T): T {
  try {
    return parse(body);
  } catch (error) {
    if (!(error instanceof DotMalformed)) throw error;
    // The message names a field, never its value.
    logger.error("InferOps response did not match the contract", { event: "http.response.malformed", operation, error });
    throw new InferOpsError("UNAVAILABLE", FAILURE_DETAIL.UNAVAILABLE);
  }
}

/**
 * The statuses with which InferOps refuses a write before it takes effect, when the body is its
 * error envelope (see `WriteStage`); a 401 needs no envelope.
 */
const REFUSAL_STATUSES: ReadonlySet<number> = new Set([400, 403, 404, 409]);

/**
 * Run what a write does before sending it (its checks, and the reads that scope it); whatever that
 * throws failed before anything was sent.
 */
async function beforeSending<T>(checks: () => Promise<T>): Promise<T> {
  try {
    return await checks();
  } catch (error) {
    throw atStage(error, "unsent");
  }
}

/** `error` with another code and detail, keeping what it proves (see `InferOpsErrorFacts`). */
function restated(error: InferOpsError, code: InferOpsErrorCode, detail: string): InferOpsError {
  return new InferOpsError(code, detail, error.facts);
}

/** What InferOps' refusal of a widget index write says: only `configuration:publish` lists a widget. */
export const WIDGET_INDEX_FORBIDDEN =
  "InferOps refused: listing widgets for your company needs the shared configuration publish permission in this workspace.";

// A widget index write's own refusals: a 403 is the permission (any other cause reads the same, so
// nothing tells them apart); a 400 or 422 is a definition InferOps would not take.
function widgetIndexFailure(status: number): SendFailure | undefined {
  if (status === 403) return { code: "FORBIDDEN", detail: WIDGET_INDEX_FORBIDDEN, refusal: true };
  if (status === 400 || status === 422) {
    return { code: "INVALID_REQUEST", detail: "InferOps would not take this widget definition.", refusal: true };
  }
  return undefined;
}

// A widget pointer InferOps accepts: an id of 1 to 128 characters and a version from 1.
function checkWidgetPointer(sourceId: string, sourceVersion: number): void {
  if (typeof sourceId !== "string" || sourceId.length < 1 || sourceId.length > 128) {
    throw new InferOpsError("INVALID_REQUEST", "A widget's Blueprint id must be 1 to 128 characters.");
  }
  if (!Number.isSafeInteger(sourceVersion) || sourceVersion < 1) {
    throw new InferOpsError("INVALID_REQUEST", "A widget's Blueprint version must be a positive integer.");
  }
}

// A definition InferOps accepts: a pointer as above, a title of 1 to 120 characters and a purpose
// of 1 to 2000, after trimming, as `widget.publish` checks them.
function checkWidgetDefinition(entry: WidgetDefinitionWrite): void {
  checkWidgetPointer(entry.sourceId, entry.sourceVersion);
  const title = entry.title.trim().length;
  const purpose = entry.purpose.trim().length;
  if (title < 1 || title > 120) throw new InferOpsError("INVALID_REQUEST", "A widget's title must be 1 to 120 characters.");
  if (purpose < 1 || purpose > 2000) throw new InferOpsError("INVALID_REQUEST", "A widget's purpose must be 1 to 2000 characters.");
}

/** The gatekeeper code for a failed response, from its status and InferOps error code. */
function failureCode(status: number, code: string | null): InferOpsErrorCode {
  if (status === 401) return "UNAUTHORIZED";
  if (status === 403) return "FORBIDDEN";
  if (status === 404) return "NOT_FOUND";
  if (status === 409) {
    // `STALE_VERSION` is the Wiki's name for it (a page's version, rather than an issue's revision).
    if (code === "STALE_VERSION") return "STALE_REVISION";
    return code === "STALE_REVISION" || code === "WORKFLOW_MISMATCH" || code === "RUN_ACTIVE"
      ? code : "CONFLICT";
  }
  if (status === 400) return "INVALID_REQUEST";
  return "UNAVAILABLE";
}

/** Parse a successful body; a shape mismatch is a provider failure. */
function parsed<T>(operation: string, body: unknown, parse: (body: unknown) => T): T {
  try {
    return parse(body);
  } catch (error) {
    if (!(error instanceof Malformed)) throw error;
    // The message names a field, never its value.
    logger.error("InferOps response did not match the contract", {
      event: "http.response.malformed", operation, error,
    });
    throw new InferOpsError("UNAVAILABLE", FAILURE_DETAIL.UNAVAILABLE);
  }
}

const MEMBER_TYPES = ["user", "service_account"] as const;
const PRODUCTS = ["inferops", "infermind"] as const;

/** One `member.list` member: exactly the provider's strict fields, the email only to be dropped. */
function parseWorkspaceMember(value: unknown): WorkspaceMemberRecord {
  const member = exactly(value, ["principalId", "type", "name", "email", "role", "deniedPermissions"], "member");
  return {
    principalId: text(member.principalId, "member.principalId", UUID).toLowerCase(),
    type: oneOf(member.type, MEMBER_TYPES, "member.type"),
    name: text(member.name, "member.name"),
    email: nullable(member.email, "member.email"),
    role: text(member.role, "member.role"),
    deniedPermissions: list(member.deniedPermissions, "member.deniedPermissions")
      .map(permission => text(permission, "member.deniedPermissions[]")),
  };
}

/** A `member.list` answer, strict like the provider's schema. */
function parseWorkspaceMembers(value: unknown): WorkspaceMembersRead {
  // Strict like the provider's schema: exactly its fields, so an added field is refused.
  const body = exactly(value, ["workspace", "members"], "response");
  const workspace = exactly(body.workspace, ["workspaceId", "workspaceName", "product"], "workspace");
  return {
    workspace: {
      workspaceId: text(workspace.workspaceId, "workspace.workspaceId", UUID).toLowerCase(),
      workspaceName: text(workspace.workspaceName, "workspace.workspaceName"),
      product: oneOf(workspace.product, PRODUCTS, "workspace.product"),
    },
    members: list(body.members, "members").map(parseWorkspaceMember),
  };
}

/** A refusal of either workflow-policy read (403, 404) as the one NOT_FOUND; anything else as it is. */
function workflowPolicyRefusal(error: unknown): unknown {
  const code = inferOpsCode(error);
  return code === "NOT_FOUND" || code === "FORBIDDEN" ? workflowPolicyNotFound() : error;
}

/** One workspace of the caller's tenant, as `GET /workspaces` lists it: its id and its slug. */
export type WorkspaceSlug = { workspaceId: string; slug: string };

/**
 * The slugs of the workspaces `token` can list (`GET /workspaces`, InferLab's principal lane, so
 * no workspace header). Slugs are what a resource URL names; the caller maps them onto the
 * memberships it already holds and never widens those. Throws an `InferOpsError` like every
 * request, `UNAVAILABLE` for a response that does not match.
 */
export async function listWorkspaceSlugs(baseUrl: string, token: string,
                                         fetcher: typeof fetch): Promise<WorkspaceSlug[]> {
  const operation = "workspace.list";
  let response: Response;
  try {
    response = await fetcher(`${baseUrl}/workspaces`, {
      method: "GET",
      headers: { accept: "application/json", authorization: `Bearer ${token}` },
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    logger.warn("InferOps request failed", {
      event: "http.request.failed", operation, status: 0, code: "UNAVAILABLE", error,
    });
    throw new InferOpsError("UNAVAILABLE", FAILURE_DETAIL.UNAVAILABLE);
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }
  if (!response.ok || body === undefined) {
    const code = response.ok ? "UNAVAILABLE" : failureCode(response.status, wireCode(body));
    logger.warn("InferOps request failed", {
      event: "http.request.failed", operation, status: response.status, code,
    });
    throw new InferOpsError(code, FAILURE_DETAIL[code]);
  }
  return parsed(operation, body, raw => list(raw, "workspaces").map(value => {
    const workspace = record(value, "workspace");
    const slug = text(workspace.slug, "workspace.slug");
    if (!isSlug(slug)) throw new Malformed("workspace.slug is not valid");
    return { workspaceId: text(workspace.id, "workspace.id", UUID).toLowerCase(), slug };
  }));
}

/** Who a credential acts as in one workspace, as `GET /auth/me` says: the kind of principal and its company. */
export type CallerPrincipal = { principalType: "user" | "service_account"; tenantId: string };

/**
 * Who `token` acts as in `workspaceId` (`GET /auth/me`, the workspace lane). Used to check a
 * service-account key before it is stored (FAC-102): never logs or returns the token. Throws an
 * `InferOpsError` like every request, `UNAVAILABLE` for a response that does not match.
 */
export async function readCallerPrincipal(baseUrl: string, token: string, workspaceId: string,
                                          fetcher: typeof fetch): Promise<CallerPrincipal> {
  const operation = "auth.me";
  let response: Response;
  try {
    response = await fetcher(`${baseUrl}/auth/me`, {
      method: "GET",
      headers: { accept: "application/json", authorization: `Bearer ${token}`, "x-workspace-id": workspaceId },
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    logger.warn("InferOps request failed", {
      event: "http.request.failed", operation, status: 0, code: "UNAVAILABLE", error,
    });
    throw new InferOpsError("UNAVAILABLE", FAILURE_DETAIL.UNAVAILABLE);
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }
  if (!response.ok || body === undefined) {
    const code = response.ok ? "UNAVAILABLE" : failureCode(response.status, wireCode(body));
    logger.warn("InferOps request failed", { event: "http.request.failed", operation, status: response.status, code });
    throw new InferOpsError(code, FAILURE_DETAIL[code]);
  }
  return parsed(operation, body, raw => {
    const me = record(raw, "me");
    const principalType = text(me.principalType, "me.principalType");
    if (principalType !== "user" && principalType !== "service_account") throw new Malformed("me.principalType is not known");
    return { principalType, tenantId: text(me.tenantId, "me.tenantId", UUID).toLowerCase() };
  });
}

// ---------------------------------------------------------------------------
// Host board snapshot (`project.board_snapshot`), kernel-only: see host-board.ts.

const SNAPSHOT_OPERATION = "project.board_snapshot";

/**
 * What InferOps answered a board snapshot read with, short of a 401 (which throws `UNAUTHORIZED`):
 * the parsed snapshot and its scope, or a refusal by bounded reason. Nothing InferOps said beyond
 * its status and error code is kept.
 */
export type BoardSnapshotAnswer =
  | { kind: "ok"; scope: HostBoardScope; snapshot: HostBoardSnapshot }
  | { kind: "refused"; reason: Exclude<HostBoardUnavailableReason, "disabled"> };

/** `value` as an object with exactly `keys`: the snapshot contract is strict, so nothing more. */
function exactly(value: unknown, keys: readonly string[], what: string): Record<string, unknown> {
  const object = record(value, what);
  const own = Object.keys(object);
  if (own.length !== keys.length || !keys.every(key => Object.hasOwn(object, key))) {
    throw new Malformed(`${what} does not have exactly its fields`);
  }
  return object;
}

/** A string of at most `max` UTF-16 code units, InferOps' own measure. */
function bounded(value: unknown, max: number, what: string): string {
  const string = text(value, what);
  if (string.length > max) throw new Malformed(`${what} is over its bound`);
  return string;
}

const L = HOST_BOARD_LIMITS;

function parseSnapshotIssue(value: unknown): HostBoardIssue {
  const issue = exactly(value, ["identifier", "title", "priority", "targetDate", "blocked"], "issue");
  return {
    identifier: bounded(issue.identifier, L.issueIdentifier, "issue.identifier"),
    title: bounded(issue.title, L.issueTitle, "issue.title"),
    priority: oneOf(issue.priority, PRIORITIES, "issue.priority"),
    targetDate: nullable(issue.targetDate, "issue.targetDate", DATE),
    blocked: bool(issue.blocked, "issue.blocked"),
  };
}

/**
 * The board snapshot envelope `{ scope, snapshot }`, checked against every published bound
 * (`BoardSnapshotResponseSchema`, which is strict): a board over any bound, or a field more or
 * less anywhere, is a provider failure, never a partial board.
 */
export function parseBoardSnapshotResponse(body: unknown): { scope: HostBoardScope; snapshot: HostBoardSnapshot } {
  const response = exactly(body, ["scope", "snapshot"], "response");
  const scope = exactly(response.scope, ["workspaceId", "projectId"], "scope");
  const snapshot = exactly(response.snapshot, ["project", "columns"], "snapshot");
  const project = exactly(snapshot.project, ["identifier", "name"], "snapshot.project");
  const rawColumns = list(snapshot.columns, "snapshot.columns");
  if (rawColumns.length > L.columns) throw new Malformed("snapshot.columns is over its bound");
  let total = 0;
  const columns = rawColumns.map((value): HostBoardColumn => {
    const column = exactly(value, ["label", "group", "issues"], "column");
    const issues = list(column.issues, "column.issues");
    if (issues.length > L.issuesPerColumn) throw new Malformed("column.issues is over its bound");
    total += issues.length;
    if (total > L.issues) throw new Malformed("snapshot issues are over their bound");
    return {
      label: bounded(column.label, L.columnLabel, "column.label"),
      group: oneOf(column.group, STATE_GROUPS, "column.group"),
      issues: issues.map(parseSnapshotIssue),
    };
  });
  return {
    scope: {
      workspaceId: text(scope.workspaceId, "scope.workspaceId", UUID).toLowerCase(),
      projectId: text(scope.projectId, "scope.projectId", UUID).toLowerCase(),
    },
    snapshot: {
      project: {
        identifier: bounded(project.identifier, L.projectIdentifier, "snapshot.project.identifier"),
        name: bounded(project.name, L.projectName, "snapshot.project.name"),
      },
      columns,
    },
  };
}

/**
 * The InferOps error codes a snapshot refusal may be logged under. Anything else InferOps sends is
 * logged as `other`: a provider-chosen code is provider text, and never reaches a log verbatim.
 */
const SNAPSHOT_LOGGED_CODES: ReadonlySet<string> = new Set([
  "NOT_FOUND", "SNAPSHOT_TOO_LARGE", "FORBIDDEN", "VALIDATION", "UNAUTHORIZED",
]);

/** The fixed local classification a snapshot failure is logged under. */
function snapshotLogCode(wire: string | null): string {
  if (wire === null) return "no_envelope";
  return SNAPSHOT_LOGGED_CODES.has(wire) ? wire : "other";
}

/** The reason a refused snapshot read reports, from its status and InferOps' error code. */
function snapshotRefusal(status: number, wire: string | null): BoardSnapshotAnswer {
  if (status === 404 && wire === "NOT_FOUND") return { kind: "refused", reason: "not-found" };
  if (status === 422 && wire === "SNAPSHOT_TOO_LARGE") return { kind: "refused", reason: "too-large" };
  if (status === 403 && wire !== null) return { kind: "refused", reason: "forbidden" };
  if (status === 400 && wire !== null) return { kind: "refused", reason: "invalid-target" };
  return { kind: "refused", reason: "provider" };
}

/**
 * Reads one board snapshot on InferOps' principal lane: `token` only, no workspace header, since
 * `ref` (built by the caller from a binding's props) names its own workspace. A body is read as a
 * stream and abandoned at the byte cap (256 KiB for a success, 4 KiB for an error envelope)
 * before it is buffered whole or parsed. A 401 throws `UNAUTHORIZED` (so the caller's credential
 * source can adjudicate and retry); every other outcome is returned. Logs carry the operation,
 * the status and a fixed local classification only (an allowlisted InferOps code, or `other`):
 * never the reference, the token, a body, a provider-chosen code or an error object.
 */
export async function fetchBoardSnapshot(baseUrl: string, token: string, ref: string,
                                         fetcher: typeof fetch): Promise<BoardSnapshotAnswer> {
  const fail = (status: number, code: string, answer: BoardSnapshotAnswer): BoardSnapshotAnswer => {
    logger.warn("InferOps request failed", {
      event: "http.request.failed", operation: SNAPSHOT_OPERATION, status, code,
    });
    return answer;
  };
  const provider: BoardSnapshotAnswer = { kind: "refused", reason: "provider" };
  let response: Response;
  try {
    response = await fetcher(`${baseUrl}/project/board-snapshot?${new URLSearchParams({ ref })}`, {
      method: "GET",
      headers: { accept: "application/json", authorization: `Bearer ${token}` },
      // A redirect is never followed: it would carry the credential to wherever it points.
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    // The cause can name the request's address; only the fact is logged.
    return fail(0, "unreachable", provider);
  }
  if (response.status === 401) {
    await response.body?.cancel().catch(() => undefined);
    logger.warn("InferOps request failed", {
      event: "http.request.failed", operation: SNAPSHOT_OPERATION, status: 401, code: "UNAUTHORIZED",
    });
    throw new InferOpsError("UNAUTHORIZED", FAILURE_DETAIL.UNAUTHORIZED);
  }
  const success = response.status === 200;
  let raw: string;
  try {
    raw = await readTextCapped(response, success ? L.bytes : L.errorBytes);
  } catch {
    // Over the cap (already cancelled), or the stream failed: nothing was parsed.
    return fail(response.status, "unreadable_body", provider);
  }
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    body = undefined;
  }
  if (!success) {
    const wire = body === undefined ? null : wireCode(body);
    return fail(response.status, snapshotLogCode(wire), snapshotRefusal(response.status, wire));
  }
  if (body === undefined) return fail(200, "not_json", provider);
  try {
    return { kind: "ok", ...parseBoardSnapshotResponse(body) };
  } catch {
    // Only the fixed classification is logged: no error object, field name or value.
    return fail(200, "malformed", provider);
  }
}

// ---------------------------------------------------------------------------
// Client

/**
 * A request's own reading of a failed response: the code and detail, and whether this status counts
 * as InferOps refusing the write (when it carries the envelope) beyond `REFUSAL_STATUSES`.
 */
type SendFailure = { code: InferOpsErrorCode; detail: string; refusal?: true };

type Send = {
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE"; path: string; body?: unknown; idempotencyKey?: string;
  /** A successful response may have no body (InferOps' answer for a missing Wiki item). */
  maybeEmpty?: boolean;
  /** Read a failed response before the shared mapping; undefined falls back to it. */
  failure?: (status: number, wire: string | null, body: unknown) => SendFailure | undefined;
  /**
   * Read the body through the streaming byte cap before any parsing: a successful one over it
   * throws `BodyTooLarge` (cancelled, nothing parsed), a failed one is capped at
   * `HOST_BOARD_LIMITS.errorBytes`. `received` is told how many bytes a successful body had.
   */
  capped?: { maxBytes: number; received: (bytes: number) => void };
};

/** A successful response over its request's byte cap: cancelled unread, so nothing was parsed. */
class BodyTooLarge extends InferOpsError {
  constructor() {
    super("UNAVAILABLE", FAILURE_DETAIL.UNAVAILABLE);
  }
}

/**
 * The InferOps HTTP data source for one connection: a fixed credential, or an endpoint whose
 * authority is fetched per request. `fetcher` is `inferLabFetch(env)` (`@inferos/gatekeeper-inferlab-kit/edge`) in the
 * worker and a fake in tests. Project keys are resolved to ids through the project list on every
 * use, so scope always follows what the connection can see now.
 */
export function openHttpInferOpsClient(
  connection: InferOpsConnection | InferOpsAuthorizedEndpoint, fetcher: typeof fetch,
): InferOpsClient {
  const authorize: Authorize = "authorize" in connection
    ? connection.authorize
    : operation => operation({ token: connection.token, workspaceId: connection.workspaceId });

  /** Send one request and return its parsed JSON body, or throw the mapped `InferOpsError`. */
  function request(operation: string, send: Send): Promise<unknown> {
    return authorize(authority => sendAs(authority, operation, send));
  }

  async function sendAs(authority: InferOpsAuthority, operation: string, send: Send):
      Promise<unknown> {
    const headers: Record<string, string> = {
      accept: "application/json",
      authorization: `Bearer ${authority.token}`,
      "x-workspace-id": authority.workspaceId,
    };
    if (send.body !== undefined) headers["content-type"] = "application/json";
    if (send.idempotencyKey) headers["x-idempotency-key"] = send.idempotencyKey;

    const unavailable = (status: number, error?: unknown) => {
      logger.warn("InferOps request failed", {
        event: "http.request.failed", operation, status, code: "UNAVAILABLE", error,
      });
      return new InferOpsError("UNAVAILABLE", FAILURE_DETAIL.UNAVAILABLE);
    };

    let response: Response;
    try {
      response = await fetcher(connection.baseUrl + send.path, {
        method: send.method,
        headers,
        body: send.body === undefined ? undefined : JSON.stringify(send.body),
        // A redirect is never followed: it would carry the credential to wherever it points.
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      throw unavailable(0, error);
    }
    let body: unknown;
    if (send.capped) {
      let raw = "";
      try {
        raw = await readTextCapped(response, response.ok ? send.capped.maxBytes : L.errorBytes);
      } catch (error) {
        if (response.ok && error instanceof ResponseTooLargeError) {
          logger.warn("InferOps request failed", {
            event: "http.request.failed", operation, status: response.status, code: "TOO_LARGE",
          });
          throw new BodyTooLarge();
        }
        // A failed response over its cap, or a stream that broke: nothing to parse, so the
        // status alone decides below.
      }
      if (response.ok) send.capped.received(new TextEncoder().encode(raw).byteLength);
      try {
        body = JSON.parse(raw);
      } catch {
        body = undefined;
      }
    } else {
      try {
        body = await response.json();
      } catch {
        body = undefined;
      }
    }
    if (!response.ok) {
      const wire = wireCode(body);
      const own = response.status === 401 ? undefined : send.failure?.(response.status, wire, body);
      const code = own?.code ?? failureCode(response.status, wire);
      logger.warn("InferOps request failed", {
        event: "http.request.failed", operation, status: response.status, code: wire ?? code,
      });
      const policy = own === undefined && code === "FORBIDDEN" && isPolicyRefusalBody(body);
      // A write InferOps refused before it took effect: any 401 (the auth layer turns the request
      // away), or one of the other refusal statuses (or one this request names) carrying InferOps'
      // own error envelope. Anything else (5xx, another status, a malformed or foreign body, a
      // redirect) proves nothing.
      const refused = response.status === 401 ||
        ((REFUSAL_STATUSES.has(response.status) || own?.refusal === true) && wire !== null);
      const stage = send.method !== "GET" && refused ? "refused" : undefined;
      throw new InferOpsError(code, own?.detail ?? (policy ? POLICY_REFUSED : FAILURE_DETAIL[code]),
                              { stage, policy });
    }
    if (body === undefined) {
      if (send.maybeEmpty) return null;
      throw unavailable(response.status);
    }
    return body;
  }

  /** A Wiki request: a 403 gets the one Wiki message, whichever cause InferOps had. */
  async function knowledge(operation: string, send: Send): Promise<unknown> {
    try {
      return await request(operation, send);
    } catch (error) {
      if (error instanceof InferOpsError && error.code === "FORBIDDEN") {
        throw restated(error, "FORBIDDEN", WIKI_FORBIDDEN);
      }
      throw error;
    }
  }

  async function readDocument(documentId: string): Promise<WikiDocumentHead> {
    // Also keeps anything that is not an id out of the request path (InferOps answers one with 500).
    if (!UUID.test(documentId)) throw documentNotFound();
    const body = await knowledge("wiki.document.get", {
      method: "GET", path: `/knowledge/documents/${documentId}`, maybeEmpty: true,
    });
    if (body === null) throw documentNotFound();
    return parsed("wiki.document.get", body, raw => {
      const head = parseDocumentHead(raw);
      if (head.id !== documentId.toLowerCase()) throw new Malformed("another document was returned");
      return head;
    });
  }

  async function readSection(sectionId: string): Promise<WikiSectionRecord> {
    if (!UUID.test(sectionId)) throw sectionNotFound();
    const body = await knowledge("wiki.section.get", {
      method: "GET", path: `/knowledge/sections/${sectionId}`, maybeEmpty: true,
    });
    if (body === null) throw sectionNotFound();
    return parsed("wiki.section.get", body, raw => {
      const section = parseSection(raw);
      if (section.id !== sectionId.toLowerCase()) throw new Malformed("another section was returned");
      return section;
    });
  }

  /**
   * One `object.embed` read. Its refusals (missing, another tenant or workspace, no grant, tables
   * turned off in InferOps) all read as one NOT_FOUND; a definition that changed during the read
   * (409) is read once more. The reference is logged by operation name only, never its text.
   */
  async function embed(
    operation: string, ref: string, widget: "table-view" | "record-card",
    isAsked: (read: TableRead) => boolean,
  ): Promise<TableRead> {
    const path = `/object/embed?${new URLSearchParams({ ref })}`;
    for (let attempt = 0; ; attempt++) {
      let body: unknown;
      try {
        body = await request(operation, { method: "GET", path });
      } catch (error) {
        const code = inferOpsCode(error);
        if (code === "NOT_FOUND" || code === "FORBIDDEN") throw tableNotFound();
        if (code === "INVALID_REQUEST") {
          throw new InferOpsError("INVALID_REQUEST", "InferOps cannot read the table with these options.");
        }
        if ((code === "STALE_REVISION" || code === "CONFLICT") && attempt === 0) continue;
        if (code === "STALE_REVISION" || code === "CONFLICT") {
          throw new InferOpsError("UNAVAILABLE", "The table changed while it was read. Try again.");
        }
        throw error;
      }
      return parsed(operation, body, raw => {
        const read = parseTableRead(raw, widget);
        if (!isAsked(read)) throw new Malformed("not the table, record or row count asked for");
        return read;
      });
    }
  }

  async function projects(): Promise<Project[]> {
    const body = await request("project.list", { method: "GET", path: "/project/projects" });
    return parsed("project.list", body, parseProjects);
  }

  async function project(projectKey: string): Promise<Project> {
    const found = (await projects()).find(p => p.identifier === projectKey);
    if (!found) throw new InferOpsError("NOT_FOUND", `No such project: ${projectKey}.`);
    return found;
  }

  /** The issue, provided it belongs to `projectKey`'s project; otherwise the one NOT_FOUND. */
  async function readIssue(projectKey: string, issueId: string): Promise<Issue> {
    // Also keeps anything that is not an id out of the request path.
    if (!UUID.test(issueId)) throw issueNotFound();
    const bound = await project(projectKey);
    let body: unknown;
    try {
      body = await request("issue.get", { method: "GET", path: `/project/issues/${issueId}` });
    } catch (error) {
      if (error instanceof InferOpsError && error.code === "NOT_FOUND") throw issueNotFound();
      throw error;
    }
    const { issue, projectId } = parsed("issue.get", body, raw => {
      const detail = record(raw, "response").issue;
      return {
        issue: parseIssue(detail),
        projectId: text(record(detail, "issue").projectId, "issue.projectId", UUID),
      };
    });
    if (projectId !== bound.id || issue.id.toLowerCase() !== issueId.toLowerCase()) {
      throw issueNotFound();
    }
    return issue;
  }

  /**
   * The issue's `issue.history`, after `readIssue` has placed it in `projectKey`'s project (so an
   * issue elsewhere is the same NOT_FOUND). InferOps pages it oldest first, so the newest entries
   * come last: each page goes straight into a rolling window of the newest ISSUE_ACTIVITY_LIMIT,
   * and only one page is held at a time. Each page is byte-capped before parsing, and sized to fit
   * the cap (see HISTORY_PAGE_SIZE). A history needing more than HISTORY_REQUESTS requests fails
   * UNAVAILABLE rather than show older entries as the latest.
   */
  async function readIssueActivity(projectKey: string, issueId: string): Promise<IssueActivity> {
    await readIssue(projectKey, issueId);
    const window = new ActivityWindow();
    let after: string | null = null;
    let size = HISTORY_PAGE_SIZE;
    for (let sent = 0; sent < HISTORY_REQUESTS; sent++) {
      const query = `limit=${size}${after ? `&afterSeq=${after}` : ""}`;
      let body: unknown;
      let bytes = 0;
      try {
        body = await request("issue.history", {
          method: "GET", path: `/project/issues/${issueId}/history?${query}`,
          capped: { maxBytes: HISTORY_PAGE_BYTES, received: received => { bytes = received; } },
        });
      } catch (error) {
        // Over the cap: the same cursor again for half as many, down to a single entry.
        if (error instanceof BodyTooLarge && size > 1) {
          size = Math.max(1, Math.floor(size / 2));
          continue;
        }
        if (error instanceof InferOpsError && error.code === "NOT_FOUND") throw issueNotFound();
        throw error;
      }
      const { entries, nextCursor } = parsed("issue.history", body, parseHistoryPage);
      window.add(entries);
      if (!nextCursor) return window.result();
      after = nextCursor;
      size = nextHistoryPageSize(entries.length, bytes);
    }
    throw new InferOpsError("UNAVAILABLE", "This issue's history is too long to show here.");
  }

  /** The run, provided its issue belongs to `projectKey`'s project; otherwise the one NOT_FOUND. */
  async function readRun(projectKey: string, runId: string): Promise<RunRecord> {
    if (!UUID.test(runId)) throw runNotFound();
    let body: unknown;
    try {
      body = await request("run.get", { method: "GET", path: `/project/runs/${runId}` });
    } catch (error) {
      if (error instanceof InferOpsError && error.code === "NOT_FOUND") throw runNotFound();
      throw error;
    }
    const run = parsed("run.get", body, raw => {
      const found = parseRun(record(raw, "response").run);
      if (found.id !== runId.toLowerCase()) throw new Malformed("another run was returned");
      return found;
    });
    // InferOps would hand out a run of any project in the workspace; its issue decides here.
    let issue: Issue;
    try {
      issue = await readIssue(projectKey, run.issueId);
    } catch (error) {
      if (error instanceof InferOpsError && error.code === "NOT_FOUND") throw runNotFound();
      throw error;
    }
    return { ...run, issueIdentifier: issue.identifier };
  }

  /**
   * One Dot turn (FAC-133): the only request whose answer streams, so it is sent without the request
   * timeout or a whole-body read. The relay bounds it instead (`DOT_RELAY_LIMITS`: a deadline, a
   * silence timeout and size caps). A refusal before the stream starts is mapped as every request's.
   */
  function streamDot(conversationId: string, run: DotRunRequest, onEvent: (event: DotEvent) => void,
                     signal?: AbortSignal): Promise<DotRunEnd> {
    return authorize(async authority => {
      const controller = new AbortController();
      const stop = () => controller.abort();
      const deadline = setTimeout(stop, DOT_RELAY_LIMITS.deadlineMs);
      signal?.addEventListener("abort", stop, { once: true });
      try {
        let response: Response;
        try {
          response = await fetcher(`${connection.baseUrl}/chatbot/conversations/${conversationId}/runs`, {
            method: "POST",
            headers: {
              accept: "text/event-stream", "content-type": "application/json",
              authorization: `Bearer ${authority.token}`, "x-workspace-id": authority.workspaceId,
            },
            body: JSON.stringify({
              runId: run.runId, prompt: run.prompt, context: [],
              ...(run.selection ? { selection: run.selection } : {}),
            }),
            redirect: "manual",
            signal: controller.signal,
          });
        } catch (error) {
          logger.warn("InferOps request failed", { event: "http.request.failed", operation: "chatbot.run", status: 0, code: "UNAVAILABLE", error });
          throw new InferOpsError("UNAVAILABLE", DOT_DETAIL.unavailable);
        }
        if (!response.ok) {
          let body: unknown;
          try {
            body = JSON.parse(await readTextCapped(response, L.errorBytes));
          } catch {
            body = undefined;
          }
          const wire = wireCode(body);
          const own = response.status === 401 ? undefined : dotFailure(response.status, wire);
          const code = own?.code ?? failureCode(response.status, wire);
          logger.warn("InferOps request failed", { event: "http.request.failed", operation: "chatbot.run", status: response.status, code: wire ?? code });
          throw new InferOpsError(code, own?.detail ?? FAILURE_DETAIL[code],
            { stage: response.status === 401 || (own?.refusal === true && wire !== null) ? "refused" : undefined });
        }
        // A replayed run id answers JSON, not a stream: nothing ran, so there is nothing to relay.
        if (!(response.headers.get("content-type") ?? "").includes("text/event-stream") || !response.body) {
          await response.body?.cancel().catch(() => {});
          return { kind: "cut" } satisfies DotRunEnd;
        }
        return await relayDotStream(response.body, onEvent, DOT_RELAY_LIMITS, controller.signal);
      } finally {
        clearTimeout(deadline);
        signal?.removeEventListener("abort", stop);
      }
    });
  }

  /** A Dot request: the id it names is checked before it can reach the path. */
  function dot(operation: string, send: Send): Promise<unknown> {
    return request(operation, { ...send, failure: dotFailure });
  }

  return {
    async createDotConversation() {
      const body = await dot("chatbot.conversation_create", { method: "POST", path: "/chatbot/conversations", body: {} });
      return dotParsed("chatbot.conversation_create", body, raw => {
        const id = (raw as { id?: unknown } | null)?.id;
        if (typeof id !== "string" || !UUID.test(id)) throw new DotMalformed("conversation.id is not a UUID");
        return { id: id.toLowerCase() };
      });
    },

    async readDotConversation(conversationId: string, before?: string): Promise<DotConversationWire> {
      dotIds(conversationId);
      const query = before === undefined ? "" : `?before=${encodeURIComponent(before)}`;
      const body = await dot("chatbot.conversation_get", { method: "GET", path: `/chatbot/conversations/${conversationId}${query}` });
      return dotParsed("chatbot.conversation_get", body, raw => {
        const read = parseDotConversation(raw);
        if (read.id !== conversationId.toLowerCase()) throw new DotMalformed("another conversation was returned");
        return read;
      });
    },

    async runDot(conversationId: string, run: DotRunRequest, onEvent: (event: DotEvent) => void,
                 signal?: AbortSignal): Promise<DotRunEnd> {
      dotIds(conversationId, run.runId);
      return streamDot(conversationId, run, onEvent, signal);
    },

    async cancelDotRun(conversationId: string, runId: string): Promise<void> {
      dotIds(conversationId, runId);
      await dot("chatbot.conversation_cancel", {
        method: "POST", path: `/chatbot/conversations/${conversationId}/runs/${runId}/cancel`, body: {},
      });
    },

    async listDotProposals(conversationId: string): Promise<DotProposalWire[]> {
      dotIds(conversationId);
      const body = await dot("chatbot.proposal_list", { method: "GET", path: `/chatbot/conversations/${conversationId}/proposals` });
      return dotParsed("chatbot.proposal_list", body, raw => {
        const proposals = (raw as { proposals?: unknown } | null)?.proposals;
        if (!Array.isArray(proposals)) throw new DotMalformed("proposals is not a list");
        return proposals.map(parseDotProposal);
      });
    },

    async confirmDotProposal(
      conversationId: string, proposalId: string, idempotencyKey: string, opts?: { runId?: string },
    ): Promise<DotDecisionWire> {
      await beforeSending(async () => dotIds(conversationId, proposalId));
      const body = await dot("chatbot.proposal_confirm", {
        method: "POST", path: `/chatbot/conversations/${conversationId}/proposals/${proposalId}/confirm`,
        body: opts?.runId !== undefined ? { runId: opts.runId } : {},
        idempotencyKey,
      });
      return dotParsed("chatbot.proposal_confirm", body, raw => parseDotDecision(raw, proposalId));
    },

    async recordDotRunOutcome(conversationId: string, proposalId: string, run: DotRunOutcomeWire): Promise<DotProposalWire> {
      await beforeSending(async () => dotIds(conversationId, proposalId));
      const body = await dot("chatbot.proposal_run_outcome", {
        method: "POST", path: `/chatbot/conversations/${conversationId}/proposals/${proposalId}/run-outcome`,
        body: {
          kind: run.kind, runId: run.runId, outcome: run.outcome, ranAs: run.ranAs,
          ...(run.reasonCode ? { reasonCode: run.reasonCode } : {}),
        },
      });
      return dotParsed("chatbot.proposal_run_outcome", body, raw => onlyProposal(raw, proposalId));
    },

    async declineDotProposal(conversationId: string, proposalId: string): Promise<DotDecisionWire> {
      await beforeSending(async () => dotIds(conversationId, proposalId));
      const body = await dot("chatbot.proposal_decline", {
        method: "POST", path: `/chatbot/conversations/${conversationId}/proposals/${proposalId}/decline`, body: {},
      });
      return dotParsed("chatbot.proposal_decline", body, raw => parseDotDecision(raw, proposalId));
    },

    async commentIssue(projectKey, issueId, comment, expectedRevision, idempotencyKey) {
      await beforeSending(async () => {
        if (!idempotencyKey || !REVISION.test(expectedRevision) || !comment.trim() || comment.length > 20_000) {
          throw new InferOpsError("INVALID_REQUEST", "A comment, expected revision and idempotency key are required.");
        }
        await readIssue(projectKey, issueId);
      });
      await request("issue.comment", {
        method: "POST", path: `/project/issues/${issueId}/comments`,
        body: { body: comment, kind: "comment", expectedIssueHeadSeq: expectedRevision }, idempotencyKey,
      });
    },

    async readServiceQuery(projectKey, name, options) {
      const query = serviceQuerySearch(name, options);
      const bound = await project(projectKey);
      query.set("projectId", bound.id);
      const body = await request("query.execute", { method: "GET", path: `/object/queries/${name}?${query}` });
      return parseServiceQuery(body, name, bound.id);
    },

    async listProjects(): Promise<ProjectSummary[]> {
      return (await projects()).map(({ identifier, name }) => ({ identifier, name }));
    },

    async hasProject(projectKey: string): Promise<boolean> {
      return (await projects()).some(p => p.identifier === projectKey);
    },

    async readProject(projectKey: string): Promise<ProjectSnapshot> {
      const bound = await project(projectKey);
      const body = await request("project.board", {
        method: "GET", path: `/project/board?projectId=${bound.id}`,
      });
      return parsed("project.board", body, raw => parseBoard(raw, bound));
    },

    readIssue,
    readIssueActivity,

    async transition(
      projectKey: string, issueId: string, toStateId: string, expectedRevision: Revision,
      idempotencyKey: string,
    ): Promise<Issue> {
      await beforeSending(async () => {
        if (!idempotencyKey) throw new InferOpsError("INVALID_REQUEST", "An idempotency key is required.");
        if (!REVISION.test(expectedRevision)) {
          throw new InferOpsError("INVALID_REQUEST", "The expected revision must be a decimal string.");
        }
        if (!UUID.test(toStateId)) throw new InferOpsError("INVALID_STATE", FAILURE_DETAIL.INVALID_STATE);
        // InferOps would move an issue of any project in the workspace; refuse it here first.
        await readIssue(projectKey, issueId);
      });
      let body: unknown;
      try {
        body = await request("issue.transition", {
          method: "POST",
          path: `/project/issues/${issueId}/transition`,
          body: { toStateId, expectedRevision },
          idempotencyKey,
        });
      } catch (error) {
        // InferOps answers a deleted issue and a state outside the issue's project alike.
        if (error instanceof InferOpsError && error.code === "NOT_FOUND") {
          throw restated(error, "NOT_FOUND", "The issue or the target state is no longer in this project.");
        }
        throw error;
      }
      return parsed("issue.transition", body, raw => {
        const moved = parseIssue(record(raw, "response").issue);
        if (moved.id.toLowerCase() !== issueId.toLowerCase()) {
          throw new Malformed("another issue was returned");
        }
        return moved;
      });
    },

    async createIssue(projectKey: string, issue: NewIssueRequest, idempotencyKey: string):
        Promise<Issue> {
      const bound = await beforeSending(async () => {
        if (!idempotencyKey) throw new InferOpsError("INVALID_REQUEST", "An idempotency key is required.");
        if (!UUID.test(issue.stateId)) throw new InferOpsError("INVALID_STATE", FAILURE_DETAIL.INVALID_STATE);
        return project(projectKey);
      });
      let body: unknown;
      try {
        body = await request("issue.create", {
          method: "POST",
          path: "/project/issues",
          // Only the named fields, so nothing else of the caller's can reach InferOps.
          body: {
            projectId: bound.id, title: issue.title, description: issue.description,
            priority: issue.priority, stateId: issue.stateId, workflow: issue.workflow,
          },
          idempotencyKey,
        });
      } catch (error) {
        if (error instanceof InferOpsError && error.code === "NOT_FOUND") {
          throw restated(error, "NOT_FOUND", "The project or the target state is no longer available.");
        }
        throw error;
      }
      return parsed("issue.create", body, raw => parseIssue(record(raw, "response").issue));
    },

    async updateIssue(
      projectKey: string, issueId: string, changes: IssueChanges, expectedRevision: Revision,
      idempotencyKey: string,
    ): Promise<Issue> {
      const { title, description, priority } = changes;
      await beforeSending(async () => {
        if (!idempotencyKey) throw new InferOpsError("INVALID_REQUEST", "An idempotency key is required.");
        if (!REVISION.test(expectedRevision)) {
          throw new InferOpsError("INVALID_REQUEST", "The expected revision must be a decimal string.");
        }
        if (title === undefined && description === undefined && priority === undefined) {
          throw new InferOpsError("INVALID_REQUEST", "An update must change at least one field.");
        }
        // InferOps would update an issue of any project in the workspace; refuse it here first.
        await readIssue(projectKey, issueId);
      });
      let body: unknown;
      try {
        body = await request("issue.update", {
          method: "PATCH",
          path: `/project/issues/${issueId}`,
          body: { title, description, priority, expectedRevision },
          idempotencyKey,
        });
      } catch (error) {
        if (error instanceof InferOpsError && error.code === "NOT_FOUND") {
          throw restated(error, "NOT_FOUND", issueNotFound().detail);
        }
        throw error;
      }
      return parsed("issue.update", body, raw => {
        const updated = parseIssue(record(raw, "response").issue);
        if (updated.id.toLowerCase() !== issueId.toLowerCase()) {
          throw new Malformed("another issue was returned");
        }
        return updated;
      });
    },

    async listRepos(): Promise<RepoRecord[]> {
      const body = await request("repo.list", { method: "GET", path: "/project/repos" });
      return parsed("repo.list", body, raw => list(record(raw, "response").repos, "repos").map(parseRepo));
    },

    async listRuns(projectKey: string, issueId?: string): Promise<RunRecord[]> {
      // The project's issues and their keys: one issue (scope-checked), or the whole board.
      const keys = new Map<string, string>();
      if (issueId !== undefined) {
        const issue = await readIssue(projectKey, issueId);
        keys.set(issue.id.toLowerCase(), issue.identifier);
      } else {
        const bound = await project(projectKey);
        const board = await request("project.board", {
          method: "GET", path: `/project/board?projectId=${bound.id}`,
        });
        for (const issue of parsed("project.board", board, raw => parseBoard(raw, bound)).issues) {
          keys.set(issue.id.toLowerCase(), issue.identifier);
        }
      }
      const query = new URLSearchParams({ limit: String(RUN_LIST_LIMIT) });
      if (issueId !== undefined) query.set("issueId", issueId);
      const body = await request("run.list", { method: "GET", path: `/project/runs?${query}` });
      const runs = parsed("run.list", body, raw => list(record(raw, "response").runs, "runs").map(parseRun));
      return runs.flatMap(run => {
        const issueIdentifier = keys.get(run.issueId);
        return issueIdentifier === undefined ? [] : [{ ...run, issueIdentifier }];
      });
    },

    readRun,

    async dispatchIssue(
      projectKey: string, issueId: string, dispatch: DispatchRequest, idempotencyKey: string,
    ): Promise<RunRecord> {
      const issue = await beforeSending(async () => {
        if (!idempotencyKey) throw new InferOpsError("INVALID_REQUEST", "An idempotency key is required.");
        if (!REVISION.test(dispatch.expectedRevision)) {
          throw new InferOpsError("INVALID_REQUEST", "The expected revision must be a decimal string.");
        }
        if (!UUID.test(dispatch.repoId)) {
          throw new InferOpsError("INVALID_REQUEST", "The repository id must be a UUID.");
        }
        // InferOps would dispatch an issue of any project in the workspace; refuse it here first.
        return readIssue(projectKey, issueId);
      });
      let body: unknown;
      try {
        body = await request("issue.dispatch", {
          method: "POST",
          path: `/project/issues/${issueId}/dispatch`,
          // Only the named fields: the `code` action, the repository, the ref and the revision.
          body: {
            action: "code", repoId: dispatch.repoId, baseRef: dispatch.baseRef,
            expectedRevision: dispatch.expectedRevision,
          },
          idempotencyKey,
        });
      } catch (error) {
        if (error instanceof InferOpsError && error.code === "NOT_FOUND") {
          throw restated(error, "NOT_FOUND", issueNotFound().detail);
        }
        throw error;
      }
      return parsed("issue.dispatch", body, raw => {
        const run = parseRun(record(raw, "response").run);
        if (run.issueId !== issueId.toLowerCase()) throw new Malformed("a run of another issue was returned");
        return { ...run, issueIdentifier: issue.identifier };
      });
    },

    async cancelRun(projectKey: string, runId: string, idempotencyKey: string): Promise<RunRecord> {
      const current = await beforeSending(async () => {
        if (!idempotencyKey) throw new InferOpsError("INVALID_REQUEST", "An idempotency key is required.");
        // The run must be one of this project's before InferOps is asked to stop it.
        return readRun(projectKey, runId);
      });
      let body: unknown;
      try {
        body = await request("run.cancel", {
          method: "POST", path: `/project/runs/${runId}/cancel`, body: {}, idempotencyKey,
        });
      } catch (error) {
        if (error instanceof InferOpsError && error.code === "NOT_FOUND") {
          throw restated(error, "NOT_FOUND", runNotFound().detail);
        }
        throw error;
      }
      return parsed("run.cancel", body, raw => {
        const run = parseRun(record(raw, "response").run);
        if (run.id !== current.id) throw new Malformed("another run was returned");
        return { ...run, issueIdentifier: current.issueIdentifier };
      });
    },

    async listDocuments(): Promise<WikiDocumentRecord[]> {
      const body = await knowledge("wiki.document.list", { method: "GET", path: "/knowledge/documents" });
      return parsed("wiki.document.list", body, raw => list(raw, "documents").map(parseDocument));
    },

    readDocument,

    async listDocumentRefs(): Promise<ReadonlyMap<string, string>> {
      // FAC-68: InferOps' own reference for each page, read from its company list, never built here.
      // An InferOps from before it (404), a refusal or an outage leaves pages without one.
      let body: unknown;
      try {
        body = await knowledge("wiki.document.refs", { method: "GET", path: "/knowledge/company/documents" });
      } catch {
        return new Map();
      }
      try {
        return parsed("wiki.document.refs", body, raw => {
          const refs = new Map<string, string>();
          for (const entry of list(record(raw, "response").documents, "documents")) {
            const { id, ref } = record(entry, "document");
            if (typeof id === "string" && UUID.test(id) && typeof ref === "string" && ref.length <= 600) {
              refs.set(id.toLowerCase(), ref);
            }
          }
          return refs;
        });
      } catch {
        return new Map();
      }
    },

    async readDocumentText(documentId: string): Promise<string | null> {
      if (!UUID.test(documentId)) return null;
      // No `maybeEmpty`: InferOps answers a page it will not show with `text: null`, so a 404 means
      // the read itself is missing (an InferOps before it) and must not pass as an empty page.
      const body = await knowledge("wiki.document.text", {
        method: "GET", path: `/knowledge/documents/${documentId}/text`,
      });
      return parsed("wiki.document.text", body, raw => {
        const text = record(raw, "response").text;
        if (text !== null && typeof text !== "string") throw new Malformed("text is not a string or null");
        return text;
      });
    },

    async searchWiki(query: string, limit: number): Promise<WikiSearchRecord[]> {
      // `query` and `limit` only: InferOps refuses any other parameter, and its seed size and graph
      // weight stay at its defaults (decision 4).
      const params = new URLSearchParams({ query, limit: String(limit) });
      let body: unknown;
      try {
        body = await knowledge("wiki.search", { method: "GET", path: `/knowledge/search?${params}` });
      } catch (error) {
        // A 404 is an InferOps without `knowledge.search`; it, a timeout (503 SEARCH_TIMEOUT), a
        // rate limit (429) and an outage are all "search unavailable", never an empty list.
        if (error instanceof InferOpsError && (error.code === "NOT_FOUND" || error.code === "UNAVAILABLE")) {
          throw restated(error, "UNAVAILABLE", SEARCH_UNAVAILABLE);
        }
        throw error;
      }
      return parsed("wiki.search", body, raw => {
        const hits = list(record(raw, "response").hits, "hits");
        if (hits.length > limit) throw new Malformed("more hits than the limit");
        return hits.map(parseSearchHit);
      });
    },

    async readStructure(): Promise<WikiStructureRecord> {
      const body = await knowledge("wiki.structure.get", { method: "GET", path: "/knowledge/wiki/structure" });
      return parsed("wiki.structure.get", body, parseStructure);
    },

    async updateDocument(
      documentId: string, changes: WikiPageChanges, expectedVersion: number, idempotencyKey: string,
    ): Promise<WikiPageWrite> {
      await beforeSending(async () => {
        if (!idempotencyKey) throw new InferOpsError("INVALID_REQUEST", "An idempotency key is required.");
        if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
          throw new InferOpsError("INVALID_REQUEST", "The expected version must be a positive integer.");
        }
        // Also keeps anything that is not an id out of the request path.
        if (!UUID.test(documentId)) throw documentNotFound();
      });
      let response: unknown;
      try {
        response = await knowledge("wiki.page.update", {
          method: "PATCH",
          path: `/knowledge/wiki/pages/${documentId}`,
          // Only the body and the version: the title and the page's place stay as they are.
          body: { body: changes.body, expectedVersion },
          idempotencyKey,
        });
      } catch (error) {
        const code = inferOpsCode(error);
        if (code === "NOT_FOUND") throw restated(error as InferOpsError, "NOT_FOUND", documentNotFound().detail);
        if (code === "STALE_REVISION") {
          throw restated(error as InferOpsError, "STALE_REVISION", "The page changed in InferOps. Read it again.");
        }
        throw error;
      }
      return parsed("wiki.page.update", response, raw => {
        const document = record(record(raw, "response").document, "document");
        const id = text(document.id, "document.id", UUID).toLowerCase();
        if (id !== documentId.toLowerCase()) throw new Malformed("another document was returned");
        return { id, version: int(document.version, "document.version") };
      });
    },

    async listSections(documentId: string): Promise<WikiSectionRecord[]> {
      // The page first: InferOps answers sections of an unknown page with an empty list.
      const document = await readDocument(documentId);
      const body = await knowledge("wiki.section.list", {
        method: "GET", path: `/knowledge/sections?documentId=${document.id}`,
      });
      return parsed("wiki.section.list", body, raw => list(raw, "sections").map(value => {
        const section = parseSection(value);
        if (section.documentId !== document.id) throw new Malformed("a section of another document was returned");
        return section;
      }));
    },

    readSection,

    async updateSection(sectionId: string, body: string, idempotencyKey: string):
        Promise<WikiSectionRecord> {
      await beforeSending(async () => {
        if (!idempotencyKey) throw new InferOpsError("INVALID_REQUEST", "An idempotency key is required.");
        // A section this workspace does not have is refused here: InferOps answers its PATCH with 500.
        await readSection(sectionId);
      });
      const response = await knowledge("wiki.section.update", {
        method: "PATCH",
        path: `/knowledge/sections/${sectionId}`,
        // Only the body: the tag and the wikilink sidecar stay as they are.
        body: { body },
        idempotencyKey,
      });
      return parsed("wiki.section.update", response, raw => {
        const updated = parseSection(raw);
        if (updated.id !== sectionId.toLowerCase()) throw new Malformed("another section was returned");
        return updated;
      });
    },

    async listProposals(state?: WikiProposalState): Promise<WikiProposalRecord[]> {
      if (state !== undefined && !PROPOSAL_STATES.includes(state)) {
        throw new InferOpsError("INVALID_REQUEST", "Not a Wiki proposal state.");
      }
      const query = state === undefined ? "" : `?${new URLSearchParams({ state })}`;
      let body: unknown;
      try {
        body = await knowledge("wiki.proposal.list", { method: "GET", path: `/knowledge/wiki/proposals${query}` });
      } catch (error) {
        if (inferOpsCode(error) === "NOT_FOUND") throw proposalNotFound();
        throw error;
      }
      return parsed("wiki.proposal.list", body, raw =>
        list(record(raw, "response").proposals, "proposals").map(parseProposal));
    },

    async readProposal(proposalId: string): Promise<WikiProposalRead> {
      // Also keeps anything that is not an id out of the request path.
      if (!UUID.test(proposalId)) throw proposalNotFound();
      let body: unknown;
      try {
        body = await knowledge("wiki.proposal.get", { method: "GET", path: `/knowledge/wiki/proposals/${proposalId}` });
      } catch (error) {
        if (inferOpsCode(error) === "NOT_FOUND") throw proposalNotFound();
        throw error;
      }
      return parsed("wiki.proposal.get", body, raw => {
        const answer = record(raw, "response");
        const proposal = parseProposal(answer.proposal);
        if (proposal.id !== proposalId.toLowerCase()) throw new Malformed("another proposal was returned");
        return { proposal, freshness: parseFreshness(answer.freshness) };
      });
    },

    async approveProposal(proposalId: string, approval: WikiProposalApproval, idempotencyKey: string):
        Promise<WikiProposalRecord> {
      await beforeSending(async () => {
        if (!idempotencyKey) throw new InferOpsError("INVALID_REQUEST", "An idempotency key is required.");
        if (!SHA256.test(approval.proposalHash) || approval.sources.length === 0) {
          throw new InferOpsError("INVALID_REQUEST", "An approval names the proposal hash and its sources.");
        }
        if (!UUID.test(proposalId)) throw proposalNotFound();
      });
      // Not through `knowledge()`: its one 403 message would erase the difference between a
      // self-approval and a missing permission, which `approveFailure` keeps.
      const body = await request("wiki.proposal.approve", {
        method: "POST", path: `/knowledge/wiki/proposals/${proposalId}/approve`,
        body: {
          proposalHash: approval.proposalHash,
          sources: approval.sources.map(({ sectionId, version }) => ({ sectionId, version })),
        },
        // InferOps replays by principal and hash, not by this key; it is sent by convention only.
        idempotencyKey,
        failure: approveFailure,
      });
      return parsed("wiki.proposal.approve", body, raw => {
        const proposal = parseProposal(record(raw, "response").proposal);
        if (proposal.id !== proposalId.toLowerCase()) throw new Malformed("another proposal was returned");
        if (proposal.approvedHash !== approval.proposalHash) {
          throw new Malformed("the proposal was not approved at the hash sent");
        }
        return proposal;
      });
    },

    async listTables(): Promise<TableSummary[]> {
      const body = await request("object.type.list", { method: "GET", path: "/object/types" });
      return parsed("object.type.list", body, raw =>
        list(record(raw, "response").types, "types").map(value => {
          const table = record(value, "type");
          return { id: text(table.id, "type.id", UUID).toLowerCase(), label: text(table.label, "type.label") };
        }));
    },

    async readTable(host: string, tableId: string, options: TableReadOptions): Promise<TableRead> {
      if (!UUID.test(tableId)) throw tableNotFound();
      const query = new URLSearchParams({ limit: String(options.limit) });
      if (options.relatedTo !== undefined) query.set("relatedTo", options.relatedTo);
      // An answer about another table, or with more rows than asked for, is not trusted.
      return embed("object.table.read",
        `inferops://${host}/object/table-view/${tableId.toLowerCase()}?${query}`, "table-view",
        read => read.table.id === tableId.toLowerCase() && read.rows.length <= options.limit);
    },

    async holdsPermission(permission: string): Promise<boolean> {
      let body: unknown;
      try {
        body = await request("auth.permissions", {
          method: "GET", path: `/auth/permissions?permissions=${encodeURIComponent(permission)}`,
        });
      } catch (error) {
        const code = inferOpsCode(error);
        if (code === "NOT_FOUND" || code === "FORBIDDEN") return false;
        throw error;
      }
      // Only InferOps' decision for exactly the permission asked about counts.
      return parsed("auth.permissions", body, raw => {
        const decision = list(record(raw, "response").decisions, "decisions")
          .map((value, i) => record(value, `decisions[${i}]`))
          .find(d => d.permission === permission);
        if (!decision) throw new Malformed(`decisions has no entry for the permission asked about`);
        return bool(decision.allowed, "decisions.allowed");
      });
    },

    async publishWidgetDefinition(entry: WidgetDefinitionWrite): Promise<void> {
      await beforeSending(async () => checkWidgetDefinition(entry));
      const response = await request("widget.publish", {
        method: "PUT", path: "/knowledge/widget-definitions",
        body: { source: "inferos.blueprint", sourceId: entry.sourceId, sourceVersion: entry.sourceVersion,
                title: entry.title, purpose: entry.purpose, visibility: "company" },
        failure: widgetIndexFailure,
      });
      parsed("widget.publish", response, raw => {
        const definition = record(raw, "response");
        if (text(definition.sourceId, "sourceId") !== entry.sourceId ||
            int(definition.sourceVersion, "sourceVersion") !== entry.sourceVersion) {
          throw new Malformed("another widget definition was returned");
        }
      });
    },

    async searchWidgets(query: string, k: number): Promise<WidgetSearchResult> {
      const params = new URLSearchParams({ query, k: String(k) });
      let body: unknown;
      try {
        body = await request("widget.search", { method: "GET", path: `/knowledge/widget-search?${params}`,
          // InferOps' guard words a missing permission so; only that refusal means "may not search here".
          failure: (status, _wire, failed) => status === 403 && wireMessage(failed) === "Missing permission: knowledge:read"
            ? { code: "FORBIDDEN", detail: WIDGET_SEARCH_DENIED } : undefined });
      } catch (error) {
        // An InferOps without `widget.search` (404) and an outage both mean "can't search now".
        if (error instanceof InferOpsError && (error.code === "NOT_FOUND" || error.code === "UNAVAILABLE")) {
          throw restated(error, "UNAVAILABLE", WIDGET_SEARCH_UNAVAILABLE);
        }
        throw error;
      }
      return parsed("widget.search", body, raw => parseWidgetSearch(raw, k));
    },

    async withdrawWidgetDefinition(sourceId: string, sourceVersion: number): Promise<boolean> {
      await beforeSending(async () => checkWidgetPointer(sourceId, sourceVersion));
      const response = await request("widget.withdraw", {
        method: "DELETE",
        path: `/knowledge/widget-definitions/${encodeURIComponent(sourceId)}/${sourceVersion}`,
        failure: widgetIndexFailure,
      });
      return parsed("widget.withdraw", response, raw => bool(record(raw, "response").withdrawn, "withdrawn"));
    },

    async listWorkspaceMembers(workspaceId?: string): Promise<WorkspaceMembersRead> {
      // A plain GET, not the embed lane: `member.list` reads the X-Workspace-Id workspace only. Its
      // refusals (no grant, no member:read, an explicit deny, missing) read as one NOT_FOUND, as
      // `embed` does for tables, so the binding cannot be used to tell them apart.
      let body: unknown;
      try {
        body = await request("member.list", { method: "GET", path: "/workspace/members" });
      } catch (error) {
        const code = inferOpsCode(error);
        if (code === "NOT_FOUND" || code === "FORBIDDEN") throw membersNotFound();
        throw error;
      }
      // An answer about another workspace than the one asked for is not trusted.
      return parsed("member.list", body, raw => {
        const read = parseWorkspaceMembers(raw);
        if (workspaceId !== undefined && read.workspace.workspaceId !== workspaceId.toLowerCase()) {
          throw new Malformed("not the workspace asked for");
        }
        return read;
      });
    },

    async readWorkflowPolicy(projectKey: string): Promise<WorkflowHeadRecord> {
      // Exactly two GETs: the key is resolved in the bound workspace's own project list first,
      // because `workflow.get` answers a project id of another workspace as unconfigured rather
      // than refusing it. A refusal of either read (403, 404) and a key not in the list are one
      // NOT_FOUND, so the binding cannot be used to tell them apart; a 401 is the account's to
      // adjudicate (UNAUTHORIZED). The answer is parsed strictly against that project; a malformed,
      // ambiguous or foreign one is UNAVAILABLE, and only the operation is logged, never a value.
      let found: Project | undefined;
      try {
        found = (await projects()).find(p => p.identifier === projectKey);
      } catch (error) {
        throw workflowPolicyRefusal(error);
      }
      if (!found) throw workflowPolicyNotFound();
      let body: unknown;
      try {
        body = await request("workflow.get", {
          method: "GET", path: `/project/projects/${found.id}/workflow?workflow=content`,
        });
      } catch (error) {
        throw workflowPolicyRefusal(error);
      }
      return readWorkflowPolicyAnswer(body, found.id, () => {
        logger.error("InferOps response did not match the contract", {
          event: "http.response.malformed", operation: "workflow.get",
        });
      });
    },

    async readTableDefinition(_host: string, tableId: string): Promise<TableRecordSchema> {
      // `table.get` reads the X-Workspace-Id workspace, the one this client was opened for from
      // the host. Its refusals read as one NOT_FOUND, as `object.embed`'s do.
      if (!UUID.test(tableId)) throw tableNotFound();
      let body: unknown;
      try {
        body = await request("object.type.get", { method: "GET", path: `/object/types/${tableId.toLowerCase()}` });
      } catch (error) {
        const code = inferOpsCode(error);
        if (code === "NOT_FOUND" || code === "FORBIDDEN") throw tableNotFound();
        throw error;
      }
      return parsed("object.type.get", body, raw => {
        const table = parseTableSchema(record(raw, "response").type);
        if (table.id !== tableId.toLowerCase()) throw new Malformed("not the table asked for");
        return table;
      });
    },

    async readTableRow(host: string, recordId: string): Promise<TableRead> {
      if (!UUID.test(recordId)) throw tableNotFound();
      return embed("object.row.read",
        `inferops://${host}/object/record-card/${recordId.toLowerCase()}`, "record-card",
        read => read.rows[0]?.id === recordId.toLowerCase());
    },

    /** Nothing is held for a remote service. */
    async forget(): Promise<void> {},
  };
}
