# Planning

## Choose the smallest useful plan

- Maintenance, test improvements and bug fixes can use the request and a reproducible acceptance check. Avoid creating a feature just to run tools.
- For an existing approved feature, follow its dependencies. Reopen planning only when an unresolved decision blocks implementation.
- For new features use [to-spec](../.agents/skills/to-spec/SKILL.md), [to-tickets](../.agents/skills/to-tickets/SKILL.md) and [implement-spec](../.agents/skills/implement-spec/SKILL.md).

## New features

Write `specs/<feature>/spec.md` around the traveler's outcome, constraints and observable success and refusal cases. Record decisions and authorization in `contracts/decisions.md`. Name the boundary where each expectation can be checked.

Split work into vertical tickets under `tickets/`. Give each ticket a user-visible result, owned paths, dependencies and test commands. Use each ticket's Status as the ledger. Check shared paths and dependencies before submitting the plan for review.

For booking changes, identify the authenticated owner, trusted price source, idempotency key and durable effect. Specify what happens on replay, timeout and partial failure. Distinguish what the browser sees from what the database and external adapters recorded.

## Planning review

For a new or revised plan, complete these steps before marking it approved. A draft can stop earlier. Report which checks remain open.

1. **Validate.** Run `node scripts/agents/planning-workflow.mjs validate --dir specs/<feature>`. Fix structural errors before review.
2. **Review independently.** Give two reviewers the same [snapshot and review briefs](../docs/agents/planning-review.md). The standards and architecture reviewer checks decisions, boundaries, ownership and dependencies. The testability and edge cases reviewer checks story coverage, observable acceptance criteria and failure paths.
3. **Resolve findings.** Evaluate each report with `node scripts/agents/planning-workflow.mjs evaluate-review --review <report.md>` and inspect the findings. Repair P0 and P1 issues, rerun validation and recheck affected reviews. Both results must apply to the final candidate.
4. **Record plan approval.** Once validation and both reviews pass with no open P0 or P1 findings, record approval against the reviewed snapshot in the managed session. Include both outcomes and remaining P2 items. Keep implementation authorization in the feature decisions.

Plan approval establishes readiness. Publish issues only when requested. Start [implementation](workflow.md#implementation-and-convergence) only for user-authorized scope whose dependencies are satisfied. For a coordinated batch see [local campaigns](workflow.md#local-campaigns).

## Legacy features 001–030

Keep the existing spec, plan and `tasks.md` with [build-spec](../.agents/skills/build-spec/SKILL.md). Derive the next candidate with `pnpm agent:context handoff --tasks <path>`. Keep task IDs sequential. Include explicit relative paths and story tags. Mark parallel tasks only when their prerequisites are satisfied and owned files are disjoint.

## Issue severity definitions

| Severity | Decision |
| --- | --- |
| P0 | Stop for ambiguous authorization, unintended financial effects or exposure of traveler data. |
| P1 | Block approval for an untestable critical requirement, missing story or incompatible dependencies. |
| P2 | Record lower-risk uncertainties with the affected ticket and proceed. |

Continue with the [implementation workflow](workflow.md).
