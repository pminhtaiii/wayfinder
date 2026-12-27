# Decisions and authorization

## Authority

The user endorsed the three architecture recommendations and requested local planning and tickets. The existing saga, turn runner and scanner checks from the review are the verification points. Scope covers reuse of logic between callers, with independent per-request state. No new tenant abstraction is assumed. The user subsequently authorized local implementation and verification of all three tickets. External issue creation, publication, merge and deployment remain unapproved. Readiness only describes dependencies.

## Baseline

Plan against origin/main at c912adcd. The earlier review used a5bf6915. Main lacks the reviewed branch's Provider Operation implementation and fulfillment workflow repository. Do not import that branch or rely on its additional checkpoints. If the base changes, compare the recovery flows before starting 01. Preserve the [payment design](../../../docs/adr/research-payment-module-deepening-grilling-session.md) and [turn decomposition](../../../docs/adr/research-chatturnrunner-decomposition-grilling-session.md).

## Payment evidence

- Keep the authenticated user bound to the Payment's Booking Intent, canonical Booking and existing confirmation idempotency key. Preserve key scope, request matching, ownership fencing and replay caching. Use the persisted Payment amount and currency and existing trusted booking evidence. Never accept browser totals as authority.
- Distinguish the caller's 202 PENDING from durable checkpoints. Only committed completion supports a final replay. Preserve checkpoint order, payment events and the transaction that completes the key. Compare gateway calls separately from database writes.
- Keep evidence acquisition specific to each path. Share the decision only where preconditions match. Recheck ownership before effects and payment state inside the existing transaction. A lost owner stops. A successful capture precludes destructive compensation. Ambiguity alone cannot justify cancellation. Pending or denied supplier cancellation is not confirmation. Preserve existing recovery behavior after a partial write or gateway failure.
- If characterization reveals a conflict with these safeguards, document the exact simulated trace without customer data and escalate separately. No silent policy change.

## Isolation and verification

For chat, scope cleanup to the acquired session and request pair. Keep transport formatting outside turn cleanup. For scans, retain explicit comparison inputs, current default comparison, fail-closed errors and mode-specific detection. Do not make fallback detection equivalent to the primary scanner by weakening either one.

Use synthetic inputs and local doubles. Preserve E2E assertions, fixtures and runners. Before accepting each ticket inspect the complete staged path list, including new files, and run the following from the worktree root.

```powershell
git diff --cached --name-status
git diff --cached --check
node scripts/ci/check-staged-file-size.mjs
```

Compare the list with ticket ownership. Require all intended implementation files present and at most 20,000 Git bytes each. No bypasses, generated labels, exception changes or relocation to exempt paths. Keep evidence in managed session storage. Recheck ticket dependencies before updating Status.
