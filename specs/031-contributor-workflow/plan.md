# Migration plan

## Baseline and cutover

Booking a5bf6915 matched the tree of remote development a6dc2967 at inspection. Main e6c4ee38 had 34 unique commits and the integration branch had 97. The remote default was already main. Recheck before implementation. Never assume either tip contains the other.

1. Compare fresh tips, merge base and both ranges in isolation. Identify equivalent patches and main-only fixes. Preserve the working checkout. Rehearse reconciliation locally before reserving workers against a combined baseline. Never reset main to the feature tip or fabricate a main reservation.
2. If the migrated tooling is still absent from main, prepare a scoped feature branch from main with the reviewed prerequisite changes. Use the existing-checkout process for work on an unmerged candidate. Keep unrelated feature changes separately accounted for. Resolve conflicts explicitly and verify the combined candidate.
3. For a separately authorized rollout, verify checks available on the old base before requiring replacements. The metadata workflow reads the base revision. Verify the new policy on a subsequent feature PR, including retargeting. Follow [CI rollout](../../docs/agents/ci-rollout.md). Preserve administrator controls and the old branch until separately authorized.

## Branch inventory

| Current surface | Change | Ticket |
|---|---|---|
| docs/agents/pr-conventions.md lines 12–18 | Remove alternate integration instructions and promotion titles | 01 |
| scripts/agents/pr-conventions.mjs and scripts/ci/check-pr-metadata.mjs | Remove dual-base validation and same-repo promotion bypass | 01 |
| .github/workflows/{contributor-checks,runtime-checks}.yml | Restrict push triggers to main. Check PR event handling separately | 01 |
| .github/workflows/pr-metadata.yml | Keep edited and opened events visible so invalid bases receive a rejection | 01 |
| scripts/security/run-sast.mjs | Default comparison against origin/main...HEAD | 01 |
| scripts/agents/active-task-binding.mjs | Remove alternate reservation pin | 02 |
| scripts/agents/pr-workflow.mjs and contributor-prepare.mjs | Remove legacy status, watch and prepare-next exceptions | 02 |
| scripts/agents/{complete-paired-issues,paired-issue-followup,paired-issue-state}.mjs | Reject old bases before selecting receipts or advancing issues | 02 |
| tests/agents, tests/ci, tests/security | Replace positive legacy expectations with rejection cases and main success cases | 01, 02 |

The runtime workflow contract currently asserts a dual-base PR filter and schedule. Inspect the actual split workflows before updating it. Preserve unrelated permissions, concurrency and timeout coverage. A historical comment in apps/api/src/app.module.ts and records in specs 012, 018, 023–027 and docs/history provide no operational authority. Leave those intact. Ignore environment values and security corpus split names when scanning for branch selectors.

## Reference behavior

Compare against Coding Agent 1a059769. All 36 skills have counterparts. Review differing skill content and the 14 differing files among 59 shared agent scripts before porting. Compare the three missing campaign scripts in ticket 03 and two review policy scripts in 04. Match command flags, exit behavior, evidence and refusal cases. Keep Booking's pnpm workspace, Python checks, service routing, test safeguards, explicit remote authorization and legacy 001–030 planning. Never copy project IDs, active assignments, bot credentials or runtime-specific acceptance claims.

## Delivery order

1. [Main-only PRs and CI](tickets/01-main-only.md)
2. [Worker and issue handoffs](tickets/02-handoffs.md) after 01
3. [Orchestration and tools](tickets/03-orchestration.md) after 02
4. [Review and publication](tickets/04-review.md) after 01
5. [Booking context and walkthrough](tickets/05-walkthrough.md) after 03 and 04

02 and 04 share the PR CLI. Serialize edits to that file and its tests. The coordinator integrates package scripts and overlapping skill changes one at a time. Reserve exact files before dispatch, capture baseline failures and rerun affected checks on the integrated result. Store raw evidence in the managed session. Keep status on the tickets.
