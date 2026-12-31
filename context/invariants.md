# Invariants

Use this index before changing a booking flow. Pick the rows affected by the change and follow their source links. The linked decisions define the rules. Check the implementation and [verify the behavior](verification.md) before reporting that a rule holds.

## Money and booking state

| Change | What must stay true | Where to look |
| --- | --- | --- |
| Cancellation | Confirm supplier cancellation before starting reimbursement. A timeout leaves the supplier outcome uncertain. | [Cancellation and Cancellation Pending](../CONTEXT.md), [failure handling](../docs/adr/research-cancellation-and-refund-failure-handling.md) |
| Refunds | Refund Settlement records a verified transaction, applies its ledger reversal and updates the obligation and payment together. It never initiates another refund. | [Refund Settlement and Cancellation Refund Obligation](../CONTEXT.md) |
| Payment confirmation and recovery | Replaying the same operation must not create a second charge or supplier order. Keep provider calls outside database transactions. | [Fulfillment principles](architecture-principles.md), [compensation logic](../apps/api/src/payment-fulfillment/confirmation/compensation.ts) |
| Booking state | Apply transitions through the owning workflow. Check the authoritative booking before treating a downstream projection as current. | [Booking workflow](../docs/adr/research-booking-workflow-decisions.md), [projection decisions](../docs/adr/research-booking-projection-event-driven-grilling-session.md) |

## Authority and privacy

| Change | What must stay true | Where to look |
| --- | --- | --- |
| Chat and tools | The runtime checks identity, capability, session state and arguments before acting on a model request. Model text alone cannot authorize a booking or payment. | [Runtime authority and trust](architecture-principles.md), [tool validation](../docs/security/tool-boundary-validation.md) |
| Browser and server | Keep backend bearer tokens, private service keys and supplier credentials out of browser code and responses. Check ownership on the server. | [Credential and trust rules](architecture-principles.md), [implementation standards](code-standards.md) |
| Diagnostics and tests | Use synthetic travelers and controlled providers. Keep credentials, tokens, traveler details and raw provider payloads out of evidence. | [Diagnostics rules](code-standards.md), [testing guide](testing.md) |

## When sources disagree

Identify the exact transition, owner and observable outcome in dispute. Compare the approved decision with the implementation and a focused test. Record the discrepancy in the handoff. If the decision is unresolved, leave that claim open and avoid any external effect.
