import {
  validateDiscoveryEditorTarget,
  type DiscoveryEditorAuditEvent,
  type DiscoveryEditorFields,
  type DiscoveryEditorListEntry,
  type DiscoveryEditorRequestRef,
  type DiscoveryEditorTarget,
  type DiscoveryOpened,
  type DiscoverySearchHit,
  type DiscoverySearchSummary,
  type DiscoverySourceMissingEntry,
} from "@gadgets/workshop-shared/discovery-editor";

export const malformed = () => new Error("Discovery owner returned an invalid response.");
export const record = (v: unknown): Record<string, unknown> => {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw malformed();
  return v as Record<string, unknown>;
};
export const exact = (v: unknown, keys: string[]) => {
  const row = record(v);
  if (Object.keys(row).length !== keys.length || Object.keys(row).some((k) => !keys.includes(k)))
    throw malformed();
  return row;
};
export const text = (v: unknown, max: number, empty = false): string => {
  if (typeof v !== "string" || (!empty && !v) || v.length > max) throw malformed();
  return v;
};
export const integer = (v: unknown, min = 0): number => {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min) throw malformed();
  return v;
};
export const items = (v: unknown, max: number): unknown[] => {
  if (!Array.isArray(v) || v.length > max) throw malformed();
  return v;
};
export const bool = (v: unknown): boolean => {
  if (typeof v !== "boolean") throw malformed();
  return v;
};
export const uuid = (v: unknown): string => {
  const s = text(v, 36);
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(s)) throw malformed();
  return s;
};
const digest = (v: unknown): string => {
  const s = text(v, 64);
  if (!/^[a-f0-9]{64}$/.test(s)) throw malformed();
  return s;
};
const revisionOrNull = (v: unknown): number | null => (v === null ? null : integer(v, 1));
/** A list row no source vouches for (FAC-482): exactly what removing it needs, nothing more. */
export const isSourceMissing = (v: unknown): boolean => record(v).source_missing !== undefined;
export const sourceMissingView = (v: unknown): DiscoverySourceMissingEntry => {
  const row = exact(v, ["source_missing", "entry"]);
  if (row.source_missing !== true) throw malformed();
  const e = exact(row.entry, [
    "id",
    "title",
    "status",
    "revision",
    "generation",
    "requested_revision",
    "indexed_revision",
    "updated_at",
  ]);
  return {
    id: uuid(e.id),
    title: text(e.title, 120),
    status: text(e.status, 32),
    revision: integer(e.revision, 1),
    generation: integer(e.generation),
    requestedRevision: revisionOrNull(e.requested_revision),
    indexedRevision: revisionOrNull(e.indexed_revision),
    updatedAt: text(e.updated_at, 40),
  };
};
export const targetView = (definition: Record<string, unknown>): DiscoveryEditorTarget => {
  const t = exact(definition.target, ["kind", "key", "parameters"]);
  if (
    definition.source !== "inferos" ||
    (t.kind !== "app" && t.kind !== "blueprint") ||
    t.key !== "root"
  )
    throw malformed();
  exact(t.parameters, []);
  return validateDiscoveryEditorTarget({
    kind: t.kind,
    objectKey: text(definition.object_key, 128),
  });
};
export const definitionView = (v: unknown): DiscoveryEditorFields => {
  const d = exact(v, [
    "v",
    "entry_key",
    "source",
    "object_key",
    "target",
    "title",
    "purpose",
    "aliases",
    "examples",
    "procedures",
  ]);
  if (d.v !== 1) throw malformed();
  targetView(d);
  return {
    title: text(d.title, 120),
    purpose: text(d.purpose, 2000),
    aliases: items(d.aliases, 20).map((v) => text(v, 120)),
    examples: items(d.examples, 20).map((v) => text(v, 300)),
    procedures: items(d.procedures, 20).map((v) => text(v, 128)),
  };
};
export const proceduresView = (v: unknown) =>
  items(v, 50).map((value) => {
    const row = exact(value, ["id", "title"]);
    return { id: uuid(row.id), title: text(row.title, 2000) };
  });
const reference = (v: unknown): DiscoveryEditorRequestRef | null => {
  if (v === null) return null;
  const r = exact(v, [
    "request_id",
    "entry_id",
    "tenant_id",
    "space_id",
    "scope",
    "revision",
    "digest",
    "generation",
    "projection_epoch",
    "binding",
  ]);
  return {
    requestId: uuid(r.request_id),
    revision: integer(r.revision, 1),
    digest: digest(r.digest),
    generation: integer(r.generation),
  };
};
export const managementView = (
  v: unknown,
  spaceId: string,
  sourceInstance: string,
): DiscoveryEditorListEntry => {
  const m = exact(v, [
    "entry",
    "current_binding",
    "source",
    "space",
    "scope",
    "audience_summary",
    "capabilities",
    "procedures",
    "requested_definition",
    "indexed_definition",
    "diff",
  ]);
  const e = exact(m.entry, [
    "id",
    "tenant_id",
    "space_id",
    "scope",
    "definition",
    "binding",
    "editor",
    "revision",
    "digest",
    "generation",
    "requested",
    "indexed",
    "status",
    "failure_reason",
    "created_at",
    "updated_at",
  ]);
  const definition = record(e.definition),
    saved = record(e.binding),
    binding = record(m.current_binding);
  const target = targetView(definition),
    source = exact(m.source, ["label", "target_label", "owner_label"]);
  const space = exact(m.space, ["id", "label"]),
    scope = exact(m.scope, ["environment", "branch"]);
  const capabilities = exact(m.capabilities, ["edit", "publish", "remove"]);
  const diff = exact(m.diff, ["draft_requested", "draft_indexed", "source_changed"]);
  if (
    e.space_id !== spaceId ||
    space.id !== spaceId ||
    binding.source_instance !== sourceInstance ||
    saved.source_instance !== sourceInstance ||
    binding.object_key !== target.objectKey ||
    saved.object_key !== target.objectKey ||
    binding.target_key !== "root" ||
    saved.target_key !== "root" ||
    record(e.scope).environment !== scope.environment ||
    record(e.scope).branch !== scope.branch
  )
    throw malformed();
  const requested = reference(e.requested),
    indexed = reference(e.indexed);
  return {
    spaceId,
    environment: text(scope.environment, 128),
    branch: scope.branch === null ? null : text(scope.branch, 200),
    context: {
      target,
      targetLabel: text(source.target_label, 120),
      sourceLabel: text(source.label, 120),
      ownerLabel: source.owner_label === null ? null : text(source.owner_label, 120),
      spaceLabel: text(space.label, 200),
      audience: text(m.audience_summary, 1000),
      canEdit: bool(capabilities.edit),
      canPublish: bool(capabilities.publish),
      canRemove: bool(capabilities.remove),
      sourceRevision: text(binding.source_revision, 128, true),
      bindingVersion: integer(binding.binding_version, 1),
      sourceChanged: bool(diff.source_changed),
    },
    entry: {
      ...definitionView(definition),
      id: uuid(e.id),
      revision: integer(e.revision, 1),
      digest: digest(e.digest),
      generation: integer(e.generation),
      status: text(e.status, 32),
      requestedRevision: requested?.revision ?? null,
      indexedRevision: indexed?.revision ?? null,
      requested,
      requestedFields:
        m.requested_definition === null ? null : definitionView(m.requested_definition),
      indexedFields: m.indexed_definition === null ? null : definitionView(m.indexed_definition),
      sourceRevision: text(saved.source_revision, 128, true),
      bindingVersion: integer(saved.binding_version, 1),
      updatedAt: text(e.updated_at, 40),
    },
  };
};
/** Parse a read-only target preview without inventing a saved entry. */
export const previewView = (v: unknown, spaceId: string, sourceInstance: string) => {
  const m = exact(v, [
    "target",
    "current_binding",
    "source",
    "space",
    "scope",
    "audience_summary",
    "capabilities",
    "procedures",
  ]);
  const target = targetView(record(m.target)),
    b = record(m.current_binding);
  const source = exact(m.source, ["label", "target_label", "owner_label"]),
    space = exact(m.space, ["id", "label"]);
  const scope = exact(m.scope, ["environment", "branch"]),
    c = exact(m.capabilities, ["edit", "publish", "remove"]);
  if (
    space.id !== spaceId ||
    b.source_instance !== sourceInstance ||
    b.object_key !== target.objectKey ||
    b.target_key !== "root"
  )
    throw malformed();
  return {
    environment: text(scope.environment, 128),
    branch: scope.branch === null ? null : text(scope.branch, 200),
    procedures: proceduresView(m.procedures),
    context: {
      target,
      targetLabel: text(source.target_label, 120),
      sourceLabel: text(source.label, 120),
      ownerLabel: source.owner_label === null ? null : text(source.owner_label, 120),
      spaceLabel: text(space.label, 200),
      audience: text(m.audience_summary, 1000),
      canEdit: bool(c.edit),
      canPublish: bool(c.publish),
      canRemove: bool(c.remove),
      sourceRevision: text(b.source_revision, 128, true),
      bindingVersion: integer(b.binding_version, 1),
      sourceChanged: false,
    },
  };
};
const auditActions = new Set<unknown>([
  "saved",
  "conflict",
  "submitted",
  "withdrawn",
  "invalidated",
  "indexed",
  "failed",
] satisfies DiscoveryEditorAuditEvent["action"][]);
const actorTypes = new Set<unknown>([
  "user",
  "service_account",
  "system",
] satisfies DiscoveryEditorAuditEvent["actorType"][]);
/** Keep who, when, which revision and why; drop the recorded definition and binding. */
const matchReasons = new Set<unknown>(["title", "alias", "lexical", "semantic"]);
const sourceStatuses = new Set<unknown>(["semantic", "keyword_only", "unavailable"]);
const searchSources = new Set<unknown>([
  "discovery.entry",
  "knowledge.document",
  "widget.registry",
  "widget.definition",
  "knowledge.mention",
]);
const entryOwners = new Set<unknown>(["inferos", "inferwork"]);
const reasonCode = (v: unknown): string => {
  if (typeof v !== "string" || !/^[a-z_]{1,40}$/.test(v)) throw malformed();
  return v;
};
/**
 * Parse a shared `discovery.search` answer. A preview answer is refused: the InferOS editor never
 * asks for one. Hits keep their shared rank; only InferOS entries become results.
 */
export const searchView = (
  v: unknown,
): { results: DiscoverySearchHit[]; search: DiscoverySearchSummary } => {
  const m = record(v);
  exact(m, "reason" in m ? [...searchKeys, "reason"] : searchKeys);
  if (m.preview !== false) throw malformed();
  const partial = bool(m.partial);
  if (m.mode !== "semantic" && m.mode !== "keyword_fallback") throw malformed();
  const reason = m.reason === undefined ? null : reasonCode(m.reason);
  let entries: DiscoverySearchSummary["entries"] = null;
  // One row per source, plus one naming an entry owner that did not answer while the other did
  // (FAC-487 finding 10). That row is only ever unavailable; the answering owners keep their row.
  for (const value of items(m.availability, searchSources.size + 1)) {
    const a = record(value);
    exact(a, ["source", "status", ...("reason" in a ? ["reason"] : []), ...("origin" in a ? ["origin"] : [])]);
    if (!searchSources.has(a.source) || !sourceStatuses.has(a.status)) throw malformed();
    if (a.reason !== undefined) reasonCode(a.reason);
    if (a.origin !== undefined) {
      if (a.source !== "discovery.entry" || a.status !== "unavailable" || !entryOwners.has(a.origin)) throw malformed();
      continue;
    }
    if (a.source === "discovery.entry") entries = a.status as DiscoverySearchSummary["entries"];
  }
  const results = items(m.hits, 20).flatMap((value): DiscoverySearchHit[] => {
    const h = record(value);
    exact(h, "indexed_revision" in h ? [...hitKeys, "indexed_revision"] : hitKeys);
    const t = exact(h.target, ["type", "id", "revision"]);
    const reasons = items(h.reasons, matchReasons.size);
    if (
      h.source !== "discovery.entry" ||
      (h.kind !== "app" && h.kind !== "blueprint") ||
      t.type !== "discovery_entry" ||
      !reasons.length ||
      !reasons.every((r) => matchReasons.has(r))
    )
      throw malformed();
    const hit: DiscoverySearchHit = {
      rank: integer(h.rank, 1),
      entryId: uuid(t.id),
      kind: h.kind,
      title: text(h.title, 120),
      excerpt: text(h.excerpt, 2000, true),
      reasons: reasons as DiscoverySearchHit["reasons"],
      indexedRevision: integer(t.revision, 1),
    };
    return h.origin === "inferos" ? [hit] : [];
  });
  return { results, search: { mode: m.mode, reason, partial, entries } };
};
const searchKeys = ["mode", "partial", "availability", "hits", "k", "preview"];
const hitKeys = [
  "key",
  "kind",
  "source",
  "origin",
  "title",
  "excerpt",
  "reasons",
  "rank",
  "target",
  "related",
];
/** Map a `discovery.open` answer to a native root; only InferOS gadget and blueprint addresses. */
export const openedView = (v: unknown): DiscoveryOpened => {
  const m = exact(v, ["kind", "address", "destination", "revision"]);
  const match =
    m.kind === "address" && typeof m.address === "string"
      ? /^inferops:\/\/[a-z0-9.-]{1,200}\/inferos\/(gadget|blueprint)\/([a-zA-Z0-9._-]{1,128})$/.exec(
          m.address,
        )
      : null;
  if (!match || match[1] !== m.destination) throw malformed();
  let target: DiscoveryEditorTarget;
  try {
    target = validateDiscoveryEditorTarget({
      kind: match[1] === "gadget" ? "app" : "blueprint",
      objectKey: match[2]!,
    });
  } catch {
    throw malformed();
  }
  return { target, revision: m.revision === null ? null : integer(m.revision) };
};
export const auditView = (v: unknown, entryId: string): DiscoveryEditorAuditEvent => {
  const required = [
    "id",
    "entry_id",
    "actor",
    "actor_type",
    "request",
    "action",
    "revision",
    "generation",
    "created_at",
    "definition",
    "digest",
    "binding",
  ];
  const row = record(v);
  exact(row, "failure_reason" in row ? [...required, "failure_reason"] : required);
  if (row.entry_id !== entryId || !auditActions.has(row.action) || !actorTypes.has(row.actor_type))
    throw malformed();
  const request = reference(row.request);
  return {
    id: uuid(row.id),
    action: row.action as DiscoveryEditorAuditEvent["action"],
    actorType: row.actor_type as DiscoveryEditorAuditEvent["actorType"],
    actor: uuid(row.actor),
    actorName: null,
    revision: integer(row.revision),
    generation: integer(row.generation),
    requestedRevision: request?.revision ?? null,
    failureReason:
      row.failure_reason === undefined || row.failure_reason === null
        ? null
        : text(row.failure_reason, 300),
    at: text(row.created_at, 40),
  };
};
