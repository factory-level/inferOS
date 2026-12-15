// The FAC-479 pilot in a real browser: one person, two scratch apps, the real InferOS frontend
// against the fixture's Workshop and the InferOps API the test runs. Only "Site handover" is ever
// described and indexed; "Unselected scratch app" never is. Run by discovery-keyword's
// FAC479_BROWSER test, which writes the person's session token to INPUT (in this directory) first.
// start.ts copies this file into the fixture directory and points the import at this checkout's
// Playwright (workshop-frontend's).

import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import playwright from "playwright";

// This run's fixture directory (start.ts writes this file there): per run, removed on exit.
const PILOT = dirname(fileURLToPath(import.meta.url));
const INPUT = `${PILOT}/browser-input.json`;
const { token, frontend } = JSON.parse(readFileSync(INPUT, "utf8"));
const SELECTED = "Site handover";
const UNSELECTED = "Unselected scratch app";
const PURPOSE = "Coordinate site handover preparation.";

const step = message => console.log(`browser: ${message}`);
const close = async dialog => {
  await dialog.getByRole("button", { name: "Close" }).last().click();
  await dialog.waitFor({ state: "detached" });
};
const browser = await playwright.chromium.launch();
const page = await browser.newPage();
try {
  await page.goto(new URL("/", frontend).toString());
  await page.evaluate(value => localStorage.setItem("authToken", value), token);
  await page.goto(new URL("/outputs", frontend).toString());

  const menu = async (title, item) => {
    const card = page.getByText(title, { exact: true }).first()
      .locator("xpath=ancestor::*[.//button[@aria-label='Output actions']][1]");
    await card.getByRole("button", { name: "Output actions" }).click({ force: true });
    await page.getByRole("menuitem", { name: item }).click();
    return page.getByRole("dialog");
  };
  const search = async (query, expected) => {
    const dialog = await menu(SELECTED, "Search this Space");
    await dialog.getByLabel("Keyword or title").fill(query);
    await dialog.getByRole("button", { name: "Search" }).click();
    if (expected) await dialog.getByText(expected, { exact: true }).waitFor();
    else await dialog.getByText("No authorized keyword matches.").waitFor();
    step(`search "${query}" -> ${expected ?? "no matches"}`);
    await close(dialog);
  };
  const manage = async () => {
    const dialog = await menu(SELECTED, "Add to search / Manage discovery");
    await dialog.getByRole("status").filter({ hasNotText: "Working" }).waitFor();
    return dialog;
  };
  const status = async (dialog, pattern) => {
    await dialog.getByRole("status").filter({ hasText: pattern }).waitFor();
    step(`status: ${await dialog.getByRole("status").textContent()}`);
  };

  await page.getByText(SELECTED, { exact: true }).first().waitFor();
  await page.getByText(UNSELECTED, { exact: true }).first().waitFor();
  step("both scratch apps are listed in Outputs");
  // Negative: nothing is searchable before anyone opts in.
  await search("handover", null);
  await search("scratch", null);

  let dialog = await manage();
  await status(dialog, "Not selected");
  await dialog.getByLabel("Purpose").fill(PURPOSE);
  await dialog.getByRole("button", { name: "Save draft" }).click();
  await status(dialog, /^Draft · Draft revision 1 · Requested none · Indexed none$/);
  await close(dialog);
  // A saved draft is not an opt-in to search.
  await search("handover", null);

  dialog = await manage();
  await status(dialog, /^Draft · Draft revision 1/);
  if (await dialog.getByLabel("Purpose").inputValue() !== PURPOSE) throw new Error("The draft did not reload.");
  step("closed and reopened: the draft reloaded");
  await dialog.getByRole("button", { name: "Save & index" }).click();
  // Save & index only requests indexing (FAC-480): the owner's delivery job applies it, and the
  // editor shows requested, then indexed, as it reads the entry's status again.
  await status(dialog, /· Draft revision 1 · Requested 1 · Indexed (none|1)$/);
  await close(dialog);
  for (let tries = 0; ; tries++) {
    dialog = await manage();
    const text = await dialog.getByRole("status").textContent();
    if (/^Keyword ready · Draft revision 1 · Requested 1 · Indexed 1$/.test(text ?? "")) break;
    if (tries >= 30) throw new Error(`Indexing was not applied: ${text}`);
    await close(dialog);
    await page.waitForTimeout(1000);
  }
  step(`status: ${await dialog.getByRole("status").textContent()}`);
  await close(dialog);
  // Positive: only the explicitly indexed app is found; the other scratch app never is.
  await search("handover", SELECTED);
  await search("scratch", null);

  dialog = await manage();
  await dialog.getByRole("button", { name: "Remove from search" }).click();
  await status(dialog, /^Withdrawn/);
  await close(dialog);
  await search("handover", null);
  step("passed");
} catch (error) {
  await page.screenshot({ path: `${PILOT}/browser-failure.png`, fullPage: true }).catch(() => {});
  console.error(`browser: failed (screenshot ${PILOT}/browser-failure.png)`, error);
  process.exitCode = 1;
} finally {
  await browser.close();
}
