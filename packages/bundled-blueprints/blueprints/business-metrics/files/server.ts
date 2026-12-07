/* =========================================================================
 *  Business Metrics -- the Durable Object
 *  -----------------------------------------------------------------------
 *  Reads one InferOps Space's business summary (`metrics.business_summary`)
 *  through the SPACE binding: the read-only Space connection the person
 *  confirmed in InferLab, never their company-wide connection. It keeps
 *  nothing of InferOps and makes no model calls: every call is one read of
 *  the summary, as that person may see it now.
 * ========================================================================= */

import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import type { GadgetEnv, Metrics, ReadFailure } from "./lib/protocol.ts";
import { parseSummary } from "./lib/summary.ts";

const NOT_CONNECTED =
  "Not connected: connect an InferOps Space to see its metrics. You confirm the connection in InferLab, under Settings, Connected apps.";

/** What a person is told for each way a read can fail. Never the error's own text. */
const FAILURE_MESSAGES: Record<ReadFailure, string> = {
  NotFound: "This Space wasn't found, or the person who connected it can no longer see it.",
  Forbidden: "This Space connection may not read the business summary: it needs read access to the Space's projects, work items and work setup.",
  ConnectionExpired:
    "The Space connection ended or was revoked in InferLab. Connect the Space again, and confirm it in InferLab under Settings, Connected apps.",
  Unreadable: "InferLab operations answered with something that isn't a business summary. Try again.",
  Unexpected: "Couldn't read this Space's business summary from InferLab operations. Try again.",
};

/** The failures a Space read names; anything else is `Unexpected`. */
const KNOWN_FAILURES = new Set<string>(["NotFound", "Forbidden", "ConnectionExpired"]);

/** The documented failure an error names, or `Unexpected`. */
export function failureOf(error: unknown): ReadFailure {
  const name = error instanceof Error ? error.name : undefined;
  return name !== undefined && KNOWN_FAILURES.has(name) ? name as ReadFailure : "Unexpected";
}

export class Gadget extends DurableObject<GadgetEnv> {
  /** The bound Space's business summary, read now. */
  async getMetrics(): Promise<Metrics> {
    const space = this.env.SPACE;
    if (!space) return { state: "notConnected", message: NOT_CONNECTED };
    let answer: unknown;
    try {
      answer = await space.getBusinessSummary();
    } catch (error) {
      const reason = failureOf(error);
      return { state: "failed", reason, message: FAILURE_MESSAGES[reason] };
    }
    const summary = parseSummary(answer);
    if (!summary) return { state: "failed", reason: "Unreadable", message: FAILURE_MESSAGES.Unreadable };
    return { state: "ready", summary };
  }

  /**
   * How many keys this gadget has stored: none, because Business Metrics keeps no copy of
   * InferOps. An instantiation proof reads it to show a gadget holds nothing.
   */
  async storedKeyCount(): Promise<number> {
    return (await this.ctx.storage.list()).size;
  }
}

/** Only a PDF of what is on screen: the figures live in InferOps, so there is no file of its own. */
export class ExportHandler extends WorkerEntrypoint {
  async getExportFormats() {
    return [{
      id: "pdf",
      label: "PDF",
      mode: "browser",
      contentType: "application/pdf",
      fileExtension: ".pdf",
    }];
  }
}
