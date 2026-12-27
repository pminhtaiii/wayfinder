---
name: pr-feedback-loop
description: Use when the user requests publication, monitoring or repair of a Booking pull request.
---

# Optional pull request workflow

Use [the PR workflow](../../../docs/agents/pr-workflow.md) only for the requested operation. Keep local implementation and ticket completion independent of publication.

1. Confirm scope, origin, branch and exact revision. Preserve existing work.
2. For an authorized publication, follow [PR conventions](../../../docs/agents/pr-conventions.md) and prepare the body from observed changes and evidence. Run the workflow's preflight, then publish the requested draft.
3. Read the live status and check exact-head CI, [protected E2E changes](../../../docs/agents/e2e.md), and GitHub blockers. Record missing evidence as pending.
4. Investigate verified failures under [repair and release](../../../docs/agents/pr-repair-and-release.md). Report the PR link, revision and remaining actions. Obtain specific authorization before marking ready, merging or closing issues.
