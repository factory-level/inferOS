import { Input } from "@cloudflare/kumo";
import { useState } from "react";
import type {
  DiscoveryEditorAction,
  DiscoveryEditorListEntry,
  DiscoveryEditorReply,
  DiscoverySourceMissingEntry,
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
  const [missing, setMissing] = useState<DiscoverySourceMissingEntry[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  // The page on screen, so a removal can reread exactly it.
  const [shown, setShown] = useState<{ query: string; cursor: string | null } | null>(null);
  const { busy, error, run } = useDiscoveryOperation();
  const load = async (current: () => boolean, page: { query: string; cursor: string | null }) => {
    const result = await call({ kind: "list", ...page });
    if (!current()) return;
    setEntries(result.entries);
    setMissing(result.missingEntries);
    setCursor(result.nextCursor);
    setShown(page);
  };
  const search = (more: boolean) => {
    void run(async (current) => {
      setEntries([]);
      setMissing([]);
      setShown(null);
      await load(current, { query, cursor: more ? cursor : null });
    });
  };
  // FAC-482: no source vouches for this entry, so it cannot be managed, only taken out of search.
  const remove = (gone: DiscoverySourceMissingEntry) => {
    void run(async (current) => {
      await call({ kind: "remove", entryId: gone.id, generation: gone.generation });
      if (current() && shown) await load(current, shown);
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
      {shown && !entries.length && !missing.length && <p>No authorized entries match.</p>}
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
      {missing.map((gone) => (
        <section
          key={gone.id}
          aria-label={gone.title}
          className="rounded-lg border border-kumo-line p-3"
        >
          <h3 className="font-medium">{gone.title}</h3>
          <p className="text-sm font-medium">Source missing</p>
          <p className="text-sm text-kumo-subtle">
            Its app or workspace was deleted, unlinked or moved to another Space. You can only remove
            it from search.
          </p>
          <p className="text-sm">
            <span>{`${gone.status} · Draft ${gone.revision} · Requested ${gone.requestedRevision ?? "none"} · Indexed ${gone.indexedRevision ?? "none"}`}</span>
            {" · Updated "}
            <time dateTime={gone.updatedAt} title={new Date(gone.updatedAt).toLocaleString()}>
              {formatRelativeTime(new Date(gone.updatedAt))}
            </time>
          </p>
          <WorkshopButton
            disabled={busy || gone.status === "withdrawn"}
            aria-label={`Remove ${gone.title} from search`}
            onClick={() => remove(gone)}
          >
            Remove from search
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
