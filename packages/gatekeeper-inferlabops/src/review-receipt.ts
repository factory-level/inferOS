import type { ReviewCommitReceipt } from "./types";

/** Validate the source's commit before recording it. Never infer success from a 2xx. */
export function reviewReceiptOf(value: unknown, tenantId: string, locationId: string, key: string): ReviewCommitReceipt {
  const r = value as Partial<ReviewCommitReceipt> | null;
  if (!r || r.v !== 1 || r.status !== "committed" || r.operation !== "location.review.request" ||
      r.idempotencyKey !== key || r.resource?.v !== 1 || r.resource.tenantId !== tenantId ||
      r.resource.kind !== "project/location" || r.resource.id !== locationId ||
      typeof r.revision !== "string" || !/^(0|[1-9][0-9]{0,19})$/.test(r.revision) ||
      typeof r.eventId !== "string" || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(r.eventId) ||
      typeof r.at !== "string" || !Number.isFinite(Date.parse(r.at)) || new Date(r.at).toISOString() !== r.at)
    throw new Error("The source did not return a valid committed review receipt; outcome is unknown.");
  return r as ReviewCommitReceipt;
}
