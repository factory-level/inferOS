// Reads InferOps' answer into the summary this screen draws, or refuses it. The Space session
// hands back an untyped record, so every field the screen uses is checked here, and only those
// fields are kept: nothing InferOps adds later reaches the page unread.
import type { BusinessSummary, GroupCounts, PeriodFigures, StateGroup } from "./protocol.ts";

export const STATE_GROUPS: readonly StateGroup[] = ["backlog", "unstarted", "started", "completed", "cancelled"];

/** Thrown inside `parseSummary` at the first field that isn't what InferOps documents. */
class Unreadable extends Error {}

type Obj = Record<string, unknown>;

function obj(value: unknown): Obj {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Unreadable();
  return value as Obj;
}
function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Unreadable();
  return value;
}
function str(value: unknown): string {
  if (typeof value !== "string") throw new Unreadable();
  return value;
}
function strOrNull(value: unknown): string | null {
  return value === null ? null : str(value);
}
function num(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Unreadable();
  return value;
}
function count(value: unknown): number {
  const n = num(value);
  if (n < 0 || !Number.isInteger(n)) throw new Unreadable();
  return n;
}
function numOrNull(value: unknown): number | null {
  return value === null ? null : num(value);
}

function groups(value: unknown): GroupCounts {
  const o = obj(value);
  return Object.fromEntries(STATE_GROUPS.map(g => [g, count(o[g])])) as GroupCounts;
}

function period(value: unknown): PeriodFigures {
  const o = obj(value);
  const p = obj(o.period);
  return {
    period: { from: str(p.from), to: str(p.to) },
    completed: count(o.completed),
    cancelled: count(o.cancelled),
    cycleTimeSeconds: numOrNull(o.cycleTimeSeconds),
    cycleTimeStays: count(o.cycleTimeStays),
  };
}

/** The business summary in `value`, or null when it isn't one. */
export function parseSummary(value: unknown): BusinessSummary | null {
  try {
    const o = obj(value);
    const work = obj(o.work);
    const summary: BusinessSummary = {
      timeZone: str(o.timeZone),
      now: period(o.now),
      baseline: period(o.baseline),
      work: { total: count(work.total), byGroup: groups(work.byGroup), open: count(work.open), overdue: count(work.overdue) },
      absent: list(o.absent).map(row => {
        const a = obj(row);
        if (a.failed !== undefined && a.failed !== true) throw new Unreadable();
        return { section: str(a.section), reason: str(a.reason), ...(a.failed === true ? { failed: true as const } : {}) };
      }),
    };
    // Templates and gates are absent when their read failed (FAC-412): the rest still shows.
    if (o.byTemplate !== undefined) {
      summary.byTemplate = list(o.byTemplate).map(row => {
        const t = obj(row);
        return { id: strOrNull(t.id), name: strOrNull(t.name), projects: count(t.projects), workItems: groups(t.workItems) };
      });
    }
    if (o.gates !== undefined) {
      const gates = obj(o.gates);
      summary.gates = {
        waiting: count(gates.waiting),
        failed: count(gates.failed),
        byKind: list(gates.byKind).map(row => {
          const k = obj(row);
          return { kind: str(k.kind), waiting: count(k.waiting), failed: count(k.failed) };
        }),
        approvalsWaiting: count(gates.approvalsWaiting),
        longestApprovalWaitSeconds: numOrNull(gates.longestApprovalWaitSeconds),
      };
    }
    if (o.money !== undefined) {
      const m = obj(o.money);
      summary.money = {
        currency: str(m.currency),
        marginByTemplate: list(m.marginByTemplate).map(row => {
          const t = obj(row);
          return { templateId: strOrNull(t.templateId), name: strOrNull(t.name), margin: num(t.margin) };
        }),
        profitPerWorkItem: numOrNull(m.profitPerWorkItem),
        averageDaysToPaid: numOrNull(m.averageDaysToPaid),
        outstanding: num(m.outstanding),
      };
    }
    if (o.reviews !== undefined) {
      const r = obj(o.reviews);
      summary.reviews = {
        count: count(r.count),
        averageRating: numOrNull(r.averageRating),
        askToReviewConversion: numOrNull(r.askToReviewConversion),
      };
    }
    if (o.crm !== undefined) {
      const c = obj(o.crm);
      summary.crm = {
        leadsBySource: list(c.leadsBySource).map(row => {
          const s = obj(row);
          return { source: str(s.source), count: count(s.count) };
        }),
        leadToWorkConversion: numOrNull(c.leadToWorkConversion),
      };
    }
    return summary;
  } catch (error) {
    if (error instanceof Unreadable) return null;
    throw error;
  }
}

/**
 * Whether the Space has nothing to show yet: no work now, none finished in either period and no
 * gate waiting. Money, reviews and CRM don't count: without work there
 * is nothing for them to be about. Gates that couldn't be read aren't known to be empty.
 */
export function isEmpty(summary: BusinessSummary): boolean {
  if (!summary.gates) return false;
  return summary.work.total === 0
    && summary.now.completed + summary.now.cancelled === 0
    && summary.baseline.completed + summary.baseline.cancelled === 0
    && summary.gates.waiting + summary.gates.failed === 0;
}
