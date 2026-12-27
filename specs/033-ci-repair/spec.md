# 033 • Repair contributor and application CI

## Problem Statement

PR #391 brought the main-only contributor workflow to main's application baseline. Its temporary checkout omits an assignment page. Time-sensitive examples on that baseline have expired and the supply-chain check stops before producing a report. A failed aggregate job obscures the first failure.

## Solution

Repair the fixtures and reconcile the advisory register against the actual lockfiles. Keep the policy enforcement and application validation intact. Carry the complete workflow commit into a replacement PR against main and verify every applicable job on its latest head.

## User Stories

1. As a coordinator, I can run both local walkthroughs in a clean temporary checkout.
2. As a maintainer, I can run API match and gateway examples after the original travel date and still exercise scoring, caching and errors.
3. As a maintainer, I can distinguish an eligible checkout view from a genuinely expired handoff.
4. As a browser tester, I can search and select an offer with a valid date in either CI job.
5. As a security reviewer, I can distinguish expired exceptions, a failed scanner and a missing report.
6. As a reviewer, I can inspect the replacement's CI results before authorizing any merge.

## Implementation Decisions

Use the five [local tickets](tickets/) as the ledger. Carry forward commit 14ebf249 and compare earlier fixes at a5bf6915 with this branch. Limit shared edits to the coordinator. Preserve the branch, hook, application and external-effect safeguards. Respect the [scope decisions](contracts/decisions.md).

## Testing Decisions

Use the actual CLI in disposable repositories, the affected Jest suites, the original Playwright scenario, scanner policy tests and the runtime workflow contract. Compare the hosted job conclusions with the exact head, including jobs skipped after upstream failures. An expected path-filter skip needs an explanation. A green summary alone is insufficient.

## Out of Scope

Application behavior changes, reduced assertions, disabled checks, new risk approvals, live provider activity, architectural cleanup and merging the replacement.

## Further Notes

[Original PR](https://github.com/pminhtaiii/wayfinder/pull/391) supplies the regression baseline. Keep the old head available for comparison. Preserve logs in managed storage.
