# 05: Booking context and walkthrough

**What to build:** A returning contributor can follow a single documented route from request through verified local handoff.

**Blocked by:** 03, 04

**Status:** in-progress

- [ ] Walk a maintenance request and a new ticket through a disposable checkout. Show ownership, TDD, convergence, context refresh and local handoff without remote actions. Check optional review separately.
- [ ] Show how feature 030 resumes its existing ledger. Preserve app-specific checks, privacy rules and E2E protections. No live supplier or payment calls.
- [ ] Audit active Git selectors for alternate bases, document intentional differences and verify all linked commands, context navigation and skill resolution.

## Ownership and verification

Own AGENTS.md, CLAUDE.md, context/{README,workflow,planning,testing,active_task}.md, context/contract.json, docs/agents/workspace.md and tests/agents/contributor-walkthrough.test.mjs. Reconcile canonical skills with [reference behavior](../plan.md#reference-behavior). Follow the [scope decisions](../contracts/decisions.md).

```powershell
node scripts/ci/check-context.mjs
pnpm test:contributors
```

## Local handoff

Updated the contributor entry points, context contract and campaign guide. Added a disposable checkout walkthrough for maintenance and tickets. Behavioral checks are pending. Keep acceptance open until the listed checks run.
