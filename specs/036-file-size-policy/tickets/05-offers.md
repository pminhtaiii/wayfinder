# 05: Keep live flight offers and stored snapshots consistent

**What to build:** Travelers see consistent travel facts across fresh search and stored results without changing rejection behavior.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Pin current public normalizer and search results before extraction with synthetic matching live and stored offers. Compare identifiers, travel durations, local hours, cabin, carrier and passenger mapping where present, preserving representation-specific differences.
- [ ] Assert exact pre-change outcomes for missing segments, impossible dates, offsets, overnight travel, malformed durations and missing optional fields. Preserve rejection reasons, omissions and null results including intentionally different handling.
- [ ] Keep live validation and stored interpretation separate. Share only equivalent travel rules. Existing callers and exports stay compatible, no provider traffic occurs and every edited implementation file passes the staged check.

## Ownership and verification

Covers stories 7 in the [published spec](https://github.com/pminhtaiii/wayfinder/blob/feat/file-size-policy/specs/036-file-size-policy/spec.md). Apply the [decisions](https://github.com/pminhtaiii/wayfinder/blob/feat/file-size-policy/specs/036-file-size-policy/contracts/decisions.md). Part of #434. Implementation requires separate authorization.

Own apps/api/src/supplier/search/{flight-offer.normalizer,live-offer,stored-snapshot,travel-facts,offer-parity.spec}.ts.

Run `pnpm --dir apps/api exec jest --config jest.config.json --runInBand flight-offer.normalizer flight-offer-normalizer offer-parity flight-search-orchestrator`.
