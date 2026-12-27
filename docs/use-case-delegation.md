# Use-case delegation

Use this register only for explicitly assigned use cases with a canonical UC number. Booking has no assignments recorded here yet. Ordinary feature work follows the [planning workflow](../context/planning.md).

## Assignments

| UC | Delivery | Owner | Start condition | Feature artifacts |
| --- | --- | --- | --- | --- |

For each approved assignment, add a row with its two-digit UC identifier and a matching level-two heading beginning with that identifier and a colon. Link the approved spec, plan and task ledger in the final cell. Inspect the brief with `pnpm agent:context assignment --uc <id>` before dispatch.

## Delivery order and shared work

Identify prerequisites and owners for shared contracts, generated outputs and integration checks in the assignment brief. Use the [feature checkpoint](../context/active-feature.md) to resume existing work. A recorded assignment does not authorize implementation.
