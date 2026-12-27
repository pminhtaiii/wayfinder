# Testing Booking

Choose the smallest test that crosses the changed boundary. For a user journey, prioritize browser interaction, the server's response and a durable outcome. Record the first mocked dependency and any unverified effects. See the [CI jobs and evidence](../docs/agents/e2e.md) for PR verification.

## Browser and system tests

| Run from the repository root | What it proves |
| --- | --- |
| `pnpm --filter @web/frontend test:interface` | Frontend characterization with controlled inputs. No evidence of backend persistence. |
| `pnpm --filter @web/frontend test:checkout` | [Chrome checkout](../apps/web/tests/checkout.pipeline.ts) uses NextAuth, the Next.js handoff routes and Nest validation on ports 3410–3411. The [fixture](../apps/web/tests/checkout-api.cjs) replaces login, guards and service storage. |
| `pnpm --filter @web/frontend test:system` | [T093](../apps/web/tests/chat-t093-real-flow.spec.ts) exercises chat, checkout handoff, competing intent attempts, one persisted winner and token privacy with a local model fixture. It stops before payment. |
| `pnpm test:smoke:all` | Service smoke and sanity checks. Inspect [the runner](../scripts/ci/run-smoke-sanity.mjs) for prerequisites. |
| [Fulfillment Playwright configuration](../apps/web/tests/playwright.fulfillment.config.ts) | Controlled provider and startup safeguards. A passing fixture check cannot establish supplier confirmation. |

For T093, reserve ports 3000–3003, disposable loopback PostgreSQL and local Redis database **1**. Set `DATABASE_URL` to the disposable test database only. Install workspace dependencies, Chrome and the agent environment. Run `pnpm build:shared`, `pnpm --filter @api/backend prisma:generate` and `pnpm --filter @api/backend exec prisma migrate deploy` against that database. [Playwright](../apps/web/tests/playwright.config.ts) starts the app services. Require exit 0 including teardown.

## Focused checks

| Area | Commands |
| --- | --- |
| Shared | `pnpm test:shared` |
| Web | `pnpm --filter @web/frontend` followed by `test:unit`, `test:route-contracts`, `typecheck` or `lint` |
| API | `pnpm --filter @api/backend` followed by `test:unit`, `test:contract`, `test:component`, `test:integration`, `test:partition` or `test:performance:unit` |
| Agent | `uv run --package agent pytest apps/agent/tests -m agent_unit --strict-markers`. Use `agent_redis` with dedicated storage. |
| Workflow | `pnpm test:contributors`, `pnpm check:skills`, `node scripts/ci/check-context.mjs` and `git diff --check` |

Serialize API tasks through the package runner. Inspect ownership of `.scratch/api-task.lock` before recovering an interrupted run. Integration suites can remove run schemas or clear Redis. Provide migrated disposable storage, an explicit `REDIS_URL` index and `FULFILLMENT_HARNESS_ADMIN_DATABASE_URL` for the same database without the schema query.

## Mutation checks

Follow [mutation-testing](../.agents/skills/mutation-testing/SKILL.md). Run the unchanged suite first. Change one observable branch in an isolated copy. Record whether the current suite detects it, add coverage for meaningful survivors, then verify clean pass and exact mutant failure. A timeout, compile error or unavailable service cannot count as a kill.

After building shared types, run `node scripts/mutation/fulfillment.mjs` for the [focused API experiment](../docs/testing/mutation-results.md). Reports go under `.scratch/mutation/`. The runner copies the candidate and links installed dependencies. Treat surviving mutations separately from successful execution.

## Evidence and safety

Preserve existing expectations and [E2E safeguards](../docs/agents/e2e.md). Use synthetic travelers and local providers. Never point payment or supplier tests at live services. Report actual commands, results, excluded paths and fixture boundaries. Keep raw artifacts in the [session workspace](../docs/agents/workspace.md). See [suite boundaries](../docs/adr/0017-ci-test-boundaries.md) for the original partition.
