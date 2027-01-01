# Booking context

Start with the [workflow pipeline](workflow.md#workflow-pipeline) for a change. It distinguishes maintenance, new scope and approved implementation. For a lookup, go straight to the relevant page below. Open area guides only when the task touches that area.

| I need to… | Read |
| --- | --- |
| Understand user journeys | [Product](project-overview.md) |
| Trace a request across services | [Topology](architecture.md), [subsystems and data](architecture-subsystems.md) or [trust and failure handling](architecture-principles.md) |
| Trace payment recovery, chat cleanup or scanner decisions | [Payment compensation](../apps/api/src/payment-fulfillment/confirmation/compensation.ts), [turn lifetime](../apps/agent/src/agent/chat_turn/turn_lifetime.py) or [finding policy](../scripts/security/sast/policy.mjs) |
| Check delivery progress | [GitHub Issues](https://github.com/pminhtaiii/wayfinder/issues) |
| Check branch and task ownership | [Input readiness](workflow.md#input-readiness) and [shared assignments](workflow.md#active-task-handoff) |
| Coordinate several tickets | [Agent coordination](workflow.md#agent-coordination) and [local campaigns](workflow.md#local-campaigns) |
| Prepare a requested PR | [Branch conventions](../docs/agents/pr-conventions.md) and [publication](../docs/agents/pr-workflow.md) |
| Define or review feature scope | [Planning](planning.md) and [planning review](planning.md#planning-review) |
| Edit code | [Shared standards](code-standards.md) · [Backend standards](standards-backend.md), [Web standards](standards-web.md), [Integration standards](standards-integrations.md) |
| Use a library | [Library guide](library-docs.md) · [Backend and storage](libraries-backend.md), [Flight and payment providers](libraries-providers.md), [Web and shared schemas](libraries-web.md), [Agent libraries](libraries-agent.md), [Security verification](libraries-security.md) |
| Find the rules a change must preserve | [Invariants](invariants.md) |
| Decide what evidence is sufficient | [Verification](verification.md) |
| Run a suite or find a coverage gap | [Testing](testing.md) |

Keep implementation facts here. Decisions belong in [ADRs](../docs/adr/), scope in `specs/`, and run logs in ignored session storage.
