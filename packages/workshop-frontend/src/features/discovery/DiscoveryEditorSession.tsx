import { Dialog } from "@cloudflare/kumo";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type {
  DiscoveryEditorAction,
  DiscoveryEditorSelection,
} from "@gadgets/workshop-shared/discovery-editor";
import { useAuthenticatedApi } from "../../AuthContext";
import { WorkshopButton } from "../../components/WorkshopControls";
import { DiscoveryAuthorForm } from "./DiscoveryAuthorForm";
import { DiscoveryEntryList } from "./DiscoveryEntryList";
import { DiscoverySearch } from "./DiscoverySearch";
import { DiscoveryTargetPicker } from "./DiscoveryTargetPicker";

/** The native anchor derives the Space; every independently selected entry requires fresh owner authority. */
export const DiscoveryEditorSession = ({
  output,
  searchOnly,
  onClose,
}: {
  output: { workspaceId: string; workpieceId: number; title?: string };
  searchOnly: boolean;
  onClose: () => void;
}) => {
  const { authenticatedApi: api } = useAuthenticatedApi();
  const anchor = { kind: "app" as const, objectKey: `${output.workspaceId}.${output.workpieceId}` };
  const [selection, setSelection] = useState<DiscoveryEditorSelection>({ target: anchor });
  const [tab, setTab] = useState<"edit" | "list" | "target" | "search">(
    searchOnly ? "search" : "edit",
  );
  const [generation, setGeneration] = useState(0);
  const [draft, setDraft] = useState<{ entryId: string; revision: number } | null>(null);
  const requestEpoch = useRef(0);
  const [scopeChanged, setScopeChanged] = useState(false);
  useLayoutEffect(() => {
    requestEpoch.current++;
    return () => {
      requestEpoch.current++;
    };
  }, []);
  const observedScope = useRef<{
    spaceId: string;
    environment: string | null;
    branch: string | null;
  } | null>(null);
  const call = useCallback(
    async (action: DiscoveryEditorAction) => {
      const started = requestEpoch.current;
      const value = await api.discoveryEditor(output.workspaceId, output.workpieceId, action);
      if (started !== requestEpoch.current) throw new Error("Discovery selection changed.");
      const old = observedScope.current;
      if (
        old &&
        (old.spaceId !== value.spaceId ||
          (old.environment !== null &&
            value.environment !== null &&
            (old.environment !== value.environment || old.branch !== value.branch)))
      ) {
        requestEpoch.current++;
        setScopeChanged(true);
        observedScope.current = null;
        setGeneration((g) => g + 1);
        setDraft(null);
        setSelection({
          target: { kind: "app", objectKey: `${output.workspaceId}.${output.workpieceId}` },
        });
        setTab(searchOnly ? "search" : "target");
        throw new Error("Discovery destination changed. Private state cleared.");
      }
      if (!old || value.environment !== null)
        observedScope.current = {
          spaceId: value.spaceId,
          environment: value.environment,
          branch: value.branch,
        };
      return value;
    },
    [api, output.workspaceId, output.workpieceId, searchOnly],
  );
  const choose = (selected: DiscoveryEditorSelection) => {
    requestEpoch.current++;
    setScopeChanged(false);
    setDraft(null);
    setSelection(selected);
    setGeneration((g) => g + 1);
    setTab("edit");
  };
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Dialog size="lg" className="max-h-[90dvh] overflow-y-auto p-6">
        <Dialog.Title>
          {searchOnly ? "Search this Space" : "Add to search / Manage discovery"}
        </Dialog.Title>
        <Dialog.Description className="mt-2 text-kumo-subtle">
          {searchOnly
            ? "Search what people with access to this Space find: explicitly indexed native targets you can use."
            : "Save private metadata, review the exact revision and explicitly request indexing. Native app edits never enroll it."}
        </Dialog.Description>
        {!searchOnly && (
          <nav aria-label="Discovery controls" className="my-4 flex flex-wrap gap-2">
            <WorkshopButton onClick={() => setTab("edit")}>Edit selected entry</WorkshopButton>
            <WorkshopButton onClick={() => setTab("target")}>Choose target</WorkshopButton>
            <WorkshopButton onClick={() => setTab("list")}>Manage entries</WorkshopButton>
            <WorkshopButton onClick={() => setTab("search")}>Search this Space</WorkshopButton>
          </nav>
        )}
        {scopeChanged && (
          <p role="alert">
            The destination changed. Private state was cleared. Choose a target again.
          </p>
        )}
        <div className="mt-4" key={generation}>
          {!searchOnly && (
            <div hidden={tab !== "edit"}>
              <DiscoveryAuthorForm
                call={call}
                selection={selection}
                initialTitle={
                  "target" in selection && selection.target.kind === "app"
                    ? (output.title ?? "")
                    : ""
                }
                onEntryChange={setDraft}
              />
            </div>
          )}
          {tab === "list" && (
            <DiscoveryEntryList call={call} onSelect={(entryId) => choose({ entryId })} />
          )}
          {tab === "target" && (
            <DiscoveryTargetPicker
              call={call}
              anchor={anchor}
              onSelect={(target) => choose({ target })}
            />
          )}
          {tab === "search" && <DiscoverySearch call={call} draft={draft} onClose={onClose} />}
        </div>
        <div className="mt-4 flex justify-end">
          <WorkshopButton onClick={onClose}>Close</WorkshopButton>
        </div>
      </Dialog>
    </Dialog.Root>
  );
};
