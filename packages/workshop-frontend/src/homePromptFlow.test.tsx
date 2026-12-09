// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const testState = vi.hoisted(() => {
  const listModels = vi.fn<() => Promise<never[]>>(async () => []);
  const newWorkspace = vi.fn<() => never>();
  return {
    addToast: vi.fn<(toast: unknown) => void>(),
    authenticatedApi: { listModels, newWorkspace },
    currentUser: { id: "user-a", name: "User A" },
    listModels,
    navigate: vi.fn<(options: unknown) => void>(),
    newWorkspace,
    seeds: [] as Array<{ text?: string; nonce?: number }>,
    composer: {} as { getOverseer?: () => unknown; onSend?: (message: string, modelId: string | null) => Promise<void> },
    /** The Space active in InferLab when a creation is committed. */
    creationSpace: null as string | null,
    draftStorageKeys: [] as Array<string | undefined>,
  };
});

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useNavigate: () => testState.navigate,
}));

vi.mock("@cloudflare/kumo", () => ({
  useKumoToastManager: () => ({ add: testState.addToast }),
}));

vi.mock("./AuthContext", () => ({
  useAuthenticatedApi: () => ({
    authenticatedApi: testState.authenticatedApi,
    currentUser: testState.currentUser,
  }),
  useOptionalAuthenticatedApi: () => null,
}));

vi.mock("./features/chat/composer/ChatComposer", () => ({
  ChatComposer: ({ seedText, seedNonce, draftStorageKey, getOverseer, onSend }: {
    seedText?: string;
    seedNonce?: number;
    draftStorageKey?: string;
    getOverseer?: () => unknown;
    onSend?: (message: string, modelId: string | null) => Promise<void>;
  }) => {
    testState.composer = { getOverseer, onSend };
    testState.seeds.push({ text: seedText, nonce: seedNonce });
    testState.draftStorageKeys.push(draftStorageKey);
    return <textarea aria-label="Prompt" readOnly value={seedText ?? ""} />;
  },
}));

vi.mock("./features/navigation/useActiveSpace", () => ({
  useCreationSpace: () => async () => testState.creationSpace,
}));

vi.mock("./components/MeshBackground", () => ({ default: () => null }));
vi.mock("./components/AppShell/HomeTaskSuggestions", () => ({ default: () => null }));
vi.mock("./features/attention/AttentionList", () => ({ AttentionList: () => null }));
vi.mock("./features/deployment-updates/UpdateAvailableNotice", () => ({ UpdateAvailableNotice: () => null }));
vi.mock("./useDocumentTitle", () => ({ useDocumentTitle: () => {} }));

import { HomePageContent } from "./routes/index";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("Home prompt route flow", () => {
  let container: HTMLDivElement | undefined;
  let root: Root | undefined;

  afterEach(async () => {
    await act(async () => root?.unmount());
    container?.remove();
    localStorage.clear();
    testState.seeds.length = 0;
    testState.draftStorageKeys.length = 0;
    vi.clearAllMocks();
  });

  it("seeds the composer once, clears route state, and does not create a workspace", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root!.render(<HomePageContent prompt="Create a daily brief." />));

    expect(container.querySelector<HTMLTextAreaElement>('[aria-label="Prompt"]')?.value).toBe(
      "Create a daily brief.",
    );
    expect(Math.max(...testState.seeds.map(({ nonce }) => nonce ?? 0))).toBe(1);
    expect(testState.navigate).toHaveBeenCalledWith({ to: "/", search: {}, replace: true });
    expect(testState.newWorkspace).not.toHaveBeenCalled();
    expect(testState.draftStorageKeys).toContain("gadgets:composer-draft:v1:user-a:home");
  });

  // FAC-438 round 2: the Space is the one active when the workspace is submitted, not when the
  // person started typing (the provisional workspace is made then, in no Space).
  it("creates the workspace in the Space active at submit, after a switch while typing", async () => {
    const calls: string[] = [];
    const overseer = {
      setSpace: vi.fn<(spaceId: string | null) => Promise<void>>(async (spaceId) => { calls.push(`setSpace:${spaceId}`); }),
      newChat: vi.fn<() => Promise<number>>(async () => { calls.push("newChat"); return 1; }),
      getMetadata: vi.fn<() => Promise<{ id: string }>>(async () => ({ id: "ws-1" })),
      [Symbol.dispose]: vi.fn<() => void>(),
    };
    testState.newWorkspace.mockReturnValue(overseer as never);
    testState.creationSpace = "00000000-0000-4000-8000-00000000c100";
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root!.render(<HomePageContent />));
    testState.composer.getOverseer!();   // the person starts typing
    testState.creationSpace = "00000000-0000-4000-8000-00000000c200";   // and switches Space
    await act(async () => testState.composer.onSend!("Build a tracker", null));
    expect(testState.newWorkspace).toHaveBeenCalledTimes(1);
    expect(testState.newWorkspace).toHaveBeenCalledWith();
    expect(calls).toEqual(["setSpace:00000000-0000-4000-8000-00000000c200", "newChat"]);
    testState.creationSpace = null;
  });

  it("creates in no Space, and sets none, when no Space is active at submit", async () => {
    const overseer = {
      setSpace: vi.fn<(spaceId: string | null) => Promise<void>>(async () => {}),
      newChat: vi.fn<() => Promise<number>>(async () => 1),
      getMetadata: vi.fn<() => Promise<{ id: string }>>(async () => ({ id: "ws-2" })),
      [Symbol.dispose]: vi.fn<() => void>(),
    };
    testState.newWorkspace.mockReturnValue(overseer as never);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root!.render(<HomePageContent />));
    await act(async () => testState.composer.onSend!("Build a tracker", null));
    expect(overseer.setSpace).not.toHaveBeenCalled();
    expect(overseer.newChat).toHaveBeenCalledTimes(1);
  });
});
