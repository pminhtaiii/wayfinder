# 02: Worker and issue handoffs

**What to build:** Old branch state cannot start a worker, prepare a successor or close a paired issue.

**Blocked by:** 01

**Status:** in-progress

- [ ] Fresh main reservations, verified merged main PRs and valid issue bindings succeed. Stale or mismatched pins fail before dispatch.
- [ ] Exercise status, watch, prepare-next, completion and follow-up with non-main records. Refuse without writes, closure or relabeling and explain how to start fresh.
- [ ] Retain prior records and main-based identity checks. No historical binding grants an alternate base.

## Ownership and verification

Use [inventory rows for 02](../plan.md#branch-inventory) and corresponding tests/agents suites listed below. Follow the [scope decisions](../contracts/decisions.md).

```powershell
node --test tests/agents/active-task-binding.test.mjs tests/agents/pr-workflow-preflight.test.mjs tests/agents/contributor-prepare.test.mjs tests/agents/complete-paired-issues.test.mjs tests/agents/paired-issue-followup.test.mjs tests/agents/paired-issues.test.mjs
```

## Local handoff

Removed non-main reservation, preparation, observation and issue-completion exceptions. Added refusal cases for retained state. Behavioral checks are pending. Keep acceptance open until the listed checks run.
