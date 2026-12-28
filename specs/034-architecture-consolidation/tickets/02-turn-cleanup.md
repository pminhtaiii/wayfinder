# 02: Release chat resources once per owned turn

**What to build:** A chat user can continue after completion, interruption or failure without a stale turn releasing the next turn’s lease.

**Blocked by:** None (can start immediately)

**Status:** in-progress

[Stories 6–7 and 10](../spec.md#user-stories) · [Decisions and authorization](../contracts/decisions.md)

## Acceptance

- [x] On success observe existing persistence and event order, pipeline cleanup and one owned release before DoneEvent. A turn that never acquires a lease must never release it.
- [ ] Interrupt during streaming, persistence and cleanup. Preserve shielded cleanup and propagate cancellation. Verify bounded release on timeout and no second attempt from finally after release has started.
- [x] Inject model and persistence failures. Compare terminal events and stored messages with the baseline. An error must not become a successful completion.
- [x] Interleave two sessions and then two request IDs in one session. A delayed exit may release only its own acquired pair. Check the other turn can still complete with its own messages.
- [x] Run the [complete staged checks](../contracts/decisions.md#isolation-and-verification) with the split included. Each implementation file fits 20,000 bytes. Preserve existing tests and hook behavior.

## Ownership and verification

Under `apps/agent/src/agent/chat_turn/` own coordinator.py, new turn_lifetime.py, turn_setup.py and turn_persistence.py. Also own new apps/agent/tests/test_turn_cleanup.py. Keep all other files read-only. Coordinate any expansion first.

Let one owner handle the pipeline and queue lease for each turn. Keep event ordering with the coordinator. Isolate setup and persistence where necessary to meet the size gate. Use deterministic barriers and fake queues.

Add independent characterization cases first. Run these checks before and after extraction with external effects disabled. Stop on baseline conflicts with the agreed safeguards.

```powershell
$env:PYTHONPATH = "$PWD/tests/ci/python;$PWD/apps/agent/src"
uv run --package agent pytest apps/agent/tests/test_chat_turn_runner.py apps/agent/tests/test_turn_cleanup.py -m "not redis_integration"
uv run --package agent ruff check apps/agent/src/agent/chat_turn apps/agent/tests/test_turn_cleanup.py
```

## Local verification

The focused suites passed 45 tests with one existing skip. A separate baseline test interrupted release after both messages persisted and the pipeline closed. Cancellation propagated, but the queue received two release attempts for the same session and request. The split preserves this behavior. Before closing, decide whether all exits should await the same shielded cleanup task and verify that interruption results in one bounded release.
