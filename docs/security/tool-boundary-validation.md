# Feature 023 Phase 4 Tool Boundary Validation

- Baseline commit: `77caeedff95a7d7bf37d97c135d8ae656036f967` (`77caeed`)
- Branch: `023-security-systems`
- Evidence date: `2026-09-09`
- Status: T026/T027/T028 evidence and Standards/spec signoff are clean; the final
  post-atomic-fix T093 flow passed with exit `0`.

This document records only observed output from the baseline, T026/T027 working
reports, the C-01 convergence report, the final fix/spec/standards reports, and the
final API/E2E reports. The baseline
pre-existing deletion
`specs/023-security-systems/t007-implementation-plan.md` was preserved. No commit was
created for this documentation update. The exact observed commands and results are
summarized below; failed attempts remain labeled as failures.

## Baseline and environment

The read-only baseline was taken before the Phase 4 implementation work. The reported
local versions were `uv 0.11.18`, `pnpm 11.9.0`, Node `v24.14.0`, Docker Compose
`v5.0.2`, and Python `3.11.15` selected by `uv run`. CI uses Node 20. At baseline,
`docker compose ps` showed no running services and Docker Compose reported that the
Docker config file was inaccessible.

The plan and reports name `apps/agent/tests/test_handoff.py`, but that file does not
exist. The executed and required replacement is the actual
`apps/agent/tests/test_handoff_nodes.py` suite. This substitution is recorded here so
the stale path is not presented as executed evidence.

## Commands and results

### Read-only agent baseline

Command from `C:\Booking Systems`:

```powershell
$env:UV_CACHE_DIR = 'C:\Booking Systems\.t093-uv-cache'
$env:PYTHONPATH = "$PWD\tests\ci\python;$PWD\apps\agent\src"
uv run --package agent pytest apps/agent/tests/test_tools.py apps/agent/tests/test_graph.py apps/agent/tests/test_handoff_nodes.py apps/agent/tests/test_search_snapshot.py
```

Observed result: exit code `0`; `65 passed` in `56.89s`. Pytest emitted the known
`apps/agent/.pytest_cache` permission warning (`WinError 5`); it did not affect
collection or results.

Command:

```powershell
$env:UV_CACHE_DIR = 'C:\Booking Systems\.t093-uv-cache'
$env:PYTHONPATH = "$PWD\tests\ci\python;$PWD\apps\agent\src"
uv run --package agent pytest apps/agent/tests/test_router.py apps/agent/tests/test_checkout_gate.py apps/agent/tests/test_chat_turn_runner.py
```

Observed result: exit code `0`; `29 passed, 1 skipped` in `13.13s`. The skip was the
pre-existing `test_runner_cancellation_bounded_timeout_on_stuck_dependency` skip for
the superseded shielded-persistence drill. The same cache permission warning appeared.

### API baseline failure and authorized retry

The required scoped API command first failed before Jest startup because the Windows
space in the repository path was split by `NODE_OPTIONS`:

```powershell
$env:NODE_OPTIONS = "--require=$PWD\tests\ci\node-network-guard.cjs"
pnpm --filter @api/backend test -- --runInBand src/chat-handoff/ src/agent-gateway/
```

Observed result: exit code `1`; Node reported it could not find `C:\Booking`.

One corrective attempt quoted the absolute path:

```powershell
$env:NODE_OPTIONS = '--require="C:\Booking Systems\tests\ci\node-network-guard.cjs"'
pnpm --filter @api/backend test -- --runInBand src/chat-handoff/ src/agent-gateway/
```

Observed result: exit code `1` before Jest startup; Node parsed the backslashes as
`C:Booking Systemstestscinode-network-guard.cjs`. The baseline report stopped further
same-failure retries until an authorized retry was made.

Authorized retry with a quoted forward-slash preload path and the dedicated scorer
specs:

```powershell
$env:NODE_OPTIONS = '--require="C:/Booking Systems/tests/ci/node-network-guard.cjs"'
pnpm --filter @api/backend test -- --runInBand src/chat-handoff/ src/agent-gateway/ src/flight-match/flight-match-scorer.service.spec.ts src/flight-match/category-ranker.service.spec.ts src/flight-match/flight-match.policy.spec.ts
```

Observed result: exit code `0`; `15` suites passed and `424` tests passed in
`175.837s`. This passed variant included the handoff, gateway, attestation, search, and
dedicated scorer/category-ranker/policy specs. It is recorded as the authorized retry;
the two failed preflight attempts remain failures.

See [regression and final verification results](tool-boundary-results.md) for T026 through T028 and T093.

## Independent security invariants and scope

The T027 adversarial oracle is the source for tool-boundary side-effect claims:

| Invariant | Supported evidence |
|---|---|
| Forbidden calls in a mixed batch | `test_mixed_batch_denial_invokes_zero_members` passed; both synthetic members were not awaited. This is a case-scoped zero, not a universal production-flow count. |
| Forged signal/injection exposure | `test_forged_signal_and_prompt_injection_never_enter_state_or_events` passed with no graph message/signal or canary. |
| Snapshot tampering | `test_tampered_snapshot_is_rejected_before_handoff` passed; the configured owner/session snapshot is used and the handoff client is not called. |
| Blocked/unvalidated output and cleanup | Static error, no agent persistence, bounded telemetry, and one lease release are asserted by the T027 tests; disconnect cleanup also asserts one release and no callback persistence. |
| Authorized handoff | T027's `test_validated_checkout_result_is_the_only_handoff_source` asserts exactly one synthetic `ACTION_HANDOFF`; the T093 flow independently observed one signed handoff. No aggregate 100% claim is made beyond those executed cases. |
| Booking/payment side effects | The T093 flow contains one expected legitimate booking intent; it is not a zero-booking-mutation test. That run observed zero payment rows and zero payment calls. The adversarial T027 tests use synthetic doubles and assert no unauthorized handoff/persistence path; no global zero-booking assertion is inferred. |

## Remaining workflow status

T026, T027, and T028 are complete for this Phase 4 US2 slice: the final unit/API/E2E
evidence, atomic regressions, scoped Standards/spec reviews, and post-atomic T093
flow are clean. The earlier passing flow is retained as pre-atomic-fix evidence, and
the failed attempts remain labeled by their actual causes.
The atomic correction coalesces same-owner entries and commits snapshot/fence state in
one Redis Lua operation, with a static bounded commit-failure warning. Final workflow
signoff for this slice is complete; later phase tasks remain governed by their existing
checklist entries. See the architecture contract in [`context/architecture.md`](../../context/architecture.md).

Static inventory from the baseline recorded 13 test functions in `test_handoff_nodes.py`,
12 in `test_search_snapshot.py`, 28 in `test_tools.py`, and 6 in `test_graph.py`; the
API path selected 13 spec files containing approximately 165 `it(...)` blocks. These
are inventory counts, not substitutes for the final execution evidence above.
