# 05: Exercise isolated fulfillment workers locally

**What to build:** Run a selected partition in its own controlled environment while keeping the default serial command.

**Blocked by:** 03

**Status:** pending-dependencies

[Stories 5](../spec.md) · [Decisions and prerequisites](../contracts/decisions.md) · [Verification protocol](../plan.md)

Owned paths include scripts/ci/fulfillment-worker.mjs, scripts/ci/run-fulfillment-acceptance.mjs and scripts/ci/playwright.fulfillment-acceptance.config.cjs and the new test below.

- [ ] After protected approval, compare node scripts/ci/run-fulfillment-acceptance.mjs with the new worker CLI at width two. Demonstrate simultaneous disjoint browser subsets and separate lifecycle, reconciliation and timeout execution with full evidence parity.
- [ ] Interrupt one worker mid-case. Verify peer state remains intact, owned resources disappear, outbound providers remain blocked and incomplete evidence fails. Reject unsupported widths.

Verify with `node --test tests/ci/037-workers.test.mjs` and the applicable checks in the plan. Save the observed results for both acceptance criteria.
