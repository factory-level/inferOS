import { Input } from "@cloudflare/kumo";
import { useState } from "react";
import type {
  DiscoveryEditorAction,
  DiscoveryEditorListEntry,
  DiscoveryEditorReply,
} from "@gadgets/workshop-shared/discovery-editor";
import { WorkshopButton } from "../../components/WorkshopControls";
import { formatRelativeTime } from "../../utils/formatRelativeTime";
import { useDiscoveryOperation } from "./useDiscoveryOperation";

/** Stored authorized selections only; Outputs and native workspace inventory are not a shared catalog. */
export const DiscoveryEntryList = ({
  call,
  onSelect,
}: {
  call: (action: DiscoveryEditorAction) => Promise<DiscoveryEditorReply>;
  onSelect: (id: string) => void;
}) => {
  const [query, setQuery] = useState("");
  const [entries, setEntries] = useState<DiscoveryEditorListEntry[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [searched, setSearched] = useState(false);
  const { busy, error, run } = useDiscoveryOperation();
  const search = (more: boolean) => {
    void run(async (current) => {
      setEntries([]);
      setSearched(false);
      const result = await call({ kind: "list", query, cursor: more ? cursor : null });
      if (!current()) return;
      setEntries(result.entries);
      setCursor(result.nextCursor);
      setSearched(true);
    });
  };
  return (
    <section className="space-y-4" aria-label="Authorized management entries">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          search(false);
        }}
        className="space-y-2"
      >
        <Input
          label="Find managed entries"
          value={query}
          maxLength={200}
          disabled={busy}
          onChange={(e) => setQuery(e.target.value)}
        />
        <WorkshopButton type="submit" disabled={busy}>
          Find entries
        </WorkshopButton>
      </form>
      {searched && !entries.length && <p>No authorized entries match.</p>}
      {entries.map(({ entry, context, environment, branch }) => (
        <section key={entry.id} className="rounded-lg border border-kumo-line p-3">
          <h3 className="font-medium">{entry.title}</h3>
          <p className="text-sm">
            {context.sourceLabel} · {context.target.kind} · {context.spaceLabel} · {environment}
            {branch ? ` / ${branch}` : ""}
          </p>
          <p className="text-sm">
            Owner: {context.ownerLabel ?? "Unavailable"} · {entry.status}
          </p>
          <p className="text-sm">
            Draft {entry.revision} · Requested {entry.requestedRevision ?? "none"} · Indexed{" "}
            {entry.indexedRevision ?? "none"} · Updated{" "}
            <time dateTime={entry.updatedAt} title={new Date(entry.updatedAt).toLocaleString()}>
              {formatRelativeTime(new Date(entry.updatedAt))}
            </time>
          </p>
          <WorkshopButton disabled={busy} onClick={() => onSelect(entry.id)}>
            Manage {entry.title}
          </WorkshopButton>
        </section>
      ))}
      {cursor && (
        <WorkshopButton disabled={busy} onClick={() => search(true)}>
          Next page
        </WorkshopButton>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
};
