import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";

let input = "";
for await (const chunk of process.stdin) input += chunk;
const fixture = JSON.parse(input);
const frontend = fileURLToPath(new URL("../../workshop-frontend/", import.meta.url));
const require = createRequire(`${frontend}/package.json`);
const { chromium } = require("playwright");
const probe = createServer();
await new Promise(resolve => probe.listen(0, "127.0.0.1", resolve));
const port = probe.address().port;
await new Promise(resolve => probe.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const vite = spawn(`${frontend}/node_modules/.bin/vite`, ["--host", "127.0.0.1", "--port", String(port), "--strictPort"], {
  cwd: frontend, env: { ...process.env, VITE_BACKEND_HOST: new URL(fixture.backend).host },
  stdio: ["ignore", "ignore", "inherit"],
});
let browser;
let page;
try {
  let ready = false;
  for (let i = 0; i < 100; i++) {
    if (vite.exitCode !== null) throw new Error(`Frontend exited: ${vite.exitCode}`);
    ready = await fetch(origin).then(response => response.ok).catch(() => false);
    if (ready) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert(ready, "Frontend did not become ready");
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage({ viewport: { width: 1400, height: 1100 } });
  page.setDefaultTimeout(20000);
  const reads = [];
  const errors = [];
  page.on("pageerror", error => { errors.push(error.message); console.error(error.message.replaceAll(fixture.token, "[redacted]")); });
  await page.route("**/*", route => {
    const target = new URL(route.request().url());
    return target.origin === fixture.connectedOrigin || target.origin === origin || target.host === new URL(fixture.backend).host
      ? route.continue() : route.abort();
  });
  await page.route(`${fixture.centralOrigin}/**`, async route => {
    const url = new URL(route.request().url());
    reads.push({ path: url.pathname, method: route.request().method() });
    if (fixture.connectedOrigin && url.pathname !== "/auth/company") {
      assert.equal(route.request().method(), "GET");
      const actual = await fetch(fixture.connectedOrigin + url.pathname + url.search);
      await route.fulfill({ status: actual.status, contentType: actual.headers.get("content-type") ?? "application/json", body: await actual.text() });
      return;
    }
    let json;
    if (url.pathname === "/auth/company") json = {
      principalId: fixture.owner, name: "Acme", pod: { inferlab: fixture.centralOrigin }, activeSpaceId: fixture.spaceId, activeSpaceVersion: "1",
      spaces: [{ spaceId: fixture.spaceId, spaceName: "Operations" }],
    };
    else if (url.pathname === "/knowledge/discovery-availability") json = { available: true };
    else if (url.pathname === "/knowledge/discovery-preview") {
      assert.equal(url.searchParams.get("id"), fixture.entry);
      json = { kind: "unavailable", reason: "not_published", summary: {
        purpose: "Export a selected project's report as CSV.", inputs: ["Project"], capabilities: ["Export CSV"],
      } };
    } else if (url.pathname === "/knowledge/discovery-open") json = {
      kind: "address", revision: 1, destination: "gadget",
      address: "inferops://acme.operations/inferos/gadget/report.1",
    };
    else if (url.pathname === "/resources/resolve") json = {
      v: 1, descriptor: {}, destination: "gadget",
      href: `${origin}/workspace/${fixture.workspaceId}?chat=${fixture.chatId}`,
    };
    else throw new Error(`Unexpected central browser request: ${url.pathname}`);
    await route.fulfill({ json });
  });
  const chatPath = `/workspace/${fixture.workspaceId}?chat=${fixture.chatId}&showChat=true`;
  // The parent completed native OAuth. Transfer that completed login into this browser document.
  // Central browser SSO is outside this fixture; the production bootstrap checks the token digest.
  await page.addInitScript(({ token, digest, returnTo, expectedOrigin }) => {
    if (location.origin !== expectedOrigin) return;
    localStorage.setItem("authToken", token);
    sessionStorage.setItem("inferlab.completedLogin", JSON.stringify({ digest, returnTo, createdAt: Date.now() }));
  }, { token: fixture.token, digest: createHash("sha256").update(fixture.token).digest("hex"), returnTo: chatPath, expectedOrigin: origin });
  const chatUrl = origin + chatPath;
  await page.goto(chatUrl);
  if (fixture.connectedOrigin) {
    const card = page.getByRole("region", { name: fixture.widgetTitle, exact: true });
    await card.frameLocator("iframe").getByText("Robotics Platform", { exact: true }).waitFor();
    assert.equal(await card.locator("iframe").getAttribute("sandbox"), "");
    if (process.env.INFEROS_DISCOVERY_CHAT_SCREENSHOT)
      await page.screenshot({ path: process.env.INFEROS_DISCOVERY_CHAT_SCREENSHOT.replace(/\.png$/, "-connected-card.png"), fullPage: true });
    await card.getByRole("button", { name: "Open template", exact: true }).click();
    await page.waitForURL("**/mind/widgets/template?**");
    assert.equal(new URL(page.url()).searchParams.get("id"), "project/board-summary");
    assert.equal(new URL(page.url()).searchParams.get("spaceId"), fixture.spaceId);
    await page.getByRole("button", { name: "Choose project", exact: true }).click();
    await page.getByRole("combobox").click();
    await page.getByRole("option", { name: "Selected discovery project (DISC)", exact: true }).click();
    await page.getByRole("button", { name: "Open widget", exact: true }).click();
    await page.getByRole("region", { name: "Selected record widget", exact: true }).getByText("Selected discovery project", { exact: true }).waitFor();
  } else {
  await page.getByText("Reference summary", { exact: false }).waitFor();
  const card = page.getByRole("region", { name: "Export project report", exact: true });
  await card.getByText("Export CSV", { exact: true }).waitFor();
  const resolved = page.waitForResponse(response => new URL(response.url()).pathname === "/resources/resolve");
  await card.getByRole("button", { name: "Open", exact: true }).click();
  await resolved;
  await page.waitForURL(url => url.pathname === `/workspace/${fixture.workspaceId}` && !url.searchParams.has("showChat"));
  assert(reads.some(read => read.path === "/knowledge/discovery-open"));
  assert(reads.some(read => read.path === "/resources/resolve"));
  await page.locator('button[aria-expanded]').filter({ hasText: '1 request' }).click();
  if (process.env.INFEROS_DISCOVERY_CHAT_SCREENSHOT)
    await page.screenshot({ path: process.env.INFEROS_DISCOVERY_CHAT_SCREENSHOT.replace(/\.png$/, "-pending.png"), fullPage: true });
  await page.getByRole("article").getByRole("button", { name: "Approve", exact: true }).click();
  await page.getByText("The approved export completed.", { exact: true }).waitFor();
  }
  assert(reads.every(read => read.method === "GET"));
  assert.deepEqual(errors, []);
  if (process.env.INFEROS_DISCOVERY_CHAT_SCREENSHOT)
    await page.screenshot({ path: process.env.INFEROS_DISCOVERY_CHAT_SCREENSHOT, fullPage: true });
  console.log(fixture.connectedOrigin ? "Connected InferOS browser: central MCP discovery, saved card, real preview, Open and selected live widget passed." : "Native InferOS browser: persisted reference, summary, Open and native approval passed.");
} catch (error) {
  if (page && process.env.INFEROS_DISCOVERY_CHAT_SCREENSHOT)
    await page.screenshot({ path: process.env.INFEROS_DISCOVERY_CHAT_SCREENSHOT.replace(/\.png$/, "-failure.png"), fullPage: true });
  throw error;
} finally {
  await browser?.close();
  vite.kill("SIGTERM");
  await new Promise(resolve => vite.exitCode !== null ? resolve() : vite.once("exit", resolve));
}
