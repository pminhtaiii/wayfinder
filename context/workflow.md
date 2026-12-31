# Contributor workflow

## Workflow pipeline

Choose a row once. Resume from the last verified step. The coordinator carries the approved scope through handoff without asking the user to invoke each skill.

| Request | Start here | Finish when |
| --- | --- | --- |
| Maintenance or bug fix | Use the request and an observable check. Reproduce bugs first. | Affected checks and [local handoff](#local-handoff) are complete. |
| New feature or missing decision | Follow [planning](planning.md) for the new scope or the specific gap. | The plan is approved. Continue only for authorized implementation. |
| Approved tickets | Resume [implementation](#implementation-and-convergence) with the selected tickets and their blockers. | The integrated scope passes review and local handoff. If a PR was requested, continue to [publication](#optional-publication) and return the verified link. |
| Features 001–030 | Resume the existing plan and task ledger through [legacy implementation](#implementation-and-convergence). | The selected batch passes convergence, review and local handoff. |

### Planning

Use [to-spec](../.agents/skills/to-spec/SKILL.md) to agree on the outcome and write the spec. Use [to-tickets](../.agents/skills/to-tickets/SKILL.md) to prepare the dependency graph. Run validation and both independent [planning reviews](planning.md#planning-review) before recording plan approval. Keep a draft at the requested checkpoint. Publish tickets only when authorized.

### Implementation and convergence

Check [input readiness](#input-readiness) and [ownership](#active-task-handoff). For delegated work, follow the [coordination loop](#agent-coordination) through integration. Use [TDD](../.agents/skills/tdd/SKILL.md) at the agreed boundary. For a cross-service journey, identify the dependencies replaced by the [system test](testing.md#e2e-testing-instructions). Keep external booking and payment effects disabled.

- [implement-spec](../.agents/skills/implement-spec/SKILL.md) owns ticket selection, dispatch, integration verification and review. Each ticket's Status records progress.
- [build-spec](../.agents/skills/build-spec/SKILL.md) owns the legacy batch. Keep `tasks.md` as its ledger and use [convergence](../.agents/skills/speckit-converge/SKILL.md) to compare the integrated batch with approved expectations.

### Integrated review

After verifying the selected work together, run one branch-wide [code review](../.agents/skills/code-review/SKILL.md) against the recorded integration base. Supply the spec, decisions and selected tickets or legacy plan and tasks. Review both standards and scope. Resolve blocking findings, rerun affected checks and recheck the changed material before handoff. Report any unverified scope or blocked review. Maintenance gets a standalone review only on request.

### Local handoff

Inspect the combined diff, [choose evidence](verification.md), run [affected checks](testing.md) and [refresh context](#context-refresh). Report the verified behavior, commands, failures, skips and remaining risks. Preserve unfinished work. Local completion requires no issue, PR, bot review or remote receipt.

### Optional publication

When the user requests a PR, continue after local handoff without asking again. For local-only work, stop at handoff.

1. Follow the [PR feedback loop](../.agents/skills/pr-feedback-loop/SKILL.md). Run [preflight](../docs/agents/pr-workflow.md#branch-and-size) and confirm the repository, feature branch, clean working tree and intended commit.
2. List focused local results and the [required long suites and jobs](testing.md#contributor-workflow-checks) in the PR. [Publish a draft](../docs/agents/pr-workflow.md#publish-a-draft) against `main` with `--mode push-only --reason "<why CI covers the long suites>"`. Include skipped checks and risks. If the branch already has an open PR, confirm its identity and update it instead of opening a duplicate.
3. Check the live PR base and head SHA against the intended branch and commit. Return the GitHub link, draft status, current checks and remaining blockers. Report any mismatch before claiming publication is complete.

Bot review, marking ready, merging, closing issues and deploying each require separate authorization.

## Input readiness

Read the request and inspect local status and shared assignments. For an existing contributor branch, use the [preparation report](../docs/agents/orchestration-tools.md) before dispatch. It checks Git and live PR state. If offline, record that freshness and PR state are unknown. Preserve local work. Never use an unavailable or blocked report to claim a fresh reservation.

For a new feature branch, fetch origin/main and choose an unused `feat/scope-description` name under [branch conventions](../docs/agents/pr-conventions.md). Target main directly. If a prior PR was merged to main, use the documented prepare-next flow. Preserve incompatible records unchanged and start a fresh branch from origin/main in a clean checkout. Never silently replace a recorded base.

For a ticket, read its spec, decisions and blockers. Run `pnpm agent:context assignment --ticket specs/<feature>/tickets/NN-slug.md`. For features 001–030 use the [legacy ledger](planning.md#legacy-features-001030) and confirm scope before selecting work.

## Agent coordination

**Every implementation batch requires a separate merger agent.** Reserve a slot and spawn one independent merger per batch before dispatching workers or starting your own edits. This includes single-task, maintenance and coordinator-authored batches. Keep the same merger for successive handoffs and repairs within the batch.

The coordinator owns scope, acceptance criteria, dispatch and the combined result. Handle indivisible work directly. For a batch, check [input readiness](#input-readiness) once, then repeat this loop until the selected work is verified or blocked.

1. **Select ready work.** Intersect user-authorized scope with satisfied dependencies and available owners. Use ticket files for new features and `tasks.md` for 001–030. For each criterion, identify its source, the evidence needed and who can provide it. Keep dependencies on another owner or external system visible.
2. **Dispatch independent assignments.** Register ownership and send a [brief](#task-briefs-and-handoffs) for each ready ticket or task. Launch independent workers up to available capacity before waiting. Isolate overlapping edits in separate worktrees and serialize shared builds, databases and generated outputs.
3. **Respond to checkpoints.** Check each handoff and integrate one result at a time. Send the combined candidate to the merger for [verification](#integration-and-verification). On a blocker, follow [recovery](#blockers-and-recovery). Continue unrelated ready work while prerequisites hold.
4. **Recompute readiness.** Mark work complete only after the merger confirms the applicable criteria. Recheck dependencies, scope and ownership as slots open. After the merger passes the final combined candidate, proceed to [integrated review](#integrated-review) for features or [local handoff](#local-handoff) for maintenance.

### Active-task handoff

List shared assignments from the ignored registry before claiming work. Reuse the current session when resuming. For a new batch, create a session and register the coordinator before dispatch.

```powershell
node scripts/agents/active-task.mjs list --compact
pnpm agent:work list
pnpm agent:work start --session <id>
```

Keep briefs, drafts, logs and snapshots in the returned `.agent-work/<date>/<id>/` directory. Keep specs and ticket status in their canonical files. Follow the [registration guide](../docs/agents/active-task-handoff.md) for each owner.

- **New worktree.** Follow the [workspace guide](../docs/agents/workspace.md). Reserve against freshly fetched `origin/main` from a parent at that exact SHA. Stop on a fetch or base mismatch. Create the worktree, bind it and run `edit-ready` while clean at the creation SHA, before edits. Preserve the creation base through later integration.
- **Existing checkout.** Preserve the current branch and local work. Use the existing assignment when resuming. For a new worker in that checkout use contributor preparation with `--register` and explicit owned paths. For factory-managed work, apply the [factory checks](../docs/agents/orchestration-tools.md#factory-state-checks).

### Task briefs and handoffs

Give each worker one task ID, approved sources and decisions, intended change, exact paths, exclusions, prerequisites, acceptance examples, commands and evidence location. For a short read-only brief, run `node scripts/agents/worker-brief.mjs --ticket specs/<feature>/tickets/NN-slug.md`. Confirm authorization and path ownership separately. Use the full assignment command below when the brief is too large.

```powershell
pnpm agent:context assignment --ticket specs/<feature>/tickets/NN-slug.md
pnpm agent:context task --tasks specs/<feature>/tasks.md --task T001
```

Require an early checkpoint with a runnable check, proposed edit or blocker. Workers update shared state at meaningful milestones and message the coordinator at the checkpoint, on a blocker and at final handoff. Agree on scope changes before extending ownership with `active-task.mjs update --add-owned-path <path> --reason <why>`. Workers report gaps without changing acceptance criteria.

For tracked TypeScript, TSX and MJS files, run `node scripts/agents/agent-context.mjs outline <path>` to locate declarations and `node scripts/agents/agent-context.mjs symbol <path> <name>` to read one. Qualify methods as `Class.method`. Invoke Node directly because package manager banners can exceed the 4,096-byte limit. For long symbols, repeat the same command with the `--continue <token>` printed on stderr and concatenate stdout without adding newlines. For [focused checks](../docs/agents/orchestration-tools.md#focused-verification-receipts), add `--compact` before `--` on run or verify to see status and evidence paths. Consult the retained log for omitted output.

Require [verify-task](../.agents/skills/verify-task/SKILL.md) before worker handoff. For each criterion, report expected and observed behavior, changed paths, commands, exit codes, skipped checks and evidence pointers. Record the result with `active-task.mjs handoff`.

### Blockers and recovery

Record the failure, affected criterion, owner and next action. Try one targeted correction for a concrete failure. For a timeout without a result, follow [timeout escalation](../docs/agents/verification-evidence.md#local-timeout-escalation). If unresolved, mark the assignment blocked and report it before replacement. Preserve partial work and leave dependent tasks open.

After interruption, inspect the compact list first. Use these read-only reports for a specific assignment or for additional dependency and authorization context:

```powershell
node scripts/agents/recovery-report.mjs --owner <owner> --task <task>
pnpm agent:context resume
```

Confirm agent liveness with the host before reassignment. A quiet checkout proves nothing about liveness. Check the latest user direction and decisions before resuming. Preserve predecessor evidence and link any replacement.

### Integration and verification

The coordinator checks ownership, base, handoff hashes and evidence before integrating each change. The independent merger follows the [merger contract](../docs/agents/task-verification.md#merger-integration-and-verification) and returns a verdict for the exact combined candidate. Record the agent identity, candidate and verdict in the session. If the merger is unavailable or evidence is incomplete, keep acceptance blocked. Send any changed candidate back for verification before completion.

After [local handoff](#local-handoff), record completed coordinator work with `active-task.mjs finish`. Leave resumable sessions open. When all assignments are settled, run `pnpm agent:work finish --session <date>/<id>`. Cleanup requires separate authorization.

### Local campaigns

To prepare a batch of dependency-ready tickets, use the [campaign guide](../docs/agents/workspace.md#local-campaigns). Compare the returned paths with active assignments before dispatch. The relay prepares evidence only. Register each worker separately, verify each handoff and rerun the affected checks after integration.

### Review snapshots

Pin the base and candidate for review. Hold writes or use an isolated checkout during verification. Save `pnpm agent:context snapshot --files <paths...>` as JSON in the session. Run `pnpm agent:context verify --snapshot <file>` in the intended checkout before dispatch and reuse. File hashes cover only declared paths. Reassess authorization separately when decisions or ledgers change.

Keep the standards and spec reports independent. Record each finding's ID, reproducer, regression coverage, disposition and candidate SHA. After repairs, rerun affected checks and review changed inputs. Retain earlier results against their original candidate.

### Skill evaluation evidence

Keep baseline and follow-up commands, inputs, source hashes, results and exclusions in separate session subfolders. For mutation experiments use the [mutation-testing skill](../.agents/skills/mutation-testing/SKILL.md).

## Context refresh

Change the smallest relevant page. For edits that preserve headings use the [context updater](../docs/agents/context-maintenance.md). For structural changes edit Markdown directly. Run `node scripts/ci/check-context.mjs` and inspect the diff. Keep lengthy evidence in the owning spec or test report.
