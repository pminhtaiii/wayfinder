# 04: Review and publication

**What to build:** A contributor can finish locally, then explicitly request publication and optionally a bot review.

**Blocked by:** 01

**Status:** in-progress

- [ ] Local completion sends nothing. Simulated authorized publication targets main and requests no bot review by default. Explicit opt-in requests once and conflicting flags fail before writes.
- [ ] Compare the reference review budget on minor, substantive, stale and repeated feedback. Stop at the reference limit and surface unresolved findings.
- [ ] Keep current-head checks and human merge authority independent of advisory review results. Refuse non-main records after integration with 02.

## Ownership and verification

Own scripts/agents/{pr-review-policy,pr-workflow-review-policy,pr-workflow}.mjs, tests/agents/pr-* review and publication cases, docs/agents/pr-workflow.md and relevant PR skill instructions. Coordinate shared files with 02. Follow the [scope decisions](../contracts/decisions.md).

```powershell
node --test tests/agents/pr-*.test.mjs tests/agents/merge-pr.test.mjs
```

## Local handoff

Added explicit bot review requests, deduplication, review summaries and opt-in merge checks. No live PR was created. Behavioral checks are pending. Keep acceptance open until the listed checks run.
