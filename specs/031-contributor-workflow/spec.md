# 031 • Contributor workflow

## Problem Statement

Returning to Booking requires relearning how to plan, delegate and finish work. The contributor guide directs features to development while the publishing helper requires main. A contributor following the guide can bypass the intended route through the GitHub UI.

## Solution

Start each new branch from freshly fetched origin/main, work on a scoped feature branch and target main directly through a PR when requested. Apply the Coding Agent contributor lifecycle with Booking's own package checks, contracts and authorization boundaries. See the [migration plan](plan.md) and [decisions](contracts/decisions.md).

## User Stories

1. As a returning contributor, I want one entry point that identifies the next action and the evidence it requires.
2. As a contributor, I want the CLI and GitHub metadata check to agree on the base even after retargeting.
3. As a coordinator, I want worker reservations tied to the current main commit so stale work cannot silently start.
4. As a worker, I want exact ownership, prerequisites, public acceptance examples and runnable checks.
5. As a coordinator, I want to recover interrupted work without granting authority through an old receipt.
6. As a maintainer, I want to run a bounded campaign and inspect blocked tickets without losing prior evidence.
7. As a reviewer, I want changed inputs to invalidate stale verification.
8. As a contributor, I want to finish locally without triggering a bot, issue update or push.
9. As a publisher, I want explicit review requests and a bounded feedback cycle on the correct commit.
10. As a Booking maintainer, I want the workflow to preserve feature 030's ledger and distinguish local checks from live fulfillment.

## Implementation Decisions

- Apply the main-only rule at every decision that can start, publish, advance or close work. Remove the release-promotion exception. Keep feature naming and title/body checks. Never push directly to main.
- Match the reference project's observable commands, defaults, artifacts and failure handling. Document deliberate differences in the [plan](plan.md). Do not introduce a dependency on a sibling checkout.
- Keep one ticket ledger for new work. The coordinator owns scope and integration. Workers have bounded paths and cannot change acceptance criteria. Revalidate evidence against its declared inputs.
- Keep remote actions separately authorized. A successful local run ends in a handoff.

## Testing Decisions

Use temporary repositories and fake GitHub responses through existing contributor CLIs. Exercise both successful calls and refusals, including absence of writes. Check actual workflow events, metadata and context links. Extend the patterns in [agent tests](../../tests/agents/) and [CI tests](../../tests/ci/). Ticket checks cover local behavior. Hosted rules, bot delivery and required check availability need a separately authorized live run.

## Out of Scope

File-size cleanup or policy changes, application architecture, feature acceptance, changes to existing E2E assertions, fixtures or runners, branch deletion, remote changes, publishing, merging, deployment and external booking or payment effects.

## Further Notes

The [ticket sequence](plan.md#delivery-order) controls dependency readiness. Planning approval and implementation authority are recorded separately.
