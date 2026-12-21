import { Input } from "@cloudflare/kumo";
import { useEffect, useState } from "react";
import type {
  DiscoveryEditorAction,
  DiscoveryEditorReply,
  DiscoveryEditorSelection,
} from "@gadgets/workshop-shared/discovery-editor";
import { WorkshopButton } from "../../components/WorkshopControls";
import { DiscoveryEntryActivity } from "./DiscoveryEntryActivity";
import { DiscoveryFields } from "./DiscoveryFields";
import { DiscoveryRevisionDiff } from "./DiscoveryRevisionDiff";
import { draftFromFields, fieldsFromDraft } from "./discoveryDraft";
import { useDiscoveryOperation } from "./useDiscoveryOperation";

const empty = { title: "", purpose: "", aliases: [], examples: [], procedures: [] };
/** Delay before each status check while indexing is pending; it then stops and says so. */
const POLL_DELAYS_MS = [1000, 2000, 2000, 3000, 5000, 5000, 10000, 10000, 15000, 15000, 30000];

/**
 * The publication status of `next` applied to `current`, when both describe the same saved draft
 * (entry, revision and watermark) in the same Space; null when anything else changed, which only
 * an explicit reload may adopt. Authored fields are never replaced.
 */
const withStatus = (
  current: DiscoveryEditorReply,
  next: DiscoveryEditorReply,
): DiscoveryEditorReply | null => {
  const a = current.entry,
    b = next.entry;
  if (
    !a ||
    !b ||
    a.id !== b.id ||
    a.revision !== b.revision ||
    a.generation !== b.generation ||
    current.spaceId !== next.spaceId ||
    current.environment !== next.environment ||
    current.branch !== next.branch
  )
    return null;
  return {
    ...current,
    readiness: next.readiness,
    entry: {
      ...a,
      status: b.status,
      requestedRevision: b.requestedRevision,
      indexedRevision: b.indexedRevision,
      requested: b.requested,
      requestedFields: b.requestedFields,
      indexedFields: b.indexedFields,
      updatedAt: b.updatedAt,
    },
  };
};
/** A keyed editor preserves local conflict work but never carries it into another entry or principal. */
export const DiscoveryAuthorForm = ({
  call,
  selection,
  initialTitle,
  onEntryChange,
}: {
  call: (action: DiscoveryEditorAction) => Promise<DiscoveryEditorReply>;
  selection: DiscoveryEditorSelection;
  initialTitle: string;
  /** The saved entry and draft revision now open, or null when none is. */
  onEntryChange: (entry: { entryId: string; revision: number } | null) => void;
}) => {
  const [reply, setReplyState] = useState<DiscoveryEditorReply | null>(null);
  const setReply = (value: DiscoveryEditorReply | null) => {
    setReplyState(value);
    onEntryChange(value?.entry ? { entryId: value.entry.id, revision: value.entry.revision } : null);
  };
  const [polls, setPolls] = useState(0);
  const [draft, setDraft] = useState(() => draftFromFields(empty));
  const [server, setServer] = useState<DiscoveryEditorReply | null>(null);
  const [sourceLost, setSourceLost] = useState(false);
  const [procedureQuery, setProcedureQuery] = useState("");
  const [procedureCursor, setProcedureCursor] = useState<string | null>(null);
  const { busy, error, run } = useDiscoveryOperation();
  const selected = (): DiscoveryEditorSelection =>
    reply?.entry ? { entryId: reply.entry.id } : selection;
  const sameSpace = (value: DiscoveryEditorReply) => {
    if (
      reply &&
      (reply.spaceId !== value.spaceId ||
        reply.environment !== value.environment ||
        reply.branch !== value.branch)
    ) {
      setReply(null);
      setServer(null);
      setDraft(draftFromFields(empty));
      setSourceLost(true);
      return false;
    }
    return true;
  };
  useEffect(() => {
    void run(async (current) => {
      const value = await call({ kind: "load", selection });
      if (!current()) return;
      setReply(value);
      setDraft(
        draftFromFields(
          value.entry ?? { ...empty, title: value.context?.targetLabel ?? initialTitle },
        ),
      );
    });
    // This component is keyed to the complete API/principal/target/entry scope by its parents.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const save = (index: boolean) => {
    void run(async (current) => {
      if (!reply?.context?.canEdit || (index && !reply.context.canPublish) || sourceLost) return;
      const fields = fieldsFromDraft(draft);
      let saved = reply;
      if (
        !reply.entry ||
        JSON.stringify(fields) !==
          JSON.stringify({
            title: reply.entry.title,
            purpose: reply.entry.purpose,
            aliases: reply.entry.aliases,
            examples: reply.entry.examples,
            procedures: reply.entry.procedures,
          }) ||
        reply.context.sourceChanged
      ) {
        saved = await call({
          kind: "save",
          selection: selected(),
          fields,
          expectedRevision: reply.entry?.revision ?? null,
        });
        if (!current() || !sameSpace(saved)) return;
        setReply(saved);
        setServer(null);
      }
      const submitted = saved.entry;
      if (!index || !submitted || !current()) return;
      // Nothing to submit: this exact revision is already indexed, so a second click is a no-op.
      if (saved === reply && submitted.indexedRevision === submitted.revision && submitted.status.endsWith("_ready"))
        return;
      let value: DiscoveryEditorReply;
      try {
        value = await call({
          kind: "index",
          selection: { entryId: submitted.id },
          revision: submitted.revision,
          digest: submitted.digest,
          generation: submitted.generation,
        });
      } catch (cause) {
        // Save & index only submits, and a queued delivery can apply while the entry is read back,
        // so that read can fail although the submit took effect. Adopt the saved state when it
        // shows exactly that (same entry and revision, a later generation); the next click then
        // sends the current generation instead of the old one, which InferOps refuses with 409.
        if (!current()) return;
        const now = await call({ kind: "load", selection: { entryId: submitted.id } }).catch(() => null);
        if (!current()) return;
        if (
          !now?.entry ||
          !sameSpace(now) ||
          now.entry.id !== submitted.id ||
          now.entry.revision !== submitted.revision ||
          now.entry.generation <= submitted.generation
        )
          throw cause;
        value = now;
      }
      if (!current() || !sameSpace(value)) return;
      setReply(value);
      setPolls(0);
    });
  };
  const refresh = () => {
    void run(async (current) => {
      const value = await call({ kind: "load", selection: selected() });
      if (!current() || !sameSpace(value)) return;
      // Only a changed draft or watermark needs review; new status is shown in place.
      const merged = reply && withStatus(reply, value);
      if (merged) {
        setReply(merged);
        setPolls(0);
      } else setServer(value);
    });
  };
  const adopt = (keepLocal: boolean) => {
    if (!server) return;
    setReply(server);
    if (!keepLocal) setDraft(draftFromFields(server.entry ?? empty));
    setServer(null);
  };
  const withdraw = () => {
    void run(async (current) => {
      if (!reply?.entry || !reply.context?.canRemove) return;
      const value = await call({
        kind: "withdraw",
        selection: { entryId: reply.entry.id },
        generation: reply.entry.generation,
      });
      if (current() && sameSpace(value)) setReply(value);
    });
  };
  const retry = () => {
    void run(async (current) => {
      if (!reply?.entry?.requested || !reply.context?.canPublish) return;
      const value = await call({
        kind: "retry",
        selection: { entryId: reply.entry.id },
        request: reply.entry.requested,
      });
      if (current() && sameSpace(value)) {
        setReply(value);
        setPolls(0);
      }
    });
  };
  const procedures = (more: boolean) => {
    void run(async (current) => {
      const value = await call({
        kind: "procedures",
        query: procedureQuery,
        cursor: more ? procedureCursor : null,
      });
      if (!current()) return;
      if (reply && reply.spaceId !== value.spaceId) {
        setReply(null);
        setDraft(draftFromFields(empty));
        setSourceLost(true);
        return;
      }
      setReplyState((old) =>
        old
          ? {
              ...old,
              procedures: more
                ? [
                    ...old.procedures,
                    ...value.procedures.filter((p) => !old.procedures.some((o) => o.id === p.id)),
                  ]
                : value.procedures,
            }
          : old,
      );
      setProcedureCursor(value.nextCursor);
    });
  };
  const indexing =
    !!reply?.entry &&
    (reply.entry.status === "indexing" || reply.readiness?.status === "pending") &&
    !sourceLost &&
    !server;
  const waiting = indexing && !busy && polls < POLL_DELAYS_MS.length;
  useEffect(() => {
    // Index requests finish later in InferOps' queue: check status until it settles or we give up.
    // Any action of the author's restarts this, so a late check never lands on newer state.
    if (!waiting || !reply?.entry) return;
    let stopped = false;
    const shown = reply;
    const timer = setTimeout(() => {
      call({ kind: "load", selection: { entryId: shown.entry!.id } }).then(
        (value) => {
          if (stopped) return;
          const merged = withStatus(shown, value);
          if (merged) {
            setReply(merged);
            setPolls((n) => n + 1);
          } else setServer(value);
        },
        // A failed check is one attempt: keep backing off, and give up only with the others.
        () => {
          if (!stopped) setPolls((n) => n + 1);
        },
      );
    }, POLL_DELAYS_MS[polls]);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
    // setReply only forwards to state setters and the parent's stable callback.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waiting, polls, reply, call]);
  const c = reply?.context,
    e = reply?.entry;
  const displayFields = {
    title: draft.title,
    purpose: draft.purpose,
    aliases: draft.aliases.split("\n").filter(Boolean),
    examples: draft.examples.split("\n").filter(Boolean),
    procedures: draft.procedures,
  };
  return (
    <div className="space-y-4">
      {c && (
        <section
          aria-label="Target and audience"
          className="rounded-lg border border-kumo-line p-3 text-sm"
        >
          <p>
            {c.sourceLabel} ·{" "}
            {c.target.kind === "blueprint" ? "Blueprint template" : "Installed app"} ·{" "}
            {c.targetLabel}
          </p>
          <p className="break-all">Target: {c.target.objectKey} / root (no parameters)</p>
          <p>
            Owner: {c.ownerLabel ?? "Unavailable"} · Space: {c.spaceLabel}
          </p>
          <p>
            {reply?.environment}
            {reply?.branch ? ` / ${reply.branch}` : ""}
          </p>
          <p>{c.audience}</p>
          <p className="break-all">
            Source revision: {c.sourceRevision || "Uncommitted"} · Binding {c.bindingVersion}
          </p>
          {c.sourceChanged && (
            <p role="status">
              Source changed since this draft was saved. Review the metadata and explicitly save
              before updating the index. Saved source: {e?.sourceRevision || "Uncommitted"} (binding{" "}
              {e?.bindingVersion}) → current {c.sourceRevision || "Uncommitted"} (binding{" "}
              {c.bindingVersion}).
            </p>
          )}
        </section>
      )}
      <DiscoveryFields
        value={draft}
        onChange={setDraft}
        disabled={busy || !c?.canEdit || sourceLost}
        procedures={reply?.procedures ?? []}
      />
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          procedures(false);
        }}
      >
        <Input
          label="Find authorized procedures"
          value={procedureQuery}
          maxLength={200}
          disabled={busy || !c?.canEdit}
          onChange={(event) => setProcedureQuery(event.target.value)}
        />
        <WorkshopButton type="submit" disabled={busy || !c?.canEdit}>
          Find procedures
        </WorkshopButton>
        {procedureCursor && (
          <WorkshopButton disabled={busy} onClick={() => procedures(true)}>
            More procedures
          </WorkshopButton>
        )}
      </form>
      <p role="status" className="text-sm text-kumo-subtle">
        {busy
          ? "Working…"
          : e
            ? `${e.status} · Draft revision ${e.revision} · Requested ${e.requestedRevision ?? "none"} · Indexed ${e.indexedRevision ?? "none"}`
            : "Not selected"}
      </p>
      {indexing && (
        <p className="text-sm text-kumo-subtle">
          {waiting
            ? "Indexing in progress. Status updates here automatically."
            : "Still indexing. It continues in the background; choose Load current state to check again."}
        </p>
      )}
      {reply?.readiness && (
        <p className="text-sm">
          Keyword: {reply.readiness.keyword} · Semantic: {reply.readiness.semantic} ·{" "}
          {reply.readiness.mode === "keyword_only" ? "Keyword fallback" : "Vector readiness"}
          {reply.readiness.failureReason && <> · {reply.readiness.failureReason}</>}
        </p>
      )}
      <DiscoveryRevisionDiff
        before={e?.indexedFields ?? null}
        after={displayFields}
        label="Review changes from indexed metadata"
          procedures={reply?.procedures ?? []}
      />
      {e?.requestedFields && (
        <DiscoveryRevisionDiff
          before={e.requestedFields}
          after={displayFields}
          label="Changes from requested metadata"
          procedures={reply?.procedures ?? []}
        />
      )}
      <div className="flex flex-wrap gap-2">
        {c?.canEdit && (
          <WorkshopButton disabled={busy || sourceLost || !!server} onClick={() => save(false)}>
            Save draft
          </WorkshopButton>
        )}
        {c?.canPublish && (
          <WorkshopButton
            tone="primary"
            disabled={busy || sourceLost || !!server}
            onClick={() => save(true)}
          >
            {e?.indexedRevision ? "Update index" : "Save & index"}
          </WorkshopButton>
        )}
        {c?.canRemove && (
          <WorkshopButton
            disabled={busy || !e || e.status === "withdrawn" || sourceLost || !!server}
            onClick={withdraw}
          >
            Remove from search
          </WorkshopButton>
        )}
        {c?.canPublish && e?.requested && (
          <WorkshopButton disabled={busy || sourceLost || !!server} onClick={retry}>
            Retry requested revision {e.requested.revision}
          </WorkshopButton>
        )}
        <WorkshopButton disabled={busy || sourceLost} onClick={refresh}>
          Load current state
        </WorkshopButton>
      </div>
      <p className="text-sm text-kumo-subtle">
        Saving does not enroll or index. Removing from search keeps the native app intact. Index
        requests are durable and may finish later.
      </p>
      {e && <DiscoveryEntryActivity key={e.id} call={call} entryId={e.id} />}
      {server && (
        <section
          aria-label="Conflict and current server state"
          className="space-y-3 rounded-lg border border-kumo-line p-3"
        >
          <p>
            Current server revision {server.entry?.revision ?? "none"}. Your local edits above are
            unchanged.
          </p>
          <DiscoveryRevisionDiff
            before={server.entry}
            after={displayFields}
            label="Local edits versus current server"
          procedures={reply?.procedures ?? []}
          />
          <WorkshopButton disabled={busy} onClick={() => adopt(false)}>
            Reload server fields
          </WorkshopButton>
          <WorkshopButton disabled={busy} onClick={() => adopt(true)}>
            Merge: keep my fields on current revision
          </WorkshopButton>
        </section>
      )}
      {sourceLost && (
        <p role="alert">
          The destination changed. Private state was cleared. Close and reopen discovery.
        </p>
      )}
      {error && (
        <p role="alert" className="text-kumo-danger">
          {error}
        </p>
      )}
    </div>
  );
};
