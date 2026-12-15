import { inferLabFetch, originOf, type InferLabOriginLike } from "@gadgets/gatekeeper-kit/inferlab-edge";
import { readTextCapped } from "@gadgets/gatekeeper-kit/response-body";
import { validateDiscoveryEditorAction, type DiscoveryEditorAction, type DiscoveryEditorEntry,
  type DiscoveryEditorReply } from "@gadgets/workshop-shared/discovery-editor";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const objectKeyPattern = /^[0-9a-f]{64}\.(?:0|[1-9][0-9]*)$/;
const malformed = () => new Error("Discovery owner returned an invalid response.");
/** The operations connection was disconnected, or InferOps ended it (401). */
export const CONNECTION_ENDED = "Your InferLab operations connection has ended. Reconnect it in the Workshop.";
const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw malformed();
  return value as Record<string, unknown>;
};
const exact = (value: unknown, fields: string[]): Record<string, unknown> => {
  const row = record(value);
  if (Object.keys(row).length !== fields.length || Object.keys(row).some(key => !fields.includes(key))) throw malformed();
  return row;
};
const text = (value: unknown, max: number): string => {
  if (typeof value !== "string" || !value || value.length > max) throw malformed();
  return value;
};
const integer = (value: unknown, min = 0): number => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) throw malformed();
  return value;
};
const items = (value: unknown, max: number): unknown[] => {
  if (!Array.isArray(value) || value.length > max) throw malformed();
  return value;
};
const revision = (value: unknown) => value === null ? null : integer(record(value).revision, 1);
const entryView = (value: unknown): DiscoveryEditorEntry => {
  const entry = exact(value, ['id','tenant_id','space_id','scope','definition','binding','editor','revision','digest','generation',
    'requested','indexed','status','failure_reason','created_at','updated_at']);
  const definition = exact(entry.definition, ['v','entry_key','source','object_key','target','title','purpose','aliases','examples','procedures']);
  const target = exact(definition.target, ['kind','key','parameters']);
  if (definition.v !== 1 || definition.source !== 'inferos' || target.kind !== 'app' || target.key !== 'root') throw malformed();
  exact(target.parameters, []);
  exact(entry.scope, ['environment','branch']);
  for (const field of ['aliases','examples','procedures']) for (const item of items(definition[field],20)) text(item,300);
  for (const reference of [entry.requested,entry.indexed]) if (reference !== null) {
    const ref = exact(reference,['request_id','entry_id','tenant_id','space_id','scope','revision','digest','generation','projection_epoch','binding']);
    if (!uuid.test(text(ref.request_id,36))) throw malformed();
  }
  const id = text(entry.id, 36), digest = text(entry.digest, 64), status = text(entry.status, 32);
  if (!uuid.test(id) || !/^[a-f0-9]{64}$/.test(digest) ||
    !["draft", "indexing", "keyword_ready", "semantic_ready", "needs_review", "failed", "withdrawn"].includes(status)) throw malformed();
  return {id, title: text(definition.title, 120), purpose: text(definition.purpose, 2000),
    revision: integer(entry.revision, 1), digest, generation: integer(entry.generation), status,
    requestedRevision: revision(entry.requested), indexedRevision: revision(entry.indexed)};
};

/**
 * The Workshop's discovery editor, spoken to the configured discovery owner with the person's own
 * operations connection (FAC-235, opened as an InferOS operations connection under FAC-435): never
 * the sign-in's session, which grants nothing. InferOps re-checks the person's current grant in the
 * Space on every call, so the connection never widens what they may do. `stillLive` reports whether
 * the connection is still installed; a request is not sent, or its answer used, once it is not.
 */
export const discoveryEditorRequest = async (
  target: InferLabOriginLike, owner: string | undefined, token: string, spaceId: string,
  objectKey: string, sourceInstance: string, action: DiscoveryEditorAction, stillLive: () => boolean,
): Promise<DiscoveryEditorReply> => {
  validateDiscoveryEditorAction(action);
  if (!owner || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(owner) ||
    ["constructor", "prototype", "__proto__"].includes(owner)) throw new Error("Discovery is not configured for this connection.");
  if (!uuid.test(spaceId) || !objectKeyPattern.test(objectKey) || objectKey.length > 128 ||
    !Number.isSafeInteger(Number(objectKey.split(".")[1]))) throw new Error("Invalid native discovery target.");
  const signal = AbortSignal.timeout(15_000);
  const request = async (path: string, method = "GET", body?: unknown) => {
    if (!stillLive() || signal.aborted) throw new Error(CONNECTION_ENDED);
    const url = new URL(path, originOf(target));
    url.searchParams.set("owner", owner);
    const response = await inferLabFetch(target)(url.href, {method, redirect: "manual", signal,
      headers: {authorization: `Bearer ${token}`, "x-space-id": spaceId, "content-type": "application/json"},
      ...(body === undefined ? {} : {body: JSON.stringify(body)})});
    const raw = await readTextCapped(response, 256 * 1024);
    if (!stillLive()) throw new Error(CONNECTION_ENDED);
    // Provider error text is never relayed: it could contain private metadata or credentials.
    if (!response.ok) throw new Error(response.status === 409 ? "The saved revision changed. Close and reopen before retrying." :
      response.status === 401 ? CONNECTION_ENDED :
      response.status === 403 || response.status === 404 ? "Discovery is not permitted for this app and Space." :
      "Discovery is unavailable. Reload to check the saved status.");
    try {
      const value = JSON.parse(raw);
      return exact(value, path.startsWith('/knowledge/discovery-keyword') ? ['mode','count','entries'] :
        path.startsWith('/knowledge/discovery-targets') ? ['current_projection_epoch','targets'] :
        method === 'GET' ? ['entries','next_offset'] : ['entry']);
    } catch { throw malformed(); }
  };
  if (action.kind === "search") {
    const response = await request(`/knowledge/discovery-keyword?query=${encodeURIComponent(action.query)}`);
    if (response.mode !== "keyword_only") throw malformed();
    integer(response.count);
    const results = items(response.entries, 20).map(value => {
      const row = record(value), definition = record(row.definition), binding = record(row.binding);
      const key = text(binding.object_key, 128), id = text(row.entry_id, 36);
      if (binding.source_instance !== sourceInstance || !uuid.test(id) || definition.source !== "inferos" || record(definition.target).kind !== "app" ||
        !objectKeyPattern.test(key) || definition.object_key !== key) throw malformed();
      const [workspaceId, workpieceId] = key.split(".");
      return {id, title: text(definition.title, 120), purpose: text(definition.purpose, 2000),
        revision: integer(row.revision, 1), workspaceId: workspaceId!, workpieceId: integer(Number(workpieceId))};
    });
    return {spaceId, environment: null, branch: null, entry: null, results};
  }
  const inventory = await request(`/knowledge/discovery-targets?gadgetIds=${encodeURIComponent(objectKey)}`);
  if (!items(inventory.targets, 100).some(value => {
    const item = record(value), destination = record(item.target);
    return item.source === "inferos" && item.object_key === objectKey && destination.kind === "app" && destination.key === "root";
  })) throw new Error("Discovery editing is not permitted for this app.");
  let existing: Record<string, unknown> | null = null;
  // Only this app's entries (the owner's `targetObject` filter), so the Space's other entries never
  // count; the object check below still holds against an owner that ignores the filter, and the
  // request deadline bounds the pages. No automatic enrollment, rename sync or implicit write.
  for (let offset = 0; ; offset += 100) {
    const response = await request(`/knowledge/discovery-entries?source=inferos&targetObject=${
      encodeURIComponent(objectKey)}&limit=100&offset=${offset}`);
    for (const value of items(response.entries, 100)) {
      const row = record(value), definition = record(row.definition), destination = record(definition.target);
      if (definition.source === "inferos" && definition.object_key === objectKey && destination.kind === "app" && destination.key === "root") {
        if (existing) throw new Error("Multiple definitions exist for this app. Use owner management.");
        existing = row;
      }
    }
    if (response.next_offset === null) break;
    if (response.next_offset !== offset + 100) throw malformed();
  }
  const base = "/knowledge/discovery-entries";
  if (action.kind === "save") {
    const definition = existing ? {...record(existing.definition), title: action.title, purpose: action.purpose} :
      {v: 1, entry_key: `native.${objectKey}`, source: "inferos", object_key: objectKey,
        target: {kind: "app", key: "root", parameters: {}}, title: action.title, purpose: action.purpose,
        aliases: [], examples: [], procedures: []};
    if ((existing === null) !== (action.expectedRevision === null)) throw new Error("Selection changed. Close and reopen before saving.");
    const result = existing ? await request(`${base}/${entryView(existing).id}`, "PATCH", {definition, expectedRevision: action.expectedRevision}) :
      await request(base, "POST", {definition});
    existing = record(result.entry);
  } else if (action.kind === "index" || action.kind === "withdraw") {
    if (!existing) throw new Error("Save a draft first.");
    const id = entryView(existing).id;
    if (action.kind === "withdraw") existing = record((await request(`${base}/${id}/withdrawals`, "POST", {expectedGeneration: action.generation})).entry);
    else {
      // Submit only. The owner's delivery job is the sole applier (FAC-480): the editor shows
      // requested, then indexed, by reading the entry's status again, never by applying here.
      existing = record((await request(`${base}/${id}/submissions`, "POST", {
        revision: action.revision, digest: action.digest, expectedGeneration: action.generation})).entry);
      if (!uuid.test(text(record(existing.requested).request_id, 36))) throw malformed();
    }
  }
  if (existing && record(existing.binding).source_instance !== sourceInstance) throw malformed();
  const scope = existing ? record(existing.scope) : null;
  if (existing && existing.space_id !== spaceId) throw malformed();
  return {spaceId, environment: scope ? text(scope.environment, 128) : null,
    branch: scope?.branch == null ? null : text(scope.branch, 200), entry: existing ? entryView(existing) : null, results: []};
};
