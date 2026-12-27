# Task Verification Contract

Use this contract for local implementation, handoff and integration. Keep acceptance criteria under coordinator control.

## Brief and first checkpoint

A worker brief names the approved acceptance sources, exact owned paths, applicable commands, evidence location, and explicitly instructs the worker to use the [verify-task skill](../../.agents/skills/verify-task/SKILL.md) before handoff.

Before dispatch, classify each required criterion as achievable in this batch, dependent on another owner, or externally gated; name its source, owner/dependency and evidence needed. Use the batch report's acceptance passages as pointers, then inspect the governing sources. A scoped implementation may publish while a task remains incomplete. Keep task and full-feature acceptance separate from PR logistics.

Set an early checkpoint in the brief. During the first bounded work pass, the worker reports one runnable relevant check, a proposed scoped edit, or a concrete blocker with its next action. This is a progress checkpoint, not acceptance evidence.

For a blocker, retain the exact failure, reuse prior results only while their inputs and environment remain applicable, and follow [local timeout escalation](verification-evidence.md#local-timeout-escalation) for a timeout without a concrete result; for other blockers try one narrow recovery tied to that failure or the brief's explicit bound. If it persists, report the blocker and next action before any replacement launch. Read sources when they are missing, changed, or needed to assess a criterion; do not impose arbitrary read limits. File-write absence alone does not establish worker liveness; use explicit status or host evidence.

## Criterion evidence and handoff

Use [verify-task](../../.agents/skills/verify-task/SKILL.md) to record expected behavior, observed results, commands, exit codes and applicable checks left unrun. Incomplete evidence keeps the relevant criterion open.

## Merger integration and verification

The coordinator verifies ownership and handoffs, integrates changes one at a time, then reruns affected checks on the combined candidate. Confirm returned outcomes, persisted state and refusal behavior where applicable. Recheck after a repair. A separate merger may verify an explicitly assigned batch using the same acceptance sources. Local work does not require an independent merger or publication receipt.

## Focused mutation evidence

After relevant unmodified focused tests pass, use the [mutation-testing skill](../../.agents/skills/mutation-testing/SKILL.md) for authorized refusal, security, or boundary logic changes and test-quality work. Otherwise, record a brief scope-based reason. Keep the run within approved source and related tests; a whole-repository Stryker run or score threshold is not a completion gate.

Retain the skill's isolated run, exact-assertion kill, restoration, and final-baseline evidence. Mutation results describe scoped test fault detection; they do not change criteria or replace behavioral evidence.
