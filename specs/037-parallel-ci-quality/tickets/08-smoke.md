# 08: Avoid repeating equivalent smoke work

**What to build:** Compare both smoke invocations by SHA, environment, services, flags, triggers, assertions and required status consumers.

**Blocked by:** 04, 07

**Status:** pending-dependencies

[Stories 7](../spec.md) · [Decisions and prerequisites](../contracts/decisions.md) · [Verification protocol](../plan.md)

Owned paths include .github/workflows/runtime-checks.yml, .github/workflows/end-to-end.yml and scripts/ci/smoke-coverage.mjs and the new test below.

- [ ] For proven equivalence share one execution per candidate with both consumers requiring its success. Retain standalone push and manual behavior. If equivalent evidence cannot be safely shared, retain both and document the precise gap.
- [ ] Simulate a failed smoke, stale result and missing upstream run. Neither consumer may infer success from absence. Show before and after job counts.

Verify with `node --test tests/ci/037-smoke.test.mjs` and the applicable checks in the plan. Save the observed results for both acceptance criteria.
