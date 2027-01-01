# File size backlog for [issue 434](https://github.com/pminhtaiii/wayfinder/issues/434)

Start with booking readiness. Its existing evaluator and service tests give a narrow way to separate the decision from loading an intent. Take one group at a time under separate authorization. Keep public entry points stable and compare the same cases before and after each extraction.

## Reconcile the inventory

At clean commit `30bddaaeceec6fd560118b17032bb6a2cdbf540d`, run `node scripts/ci/file-size-report.mjs --tracked --json`. This measures the index before this backlog was added. Two runs produced identical bytes. The 1,897 regular paths and sizes matched `git ls-tree -rlz HEAD`.

| Population | Within limit | Removed | Excluded | Warning | Blocker |
| --- | ---: | ---: | ---: | ---: | ---: |
| Original 160 paths at 3531fdc7 | 6 | 0 | 0 | 115 | 39 |
| Additional oversize findings | — | — | — | 22 | 0 |

Join the 160 unique paths in the original issue by exact case-sensitive path. Count absent paths as removed, then separate exclusions, warnings and blockers. The remaining matched paths fit. Check for warnings and blockers outside that set. All 160 originals matched once. Across the whole checkout, 21 context files, 918 implementation files (including documentation), 622 test files and 336 exclusions reconcile to 1,369 quiet, 16 advisory, 137 warning, 39 blocker and 336 excluded entries. All context files fit.

After this snapshot, the backlog added one document and the TypeScript module rule reclassified `apps/web/tests/handoff-cookie.unit.mts` as test code. Both fit. The resulting 1,898 files include 623 tests and 918 implementation or documentation files. Warning and blocker totals are unchanged.

The six that fit now are `apps/api/src/flight-match/flight-match-scorer.service.ts`, `apps/api/src/supplier/search/flight-offer.normalizer.ts`, `context/architecture.md`, `context/code-standards.md`, `context/library-docs.md` and `docs/security/tool-boundary-validation.md`.

The 22 additional warnings are 20 root test files plus `apps/api/src/chat-handoff/chat-handoff.service.spec.ts` and `apps/api/test/flights-match-scoring.e2e-spec.ts`, which lost their edit allowances. Test code and support can grow. Group cases by observable behavior and preserve coverage. Root test data such as JSON snapshots stays excluded. Runner tooling and historical archives remain subject to limits. Never edit protected E2E cases, fixtures or runners without explicit approval.

## Remaining 39 blockers

These are candidates for future work. An unchanged file here does not stop unrelated commits. Use the [test setup](../../context/testing.md) with disposable data and external effects disabled. Commands run from the repository root. For the API table, append the arguments in the last column to `pnpm --dir apps/api exec jest --config jest.config.json --runInBand`. Build shared types and generate the Prisma client first.

### API decisions

| Files | Decision and observable contract | Risk and dependency | Jest arguments |
| --- | --- | --- | --- |
| `apps/api/src/booking-intent/booking-intent.service.ts`<br>`apps/api/src/booking-intent/booking-readiness.service.ts` | Separate readiness evaluation from intent persistence. Preserve missing-field reasons and expiry outcomes. | High. Pin passenger snapshots and the checkout gate first. | `booking-intent.service booking-readiness` |
| `apps/api/src/booking-lifecycle/booking-lifecycle.service.ts`<br>`apps/api/src/booking-lifecycle/booking-recovery.service.ts` | Keep transition eligibility separate from retry scheduling. Replaying an event must leave the same terminal state. | High. Characterize stored states and recovery clocks. | `booking-lifecycle.service booking-recovery.service` |
| `apps/api/src/booking-projection/booking-projection.metrics.ts` | Own metric names and label selection together. Preserve exported series and counts. | Medium. Capture listener and reconciliation events first. | `booking-projection.metrics` |
| `apps/api/src/chat-handoff/chat-handoff.service.ts`<br>`apps/api/src/chat/chat.service.ts` | Separate handoff eligibility from chat persistence. Preserve ownership checks and token consumption on retry. | High. Pin the intent contract and add direct refusal cases for chat before moving it. | `chat-handoff.service chat.module` |
| `apps/api/src/disruption/sync/supplier-sync.service.ts` | Isolate supplier change detection. Repeated input must preserve the same disruption outcome. | High. Use synthetic supplier responses and stable lifecycle states. | `supplier-sync.service` |
| `apps/api/src/cancellation/cancellation.service.ts`<br>`apps/api/src/payment/payment-refund.service.ts` | Keep supplier cancellation confirmation separate from refund eligibility. No duplicate refund or refund before confirmation. | High. Pin cancellation states and refund obligations first. | `cancellation.service payment-refund.service` |
| `apps/api/src/payment/payment.service.ts`<br>`apps/api/src/payment/payment-webhook.service.ts` | Separate payment transitions from event delivery. Duplicate callbacks must leave the same payment outcome. | High. Freeze idempotency keys and webhook ordering cases. | `payment.service payment-webhook.service payment-state-machine` |

**Provider operations.** `apps/api/src/payment-fulfillment/provider-operation.service.ts` owns retry decisions from the operation journal. Preserve the single external effect across retries. High risk. Require a disposable journal database and stub providers. Use the separate journal suite, `pnpm --dir apps/api exec jest --config test/jest-fulfillment-journal.json --runInBand provider-operation.service`.

### Storage and agent

| Files | Decision and observable contract | Risk and dependency | Focused check |
| --- | --- | --- | --- |
| `apps/api/prisma/schema.prisma` | Keep one schema authority. Preserve storage mappings, generated API and migration history. | High. Confirm pinned Prisma support and every schema consumer before considering a split. Require zero migration drift. | `pnpm --dir apps/api exec prisma validate` and `node --test tests/ci/supplier-identifiers-migration.contract.test.mjs` |
| `apps/api/prisma/scripts/backfill-cancellation-refund-obligations.ts` | Separate candidate selection from writes. Repeating a batch must create no duplicate obligations. | High. Depends on the refund model. Use the test harness only. | `pnpm --dir apps/api exec jest --config jest.config.json --runInBand backfill-cancellation-refund-obligations` |
| `apps/agent/src/agent/graph/nodes.py`<br>`apps/agent/src/agent/tools/nestjs_client.py` | Keep graph routing separate from API request mapping. Preserve handoff routes and error outcomes. | High. Pin the chat API and use the Python network guard. | `uv run --package agent pytest apps/agent/tests/test_graph.py apps/agent/tests/test_handoff_nodes.py apps/agent/tests/test_nestjs_client.py` |

### Web

Keep real flows disabled. For the first three rows, append the listed arguments to `pnpm --dir apps/web exec playwright test`. Use the disposable API for suites that exercise authentication. Check narrow and wide layouts manually for style changes.

| Files | Decision and observable contract | Risk and dependency | Playwright arguments |
| --- | --- | --- | --- |
| `apps/web/components/bookings/BookingDetail.tsx` | Separate allowed actions from presentation. Keep the same cancellation and recovery controls. | High. Pin booking states and user permissions. | `--config=tests/playwright.config.ts tests/bookings.spec.ts` |
| `apps/web/components/checkout/AncillarySelectionClient.tsx` | Isolate selection and repricing. Keep totals and restoration of prior selections stable. | High. Use fixture offers and passenger IDs. | `--config=tests/playwright.ancillary.config.ts tests/ancillary-selection-state.spec.ts` |
| `apps/web/components/profile/TravelerProfileForm.tsx`<br>`apps/web/components/profile/TravelerProfilePrototype.tsx` | Share only equivalent field rules. Preserve validation feedback and submitted fields. | Medium. Confirm which prototype routes still have callers. | `--config=tests/playwright.config.ts tests/traveler-profile.spec.ts` |
| `apps/web/app/globals.css` | Separate base styles from component rules. Preserve cascade order, focus states and breakpoints. | Medium. Capture representative pages and current stylesheet order first. | Use the fixture-only command below. |

Run the CSS characterization suite from the repository root in PowerShell. The frontend-only flag skips API startup and the health check. Restore the previous setting so later suites can start their API.

```powershell
$previous = $env:PLAYWRIGHT_FRONTEND_ONLY
try {
  $env:PLAYWRIGHT_FRONTEND_ONLY = 'true'
  pnpm --filter @web/frontend test:characterization
  if ($LASTEXITCODE -ne 0) { throw "Characterization failed with exit code $LASTEXITCODE" }
} finally {
  $env:PLAYWRIGHT_FRONTEND_ONLY = $previous
}
```

### Contributor tooling

| Files | Decision and observable contract | Risk and dependency | Focused check |
| --- | --- | --- | --- |
| `scripts/ci/run-smoke-sanity.mjs` | Separate readiness from teardown. Preserve exit codes and cleanup on failure. | Medium. Use mock services. | `node --test tests/smoke/run-smoke-sanity.unit.test.mjs` |
| `scripts/security/generate-corpus.mjs`<br>`scripts/security/validate-corpus.mjs` | Keep generation separate from acceptance. Preserve fixture identities and validation errors. | Medium. Freeze the fixture format. | `node --test tests/security/corpus-contract.test.mjs` |
| `scripts/security/evaluate-results.mjs` | Separate result interpretation from rendering. Keep finding dispositions and privacy protections stable. | High. Depends on report fixtures. | `node --test tests/security/evaluate-results.test.mjs tests/security/report-privacy.test.mjs` |
| `scripts/security/run-supply-chain.mjs` | Separate orchestration from policy decisions. Preserve failure exits and artifact shape. | High. Use recorded tool outputs. | `node --test tests/security/supply-chain.test.mjs` |
| `scripts/security/run-zap.mjs`<br>`scripts/security/run_dast_replay.py` | Keep runner lifecycle separate from replay formatting. Preserve offline request and result contracts. | High. Use offline fixtures and add direct Python replay characterization before extraction. | `node --test tests/security/zap-runner.test.mjs tests/security/dast-transport.test.mjs` |

### Documentation

For each group, use the command to locate incoming references, then check every destination and fragment before and after moving material.

| Files | Decision and observable contract | Risk and dependency | Reference check |
| --- | --- | --- | --- |
| `CONTEXT.md` | Organize domain terms by responsibility. Keep a single definition and working glossary anchors. | Medium. Map existing links and distinguish this root glossary from the context index. | `git grep -n -F CONTEXT.md -- '*.md'` |
| `docs/adr/research-payment-system-decisions.md`<br>`docs/history/architecture-archive.md` | Preserve decision rationale and dated history. Split by decision or feature with stable indexes. | Medium. Check citations and provenance before moving archived material. | `git grep -n -e research-payment-system-decisions -e architecture-archive -- '*.md'` |
| `docs/runbooks/booking-projection-reconciliation.md`<br>`docs/runbooks/booking-readiness.md`<br>`docs/runbooks/chatbot-handoff.md` | Give each operator task a direct route. Preserve prerequisites, recovery order and rollback steps. | High. Compare with the corresponding API contracts. | `git grep -n -F runbooks/ -- '*.md'` |
| `docs/security/dast-validation.md`<br>`docs/security/guardrail-inventory.md`<br>`docs/security/observability.md`<br>`docs/security/rollout.md` | Separate rollout, monitoring and validation tasks. Keep control owners and stop conditions reachable. | High. Confirm evidence references and policy owners first. | `git grep -n -F docs/security/ -- '*.md'` |
