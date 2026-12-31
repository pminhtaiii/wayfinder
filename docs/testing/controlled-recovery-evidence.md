# Recovery evidence for #400

The [acceptance matrix](../../specs/030-fulfillment-recovery-acceptance/acceptance-matrix.md) defines the recovery checks. Run the same controlled runner as [payment verification](controlled-payment-evidence.md). No live or sandbox traffic is required.

| Variants | Assertions required after restart or replay |
| --- | --- |
| A03 and A04 | Distinguish a lost response with a ledger order from a lost request without an order. Keep both pending until the application obtains authoritative evidence. Zero, ambiguous or unlinked matches never permit a repeat creation. |
| A05 through A08 | Inspect capture, cancellation, release and refund independently. An uncertain capture retains the order. Expiry never establishes supplier absence. |
| A09 through A12 and A21 | Repeat verified events, restart against preserved storage, expire the real database lease and release an old response. Inspect one effective order and capture, immutable evidence and the current fence. |
| A13 through A15 and A18 | Check the escalation clock, continued polling, audit trail, role restrictions, cross-run denial and cleanup. |

The [controlled fulfillment job for #425](https://github.com/pminhtaiii/wayfinder/actions/runs/52716790956) passed the database and browser lanes together at `da283a6d`. A03 covers both lost-response outcomes. A10 separately exercises a restart. See the [ticket ledger](../../specs/032-e2e-quality/README.md) for scope and outstanding release checks.
