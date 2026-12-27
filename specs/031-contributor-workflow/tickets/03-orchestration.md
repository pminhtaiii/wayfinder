# 03: Orchestration and tools

**What to build:** A coordinator can run a bounded local campaign with the same commands and handoffs as Coding Agent.

**Blocked by:** 02

**Status:** in-progress

- [ ] Record command and behavior comparisons. Demonstrate ready-only dispatch, scoped ownership, pinned inputs, evidence verification and integration in a temporary repository.
- [ ] Reject overlapping ownership and changed evidence. Demonstrate interruption, bounded retry and recovery without duplicate work or bypassing authorization.
- [ ] Use Booking commands and simulated dependencies. Run without access to the sibling repository or network.

## Ownership and verification

Own scripts/agents/campaign-{run,relay,shared}.mjs, tests/agents/campaign*.test.mjs and campaign entries in package.json. Compare factory-state, active-task, agent-context and verification-receipt helpers with the [reference](../plan.md#reference-behavior). Reserve any required helper changes individually. Follow the [scope decisions](../contracts/decisions.md).

```powershell
node --test tests/agents/campaign*.test.mjs tests/agents/factory-state.test.mjs tests/agents/verification-receipt.test.mjs tests/agents/active-task-ownership.test.mjs
```

## Local handoff

Added local campaign preparation, relay, evidence retention and bounded recovery. Worker registration and integration remain coordinator actions. Behavioral checks are pending. Keep acceptance open until the listed checks run.
