import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { assertPackageAccess, hasPackageAccess, PACKAGE_AUTH_KEY } from "./package-access.ts";

const ROOT = new URL("..", import.meta.url).pathname;
const dir = mkdtempSync(join(tmpdir(), "package-access-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function userConfig(name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, body);
  return path;
}

/** The environment with only the user npmrc and NODE_AUTH_TOKEN under the test's control. */
function envWith(userconfig: string, token?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, NPM_CONFIG_USERCONFIG: userconfig };
  delete env.NODE_AUTH_TOKEN;
  if (token !== undefined) env.NODE_AUTH_TOKEN = token;
  return env;
}

describe("package access", () => {
  const referencing = userConfig("referencing.npmrc", `${PACKAGE_AUTH_KEY}=\${NODE_AUTH_TOKEN}\n`);
  const empty = userConfig("empty.npmrc", "");

  it("is configured when the user npmrc names NODE_AUTH_TOKEN and it is set", () => {
    assert.equal(hasPackageAccess(ROOT, envWith(referencing, "test-token")), true);
  });

  it("is missing when NODE_AUTH_TOKEN is unset", () => {
    assert.equal(hasPackageAccess(ROOT, envWith(referencing)), false);
  });

  it("is missing when no npmrc has the auth line, and says how to fix it", () => {
    assert.throws(() => assertPackageAccess(ROOT, envWith(empty, "test-token")),
      /read:packages[\s\S]*docs\/wiki\/package-access\.md/);
  });
});
