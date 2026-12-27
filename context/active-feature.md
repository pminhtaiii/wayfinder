# Feature 030 · Fulfillment recovery

The last recorded checkpoint covers setup and the Phase 2 foundation, including the durable journal and controlled test harness. Production recovery remains disabled at this checkpoint. The harness provides no evidence of a live purchase or supplier reconciliation.

When authorized to resume, inspect the [verification record](../specs/030-fulfillment-recovery-acceptance/verification-phase2.md) and [plan](../specs/030-fulfillment-recovery-acceptance/plan.md). Derive the next candidate from the [ledger](../specs/030-fulfillment-recovery-acceptance/tasks.md).

```powershell
pnpm agent:context handoff --tasks specs/030-fulfillment-recovery-acceptance/tasks.md
```

Keep shared worker state in [active tasks](active_task.md). Maintenance and test improvements do not change acceptance status.
