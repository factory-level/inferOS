import type { LocationReviewDecision } from "./types";

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const REVISION = /^\d+$/;
const KEY = /^[A-Za-z0-9_-]{8,128}$/;
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("The source returned an invalid review decision.");
  return value as Record<string, unknown>;
}

function text(value: unknown, pattern?: RegExp): string {
  if (typeof value !== "string" || (pattern && !pattern.test(value)))
    throw new Error("The source returned an invalid review decision.");
  return value;
}

/** Parse the source decision and bind its receipt to the location just authorized. */
export function locationReviewDecisionOf(value: unknown, tenantId: string, locationId: string): LocationReviewDecision | null {
  const decision = object(value).decision;
  if (decision === null) return null;
  const d = object(decision);
  const receipt = object(d.receipt);
  const resource = object(receipt.resource);
  if ((d.outcome !== "approved" && d.outcome !== "rejected") ||
      receipt.v !== 1 || receipt.operation !== "location.review.decide" || receipt.status !== "recorded" ||
      resource.v !== 1 || resource.tenantId !== tenantId || resource.kind !== "project/location" || resource.id !== locationId)
    throw new Error("The source review decision did not match this location.");
  const at = text(receipt.at, UTC);
  if (!Number.isFinite(Date.parse(at)) || new Date(at).toISOString().slice(0, 19) !== at.slice(0, 19)) throw new Error("The source returned an invalid decision timestamp.");
  return {
    outcome: d.outcome,
    decisionReason: text(d.decisionReason),
    reviewedRevision: text(d.reviewedRevision, REVISION),
    reviewerId: text(d.reviewerId, UUID),
    requestEventId: text(d.requestEventId, UUID),
    receipt: {
      v: 1, operation: "location.review.decide", status: "recorded",
      idempotencyKey: text(receipt.idempotencyKey, KEY), at,
      resource: { v: 1, tenantId, kind: "project/location", id: locationId },
      revision: text(receipt.revision, REVISION),
      decisionId: text(receipt.decisionId, UUID),
    },
  };
}
