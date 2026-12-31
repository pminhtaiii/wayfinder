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

## Supplemental API evidence

On `3531fdc7`, the focused Jest case "keeps a timed out confirmation running once and replays only the completed result" in [payment-compensation.spec.ts](../../api/src/payment-fulfillment/payment-compensation.spec.ts) passed before and after both isolated faults. Returning CONFIRMED at the saga timeout failed the PENDING assertion. Calling the capture gateway twice in confirmation/capture.ts failed the count assertion with two calls instead of one. These checks use mocked gateways. A01 still requires the browser and simulator evidence above.
