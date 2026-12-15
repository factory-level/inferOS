/* eslint-disable react/react-in-jsx-scope */
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import type { RpcStub } from "capnweb";
import type {
  AiChatAuthorInfo,
  AuthenticatedApi,
  OutputSummary,
} from "@gadgets/workshop-shared/api";
import type {
  DiscoveryEditorAction,
  DiscoveryEditorReply,
} from "@gadgets/workshop-shared/discovery-editor";
import { AuthProvider, useAuthenticatedApi } from "../../AuthContext";
import { DiscoveryEditor } from "./DiscoveryEditor";
import "../../styles.css";

// Only navigation and server replies are substitutes. AuthProvider, editor and Kumo are real.
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn<() => void>() }));
const output = {
  workspaceId: "a".repeat(64),
  workpieceId: 1,
  title: "Native app",
  created: new Date(),
} as OutputSummary;
const reply = (name: string): DiscoveryEditorReply => ({
  spaceId: `${name}-space`,
  environment: "test",
  branch: "main",
  context: {
    target: { kind: "app", objectKey: `${output.workspaceId}.1` },
    targetLabel: "Native app",
    sourceLabel: "InferOS",
    ownerLabel: "Owner",
    spaceLabel: name + " Space",
    audience: "Current sharing and Space access",
    canEdit: true,
    canPublish: true,
    canRemove: true,
    sourceRevision: "source1",
    bindingVersion: 1,
    sourceChanged: false,
  },
  readiness: null,
  procedures: [],
  entries: [],
  nextCursor: null,
  choices: [],
  history: [],
  entry: {
    aliases: [],
    examples: [],
    procedures: [],
    requested: null,
    requestedFields: null,
    indexedFields: null,
    sourceRevision: "source1",
    bindingVersion: 1,
    updatedAt: "2026-12-13T00:00:00.000Z",
    id: name,
    title: `${name} private draft`,
    purpose: `${name} private purpose`,
    revision: 1,
    digest: "a".repeat(64),
    generation: 0,
    status: "draft",
    requestedRevision: null,
    indexedRevision: null,
  },
  results: [
    {
      id: name,
      title: `${name} private result`,
      purpose: `${name} result purpose`,
      revision: 1,
      target: { kind: "app", objectKey: `${output.workspaceId}.1` },
      workspaceId: output.workspaceId,
      workpieceId: 1,
    },
  ],
});
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};
const api = (
  name: string,
  handler: (action: DiscoveryEditorAction) => Promise<DiscoveryEditorReply> = async () =>
    reply(name),
  identity: Promise<AiChatAuthorInfo> = Promise.resolve({ type: "user", id: name, name }),
) => {
  const discoveryEditor = vi.fn<AuthenticatedApi["discoveryEditor"]>(
    (_workspace: string, _workpiece: number, action: DiscoveryEditorAction) => handler(action),
  );
  return {
    stub: {
      whoami: () => identity,
      amIAdmin: async () => false,
      discoveryEditor,
    } as unknown as RpcStub<AuthenticatedApi>,
    discoveryEditor,
  };
};
let root: Root | undefined, host: HTMLElement | undefined;
let confirmed: string | undefined;
const Identity = () => {
  const auth = useAuthenticatedApi();
  confirmed = auth.isCurrentUserConfirmed ? auth.currentUser?.id : undefined;
  return null;
};
const show = (client: ReturnType<typeof api>, searchOnly = false, target = output) => {
  if (!root) {
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
  }
  flushSync(() =>
    root!.render(
      <AuthProvider authenticatedApi={client.stub} onLogout={() => {}}>
        <Identity />
        <DiscoveryEditor output={target} searchOnly={searchOnly} onClose={() => {}} />
      </AuthProvider>,
    ),
  );
};
const settle = () =>
  new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
const title = () => page.getByLabelText("Search title", { exact: true });
const saveIndex = () => page.getByRole("button", { name: "Save & index", exact: true });
const search = async () => {
  await userEvent.fill(page.getByLabelText("Keyword or title"), "private");
  await userEvent.click(page.getByRole("button", { name: "Search", exact: true }));
};
afterEach(() => {
  flushSync(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  confirmed = undefined;
});

it("clears old search metadata on mounted API replacement before the next identity confirms", async () => {
  const old = api("old"),
    who = deferred<AiChatAuthorInfo>(),
    next = api("next", undefined, who.promise);
  show(old, true);
  await search();
  await expect.element(page.getByText("old private result", { exact: true })).toBeVisible();
  show(next, true);
  expect(document.body.textContent).not.toContain("old private");
  expect(confirmed).toBeUndefined();
  expect(next.discoveryEditor).not.toHaveBeenCalled();
  who.resolve({ type: "user", id: "next", name: "Next" });
  await settle();
  await expect.poll(() => confirmed).toBe("next");
  await expect.element(page.getByLabelText("Keyword or title")).toHaveValue("");
  expect(document.body.textContent).not.toContain("old private");
});

it("clears private draft immediately and leaves management disabled after replacement load denies", async () => {
  show(api("old"));
  await expect.element(title()).toHaveValue("old private draft");
  show(
    api("next", async () => {
      throw new Error("Denied");
    }),
  );
  expect(document.body.textContent).not.toContain("old private");
  await expect.element(page.getByRole("alert")).toBeVisible();
  await expect.element(title()).toHaveValue("");
  await expect.element(saveIndex()).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: "Save draft", exact: true }))
    .not.toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: "Remove from search", exact: true }))
    .not.toBeInTheDocument();
});

it("discards a late old search after replacement identity confirmation", async () => {
  const pending = deferred<DiscoveryEditorReply>();
  show(
    api("old", () => pending.promise),
    true,
  );
  await search();
  show(api("next"), true);
  await settle();
  await expect.poll(() => confirmed).toBe("next");
  pending.resolve(reply("old"));
  await settle();
  expect(document.body.textContent).not.toContain("old private");
  await expect.element(page.getByLabelText("Keyword or title")).toHaveValue("");
  expect(document.body.textContent).not.toContain("Open · revision");
});

it("does not continue from a stale save into index on either API", async () => {
  const saved = deferred<DiscoveryEditorReply>(),
    load = deferred<DiscoveryEditorReply>();
  const old = api("old", (action) =>
    action.kind === "save" ? saved.promise : Promise.resolve(reply("old")),
  );
  const next = api("next", () => load.promise);
  show(old);
  await expect.element(title()).toHaveValue("old private draft");
  await userEvent.fill(title(), "Authored revision");
  await userEvent.click(saveIndex());
  expect(old.discoveryEditor.mock.calls.at(-1)?.[2].kind).toBe("save");
  show(next);
  await settle();
  saved.resolve(reply("old"));
  await settle();
  expect(old.discoveryEditor.mock.calls.some((call) => call[2].kind === "index")).toBe(false);
  expect(next.discoveryEditor.mock.calls.map((call) => call[2].kind)).toEqual(["load"]);
  await expect.element(saveIndex()).not.toBeInTheDocument();
  expect(document.body.textContent).not.toContain("old private");
  load.resolve(reply("next"));
  await settle();
  await expect.element(title()).toHaveValue("next private draft");
});

for (const kind of ["load", "search", "save", "index", "withdraw"] as const) {
  for (const outcome of ["resolve", "reject"] as const) {
    it(`ignores late ${kind} ${outcome} and finally while the replacement management load is pending`, async () => {
      const pending = deferred<DiscoveryEditorReply>(),
        replacement = deferred<DiscoveryEditorReply>();
      const old = api("old", (action) =>
        action.kind === kind ? pending.promise : Promise.resolve(reply("old")),
      );
      show(old, kind === "search");
      if (kind === "search") await search();
      else if (kind !== "load") {
        await vi.waitUntil(
          () =>
            (document.querySelector("input") as HTMLInputElement | null)?.value ===
            "old private draft",
        );
        if (kind === "save") await userEvent.fill(title(), "Changed title");
        await userEvent.click(
          kind === "withdraw"
            ? page.getByRole("button", { name: "Remove from search", exact: true })
            : saveIndex(),
        );
      } else await settle();
      expect(old.discoveryEditor.mock.calls.some((call) => call[2].kind === kind)).toBe(true);
      show(api("next", () => replacement.promise));
      await settle();
      if (outcome === "resolve") pending.resolve(reply("old"));
      else pending.reject(new Error("Old private failure"));
      await settle();
      await expect.element(title()).toHaveValue("");
      await expect.element(saveIndex()).not.toBeInTheDocument();
      expect(document.body.textContent).not.toContain("old private");
      expect(document.querySelector('[role="alert"]')).toBeNull();
      await expect.element(page.getByRole("status")).toHaveTextContent("Working…");
      replacement.resolve(reply("next"));
      await settle();
      await expect.element(title()).toHaveValue("next private draft");
    });
  }
}

it("resets on native target and mode changes but preserves edits on same-scope rerenders and saves", async () => {
  const client = api("same");
  show(client);
  await expect.element(title()).toHaveValue("same private draft");
  await userEvent.fill(title(), "Unsaved authored text");
  show(client, false, { ...output, title: "Renamed native app" });
  await settle();
  await expect.element(title()).toHaveValue("Unsaved authored text");
  expect(client.discoveryEditor.mock.calls.filter((call) => call[2].kind === "load")).toHaveLength(
    1,
  );
  await userEvent.click(page.getByRole("button", { name: "Save draft", exact: true }));
  await settle();
  await expect.element(title()).toHaveValue("Unsaved authored text");
  show(client, true);
  await search();
  await expect.element(page.getByText("same private result", { exact: true })).toBeVisible();
  show(client, true, { ...output, workpieceId: 2 });
  expect(document.body.textContent).not.toContain("same private result");
  await expect.element(page.getByLabelText("Keyword or title")).toHaveValue("");
});

it("round trips all authored fields and submits only the returned saved identity, with no write on open or test search", async () => {
  let state = reply("author");
  state.procedures = [{ id: "00000000-0000-4000-8000-000000000001", title: "Approved procedure" }];
  const client = api("author", async (action) => {
    if (action.kind === "save")
      state = {
        ...state,
        entry: {
          ...state.entry!,
          ...action.fields,
          revision: 2,
          digest: "b".repeat(64),
          generation: 3,
        },
      };
    return state;
  });
  show(client);
  await expect.element(title()).toHaveValue("author private draft");
  expect(client.discoveryEditor.mock.calls.map((c) => c[2].kind)).toEqual(["load"]);
  await userEvent.fill(title(), "My selected title");
  await userEvent.fill(page.getByLabelText("Purpose", { exact: true }), "Author purpose");
  await userEvent.fill(page.getByLabelText("Aliases (one per line)"), "Alias one\nAlias two");
  await userEvent.fill(
    page.getByLabelText("Example queries (one per line)"),
    "Find my plan\nShow a template",
  );
  await userEvent.click(page.getByRole("checkbox", { name: "Approved procedure" }));
  await userEvent.click(saveIndex());
  await expect
    .poll(() => client.discoveryEditor.mock.calls.some((c) => c[2].kind === "index"))
    .toBe(true);
  const saved = client.discoveryEditor.mock.calls.find((c) => c[2].kind === "save")![2];
  expect(saved).toMatchObject({
    kind: "save",
    expectedRevision: 1,
    fields: {
      title: "My selected title",
      purpose: "Author purpose",
      aliases: ["Alias one", "Alias two"],
      examples: ["Find my plan", "Show a template"],
      procedures: ["00000000-0000-4000-8000-000000000001"],
    },
  });
  expect(client.discoveryEditor.mock.calls.find((c) => c[2].kind === "index")![2]).toEqual({
    kind: "index",
    selection: { entryId: "author" },
    revision: 2,
    digest: "b".repeat(64),
    generation: 3,
  });
  await userEvent.click(page.getByRole("button", { name: "Test search", exact: true }));
  await search();
  expect(client.discoveryEditor.mock.calls.map((c) => c[2].kind)).toEqual([
    "load",
    "save",
    "index",
    "search",
  ]);
  await userEvent.click(page.getByRole("button", { name: "Edit selected entry" }));
  await expect.element(title()).toHaveValue("My selected title");
});

it("keeps local and server conflict work separate until explicit merge, then saves against the loaded current revision", async () => {
  let changed = false;
  const client = api("conflict", async (action) => {
    const value = reply("conflict");
    if (action.kind === "save" && !changed) {
      changed = true;
      throw new Error("DISCOVERY_CONFLICT");
    }
    if (changed)
      value.entry = {
        ...value.entry!,
        title: "Concurrent server title",
        revision: 4,
        digest: "c".repeat(64),
      };
    return value;
  });
  show(client);
  await expect.element(title()).toHaveValue("conflict private draft");
  await userEvent.fill(title(), "My unsaved title");
  await userEvent.click(page.getByRole("button", { name: "Save draft", exact: true }));
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent(
      "Saved state changed. Your edits are kept. Load current state to merge or reload.",
    );
  await expect.element(title()).toHaveValue("My unsaved title");
  await userEvent.click(page.getByRole("button", { name: "Load current state" }));
  await expect
    .poll(
      () => document.querySelector('[aria-label="Conflict and current server state"]')?.textContent,
    )
    .toContain("Concurrent server title");
  await expect.element(title()).toHaveValue("My unsaved title");
  await userEvent.click(
    page.getByRole("button", { name: "Merge: keep my fields on current revision" }),
  );
  await userEvent.click(page.getByRole("button", { name: "Save draft", exact: true }));
  await expect
    .poll(() => client.discoveryEditor.mock.calls.filter((c) => c[2].kind === "save").length)
    .toBe(2);
  expect(client.discoveryEditor.mock.calls.at(-1)![2]).toMatchObject({
    kind: "save",
    expectedRevision: 4,
    fields: { title: "My unsaved title" },
  });
});

it("retries the exact older request without saving the newer draft and separates publisher and editor controls", async () => {
  const state = reply("retry");
  state.entry = {
    ...state.entry!,
    revision: 8,
    requestedRevision: 3,
    requested: { requestId: "request", revision: 3, digest: "d".repeat(64), generation: 2 },
  };
  const client = api("retry", async () => state);
  show(client);
  await expect.element(title()).toHaveValue("retry private draft");
  await userEvent.fill(title(), "Still private newer edit");
  await userEvent.click(page.getByRole("button", { name: "Retry requested revision 3" }));
  expect(client.discoveryEditor.mock.calls.at(-1)![2]).toEqual({
    kind: "retry",
    selection: { entryId: "retry" },
    request: state.entry.requested,
  });
  expect(client.discoveryEditor.mock.calls.some((c) => c[2].kind === "save")).toBe(false);
  const denied = reply("editor");
  denied.context = { ...denied.context!, canPublish: false, canRemove: false };
  show(api("editor", async () => denied));
  await expect.element(title()).toHaveValue("editor private draft");
  await expect.element(page.getByRole("button", { name: "Save draft", exact: true })).toBeEnabled();
  await expect.element(saveIndex()).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: "Remove from search", exact: true }))
    .not.toBeInTheDocument();
});

it("clears private fields on a changed destination response and cannot chain that save to indexing", async () => {
  const client = api("scope", async (action) =>
    action.kind === "save" ? { ...reply("scope"), spaceId: "replacement-space" } : reply("scope"),
  );
  show(client);
  await expect.element(title()).toHaveValue("scope private draft");
  await userEvent.fill(title(), "Private changed fields");
  await userEvent.click(saveIndex());
  await expect
    .poll(
      () => document.querySelector('input[aria-label="Search title"]')?.getAttribute("value") ?? "",
    )
    .toBe("");
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent(
      "The destination changed. Private state was cleared. Choose a target again.",
    );
  expect(client.discoveryEditor.mock.calls.some((c) => c[2].kind === "index")).toBe(false);
});

it("uses an observed native template version for explicit binding, without selection or index side effects", async () => {
  const client = api("picker", async (action) => ({
    ...reply("picker"),
    choices:
      action.kind === "choices"
        ? [{ id: "template-one", title: "Owned plan", bindingVersion: 7 }]
        : [],
  }));
  show(client);
  await expect.element(title()).toHaveValue("picker private draft");
  await userEvent.click(page.getByRole("button", { name: "Choose target", exact: true }));
  await userEvent.click(page.getByRole("button", { name: "Find my eligible templates" }));
  await userEvent.click(
    page.getByRole("button", { name: "Bind Owned plan to this Space (does not index)" }),
  );
  expect(client.discoveryEditor.mock.calls.map((c) => c[2].kind)).toEqual([
    "load",
    "choices",
    "bind",
  ]);
  expect(client.discoveryEditor.mock.calls.at(-1)![2]).toEqual({
    kind: "bind",
    blueprintId: "template-one",
    expectedBindingVersion: 7,
  });
  await expect.element(page.getByRole("status").filter({ hasText: "Binding saved" })).toBeVisible();
});

it('ignores a pending save across an explicit management entry replacement without submitting it', async () => {
  const pending = deferred<DiscoveryEditorReply>();
  const next = {...reply('replacement'), spaceId:'old-space'};
  const client = api('old', async action => {
    if (action.kind === 'save') return pending.promise;
    if (action.kind === 'list') return {...reply('old'), entries:[{entry:next.entry!,context:next.context!,spaceId:next.spaceId,environment:'test',branch:'main'}]};
    if (action.kind === 'load' && action.selection && 'entryId' in action.selection) return next;
    return reply('old');
  });
  show(client); await expect.element(title()).toHaveValue('old private draft');
  await userEvent.fill(title(),'Pending local edit'); await userEvent.click(saveIndex());
  await userEvent.click(page.getByRole('button',{name:'Manage entries',exact:true}));
  await userEvent.click(page.getByRole('button',{name:'Find entries',exact:true}));
  await userEvent.click(page.getByRole('button',{name:'Manage replacement private draft',exact:true}));
  await expect.element(title()).toHaveValue('replacement private draft');
  pending.resolve(reply('old')); await settle();
  await expect.element(title()).toHaveValue('replacement private draft');
  expect(client.discoveryEditor.mock.calls.some(c=>c[2].kind==='index')).toBe(false);
});

it("shows who acted on an entry, when and why indexing failed, only when asked and page by page", async () => {
  const event = (n: number, overrides: object = {}) => ({
    id: `00000000-0000-4000-8000-00000000000${n}`,
    action: "saved" as const,
    actorType: "user" as const,
    actor: `${n}${n}${n}${n}aaaa-0000-4000-8000-000000000000`,
    revision: n,
    generation: 0,
    requestedRevision: null,
    failureReason: null,
    at: new Date(Date.now() - n * 60_000).toISOString(),
    ...overrides,
  });
  const client = api("audit", async (action) => {
    if (action.kind !== "history") return reply("audit");
    if (action.cursor === null)
      return {
        ...reply("audit"),
        nextCursor: "20",
        history: [
          event(3, { action: "failed", actorType: "system", requestedRevision: 2, failureReason: "PROVIDER_TIMEOUT" }),
          event(2, { action: "submitted", requestedRevision: 2 }),
        ],
      };
    return { ...reply("audit"), history: [event(1)] };
  });
  show(client);
  await expect.element(title()).toHaveValue("audit private draft");
  expect(client.discoveryEditor.mock.calls.some(([, , a]) => a.kind === "history")).toBe(false);
  await userEvent.click(page.getByRole("button", { name: "Show activity" }));
  const activity = page.getByRole("region", { name: "Entry activity" });
  await expect.element(activity.getByText("Indexing failed · revision 2")).toBeVisible();
  await expect.element(activity.getByText("Reason: PROVIDER_TIMEOUT")).toBeVisible();
  await expect.element(activity.getByText("Requested indexing · revision 2")).toBeVisible();
  await expect.element(activity.getByText("3333aaaa")).toBeVisible();
  expect(client.discoveryEditor.mock.calls.find(([, , a]) => a.kind === "history")?.[2]).toEqual({
    kind: "history",
    selection: { entryId: "audit" },
    cursor: null,
  });
  await userEvent.click(page.getByRole("button", { name: "Older activity" }));
  await expect.element(activity.getByText("Saved draft · revision 1")).toBeVisible();
  await expect.element(activity.getByText("Indexing failed · revision 2")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Older activity" })).not.toBeInTheDocument();
  // An audit read never writes.
  expect(
    client.discoveryEditor.mock.calls.every(([, , a]) => ["load", "history"].includes(a.kind)),
  ).toBe(true);
});

it("fits a phone: no sideways scroll, every control inside the dialog and operable", async () => {
  const previous = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(375, 667);
  try {
    const saves: DiscoveryEditorAction[] = [];
    const client = api("phone", async (action) => {
      if (action.kind === "save" || action.kind === "index") saves.push(action);
      return reply("phone");
    });
    show(client);
    await expect.element(title()).toHaveValue("phone private draft");
    const dialog = document.querySelector<HTMLElement>("[role='dialog']")!;
    const box = dialog.getBoundingClientRect();
    expect(box.left).toBeGreaterThanOrEqual(0);
    expect(box.right).toBeLessThanOrEqual(375);
    expect(dialog.scrollWidth).toBeLessThanOrEqual(dialog.clientWidth);
    // Tall content scrolls inside the dialog instead of running off the screen.
    expect(box.height).toBeLessThanOrEqual(667);
    for (const name of ["Edit selected entry", "Choose target", "Manage entries", "Test search",
      "Save draft", "Save & index", "Remove from search", "Load current state", "Show activity", "Close"]) {
      const button = page.getByRole("button", { name, exact: true }).first();
      await expect.element(button).toBeInTheDocument();
      const rect = button.element().getBoundingClientRect();
      expect({ name, left: rect.left >= box.left }).toEqual({ name, left: true });
      expect({ name, right: rect.right <= box.right }).toEqual({ name, right: true });
    }
    await userEvent.fill(title(), "Phone title");
    await saveIndex().element().scrollIntoView();
    await userEvent.click(saveIndex());
    await expect.poll(() => saves.map((a) => a.kind)).toEqual(["save", "index"]);
    await userEvent.click(page.getByRole("button", { name: "Test search", exact: true }));
    await search();
    await expect.element(page.getByText("phone private result", { exact: true })).toBeVisible();
    expect(dialog.scrollWidth).toBeLessThanOrEqual(dialog.clientWidth);
  } finally {
    await page.viewport(previous.width, previous.height);
  }
});

it("tells the author what to fix, locally and when InferOps rejects the fields, keeping the edits", async () => {
  const writes: DiscoveryEditorAction[] = [];
  const client = api("valid", async (action) => {
    if (action.kind === "save") {
      writes.push(action);
      throw new Error("DISCOVERY_INVALID: rejected");
    }
    return reply("valid");
  });
  show(client);
  await expect.element(title()).toHaveValue("valid private draft");
  await userEvent.fill(page.getByLabelText("Purpose"), "");
  await userEvent.click(page.getByRole("button", { name: "Save draft" }));
  await expect
    .element(page.getByText("Enter a purpose of at most 2,000 characters."))
    .toHaveRole("alert");
  expect(writes).toEqual([]);
  await userEvent.fill(page.getByLabelText("Purpose"), "See https://example.test");
  await userEvent.click(page.getByRole("button", { name: "Save draft" }));
  await expect.element(page.getByText(/^InferOps rejected these fields\./)).toHaveRole("alert");
  expect(writes).toHaveLength(1);
  await expect.element(page.getByLabelText("Purpose")).toHaveValue("See https://example.test");
});

it("names procedures by their authorized title in the reviewed diff, and marks unreadable ones", async () => {
  const known = "6f1c2d3e-4a5b-4c6d-8e7f-8091a2b3c4d5",
    hidden = "00000000-0000-4000-8000-0000000000dd";
  const base = reply("diff");
  show(
    api("diff", async () => ({
      ...base,
      procedures: [{ id: known, title: "Site visit checklist" }],
      entry: {
        ...base.entry!,
        procedures: [known, hidden],
        indexedFields: { ...base.entry!, procedures: [] },
      },
    })),
  );
  const diff = page.getByRole("region", { name: "Review changes from indexed metadata" });
  await expect
    .element(diff.getByText(/^After: Site visit checklist\nUnavailable reference 00000000/))
    .toBeVisible();
  expect(diff.element().textContent).not.toContain(`After: ${known}`);
});
