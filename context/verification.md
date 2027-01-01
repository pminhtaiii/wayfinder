# Verification

Use this page to decide what a test can prove. For commands, prerequisites and CI job selection, see [Testing](testing.md). For rules that must survive a change, see [Invariants](invariants.md).

For a legacy feature, run `pnpm agent:context handoff --tasks specs/<feature>/tasks.md` to list the overview (`verification.md`), numbered phase records (`verification-phase2.md`) and slice records (`slice-6-2-verification.md`) beside the ledger. Check each record’s scope and commit before relying on its results.

## Start with the claim

Write one observable outcome for each acceptance criterion. Name the actor, initial state, action and expected result. Include what must remain unchanged on failure. Choose the smallest check that can observe the outcome, then add a broader check when the claim crosses a dependency that the first check replaces.

| Claim | Evidence to collect | What remains unproven |
| --- | --- | --- |
| A business rule accepts or rejects an input | Exercise the public operation with a valid case and a nearby invalid case. Check the decision and any forbidden write. | A pure calculation cannot prove persistence. |
| A transition is atomic or safe to retry | Use a disposable database. Observe committed state after success, failure and replay. For a race, overlap competing calls and check the final durable result. | Sequential mocks cannot demonstrate transaction isolation. |
| A provider failure is handled | Use a controlled adapter. Inspect the request, simulated response or timeout, recorded attempts and resulting recovery state. | A simulator cannot establish live provider behavior. |
| A user can complete a journey | Exercise the browser flow and observe the visible outcome. If persistence matters, reload or read back through the application. List intercepted routes. | A mocked response proves only the part of the journey that ran. |
| A refactor preserves behavior | Compare the same cases before and after. Include failure paths, ordering and side effects. For moved tests, compare discovered cases and check runner selection. | A green run can hide a suite that stopped being discovered. |
| Agent instructions or tooling work | Run the context validator and exercise the documented command in a disposable checkout, including its refusal path when relevant. | Valid links alone cannot establish command behavior. |

## Check file size before staging

Run `pnpm run check:file-size -- <paths...>` from the repository root to estimate working file sizes before Git filters and newline conversion. Every requested path shows its size and growth, including files below the advisory threshold and excluded files with their reasons. Run `pnpm run check:file-size -- --tracked` to list only advisories, warnings and blockers using exact index measurements. Add `--json` to the tracked command for every regular file, exclusion reasons and counts. Both modes are read-only. Growth compares bytes at the same path in HEAD, starting from zero for new destinations.

The report shows an advisory at 18,000 bytes for default-limit implementation and context. Above 20,000 bytes, split those files by responsibility. Large tests only warn. Keep coverage and group related cases. The inventory includes unchanged paths and exact merge reuse, even when the hook would skip them. Findings exit successfully. Invalid arguments and failed reads exit nonzero. Run `pnpm run check:staged-size` for the staged decision.

## Worked example · cancellation timeout

With a synthetic booking and controlled providers, make the supplier time out after receiving cancellation. Check the returned outcome, reload the booking and inspect the payment simulator for zero refund attempts. Then simulate confirmed cancellation and replay the same recovery event. Check the resulting obligation and verify that replay creates no duplicate reimbursement. Report which dependencies were simulated. Keep external booking and payment effects disabled.

## Decide what to report

- **Verified** means the observed outcome matches the criterion on the stated candidate. Name the command, result and evidence location.
- **Failed** means the observed outcome contradicts the criterion. Preserve the first failure and record what changed before a rerun. A passing retry alone does not explain an intermittent failure.
- **Unverified** covers missing prerequisites, skipped checks, timeouts and checks that never exercised the claimed behavior. Identify the missing observation and the next useful check.

Keep raw output in the [managed session](workflow.md#active-task-handoff). Use synthetic identifiers and redact sensitive data. A concise handoff names the candidate, criterion, expected and observed outcomes, command and exit code, replaced dependencies and remaining gaps. Follow the [merger instructions](../docs/agents/task-verification.md) for independent acceptance.
