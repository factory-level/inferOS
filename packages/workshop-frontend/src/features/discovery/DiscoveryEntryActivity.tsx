import { useState } from "react";
import type {
  DiscoveryEditorAction,
  DiscoveryEditorAuditEvent,
  DiscoveryEditorReply,
} from "@gadgets/workshop-shared/discovery-editor";
import { WorkshopButton } from "../../components/WorkshopControls";
import { formatRelativeTime } from "../../utils/formatRelativeTime";
import { useDiscoveryOperation } from "./useDiscoveryOperation";

const actionLabels: Record<DiscoveryEditorAuditEvent["action"], string> = {
  saved: "Saved draft",
  conflict: "Save rejected: another edit came first",
  submitted: "Requested indexing",
  withdrawn: "Removed from search",
  invalidated: "Invalidated by a source or access change",
  indexed: "Indexed",
  failed: "Indexing failed",
};
const actorLabels: Record<DiscoveryEditorAuditEvent["actorType"], string> = {
  user: "Person",
  service_account: "Service account",
  system: "InferOps",
};

/**
 * Who saved, submitted or removed this entry, when, and why indexing failed. Loaded on request so
 * opening an entry costs no audit read; InferOps checks management authority again for each page.
 */
export const DiscoveryEntryActivity = ({
  call,
  entryId,
}: {
  call: (action: DiscoveryEditorAction) => Promise<DiscoveryEditorReply>;
  entryId: string;
}) => {
  const [events, setEvents] = useState<DiscoveryEditorAuditEvent[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const { busy, error, run } = useDiscoveryOperation();
  const load = (more: boolean) => {
    void run(async (current) => {
      const value = await call({
        kind: "history",
        selection: { entryId },
        cursor: more ? cursor : null,
      });
      if (!current()) return;
      setEvents((old) => (more && old ? [...old, ...value.history] : value.history));
      setCursor(value.nextCursor);
    });
  };
  return (
    <section aria-label="Entry activity" className="space-y-2 rounded-lg border border-kumo-line p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">Activity</h3>
        <WorkshopButton disabled={busy} onClick={() => load(false)}>
          {events ? "Refresh activity" : "Show activity"}
        </WorkshopButton>
      </div>
      {events && !events.length && <p className="text-sm">No recorded activity.</p>}
      {events && events.length > 0 && (
        <ol className="space-y-2 text-sm">
          {events.map((event) => (
            <li key={event.id} className="border-t border-kumo-line pt-2 first:border-t-0 first:pt-0">
              <p className="font-medium">
                {actionLabels[event.action]} · revision {event.requestedRevision ?? event.revision}
              </p>
              <p className="text-kumo-subtle">
                {event.actorName ? (
                  <span title={event.actor}>{event.actorName}</span>
                ) : (
                  <>
                    {actorLabels[event.actorType]}{" "}
                    {event.actorType !== "system" && (
                      <span className="font-mono" title={event.actor}>
                        {event.actor.slice(0, 8)}
                      </span>
                    )}
                  </>
                )}{" "}
                ·{" "}
                <time dateTime={event.at} title={new Date(event.at).toLocaleString()}>
                  {formatRelativeTime(new Date(event.at))}
                </time>
              </p>
              {event.failureReason && (
                <p className="break-all text-kumo-danger">Reason: {event.failureReason}</p>
              )}
            </li>
          ))}
        </ol>
      )}
      {cursor && (
        <WorkshopButton disabled={busy} onClick={() => load(true)}>
          Older activity
        </WorkshopButton>
      )}
      {error && (
        <p role="alert" className="text-kumo-danger">
          {error}
        </p>
      )}
    </section>
  );
};
