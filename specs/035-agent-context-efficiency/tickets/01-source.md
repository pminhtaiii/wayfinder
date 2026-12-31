# 01: Read a source outline or one declaration

**What to build:** A worker can use `pnpm agent:context outline <path>` and `pnpm agent:context symbol <path> <name>` to locate and read code without dumping the file.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] For tracked .ts, .tsx and .mjs files, list named top-level functions and classes and their named methods in source order with inclusive line ranges. Ignore lookalikes inside strings and comments.
- [ ] Use qualified names for methods. Return exact source for one unique match. Missing or ambiguous names exit nonzero with locations where available. Never silently select the first match.
- [ ] Page long results with a continuation argument bound to file content and query. Reassembly preserves the original text, including Unicode. A changed file invalidates continuation.
- [ ] Reject unsafe paths and unsupported inputs without returning contents. Demonstrate the 4,096-byte cap on large fixtures, including a long single line. Existing context modes remain compatible.

## Ownership and verification

Covers [story 1](../spec.md#user-stories) under the [agreed decisions](../contracts/decisions.md). Own scripts/agents/agent-context.mjs, scripts/agents/agent-context-common.mjs, scripts/agents/agent-context-source.mjs and tests/agents/agent-context-source.test.mjs.

Run `node --test tests/agents/agent-context-source.test.mjs` with temporary synthetic fixtures. Implementation requires separate authorization.
