# 01: Main-only PRs and CI

**What to build:** A contributor can open a scoped feature PR directly to main and receives the same decision in local tooling and the CI metadata check.

**Blocked by:** None (can start immediately)

**Status:** in-progress

- [ ] Valid feature metadata passes for main. Refuse every other base, retargeting away from main and promotion from the former integration branch, including same-repository events.
- [ ] Keep metadata checks on edits. Confirm main pushes run both intended workflows and unrelated pushes do not. Retain schedule and security checks where defined.
- [ ] Default SAST to origin/main...HEAD. Preserve explicit comparison inputs and fail visibly on missing refs. Document one feature-to-main route.

## Ownership and verification

Use [inventory rows for 01](../plan.md#branch-inventory), tests/ci/{pr-metadata,ci-workflow.contract}.test.mjs, tests/agents/pr-workflow-conventions.test.mjs and tests/security/sast-runner.test.mjs. Follow the [scope decisions](../contracts/decisions.md).

```powershell
node --test tests/ci/pr-metadata.test.mjs tests/ci/ci-workflow.contract.test.mjs tests/agents/pr-workflow-conventions.test.mjs tests/security/sast-runner.test.mjs
```

## Local handoff

Main-only metadata, push and PR filters, contributor guidance and default SAST comparison implemented. Hosted enforcement remains unverified. Behavioral checks are pending. Keep acceptance open until the listed checks run.
