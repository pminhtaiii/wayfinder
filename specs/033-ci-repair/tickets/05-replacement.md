# 05: Verify a replacement on main

**What to build:** Publish the integrated repairs with the original contributor workflow and inspect hosted CI.

**Blocked by:** 01, 02, 03, 04

**Status:** pending-dependencies

- [ ] The new PR targets main and contains the original workflow commit. Close #391 only when superseded.
- [ ] Verify every applicable job for the latest head and leave the PR unmerged for review.

## Ownership and verification

Coordinator owns specs/033-ci-repair and PR lifecycle · gh pr checks and GitHub Actions run jobs. See [decisions](../contracts/decisions.md).
