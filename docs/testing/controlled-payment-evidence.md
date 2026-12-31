# Payment evidence for #399

Use the [Feature 030 matrix](../../specs/030-fulfillment-recovery-acceptance/acceptance-matrix.md) and the single controlled command `node scripts/ci/run-fulfillment-acceptance.mjs`. The runner rejects missing suites before it allocates storage. The [browser inventory](../../scripts/ci/fulfillment-evidence.mjs) lists the required variants.

| Question | Required evidence | Current limit |
| --- | --- | --- |
| Did one authorization fund one booking? | A01 must match the owner, itinerary, confirmed supplier order, separate supplier Balance payment and captured customer amount across the UI, durable journal and both providers. | [PR #425 passed the controlled browser and database lanes](https://github.com/pminhtaiii/wayfinder/actions/runs/52716790956). This covers simulators only. |
| What happened after a refusal? | A02 and A21.declined must show no capture, no order after a decline and a truthful failure state. | An unavailable provider is an inconclusive result. |
| What happens during refresh and duplicate submission? | A09 and A21 must retain the same operation across keys and reload. Inspect each provider ledger for effective writes and the database for distinct attempts. | The form status tests cover the pending projection. They cannot establish provider counts. |

T031 and T032 remain the owners of the database and browser assertions. The release gate must also reject a false confirmation and duplicate capture in separate disposable source copies. No mutation result is recorded until the unchanged baseline and restored copy both pass.

## Controlled verification

Run `node --test tests/ci/fulfillment-discovery.test.mjs` to compare the browser inventory with the manifest. Then follow the [controlled quickstart](../../specs/030-fulfillment-recovery-acceptance/quickstart.md) for execution. Keep all external effects disabled.

The A01 case checks a customer authorization of EUR 999.00 against a fresh supplier balance of EUR 987.65. The simulator counts capture requests separately from effective charges, so a rejected duplicate remains visible.

For #404, start with a passing controlled run. Use two independent disposable copies of that candidate and rebuild each copy before running the same command.

| Deliberate change | Required failure |
| --- | --- |
| Show confirmation in the payment form while the supplier response is held | A01 must fail the pending-state assertion before release or after reload. |
| Dispatch an extra capture request for the same authorized intent through the controlled Stripe adapter | A01 must fail the single capture request assertion even if the simulator rejects the second request. |

Check that the intended assertion failed in each copy. A setup failure proves neither defect. Discard the copies, rebuild the unchanged candidate and verify a clean run with complete teardown before recording either result.
