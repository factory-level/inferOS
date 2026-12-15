/** One independently selected root destination; no browser-authored route or authority claims. */
export interface DiscoveryEditorTarget {
  /** Native family within InferOS. */ kind: "app" | "blueprint";
  /** Fully qualified Gadget locator or independent Blueprint ID. */ objectKey: string;
}
/** Exactly one stored entry or new explicit source choice. */
export type DiscoveryEditorSelection =
  | { /** Durable authorized entry. */ entryId: string }
  | {
      /** Explicit source locator, independently verified by the owner. */ target: DiscoveryEditorTarget;
    };
/** Authored metadata only, with independently authorized procedure references. */
export interface DiscoveryEditorFields {
  /** Human-readable search title. */ title: string;
  /** Author-written purpose. */ purpose: string;
  /** Alternate names. */ aliases: string[];
  /** Author-written example queries. */ examples: string[];
  /** Opaque independently readable procedure IDs. */ procedures: string[];
}
/** Exact immutable selected request, distinct from the current draft. */
export interface DiscoveryEditorRequestRef {
  /** Persisted request identity. */ requestId: string;
  /** Selected revision. */ revision: number;
  /** Selected definition digest. */ digest: string;
  /** Selection/withdrawal watermark. */ generation: number;
}
/** Current independently authorized source and destination presentation. */
export interface DiscoveryEditorContext {
  /** Independent canonical target. */ target: DiscoveryEditorTarget;
  /** Native target display label. */ targetLabel: string;
  /** Safe source family label. */ sourceLabel: string;
  /** Source owner label, never substituted with the last editor. */ ownerLabel: string | null;
  /** Trusted destination display name. */ spaceLabel: string;
  /** Current authority intersection, not a member enumeration. */ audience: string;
  /** Current edit right. */ canEdit: boolean;
  /** Independent current publication right. */ canPublish: boolean;
  /** Independent current withdrawal right. */ canRemove: boolean;
  /** Current source revision. */ sourceRevision: string;
  /** Current binding version. */ bindingVersion: number;
  /** Current source differs from the saved binding. */ sourceChanged: boolean;
}
/** Durable authored entry; active and requested snapshots remain independent of its private draft. */
export interface DiscoveryEditorEntry extends DiscoveryEditorFields {
  /** Durable entry ID. */ id: string;
  /** Saved draft revision. */ revision: number;
  /** Saved draft digest. */ digest: string;
  /** Current generation watermark. */ generation: number;
  /** Owner publication state. */ status: string;
  /** Selected requested revision. */ requestedRevision: number | null;
  /** Active indexed revision. */ indexedRevision: number | null;
  /** Exact request for explicit version retry. */ requested: DiscoveryEditorRequestRef | null;
  /** Immutable requested metadata. */ requestedFields: DiscoveryEditorFields | null;
  /** Immutable active metadata. */ indexedFields: DiscoveryEditorFields | null;
  /** Saved source revision. */ sourceRevision: string;
  /** Saved binding version. */ bindingVersion: number;
  /** Durable last update. */ updatedAt: string;
}
/** Independent destination readiness, returned only by current management authority. */
export interface DiscoveryEditorReadiness {
  /** Overall status. */ status: string;
  /** Keyword destination state. */ keyword: string;
  /** Semantic destination state. */ semantic: string;
  /** Stored-vector readiness is not a semantic search result. */ mode: "keyword_only" | "semantic";
  /** Approved exact model, if any. */ model: string | null;
  /** Safe failure code. */ failureReason: string | null;
  /** Bounded application attempts. */ attempts: number;
}
/** Why shared search matched a hit; each is an independent ranking signal. */
export type DiscoverySearchMatch = "title" | "alias" | "lexical" | "semantic";
/**
 * One ranked shared `discovery.search` hit for an InferOS entry: exactly what people with access
 * to the Space find, never a private preview of a draft. It carries no route; opening it asks the
 * owner again with the `open` action.
 */
export interface DiscoverySearchHit {
  /** 1-based position among everything shared search returned, other sources included. */ rank: number;
  /** Matched durable entry. */ entryId: string;
  /** Native family of the matched root destination. */ kind: "app" | "blueprint";
  /** Indexed title. */ title: string;
  /** Indexed purpose. */ excerpt: string;
  /** Why it matched, never empty. */ reasons: DiscoverySearchMatch[];
  /** The indexed revision shared search matched. */ indexedRevision: number;
}
/** How shared search answered one test query; keyword fallback is never shown as semantic. */
export interface DiscoverySearchSummary {
  /** "semantic" only when at least one source ranked by meaning. */ mode: "semantic" | "keyword_fallback";
  /** Safe code for the fallback, such as "not_configured"; null when semantic. */ reason: string | null;
  /** A requested source did not answer, so results may be incomplete. */ partial: boolean;
  /** How the explicitly indexed entries answered; null when the Space has no entry source. */
  entries: "semantic" | "keyword_only" | "unavailable" | null;
}
/** What a selected hit opens now, resolved again under current authority. */
export interface DiscoveryOpened {
  /** Native root destination; arrival checks permission again. */ target: DiscoveryEditorTarget;
  /** The active revision that opens now, which may be newer than the hit's. */ revision: number | null;
}
/** Authorized editor list row, never a personal Outputs catalog entry. */
export interface DiscoveryEditorListEntry {
  /** Stored definition. */ entry: DiscoveryEditorEntry;
  /** Current source presentation and permissions. */ context: DiscoveryEditorContext;
  /** Trusted Space identifier. */ spaceId: string;
  /** Trusted environment. */ environment: string;
  /** Trusted branch. */ branch: string | null;
}
/**
 * An entry whose app or workspace InferOS told InferOps is gone (deleted, unlinked or moved, by its
 * signed signal) and that no source vouches for now. No target alone never makes one. Listed only
 * to someone who may remove entries from search in this Space, with only what removing it needs.
 */
export interface DiscoverySourceMissingEntry {
  /** Durable entry ID. */ id: string;
  /** Saved title. */ title: string;
  /** Owner publication state. */ status: string;
  /** Saved draft revision. */ revision: number;
  /** Current generation watermark, the removal's compare-and-swap token. */ generation: number;
  /** Selected requested revision. */ requestedRevision: number | null;
  /** Active indexed revision. */ indexedRevision: number | null;
  /** Durable last update. */ updatedAt: string;
}
/** Pure owner-local picker metadata; observed versions are CAS tokens, never authority. */
export interface DiscoveryBlueprintChoice {
  /** Independently owned template identity. */ id: string;
  /** Safe title from current native publication. */ title: string;
  /** Current independent binding version, zero if never bound. */ bindingVersion: number;
}
/** What happened to an entry, as InferOps' publication audit records it. */
export type DiscoveryEditorAuditAction =
  | "saved"
  | "conflict"
  | "submitted"
  | "withdrawn"
  | "invalidated"
  | "indexed"
  | "failed";
/** One audit event; authored metadata stays out, only who, when, which revision and why it failed. */
export interface DiscoveryEditorAuditEvent {
  /** Event identity. */ id: string;
  /** Recorded action. */ action: DiscoveryEditorAuditAction;
  /** Kind of principal that acted; the owner records system work, such as indexing, as "system". */
  actorType: "user" | "service_account" | "system";
  /** Opaque InferLab principal ID. */ actor: string;
  /**
   * The person's display name from this deployment's user directory, or null when the actor is
   * not a person, has no profile here, or the admin turned user search off.
   */
  actorName: string | null;
  /** Saved revision the event concerns, zero before the first save. */ revision: number;
  /** Selection/withdrawal watermark at the event. */ generation: number;
  /** Revision of the exact request the event concerns, if any. */ requestedRevision: number | null;
  /** Sanitized failure code from the owner, never upstream text. */ failureReason: string | null;
  /** When the owner recorded it. */ at: string;
}
/** Sanitized response; no source code, live data or credentials cross the bridge. */
export interface DiscoveryEditorReply {
  /** Derived destination Space. */ spaceId: string;
  /** Trusted environment. */ environment: string | null;
  /** Trusted branch. */ branch: string | null;
  /** Current entry or null before explicit save. */ entry: DiscoveryEditorEntry | null;
  /** Current target presentation, not an authorization cache. */ context: DiscoveryEditorContext | null;
  /** Current destination readiness, when an entry exists. */ readiness: DiscoveryEditorReadiness | null;
  /** Current authorized procedure choices. */ procedures: {
    /** Reference identity. */ id: string;
    /** Authorized title. */ title: string;
  }[];
  /** Current authorized editor list. */ entries: DiscoveryEditorListEntry[];
  /** List rows whose source InferOS signalled as gone; empty unless the action was "list". */
  missingEntries: DiscoverySourceMissingEntry[];
  /** Opaque list cursor. */ nextCursor: string | null;
  /** Owner-local eligible template locators, never installed instances. */ choices: DiscoveryBlueprintChoice[];
  /** Shared search hits for InferOS entries; empty unless the action was "search". */
  results: DiscoverySearchHit[];
  /** How shared search answered; null unless the action was "search". */
  search: DiscoverySearchSummary | null;
  /** What the selected hit opens now; null unless the action was "open". */
  opened: DiscoveryOpened | null;
  /** Audit events for the selected entry, newest first; empty unless the action was "history". */
  history: DiscoveryEditorAuditEvent[];
}
/** Native management commands; selection is omitted only for the current app compatibility entrypoint. */
export type DiscoveryEditorAction =
  | {
      /** Read owner-local template choices without binding or enrollment. */ kind: "choices";
      /** Last visible native ID. */ cursor: string | null;
    }
  | {
      /** Read without enrolling. */ kind: "load";
      /** Explicit entry or target. */ selection?: DiscoveryEditorSelection;
    }
  | {
      /** Save all authored fields. */ kind: "save";
      /** Exact existing selection. */ selection?: DiscoveryEditorSelection;
      /** Authored metadata. */ fields: DiscoveryEditorFields;
      /** Null creates a new selection. */ expectedRevision: number | null;
    }
  | {
      /** Queue only the exact saved revision. */ kind: "index";
      /** Explicit entry. */ selection?: DiscoveryEditorSelection;
      /** Saved revision. */ revision: number;
      /** Saved digest. */ digest: string;
      /** Current watermark. */ generation: number;
    }
  | {
      /** Withdraw without deleting the native app. */ kind: "withdraw";
      /** Explicit entry. */ selection?: DiscoveryEditorSelection;
      /** Current watermark. */ generation: number;
    }
  | {
      /** Retry precisely the selected historical version. */ kind: "retry";
      /** Explicit entry. */ selection: DiscoveryEditorSelection;
      /** Selected immutable request. */ request: DiscoveryEditorRequestRef;
    }
  | {
      /** Search authorized stored selections. */ kind: "list";
      /** Authored text query. */ query: string;
      /** Opaque page cursor. */ cursor: string | null;
    }
  | {
      /** Read independently authorized procedure choices. */ kind: "procedures";
      /** Title query. */ query: string;
      /** Opaque page cursor. */ cursor: string | null;
    }
  | {
      /** Explicit independent template binding; never enrolls a search entry. */ kind: "bind";
      /** Blueprint identity. */ blueprintId: string;
      /** Observed binding version or zero for unbound. */ expectedBindingVersion: number;
    }
  | {
      /** Read one saved entry's audit trail; requires current management authority. */ kind: "history";
      /** Explicit saved entry. */ selection: { /** Durable entry. */ entryId: string };
      /** Opaque page cursor from the previous reply's nextCursor. */ cursor: string | null;
    }
  | {
      /** Run shared `discovery.search` (never preview) over active entries, without indexing. */
      kind: "search";
      /** Plain query. */ query: string;
    }
  | {
      /** Resolve one search hit again under current authority; never a stored route. */ kind: "open";
      /** The hit's entry. */ entryId: string;
    }
  | {
      /** Take a source-missing entry out of search; it changes nothing else. */ kind: "remove";
      /** The listed entry. */ entryId: string;
      /** Its listed generation. */ generation: number;
    };

const integer = (value: unknown, min: number) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min;
const key = (value: unknown) =>
  typeof value === "string" &&
  /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value) &&
  !["constructor", "prototype", "__proto__"].includes(value);
const uuid = (value: unknown) =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const exact = (
  value: unknown,
  required: string[],
  optional: string[] = [],
): value is Record<string, unknown> =>
  !!value &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  required.every((k) => Object.hasOwn(value, k)) &&
  Object.keys(value).every((k) => required.includes(k) || optional.includes(k));
const bounded = (value: unknown, max: number) =>
  typeof value === "string" && !!value.trim() && value.length <= max;
const strings = (value: unknown, max: number) =>
  Array.isArray(value) && value.length <= 20 && value.every((v) => bounded(v, max));

/** Validate root locators without accepting parent/sibling enumeration or arbitrary routes. */
export const validateDiscoveryEditorTarget = (
  target: DiscoveryEditorTarget,
): DiscoveryEditorTarget => {
  if (
    !exact(target, ["kind", "objectKey"]) ||
    !["app", "blueprint"].includes(target.kind) ||
    !key(target.objectKey) ||
    (target.kind === "app" &&
      (!/^[a-f0-9]{64}\.(0|[1-9][0-9]*)$/.test(target.objectKey) ||
        !Number.isSafeInteger(Number(target.objectKey.split(".")[1]))))
  )
    throw new Error("Invalid discovery target.");
  return target;
};
/** Reject unknown claims and raw field bounds before transport; backend content admission remains required. */
export const validateDiscoveryEditorAction = (
  raw: DiscoveryEditorAction,
): DiscoveryEditorAction => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new Error("Invalid discovery action.");
  const allowed: Record<string, string[]> = {
    choices: ["kind", "cursor"],
    load: ["kind"],
    save: ["kind", "fields", "expectedRevision"],
    index: ["kind", "revision", "digest", "generation"],
    withdraw: ["kind", "generation"],
    retry: ["kind", "selection", "request"],
    list: ["kind", "query", "cursor"],
    procedures: ["kind", "query", "cursor"],
    bind: ["kind", "blueprintId", "expectedBindingVersion"],
    search: ["kind", "query"],
    open: ["kind", "entryId"],
    remove: ["kind", "entryId", "generation"],
    history: ["kind", "selection", "cursor"],
  };
  if (
    !Object.hasOwn(allowed, raw.kind) ||
    !exact(
      raw,
      allowed[raw.kind]!,
      ["load", "save", "index", "withdraw"].includes(raw.kind) ? ["selection"] : [],
    )
  )
    throw new Error("Invalid discovery action.");
  if ("selection" in raw && raw.selection !== undefined) {
    const s: unknown = raw.selection;
    if (exact(s, ["entryId"])) {
      if (!uuid(s.entryId)) throw new Error("Invalid entry.");
    } else if (raw.kind !== "history" && exact(s, ["target"]))
      validateDiscoveryEditorTarget(s.target as DiscoveryEditorTarget);
    else throw new Error("Invalid selection.");
  }
  if (
    raw.kind === "save" &&
    (!exact(raw.fields, ["title", "purpose", "aliases", "examples", "procedures"]) ||
      !bounded(raw.fields.title, 120) ||
      !bounded(raw.fields.purpose, 2000) ||
      !strings(raw.fields.aliases, 120) ||
      !strings(raw.fields.examples, 300) ||
      !strings(raw.fields.procedures, 128) ||
      !raw.fields.procedures.every(key) ||
      (raw.expectedRevision !== null && !integer(raw.expectedRevision, 1)))
  )
    throw new Error("Invalid discovery draft.");
  if (
    raw.kind === "index" &&
    (!integer(raw.revision, 1) || !/^[a-f0-9]{64}$/.test(raw.digest) || !integer(raw.generation, 0))
  )
    throw new Error("Invalid revision.");
  if (
    raw.kind === "retry" &&
    (!exact(raw.request, ["requestId", "revision", "digest", "generation"]) ||
      !uuid(raw.request.requestId) ||
      !integer(raw.request.revision, 1) ||
      !/^[a-f0-9]{64}$/.test(raw.request.digest) ||
      !integer(raw.request.generation, 0))
  )
    throw new Error("Invalid retry.");
  if (raw.kind === "withdraw" && !integer(raw.generation, 0))
    throw new Error("Invalid generation.");
  if (raw.kind === "bind" && (!key(raw.blueprintId) || !integer(raw.expectedBindingVersion, 0)))
    throw new Error("Invalid binding.");
  if (
    ["search", "list", "procedures"].includes(raw.kind) &&
    "query" in raw &&
    (typeof raw.query !== "string" ||
      raw.query.length > 200 ||
      (raw.kind === "search" && !raw.query.trim()))
  )
    throw new Error("Invalid query.");
  if ((raw.kind === "open" || raw.kind === "remove") && !uuid(raw.entryId))
    throw new Error("Invalid entry.");
  if (raw.kind === "remove" && !integer(raw.generation, 0)) throw new Error("Invalid generation.");
  if (raw.kind === "history" && raw.cursor !== null && !/^[1-9][0-9]{0,5}$/.test(raw.cursor))
    throw new Error("Invalid history cursor.");
  if (raw.kind === "choices" && raw.cursor !== null && !key(raw.cursor))
    throw new Error("Invalid native choices cursor.");
  if (
    "cursor" in raw &&
    raw.cursor !== null &&
    (typeof raw.cursor !== "string" || !raw.cursor || raw.cursor.length > 4096)
  )
    throw new Error("Invalid cursor.");
  return raw;
};
