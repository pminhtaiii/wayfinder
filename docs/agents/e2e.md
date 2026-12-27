# Booking end-to-end checks

Follow [local setup and test boundaries](../../context/testing.md). For a local handoff report the executed checks, their outcomes and any blocked services. Local verification does not require GitHub.

## Protect existing evidence

Obtain explicit approval before editing, deleting or moving existing browser tests, assertions, fixtures, runners or enforcement rules. Describe the affected behavior. Add new tests independently. Never weaken an expectation to make a run pass.

For a published PR, the [policy](../../scripts/ci/e2e-policy.mjs) from the base commit determines which changes require human sign-off. For those changes the human PR author posts a standalone `/approve-e2e <full-head-sha>` on the PR and reruns failed checks. Use `/revoke-e2e <full-head-sha>` to withdraw approval. The latest matching decision must be unedited and each new head needs its own approval. Agents cannot sign off for the author. Merge authority is separate.

## Verify completion

Relevant changes run [End-to-end run](../../.github/workflows/end-to-end.yml). Check the jobs for the current PR and commit.

| Job | Evidence |
| --- | --- |
| `e2e-policy` | Protected changes and relevance |
| `e2e-core` | Frontend characterization and browser checkout through Nest controllers |
| `e2e-integration` | Service smoke and sanity checks |
| `e2e-chat-system` | T093 chat and intent persistence using disposable PostgreSQL, Redis and a local model fixture |

Missing, skipped or failed jobs for relevant changes leave the PR unverified. A manual run or a different PR at the same commit cannot replace that evidence. Use `pnpm test:contributors` for offline workflow checks.
