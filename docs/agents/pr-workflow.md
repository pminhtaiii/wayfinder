# Optional contributor PR workflow

Local work ends with verified changes, an updated ledger and a handoff. For a registered coordinator assignment, `active-task.mjs finish` records a local result without contacting GitHub. Use this guide only for explicitly authorized PR work.

## Transition to main

The optional helpers target this checkout's GitHub origin and `main`. Preserve existing branches, user changes and historical PR records.

## Authority and merge

Publishing, changing readiness, merging and closing issues are separate remote actions. Confirm the requested scope before acting. Keep [end-to-end safeguards](e2e.md) in force. Only the human author can sign off on protected changes.

### Authorized merge command

After specific authorization for one PR, use `node scripts/agents/merge-pr.mjs --pr <number> --authorized-pr <same-number>`. Verify the intended branch refresh and republication are in scope if the branch is behind main. The helper checks the retained identity, current head, checks and GitHub merge requirements before merging the pinned commit.

## Branch and size

Read [PR conventions](pr-conventions.md). Run `node scripts/agents/pr-workflow.mjs preflight` for freshness, naming and change size before publishing. Inspect dirty files and status. Do not discard work.

## Publish a draft

Prepare a scoped commit and an accurate body with Summary, Evidence and Merge Danger. Check the origin and current branch.

```powershell
node scripts/agents/pr-workflow.mjs publish --base main --body-file <file> --summary "<action summary>" --mode push-only --reason "Focused checks recorded in the PR. Run the listed full suites in CI."
```

For an authorized PR, use the command above after focused local checks. This skips local publication gates, so include the actual local commands and outcomes in Evidence. List each [required long suite and CI job](../../context/testing.md#contributor-workflow-checks) and any coverage gaps. Omitting the mode can start the full local suite for mixed changes. Reserve `--mode full` for requested full local verification. Confirm jobs ran on the published SHA before reporting a pass. A skipped or missing job leaves required evidence open.

## Optional CodeRabbit requests

Publishing defaults to no review request. Only add `--request-review` to the foreground publish command when explicitly authorized to request CodeRabbit. Repeating it on the same PR head reuses the request, including after a lost local acknowledgement. Each new head defaults to no request. The compatibility flag `--skip-review-request` cannot be combined with opt-in. The repository configuration disables automatic reviews.

Read the advisory `reviewPolicy` from status before proposing another request. Count additions and deletions excluding generated lockfile changes and binaries. Up to 250 lines the helper suggests no initial request. Above 250 it suggests one. Above 1,000 lines it recommends waiting for the first completed review.

Count findings by thread root, including resolved and outdated roots in their original review. More than five findings warrant one follow-up. Above 1,000 lines, more than two findings or any finding outside Minor, Nitpick or Trivial also warrants a follow-up. Inspect architecture feedback separately. Incomplete history or new findings on the follow-up require manual inspection. Stop after two completed reviews. Advice cannot grant publication, readiness or merge authority.

Without an explicit request, review advice leaves the authorized merge helper unchanged. Once a request is recorded, the helper checks for a completed bot review on the requested commit and a `MERGE_AFTER_FIXES` decision before marking ready and again while awaiting CI. A refresh from main preserves an outstanding hold. Missing evidence, pending reviews and manual decisions stop the helper for human attention. Local completion remains independent of bot review.

## Check readiness

Use `node scripts/agents/pr-workflow.mjs status`. Inspect the reported PR, head, failed checks and unresolved comments. Run `watch` only when monitoring is requested. Missing or stale checks do not establish readiness. The `ready` command changes the draft state and requires authorization.

## Enforce completion

For remote completion only, capture the matching app link with `record-app-state --receipt <file>`, then run `node scripts/agents/pr-workflow.mjs complete`. It verifies a clean published head, PR identity, required checks and GitHub blockers. It never merges. Report missing evidence accurately.

## Retained verification evidence

[Independent verification](verification-evidence.md#retained-verification-evidence) and review records are optional. When supplied for this revision, the helper checks their retained artifacts. Recording evidence sends no review request.

## Yield and resume

For an explicitly started [background job](publication-jobs.md), retain its ID and next action. Read status before retrying. Keep pending publication separate from local task results.

## Repair, logs and release

Follow [repair and release](pr-repair-and-release.md) for verified findings.
