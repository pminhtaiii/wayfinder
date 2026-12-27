# 02: Keep API examples valid over time

**What to build:** Align trip dates and control the successful handoff clock.

**Blocked by:** None (can start immediately)

**Status:** in-progress

- [ ] All three scoring, parity and gateway suites reach their intended outcomes.
- [ ] The positive handoff passes and expiry remains enforced in negative cases.

## Ownership and verification

apps/api/test/{flights-match-scoring,agent-flight-match-parity,agent-gateway-polish}.e2e-spec.ts and apps/api/src/chat-handoff/chat-handoff.service.spec.ts · API unit and E2E jobs. See [decisions](../contracts/decisions.md).
