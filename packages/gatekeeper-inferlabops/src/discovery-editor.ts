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
  managementView,
  previewView,
  proceduresView,
  auditView,
  searchView,
  openedView,
  isSourceMissing,
  sourceMissingView,
} from "./discovery-editor-view";

/** The operations connection was disconnected, or InferOps ended it (401). */
/** The end of a conflict from an entry that moved between one read's parts; worth reading again. */
const MOVED = "while reading readiness.";
export const CONNECTION_ENDED =
  "Your InferLab operations connection has ended. Reconnect it in the Workshop.";

/**
 * The Workshop's discovery editor, spoken to the configured discovery owner with the person's own
 * operations connection (FAC-235, opened as an InferOS operations connection under FAC-435): never
 * the sign-in's session, which grants nothing. InferOps re-checks the person's current grant in the
 * Space on every call, so the connection never widens what they may do. `stillLive` reports whether
 * the connection is still installed; a request is not sent, or its answer used, once it is not.
 */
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
    throw new Error("Discovery is not configured for this connection.");
  uuid(spaceId);
  const anchor = validateDiscoveryEditorTarget({ kind: "app", objectKey });
  const signal = AbortSignal.timeout(15_000);
  const check = () => {
    if (!stillLive()) throw new Error(CONNECTION_ENDED);
    if (signal.aborted) throw new Error("Discovery request expired. Reload to check saved status.");
  };
  // Shared reads (`discovery.search`, `discovery.open`) take no owner: the server derives every
  // source from the session, and their strict query schemas refuse unknown parameters.
  const request = async (path: string, method = "GET", body?: unknown, shared = false) => {
    check();
    const url = new URL(path, originOf(origin));
    if (!shared) url.searchParams.set("owner", owner);
    const send = () =>
      inferLabFetch(origin)(url.href, {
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
    let response = await send();
    check();
    // A read is answered 409 when the entry changed while it was read, as when a queued delivery
    // applies just after Save & index. Reading again is safe; a write's 409 is its
    // compare-and-swap refusal, so it is reported and never sent again.
    const read = method === "GET";
    for (let reread = 0; reread < 2 && response.status === 409; reread++) {
      if (!read) break;
      await response.body?.cancel();
      response = await send();
      check();
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(
        response.status === 409
          ? "DISCOVERY_CONFLICT: Saved state changed. Load current state to merge or reload."
          : response.status === 400 || response.status === 422
            ? "DISCOVERY_INVALID: The owner rejected these fields."
            : response.status === 401
            ? CONNECTION_ENDED
            : shared && response.status === 404
              ? "This result is no longer available to you."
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
    missingEntries: [],
    nextCursor: null,
    choices: [],
    results: [],
    search: null,
    opened: null,
    history: [],
  });
  const pagePath = (path: string, query: string, cursor: string | null, limit = 20) =>
    `${path}?q=${encodeURIComponent(query)}&limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
  if (action.kind === "search") {
    // Shared search, never preview: InferOS has no branch owner, and the Test search shows exactly
    // what people with access to this Space find (docs/discovery-editor.md, "Test search").
    const query = new URLSearchParams({
      query: action.query,
      k: "10",
      kinds: "app,blueprint",
      host: "inferos",
    });
    return {
      ...blank(),
      ...searchView(await request(`/knowledge/discovery-search?${query}`, "GET", undefined, true)),
    };
  }
  if (action.kind === "open") {
    const query = new URLSearchParams({ type: "discovery_entry", id: action.entryId });
    return {
      ...blank(),
      opened: openedView(
        await request(`/knowledge/discovery-open?${query}`, "GET", undefined, true),
      ),
    };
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
    // A row no source vouches for (FAC-482) is listed apart, with only what removing it needs.
    const rows = items(response.entries, 2);
    return {
      ...blank(),
      entries: rows
        .filter((v) => !isSourceMissing(v))
        .map((v) => managementView(v, spaceId, sourceInstance)),
      missingEntries: rows.filter(isSourceMissing).map(sourceMissingView),
      nextCursor: response.next_cursor === null ? null : text(response.next_cursor, 2048),
    };
  }
  if (action.kind === "remove") {
    // Withdrawal only: InferOps admits it for a source-missing entry to a Space withdrawer.
    const removed = record(
      exact(
        await request(
          `/knowledge/discovery-entries/${encodeURIComponent(action.entryId)}/withdrawals`,
          "POST",
          { expectedGeneration: action.generation },
        ),
        ["entry"],
      ).entry,
    );
    if (
      removed.id !== action.entryId ||
      removed.status !== "withdrawn" ||
      removed.generation !== action.generation + 1
    )
      throw malformed();
    return blank();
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
  // One consistent read of an entry: its management view, readiness, and a confirming management
  // read that must match. A queued delivery that applies in between moves the entry, as right
  // after Save & index; reading again is safe, so it is retried a bounded number of times.
  const loadEntry = async (id: string) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await readEntry(id);
      } catch (error) {
        if (attempt >= 2 || !(error instanceof Error && error.message.endsWith(MOVED))) throw error;
      }
    }
  };
  const readEntry = async (id: string) => {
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
      throw new Error(`DISCOVERY_CONFLICT: Selection changed ${MOVED}`);
    const confirmed = exact(await request(`${base}/${id}/management`), ["management"]);
    const confirmedView = managementView(confirmed.management, spaceId, sourceInstance);
    if (!sameJson(record(confirmed.management).entry, requestRef))
      throw new Error(`DISCOVERY_CONFLICT: Saved state changed ${MOVED}`);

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
