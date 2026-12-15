import { Input } from "@cloudflare/kumo";
import { useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import type {
  DiscoveryEditorAction,
  DiscoveryEditorReply,
  DiscoveryKeywordResult,
} from "@gadgets/workshop-shared/discovery-editor";
import { WorkshopButton } from "../../components/WorkshopControls";
import { useDiscoveryOperation } from "./useDiscoveryOperation";

/** Side-effect-free keyword test; native arrival rechecks permission and never installs a template. */
export const DiscoverySearch = ({
  call,
  onClose,
}: {
  call: (action: DiscoveryEditorAction) => Promise<DiscoveryEditorReply>;
  onClose: () => void;
}) => {
  const navigate = useNavigate();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<DiscoveryKeywordResult[]>([]);
  const [searched, setSearched] = useState(false);
  const { busy, error, run } = useDiscoveryOperation();
  const search = () => {
    void run(async (current) => {
      setResults([]);
      setSearched(false);
      const reply = await call({ kind: "search", query });
      if (current()) {
        setResults(reply.results);
        setSearched(true);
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
        Keyword-only test of active entries you can use. This does not save or index drafts.
      </p>
      <Input
        label="Keyword or title"
        value={query}
        maxLength={200}
        disabled={busy}
        onChange={(e) => setQuery(e.target.value)}
      />
      <WorkshopButton type="submit" disabled={busy || !query.trim()}>
        Search
      </WorkshopButton>
      {searched && !results.length && <p>No authorized keyword matches.</p>}
      {results.map((result) => (
        <section key={result.id} className="rounded-lg border border-kumo-line p-3">
          <h3>{result.title}</h3>
          <p>{result.purpose}</p>
          <WorkshopButton
            onClick={() => {
              onClose();
              if (result.target.kind === "blueprint")
                void navigate({ to: "/blueprint/$id", params: { id: result.target.objectKey } });
              else if (result.workspaceId !== null && result.workpieceId !== null)
                void navigate({
                  to: "/workspace/$id",
                  params: { id: result.workspaceId },
                  search: { w: result.workpieceId },
                });
            }}
          >
            Open · revision {result.revision}
          </WorkshopButton>
        </section>
      ))}
      {error && <p role="alert">{error}</p>}
    </form>
  );
};
