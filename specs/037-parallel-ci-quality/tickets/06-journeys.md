# 06: Prove traveler outcomes across replay and refusal

**What to build:** Map search, handoff, checkout, payment, fulfillment, refund, recovery and account isolation to named existing scenarios and add independent tests for uncovered outcomes.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

[Stories 8](../spec.md) · [Decisions and prerequisites](../contracts/decisions.md) · [Verification protocol](../plan.md)

Owned paths include tests/ci/journey-outcomes.mjs, scripts/ci/journey-outcomes.json and new apps/web/tests/system/ci-outcomes.spec.ts and the new test below.

- [ ] For each journey list visible result, durable state and provider effect or justified inapplicability. Demonstrate replay yields one credit, foreign cancellation yields no effect and lost supplier response never creates a second order.
- [ ] Run new cases against local services via node tests/ci/journey-outcomes.mjs. Prove contradictory database or provider evidence fails even with a success screen. If already covered, exercise existing cases and add only independent evidence checks.

Verify with `node --test tests/ci/037-journeys.test.mjs` and the applicable checks in the plan. Save the observed results for both acceptance criteria.
