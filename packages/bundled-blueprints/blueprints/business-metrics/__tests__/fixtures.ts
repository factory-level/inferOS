// Business summaries as InferOps answers them (`BusinessSummarySchema` in inferops'
// domain/ts/project/shared/business-summary.dto.ts), including the fields this screen doesn't
// read (`start`, `end`, `timeInGroup`), so the parser is shown to drop them.
import type { BusinessSummary } from "../files/lib/protocol.ts";

const groups = (backlog: number, unstarted: number, started: number, completed: number, cancelled: number) =>
  ({ backlog, unstarted, started, completed, cancelled });

const period = (from: string, to: string, completed: number, cancelled: number, cycleTimeSeconds: number | null) => ({
  period: { from, to, start: `${from}T00:00:00.000Z`, end: `${to}T23:59:59.999Z` },
  completed,
  cancelled,
  cycleTimeSeconds,
  cycleTimeStays: cycleTimeSeconds === null ? 0 : 4,
  timeInGroup: [{ group: "started", averageSeconds: cycleTimeSeconds, stays: cycleTimeSeconds === null ? 0 : 4 }],
});

const ABSENT_MONEY = { section: "money", reason: "No invoices are recorded in this Space." };
const ABSENT_REVIEWS = { section: "reviews", reason: "This company doesn't collect reviews." };
const ABSENT_CRM = { section: "crm", reason: "No CRM is paired with this Space." };

/** Every section present: a Space with invoices, reviews and a paired CRM. */
export const FULL = {
  timeZone: "America/Vancouver",
  now: period("2026-11-08", "2026-12-07", 12, 1, 3 * 86400 + 4 * 3600),
  baseline: period("2026-10-09", "2026-11-07", 7, 2, 5 * 86400),
  work: { total: 40, byGroup: groups(5, 8, 9, 15, 3), open: 22, overdue: 2 },
  byTemplate: [
    { id: "4c918be7-4013-4dfc-8b25-56a36d707036", name: "Panel upgrade", projects: 6, workItems: groups(2, 4, 5, 9, 1) },
    { id: "0c19e710-8fc1-46e1-be03-9d27312b0dc4", name: "EV charger", projects: 3, workItems: groups(1, 2, 3, 4, 0) },
    { id: null, name: null, projects: 2, workItems: groups(2, 2, 1, 2, 2) },
  ],
  gates: {
    waiting: 4,
    failed: 1,
    byKind: [{ kind: "approval", waiting: 3, failed: 0 }, { kind: "required_fields", waiting: 1, failed: 1 }],
    approvalsWaiting: 3,
    longestApprovalWaitSeconds: 26 * 3600,
  },
  money: {
    currency: "CAD",
    marginByTemplate: [{ templateId: "4c918be7-4013-4dfc-8b25-56a36d707036", name: "Panel upgrade", margin: 1234500 }],
    profitPerWorkItem: 45000,
    averageDaysToPaid: 18.25,
    outstanding: 987654,
  },
  reviews: { count: 9, averageRating: 4.67, askToReviewConversion: 0.45 },
  crm: { leadsBySource: [{ source: "Referral", count: 7 }, { source: "Website", count: 4 }], leadToWorkConversion: 0.3 },
  absent: [],
};

/** No CRM paired: the CRM section is absent, and says why. */
export const NO_CRM = (() => {
  const { crm: _crm, ...rest } = FULL;
  return { ...rest, absent: [ABSENT_CRM] };
})();

/** No invoices: the money section is absent, and says why. */
export const NO_INVOICES = (() => {
  const { money: _money, ...rest } = FULL;
  return { ...rest, absent: [ABSENT_MONEY] };
})();

/** What InferOps answers today: money, reviews and CRM have no source yet. */
export const NONE_OPTIONAL = (() => {
  const { money: _m, reviews: _r, crm: _c, ...rest } = FULL;
  return { ...rest, absent: [ABSENT_MONEY, ABSENT_REVIEWS, ABSENT_CRM] };
})();

/** A Space with no work at all. */
export const EMPTY = {
  timeZone: "UTC",
  now: period("2026-11-08", "2026-12-07", 0, 0, null),
  baseline: period("2026-10-09", "2026-11-07", 0, 0, null),
  work: { total: 0, byGroup: groups(0, 0, 0, 0, 0), open: 0, overdue: 0 },
  byTemplate: [],
  gates: { waiting: 0, failed: 0, byKind: [], approvalsWaiting: 0, longestApprovalWaitSeconds: null },
  absent: [ABSENT_MONEY, ABSENT_REVIEWS, ABSENT_CRM],
};

/** What the parser keeps of a fixture: the fields the screen reads, and no others. */
export function kept(raw: typeof FULL | typeof EMPTY | Record<string, unknown>): BusinessSummary {
  const r = raw as typeof FULL;
  const p = (f: typeof FULL.now) => ({
    period: { from: f.period.from, to: f.period.to },
    completed: f.completed, cancelled: f.cancelled, cycleTimeSeconds: f.cycleTimeSeconds, cycleTimeStays: f.cycleTimeStays,
  });
  return {
    timeZone: r.timeZone,
    now: p(r.now),
    baseline: p(r.baseline),
    work: r.work,
    byTemplate: r.byTemplate,
    gates: r.gates,
    ...(r.money ? { money: r.money } : {}),
    ...(r.reviews ? { reviews: r.reviews } : {}),
    ...(r.crm ? { crm: r.crm } : {}),
    absent: r.absent,
  } as BusinessSummary;
}

const FAILED_TEMPLATES = { section: "templates", reason: "Work templates couldn't be read just now.", failed: true as const };
const REFUSED_GATES = { section: "gates", reason: "You can't read this Space's gates." };
const without = (key: "byTemplate" | "gates") => {
  const { [key]: _gone, ...rest } = structuredClone(FULL);
  return rest;
};
/** Templates' read failed (FAC-412): no `byTemplate`, and `absent` says so with `failed`. */
export const NO_TEMPLATES = { ...without("byTemplate"), absent: [...FULL.absent, FAILED_TEMPLATES] };
/** Gates absent, with a reason that isn't a failure. */
export const NO_GATES = { ...without("gates"), absent: [...FULL.absent, REFUSED_GATES] };
/** Both absent. */
export const NO_TEMPLATES_OR_GATES = (() => {
  const { byTemplate: _t, gates: _g, ...rest } = structuredClone(FULL);
  return { ...rest, absent: [...FULL.absent, FAILED_TEMPLATES, REFUSED_GATES] };
})();
