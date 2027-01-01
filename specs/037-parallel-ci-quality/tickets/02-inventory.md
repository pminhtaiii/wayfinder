# 02: Find tests outside the pipeline

**What to build:** Give reviewers a report of discovered files, test IDs, invoking commands and event coverage.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

[Stories 2](../spec.md) · [Decisions and prerequisites](../contracts/decisions.md) · [Verification protocol](../plan.md)

Owned paths include scripts/ci/test-inventory.mjs and scripts/ci/test-inventory.json and the new test below.

- [ ] Compare independent source discovery with Jest, pytest, Node and Playwright collection including custom pipeline entries. Account for protected fulfillment exclusions via actual alternate commands.
- [ ] Flag an orphan, empty selector, unapproved overlap and unexpected skip in fixtures. Classify intentional overlap and named exceptions with owner, reason and expiry. Report existing gaps without silently grandfathering them.

Verify with `node --test tests/ci/037-inventory.test.mjs` and the applicable checks in the plan. Save the observed results for both acceptance criteria.
