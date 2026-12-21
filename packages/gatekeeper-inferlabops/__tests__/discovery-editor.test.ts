import { afterEach, expect, it, vi } from "vitest";
import { discoveryEditorRequest } from "../src/discovery-editor";
import {
  validateDiscoveryEditorAction,
  type DiscoveryEditorAction,
} from "@gadgets/workshop-shared/discovery-editor";

const space = "00000000-0000-4000-8000-000000000001",
  id = "00000000-0000-4000-8000-000000000002";
const object = `${"a".repeat(64)}.1`,
  scope = { environment: "test", branch: null };
const binding = {
  source_instance: "native",
  container_key: "a".repeat(64),
  object_key: object,
  target_key: "root",
  binding_version: 1,
  source_revision: "source",
  audience: "native",
  native_ref: null,
};
const definition = {
  v: 1,
  entry_key: "explicit",
  source: "inferos",
  object_key: object,
  target: { kind: "app", key: "root", parameters: {} },
  title: "Saved",
  purpose: "Purpose",
  aliases: ["Alias"],
  examples: ["Example"],
  procedures: [],
};
const entry = {
  id,
  tenant_id: space,
  space_id: space,
  scope,
  definition,
  binding,
  editor: space,
  revision: 2,
  digest: "a".repeat(64),
  generation: 3,
  requested: null,
  indexed: null,
  status: "draft",
  failure_reason: null,
  created_at: "2026-12-13T00:00:00.000Z",
  updated_at: "2026-12-13T00:00:00.000Z",
};
const projection = {
  current_binding: binding,
  source: { label: "InferOS", target_label: "App", owner_label: "Owner" },
  space: { id: space, label: "Space" },
  scope,
  audience_summary: "Current sharing intersected with destination access",
  capabilities: { edit: true, publish: true, remove: true },
  procedures: [],
};
const management = {
  ...projection,
  entry,
  requested_definition: null,
  indexed_definition: null,
  diff: { draft_requested: [], draft_indexed: [], source_changed: false },
};
const readiness = {
  request: null,
  status: "draft",
  keyword: "pending",
  semantic: "keyword_only",
  mode: "keyword_only",
  model: null,
  attempts: 0,
  failure_reason: null,
  submitted_at: null,
  keyword_ready_at: null,
  semantic_ready_at: null,
};
const preview = {
  ...projection,
  target: { source: definition.source, object_key: object, target: definition.target },
};
afterEach(() => vi.restoreAllMocks());
const request = (action: DiscoveryEditorAction, live = () => true) =>
  discoveryEditorRequest(
    "https://ops.test",
    "configured",
    "private-token",
    space,
    object,
    "native",
    action,
    live,
  );
const setup = () =>
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    const parsed = new URL(String(url));
    expect(parsed.origin).toBe("https://ops.test");
    expect(parsed.searchParams.get("owner")).toBe("configured");
    expect(new Headers(init?.headers).get("x-space-id")).toBe(space);
    expect(init?.redirect).toBe("manual");
    expect(init?.signal).toBeDefined();
    if (parsed.pathname === "/knowledge/discovery-target-management")
      return Response.json({ management: preview });
    if (parsed.pathname === "/knowledge/discovery-management")
      return Response.json({ entries: [], next_cursor: null });
    if (parsed.pathname.endsWith("/management")) return Response.json({ management });
    if (parsed.pathname.endsWith("/readiness") || parsed.pathname.endsWith("/retries"))
      return Response.json(readiness);
    return Response.json({ entry });
  });

it("previews a new target with no enrollment and preserves nullable owner presentation", async () => {
  const fetch = setup();
  const result = await request({ kind: "load" });
  expect(result.entry).toBeNull();
  expect(result.context?.target).toEqual({ kind: "app", objectKey: object });
  expect(result.context?.ownerLabel).toBe("Owner");
  expect(fetch.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
});
// Review L1 on inferOS#549, kept through the FAC-482 editor: the editor finds its one app's entry
// with a single target-filtered owner read, never by scanning the Space's list in capped pages.
it("finds this app's entry by one target-filtered read, never a paged list scan", async () => {
  const fetch = setup();
  await request({ kind: "load" });
  const paths = fetch.mock.calls.map(([url]) => new URL(String(url)));
  const lists = paths.filter((url) => url.pathname === "/knowledge/discovery-management");
  expect(lists).toHaveLength(1);
  expect(lists[0]!.searchParams.get("gadgetIds")).toBe(object);
  expect(paths.some((url) => url.pathname === "/knowledge/discovery-entries")).toBe(false);
  expect(paths.some((url) => url.searchParams.has("offset"))).toBe(false);
});
it("forwards all draft fields and queues only an explicit exact revision without synchronous keyword activation", async () => {
  const fetch = setup();
  const fields = {
    title: "Authored",
    purpose: "Safe purpose",
    aliases: ["One", "Two"],
    examples: ["Query"],
    procedures: [],
  };
  await request({ kind: "save", fields, expectedRevision: null });
  const save = fetch.mock.calls.find(([, init]) => init?.method === "POST")!;
  expect(JSON.parse(String(save[1]?.body)).definition).toMatchObject({
    ...fields,
    source: "inferos",
    object_key: object,
    target: definition.target,
  });
  await request({
    kind: "index",
    selection: { entryId: id },
    revision: 2,
    digest: entry.digest,
    generation: 3,
  });
  const index = fetch.mock.calls.find(([url]) => String(url).includes("/submissions"))!;
  expect(JSON.parse(String(index[1]?.body))).toEqual({
    revision: 2,
    digest: entry.digest,
    expectedGeneration: 3,
  });
  expect(fetch.mock.calls.some(([url]) => String(url).includes("keyword-applications"))).toBe(
    false,
  );
});
it("reads again when a delivery lands between its consistent reads after Save & index (FAC-482)", async () => {
  const fetch = setup();
  const answer = fetch.getMockImplementation()!;
  // Save & index only submits. The queued delivery applies after the bridge's first management
  // read and before its confirming one, so the two disagree: the submit took effect, and reading
  // again (a read, safe to repeat) returns the delivered state instead of failing the action.
  let submitted = false,
    delivered = false;
  fetch.mockImplementation(async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith("/submissions")) submitted = true;
    if (!submitted || init?.method !== "GET" || !path.endsWith("/management")) return answer(url, init);
    const response = await answer(url, init);
    if (!delivered) {
      delivered = true;
      return response;
    }
    const body = (await response.json()) as { management: { entry: Record<string, unknown> } };
    body.management.entry = { ...body.management.entry, status: "keyword_ready", updated_at: "2026-12-15T00:00:01.000Z" };
    return Response.json(body);
  });
  const reply = await request({
    kind: "index",
    selection: { entryId: id },
    revision: 2,
    digest: entry.digest,
    generation: 3,
  });
  expect(delivered).toBe(true);
  expect(reply.entry).toMatchObject({ id, status: "keyword_ready" });
  expect(fetch.mock.calls.filter(([url]) => String(url).includes("/submissions"))).toHaveLength(1);
});

it("rereads after a read meets a concurrent delivery, but never retries a write's conflict", async () => {
  const fetch = setup();
  const answer = fetch.getMockImplementation()!;
  // Delivery applies while the reply after Save & index is read: the owner's consistency check
  // answers that read 409 once. The bridge reads again; the index itself succeeded.
  let raced = false;
  fetch.mockImplementation(async (url, init) => {
    if (!raced && init?.method === "GET" && new URL(String(url)).pathname.endsWith("/management")) {
      raced = true;
      return new Response(null, { status: 409 });
    }
    return answer(url, init);
  });
  const reply = await request({
    kind: "index",
    selection: { entryId: id },
    revision: 2,
    digest: entry.digest,
    generation: 3,
  });
  expect(raced).toBe(true);
  expect(reply.entry?.id).toBe(id);
  expect(fetch.mock.calls.filter(([url]) => String(url).includes("/submissions"))).toHaveLength(1);
  // A read that keeps conflicting still fails, after a bounded number of tries.
  fetch.mockImplementation(async (url, init) =>
    init?.method === "GET" && new URL(String(url)).pathname.endsWith("/management")
      ? new Response(null, { status: 409 })
      : answer(url, init),
  );
  fetch.mockClear();
  await expect(request({ kind: "load", selection: { entryId: id } })).rejects.toThrow(
    "DISCOVERY_CONFLICT",
  );
  expect(fetch.mock.calls.length).toBeLessThanOrEqual(6);
  // A write's 409 is its compare-and-swap refusal: it is reported, never sent again.
  fetch.mockImplementation(async (url, init) =>
    (init?.method ?? "GET") !== "GET" ? new Response(null, { status: 409 }) : answer(url, init),
  );
  fetch.mockClear();
  await expect(
    request({
      kind: "save",
      selection: { entryId: id },
      fields: { title: "T", purpose: "P", aliases: [], examples: [], procedures: [] },
      expectedRevision: 2,
    }),
  ).rejects.toThrow("DISCOVERY_CONFLICT");
  expect(fetch.mock.calls.filter(([, init]) => (init?.method ?? "GET") !== "GET")).toHaveLength(1);
});
it("preserves exact historical retry identity instead of substituting the current draft", async () => {
  const fetch = setup();
  await request({
    kind: "retry",
    selection: { entryId: id },
    request: { requestId: space, revision: 1, digest: "b".repeat(64), generation: 2 },
  });
  const retry = fetch.mock.calls.find(([url]) => String(url).includes("/retries"))!;
  expect(JSON.parse(String(retry[1]?.body))).toEqual({
    request_id: space,
    revision: 1,
    digest: "b".repeat(64),
    expected_generation: 2,
  });
});
it("refuses an ambiguous target rather than choosing the first private entry", async () => {
  const fetch = setup();
  const original = fetch.getMockImplementation()!;
  fetch.mockImplementation(async (url, init) =>
    new URL(String(url)).pathname === "/knowledge/discovery-management"
      ? Response.json({ entries: [management, management], next_cursor: null })
      : original(url, init),
  );
  await expect(request({ kind: "load" })).rejects.toThrow("Multiple entries");
  expect(fetch.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
});
it("withholds a late response after the original session ended and never chains a write", async () => {
  let live = true;
  const fetch = setup();
  const original = fetch.getMockImplementation()!;
  fetch.mockImplementation(async (url, init) => {
    const response = await original(url, init);
    live = false;
    return response;
  });
  await expect(
    request(
      {
        kind: "save",
        fields: { title: "A", purpose: "B", aliases: [], examples: [], procedures: [] },
        expectedRevision: null,
      },
      () => live,
    ),
  ).rejects.toThrow("operations connection has ended");
  expect(fetch).toHaveBeenCalledTimes(1);
});
it("rejects response scope/source substitution and redirects without leaking their text or following Location", async () => {
  const fetch = setup();
  fetch.mockResolvedValue(
    Response.json({
      management: { ...management, space: { id: crypto.randomUUID(), label: "Hidden" } },
    }),
  );
  await expect(request({ kind: "load", selection: { entryId: id } })).rejects.toThrow(
    "invalid response",
  );
  fetch.mockResolvedValue(
    new Response("private upstream detail", {
      status: 302,
      headers: { Location: "https://evil.test" },
    }),
  );
  await expect(request({ kind: "load" })).rejects.toThrow("Discovery is unavailable");
  expect(fetch).toHaveBeenCalledTimes(2);
});
it("rejects unknown authority fields, target URLs, malformed references and raw oversized fields before fetching", async () => {
  const fetch = setup();
  const bad: unknown[] = [
    { kind: "load", owner: "attacker" },
    { kind: "load", selection: { target: { kind: "app", objectKey: "https://evil.test" } } },
    {
      kind: "retry",
      selection: { entryId: id },
      request: { requestId: space, revision: 1, digest: "bad", generation: 0 },
    },
    {
      kind: "save",
      expectedRevision: null,
      fields: {
        title: " ".repeat(120) + "x",
        purpose: "P",
        aliases: [],
        examples: [],
        procedures: [],
      },
    },
  ];
  for (const action of bad)
    expect(() => validateDiscoveryEditorAction(action as DiscoveryEditorAction)).toThrow();
  expect(fetch).not.toHaveBeenCalled();
});
it("admits native choices through current target preview only and does not enumerate or select", async () => {
  const fetch = setup();
  const result = await request({ kind: "choices", cursor: null });
  expect(result.choices).toEqual([]);
  expect(result.entry).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(String(fetch.mock.calls[0]![0])).toContain("discovery-target-management");
});

it("refuses mixed management/readiness snapshots and a final entry change", async () => {
  const fetch = setup();
  const original = fetch.getMockImplementation()!;
  fetch.mockImplementation(async (url, init) =>
    String(url).includes("/readiness")
      ? Response.json({ ...readiness, request: { request_id: space } })
      : original(url, init),
  );
  await expect(request({ kind: "load", selection: { entryId: id } })).rejects.toThrow(
    "DISCOVERY_CONFLICT",
  );
  // The entry moves between the first and the confirming management read on every attempt:
  // refused after a bounded number of consistent-read attempts, never answered with a mix.
  let managementReads = 0;
  fetch.mockImplementation(async (url, init) => {
    if (new URL(String(url)).pathname.endsWith("/management") && ++managementReads % 2 === 0)
      return Response.json({
        management: { ...management, entry: { ...entry, generation: 4, status: "withdrawn" } },
      });
    return original(url, init);
  });
  await expect(request({ kind: "load", selection: { entryId: id } })).rejects.toThrow(
    "DISCOVERY_CONFLICT",
  );
  expect(managementReads).toBe(6);
  // Moved once only: the read is repeated (FAC-482) and answers one consistent snapshot.
  managementReads = 0;
  fetch.mockImplementation(async (url, init) => {
    if (new URL(String(url)).pathname.endsWith("/management") && ++managementReads === 2)
      return Response.json({
        management: { ...management, entry: { ...entry, generation: 4, status: "withdrawn" } },
      });
    return original(url, init);
  });
  const settled = await request({ kind: "load", selection: { entryId: id } });
  expect(settled.entry).toMatchObject({ generation: entry.generation, status: entry.status });
  expect(managementReads).toBe(4);
});

it("drops a procedure label revoked during readiness while retaining its saved reference", async () => {
  const fetch = setup();
  const saved = { ...entry, definition: { ...definition, procedures: [space] } };
  let current = {
    ...management,
    entry: saved,
    procedures: [{ id: space, title: "REVOKED PRIVATE LABEL" }],
  };
  fetch.mockImplementation(async (url) => {
    if (new URL(String(url)).pathname.endsWith("/readiness")) {
      current = { ...current, procedures: [] };
      return Response.json(readiness);
    }
    return Response.json({ management: current });
  });
  const result = await request({ kind: "load", selection: { entryId: id } });
  expect(result.procedures).toEqual([]);
  expect(result.entry?.procedures).toEqual([space]);
  expect(JSON.stringify(result)).not.toContain("REVOKED PRIVATE LABEL");
  expect(fetch).toHaveBeenCalledTimes(3);
});

it("uses final capabilities, source presentation, binding and audience after readiness", async () => {
  const fetch = setup();
  const current = {
    ...management,
    capabilities: { edit: true, publish: false, remove: false },
    source: { label: "Current source", target_label: "Current target", owner_label: null },
    space: { id: space, label: "Current Space" },
    current_binding: { ...binding, binding_version: 2, source_revision: "new-source" },
    audience_summary: "Current narrower audience",
    diff: { ...management.diff, source_changed: true },
  };
  let ready = false;
  fetch.mockImplementation(async (url) => {
    if (new URL(String(url)).pathname.endsWith("/readiness")) {
      ready = true;
      return Response.json(readiness);
    }
    return Response.json({ management: ready ? current : management });
  });
  const result = await request({ kind: "load", selection: { entryId: id } });
  expect(result.context).toMatchObject({
    canEdit: true,
    canPublish: false,
    canRemove: false,
    sourceLabel: "Current source",
    targetLabel: "Current target",
    ownerLabel: null,
    spaceLabel: "Current Space",
    bindingVersion: 2,
    sourceRevision: "new-source",
    audience: "Current narrower audience",
    sourceChanged: true,
  });
  expect(result.entry).toMatchObject({
    revision: 2,
    digest: entry.digest,
    generation: 3,
    bindingVersion: 1,
    sourceRevision: "source",
  });
  expect(fetch.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
});

it("withholds all presentation if final management loses source admission", async () => {
  const fetch = setup();
  let reads = 0;
  fetch.mockImplementation(async (url) => {
    if (new URL(String(url)).pathname.endsWith("/readiness")) return Response.json(readiness);
    return ++reads === 1 ? Response.json({ management }) : new Response(null, { status: 404 });
  });
  await expect(request({ kind: "load", selection: { entryId: id } })).rejects.toThrow(
    "not permitted",
  );
  expect(fetch).toHaveBeenCalledTimes(3);
});

const auditEvent = (overrides: Record<string, unknown> = {}) => ({
  id: "00000000-0000-4000-8000-0000000000a1",
  entry_id: id,
  actor: "00000000-0000-4000-8000-0000000000b1",
  actor_type: "user",
  request: {
    request_id: "00000000-0000-4000-8000-0000000000c1",
    entry_id: id,
    tenant_id: space,
    space_id: space,
    scope,
    revision: 2,
    digest: "a".repeat(64),
    generation: 3,
    projection_epoch: "epoch",
    binding,
  },
  failure_reason: "PROVIDER_TIMEOUT",
  action: "failed",
  revision: 2,
  generation: 3,
  created_at: "2026-12-14T10:00:00.000Z",
  definition: null,
  digest: null,
  binding: null,
  ...overrides,
});
const auditSetup = (body: unknown) => {
  const fetch = setup();
  const base = fetch.getMockImplementation()!;
  fetch.mockImplementation(async (url, init) =>
    new URL(String(url)).pathname.endsWith("/history") ? Response.json(body) : base(url, init),
  );
  return fetch;
};
it("reads the audit trail only after current management authority, without authored metadata", async () => {
  const saved = auditEvent({
    id: "00000000-0000-4000-8000-0000000000a2",
    action: "saved",
    request: null,
    failure_reason: undefined,
    definition,
    digest: "a".repeat(64),
    binding,
  });
  delete (saved as Record<string, unknown>).failure_reason;
  const fetch = auditSetup({ scope, events: [auditEvent(), saved], next_offset: 20 });
  const reply = await request({ kind: "history", selection: { entryId: id }, cursor: null });
  const paths = fetch.mock.calls.map(([url]) => new URL(String(url)));
  expect(paths[0]!.pathname).toBe(`/knowledge/discovery-entries/${id}/management`);
  const history = paths.find((u) => u.pathname.endsWith("/history"))!;
  expect(history.searchParams.get("limit")).toBe("20");
  expect(history.searchParams.get("offset")).toBe("0");
  expect(fetch.mock.calls.every(([, init]) => (init?.method ?? "GET") === "GET")).toBe(true);
  expect(reply.history).toEqual([
    {
      id: "00000000-0000-4000-8000-0000000000a1",
      action: "failed",
      actorType: "user",
      actor: "00000000-0000-4000-8000-0000000000b1",
      actorName: null,
      revision: 2,
      generation: 3,
      requestedRevision: 2,
      failureReason: "PROVIDER_TIMEOUT",
      at: "2026-12-14T10:00:00.000Z",
    },
    expect.objectContaining({ action: "saved", requestedRevision: null, failureReason: null }),
  ]);
  expect(JSON.stringify(reply)).not.toContain("Purpose");
  expect(reply.nextCursor).toBe("20");
  await request({ kind: "history", selection: { entryId: id }, cursor: "20" });
  expect(
    new URL(String(fetch.mock.calls.at(-1)![0])).searchParams.get("offset"),
  ).toBe("20");
});
it("refuses audit for a target selection, a bad cursor and events from another entry", async () => {
  expect(() =>
    validateDiscoveryEditorAction({
      kind: "history",
      selection: { target: { kind: "app", objectKey: object } },
      cursor: null,
    } as unknown as DiscoveryEditorAction),
  ).toThrow();
  expect(() =>
    validateDiscoveryEditorAction({ kind: "history", selection: { entryId: id }, cursor: "-1" }),
  ).toThrow();
  auditSetup({
    scope,
    events: [auditEvent({ entry_id: "00000000-0000-4000-8000-0000000000ff" })],
    next_offset: null,
  });
  await expect(
    request({ kind: "history", selection: { entryId: id }, cursor: null }),
  ).rejects.toThrow("invalid response");
  auditSetup({ scope, events: [auditEvent({ action: "rewritten" })], next_offset: null });
  await expect(
    request({ kind: "history", selection: { entryId: id }, cursor: null }),
  ).rejects.toThrow("invalid response");
});
it("reports an owner validation rejection as such without relaying its text", async () => {
  const fetch = setup();
  fetch.mockImplementation(async (url, init) =>
    init?.method === "POST"
      ? new Response("purpose: contains https://secret.example", { status: 400 })
      : Response.json(
          new URL(String(url)).pathname === "/knowledge/discovery-target-management"
            ? { management: preview }
            : { entries: [], next_cursor: null },
        ),
  );
  const failure = request({
    kind: "save",
    fields: { title: "T", purpose: "P", aliases: [], examples: [], procedures: [] },
    expectedRevision: null,
  });
  await expect(failure).rejects.toThrow("DISCOVERY_INVALID");
  await expect(failure).rejects.not.toThrow("secret");
});

const searchHit = (over: Record<string, unknown> = {}) => ({
  key: `discovery.entry:${id}`,
  kind: "app",
  source: "discovery.entry",
  origin: "inferos",
  title: "Saved",
  excerpt: "Purpose",
  reasons: ["title", "lexical"],
  rank: 2,
  target: { type: "discovery_entry", id, revision: 4 },
  related: [],
  ...over,
});
const searchResponse = (over: Record<string, unknown> = {}) => ({
  mode: "keyword_fallback",
  reason: "not_configured",
  partial: false,
  availability: [{ source: "discovery.entry", status: "keyword_only", reason: "not_configured" }],
  hits: [searchHit()],
  k: 10,
  preview: false,
  ...over,
});
const sharedSetup = (body: unknown, status = 200) =>
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    expect(new Headers(init?.headers).get("x-space-id")).toBe(space);
    expect(init?.redirect).toBe("manual");
    return status === 200 ? Response.json(body) : new Response("hidden text", { status });
  });

it("runs shared discovery.search, never preview, and keeps rank, indexed revision and match reasons", async () => {
  const fetch = sharedSetup(
    searchResponse({
      hits: [
        searchHit({ rank: 1, key: "knowledge.document:x", kind: "app", origin: "inferwork",
          target: { type: "discovery_entry", id: "00000000-0000-4000-8000-0000000000c1", revision: 1 } }),
        searchHit(),
      ],
    }),
  );
  const reply = await request({ kind: "search", query: "saved purpose" });
  const url = new URL(String(fetch.mock.calls[0]![0]));
  expect(url.pathname).toBe("/knowledge/discovery-search");
  expect([...url.searchParams.keys()].toSorted()).toEqual(["host", "k", "kinds", "query"]);
  expect(url.searchParams.get("query")).toBe("saved purpose");
  expect(url.searchParams.get("kinds")).toBe("app,blueprint");
  expect(url.searchParams.get("host")).toBe("inferos");
  expect(url.searchParams.has("preview")).toBe(false);
  expect(url.searchParams.has("owner")).toBe(false);
  // Another product's entry keeps its place in the ranking but is not an InferOS result.
  expect(reply.results).toEqual([
    {
      rank: 2,
      entryId: id,
      kind: "app",
      title: "Saved",
      excerpt: "Purpose",
      reasons: ["title", "lexical"],
      indexedRevision: 4,
    },
  ]);
  expect(reply.search).toEqual({
    mode: "keyword_fallback",
    reason: "not_configured",
    partial: false,
    entries: "keyword_only",
  });
  expect(reply.opened).toBeNull();
});
it("never asks for a preview audience from any editor action", async () => {
  const fetch = setup();
  const actions: DiscoveryEditorAction[] = [
    { kind: "load" },
    { kind: "list", query: "", cursor: null },
    { kind: "procedures", query: "", cursor: null },
    { kind: "choices", cursor: null },
  ];
  for (const action of actions) await request(action).catch(() => undefined);
  const urls = fetch.mock.calls.map(([u]) => new URL(String(u)));
  fetch.mockRestore();
  const shared = sharedSetup(searchResponse());
  await request({ kind: "search", query: "saved" });
  urls.push(...shared.mock.calls.map(([u]) => new URL(String(u))));
  expect(urls.length).toBeGreaterThan(4);
  expect(urls.every((u) => !u.searchParams.has("preview"))).toBe(true);
});
it("reports a keyword fallback with its reason and an unavailable entry source as partial", async () => {
  sharedSetup(
    searchResponse({
      partial: true,
      reason: "no_provider",
      availability: [{ source: "discovery.entry", status: "unavailable", reason: "unavailable" }],
      hits: [],
    }),
  );
  const reply = await request({ kind: "search", query: "anything" });
  expect(reply.results).toEqual([]);
  expect(reply.search).toEqual({
    mode: "keyword_fallback",
    reason: "no_provider",
    partial: true,
    entries: "unavailable",
  });
});
it("reads an owner that did not answer, named, beside the owner that did (FAC-487 finding 10)", async () => {
  sharedSetup(
    searchResponse({
      partial: true,
      availability: [
        { source: "discovery.entry", status: "keyword_only", reason: "not_configured" },
        { source: "discovery.entry", status: "unavailable", reason: "timeout", origin: "inferwork" },
        { source: "knowledge.document", status: "keyword_only", reason: "not_configured" },
        { source: "widget.registry", status: "keyword_only", reason: "not_configured" },
        { source: "widget.definition", status: "keyword_only", reason: "not_configured" },
        { source: "knowledge.mention", status: "keyword_only" },
      ],
    }),
  );
  const reply = await request({ kind: "search", query: "anything" });
  // The entries that answered still answered; the missing owner makes the answer partial.
  expect(reply.search).toMatchObject({ partial: true, entries: "keyword_only" });
});
it("reads availability it does not know as a generic partial, never as a broken answer", async () => {
  // A newer InferOps may name owners, sources or fields this build has never seen. The hits that
  // came back still show; whatever it can't read only makes the answer partial.
  const rows = [
    { source: "discovery.entry", status: "keyword_only", reason: "not_configured", detail: "x" },
    { source: "discovery.entry", status: "unavailable", reason: "timeout", origin: "elsewhere" },
    { source: "discovery.entry", status: "keyword_only", origin: "inferos" },
    { source: "discovery.entry", status: "degraded", origin: { owner: "future" } },
    { source: "discovery.future", status: "semantic" },
    ...Array.from({ length: 8 }, () => ({ source: "discovery.entry", status: "unavailable", origin: "next" })),
  ];
  for (const availability of [rows, [rows[1]], [rows[3]]]) {
    vi.restoreAllMocks();
    sharedSetup(searchResponse({ partial: false, availability }));
    const reply = await request({ kind: "search", query: "anything" });
    expect(reply.search?.partial).toBe(true);
  }
  vi.restoreAllMocks();
  sharedSetup(searchResponse({ partial: false, availability: [rows[0]] }));
  expect((await request({ kind: "search", query: "anything" })).search).toMatchObject({
    partial: false,
    entries: "keyword_only",
  });
  // Still a broken answer: availability that isn't a list of records.
  for (const availability of [{}, ["row"], [null]]) {
    vi.restoreAllMocks();
    sharedSetup(searchResponse({ partial: true, availability }));
    await expect(request({ kind: "search", query: "anything" })).rejects.toThrow("invalid response");
  }
});
it("refuses preview answers, unknown hit kinds and malformed hits from shared search", async () => {
  for (const body of [
    searchResponse({ preview: true }),
    searchResponse({ hits: [searchHit({ kind: "form" })] }),
    searchResponse({ hits: [searchHit({ reasons: [] })] }),
    searchResponse({ hits: [searchHit({ target: { type: "discovery_entry", id: "nope", revision: 1 } })] }),
    searchResponse({ hits: [searchHit({ href: "https://evil.example" })] }),
    searchResponse({ mode: "semantic", reason: undefined, hits: [searchHit({ reasons: ["sorcery"] })] }),
  ]) {
    sharedSetup(body);
    await expect(request({ kind: "search", query: "saved" })).rejects.toThrow("invalid response");
    vi.restoreAllMocks();
  }
});
it("opens a hit by resolving it again, mapping only native gadget and blueprint addresses", async () => {
  const fetch = sharedSetup({
    kind: "address",
    address: `inferops://acme.electrical/inferos/gadget/${object}`,
    destination: "gadget",
    revision: 5,
  });
  const reply = await request({ kind: "open", entryId: id });
  const url = new URL(String(fetch.mock.calls[0]![0]));
  expect(url.pathname).toBe("/knowledge/discovery-open");
  expect(Object.fromEntries(url.searchParams)).toEqual({ type: "discovery_entry", id });
  expect(reply.opened).toEqual({ target: { kind: "app", objectKey: object }, revision: 5 });
  vi.restoreAllMocks();
  sharedSetup({
    kind: "address",
    address: "inferops://acme.electrical/inferos/blueprint/workspace-docs",
    destination: "blueprint",
    revision: 1,
  });
  expect((await request({ kind: "open", entryId: id })).opened).toEqual({
    target: { kind: "blueprint", objectKey: "workspace-docs" },
    revision: 1,
  });
  for (const body of [
    { kind: "widget", widget: "work/visits" },
    { kind: "address", address: "inferops://acme.electrical/inferwork/form/x", destination: "page", revision: 1 },
    { kind: "address", address: "inferops://acme.electrical/inferos/gadget/../x", destination: "gadget", revision: 1 },
    { kind: "address", address: `inferops://acme.electrical/inferos/blueprint/${object}`, destination: "gadget", revision: 1 },
  ]) {
    vi.restoreAllMocks();
    sharedSetup(body);
    await expect(request({ kind: "open", entryId: id })).rejects.toThrow("invalid response");
  }
  expect(() =>
    validateDiscoveryEditorAction({ kind: "open", entryId: "nope" } as DiscoveryEditorAction),
  ).toThrow();
});
it("answers a missing, revoked or withdrawn hit with one indistinguishable message", async () => {
  sharedSetup(null, 404);
  const failure = request({ kind: "open", entryId: id });
  await expect(failure).rejects.toThrow("no longer available");
  await expect(failure).rejects.not.toThrow("hidden text");
});
const missing = {
  source_missing: true,
  entry: {
    id,
    title: "Gone app",
    status: "keyword_ready",
    revision: 2,
    generation: 3,
    requested_revision: 2,
    indexed_revision: 2,
    updated_at: "2026-12-13T00:00:00.000Z",
  },
};
it("lists an entry no source vouches for apart from the managed rows, with only what removing it needs", async () => {
  const fetch = setup();
  const answer = fetch.getMockImplementation()!;
  fetch.mockImplementation(async (url, init) =>
    new URL(String(url)).pathname === "/knowledge/discovery-management"
      ? Response.json({ entries: [management, missing], next_cursor: null })
      : answer(url, init),
  );
  const reply = await request({ kind: "list", query: "", cursor: null });
  expect(reply.entries.map((row) => row.entry.id)).toEqual([id]);
  expect(reply.missingEntries).toEqual([
    {
      id,
      title: "Gone app",
      status: "keyword_ready",
      revision: 2,
      generation: 3,
      requestedRevision: 2,
      indexedRevision: 2,
      updatedAt: "2026-12-13T00:00:00.000Z",
    },
  ]);
  // Anything beyond title, status and revisions, or a row claiming less, is refused.
  for (const row of [
    { ...missing, entry: { ...missing.entry, purpose: "Private draft" } },
    { ...missing, current_binding: binding },
    { ...missing, source_missing: false },
    { ...missing, entry: { ...missing.entry, id: "nope" } },
  ]) {
    fetch.mockImplementation(async (url, init) =>
      new URL(String(url)).pathname === "/knowledge/discovery-management"
        ? Response.json({ entries: [row], next_cursor: null })
        : answer(url, init),
    );
    await expect(request({ kind: "list", query: "", cursor: null })).rejects.toThrow();
  }
});
it("removes a source-missing entry by its observed generation, writing nothing else", async () => {
  const fetch = setup();
  const answer = fetch.getMockImplementation()!;
  fetch.mockImplementation(async (url, init) =>
    new URL(String(url)).pathname.endsWith("/withdrawals")
      ? Response.json({ entry: { ...entry, status: "withdrawn", generation: 4 } })
      : answer(url, init),
  );
  const reply = await request({ kind: "remove", entryId: id, generation: 3 });
  expect(fetch.mock.calls).toHaveLength(1);
  const [url, init] = fetch.mock.calls[0]!;
  expect(new URL(String(url)).pathname).toBe(`/knowledge/discovery-entries/${id}/withdrawals`);
  expect(init?.method).toBe("POST");
  expect(JSON.parse(String(init?.body))).toEqual({ expectedGeneration: 3 });
  expect(reply.entry).toBeNull();
  // The owner must answer for exactly this entry, now withdrawn.
  for (const answered of [{ ...entry, generation: 4 }, { ...entry, id: space, status: "withdrawn" }]) {
    fetch.mockImplementation(async () => Response.json({ entry: answered }));
    await expect(request({ kind: "remove", entryId: id, generation: 3 })).rejects.toThrow();
  }
  for (const bad of [
    { kind: "remove", entryId: "nope", generation: 3 },
    { kind: "remove", entryId: id, generation: -1 },
    { kind: "remove", entryId: id, generation: 3, selection: { entryId: id } },
  ])
    expect(() => validateDiscoveryEditorAction(bad as DiscoveryEditorAction)).toThrow();
});
it("sends nothing once the operations connection is no longer installed", async () => {
  // FAC-479 (lane X): the editor speaks with the person's operations connection, never the sign-in.
  const fetch = setup();
  await expect(request({ kind: "load" }, () => false)).rejects.toThrow(
    /operations connection has ended/,
  );
  expect(fetch).not.toHaveBeenCalled();
  fetch.mockImplementation(async () => new Response(null, { status: 401 }));
  await expect(request({ kind: "load" })).rejects.toThrow(/operations connection has ended/);
});
