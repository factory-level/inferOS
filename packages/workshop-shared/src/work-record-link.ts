/** A page read under the caller's own credentials. Older kinds keep the original resolver. */
export const WORK_RECORD_RESOLVE_PATH = "/resources/resolve/v2";

const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>) : null;

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const slug = (label: string) => label.length <= 63 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(label);

function workRecord(address: string) {
  const match = /^inferops:\/\/([^.\/]+)\.([^.\/]+)\/(project\/issue|contact\/contact)\/([^/]+)$/.exec(address);
  if (!match || match[0] !== address || !slug(match[1]!) || !slug(match[2]!) || !uuid.test(match[4]!)) return null;
  return { kind: match[3], id: match[4] };
}

/** Only issue and contact pages opt into the v2 resolver. An address grants no access. */
export const isWorkRecordAddress = (address: string): boolean => workRecord(address) !== null;

/**
 * Validate a v2 answer to an exact page request without a return address. A consumer must
 * still check this URL against its own configured Work origin before navigating.
 */
export function readWorkRecordLink(value: unknown, address: string, tenantId?: string): URL | null {
  const asked = workRecord(address);
  const answer = record(value);
  const descriptor = record(answer?.descriptor);
  const ref = record(descriptor?.ref);
  if (!asked || answer?.v !== 2 || answer.destination !== "page" || answer.back !== undefined ||
      descriptor?.v !== 2 || ref?.v !== 2 ||
      typeof ref.tenantId !== "string" || !uuid.test(ref.tenantId) ||
      (tenantId !== undefined && ref.tenantId !== tenantId) ||
      ref.kind !== asked.kind || ref.id !== asked.id ||
      typeof descriptor.label !== "string" || !descriptor.label.trim() || descriptor.label.length > 200 ||
      (descriptor.revision !== undefined &&
        (typeof descriptor.revision !== "string" || !/^\d+$/.test(descriptor.revision))) ||
      !Array.isArray(descriptor.destinations) || descriptor.destinations.length !== 1 ||
      descriptor.destinations[0] !== "page" || typeof answer.href !== "string" || answer.href.length > 2048) {
    return null;
  }
  try {
    const href = new URL(answer.href);
    if (href.protocol !== "https:" && href.protocol !== "http:") return null;
    return answer.href === `${href.origin}/r?${new URLSearchParams({ ref: address })}` ? href : null;
  } catch {
    return null;
  }
}
