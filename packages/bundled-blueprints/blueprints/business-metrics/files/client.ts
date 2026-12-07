// ---------------------------------------------------------------------------
// Business Metrics -- how one InferOps Space's business is doing. The server
// reads the business summary live through the SPACE binding; this side only
// asks it and draws the answer (lib/render.ts).
// ---------------------------------------------------------------------------
import type { GadgetStub } from "./lib/protocol.ts";
import { STYLES, type View, periodLine, renderView } from "./lib/render.ts";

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
heading.textContent = "Business Metrics";
const period = document.createElement("p");
period.className = "sub";
titles.append(heading, period);
const refresh = document.createElement("button");
refresh.type = "button";
refresh.className = "refresh";
refresh.textContent = "Refresh";
head.append(titles, refresh);
const body = document.createElement("div");
body.setAttribute("aria-live", "polite");
app.append(head, body);
document.body.append(app);

function show(view: View): void {
  period.textContent = periodLine(view);
  renderView(body, view);
}

async function load(): Promise<void> {
  refresh.disabled = true;
  show({ state: "loading" });
  try {
    show(await gadget.getMetrics());
  } catch {
    show({ state: "failed", reason: "Unexpected", message: "Couldn't reach this gadget's server. Try again." });
  } finally {
    refresh.disabled = false;
  }
}

refresh.addEventListener("click", () => { void load(); });

// Awaited at the top level so an export captures the figures rather than the loading state.
await load();
