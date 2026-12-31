# 03: Prepare a handoff for a fresh worker

**What to build:** A coordinator can run `node scripts/agents/worker-brief.mjs --ticket specs/<feature>/tickets/NN-slug.md` to prepare a read-only brief without copying conversation history.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] For a valid ready ticket, include ID, status, objective, acceptance checklist, owned paths, verification command and relative spec and decisions pointers. Include a reminder to confirm authorization and ownership before starting.
- [ ] For pending, in-progress and done tickets, identify the status and any unfinished blockers without recommending a new assignment. Test the same dependency before and after the sibling is marked done. No output grants permission or changes state.
- [ ] Reject malformed ledgers, missing required fields, missing decisions, unsafe paths and oversized briefs with bounded, nonzero diagnostics. Point oversized requests to the existing full assignment command.
- [ ] Use synthetic sibling tickets and unrelated spec text to show the 4,096-byte cap. Omit unrelated text and session history. Verify no registry changes, GitHub calls, command execution from ticket text or dispatch. Define the required ticket fields using the headings and inline labels in this ticket, including the Ownership and verification section.

## Ownership and verification

Covers [story 3](../spec.md#user-stories) under the [agreed decisions](../contracts/decisions.md). Own scripts/agents/worker-brief.mjs and tests/agents/worker-brief.test.mjs.

Run `node --test tests/agents/worker-brief.test.mjs` with temporary synthetic fixtures. Implementation requires separate authorization.
