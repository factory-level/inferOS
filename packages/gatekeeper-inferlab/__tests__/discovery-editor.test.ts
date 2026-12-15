// The local discovery editor's owner reads (review L1 on inferOS#549): it finds its one app's entry
// by asking the owner for that app, never by scanning a capped number of list pages.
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
