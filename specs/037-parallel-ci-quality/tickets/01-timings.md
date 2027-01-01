# 01: Measure the cost of a green PR

**What to build:** Produce a read-only comparison from exported Actions job metadata.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

[Stories 1](../spec.md) · [Decisions and prerequisites](../contracts/decisions.md) · [Verification protocol](../plan.md)

Owned paths include scripts/ci/pr-timings.mjs and the new test below.

- [ ] Reconstruct PR 445 fulfillment duration within one second from timestamps. Overlapping jobs count once for elapsed time and separately for compute.
- [ ] Cover retries, cancellation, queue delay, mixed commits and incomplete samples per plan. Emit sanitized metrics and a pass, hold or insufficient-data decision.

Verify with `node --test tests/ci/037-timings.test.mjs` and the applicable checks in the plan. Save the observed results for both acceptance criteria.
