# 06: Reconcile the remaining oversized files with issue 434

**What to build:** Maintainers can select the next cohesive change without repeating an all-at-once rewrite.

**Blocked by:** 03

**Status:** pending-dependencies

- [ ] At a recorded clean commit, reconcile the 160 original paths with the tracked report by exact path. Account for resolved, removed, excluded, warning and blocking paths plus new findings. Require category totals to reconcile with the report and no duplicate or missing original paths.
- [ ] Group remaining blockers by responsibility. For each group give paths, owning decision, caller-visible invariant, focused command, risk and dependencies. Cover booking intent, chat handoff, payments, web, agent, scripts, styles, Prisma and documentation where outstanding. Distinguish test support from fixtures and archives.
- [ ] Keep raw output in the managed session. Publish a concise local Markdown backlog below the cap, rerun against the pinned inputs and compare totals. Do not change implementation, tests, schema, issue states or the issue checklist.

## Ownership and verification

Covers stories 8 in the [published spec](https://github.com/pminhtaiii/wayfinder/blob/feat/file-size-policy/specs/036-file-size-policy/spec.md). Apply the [decisions](https://github.com/pminhtaiii/wayfinder/blob/feat/file-size-policy/specs/036-file-size-policy/contracts/decisions.md). Part of #434. Implementation requires separate authorization.

Own docs/maintenance/file-size-backlog.md.

Run `node scripts/ci/file-size-report.mjs --tracked --json`.
