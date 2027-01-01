# 03: Show agents size risk and growth before staging

**What to build:** Agents can inspect selected work or a tracked inventory without changing the index.

**Blocked by:** 01

**Status:** pending-dependencies

- [ ] Expose pnpm run check:file-size -- <paths...> for working bytes and --tracked for all index entries. Reuse 01 classification. Document both modes and label working estimates versus index measurements. Neither mode writes files.
- [ ] Show signed growth versus HEAD at that path (zero baseline for additions), path, bytes, category, limit and suggested action. For default strict code and context test 17,999 quiet, 18,000 advisory, 20,000 advisory and 20,001 blocker. Tests warn only above 20,000. Exit zero on findings and nonzero for invalid inputs or failed reads.
- [ ] Provide deterministic --tracked --json output sorted by path, one record per tracked regular file including exclusions with reason, plus category and severity counts. Compare staged samples to hook outcomes for edits, additions and destination renames. Partial staging must isolate index results from unstaged changes.

## Ownership and verification

Covers stories 2, 3, 5 in the [published spec](https://github.com/pminhtaiii/wayfinder/blob/feat/file-size-policy/specs/036-file-size-policy/spec.md). Apply the [decisions](https://github.com/pminhtaiii/wayfinder/blob/feat/file-size-policy/specs/036-file-size-policy/contracts/decisions.md). Part of #434. Implementation requires separate authorization.

Own scripts/ci/file-size-report.mjs, tests/ci/file-size-report.test.mjs, package.json, context/verification.md.

Run `node --test tests/ci/file-size-report.test.mjs tests/ci/staged-file-size.test.mjs`.
