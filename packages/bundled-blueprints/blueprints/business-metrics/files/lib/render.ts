// Draws Business Metrics into a root element: one function from what the server answered (or that
// it has not answered yet) to the DOM. Text only ever reaches the page through textContent, so a
// template's name, which is company data, is shown as written and never parsed as markup.
import type { BusinessSummary, GroupCounts, Metrics, PeriodFigures } from "./protocol.ts";
import { isEmpty } from "./summary.ts";

/** What the page shows: the server's answer, or that it is still being read. */
export type View = { state: "loading" } | Metrics;

export const STYLES = `
:root { color-scheme: light dark; }
* { box-sizing: border-box; }
html, body { margin: 0; }
body {
  font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
  font-size: 14px; line-height: 1.45;
  background: Canvas; color: CanvasText;
}
.app { max-width: 880px; margin: 0 auto; padding: 20px 16px 32px; }
.head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
h1 { margin: 0; font-size: 18px; font-weight: 600; }
h2 { margin: 24px 0 8px; font-size: 15px; font-weight: 600; }
.sub { margin: 2px 0 0; color: GrayText; font-size: 13px; }
.refresh { font: inherit; font-size: 13px; padding: 6px 12px; border-radius: 6px;
  border: 1px solid GrayText; background: transparent; color: inherit; cursor: pointer; }
.refresh:disabled { cursor: default; opacity: .6; }
.state { margin-top: 20px; padding: 16px; border: 1px solid GrayText; border-radius: 8px; }
.state.failed, .state.not-connected { border-style: dashed; }
.state p { margin: 0; }
.state .reason { margin-top: 4px; color: GrayText; font-size: 12px; }
.tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 8px; }
.tile { padding: 10px 12px; border: 1px solid GrayText; border-radius: 8px; }
.tile .label { margin: 0; color: GrayText; font-size: 12px; }
.tile .value { margin: 2px 0 0; font-size: 20px; font-weight: 600; font-variant-numeric: tabular-nums; }
table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
th, td { padding: 6px 10px; text-align: right; border-bottom: 1px solid GrayText; }
th:first-child, td:first-child { text-align: left; overflow-wrap: anywhere; }
thead th { font-weight: 600; font-size: 12px; color: GrayText; }
.notice { margin-top: 10px; color: GrayText; font-size: 12px; }
ul.absent { margin: 4px 0 0; padding-left: 18px; color: GrayText; font-size: 12px; }
@media (max-width: 480px) { .app { padding: 14px 12px 24px; } h1 { font-size: 16px; } }
@media print {
  :root { color-scheme: light; }
  body { background: #fff; color: #000; }
  .refresh { display: none; }
  section { break-inside: avoid; }
}
`;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** A bordered message: what a person sees for every state that has no figures. */
function message(kind: string, role: "status" | "alert", text: string, detail?: string): HTMLElement {
  const box = el("div", `state ${kind}`);
  box.setAttribute("role", role);
  box.append(el("p", "", text));
  if (detail) box.append(el("p", "reason", detail));
  return box;
}

const integer = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: 0 });
const percent = (ratio: number) => `${Math.round(ratio * 100)}%`;
const NONE = "—";

/** Seconds as the two largest units: `3 d 4 h`, `5 h 10 min`, `12 min`, `under 1 min`. */
export function duration(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  if (minutes < 1) return "under 1 min";
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const mins = minutes % 60;
  if (days > 0) return hours > 0 ? `${days} d ${hours} h` : `${days} d`;
  if (hours > 0) return mins > 0 ? `${hours} h ${mins} min` : `${hours} h`;
  return `${mins} min`;
}

/** An amount in minor units of `currency`, written in that currency. */
export function money(minor: number, currency: string): string {
  try {
    const format = new Intl.NumberFormat(undefined, { style: "currency", currency });
    return format.format(minor / 10 ** (format.resolvedOptions().maximumFractionDigits ?? 2));
  } catch {
    // A currency code Intl doesn't know: still show the amount, with the code InferOps sent.
    return `${(minor / 100).toFixed(2)} ${currency}`;
  }
}

const GROUP_LABELS: Record<keyof GroupCounts, string> = {
  backlog: "Backlog", unstarted: "Not started", started: "Started", completed: "Completed", cancelled: "Cancelled",
};

const GATE_LABELS: Record<string, string> = {
  required_fields: "Required fields", checklist: "Checklist", approval: "Approval",
  event: "Waiting for an event", cross_item: "Waiting on other work",
};

const SECTION_LABELS: Record<string, string> = {
  money: "Money", reviews: "Reviews", crm: "CRM", templates: "By work template", gates: "Gates",
};

/** A template's name as a person reads it: its own, or what it is when it has none. */
export function templateName(id: string | null, name: string | null): string {
  if (name) return name;
  return id === null ? "No template" : "Unnamed template";
}

function tiles(items: [label: string, value: string][]): HTMLElement {
  const box = el("div", "tiles");
  for (const [label, value] of items) {
    const tile = el("div", "tile");
    tile.append(el("p", "label", label), el("p", "value", value));
    box.append(tile);
  }
  return box;
}

function table(head: string[], rows: string[][], caption: string): HTMLTableElement {
  const t = el("table", "");
  t.setAttribute("aria-label", caption);
  const tr = el("tr", "");
  for (const cell of head) {
    const th = el("th", "", cell);
    th.scope = "col";
    tr.append(th);
  }
  const thead = el("thead", "");
  thead.append(tr);
  t.append(thead);
  const body = el("tbody", "");
  for (const row of rows) {
    const r = el("tr", "");
    row.forEach((cell, i) => {
      if (i === 0) {
        const th = el("th", "", cell);
        th.scope = "row";
        r.append(th);
      } else {
        r.append(el("td", "", cell));
      }
    });
    body.append(r);
  }
  t.append(body);
  return t;
}

function section(id: string, title: string, ...content: Node[]): HTMLElement {
  const s = el("section", "");
  s.dataset.section = id;
  const h = el("h2", "", title);
  h.id = `metrics-${id}`;
  s.setAttribute("aria-labelledby", h.id);
  s.append(h, ...content);
  return s;
}

const open = (g: GroupCounts) => g.backlog + g.unstarted + g.started;
const cycle = (p: PeriodFigures) => (p.cycleTimeSeconds === null ? NONE : duration(p.cycleTimeSeconds));
const span = (p: PeriodFigures) => `${p.period.from} to ${p.period.to}`;

function summarySections(s: BusinessSummary): HTMLElement[] {
  const out: HTMLElement[] = [];

  out.push(section("work", "Work now",
    tiles([["Open", integer(s.work.open)], ["Overdue", integer(s.work.overdue)], ["All work", integer(s.work.total)]]),
    table(["State group", "Work items"],
      (Object.keys(GROUP_LABELS) as (keyof GroupCounts)[]).map(g => [GROUP_LABELS[g], integer(s.work.byGroup[g])]),
      "Work now by state group")));

  out.push(section("period", "This period against the baseline",
    table(["", `This period (${span(s.now)})`, `Baseline (${span(s.baseline)})`], [
      ["Completed", integer(s.now.completed), integer(s.baseline.completed)],
      ["Cancelled", integer(s.now.cancelled), integer(s.baseline.cancelled)],
      ["Cycle time (average time started)", cycle(s.now), cycle(s.baseline)],
    ], "This period against the baseline")));

  if (s.byTemplate && s.byTemplate.length > 0) {
    out.push(section("templates", "By work template",
      table(["Template", "Projects", "Open", "Completed", "Cancelled"],
        s.byTemplate.map(t => [templateName(t.id, t.name), integer(t.projects), integer(open(t.workItems)),
          integer(t.workItems.completed), integer(t.workItems.cancelled)]),
        "Work by template")));
  }

  if (s.gates) {
    const g = s.gates;
    const gateContent: Node[] = [tiles([
      ["Waiting at a gate", integer(g.waiting)],
      ["Failed a gate check", integer(g.failed)],
      ["Approvals waiting", integer(g.approvalsWaiting)],
      ["Longest approval wait", g.longestApprovalWaitSeconds === null ? NONE : duration(g.longestApprovalWaitSeconds)],
    ])];
    if (g.byKind.length > 0) {
      gateContent.push(table(["Gate", "Waiting", "Failed"],
        g.byKind.map(k => [GATE_LABELS[k.kind] ?? k.kind, integer(k.waiting), integer(k.failed)]),
        "Gates by kind"));
    }
    out.push(section("gates", "Gates", ...gateContent));
  }

  if (s.money) {
    const m = s.money;
    const content: Node[] = [tiles([
      ["Outstanding", money(m.outstanding, m.currency)],
      ["Profit per work item", m.profitPerWorkItem === null ? NONE : money(m.profitPerWorkItem, m.currency)],
      ["Average days to paid", m.averageDaysToPaid === null ? NONE : m.averageDaysToPaid.toFixed(1)],
    ])];
    if (m.marginByTemplate.length > 0) {
      content.push(table(["Template", "Margin"],
        m.marginByTemplate.map(t => [templateName(t.templateId, t.name), money(t.margin, m.currency)]),
        "Margin by template"));
    }
    out.push(section("money", "Money", ...content));
  }

  if (s.reviews) {
    const r = s.reviews;
    out.push(section("reviews", "Reviews", tiles([
      ["Reviews", integer(r.count)],
      ["Average rating", r.averageRating === null ? NONE : r.averageRating.toFixed(1)],
      ["Asked who reviewed", r.askToReviewConversion === null ? NONE : percent(r.askToReviewConversion)],
    ])));
  }

  if (s.crm) {
    const c = s.crm;
    const content: Node[] = [tiles([
      ["Leads that became work", c.leadToWorkConversion === null ? NONE : percent(c.leadToWorkConversion)],
    ])];
    if (c.leadsBySource.length > 0) {
      content.push(table(["Lead source", "Leads"], c.leadsBySource.map(l => [l.source, integer(l.count)]), "Leads by source"));
    }
    out.push(section("crm", "CRM", ...content));
  }

  if (s.absent.length > 0) {
    const note = el("div", "notice");
    note.dataset.section = "absent";
    note.append(el("p", "", "Not shown in this Space, with InferOps' reason:"));
    const items = el("ul", "absent");
    for (const a of s.absent) {
      // A failed read is a fault, never a gap or zero (FAC-412): it says so.
      const label = SECTION_LABELS[a.section] ?? a.section;
      const item = el("li", "", a.failed ? `${label} (couldn't be read): ${a.reason}` : `${label}: ${a.reason}`);
      item.dataset.absent = a.section;
      if (a.failed) item.dataset.failed = "true";
      items.append(item);
    }
    note.append(items);
    out.push(note);
  }
  return out;
}

/** Replaces `body`'s content with `view`. */
export function renderView(body: HTMLElement, view: View): void {
  body.replaceChildren();
  body.setAttribute("aria-busy", String(view.state === "loading"));
  switch (view.state) {
    case "loading":
      body.append(message("loading", "status", "Reading the Space's business summary…"));
      return;
    case "notConnected":
      body.append(message("not-connected", "status", view.message));
      return;
    case "failed":
      // An ended or revoked connection is the not-connected state again, not an error to retry.
      if (view.reason === "ConnectionExpired") {
        body.append(message("not-connected", "status", view.message));
        return;
      }
      body.append(message("failed", "alert", view.message,
        view.reason === "Unexpected" || view.reason === "Unreadable" ? undefined : `InferLab operations: ${view.reason}`));
      return;
    case "ready":
      if (isEmpty(view.summary)) {
        body.append(message("empty", "status", "No work in this Space yet, so there is nothing to measure."));
        return;
      }
      body.append(...summarySections(view.summary));
      return;
  }
}

/** The line under the heading: the period and the zone its days are read in, once known. */
export function periodLine(view: View): string {
  if (view.state !== "ready") return "";
  const s = view.summary;
  return `${span(s.now)}, against ${span(s.baseline)} (days in ${s.timeZone})`;
}
