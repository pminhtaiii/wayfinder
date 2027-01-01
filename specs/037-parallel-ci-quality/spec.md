# 037 • Faster PR checks with complete booking evidence

## Problem Statement

Contributors wait for serial fulfillment checks after most jobs finish. A green PR also leaves reviewers guessing which tests ran. On [PR 445](https://github.com/pminhtaiii/wayfinder/actions/runs/53114907821), fulfillment took 15m28s including roughly 10m10s for 56 browser variants. This single observation motivates an experiment. It cannot establish typical cost or latency.

## Solution

Show reviewers which traveler journeys passed, what failed and how long the PR took. Run independent fulfillment cases concurrently with isolated local providers. Require the same complete outcomes before and after the change. Keep the serial route available for rollback. See the [delivery plan](plan.md) and [decision record](contracts/decisions.md).

## User Stories

1. As a contributor, I want to see queue time, elapsed time and total compute separately so I can judge a speedup.
2. As a maintainer, I want every test assigned to a real command so omissions are visible.
3. As a frontend contributor, I want a failing session or streaming unit test to fail my relevant PR.
4. As a reviewer, I want complete, current, first-attempt evidence even when workers finish out of order.
5. As a traveler, I want payment recovery tested without parallel bookings interfering with each other.
6. As a contributor, I want superseded runs cancelled and independent checks started promptly.
7. As a maintainer, I want duplicate smoke work removed only where the guarantees match.
8. As a traveler, I want replay, refusal and recovery verified through the browser and persisted effects.
9. As a reviewer, I want scheduled regression and performance gaps visible separately from PR results.
10. As a maintainer, I want measured rollout limits and a tested rollback.

## Implementation Decisions

Keep runtime ci-status, contributor checks, metadata and E2E policy intact. Use one final E2E result in addition to existing required names. Keep the current relevance decision for all four E2E jobs. A failed or absent decision never grants an exemption. Preserve manual full runs. Require [evidence and isolation](contracts/decisions.md) for every selected execution. Introduce opt-in parallel execution first. Switch defaults only after the [comparison](plan.md) passes.

## Testing Decisions

The primary boundary is the PR result backed by real browser journeys, local API and durable state. Use the existing cancellation/refund and handoff concurrency tests as examples. Local provider journals prove attempted effects against simulators only. Independent negative fixtures must make a deliberately incomplete or inconsistent result fail even if every child exits zero. Compare collection with execution and serial with parallel on identical inputs. Keep raw evidence in managed sessions and publish only sanitized counts, scenario IDs, timings and failure classes.

## Out of Scope

No application behavior changes, live bookings, payments, production data, branch protection edits, automatic merging or new paid infrastructure. Broad mutation tooling and additional browsers are follow-ups. No weakening protected tests or moving required PR coverage to scheduled runs.

## Further Notes

The implementation reference is main at fa52952b. Reconcile paths, required job names and the independent scenario inventory with fresh main before work. [Tickets](tickets/) are the only status ledger.
