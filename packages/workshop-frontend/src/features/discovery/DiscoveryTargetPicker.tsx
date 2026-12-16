import { useState } from "react";
import type {
  DiscoveryBlueprintChoice,
  DiscoveryEditorAction,
  DiscoveryEditorReply,
  DiscoveryEditorTarget,
} from "@gadgets/workshop-shared/discovery-editor";
import { WorkshopButton } from "../../components/WorkshopControls";
import { useDiscoveryOperation } from "./useDiscoveryOperation";

/** Explicit root targets only; a template never inherits its installed instance's authority or binding. */
export const DiscoveryTargetPicker = ({
  anchor,
  onSelect,
  call,
}: {
  anchor: DiscoveryEditorTarget;
  onSelect: (target: DiscoveryEditorTarget) => void;
  call: (action: DiscoveryEditorAction) => Promise<DiscoveryEditorReply>;
}) => {
  const [choices, setChoices] = useState<DiscoveryBlueprintChoice[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [bound, setBound] = useState<string | null>(null);
  const { busy, error, run } = useDiscoveryOperation();
  const load = (more: boolean) => {
    void run(async (current) => {
      setChoices([]);
      setLoaded(false);
      setBound(null);
      const page = await call({ kind: "choices", cursor: more ? cursor : null });
      if (current()) {
        setChoices(page.choices);
        setCursor(page.nextCursor);
        setLoaded(true);
      }
    });
  };
  return (
    <section aria-label="Choose search target" className="space-y-3">
      <WorkshopButton disabled={busy} onClick={() => onSelect(anchor)}>
        Current installed app
      </WorkshopButton>
      <p className="text-sm text-kumo-subtle">
        Independent Blueprint templates you currently own are separate from installed apps. Listing
        or binding does not create a search entry.
      </p>
      <WorkshopButton disabled={busy} onClick={() => load(false)}>
        Find my eligible templates
      </WorkshopButton>
      {loaded && !choices.length && <p>No eligible owned templates on this page.</p>}
      {choices.map((choice) => (
        <section key={choice.id} className="space-y-2 rounded-lg border border-kumo-line p-3">
          <h3>{choice.title}</h3>
          <p className="break-all text-sm">
            Template {choice.id} · Observed binding version {choice.bindingVersion}
          </p>
          <WorkshopButton
            disabled={busy}
            onClick={() => onSelect({ kind: "blueprint", objectKey: choice.id })}
          >
            Select template {choice.title}
          </WorkshopButton>
          <WorkshopButton
            disabled={busy}
            onClick={() => {
              void run(async (current) => {
                await call({
                  kind: "bind",
                  blueprintId: choice.id,
                  expectedBindingVersion: choice.bindingVersion,
                });
                if (current()) {
                  setBound(choice.id);
                  setChoices([]);
                  setCursor(null);
                  setLoaded(false);
                }
              });
            }}
          >
            Bind {choice.title} to this Space (does not index)
          </WorkshopButton>
        </section>
      ))}
      {cursor && (
        <WorkshopButton disabled={busy} onClick={() => load(true)}>
          Next template page
        </WorkshopButton>
      )}
      {bound && (
        <p role="status">
          Binding saved. Find templates again to select the current version and inspect its target
          and audience.
        </p>
      )}
      <p className="text-sm text-kumo-subtle">
        Binding requires native ownership and current destination configuration and write authority. Only root
        app and Blueprint targets are supported; routes, arbitrary parameters and parent/sibling
        selection are unavailable.
      </p>
      {error && (
        <p role="alert">{error} Refresh template choices before retrying a binding conflict.</p>
      )}
    </section>
  );
};
