# Booking context

Start with the [workflow pipeline](workflow.md#workflow-pipeline) for a change. It distinguishes maintenance, new scope and approved implementation. For a lookup, go straight to the relevant page below.

| I need to… | Read |
| --- | --- |
| Understand user journeys | [Product](project-overview.md) |
| Trace a request across services | [Architecture](architecture.md) |
| Trace payment recovery, chat cleanup or scanner decisions | [Payment compensation](../apps/api/src/payment-fulfillment/confirmation/compensation.ts), [turn lifetime](../apps/agent/src/agent/chat_turn/turn_lifetime.py) or [finding policy](../scripts/security/sast/policy.mjs) |
| Find the last feature checkpoint | [Current checkpoint](active-feature.md) or [milestones](progress-checker.md) |
| Check branch and task ownership | [Input readiness](workflow.md#input-readiness) and [shared assignments](active_task.md) |
| Coordinate several tickets | [Agent coordination](workflow.md#agent-coordination) and [local campaigns](workflow.md#local-campaigns) |
| Prepare a requested PR | [Branch conventions](../docs/agents/pr-conventions.md) and [publication](../docs/agents/pr-workflow.md) |
| Define or review feature scope | [Planning](planning.md) and [planning review](planning.md#planning-review) |
| Edit code or configure integrations | [Standards](code-standards.md) and [libraries](library-docs.md) |
| Run a suite or find a coverage gap | [Testing](testing.md) |

Keep implementation facts here. Decisions belong in [ADRs](../docs/adr/), scope in `specs/`, and run logs in ignored session storage.
