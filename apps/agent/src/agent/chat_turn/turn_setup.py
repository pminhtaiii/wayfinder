"""Request-scoped admission, snapshot lookup and graph inputs."""

import logging

from agent.agents.chat_agent import format_messages
from agent.chat_turn.command import ChatTurnCommand
from agent.chat_turn.events import ErrorEvent, ErrorPayload
from agent.guardrails.base import AdmissionContext, ValidatedInput
from agent.guardrails.output_pipeline import payload_free_config
from agent.trusted_search_snapshot import (
    SnapshotOwner,
    TrustedSearchSnapshotLifecycle,
    TrustedSnapshotRepository,
)

logger = logging.getLogger("agent.chat_turn.coordinator")


def gateway_required(required: bool, settings: object) -> bool:
    if required:
        return True
    value = getattr(settings, "REQUIRE_GUARDRAIL_GATEWAY", None)
    if isinstance(value, str):
        return value.lower() in ("true", "1", "yes")
    return value is True


def admission_context(command: ChatTurnCommand, session_id: str | None) -> AdmissionContext:
    return AdmissionContext(
        user_id=command.user_id,
        chat_session_id=session_id or "unassigned",
        trace_id=command.trace_id or "trace-default",
        correlation_id=command.correlation_id,
        policy_version="2026-09-05",
    )


async def admit_message(command: ChatTurnCommand, gateway: object) -> ValidatedInput | ErrorEvent:
    context = admission_context(command, command.session_id)
    try:
        decision = await gateway.validate_input(context, command.message)
    except Exception:
        code = "GUARDRAIL_INPUT_INJECTION"
    else:
        if decision.status != "BLOCK":
            return decision.validated_data
        code = decision.response_key or "GUARDRAIL_INPUT_BLOCKED"
    return ErrorEvent(
        data=ErrorPayload(code=code, message=f"Input rejected by security guardrail: {code}")
    )


async def load_snapshot(
    command: ChatTurnCommand,
    session_id: str,
    redis_client: object,
    lifecycle_type: type[TrustedSearchSnapshotLifecycle],
) -> tuple[dict | None, str]:
    if redis_client is None:
        return None, "unavailable"
    try:
        owner = SnapshotOwner(user_id=command.user_id, chat_session_id=session_id)
        lifecycle = lifecycle_type(TrustedSnapshotRepository(redis_client))
        snapshot = await lifecycle.load_active(owner)
        if snapshot:
            return snapshot.model_dump(mode="json"), "hit"
        return None, "miss"
    except Exception:
        logger.debug("trusted_snapshot_lookup_failed")
        return None, "unavailable"


def open_event_stream(
    graph: object,
    command: ChatTurnCommand,
    session_id: str,
    client: object,
    gateway: object,
    memory: object,
    snapshot: dict | None,
):
    config = {
        "configurable": {
            "thread_id": session_id,
            "user_id": command.user_id,
            "nestjs_client": client,
            "trusted_snapshot": snapshot,
            "guardrail_gateway": gateway,
        }
    }
    messages = format_messages(
        history=memory.history,
        current_message=command.message or "",
        summary=memory.summary,
    )
    initial_state: dict[str, object] = {
        "messages": messages,
        "iteration_count": 0,
        "pending_confirmation": None,
        "handoff_required": False,
        "trusted_snapshot": snapshot,
    }
    if command.action_required:
        initial_state["action_required"] = command.action_required
    if command.action_type:
        initial_state["action_type"] = command.action_type
    if command.action_payload:
        initial_state["action_payload"] = command.action_payload

    return graph.astream_events(initial_state, config=payload_free_config(config), version="v2")
