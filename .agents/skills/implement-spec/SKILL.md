---
name: implement-spec
description: Implement an approved repository spec and its ticket graph on one integration branch.
disable-model-invocation: true
metadata:
  source: https://github.com/mattpocock/skills/tree/3e16bfae/skills/engineering/implement-spec
  upstream-commit: 3e16bfae
  upstream-blob: df8aaa393c2e704f10fddff348fb4699d3d31887
  local-adaptation: repository-ticket-frontier-and-contributor-gates
---

# Implement Spec

Implement the result of `/to-spec` and `/to-tickets`: repository files are authoritative, and the feature branch is the **integration branch**. Each ticket's **Status** is its task-status ledger. Features 001–030 retain `build-spec` and their Spec Kit artifacts.

The tickets form a **task graph**, with a **frontier** of unstarted tickets whose blockers are all `done`. Readiness does not authorize implementation: the feature's `contracts/decisions.md` and the user's scope separately release work.

Delegate implementation through the [coordination workflow](../../../context/workflow.md#agent-coordination). Give workers the approved sources, owned paths and verification commands. Keep acceptance criteria under coordinator control.

## 1. Resolve the feature and integration branch

Confirm the [approved plan](../../../context/planning.md#planning-review) covers the selected scope. Reuse the recorded decision and review evidence when resuming. A ticket status update alone does not reopen planning. If scope or acceptance criteria changed, return only the affected decisions to planning.

Read `AGENTS.md`, the [planning workflow](../../../context/planning.md), the selected spec and its ticket ledger. Confirm authorization against the user's scope and any decisions in `contracts/decisions.md`. Preserve the current feature branch and uncommitted work. Use a factory manifest only for an assignment designated as factory-managed.

## 2. Compute the frontier

Use `validateTicketLedger` from `scripts/agents/planning-ticket-ledger.mjs`, passing the absolute feature directory. Inspect `status`, `p0` and `readyFrontier`. A failed report blocks dispatch; repair malformed input through its owner rather than guessing dependencies. For a CLI report and a selected ticket's source brief, run:

```powershell
node scripts/agents/agent-context.mjs assignment --ticket specs/<feature>/tickets/NN-slug.md
```

`task --ticket <path>` retrieves the same source context. Legacy `task --tasks <tasks.md> --task T017` remains available for Spec Kit features. These commands report dependency readiness without granting authorization or changing Status.

Intersect the validator's `readyFrontier` with released scope and ownership availability. The validator excludes `in-progress` and `done` tickets; resume an existing assignment through the lifecycle rather than dispatching a duplicate. Promote an eligible `pending-dependencies` ticket to `ready-for-agent` only after confirming its blockers and other prerequisites. Recompute the frontier after every accepted integration.

## 3. Dispatch one fresh implementer per ticket

Reserve capacity and spawn a separate [merger agent](../../../docs/agents/task-verification.md#merger-integration-and-verification) for every implementation batch before dispatch. Include coordinator-authored work in the merger's scope.

Reserve, create and bind each worktree through the [workspace guide](../../../docs/agents/workspace.md). Honor its freshness and exact creation-base checks, and the registered integration ref. When the required creation base differs from the integration tip, establish the integration ancestry through the documented lifecycle before edits; report a conflict in prerequisites instead of resetting another checkout. Run `edit-ready` before implementation where required.

Generate the source brief with `agent-context.mjs assignment --ticket`. Complete it using this worker brief pattern before dispatch:

- **Identity** includes the ticket file, spec, applicable decisions, integration branch, worker checkout and recorded creation base. Include an existing issue URL only when relevant.
- **Scope:** approved ticket criteria, exact owned paths including generated outputs, known prerequisites and explicit exclusions for parallel workers.
- **Read first:** ticket, spec's Implementation and Testing Decisions, decisions, code standard and relevant source pointers. Use `tdd` at the agreed public seam: red before green, one vertical slice at a time.
- **Verification:** exact focused commands, required checks and evidence tier. Preserve acceptance criteria; report scope gaps to the coordinator.
- **Handoff:** merge the integration branch tip into the ticket branch before reporting; commit locally and return head SHA, base, criteria evidence, command exits, changed paths and handoff file. Workers have no remote authority.

Capture declared sources with `agent-context.mjs snapshot --files ...` and verify them before reuse. Mark the assigned ticket in progress. Keep ownership until integration.

## 4. Integrate and verify

Verify the recorded base, source snapshot and worker handoff. Integrate changes one at a time and send the combined result to the batch merger. Require the merger's passing verdict for the applicable criteria before marking a ticket done. Recompute the frontier and keep unfinished tickets open. Require a verdict on the final combined candidate before branch review.

## 5. Review the integrated branch and record the local handoff

Run the [integrated review](../../../context/workflow.md#integrated-review) once for all selected tickets after combined verification. Supply the recorded base, spec, decisions and ticket paths to [code-review](../code-review/SKILL.md). Keep unresolved findings visible and reopen affected tickets if their acceptance evidence no longer holds.

Update relevant context and complete the [local handoff](../../../context/workflow.md#local-handoff). Use `active-task.mjs finish` for completed registered coordinator work. GitHub issue updates and PR publication are separate actions that require a user request.

## 6. Publish the PR when requested

If the user asked for a PR, continue directly from local handoff to [publication](../../../context/workflow.md#optional-publication). List the [applicable CI jobs](../../../context/testing.md#contributor-workflow-checks) beside focused local results. Run preflight, use the [CI-first draft command](../../../docs/agents/pr-workflow.md#publish-a-draft) against `main` and verify the live base and head SHA. Return the PR link with the current checks and blockers. Otherwise, finish locally.
