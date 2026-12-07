// ---------------------------------------------------------------------------
// Invoice Watch -- one InferOps Space's overdue invoices, and a watch that
// alerts on Home when an invoice is paid or becomes overdue. The server reads
// them live through the SPACE binding; this side only asks it and draws the
// answer (lib/render.ts).
// ---------------------------------------------------------------------------
import type { GadgetStub } from "./lib/protocol.ts";
import { STYLES, type View, renderView } from "./lib/render.ts";

// The RPC stub to this gadget's Durable Object, defined by the Workshop's iframe bootstrap.
declare const gadget: GadgetStub;

const style = document.createElement("style");
style.textContent = STYLES;
document.head.append(style);

const app = document.createElement("main");
app.className = "app";
const head = document.createElement("div");
head.className = "head";
const titles = document.createElement("div");
const heading = document.createElement("h1");
heading.textContent = "Invoice Watch";
const subtitle = document.createElement("p");
subtitle.className = "line";
subtitle.textContent = "Overdue invoices, read now from InferOps.";
titles.append(heading, subtitle);
const refresh = document.createElement("button");
refresh.type = "button";
refresh.className = "button";
refresh.textContent = "Refresh";
const watch = document.createElement("button");
watch.type = "button";
watch.className = "button";
watch.textContent = "Watch invoices";
const watching = document.createElement("p");
watching.className = "line";
watching.setAttribute("aria-live", "polite");
const actions = document.createElement("div");
actions.append(watch, refresh);
head.append(titles, actions);
const body = document.createElement("section");
body.setAttribute("aria-live", "polite");
app.append(head, watching, body);
document.body.append(app);

function show(view: View): void {
  renderView(body, view);
}

async function load(): Promise<void> {
  refresh.disabled = true;
  show({ state: "loading" });
  try {
    show(await gadget.getInvoiceWatch());
  } catch {
    show({ state: "failed", reason: "Unexpected", message: "Couldn't reach this gadget's server. Try again." });
  } finally {
    refresh.disabled = false;
  }
}

refresh.addEventListener("click", () => { void load(); });

// FAC-421: make the Space Hook that alerts on paid and overdue invoices. It starts off; Activity
// turns it on.
watch.addEventListener("click", () => {
  watch.disabled = true;
  void gadget.watchInvoices()
    .then(async (answer) => {
      watching.textContent = answer.message;
      if (answer.state === "watching") await load();
    })
    .catch(() => { watching.textContent = "Couldn't reach this gadget's server. Try again."; })
    .finally(() => { watch.disabled = false; });
});

// Awaited at the top level so an export captures the list rather than the loading state.
await load();
