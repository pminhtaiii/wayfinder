# Agent context efficiency

## Problem Statement

Workers spend context finding one function, scanning successful test logs and reconstructing an assignment. In a sample of 15 implementation and verification sessions, 172 of 1,350 tool results exceeded 8,000 characters and accounted for about 55% of returned text. These counts measure output volume, not model costs.

## Solution

Give contributors three independent ways to ask for less text while retaining the source locations, evidence and decisions needed to check the result.

## User Stories

1. As a worker, I want to locate a declaration and read just its definition so I can edit the right code.
2. As a contributor, I want a short check result with a reliable exit status and log location so I can diagnose failures without replaying the run.
3. As a coordinator, I want a portable assignment brief so a fresh worker can find the approved task, constraints and checks without the conversation history.

## Implementation Decisions

Keep the existing command defaults. Add optional source lookup, an opt-in summary for focused checks and a standalone brief command. Each works without either of the others. Use repository-relative paths and stable ordering. The [decisions](contracts/decisions.md) define authority and data limits.

## Testing Decisions

Exercise public Node CLIs in temporary synthetic repositories using node:test, following the existing agent context and focused check tests. For each success fixture include at least 32 KiB of unrelated input. Assert stdout and stderr combined stay within 4,096 UTF-8 bytes, preserve required facts and omit unrelated sentinel text. Apply the same cap to errors. Test spaces in checkout paths. Count bytes after encoding, including newlines. Run each ticket suite independently and run pnpm run test:contributors together before handoff.

## Out of Scope

Live model cost measurement, transcript ingestion, scheduling, automatic dispatch, changes to verification gates, product code, E2E fixtures and external booking or payment calls.

## Further Notes

The three tickets can proceed independently after implementation is authorized. A short response must signal any omitted content and tell the caller how to obtain it safely.
