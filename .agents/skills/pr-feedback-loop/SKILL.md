---
name: pr-feedback-loop
description: Use when the user requests publication, monitoring or repair of a Booking pull request.
---

# Optional pull request workflow

Use [the PR workflow](../../../docs/agents/pr-workflow.md) only for the requested operation. Keep local implementation and ticket completion independent of publication.

1. Confirm scope, origin, branch and exact revision. Preserve existing work.
2. For an authorized publication, follow [PR conventions](../../../docs/agents/pr-conventions.md) and prepare the body from observed changes and evidence. Run preflight and use the [CI-first draft command](../../../docs/agents/pr-workflow.md#publish-a-draft). List the required long suites and job names in Evidence. Run focused checks locally and leave the full suites to CI unless the user requests a local run.
3. Request CodeRabbit only with separate authorization using foreground `publish --request-review`. Read the [review budget](../../../docs/agents/pr-workflow.md#optional-coderabbit-requests) and inspect unresolved threads. Stop after one follow-up. Advice never authorizes a merge.
4. Read the live status and check exact-head CI, [protected E2E changes](../../../docs/agents/e2e.md), and GitHub blockers. Record missing evidence as pending.
5. Investigate verified failures under [repair and release](../../../docs/agents/pr-repair-and-release.md). Report the PR link, revision and remaining actions. Obtain specific authorization before marking ready, merging or closing issues.
