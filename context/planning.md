# Planning

## Choose the smallest useful plan

- Maintenance, test improvements and bug fixes can use the request and a reproducible acceptance check. Avoid creating a feature just to run tools.
- For an existing approved feature, follow its dependencies. Reopen planning only when an unresolved decision blocks implementation.
- For new features use [to-spec](../.agents/skills/to-spec/SKILL.md), [to-tickets](../.agents/skills/to-tickets/SKILL.md) and [implement-spec](../.agents/skills/implement-spec/SKILL.md).

## New features

Write `specs/<feature>/spec.md` around the traveler's outcome, constraints and observable success and refusal cases. Record decisions and authorization in `contracts/decisions.md`. Name the boundary where each expectation can be checked.

Split work into vertical tickets under `tickets/`. Give each ticket a user-visible result, owned paths, dependencies and test commands. Run `node scripts/agents/planning-workflow.mjs validate --dir specs/<feature>` and check for cycles and shared files before dispatch. Use each ticket's Status as the ledger. Start with dependency-ready work, verify the result and update status only after integration. Keep issue publication separate from local planning.

For booking changes, identify the authenticated owner, trusted price source, idempotency key and durable effect. Specify what happens on replay, timeout and partial failure. Distinguish what the browser sees from what the database and external adapters recorded.

## Planning review

Validate the ticket graph and compare it with the approved decisions. Check standards and testability independently. Give each reviewer the same spec, examples, ticket dependencies and paths. Resolve blocking findings and recheck affected slices. Record authorization separately from the ready list. A passed validator reports structure only. For a coordinated batch see [local campaigns](workflow.md#local-campaigns).

## Legacy features 001–030

Keep the existing spec, plan and `tasks.md` with [build-spec](../.agents/skills/build-spec/SKILL.md). Derive the next candidate with `pnpm agent:context handoff --tasks <path>`. Keep task IDs sequential. Include explicit relative paths and story tags. Mark parallel tasks only when their prerequisites are satisfied and owned files are disjoint.

## Issue severity definitions

Stop for ambiguous authorization, unintended financial effects, exposure of traveler data or an untestable critical requirement. Record lower-risk uncertainties with the affected ticket. A validator checks structure. It cannot approve scope or prove behavior.

Continue with the [implementation workflow](workflow.md).
