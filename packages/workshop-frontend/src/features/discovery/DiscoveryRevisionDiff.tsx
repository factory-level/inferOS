import type { DiscoveryAuthoredFields } from "./discoveryDraft";

/** Safe authored metadata comparison; never fetches native code or live operational data. */
export const DiscoveryRevisionDiff = ({
  before,
  after,
  label,
}: {
  before: DiscoveryAuthoredFields | null;
  after: DiscoveryAuthoredFields;
  label: string;
}) => (
  <section aria-label={label} className="space-y-2 rounded-lg border border-kumo-line p-3">
    <h3 className="font-medium">{label}</h3>
    {(["title", "purpose", "aliases", "examples", "procedures"] as const)
      .filter((key) => JSON.stringify(before?.[key]) !== JSON.stringify(after[key]))
      .map((key) => (
        <div key={key} className="text-sm">
          <p className="font-medium capitalize">{key === "examples" ? "Example queries" : key}</p>
          <p className="whitespace-pre-wrap break-words text-kumo-subtle">
            Before: {before ? renderValue(before[key]) : "Not indexed"}
          </p>
          <p className="whitespace-pre-wrap break-words">After: {renderValue(after[key])}</p>
        </div>
      ))}
    {before && JSON.stringify(before) === JSON.stringify(after) && (
      <p className="text-sm text-kumo-subtle">No authored metadata changes.</p>
    )}
  </section>
);

const renderValue = (value: string | string[]) =>
  Array.isArray(value) ? value.join("\n") || "None" : value;
