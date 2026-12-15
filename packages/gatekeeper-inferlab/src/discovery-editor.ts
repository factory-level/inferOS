import {
  inferLabFetch,
  originOf,
  type InferLabOriginLike,
} from "@gadgets/gatekeeper-kit/inferlab-edge";
import { readTextCapped } from "@gadgets/gatekeeper-kit/response-body";
import {
  validateDiscoveryEditorAction,
  validateDiscoveryEditorTarget,
  type DiscoveryEditorAction,
  type DiscoveryEditorReply,
} from "@gadgets/workshop-shared/discovery-editor";
import {
  exact,
  record,
  text,
  integer,
  items,
  uuid,
  malformed,
  targetView,
  managementView,
  previewView,
  proceduresView,
  auditView,
} from "./discovery-editor-view";

/** Only the configured owner, current native Space and exact original session reach these paths. */
export const discoveryEditorRequest = async (
  origin: InferLabOriginLike,
  owner: string | undefined,
  token: string,
  spaceId: string,
  objectKey: string,
  sourceInstance: string,
  action: DiscoveryEditorAction,
  stillLive: () => boolean,
): Promise<DiscoveryEditorReply> => {
  validateDiscoveryEditorAction(action);
  if (
    !owner ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(owner) ||
    ["constructor", "prototype", "__proto__"].includes(owner)
  )
    throw new Error("Discovery is not configured for this sign-in.");
  uuid(spaceId);
  const anchor = validateDiscoveryEditorTarget({ kind: "app", objectKey });
  const signal = AbortSignal.timeout(15_000);
  const check = () => {
    if (!stillLive() || signal.aborted)
      throw new Error("Discovery request expired or the sign-in ended.");
  };
  const request = async (path: string, method = "GET", body?: unknown) => {
    check();
    const url = new URL(path, originOf(origin));
    url.searchParams.set("owner", owner);
    const response = await inferLabFetch(origin)(url.href, {
      method,
      redirect: "manual",
      signal,
      headers: {
        authorization: `Bearer ${token}`,
        "x-space-id": spaceId,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    check();
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(
        response.status === 409
          ? "DISCOVERY_CONFLICT: Saved state changed. Load current state to merge or reload."
          : response.status === 400 || response.status === 422
            ? "DISCOVERY_INVALID: The owner rejected these fields."
            : response.status === 401
            ? "The sign-in ended. Sign in again."
            : response.status === 403 || response.status === 404
              ? "Discovery is not permitted for this target and Space."
              : "Discovery is unavailable. Reload to check saved status.",
      );
    }
    const raw = await readTextCapped(response, 1024 * 1024);
    check();
    try {
      return record(JSON.parse(raw));
    } catch {
      throw malformed();
    }
  };
  const blank = (): DiscoveryEditorReply => ({
    spaceId,
    environment: null,
    branch: null,
    entry: null,
    context: null,
    readiness: null,
    procedures: [],
    entries: [],
    nextCursor: null,
    choices: [],
    results: [],
    history: [],
  });
  const pagePath = (path: string, query: string, cursor: string | null, limit = 20) =>
    `${path}?q=${encodeURIComponent(query)}&limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
  if (action.kind === "search") {
    const response = exact(
      await request(`/knowledge/discovery-keyword?query=${encodeURIComponent(action.query)}`),
      ["mode", "count", "entries"],
    );
    if (response.mode !== "keyword_only") throw malformed();
    integer(response.count);
    const results = items(response.entries, 20).map((value) => {
      const row = record(value),
        definition = record(row.definition),
        binding = record(row.binding),
        target = targetView(definition);
      if (binding.source_instance !== sourceInstance || binding.object_key !== target.objectKey)
        throw malformed();
      const [workspaceId, gadgetId] = target.objectKey.split(".");
      return {
        id: uuid(row.entry_id),
        title: text(definition.title, 120),
        purpose: text(definition.purpose, 2000),
        revision: integer(row.revision, 1),
        target,
        workspaceId: target.kind === "app" ? workspaceId! : null,
        workpieceId: target.kind === "app" ? integer(Number(gadgetId)) : null,
      };
    });
    return { ...blank(), results };
  }
  if (action.kind === "history") {
    const id = action.selection.entryId;
    const entries = `/knowledge/discovery-entries/${encodeURIComponent(id)}`;
    // Management authority first, so the audit trail is only ever shown to a current editor.
    const managed = exact(await request(`${entries}/management`), ["management"]);
    if (managementView(managed.management, spaceId, sourceInstance).entry.id !== id)
      throw malformed();
    const response = exact(
      await request(`${entries}/history?limit=20&offset=${action.cursor ?? "0"}`),
      ["scope", "events", "next_offset"],
    );
    return {
      ...blank(),
      history: items(response.events, 20).map((event) => auditView(event, id)),
      nextCursor: response.next_offset === null ? null : String(integer(response.next_offset, 1)),
    };
  }
  if (action.kind === "procedures") {
    const response = exact(
      await request(pagePath("/knowledge/discovery-procedures", action.query, action.cursor)),
      ["procedures", "next_cursor"],
    );
    return {
      ...blank(),
      procedures: proceduresView(response.procedures),
      nextCursor: response.next_cursor === null ? null : text(response.next_cursor, 2048),
    };
  }
  if (action.kind === "list") {
    const response = exact(
      await request(pagePath("/knowledge/discovery-management", action.query, action.cursor, 2)),
      ["entries", "next_cursor"],
    );
    return {
      ...blank(),
      entries: items(response.entries, 2).map((v) => managementView(v, spaceId, sourceInstance)),
      nextCursor: response.next_cursor === null ? null : text(response.next_cursor, 2048),
    };
  }
  if (action.kind === "bind") {
    const b = exact(
      await request("/knowledge/discovery-blueprint-bindings", "POST", {
        blueprintId: action.blueprintId,
        expectedBindingVersion: action.expectedBindingVersion,
      }),
      ["v", "source_instance", "blueprint_key", "space_id", "binding_version"],
    );
    if (
      b.v !== 1 ||
      b.source_instance !== sourceInstance ||
      b.blueprint_key !== action.blueprintId ||
      b.space_id !== spaceId
    )
      throw malformed();
    integer(b.binding_version, 1);
    return blank();
  }
  if (action.kind === "choices") {
    // Current original-session destination/source edit admission only; User resolves owner-local choices.
    const response = exact(
      await request(
        `/knowledge/discovery-target-management?gadgetIds=${encodeURIComponent(objectKey)}`,
      ),
      ["management"],
    );
    const preview = previewView(response.management, spaceId, sourceInstance);
    if (preview.context.target.kind !== "app" || preview.context.target.objectKey !== objectKey)
      throw malformed();
    return { ...blank(), ...preview };
  }
  const selection = action.selection ?? { target: anchor };
  const base = "/knowledge/discovery-entries";
  const loadEntry = async (id: string) => {
    const response = exact(await request(`${base}/${encodeURIComponent(id)}/management`), [
      "management",
    ]);
    const view = managementView(response.management, spaceId, sourceInstance);
    if (view.entry.id !== id) throw malformed();
    const state = exact(await request(`${base}/${id}/readiness`), [
      "request",
      "status",
      "keyword",
      "semantic",
      "mode",
      "model",
      "attempts",
      "failure_reason",
      "submitted_at",
      "keyword_ready_at",
      "semantic_ready_at",
    ]);
    if (state.mode !== "keyword_only" && state.mode !== "semantic") throw malformed();
    const requestRef = record(response.management).entry;
    if (!sameJson(record(requestRef).requested, state.request))
      throw new Error("DISCOVERY_CONFLICT: Selection changed while reading readiness.");
    const confirmed = exact(await request(`${base}/${id}/management`), ["management"]);
    const confirmedView = managementView(confirmed.management, spaceId, sourceInstance);
    if (!sameJson(record(confirmed.management).entry, requestRef))
      throw new Error("DISCOVERY_CONFLICT: Saved state changed while reading readiness.");

    return {
      raw: record(confirmed.management),
      reply: {
        ...blank(),
        ...confirmedView,
        procedures: proceduresView(record(confirmed.management).procedures),
        readiness: {
          status: text(state.status, 32),
          keyword: text(state.keyword, 32),
          semantic: text(state.semantic, 32),
          mode: state.mode,
          model: state.model === null ? null : text(state.model, 200),
          attempts: integer(state.attempts),
          failureReason: state.failure_reason === null ? null : text(state.failure_reason, 300),
        },
      } satisfies DiscoveryEditorReply,
    };
  };
  let existing: Awaited<ReturnType<typeof loadEntry>> | null = null;
  let preview: DiscoveryEditorReply | null = null;
  if ("entryId" in selection) existing = await loadEntry(selection.entryId);
  else {
    const target = selection.target;
    const filter = `${target.kind === "app" ? "gadgetIds" : "blueprintIds"}=${encodeURIComponent(target.objectKey)}`;
    const response = exact(await request(`/knowledge/discovery-target-management?${filter}`), [
      "management",
    ]);
    const p = previewView(response.management, spaceId, sourceInstance);
    if (p.context.target.kind !== target.kind || p.context.target.objectKey !== target.objectKey)
      throw malformed();
    preview = { ...blank(), ...p };
    const page = exact(await request(`/knowledge/discovery-management?${filter}&limit=2`), [
      "entries",
      "next_cursor",
    ]);
    const matches = items(page.entries, 2).map((v) => managementView(v, spaceId, sourceInstance));
    if (
      matches.some(
        (m) =>
          m.context.target.kind !== target.kind || m.context.target.objectKey !== target.objectKey,
      )
    )
      throw malformed();
    if (matches.length > 1 || page.next_cursor !== null)
      throw new Error(
        "Multiple entries exist for this target. Choose an entry from Manage entries.",
      );
    if (matches[0]) existing = await loadEntry(matches[0].entry.id);
  }
  if (action.kind === "load") return existing?.reply ?? preview!;
  if (action.kind === "save") {
    if ((existing === null) !== (action.expectedRevision === null))
      throw new Error("DISCOVERY_CONFLICT: Selection changed. Load current state.");
    const target = existing?.reply.context?.target ?? preview!.context!.target;
    const definition = existing
      ? { ...record(record(existing.raw.entry).definition), ...action.fields }
      : {
          v: 1,
          entry_key: `native.${crypto.randomUUID()}`,
          source: "inferos",
          object_key: target.objectKey,
          target: { kind: target.kind, key: "root", parameters: {} },
          ...action.fields,
        };
    const result = exact(
      await request(
        existing ? `${base}/${existing.reply.entry.id}` : base,
        existing ? "PATCH" : "POST",
        existing ? { definition, expectedRevision: action.expectedRevision } : { definition },
      ),
      ["entry"],
    );
    return (await loadEntry(uuid(record(result.entry).id))).reply;
  }
  if (!existing) throw new Error("Save a draft first.");
  const id = existing.reply.entry.id;
  if (action.kind === "index")
    await request(`${base}/${id}/submissions`, "POST", {
      revision: action.revision,
      digest: action.digest,
      expectedGeneration: action.generation,
    });
  else if (action.kind === "withdraw")
    await request(`${base}/${id}/withdrawals`, "POST", { expectedGeneration: action.generation });
  else if (action.kind === "retry")
    await request(`${base}/${id}/retries`, "POST", {
      request_id: action.request.requestId,
      revision: action.request.revision,
      digest: action.request.digest,
      expected_generation: action.request.generation,
    });
  return (await loadEntry(id)).reply;
};

const sameJson = (a: unknown, b: unknown): boolean => {
  const canonical = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(canonical)
      : value && typeof value === "object"
        ? Object.fromEntries(
            Object.entries(value)
              .toSorted(([left], [right]) => left.localeCompare(right))
              .map(([key, item]) => [key, canonical(item)]),
          )
        : value;
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
};
