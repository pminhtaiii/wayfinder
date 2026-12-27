# Verification evidence guide

## Local timeout escalation

Record the exact check, inputs, elapsed time, partial output and termination status. Treat a timeout as inconclusive. Report the blocker and follow the repository recovery policy. Only use a remote check when authorized and when its revision and scope match the change.

## Focused compiled boundaries

Use [Booking test commands](../../context/testing.md). Build required shared types or generated clients before dependent checks. Distinguish focused evidence from full-stack results.

## Retained verification evidence

Use the following receipt format only for explicitly requested independent verification. Ordinary local completion uses the task’s applicable checks and recorded results.

Freeze a clean committed candidate. In the ignored managed session, the coordinator pins an immutable schema-v1 manifest and retains its SHA-256 separately from worker-controlled evidence. The manifest contains:

- `head`: full current commit SHA.
- `coordinator`: `{ owner, agentId }`; `implementers`: a nonempty array of the same shape, including the coordinator when it authored changes.
- `merger`: `{ owner, task, session, agentId }`, matching its registered worker assignment in this checkout and session. Its owner and host agent ID differ from the coordinator and every implementer. The coordinator is also registered in the same session.
- Nonempty `sources` and `inputs`: `{ path, sha256 }` arrays naming the approved acceptance sources and relevant implementation/test/configuration files.
- `criteria`: `{ id, source, expected, allowedTiers, requiredChecks }` entries. `source` names a pinned source path; `expected` is the factory-owned outcome, and `requiredChecks` lists exact check IDs. Preserve these criteria across repairs.

The merger supplies a separate schema-v1 receipt containing `head`, `manifestSha256`, and `criteria`. Each result has `{ id, status, tier, observed, checks }`; statuses are `passed`, `failed`, `blocked`, or `not-run`. Each check has `{ id, status, command, exitCode, artifacts }`, with artifacts as `{ path, sha256 }`. A passing criterion requires every declared check to pass with exit 0 and nonempty retained artifacts. Missing criteria appear as `not-run`; failure or inconclusive evidence can be recorded but cannot complete the assignment. For a CI-deferred criterion retain the exact-head job URL and relevant output as artifacts after CI actually runs; pending CI supplies no pass.

```powershell
node scripts/agents/pr-workflow.mjs record-verification --manifest .agent-work/<date>/<session>/verification-manifest.json --manifest-sha256 <coordinator-retained-sha256> --receipt .agent-work/<date>/<session>/merger-evidence.json
```

Recording and completion check the clean current head, source/input hashes, registry binding, manifest/receipt hashes and artifact bytes. Paths stay in the checkout and cross no symbolic links. Completion re-reads the retained evidence; changing the head, manifest, receipt, source, input or artifact requires affected verification against the new candidate. Use a new artifact path rather than overwriting dispatched evidence. `status` exposes the stored criterion summary separately from publication/CI status; it is not a fresh artifact validation. A historical review or CI result cannot be repinned to claim a new run.

This is trusted local coordinator accounting. The registry and supplied host IDs are not host-authenticated attestations, and a hash cannot determine whether a claimed observation is true. Independent behavioral verification and semantic review remain necessary. Workers report missing scope or judging-material gaps rather than changing the manifest to obtain a pass.
