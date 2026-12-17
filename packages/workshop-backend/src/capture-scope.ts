// The InferEval capture scope a gatekeeper reports for a resource (FAC-451,
// `GatekeeperCaptureScope`), checked where it enters the kernel. Kept apart from the capture binding
// (infereval-capture.ts) so connection plumbing does not depend on the capture package.

import type { GatekeeperCaptureScope } from "@gadgets/workshop-shared/gatekeeper";
import { z } from "zod";
import { createWorkshopLogger } from "./observability";

const logger = createWorkshopLogger("workshop.capture-scope");

const id = z.string().min(1).max(512);

const CaptureScopeSchema = z.object({
  companyId: id,
  spaceId: id,
  principalId: id.optional(),
});

/**
 * The verified capture scope a gatekeeper reported for a resource, kept only when it is well
 * formed. Spread into the resolved connection, so a malformed claim is dropped rather than stored.
 */
export function withCaptureScope(value: unknown): {captureScope?: GatekeeperCaptureScope} {
  if (value === undefined) return {};
  let parsed = CaptureScopeSchema.safeParse(value);
  if (!parsed.success) {
    logger.warn("dropped a malformed capture scope", { event: "infereval.scope.malformed" });
    return {};
  }
  let {companyId, spaceId, principalId} = parsed.data;
  return {captureScope: {companyId, spaceId, ...(principalId ? {principalId} : {})}};
}
