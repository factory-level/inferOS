// What Business Metrics' client and server share: the part of the InferLab operations Space session
// the server calls, the summary it reads, and the one answer it gives the client. Imported
// type-only on both sides, so none of it ships.

/**
 * The read-only Space session this gadget reads, as `env.SPACE` presents it: the one method of
 * `SpaceSession` in `packages/gatekeeper-inferlabops/src/types.d.ts` that Business Metrics calls.
 * It reads InferOps with the Space connection the person confirmed in InferLab, never with their
 * company-wide connection.
 */
export interface SpaceSession {
  /** InferOps `GET /metrics/business-summary` (`metrics.business_summary`), with its defaults. */
  getBusinessSummary(): Promise<unknown>;
}

/** The bindings the gadget's Durable Object receives. `SPACE` is absent until one is connected. */
export interface GadgetEnv {
  SPACE?: SpaceSession;
}

/** InferOps' canonical state groups: a company's own States roll up to one of these. */
export type StateGroup = "backlog" | "unstarted" | "started" | "completed" | "cancelled";
export type GroupCounts = Record<StateGroup, number>;

/** A period's figures: the period itself and, alike, the baseline period before it. */
export interface PeriodFigures {
  period: { from: string; to: string };
  completed: number;
  cancelled: number;
  /** Average seconds in `started` States over stays that ended in the period; null with none. */
  cycleTimeSeconds: number | null;
  cycleTimeStays: number;
}

/**
 * The part of InferOps' `BusinessSummary` (`domain/ts/project/shared/business-summary.dto.ts`)
 * this screen draws. Money, reviews and CRM are each present only when InferOps has their source,
 * and templates and gates unless their read failed;
 * `absent` names each one that isn't, and why.
 */
export interface BusinessSummary {
  timeZone: string;
  now: PeriodFigures;
  baseline: PeriodFigures;
  work: { total: number; byGroup: GroupCounts; open: number; overdue: number };
  /**
   * One row per work template; `id: null` is work from no template. Names are company data.
   * Absent when InferOps couldn't read it (FAC-412); `absent` then says why.
   */
  byTemplate?: { id: string | null; name: string | null; projects: number; workItems: GroupCounts }[];
  /** Absent when InferOps couldn't read it (FAC-412); `absent` then says why. */
  gates?: {
    waiting: number;
    failed: number;
    byKind: { kind: string; waiting: number; failed: number }[];
    approvalsWaiting: number;
    longestApprovalWaitSeconds: number | null;
  };
  money?: {
    currency: string;
    /** Amounts are in minor units of `currency`. */
    marginByTemplate: { templateId: string | null; name: string | null; margin: number }[];
    profitPerWorkItem: number | null;
    averageDaysToPaid: number | null;
    outstanding: number;
  };
  reviews?: { count: number; averageRating: number | null; askToReviewConversion: number | null };
  crm?: { leadsBySource: { source: string; count: number }[]; leadToWorkConversion: number | null };
  /** Each section not shown, and InferOps' reason; `failed` when its read failed, not a gap. */
  absent: { section: string; reason: string; failed?: true }[];
}

/**
 * Why a read failed. The first three are the names InferLab operations documents for a Space
 * read's errors; `Unreadable` is an answer that isn't a business summary; `Unexpected` is anything
 * else.
 */
export type ReadFailure = "NotFound" | "Forbidden" | "ConnectionExpired" | "Unreadable" | "Unexpected";

/**
 * The Space's business summary, read live from InferOps on every call. Nothing of it is kept.
 *
 * - `notConnected`: no Space is bound. This is never shown as empty figures.
 * - `failed`: InferLab operations refused or could not answer; `message` says which, for a person.
 * - `ready`: the summary, possibly of a Space with no work yet.
 */
export type Metrics =
  | { state: "notConnected"; message: string }
  | { state: "failed"; reason: ReadFailure; message: string }
  | { state: "ready"; summary: BusinessSummary };

/** The gadget's RPC surface, as the client's `gadget` stub reaches it. */
export interface GadgetStub {
  getMetrics(): Promise<Metrics>;
}
