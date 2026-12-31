---
name: verify-task
description: Verify assigned work and its integrated behavior against approved acceptance criteria.
---

# Verify a task

Exercise the assigned criteria and report reproducible evidence. Follow the [verification contract](../../../docs/agents/task-verification.md).

## Bind the scope

Use the supplied task brief and source references. Reuse context only when its declared sources still match; inspect missing or changed passages rather than rereading unrelated documents. Honor repository-required reads. For approved features, resolve the relevant spec, plan, task and decision-record requirements; task excerpts alone may omit acceptance criteria. For maintenance, use the approved brief.

For integrated acceptance, freeze a clean committed candidate in an isolated checkout or stop concurrent writes until verification ends. Keep dispatched inputs and evidence immutable; a repair produces a new candidate. Record candidate HEAD and dirty paths. Pin the governing acceptance sources and affected implementation/test files with `node scripts/agents/agent-context.mjs snapshot --files` and save its JSON in the registered session. Run `node scripts/agents/agent-context.mjs verify --snapshot` before relying on that snapshot and before handoff. Both require path arguments; use `--help` for syntax. Verification reports HEAD drift separately: evaluate it explicitly, and rerun affected checks when candidate inputs change.

Keep governing criteria, expected outputs, required fixtures and evaluation oracles unchanged. Report contradictions or missing prerequisites to the coordinator. Add coverage within assigned ownership; changing the judging materials requires separate factory authorization.

## Exercise the behavior

Map each applicable criterion to an observable expected result from its acceptance source, then select a runnable check. Take commands from the relevant quickstart, testing guidance, package scripts or harness. The coordinator checks the integrated behavior against those expectations and challenges plausible wrong outcomes; replaying worker tests alone is insufficient. Record unmapped criteria as gaps. Before dispatch, classify achievable, other-owner and external-prerequisite criteria with the coordinator; partial implementation or publication does not close the task.

- **Launch:** prepare the documented build/profile in isolated task state; confirm the entry point is usable. A library check may need no persistent process.
- **Doctor:** confirm candidate, dependencies and required profile. Missing setup is a blocker, not a product failure or permission to fabricate a replacement.
- **Drive:** run the actual CLI, library boundary or authorized evaluation route named by the criterion. Check outputs and persisted effects; for refusals, check absence of forbidden effects. Unit formatting tests do not establish CLI behavior. Mock runs establish only their exercised mock behavior; real/restart claims need corresponding execution evidence. Respect existing real-execution and provider gates.
- **Compiled boundary:** for changed CLI, generated-module or subprocess tests, select the focused source check and freshly built emitted counterpart from [testing guidance](../../../context/testing.md). Exact-head CI may supply the emitted result; pending evidence leaves the criterion incomplete.
- **Evidence:** retain exact commands, exit statuses, relevant output, expected-versus-observed results and artifact paths under the registered `.agent-work/` session. Reuse prior results only when candidate inputs and environment remain applicable. Build success alone establishes no behavioral acceptance.
- **Cleanup:** release only resources created by this run. Retain evidence and confirm it survives cleanup.

Report concrete failures to the coordinator for repair and recheck the corrected candidate. Keep missing evidence open. Follow [timeout guidance](../../../docs/agents/verification-evidence.md#local-timeout-escalation) for inconclusive runs.

## Handoff

Record check results and any missing evidence. For factory-managed assignments follow the specific manifest and handoff requirements.

Return a compact table: `criterion/source | check | expected/observed | PASS/FAIL/BLOCKED/NOT-RUN | evidence`. Include candidate identity, snapshot path, evidence tier, overall verdict and next action. A required criterion without passing applicable evidence leaves verification incomplete. Separate task-scoped success from full-feature acceptance.

Workers return evidence to the coordinator. For every implementation batch, a separate [merger agent](../../../docs/agents/task-verification.md#merger-integration-and-verification) independently verifies the integrated result, including coordinator-authored changes. The coordinator retains the verdict and reports outstanding failures.
