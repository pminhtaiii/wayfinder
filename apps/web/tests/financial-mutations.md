# Check that A01 detects payment regressions

Use this procedure for [#404](https://github.com/pminhtaiii/wayfinder/issues/404). The assertions live in [the customer fixture](fixtures/fulfillment-customer.ts). Keep the fixture, manifest, network guard and runner unchanged. Never use external providers.

## Start and finish on clean source

Use a disposable checkout with Docker and Chrome. Install with the pinned pnpm version and run the same preparation as the [fulfillment job](../../../.github/workflows/end-to-end.yml).

```powershell
pnpm install --frozen-lockfile
pnpm build:shared
pnpm --filter @api/backend exec prisma generate
node --test tests/ci/e2e-financial-evidence.test.mjs tests/ci/fulfillment-acceptance.contract.test.mjs
pnpm --filter @api/backend build
pnpm --filter @web/frontend build
node scripts/ci/run-fulfillment-acceptance.mjs
```

Record the commit, exit status, completed variant count and teardown result. The omission test removes each required variant in turn. A passing clean run must include the browser, database and timeout checks.

## Change one behavior per disposable copy

1. In [PaymentFormClient](../components/checkout/PaymentFormClient.tsx), leave the submitting state unchanged. Render the confirmation message for the pending state on reload while the supplier response is held. A01 must fail because it expects the waiting message before the response is released.
2. In a separate copy, use [StripeService](../../api/src/common/stripe.service.ts) to dispatch capture twice for the same authorized intent. Preserve the first result even if the simulator rejects the second request. A01 must see two capture requests where it expects one. Effective charges can still equal one.

Rebuild each changed application before exercising A01. Check the exact failed assertion. A build failure, timeout, unrelated failure or failed teardown is inconclusive. Retain only redacted diagnostics locally. Discard the mutated builds and repeat the clean procedure on the original source before accepting the [release evidence](../../../specs/032-e2e-quality/README.md).

## Observed results for #404

The source came from `3531fdc7`. Each fault ran in its own archive with the affected application rebuilt. Focused runs selected only A01.confirmed with one worker and no retries, using the controlled runner's disposable storage and network guard. They did not produce a full release manifest.

| Run | Result in fulfillment-customer.ts |
| --- | --- |
| Clean baseline | One case passed, exit 0. |
| Premature confirmation | Line 304 failed after reload while the supplier response was held. The status showed “Booking confirmed. Payment received.” instead of the waiting message. Exit 1. |
| Duplicate capture | Line 319 expected one capture request and saw two. The preceding check on effective side effects passed. Exit 1. |
| Original clean build after both faults | One case passed, exit 0. |

After restoration, the Git blob IDs of the payment form, Stripe service, customer fixture and runner matched the clean checkout in both copies. The [full controlled job on the unmodified application](https://github.com/pminhtaiii/wayfinder/actions/runs/52937190177) passed independently on PR #435 at `1d54d85e`. The job rebuilds both applications and requires complete evidence and teardown.

## Supplemental API evidence

On `3531fdc7`, the focused Jest case "keeps a timed out confirmation running once and replays only the completed result" in [payment-compensation.spec.ts](../../api/src/payment-fulfillment/payment-compensation.spec.ts) passed before and after both isolated faults. Returning CONFIRMED at the saga timeout failed the PENDING assertion. Calling the capture gateway twice in confirmation/capture.ts failed the count assertion with two calls instead of one. These checks use mocked gateways. A01 still requires the browser and simulator evidence above.
