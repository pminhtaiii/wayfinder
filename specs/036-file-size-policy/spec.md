# 036 · File size policy and focused refactoring

## Problem Statement

Agents rely on context pages to find authoritative guidance without loading unrelated material. A large page makes that costly. Meanwhile a contributor adding a regression test may hit a hard stop in an application suite while a similar root test is silently skipped. Splitting implementation by byte count alone can make a rule harder to find.

## Solution

Protect every tracked regular file under context, warn consistently on test code and show growth before staging. Prove two focused extractions and leave a reproducible backlog for the rest of [issue 434](https://github.com/pminhtaiii/wayfinder/issues/434).

## User Stories

1. As an agent, I want context files capped at 20,000 bytes so I can load focused guidance.
2. As a contributor, I want large tests to produce actionable warnings so I can retain coverage.
3. As a maintainer, I want implementation limits and other commit failures preserved so a warning cannot hide a blocker.
4. As an agent, I want intact navigation and a full context check so even untouched oversized documents are visible.
5. As an author, I want to see growth and predicted severity before staging so I can plan a cohesive split.
6. As a traveler, I want the same personalized ranking and explanations after scoring changes.
7. As a traveler, I want live and stored flight results to retain their travel facts and rejection behavior.
8. As a maintainer, I want a reconciled inventory so each remaining change can be scoped independently.

## Implementation Decisions

Apply the [policy and authorization record](contracts/decisions.md). The hook evaluates the index. A separate context check covers unchanged tracked files. The report shares classification with the hook. Keep scoring and offer interpretation independently testable through existing interfaces. Each extracted module should own a decision that callers would otherwise repeat. Preserve existing exports, avoid forwarding layers and never compress formatting to pass a limit.

## Testing Decisions

| Stories | Observable result | Evidence |
| --- | --- | --- |
| 1–3 | Commit created or refused, diagnostics, HEAD | 01 real temporary Git repositories following tests/ci/staged-file-size.test.mjs |
| 1, 4 | Full check exit and working reading paths | 02 context command and synthetic page failures |
| 2, 3, 5 | Reported severity matches staged decisions | 03 command output and index comparison |
| 6 | Both scoring paths and search order unchanged | 04 existing Jest suites plus independent parity cases |
| 7 | Equivalent facts and stable failure outcomes | 05 normalizer and search suites plus parity cases |
| 8 | Every original path accounted for once | 06 pinned report compared with issue inventory |

Run the commands in each ticket, require successful positive runs and asserted negative outcomes. For refactors run the same fixtures before and after, retain case discovery and assertions, and run node scripts/ci/check-staged-file-size.mjs on the staged change. Keep supplier, booking and payment effects disabled. These checks cannot establish token savings or live provider behavior.

## Out of Scope

No global test rewrite, automatic splitting, bulk migration, schema change, live transactions, new hosted CI gate or changes to #392. Follow-up implementation beyond the two pilots needs separate scope.

## Further Notes

At 7b5fc062 all 21 context files fit. The baseline has 156 in-place findings including 115 application test or support paths. Root tests were excluded. Counts are historical observations, never acceptance thresholds.
