// The discovery editor bridge, which the person's operations connection carries (FAC-235, H2 on
// inferOS#549). Its owner reads find the one app's entry by asking the owner for that app, never by
// scanning a capped number of list pages (review L1). Save & index only submits: the owner's
// delivery job is the sole applier (FAC-480, review M1).
import { afterEach, describe, expect, it, vi } from "vitest";
import { discoveryEditorRequest } from "../src/discovery-editor.js";

const OWNER_ORIGIN = "http://localhost:23380";
const SPACE = "00000000-0000-4000-8000-000000000011";
const SOURCE = "00000000-0000-4000-8000-0000000000aa";
const APP = `${"a".repeat(64)}.7`;
const OTHERS = 1200;

const entry = (n: number, objectKey: string) => ({
  id: `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`,
  tenant_id: "00000000-0000-4000-8000-000000000001",
  space_id: SPACE,
  scope: { environment: "local", branch: null },
  definition: {
    v: 1, entry_key: `native.${objectKey}`, source: "inferos", object_key: objectKey,
    target: { kind: "app", key: "root", parameters: {} },
    title: `App ${n}`, purpose: "An explicitly selected app.", aliases: [], examples: [], procedures: [],
  },
  binding: { source_instance: SOURCE, object_key: objectKey },
  editor: null,
  revision: 1,
  digest: "0".repeat(64),
  generation: 0,
  requested: null,
  indexed: null,
  status: "draft",
  failure_reason: null,
  created_at: "2026-12-15T00:00:00.000Z",
  updated_at: "2026-12-15T00:00:00.000Z",
});

// Many other apps first, this app's entry last: a scan capped at 1000 entries never reaches it.
const stored = [
  ...Array.from({ length: OTHERS }, (_, n) => entry(n + 1, `${n.toString(16).padStart(64, "b")}.1`)),
  entry(OTHERS + 1, APP),
];
const seen: string[] = [];

/** The owner's list contract: `targetObject` narrows to one app, pages of `limit` from `offset`. */
function owner(url: URL): unknown {
  if (url.pathname === "/knowledge/discovery-targets") {
    return {
      current_projection_epoch: 1,
      targets: [{ source: "inferos", object_key: APP, target: { kind: "app", key: "root" } }],
    };
  }
  if (url.pathname === "/knowledge/discovery-entries") {
    const target = url.searchParams.get("targetObject");
    const rows = target ? stored.filter(row => row.definition.object_key === target) : stored;
    const limit = Number(url.searchParams.get("limit")), offset = Number(url.searchParams.get("offset"));
    return {
      entries: rows.slice(offset, offset + limit),
      next_offset: rows.length > offset + limit ? offset + limit : null,
    };
  }
  throw new Error(`unexpected ${url.pathname}`);
}

afterEach(() => {
  vi.restoreAllMocks();
  seen.length = 0;
});

describe("discovery editor owner reads", () => {
  it("loads this app's entry however many other entries the Space holds", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      seen.push(url.pathname + url.search);
      return Response.json(owner(url));
    });
    const reply = await discoveryEditorRequest(OWNER_ORIGIN, "native", "token", SPACE, APP, SOURCE,
      { kind: "load" }, () => true);
    expect(reply.entry?.title).toBe(`App ${OTHERS + 1}`);
    const lists = seen.filter(path => path.startsWith("/knowledge/discovery-entries"));
    expect(lists).toHaveLength(1);
    expect(new URL(lists[0]!, OWNER_ORIGIN).searchParams.get("targetObject")).toBe(APP);
  });
});

describe("discovery editor Save & index", () => {
  it("submits the saved revision and never applies it to keyword lookup itself", async () => {
    const mine = entry(OTHERS + 1, APP);
    const sent: { method: string; path: string; body: unknown; authorization: string | null }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      sent.push({ method: request.method, path: url.pathname, body: request.method === "GET" ? null : await request.json(),
        authorization: request.headers.get("authorization") });
      if (request.method === "GET") return Response.json(owner(url));
      if (url.pathname === `/knowledge/discovery-entries/${mine.id}/submissions`) {
        const requested = { request_id: "00000000-0000-4000-8000-00000000beef", entry_id: mine.id, tenant_id: mine.tenant_id,
          space_id: SPACE, scope: mine.scope, revision: 1, digest: mine.digest, generation: 1, projection_epoch: null,
          binding: mine.binding };
        return Response.json({ entry: { ...mine, generation: 1, status: "indexing", requested } });
      }
      return new Response("unexpected", { status: 500 });
    });
    const reply = await discoveryEditorRequest(OWNER_ORIGIN, "native", "operations-token", SPACE, APP, SOURCE,
      { kind: "index", revision: 1, digest: mine.digest, generation: 0 }, () => true);
    const writes = sent.filter(call => call.method !== "GET");
    expect(writes.map(call => call.path)).toEqual([`/knowledge/discovery-entries/${mine.id}/submissions`]);
    expect(sent.some(call => call.path.endsWith("/keyword-applications"))).toBe(false);
    expect(writes[0]!.body).toEqual({ revision: 1, digest: mine.digest, expectedGeneration: 0 });
    expect(new Set(sent.map(call => call.authorization))).toEqual(new Set(["Bearer operations-token"]));
    expect(reply.entry).toMatchObject({ status: "indexing", requestedRevision: 1, indexedRevision: null });
  });

  it("sends nothing once the connection is no longer installed", async () => {
    const fetch = vi.spyOn(globalThis, "fetch");
    await expect(discoveryEditorRequest(OWNER_ORIGIN, "native", "operations-token", SPACE, APP, SOURCE,
      { kind: "load" }, () => false)).rejects.toThrow(/operations connection has ended/);
    expect(fetch).not.toHaveBeenCalled();
  });
});
