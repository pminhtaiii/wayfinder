# 02: Check the full context folder and keep navigation focused

**What to build:** Agents can open only the relevant guidance even when a commit hook did not run.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Run the context command on clean and synthetic repositories. Check every tracked regular context file recursively, including optional pages. Use index bytes independent of newline conversion. Accept 20,000 and fail at 20,001 with path, size and limit even on unchanged files. Fail on unreadable index data.
- [ ] Prove test names, generated suffixes and nested folders cannot bypass the cap. Large files outside context do not trigger it. Cover missing required pages and broken local navigation with negative tests.
- [ ] Document splitting by task, preserving canonical headings and incoming links. Demonstrate direct routes from the index to planning and code standards without requiring unrelated guides. Avoid duplicating guidance.

## Ownership and verification

Covers stories 1, 4 in the [published spec](https://github.com/pminhtaiii/wayfinder/blob/feat/file-size-policy/specs/036-file-size-policy/spec.md). Apply the [decisions](https://github.com/pminhtaiii/wayfinder/blob/feat/file-size-policy/specs/036-file-size-policy/contracts/decisions.md). Part of #434. Implementation requires separate authorization.

Own scripts/ci/check-context.mjs, tests/ci/context-size.test.mjs, context/README.md, context/code-standards.md.

Run `node --test tests/ci/context-size.test.mjs ; node scripts/ci/check-context.mjs`.
