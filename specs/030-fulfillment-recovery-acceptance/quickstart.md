# Quickstart: fulfillment recovery acceptance

This document describes the remaining Feature 030 customer payment/recovery acceptance flow and live-sandbox gates. Phase 1 setup and Phase 2 tasks T003–T016 are implemented; scoped test evidence, integration failures, and limits are recorded in [Phase 2 verification](verification-phase2.md). T016 verifies real Next/Nest service health and owned startup/teardown, not customer checkout or recovery. Customer payment, reconciliation and operator flows are under verification. Keep the production recovery flag disabled until the required evidence passes.

Read [acceptance matrix](acceptance-matrix.md), [harness contract](contracts/controlled-test-harness.md), [provider operations](contracts/provider-operations.md) and [data model](data-model.md).

## Existing commands and limitations

Use PowerShell and the repository's installed tools. These commands already exist; they do not prove recovery acceptance. Start PowerShell in your repository root, initialize $repositoryRoot once, and reuse it for the later snippets in the same session:

~~~powershell
$repositoryRoot = (Get-Location).Path
Set-Location -LiteralPath $repositoryRoot
pnpm --filter @api/backend run test:unit
pnpm --filter @api/backend run test:integration
pnpm --filter @web/frontend run test:unit
pnpm --filter @web/frontend run test:route-contracts
pnpm --filter @web/frontend run test:system
~~~

Backend integration requires the configured isolated PostgreSQL/Redis environment and migration prerequisites; consult context/testing.md. Existing web test:system invokes the T093 chat real-flow runner, not a fulfillment recovery suite. Existing ancillary configuration starts only Next.js and is insufficient. The controlled job runs separately in .github/workflows/end-to-end.yml. Do not repair or replace pnpm as part of this feature; direct installed CLI invocation is available when needed.

Before applying migrations, create and positively identify a disposable run database/schema and set DATABASE_URL to it. Never run migrate/reset against the development or production database. Existing migration command, after that prerequisite:

~~~powershell
pnpm --filter @api/backend exec prisma migrate deploy
~~~

Use the isolated migration fixtures to check preservation of legacy rows. Credentials must be supplied by an isolated runner configuration; never dump .env or environment objects.

## Controlled customer payment and recovery run

Run from the repository root with Docker available. The dedicated configuration includes the main customer spec and the nested recovery and provider variants. The startup smoke configuration alone cannot exercise them.

~~~powershell
Set-Location -LiteralPath $repositoryRoot
pnpm build:shared
pnpm --filter @api/backend exec prisma generate
pnpm --filter @api/backend build
pnpm --filter @web/frontend build
node scripts/ci/run-fulfillment-acceptance.mjs
~~~

The Phase 2 launcher owns startup and cleanup of the real Next/Nest processes, allocated database schema and Redis namespace, and provider simulators; it checks service readiness and target isolation before navigation. The remaining customer-flow cases must enable recovery only inside the disposable run, use generated run secrets, keep application provider credentials away from driver routes, and retain the guarded egress boundary.

1. Allocate run-scoped database, Redis, provider ledgers, scheduler and generated customer/operations identities. Apply additive migrations; initialize a controlled offer with authoritative supplier balance price distinct from traveler payment.
2. Register the scenario through the protected driver protocol, then sign in through actual customer authentication. Search, select, fill passengers, choose ancillaries, review and pay through the wired payment UI.
3. Assert browser status and real persisted booking/payment/operation/attempt/evidence facts; inspect independent provider ledgers using the driver credential only.
4. Explicitly release signed provider events to real ingress. Exercise duplicate and out-of-order delivery, lost responses, held calls, restart and operator races with barriers.
5. Advance clock/due jobs to 15 minutes and actual authorization safeguards, assert active queue and continued reconciliation, then release valid late evidence and assert auto-resolution with retained history.
6. Always teardown owned namespaces/processes/events/jobs, including failed tests; fail on leaks. Upload redacted diagnostics only.

No wall-clock sleep is needed except separately tagged actual transport-timeout checks and bounded short PostgreSQL lease-expiry checks. The suite must cover every C row in the matrix and fail if mandatory cases are absent or services unhealthy.

## Planned live sandbox contract run

Keep a separate manual/nightly entry point, small bounded scenario count and explicit credential prerequisites. Before any side effect verify Stripe test-mode keys, supplier test account/environment, permitted balance/test booking support and documented API capabilities. Abort on production keys, real-money mode, unsupported account permissions or ambiguous environment identity. Do not infer cancellation, lookup uniqueness or create idempotency from the simulator.

Verify authentic payment authorization/retrieve/capture behavior, supplier authoritative fields/order retrieval and supported cancellation, plus signed webhook ingress. Use stable test records, bounded maximum order/payment counts and finally cleanup. Record created resource IDs securely for follow-up; unresolved cleanup fails the run and preserves evidence rather than promising that cancellation succeeded. Never release/refund/cancel without validated evidence.

Missing credentials mark this separate suite skipped with reason. Deterministic CI remains mandatory and sandbox-skipped must never be reported as sandbox-passed. Exploratory browser agents can provide non-authoritative QA observations; they cannot move money, create orders or resolve production cases.


## Planned lane partition and clock rules

PLANNED apps/api/test/jest-fulfillment-sandbox.json selects only fulfillment-provider-contract.e2e-spec.ts. Generic apps/api/jest-integration.json excludes that file. The production guard executes before any effect; missing credentials report the separate run skipped.

apps/api/test/jest-fulfillment-timeout.json selects fulfillment-provider-timeout.e2e-spec.ts and excludes it from ordinary integration discovery. Configure testTimeout >=180000 ms and matching runner/service budget. A20 exercises the actual >=130-second threshold and is required by feature CI; existing 30-second defaults do not suffice.

Planned direct commands after those files exist:
~~~powershell
Set-Location -LiteralPath (Join-Path $repositoryRoot 'apps\api')
node node_modules\jest\bin\jest.js --config=test\jest-fulfillment-sandbox.json --runInBand
node node_modules\jest\bin\jest.js --config=test\jest-fulfillment-timeout.json --runInBand
~~~

App-directory actions.spec.ts runs through existing web test:route-contracts, not test:unit. Wire that lane into changed-web gates.

Virtual time advances due jobs/escalation only. A11 uses a short configurable lease and actual PostgreSQL-time expiry with barriers; never substitute app-time lease predicates.

Run `node --test tests/ci/fulfillment-discovery.test.mjs tests/ci/fulfillment-clock.test.mjs` to check the 56 required names and the isolated recovery clock without Docker. Discovery checks inventory only.

With Docker Desktop running in Linux container mode, run `node scripts/ci/run-fulfillment-acceptance.mjs` after building the API and web application. The `e2e-fulfillment` job in `.github/workflows/end-to-end.yml` uses this runner for disposable storage, integration checks, A20 and controlled browser evidence. Missing, skipped, repeated or failed variants and incomplete cleanup block acceptance. The independent provider sandbox lane remains outstanding.
