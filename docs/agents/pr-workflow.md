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
node scripts/agents/pr-workflow.mjs publish --base main --body-file <file> --summary "<action summary>"
```

Automatic selection runs local gates for runtime or mixed changes. Documentation and contributor helpers may defer checks to CI. Use `--mode full` to run local gates explicitly. An authorized CI-first publication may use `--mode push-only --reason "<rationale>"`. Record skipped checks as pending until matching CI evidence arrives.

## Check readiness

Use `node scripts/agents/pr-workflow.mjs status`. Inspect the reported PR, head, failed checks and unresolved comments. Run `watch` only when monitoring is requested. Missing or stale checks do not establish readiness. The `ready` command changes the draft state and requires authorization.

## Enforce completion

For remote completion only, capture the matching app link with `record-app-state --receipt <file>`, then run `node scripts/agents/pr-workflow.mjs complete`. It verifies a clean published head, PR identity, required checks and GitHub blockers. It never merges. Report missing evidence accurately.

## Retained verification evidence

[Independent verification](verification-evidence.md#retained-verification-evidence) and review records are optional. When supplied for this revision, the helper checks their retained artifacts. No review request is posted.

## Yield and resume

For an explicitly started [background job](publication-jobs.md), retain its ID and next action. Read status before retrying. Keep pending publication separate from local task results.

## Repair, logs and release

Follow [repair and release](pr-repair-and-release.md) for verified findings.
