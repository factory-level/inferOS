---
title: Install the private @factory-level package
updated: 2026-12-17
---

# Install the private @factory-level package

InferOS depends on `@factory-level/infereval-capture`, installed under the alias
`@inferlab/infereval-capture`, which is published privately to GitHub Packages. Every other
dependency comes from the public npm registry. So building InferOS from source (CI, a deploy, a
local checkout) needs a GitHub token that can read that package. A fork pull request, an outside
contributor and the upstream sync with `cloudflare/cloudflare-os` cannot install without that
access.

## How it is configured

- The repository's `.npmrc` names only the registry: `@factory-level:registry=https://npm.pkg.github.com`.
  It never holds an auth line. pnpm does not expand `${NODE_AUTH_TOKEN}` in a project `.npmrc`,
  and a token there would be committed. `scripts/registry-policy.test.ts` enforces both rules.
- The token goes in a user-level npmrc (`~/.npmrc`, or the file `NPM_CONFIG_USERCONFIG` names),
  as a line that reads it from the environment:

  ```
  //npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}
  ```

- `pnpm local start` (`scripts/run-local.ts`) and `pnpm wt new` check that this resolves to a
  token before they install, and stop with the steps below if it does not
  (`scripts/package-access.ts`).
- `pnpm-workspace.yaml` excludes the package from `minimumReleaseAge`, like the other first-party
  packages, so a new release can be adopted the day it is published.

## Steps

1. Give your GitHub token the `read:packages` scope: `gh auth refresh -h github.com -s read:packages`.
   Your account also needs read access to the `infereval-capture` package in the `factory-level`
   organization.
2. Add the line above to `~/.npmrc`.
3. Export the token in the shell that installs: `export NODE_AUTH_TOKEN=$(gh auth token)`.
4. Run `pnpm install`.

## What each target needs

| Target | Where the install runs | What it needs |
| --- | --- | --- |
| GitHub Actions (CI, Factory graph, evals, previews) | The workflow job | `NODE_AUTH_TOKEN: ${{ secrets.GITHUB_TOKEN }}`, `permissions: packages: read`, and this repository given Read under the package's *Manage Actions access*. The "Authenticate to GitHub Packages" step writes the user npmrc line, and fails with a clear message when the variable is empty. |
| Persistent stages (`pnpm stage:deploy`) | The workstation | The local setup above: `NODE_AUTH_TOKEN` with `read:packages` and package access. |
| Release pipeline (`scripts/release/build-release.ts`) | Its CI job | `NODE_AUTH_TOKEN` as a masked variable holding a `read:packages` token, and the user npmrc line written before the install. Its CI configuration does not live in this repository. |
| Local stacks and worktrees | The developer machine | The local setup above. |

No Dockerfile in this repository installs dependencies. A future one must pass the token as a
BuildKit secret (`RUN --mount=type=secret,id=npmrc,target=/root/.npmrc pnpm install`) and never
bake it into an image layer.

When a GitHub Actions install fails with a 401 or 403 from `npm.pkg.github.com` while the
variable is set, the repository has not been granted access to the package yet.
