# 01: Enforce context and implementation limits while warning on test code

**What to build:** Contributors can add coverage while keeping agent documents and implementation bounded.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Install the real hook in temporary repositories. Commit staged files at 19,999, 20,000 and 20,001 bytes. Only the last blocks for ordinary code and context, including context/tests/case.spec.ts, both tracker spellings, generated names and contract.json. Cover multibyte input and unstaged edits that disagree with the index.
- [ ] Exercise every test family and both former allowances in the decisions. At 20,001 bytes warn with path, bytes, limit and guidance, then commit successfully. At 20,000 emit no oversize warning. Production helpers, runners and unrelated names containing test stay strict.
- [ ] On mixed commits list warnings and blockers and leave HEAD unchanged. Verify whitespace errors and Git read failures still fail. Exercise copies and renames in both directions, deletions, exact merge-parent reuse and edited resolutions. Preserve unrelated exceptions and binary cases.

## Ownership and verification

Covers stories 1, 2, 3 in the [published spec](https://github.com/pminhtaiii/wayfinder/blob/feat/file-size-policy/specs/036-file-size-policy/spec.md). Apply the [decisions](https://github.com/pminhtaiii/wayfinder/blob/feat/file-size-policy/specs/036-file-size-policy/contracts/decisions.md). Part of #434. Implementation requires separate authorization.

Own scripts/ci/check-staged-file-size.mjs, scripts/ci/file-size-policy.mjs, tests/ci/staged-file-size.test.mjs.

Run `node --test tests/ci/staged-file-size.test.mjs`.
