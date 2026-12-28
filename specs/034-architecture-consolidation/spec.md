# 034 · Consolidate decisions in fulfillment, chat and static analysis

## Problem Statement

A traveler whose payment confirmation times out can receive a pending response while work continues. Both the live path and the background handler decide when to compensate. If those decisions diverge, timing can change what happens to the booking. Chat has a similar maintenance risk when different exits release the same session lease. Separately, contributors must touch a large scanner command to change how findings are evaluated.

At main c912adcd, the saga is 57,956 bytes, the turn coordinator 40,720 and the scanner runner 67,115. Changing any one in place exceeds the Git hook's 20,000-byte limit. These are maintenance risks. This review establishes no production incident.

## Solution

Give each decision one owner within its existing runtime. Use the same compensation rules for equivalent evidence, one resource lifetime per turn and one policy for comparable scanner findings. Keep the public results and the hook intact. A traveler can retry a pending confirmation or start a new conversation without inheriting another request's state.

## User Stories

1. As a traveler, I want a completed retry to return the original result so I avoid a second order or charge.
2. As a traveler, I want a slow confirmation to stay pending so I can distinguish delay from failure.
3. As a traveler, I want late capture evidence respected so recovery cannot undo a successful payment.
4. As a booking owner, I want another account's request refused before it changes my booking.
5. As a traveler, I want uncertain cancellation kept distinct from confirmed cancellation so the system records only supported outcomes.
6. As a chat user, I want the previous turn cleaned up before completion so I can send the next message.
7. As a chat user, I want a disconnect or model failure to clean up only my turn so other sessions continue.
8. As a contributor, I want scan scope, findings and exit codes to remain predictable across supported scan modes.
9. As a reviewer, I want expired exceptions and protected findings enforced so a refactor cannot hide failures.
10. As a maintainer, I want each edited implementation file to pass the existing hook so future changes can stay small.

## Implementation Decisions

Follow [the scope and authorization record](contracts/decisions.md). Reuse behavior across callers. Keep credentials, transaction handles, payment evidence, messages, lease tokens and scan inputs local to the invocation. Preserve the concrete saga, turn event stream and scanner command. No shared runtime across TypeScript, Python and Node tooling.

Each ticket includes its entry point and the complete extraction needed for that entry point to pass the hook. Small independent tests may land first. Avoid intermediate commits that require an oversized edited file. New modules should own a decision or resource lifetime. Keeping a stable import for compatibility is acceptable.

## Testing Decisions

| Stories | Observable check | Limits of evidence |
| --- | --- | --- |
| 1–5 | [01 Payment](tickets/01-payment-compensation.md) compares confirmation results, mocked durable writes and gateway calls across replay, timeout and failure. | Substitutes cannot prove live settlement or database isolation. |
| 6–7 | [02 Chat](tickets/02-turn-cleanup.md) observes runner events, persistence and lease calls under concurrent turns and cancellation. | In-memory doubles cannot prove Redis failover or browser rendering. |
| 8–9 | [03 Scanner](tickets/03-scan-policy.md) checks command results and finding decisions on deterministic inputs. | Local fixtures cannot prove hosted enforcement. |
| 10 | Every ticket checks staged blob sizes and whitespace with its entire change staged. | An empty index proves nothing about the proposed split. |

Start with a characterization test on the original implementation. Reuse existing suites unchanged. Establish expected behavior independently of extracted helper names. If an invariant fails before extraction, isolate the defect and stop that slice for a decision before changing semantics.

## Out of Scope

New tenancy or session storage, cross-account data sharing, gateway calls to real providers, new compensation or retry policy, schema migrations, UI changes, broad cleanup of the remaining oversized files, changes to scanner rules, hook exceptions or test runners.

## Further Notes

Start with payment for the highest consequence decision. Chat and scanner work have no dependency on it. Keep scanner maintenance separately reviewable. Each ticket's Status is the ledger. Recheck ownership and the base before dispatch.
