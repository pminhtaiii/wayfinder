# Contributor workflow

## Input readiness

Read the request and inspect local status and shared assignments. For an existing contributor branch, use the [preparation report](../docs/agents/orchestration-tools.md) before dispatch. It checks Git and live PR state. If offline, record that freshness and PR state are unknown. Preserve local work. Never use an unavailable or blocked report to claim a fresh reservation.

For a new feature branch, fetch origin/main and choose an unused name under [branch conventions](../docs/agents/pr-conventions.md). Target main directly. If a prior PR was merged to main, use the documented prepare-next flow. Preserve incompatible records unchanged and start a fresh branch from origin/main in a clean checkout. Never silently replace a recorded base.

For maintenance use the request and affected checks. For a new ticket, read its spec, decisions and blockers. Run `pnpm agent:context assignment --ticket specs/<feature>/tickets/NN-slug.md`. For features 001–030 use the [legacy ledger](planning.md) and confirm scope before selecting work.

## Workflow pipeline

Start with the user's goal, the working tree and the smallest observable acceptance check. For a bug, reproduce the failure. For maintenance, work directly from the request. For a feature, follow [planning](planning.md) and reuse approved scope.

1. Choose a behavior at a public boundary. For a cross-service journey, start with [the system test](testing.md#e2e-testing-instructions) and identify which dependencies it replaces.
2. Reproduce the gap with a failing test or a surviving mutation. Make the smallest change, then rerun the same assertion on the clean candidate.
3. Run affected package checks and inspect the combined diff. Record skipped checks and concrete blockers. Preserve approved expectations and keep production effects off.
4. Refresh context and hand off locally. Only use [publication tooling](../docs/agents/pr-workflow.md) if requested. Local completion requires no PR, bot review or remote receipt.

### Implementation and convergence

Use [implement-spec](../.agents/skills/implement-spec/SKILL.md) for approved tickets and [build-spec](../.agents/skills/build-spec/SKILL.md) for the legacy ledger. Apply [TDD](../.agents/skills/tdd/SKILL.md) at the agreed boundary. Use [convergence](../.agents/skills/speckit-converge/SKILL.md) to compare the integrated candidate with approved expectations. Preserve test failures and report any skipped execution. Never infer feature acceptance from a maintenance check.

### Optional review and publication

When requested, use [code review](../.agents/skills/code-review/SKILL.md) for independent findings. Resolve blocking issues and recheck changed inputs. Use the [PR feedback loop](../.agents/skills/pr-feedback-loop/SKILL.md) only for authorized publication. Bot review needs an explicit request. Review advice cannot override required checks or human merge authority.

## Agent coordination

### Active-task handoff

Check [shared ownership](active_task.md) before parallel edits. Use `pnpm agent:work start --session <id>` and keep evidence under the returned directory. Give workers separate paths, including generated artifacts. Serialize builds and shared storage, use worktrees for overlapping edits, and retain unfinished work.

### Task briefs and handoffs

Provide the approved scope, acceptance examples, source paths, ownership, prerequisites and exact checks. For legacy work use `pnpm agent:context task --tasks <tasks.md> --task <id>`. Workers report changed paths, command results and gaps. Integrate one dependency at a time and verify the combined behavior. [verify-task](../.agents/skills/verify-task/SKILL.md) provides detailed checks for delegated work.

### Local campaigns

To prepare a batch of dependency-ready tickets, use the [campaign guide](../docs/agents/workspace.md#local-campaigns). Compare the returned paths with active assignments before dispatch. The relay prepares evidence only. Register each worker separately, verify each handoff and rerun the affected checks after integration.

### Review snapshots

For reusable evidence, save `pnpm agent:context snapshot --files <paths...>` as JSON in the session. Run `pnpm agent:context verify --snapshot <file>` before reuse. Changed inputs require fresh evidence. File hashes cover only declared paths.

### Skill evaluation evidence

Keep baseline and follow-up commands, inputs, source hashes, results and exclusions in separate session subfolders. For mutation experiments use the [mutation-testing skill](../.agents/skills/mutation-testing/SKILL.md).

## Context refresh

Change the smallest relevant page. For edits that preserve headings use the [context updater](../docs/agents/context-maintenance.md). For structural changes edit Markdown directly. Run `node scripts/ci/check-context.mjs` and inspect the diff. Keep lengthy evidence in the owning spec or test report.
