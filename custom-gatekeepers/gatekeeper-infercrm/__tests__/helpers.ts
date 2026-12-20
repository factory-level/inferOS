// Drives a connect the way a browser and the Workshop would: the vendor's link, InferLab's
// Connected apps (where the person picks a Space), and the callback leg.

import { env } from "cloudflare:workers";
import { SELF } from "cloudflare:test";
import { expect } from "vitest";
import { APP, BASE, type CodePlan, type FakeInferLab } from "./fakes.js";

/** The Workshop and overseer stand-in; a separate `name` keeps its observation log apart. */
export const hooks = (name = "workshop") => env.TEST_HOOKS.get(env.TEST_HOOKS.idFromName(name));

let codes = 0;

/** Follows a connect link to InferLab and back with a code planned as `plan`; the final response. */
export async function finish(inferlab: FakeInferLab, link: string, plan: CodePlan): Promise<Response> {
  const redirect = await SELF.fetch(link, { redirect: "manual" });
  expect(redirect.status).toBe(302);
  const target = new URL(redirect.headers.get("Location")!);
  expect(target.origin + target.pathname).toBe(`${APP}/settings/connected-apps`);
  const code = `code-${++codes}`;
  inferlab.codes.set(code, plan);
  return SELF.fetch(`${BASE}/space-connection?code=${code}&state=${target.searchParams.get("state")}`);
}

/** Connects a new account's first Space; its id. */
export async function connect(inferlab: FakeInferLab, label: string, plan: CodePlan, hooksName?: string): Promise<string> {
  const link = await hooks(hooksName).connectUrl(label);
  const accountId = new URL(link).pathname.split("/").at(-2)!;
  const response = await finish(inferlab, link, plan);
  expect(response.status, await response.text()).toBe(200);
  return accountId;
}

/** The message an awaited call failed with, or "" when it succeeded. */
export async function failure(call: PromiseLike<unknown>): Promise<string> {
  try {
    await call;
    return "";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
