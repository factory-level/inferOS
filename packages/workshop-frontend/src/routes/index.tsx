import { classifyRpcError, logRpcFailure, rpcFailureDescription } from "../rpcErrors";
import { useCreationSpace } from '../features/navigation/useActiveSpace';
import { useState, useEffect, useRef, useCallback } from "react";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useKumoToastManager } from "@cloudflare/kumo";
import { ChatComposer } from "../features/chat/composer/ChatComposer";
import HomeTaskSuggestions from "../components/AppShell/HomeTaskSuggestions";
import { AttentionList } from "../features/attention/AttentionList";
import { UpdateAvailableNotice } from "../features/deployment-updates/UpdateAvailableNotice";
import { useAuthenticatedApi } from "../AuthContext";
import { RpcStub } from "capnweb";
import {
  Overseer,
  AiChatAuthorInfo,
  CapsuleSpecifier,
  ChatAttachmentHandle,
  MessageFormatRef,
  SlashCommandRequest,
} from "@gadgets/workshop-shared/api";
import {
  cacheModels,
  getCachedModels,
  getStoredSelectedModel,
  persistSelectedModel,
  syncSelectedModel,
} from "../modelSelection";
import { useDocumentTitle } from "../useDocumentTitle";
import { homePromptFromSearch } from "../homePrompt";
import { composerDraftStorageKey } from "../features/chat/composer/draft/composerDraft";

type HomeSearch = {
  prompt?: string;
  cfos_native_state?: string;
  cfos_native_key?: string;
};

export const Route = createFileRoute("/")({
  component: HomePage,
  validateSearch: (search: Record<string, unknown>): HomeSearch => ({
    prompt: homePromptFromSearch(search.prompt),
    cfos_native_state: typeof search.cfos_native_state === "string"
      ? search.cfos_native_state : undefined,
    cfos_native_key: typeof search.cfos_native_key === "string"
      ? search.cfos_native_key : undefined,
  }),
});

// The Home page is the "new workspace" launcher. Persistent navigation (recents, favorites) lives
// in the AppShell rail, so this page focuses on a single thing: composing the first message of a
// new gadget — a centered column with a hero, the prompt composer, and a few task suggestions.
function HomePage() {
  return <HomePageContent prompt={Route.useSearch().prompt} />;
}

export function HomePageContent({ prompt }: HomeSearch) {
  useDocumentTitle("Home");

  const { authenticatedApi, currentUser, isCurrentUserConfirmed } = useAuthenticatedApi();
  // Whose remembered models to show: nobody's until the server has confirmed who is signed in.
  const userId = isCurrentUserConfirmed ? currentUser?.id : undefined;
  const navigate = useNavigate();
  const toasts = useKumoToastManager();

  // Starts on what this browser last saw, so the selector doesn't wait on the server.
  const [models, setModels] = useState<AiChatAuthorInfo[]>(() => getCachedModels(userId));
  const [selectedModel, setSelectedModel] = useState<string | null>(
    () => getStoredSelectedModel(userId, models),
  );
  const [modelsLoading, setModelsLoading] = useState(models.length === 0);
  // Bumped each time a task suggestion is picked; the composer re-seeds its text off the nonce.
  const [seed, setSeed] = useState<{ text: string; nonce: number } | null>(null);

  useEffect(() => {
    if (!prompt) return;
    setSeed((previous) => ({ text: prompt, nonce: (previous?.nonce ?? 0) + 1 }));
    navigate({ to: "/", search: {}, replace: true });
  }, [navigate, prompt]);

  useEffect(() => {
    let cancelled = false;
    Promise.all([authenticatedApi.listModels(), syncSelectedModel(authenticatedApi)])
      .then(([list, syncedUserId]) => {
        if (cancelled) return;
        cacheModels(syncedUserId, list);
        setModels(list);
        setSelectedModel(getStoredSelectedModel(syncedUserId, list));
        setModelsLoading(false);
      })
      .catch((err) => {
        if (!cancelled) setModelsLoading(false);
        logRpcFailure("Failed to fetch models:", err);
        // Toast unless it's a connection error (reconnect refetches); a do-reset here already
        // survived the Worker's same-colo retry, so the user should hear about it.
        if (classifyRpcError(err) !== "connection") {
          toasts.add({ title: "Couldn't load AI models", variant: "error" });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [authenticatedApi]);

  const handleModelChange = useCallback((value: string | null) => {
    setSelectedModel(value);
    persistSelectedModel(authenticatedApi, userId, value);
  }, [authenticatedApi, userId]);

  // Pre-create a provisional gadget as soon as the user starts interacting, so that navigation
  // after submit is instant. Same pattern as before — disposed on unmount if never consumed.
  // It is made in no Space: the Space is the one active when the workspace is submitted, and is set
  // then (the server checks the person's grant), so a switch while typing is honoured.
  const provisionalOverseerRef = useRef<{ stub: RpcStub<Overseer>; spaceId: string | null } | null>(null);
  const creationSpace = useCreationSpace();
  const ensureProvisionalGadget = useCallback(() => {
    if (!provisionalOverseerRef.current) {
      provisionalOverseerRef.current = { stub: authenticatedApi.newWorkspace(), spaceId: null };
    }
  }, [authenticatedApi]);

  useEffect(() => {
    return () => {
      provisionalOverseerRef.current?.stub[Symbol.dispose]();
      provisionalOverseerRef.current = null;
    };
  }, []);

  const handleSend = useCallback(
    async (
      message: string | SlashCommandRequest,
      modelId: string | null,
      capsules?: CapsuleSpecifier[],
      attachments?: ChatAttachmentHandle[],
      formats?: MessageFormatRef[],
    ) => {
      try {
        const spaceId = await creationSpace();
        ensureProvisionalGadget();
        const provisional = provisionalOverseerRef.current!;
        const overseer = provisional.stub;
        if (provisional.spaceId !== spaceId) {
          await overseer.setSpace(spaceId);
          provisional.spaceId = spaceId;
        }
        // Pipeline both independent calls in one batch, but settle both before releasing the stub.
        const [chat, {id}] = await Promise.all([
          overseer.newChat(message, modelId, capsules, attachments, formats),
          overseer.getMetadata(),
        ]);
        provisionalOverseerRef.current?.stub[Symbol.dispose]();
        provisionalOverseerRef.current = null;
        // Open the conversation we just started.
        navigate({ to: "/workspace/$id", params: { id }, search: { chat } });
      } catch (err) {
        const transient = logRpcFailure("Failed to create gadget:", err,
            { reportSite: "workspace.create" });
        // A retry reuses the provisional gadget while the draft contains gadget-scoped references.
        if (!attachments?.length && !capsules?.length) {
          provisionalOverseerRef.current?.stub[Symbol.dispose]();
          provisionalOverseerRef.current = null;
        }
        if (!transient) {
          toasts.add({
            title: "Failed to create workspace",
            description: rpcFailureDescription(err),
            variant: "error",
          });
        }
        throw err;
      }
    },
    [creationSpace, ensureProvisionalGadget, navigate, toasts],
  );

  const getOverseer = useCallback((): RpcStub<Overseer> => {
    ensureProvisionalGadget();
    return provisionalOverseerRef.current!.stub;
  }, [ensureProvisionalGadget]);

  const createCapsuleGatekeeper = useCallback(
    (accountId: number, url: string) => {
      ensureProvisionalGadget();
      return provisionalOverseerRef.current!.stub.newGatekeeper(accountId, url);
    },
    [ensureProvisionalGadget],
  );

  return (
    <div className="flex min-h-full w-full flex-col items-center px-4 pb-10 pt-5 sm:px-8 sm:py-9 lg:pt-12">
      <UpdateAvailableNotice />
      <div className="@container/home flex w-full max-w-4xl flex-col gap-5 sm:gap-6">
        <AttentionList />
        <header className="grid min-w-0 overflow-hidden rounded-2xl border border-kumo-line bg-kumo-elevated @2xl/home:grid-cols-2">
          <div className="flex min-w-0 flex-col justify-center gap-2 p-5 @2xl/home:p-7">
            <h1 className="text-balance text-2xl font-semibold tracking-tight leading-tight text-kumo-default @2xl/home:text-3xl @4xl/home:text-4xl">
              What are we working on?
            </h1>
            <p className="text-pretty text-sm leading-5 text-kumo-subtle">
              Ask a question, draft a document or build an app.
            </p>
          </div>
          <img
            className="row-start-1 h-full max-h-44 w-full object-cover @2xl/home:col-start-2 @2xl/home:row-auto @2xl/home:max-h-none [@media(max-height:520px)]:hidden"
            src="/apps/studio.svg"
            alt=""
            width="1000"
            height="480"
          />
        </header>

        {/* Composer */}
        <ChatComposer
          createCapsuleGatekeeper={createCapsuleGatekeeper}
          getOverseer={getOverseer}
          onSend={handleSend}
          isAgentActive={false}
          models={models}
          selectedModel={selectedModel === null ? null : { id: selectedModel }}
          modelsLoading={modelsLoading}
          onModelChange={handleModelChange}
          newChat
          offerFormats
          autoFocus
          minRows={3}
          seedText={seed?.text}
          seedNonce={seed?.nonce}
          draftStorageKey={currentUser
            ? composerDraftStorageKey(currentUser.id, "home")
            : undefined}
        />

        {/* A few example work tasks to spark ideas. Picking one seeds the composer above. */}
        <HomeTaskSuggestions
          onPick={(suggestion) =>
            setSeed((prev) => ({ text: suggestion, nonce: (prev?.nonce ?? 0) + 1 }))
          }
        />
      </div>
    </div>
  );
}
