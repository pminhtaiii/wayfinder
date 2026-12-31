# Critical booking journeys

The [#392 issue](https://github.com/pminhtaiii/wayfinder/issues/392) and its linked tickets define the scope. This ledger records controlled acceptance through [#418](https://github.com/pminhtaiii/wayfinder/pull/418) and [#421–425](https://github.com/pminhtaiii/wayfinder/pull/425). It does not authorize live transactions or production recovery.

| Issues | Accepted behavior | Evidence |
| --- | --- | --- |
| #393–395 | Journey selection, checkout reset and observable completion | [Coverage and teardown](../../docs/testing/e2e-coverage.md) |
| #396, #397, #401, #412 | Profile isolation, trusted fares, renewed consent and refund accounting | [Booking cases](../../apps/web/tests/system/) and the hosted booking step |
| #398, #416, #417 | One handoff winner, session expiry and production cookie handling | Hosted handoff and intake steps |
| #402 | Four deliberate regressions detected | [Original mutation record](../../docs/testing/e2e-mutation-results.md) |
| #399, #413 | Authorization, pending reload, refusal and single capture | [Payment evidence](../../docs/testing/controlled-payment-evidence.md) |
| #400, #414 | Lost responses, replay, reconciliation and restart | [Recovery evidence](../../docs/testing/controlled-recovery-evidence.md) |
| #403, #415 | Journey checks and the controlled fulfillment gate | [Workflow](../../.github/workflows/end-to-end.yml) and [runner](../../scripts/ci/run-fulfillment-acceptance.mjs) |

The [hosted run at da283a6d](https://github.com/pminhtaiii/wayfinder/actions/runs/52716790956) passed all five jobs, including the complete payment and recovery step. The [Feature 030 ledger](../030-fulfillment-recovery-acceptance/tasks.md) retains the separate sandbox requirement in T052. The controlled part of that task supplies #415.

## Release evidence

For #404, the [browser checks](../../apps/web/tests/financial-mutations.md) detected both deliberate faults and passed again on the clean build. The [full controlled run](https://github.com/pminhtaiii/wayfinder/actions/runs/52937190177) passed all five jobs. Require a passing full run on the final revision before closing #392. Repository-wide merge checks remain separate.
