# Wiki

Research, setup references and implementation tracking for the InferOS pillars.

Create documents from [`_template.md`](_template.md).

## Index

| Page | Summary |
| --- | --- |
| [Choosing an InferOS extension](extension-capabilities.md) | A code-backed decision guide for choosing the smallest extension surface. |
| [Fast local iteration and parallel worktrees](local-development.md) | `pnpm wt` worktrees with their own ports, overlay, seeded cache and linked secrets; the check tiers; `--gatekeepers`. |
| [Local development and Cloudflare parity](local-cloud-parity.md) | Wrapper commands, the `pnpm local` lifecycle of the in-repo stack, and the limits of emulation. |
| [Back up and restore one company's state](backup-and-recovery.md) | FAC-141's recovery rehearsal: InferOps Postgres and InferOS state restored together, each skew direction, and its refusals. |
| [Deploy a persistent stage](stage-deploy.md) | `pnpm stage:deploy <stage>`: account, Access applications, InferLab registration, secrets and rollback. |
| [Archive main and start a clean upstream baseline](clean-upstream-reset.md) | FAC-213: the archive (branch, annotated tag, verified bundle), the deploy-trigger check, the upstream pin, the clean branch and its native baseline, rollback, and the 2026-11-14 execution record. |
| [Set up the grokbot tenant for dev-os](grokbot-dev-os.md) | The reserved grokbot personas on dev InferLab: seeding, Access policies, sign-in and persona switching, GROK board and Wiki data, smoke. |
| [Install the private @factory-level package](package-access.md) | Why building from source needs a `read:packages` token, how to configure it locally, and what each CI and deploy target needs. |
| [Configuration ownership and required settings](configuration-reference.md) | A starting settings inventory for the setup skills, grounded in current code. |
| [ChatGPT subscription feasibility findings](chatgpt-feasibility.md) | Official protocol evidence and the unresolved personal Cloudflare deployment question. |
| [Reusable authoring and widget evidence](authoring-and-canvas-evidence.md) | What AI Trader and InferOps already provide, and what still needs a native adapter. |
| [Governed widgets launch gate evidence](widget-launch-gate-evidence.md) | FAC-15: the end-to-end widget scenario, the security regression, the known P0 gaps, and the go/no-go recommendation. |
| [Vertical customization decision matrix](vertical-decision-matrix.md) | Choose native primitives, custom code and external services by concrete workflow. |
| [Priority vertical research](priority-verticals.md) | Deeper extension boundaries for field operations, IT, DevOps, industrial and medical workflows. |
| [Research source ledger](research-sources.md) | Dated sources, repository revisions and explicit evidence limits. |
| [Implementation roadmap](implementation-roadmap.md) | The MVP walkthrough from #1, the wave milestones and what has merged against each issue. |
| [Bootstrap a consumer](consumer-bootstrap.md) | Commands, generated files, verified scope and current limitations |
| [Upstream starter inventory and provenance](starter-inventory.md) | Each step of the cloudflare-os-starter operator flow, the InferOS command that covers it, and the licence review |
| [Run the local coding runner](local-coding-runner.md) | Setup, `pnpm local runner`/`coding doctor`, recovery, and what is mocked |
| [Local verification evidence](local-verification-evidence.md) | Actual startup, browser/restart proof and requirement-by-requirement remaining gaps |

- [Runnable synthetic vertical recipes](vertical-recipes.md) — pinned worklist wrappers, verification and explicit provider limits.
