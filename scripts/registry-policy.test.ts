import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

// This repository is public, so every dependency resolves from registry.npmjs.org, which forks, CI
// and external contributors can all reach. The one exception is the private @factory-level scope
// on GitHub Packages: installing it needs a read:packages token with access to the package, held in
// a user-level npmrc and never here (docs/wiki/package-access.md).
const PUBLIC_REGISTRY = "https://registry.npmjs.org/";
const PRIVATE_SCOPE = "@factory-level";
const PRIVATE_REGISTRY = "https://npm.pkg.github.com";

const lockfile = readFileSync(new URL("../pnpm-lock.yaml", import.meta.url), "utf8");
const npmrc = readFileSync(new URL("../.npmrc", import.meta.url), "utf8");

describe("registry policy", () => {
  it("resolves every lockfile tarball from the public npm registry, except the private scope", () => {
    const privateTarball = new RegExp(
      `tarball: ${PRIVATE_REGISTRY.replaceAll(".", "\\.")}/download/${PRIVATE_SCOPE}/`,
    );
    const offenders = lockfile
      .split("\n")
      .filter((line) => /tarball: (?!https:\/\/registry\.npmjs\.org\/)/.test(line))
      .filter((line) => !privateTarball.test(line))
      .map((line) => line.trim());

    assert.deepEqual(
      offenders,
      [],
      `pnpm-lock.yaml resolves packages from a registry other than ${PUBLIC_REGISTRY} (or ` +
        `${PRIVATE_SCOPE} from ${PRIVATE_REGISTRY}), which forks, CI and external contributors ` +
        "cannot reach. Re-run the install with the repository's root .npmrc in effect rather " +
        "than under a config that points a scope somewhere else.",
    );
  });

  it("configures the @cloudflare and @factory-level scopes, and nothing else, in the root .npmrc", () => {
    const directives = npmrc
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "" && !line.startsWith("#"));

    assert.deepEqual(
      directives,
      [`@cloudflare:registry=${PUBLIC_REGISTRY}`, `${PRIVATE_SCOPE}:registry=${PRIVATE_REGISTRY}`],
      "the root .npmrc must contain exactly the @cloudflare scope pin and the @factory-level " +
        "registry: the first keeps a resolving install from rewriting pnpm-lock.yaml to a " +
        "registry this repository's consumers cannot reach, and auth for the second belongs in " +
        "a user-level npmrc, never in this file.",
    );
  });
});
