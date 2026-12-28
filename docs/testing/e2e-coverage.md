# Browser coverage at a5bf6915

The original implementation branch had 136 distinct Playwright cases. 36 have a direct workflow selector across all triggers. This historical inventory predates the port to main. It measures selection, including static checks, and says nothing about the pass rate. A PR can select fewer.

## Reproduce the inventory at the original revision

From apps/web, run these discovery commands with the workspace Node and Playwright versions. Compare normalized suite path and full title, ignoring project and line numbers. A case in multiple projects counts once.

```powershell
node scripts/run-playwright.mjs interface --list --reporter=list
node scripts/run-playwright.mjs system --list --reporter=list
$env:T093_REAL_FLOW='true'
node node_modules/@playwright/test/cli.js test --config=tests/playwright.config.ts --list --reporter=list '^(?!.*(flight-match-scoring|system/)).*spec.ts$'
node node_modules/@playwright/test/cli.js test --config=tests/playwright.checkout.config.ts --list --reporter=list
```

| Config under apps/web/tests | Selection at baseline |
| --- | --- |
| playwright.config.ts | 135 in 19 files with T093 enabled, 134 otherwise. The interface wrapper selects characterization/ only and the system wrapper selects chat-t093-real-flow only. |
| playwright.checkout.config.ts | One additional checkout.pipeline.ts case outside standard discovery. |
| playwright.ancillary.config.ts and playwright.state.config.ts | Same test directory and no narrowing testMatch. Filter by intended file. These projects add no distinct scenarios. |
| playwright.fulfillment.config.ts | 17 fulfillment-startup cases already included above. Controlled Stripe client has 2 separate cases outside this selector. |

Exclude flight-match-scoring.spec.ts. It registers Node tests and can print TAP failures during otherwise successful Playwright discovery. Run it with tsx. Next route contracts and API integration tests also belong to separate reports.

## Historical selection and missing evidence

end-to-end.yml uses the base revision of scripts/ci/e2e-policy.mjs on PRs and runs on manual dispatch. App, package, config, protected paths and listed workspace inputs are relevant. runtime-checks repeats characterization. booking-intake.yml selects the three chat files on PRs touching its own workflow, agent, chat directories, chat tests, handoff helpers, Playwright config or shared package. A profile-only edit can miss all 18.

| Journey and owning suite | Positive and refusal checks | First substitution and remaining gap |
| --- | --- | --- |
| Search seam (7) and booking seam (9) | Search presentation, booking feedback and invalid inputs, including source checks | Controlled inputs or source inspection. No trusted offer or durable intent proof. |
| Chat readiness (6), direct stream (3), checkout handoff (9) | Render allowed actions and reject malformed events or unauthorized handoffs | Browser fixtures. No database winner. |
| T093 (1) | Signed search through competing intent submissions, consumed handoff, token privacy | Controlled model, supplier search and Stripe, airport lookup stub. Check other-account replay and reload separately. |
| Checkout pipeline (1) | Reject invalid passenger, consume once, reject replay | Login, guards and service storage replaced. No durable order or payment proof. |
| Profile (12), logout (1), safe return (11), dashboard (20), security boundaries (13) | Profile save and conflicts, navigation and privacy refusals | No direct selector. UI and boundary checks cannot establish persistent owner isolation. |
| Checkout foundation (4), ancillary checkout (1), recovery (1), selection state (6) | Checkout and ancillary state transitions and invalid selections | No direct selector. Verify server repricing, expired offers and tampered totals separately. |
| Bookings (7), disruptions (5) | History and disruption UI | No direct selector. Need owner refusal, stale quote, cancellation and successful-only refund accounting after reload. |
| Fulfillment startup (17), Stripe client (2) | Configuration refusal and controlled Stripe behavior | No direct selector. Require Feature 030 T032 and T042 for confirmed, declined and uncertain financial outcomes. |

## Omission check

The three wrappers yield 16 + 1 + 1. Add 18 intake cases for 36. Deliberately leave out the checkout selector when comparing with the required set. The result drops to 35 and the missing title is **handoff stays server-side until a validated intent succeeds exactly once**. A successful interface job cannot fill that gap. Recompute on selector changes. New system cases require their own controlled configuration and stay outside these historical counts.

## Run the added journeys

`pnpm --filter @web/frontend test:system` runs T093 with the same disposable PostgreSQL and Redis services as the controlled runner below. Discovery with `--list` needs neither service. System execution accepts built-in reporters, project and grep filters, headed mode and zero retries. It rejects alternate configurations and file selectors.

Run from the repository root, one command at a time. The checkout, development server and booking build share apps/web/.next. Install the pinned workspace dependencies, run `pnpm build:shared` and generate the client with `pnpm --filter @api/backend exec prisma generate`. Have Chrome, Docker, PostgreSQL 16 Alpine and Redis 7 Alpine images available. Prepare the locked agent environment and cache tiktoken cl100k_base as in end-to-end.yml before the offline chat runs. Leave ports 3000â€“3003 free. Windows must allow Playwright to stop its own process trees.

```powershell
node --test tests/ci/quality-stack.test.mjs
pnpm --filter @api/backend exec tsx --test test/quality-providers.test.ts
node scripts/ci/run-quality.mjs profile-ownership.spec.ts search-intent.spec.ts cancellation-refund.spec.ts
node scripts/ci/run-quality.mjs chat-t093-real-flow.spec.ts
node scripts/ci/run-quality.mjs chat-replay.spec.ts
node scripts/ci/run-quality.mjs chat-booking-readiness.spec.ts chat-direct-stream.spec.ts chat-checkout-handoff.spec.ts
```

The runner creates fresh loopback containers on Docker-assigned ports, deploys migrations, seeds airports and generates fixture secrets. It uses the repository's Node and Python network guards. It stops only the containers it created and propagates startup, browser and cleanup failures. Each invocation selects a single group of filenames. Keep T093 and replay separate because the T093 evidence endpoint counts effects since server startup. The ordinary Playwright configuration does not launch these isolated services.

| New file under apps/web/tests/system | Browser and durable checks | First substitution and limits |
| --- | --- | --- |
| profile-ownership.spec.ts (3) | Registration, saved details after logout and login, invalidated session, stale edits and another account's reads and writes | Real authentication, Nest and database. External adapters are controlled but unused. |
| search-intent.spec.ts (4) | Search, passenger submission, reload, altered totals, expiry and consent after repricing | Controlled airline search and extras. One case deliberately alters the outbound payload. The server response and intent are real. Stops before payment. |
| cancellation-refund.spec.ts (4) | Quote, non-owner and stale refusal, replay, failed refund, signed partial credits and duplicate events | Seeds a confirmed booking. Controlled airline and Stripe, local signature verification and real database settlement. Does not establish original capture. |
| chat-replay.spec.ts (1) | Reload, foreign account refusal, competing submissions, one consumed handoff and recovery instructions for the loser | Uses the same model, search, airport and payment boundaries as T093. No live provider evidence. |

Each controlled group uses a fresh local Next.js production build. Search and cancellation use real registration and NextAuth requests to prepare isolated browser sessions. Profile drives the signup form. Chat intake remains a UI fixture suite. Count the twelve added cases only in the controlled runner.

## Journey checks

Controlled browser requests use `http://localhost:3000` so Playwright sends the production build's Secure session cookies. Standalone chat fixtures retain `http://127.0.0.1:3000`. The API and agent keep their own loopback addresses.

Run `pnpm --filter @web/frontend test:checkout --retries=0` for the standalone checkout fixture. It checks single-use handoffs and reloads a revised fare after the handoff cookie is cleared. The fixture substitutes upstream login and intent storage. The controlled commands above are separate from the existing CI jobs. Required journey enforcement belongs to #403. See [mutation results](e2e-mutation-results.md).
