# Booking context

Pick one starting point and follow links as needed.

| I need to… | Read |
| --- | --- |
| Understand user journeys | [Product](project-overview.md) |
| Trace a request across services | [Architecture](architecture.md) |
| Trace payment recovery, chat cleanup or scanner decisions | [Payment compensation](../apps/api/src/payment-fulfillment/confirmation/compensation.ts), [turn lifetime](../apps/agent/src/agent/chat_turn/turn_lifetime.py) or [finding policy](../scripts/security/sast/policy.mjs) |
| Resume an authorized feature | [Current checkpoint](active-feature.md) or [milestones](progress-checker.md) |
| Resume contributor work | [Input readiness](workflow.md#input-readiness) and [shared assignments](active_task.md) |
| Prepare several tickets | [Local campaigns](workflow.md#local-campaigns) |
| Prepare a requested PR | [Branch conventions](../docs/agents/pr-conventions.md) and [publication](../docs/agents/pr-workflow.md) |
| Plan a change | [Planning](planning.md) |
| Implement or coordinate | [Workflow](workflow.md) and [shared assignments](active_task.md) |
| Edit code or configure integrations | [Standards](code-standards.md) and [libraries](library-docs.md) |
| Run a suite or find a coverage gap | [Testing](testing.md) |

Keep implementation facts here. Decisions belong in [ADRs](../docs/adr/), scope in `specs/`, and run logs in ignored session storage.
