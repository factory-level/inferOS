// The private @factory-level scope (the .npmrc points it at GitHub Packages) can only be installed
// with a token. This checks one is configured before an install, so a missing token fails with
// the fix rather than as a bare 401 from the registry partway through the install.

import { execFileSync } from "node:child_process";
import { pnpmCommand } from "./pnpm-command.ts";

/** The npmrc key that holds the GitHub Packages token, in a user-level npmrc only. */
export const PACKAGE_AUTH_KEY = "//npm.pkg.github.com/:_authToken";

/** What a source build needs, shown when no GitHub Packages token is configured. */
export const PACKAGE_ACCESS_HELP =
  "Installing needs a GitHub token that can read the private @factory-level/infereval-capture " +
  "package. Add this line to your user npmrc (~/.npmrc), not the repository's:\n" +
  `  ${PACKAGE_AUTH_KEY}=\${NODE_AUTH_TOKEN}\n` +
  "and export NODE_AUTH_TOKEN, for example `export NODE_AUTH_TOKEN=$(gh auth token)` after " +
  "`gh auth refresh -h github.com -s read:packages`. See docs/wiki/package-access.md.";

/**
 * Whether pnpm, as configured for `cwd` and `env`, resolves a non-empty GitHub Packages token.
 * pnpm prints `undefined` for an unset key and an empty string when the npmrc names an unset
 * variable. The token itself is never printed.
 */
export function hasPackageAccess(cwd: string, env: NodeJS.ProcessEnv): boolean {
  const [command, argv] = pnpmCommand(["config", "get", PACKAGE_AUTH_KEY], env);
  const value = execFileSync(command, argv, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  return value !== "" && value !== "undefined";
}

/** Throws {@link PACKAGE_ACCESS_HELP} unless a GitHub Packages token is configured. */
export function assertPackageAccess(cwd: string, env: NodeJS.ProcessEnv): void {
  if (!hasPackageAccess(cwd, env)) throw new Error(PACKAGE_ACCESS_HELP);
}
