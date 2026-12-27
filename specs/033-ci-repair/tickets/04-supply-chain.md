# 04: Restore supply-chain evidence

**What to build:** Reconcile prior reviewed dependency fixes with main and surface upstream failures.

**Blocked by:** None (can start immediately)

**Status:** in-progress

- [ ] Strict scanning and the reviewed patch validation remain enabled.
- [ ] Preserve expiry enforcement. A failed producer must remain visible if its artifact is absent.

- [ ] Reuse the previously verified Next 15, Zod 4, bcrypt and lockfile changes. Preserve response handling, session safety and validation errors.

## Ownership and verification

docs/security/dependency-advisories.md, dependency manifests and locks as needed, tests/security, .github/workflows/runtime-checks.yml and tests/ci/ci-workflow.contract.test.mjs · security-supply-chain and ci-status. See [decisions](../contracts/decisions.md).
