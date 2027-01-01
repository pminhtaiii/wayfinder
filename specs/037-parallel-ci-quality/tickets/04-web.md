# 04: Run omitted web tests on relevant PRs

**What to build:** Run the missing Node unit selection under the existing web gate.

**Blocked by:** 02

**Status:** pending-dependencies

[Stories 3](../spec.md) · [Decisions and prerequisites](../contracts/decisions.md) · [Verification protocol](../plan.md)

Owned paths include apps/web/package.json and .github/workflows/runtime-checks.yml and the new test below.

- [ ] Show auth-session and chatStream collected and executed. A synthetic failure fails the web gate and ci-status. Unrelated changes retain existing skip rules.
- [ ] Reconcile compatibility and route selections against the inventory. Preserve all prior assertions and avoid repeat execution within the new selection. Verify with pnpm --filter @web/frontend test:unit.

Verify with `node --test tests/ci/037-web.test.mjs` and the applicable checks in the plan. Save the observed results for both acceptance criteria.
