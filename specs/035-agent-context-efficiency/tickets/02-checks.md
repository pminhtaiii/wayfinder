# 02: Summarize focused checks without losing failure evidence

**What to build:** A contributor can opt into `--compact` on `focused-check.mjs run` and `verify` to see the outcome and find the retained evidence.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] For a successful noisy command, return status, exit code and repository-relative evidence location within 4,096 UTF-8 bytes. Retain the full permitted output in managed storage.
- [ ] For exit 7, report 7 as the child code and exit nonzero. For a launch failure or interruption, exit nonzero or terminate by signal. When the CLI can produce output, report an incomplete run without inventing a child code or successful receipt.
- [ ] Keep raw command arguments, output and environment values out of the summary. Mark omitted output and point to the log when available. Test noisy stdout and stderr with synthetic sentinels.
- [ ] Verify unchanged evidence without re-execution. Reject a modified input or altered log. Preserve existing default behavior and receipt validation.

## Ownership and verification

Covers [story 2](../spec.md#user-stories) under the [agreed decisions](../contracts/decisions.md). Own scripts/agents/focused-check.mjs, scripts/agents/focused-check-summary.mjs and tests/agents/focused-check-summary.test.mjs.

Run `node --test tests/agents/focused-check-summary.test.mjs` with temporary synthetic fixtures. Implementation requires separate authorization.
