import { Input } from "@cloudflare/kumo";
import { useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import type {
  DiscoveryEditorAction,
  DiscoveryEditorReply,
  DiscoverySearchHit,
  DiscoverySearchMatch,
  DiscoverySearchSummary,
} from "@gadgets/workshop-shared/discovery-editor";
import { WorkshopButton } from "../../components/WorkshopControls";
import { useDiscoveryOperation } from "./useDiscoveryOperation";

const matchLabels: Record<DiscoverySearchMatch, string> = {
  title: "title",
  alias: "alias",
  lexical: "keywords",
  semantic: "meaning",
};
const fallbackLabels: Record<string, string> = {
  not_configured: "semantic search is not configured",
  no_provider: "no embedding provider is configured",
  provider_unpinned: "the embedding model is not pinned",
  provider_failed: "the embedding provider failed",
  not_indexed: "entries are not semantically indexed yet",
  model_mismatch: "entries were indexed with another model",
  unavailable: "semantic ranking was unavailable",
  timeout: "semantic ranking timed out",
};

const modeText = (summary: DiscoverySearchSummary) =>
  summary.mode === "semantic"
    ? "Match mode: semantic. Ranked by meaning and keywords."
    : `Match mode: keyword. Matched on titles, aliases and words only, because ${
        (summary.reason && fallbackLabels[summary.reason]) ?? "semantic ranking did not run"
      }.`;

/** How this hit's indexed revision compares with the draft open in the editor, if it is that entry. */
const draftText = (hit: DiscoverySearchHit, draft: { revision: number }) =>
  hit.indexedRevision < draft.revision
    ? `This is the entry you are editing. Search shows indexed revision ${hit.indexedRevision}, but your saved draft is revision ${draft.revision}. Update the index to show your draft.`
    : `This is the entry you are editing. Search shows your saved draft, revision ${draft.revision}.`;

/**
 * Shared `discovery.search`, exactly as people with access to this Space see it: active indexed
 * entries only, never a private preview of a draft. Opening a hit resolves it again; native
 * arrival rechecks permission and never installs a template.
 */
export const DiscoverySearch = ({
  call,
  draft,
  onClose,
}: {
  call: (action: DiscoveryEditorAction) => Promise<DiscoveryEditorReply>;
  /** The saved entry open in the editor, to compare its draft with what search shows. */
  draft: { entryId: string; revision: number } | null;
  onClose: () => void;
}) => {
  const navigate = useNavigate();
  const [query, setQuery] = useState("");
  const [answer, setAnswer] = useState<{
    results: DiscoverySearchHit[];
    summary: DiscoverySearchSummary;
  } | null>(null);
  const { busy, error, run } = useDiscoveryOperation();
  const search = () => {
    void run(async (current) => {
      setAnswer(null);
      const reply = await call({ kind: "search", query });
      if (current() && reply.search) setAnswer({ results: reply.results, summary: reply.search });
    });
  };
  const open = (entryId: string) => {
    void run(async (current) => {
      const { opened } = await call({ kind: "open", entryId });
      if (!current() || !opened) return;
      onClose();
      if (opened.target.kind === "blueprint")
        void navigate({ to: "/blueprint/$id", params: { id: opened.target.objectKey } });
      else {
        const [workspaceId, workpieceId] = opened.target.objectKey.split(".");
        void navigate({
          to: "/workspace/$id",
          params: { id: workspaceId! },
          search: { w: Number(workpieceId) },
        });
      }
    });
  };
  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        search();
      }}
    >
      <p className="text-sm text-kumo-subtle">
        Shows what people with access to this Space find in search: indexed entries only. It is not
        a private preview, so saved drafts and unindexed edits never appear.
      </p>
      <Input
        label="Search for"
        value={query}
        maxLength={200}
        disabled={busy}
        onChange={(e) => setQuery(e.target.value)}
      />
      <WorkshopButton type="submit" disabled={busy || !query.trim()}>
        Search
      </WorkshopButton>
      {answer && (
        <section aria-label="Search results" className="space-y-3">
          <p role="status" className="text-sm">
            {modeText(answer.summary)}
            {answer.summary.entries === "unavailable" && " InferOS entries did not answer."}
            {answer.summary.partial && " Some sources did not answer, so this list may be incomplete."}
          </p>
          {!answer.results.length && <p>No indexed InferOS entries match.</p>}
          {answer.results.length > 0 && (
            <ol className="space-y-3">
              {answer.results.map((hit) => (
                <li key={hit.entryId} className="space-y-1 rounded-lg border border-kumo-line p-3">
                  <h3 className="font-medium">
                    <span className="text-kumo-subtle">#{hit.rank} · </span>
                    <span>{hit.title}</span>
                  </h3>
                  <p className="text-sm">{hit.excerpt}</p>
                  <p className="text-sm text-kumo-subtle">
                    {hit.kind === "blueprint" ? "Blueprint template" : "Installed app"} · Matched on{" "}
                    {hit.reasons.map((reason) => matchLabels[reason]).join(", ")} · Indexed revision{" "}
                    {hit.indexedRevision}
                  </p>
                  {draft?.entryId === hit.entryId && (
                    <p className="text-sm">{draftText(hit, draft)}</p>
                  )}
                  <WorkshopButton disabled={busy} onClick={() => open(hit.entryId)}>
                    Open {hit.title}
                  </WorkshopButton>
                </li>
              ))}
            </ol>
          )}
        </section>
      )}
      {error && (
        <p role="alert" className="text-kumo-danger">
          {error}
        </p>
      )}
    </form>
  );
};
