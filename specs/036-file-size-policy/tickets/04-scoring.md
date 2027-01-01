# 04: Preserve flight rankings while separating scoring decisions

**What to build:** Search keeps its deterministic rankings when maintainers change an individual preference rule.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Add independent characterization cases against the original search and scorer interfaces before extraction. Pin both scoreAll with eight dimensions and the narrower price and duration behavior of scoreOffers. Keep signatures and outputs stable.
- [ ] Compare IDs, eligibility, order, rounded scores, breakdown and explanation keys before and after for a cheap blacklisted outlier, no eligible offers, ties, missing preferences and missing baggage facts. Preserve current fallback behavior.
- [ ] Keep eligible population, statistics and weights together. Group contributions with explanations behind the scorer. Show that callers need no additional steps and every edited implementation file passes the staged size check.

## Ownership and verification

Covers stories 6 in the [published spec](https://github.com/pminhtaiii/wayfinder/blob/feat/file-size-policy/specs/036-file-size-policy/spec.md). Apply the [decisions](https://github.com/pminhtaiii/wayfinder/blob/feat/file-size-policy/specs/036-file-size-policy/contracts/decisions.md). Part of #434. Implementation requires separate authorization.

Own apps/api/src/flight-match/{flight-match-scorer.service,eligible-offers,dimension-scoring,scoring-parity.spec}.ts.

Run `pnpm --dir apps/api exec jest --config jest.config.json --runInBand flight-match-scorer scoring-parity flight-search-orchestrator`.
