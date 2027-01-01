# 09: Expose scheduled coverage and enforce inventory

**What to build:** Fail contributor checks for unexplained omissions and show maintainers a scheduled full regression report.

**Blocked by:** 02, 04, 06

**Status:** pending-dependencies

[Stories 2, 9](../spec.md) · [Decisions and prerequisites](../contracts/decisions.md) · [Verification protocol](../plan.md)

Owned paths include .github/workflows/ci-regression.yml, .github/workflows/contributor-checks.yml and scripts/ci/test-inventory.json and the new test below.

- [ ] Recollect after 04 and 06. Include full browser regression, API performance selection and all previously unmapped suites or explicit time-limited dispositions. Demonstrate a new orphan or expired exception fails on PR.
- [ ] Exercise scheduled and manual fixtures with controlled providers. A broken performance command fails the scheduled result. Show per-suite duration and outcome without changing required PR coverage or enabling external effects.

Verify with `node --test tests/ci/037-regression.test.mjs` and the applicable checks in the plan. Save the observed results for both acceptance criteria.
