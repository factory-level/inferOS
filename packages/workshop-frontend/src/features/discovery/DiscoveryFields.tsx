import { Checkbox, Input } from "@cloudflare/kumo";
import { useId } from "react";
import { WorkshopButton } from "../../components/WorkshopControls";
import type { DiscoveryDraft } from "./discoveryDraft";

/** Authored metadata only; procedure choices come from current independent read authority. */
export const DiscoveryFields = ({
  value,
  onChange,
  disabled,
  procedures,
}: {
  value: DiscoveryDraft;
  onChange: (value: DiscoveryDraft) => void;
  disabled: boolean;
  procedures: readonly { id: string; title: string }[];
}) => {
  const prefix = useId();
  return (
    <div className="space-y-4">
      <Input
        label="Search title"
        value={value.title}
        maxLength={120}
        disabled={disabled}
        onChange={(event) => onChange({ ...value, title: event.target.value })}
      />
      {(
        [
          ["purpose", "Purpose", 4, 2000],
          ["aliases", "Aliases (one per line)", 3, 2420],
          ["examples", "Example queries (one per line)", 3, 6020],
        ] as const
      ).map(([key, label, rows, maxLength]) => (
        <div key={key}>
          <label htmlFor={`${prefix}-${key}`} className="block text-sm">
            {label}
          </label>
          <textarea
            id={`${prefix}-${key}`}
            value={value[key]}
            rows={rows}
            maxLength={maxLength}
            disabled={disabled}
            onChange={(event) => onChange({ ...value, [key]: event.target.value })}
            className="mt-2 w-full rounded-lg border border-kumo-line bg-kumo-base p-3 text-kumo-default focus:outline-kumo-ring"
          />
        </div>
      ))}
      <fieldset disabled={disabled} className="space-y-2">
        <legend className="text-sm">Related procedures (optional)</legend>
        {!procedures.length && (
          <p className="text-sm text-kumo-subtle">No authorized procedure choices are available.</p>
        )}
        {procedures.map((procedure) => (
          <Checkbox
            key={procedure.id}
            label={procedure.title}
            disabled={disabled}
            checked={value.procedures.includes(procedure.id)}
            onCheckedChange={(checked) =>
              onChange({
                ...value,
                procedures: checked
                  ? [...value.procedures, procedure.id]
                  : value.procedures.filter((id) => id !== procedure.id),
              })
            }
          />
        ))}
        {value.procedures
          .filter((id) => !procedures.some((p) => p.id === id))
          .map((id) => (
            <div key={id} className="text-sm text-kumo-subtle">
              Saved reference unavailable · {id}
              <WorkshopButton
                disabled={disabled}
                onClick={() =>
                  onChange({
                    ...value,
                    procedures: value.procedures.filter((value) => value !== id),
                  })
                }
              >
                Remove reference
              </WorkshopButton>
            </div>
          ))}
      </fieldset>
    </div>
  );
};
