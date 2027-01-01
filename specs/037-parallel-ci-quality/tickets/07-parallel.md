# 07: Offer bounded parallel E2E with one verdict

**What to build:** Provide an opt-in manual comparison on a pinned commit while keeping PRs serial by default.

**Blocked by:** 05, 06

**Status:** pending-dependencies

[Stories 4, 5, 6, 8](../spec.md) · [Decisions and prerequisites](../contracts/decisions.md) · [Verification protocol](../plan.md)

Owned paths include .github/workflows/end-to-end.yml and scripts/ci/e2e-verdict.mjs and the new test below.

- [ ] Run independent API lanes alongside browser partitions with at most four concurrent fulfillment workers total. Preserve existing build isolation checks, protected policy and all required names including e2e-fulfillment. Run the journey checks from 06 on relevant PRs.
- [ ] Exercise relevant, irrelevant, manual, policy failure, missing worker, full rerun and cancellation fixtures. Always evaluate all selected outcomes. Cancel only obsolete PR runs grouped by PR number. No cross-cancellation with manual comparisons.

Verify with `node --test tests/ci/037-parallel.test.mjs` and the applicable checks in the plan. Save the observed results for both acceptance criteria.
