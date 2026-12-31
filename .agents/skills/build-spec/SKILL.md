---
name: build-spec
description: "Implement and complete an approved local Spec Kit feature from its spec.md, plan.md, and tasks.md. Use for end-to-end feature work driven by the local task graph."
metadata:
  short-description: Build local spec tasks with worker agents
---

# Build a local spec

Legacy for features 001–030. New ticket-based features use `/implement-spec`; retain this workflow for existing Spec Kit features.

Use this skill when the user asks to implement an existing local Spec Kit feature. The source of truth is the feature folder's `spec.md`, `plan.md`, and `tasks.md`. Build the whole authorized feature through implementation and verification on its existing feature branch.

Implementation uses local Spec Kit artifacts. Do not read, create, update, or close GitHub issues or other tracker tickets. The user supplies the approved design as `spec.md`, `plan.md`, and `tasks.md`; execute that design without automatically rerunning planning, brainstorming, plan review, task generation, or a design-approval ceremony. Use planning only when the user requests it or a concrete approved-contract gap blocks safe implementation, and target that gap. If an artifact is missing or materially inconsistent, report the concrete gap and ask a targeted clarification. Keep `tasks.md` as the only task-status ledger; it does not expand authorized scope or bypass the implementation gates in `context/workflow.md`.

## Resolve the feature and gates

1. Consider `$ARGUMENTS` and the user's current instruction. Preserve their scope and any explicit checklist override.
2. If `.specify/extensions.yml` exists, read [references/extension-hooks.md](references/extension-hooks.md) and identify applicable hooks. Defer hook execution until the feature, checklist, and governance gates below pass.
3. From the repository root, run:

   ```powershell
   .\.specify\scripts\powershell\check-prerequisites.ps1 -Json -RequireTasks -IncludeTasks
   ```

   Parse `FEATURE_DIR` and `AVAILABLE_DOCS`. Resolve `FEATURE_DIR` to an absolute path for direct reads and worker briefs. Confirm that `spec.md`, `plan.md`, and `tasks.md` exist. If the user explicitly targets a different feature folder, use the supported `SPECIFY_FEATURE_DIRECTORY` environment override with that absolute path for the prerequisite command; do not invent a command-line flag. The script records the selected folder in `.specify/feature.json`.
4. If `FEATURE_DIR/checklists/` exists, count `- [ ]`, `- [X]`, and `- [x]` lines in every checklist and show a status table. If any item is incomplete, stop before dispatch unless the user has already explicitly said to proceed. Otherwise ask whether to proceed, and wait. A refusal or no answer leaves implementation paused.
5. Read the complete `spec.md`, `plan.md`, and `tasks.md`. If `.specify/memory/constitution.md` exists, read it for governance constraints. Read optional documents listed in `AVAILABLE_DOCS` when a selected task depends on them: `data-model.md`, `contracts/`, `research.md`, and `quickstart.md`. Keep task briefs limited to their relevant sections and contracts. Check `context/active-feature.md` for its feature path; if it names `FEATURE_DIR`, read it for immediate checkpoints and scope constraints, plus only the verification record it points to for current evidence and resume context. Keep `tasks.md` as the sole task-status ledger.
6. Read `AGENTS.md` and apply its implementer guardrails. For code tasks, use the repository's `tdd` skill and the applicable commands in `context/testing.md`. Do not add broad setup or ignore-file changes unless a canonical task requires them. After the prerequisites, checklist, and governance gates pass, execute mandatory `before_implement` hooks and wait for their results before creating task worktrees or dispatching workers.

## Build the task graph

Read task IDs, phase gates, dependencies, file ownership, and generated outputs from the canonical ledger. A task enters the ready frontier when its prerequisites and phase gates have passed. Run independent tasks together in isolated worktrees. Resolve overlapping edits during integration and retest. Reserve each task's source and generated-output paths until the merger accepts it; worker completion alone does not release them. Assign one canonical task ID to each implementation worker. Do not create supplemental task IDs to claim extra files: extend the active assignment with `active-task.mjs update --add-owned-path <path> --reason <why>`. Recompute the frontier after each accepted merge.

Confirm the authorized feature branch and its tip. Reuse that branch as the integration branch. If the intended branch cannot be identified from the user's instruction and checkout, finish read-only analysis and ask for direction before switching branches or creating an integration branch.

For new worktrees follow the [workspace guide](../../../docs/agents/workspace.md). Confirm ownership, the exact creation base and readiness before editing. Preserve user changes. Verify worker handoffs before integrating each change.

Use [Agent Coordination](../../../context/workflow.md#agent-coordination) for the `agent-context.mjs` and `agent-work.mjs` helpers, session reuse, task briefs, worker-state refresh, handoffs, and review snapshots. Run them with Node.js as documented there. The context helper takes repo-relative task and plan paths; keep the absolute feature directory for direct reads and worker briefs, and pass the absolute checkout through its root option.

Use the helper-generated brief. Add only task pointers and contract-specific details: intended scope delta, exact owned paths, acceptance commands, exclusions, and findings. The implementer applies TDD in vertical slices and reports actual commands with exit statuses; the brief links to general repository rules instead of repeating them. A worker never changes task status in `tasks.md`. Keep worker artifacts in their session subfolders and accepted specs, `tasks.md`, and concise verification records at canonical paths.

## Integrate and record work

Before implementation, reserve capacity and spawn a separate [merger agent](../../../docs/agents/task-verification.md#merger-integration-and-verification) for every batch, including coordinator-authored work. The coordinator verifies the creation base, scope and owned files, then integrates one assignment at a time. The merger uses [verify-task](../verify-task/SKILL.md) on the combined result. Mark the original task IDs complete only after the merger passes the applicable criteria. Recompute the ready frontier after each integration and require a passing verdict on the final candidate.

After an initial task failure, send one corrective prompt to the responsible worker. If the same problem persists after that prompt, stop and ask the user for guidance, following `AGENTS.md`. Continue independent ready work only when its prerequisites remain valid. Never mark downstream tasks complete while a prerequisite is unfinished.

## Finish locally

Run [convergence](../speckit-converge/SKILL.md) on the authorized batch. Keep blocked tasks open and report any gaps outside the released scope. Run the [integrated review](../../../context/workflow.md#integrated-review) with the recorded base, spec, plan and selected task IDs. Complete the [local handoff](../../../context/workflow.md#local-handoff) and update verification records. Publication requires separate authorization.
