# 03: Reject incomplete fulfillment runs

**What to build:** Demonstrate an independent partition planner and result verifier against synthetic worker receipts.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

[Stories 4](../spec.md) · [Decisions and prerequisites](../contracts/decisions.md) · [Verification protocol](../plan.md)

Owned paths include scripts/ci/fulfillment-manifest.mjs and the new test below.

- [ ] For widths 1, 2 and 4 prove a stable exact partition and accept shuffled complete results. Preserve all existing financial checks and distinguish API from browser IDs.
- [ ] Exercise every rejection in the decision record, including two workers claiming one ID and a zero-exit worker missing evidence. Serial and combined verdicts agree on equivalent fixtures.

Verify with `node --test tests/ci/037-evidence.test.mjs` and the applicable checks in the plan. Save the observed results for both acceptance criteria.
