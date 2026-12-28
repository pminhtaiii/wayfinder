# 01: Keep payment recovery consistent after timeout

**What to build:** A traveler gets the same safe booking outcome for equivalent payment evidence whether confirmation finishes immediately or continues after a timeout.

**Blocked by:** None (can start immediately)

**Status:** in-progress

[Stories 1–5 and 10](../spec.md#user-stories) · [Decisions and authorization](../contracts/decisions.md)

## Acceptance

- [ ] Check a foreign owner is refused with no booking or gateway mutation. Compare amount and currency with stored Payment data. Replay a completed key and assert the same response and zero repeated side effects.
- [x] Drive a delayed completion past the caller timeout. Observe 202 PENDING before completion, then one ordered checkpoint history and one completion. Resume after a partial failure without repeating an already checkpointed effect.
- [x] Run equivalent definitive failure evidence through both paths. Compare cancellation attempts, void attempts, payment status and events. Verify confirmed, pending and denied supplier responses separately.
- [x] Simulate uncertain capture, late success and ownership loss before effects. Assert no destructive action based solely on uncertainty, no compensation after known success and no further writes by a stale owner. Race a success into the transaction and verify it survives.
- [x] Run the [complete staged checks](../contracts/decisions.md#isolation-and-verification) with the split included. Each implementation file fits 20,000 bytes. Preserve existing tests and hook behavior.

## Ownership and verification

Under `apps/api/src/payment-fulfillment/` own payment-fulfillment.saga.ts, new confirmation/*.ts and new payment-compensation.spec.ts. Keep all other files read-only. Coordinate any expansion first.

Keep the saga responsible for sequencing. Group authorization, supplier confirmation, capture and recovery into cohesive steps. Bring both compensation paths through the same decision while retaining their evidence checks. Use the existing gateway and persistence doubles.

Add independent characterization cases first. Run these checks before and after extraction with external effects disabled. Stop on baseline conflicts with the agreed safeguards.

```powershell
pnpm --filter @api/backend exec jest --config ./jest.config.json --runInBand --runTestsByPath src/payment-fulfillment/payment-fulfillment.saga.spec.ts src/payment-fulfillment/payment-compensation.spec.ts
```

## Local verification

The focused suites passed 87 tests with synthetic data. Immediate refusal works. A separate baseline test delayed a foreign owner lookup until after PENDING. Recovery then called supplier cancellation and hold void once each and committed CANCELLED in one transaction. The split preserves that defect. Before closing, decide whether to require a matching Booking Intent owner before background effects and verify the delayed refusal has zero effects. Foreground capture failure and background failure keep their existing reason codes and treatment of an already voided hold.
