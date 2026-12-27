# Contributor workflow

## Workflow pipeline

Start with the user's goal, the working tree and the smallest observable acceptance check. For a bug, reproduce the failure. For maintenance, work directly from the request. For a feature, follow [planning](planning.md) and reuse approved scope.

1. Choose a behavior at a public boundary. For a cross-service journey, start with [the system test](testing.md#browser-and-system-tests) and identify which dependencies it replaces.
2. Reproduce the gap with a failing test or a surviving mutation. Make the smallest change, then rerun the same assertion on the clean candidate.
3. Run affected package checks and inspect the combined diff. Record skipped checks and concrete blockers. Preserve approved expectations and keep production effects off.
4. Refresh context and hand off locally. Only use [publication tooling](../docs/agents/pr-workflow.md) if requested. Local completion requires no PR, bot review or remote receipt.

## Agent coordination

### Active-task handoff

Check [shared ownership](active_task.md) before parallel edits. Use `pnpm agent:work start --session <id>` and keep evidence under the returned directory. Give workers separate paths, including generated artifacts. Serialize builds and shared storage, use worktrees for overlapping edits, and retain unfinished work.

### Task briefs and handoffs

Provide the approved scope, acceptance examples, source paths, ownership, prerequisites and exact checks. For legacy work use `pnpm agent:context task --tasks <tasks.md> --task <id>`. Workers report changed paths, command results and gaps. Integrate one dependency at a time and verify the combined behavior. [verify-task](../.agents/skills/verify-task/SKILL.md) provides detailed checks for delegated work.

### Review snapshots

For reusable evidence, save `pnpm agent:context snapshot --files <paths...>` as JSON in the session. Run `pnpm agent:context verify --snapshot <file>` before reuse. Changed inputs require fresh evidence. File hashes cover only declared paths.

### Skill evaluation evidence

Keep baseline and follow-up commands, inputs, source hashes, results and exclusions in separate session subfolders. For mutation experiments use the [mutation-testing skill](../.agents/skills/mutation-testing/SKILL.md).

## Context refresh

Change the smallest relevant page. For edits that preserve headings use the [context updater](../docs/agents/context-maintenance.md). For structural changes edit Markdown directly. Run `node scripts/ci/check-context.mjs` and inspect the diff. Keep lengthy evidence in the owning spec or test report.
