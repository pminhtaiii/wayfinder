import asyncio
import json
import logging
from typing import AsyncIterator, Callable, Optional

from agent.chat_turn.command import ChatTurnCommand
from agent.chat_turn.events import (
    ActionHandoffEvent,
    ActionRequiredEvent,
    ChatTurnEvent,
    DoneEvent,
    DonePayload,
    ErrorEvent,
    ErrorPayload,
    FlightResultsEvent,
    TokenEvent,
    TokenPayload,
    ToolCallEvent,
    ToolResultEvent,
)
from agent.chat_turn.interpreter import GraphEventInterpreter, ProjectionBlockedException
from agent.chat_turn.resolver import ToolResultResolver
from agent.chat_turn.turn_lifetime import TurnLifetime
from agent.chat_turn.turn_persistence import TurnPersistence
from agent.chat_turn.turn_persistence import _persist_response as _persist_response
from agent.chat_turn.turn_setup import (
    admission_context,
    admit_message,
    gateway_required,
    load_snapshot,
    open_event_stream,
)
from agent.config import get_settings
from agent.guardrails.base import OutputGuardrailBlockedError, ValidatedInput
from agent.guardrails.gateway import OutputStreamSession
from agent.infrastructure.redis import get_redis_client
from agent.memory.conversation import (
    ContextBlockedException,
    ConversationMemory,
    MemoryPersistenceException,
    SessionNotFoundException,
)
from agent.observability.chat_observability import ChatTelemetry, safe_opaque_id
from agent.tools.nestjs_client import NestJSClient
from agent.trusted_search_snapshot import TrustedSearchSnapshotLifecycle, TrustedSnapshotRepository

logger = logging.getLogger("agent.chat_turn.coordinator")
guardrails_logger = logging.getLogger("agent.guardrails")

background_tasks: set[asyncio.Task] = set()


class TurnSessionCoordinator:
    """
    Transport-agnostic execution runner for a single chat turn.
    Manages session lifecycle, distributed fencing, LangGraph streaming,
    output guardrails, persistence, and telemetry.
    """

    def __init__(
        self,
        settings: object = None,
        graph: object = None,
        guardrails: object = None,
        queue_manager: object = None,
        redis_client: object = None,
        client_factory: Optional[Callable[..., object]] = None,
        telemetry: object = None,
        gateway: Optional[object] = None,
        require_gateway: bool = False,
        conversation_memory: Optional[ConversationMemory] = None,
    ):
        self._settings = settings
        self._graph = graph
        self._guardrails = guardrails
        self._queue_manager = queue_manager
        self._redis_client = redis_client
        self._client_factory = client_factory
        self._telemetry = telemetry
        self.gateway = gateway
        self.require_gateway = require_gateway
        self._conversation_memory = conversation_memory

    @property
    def _output_stream_session_type(self) -> type[OutputStreamSession]:
        return OutputStreamSession

    @property
    def _snapshot_lifecycle_type(self) -> type[TrustedSearchSnapshotLifecycle]:
        return TrustedSearchSnapshotLifecycle

    @property
    def conversation_memory(self) -> ConversationMemory:
        if self._conversation_memory is None:
            self._conversation_memory = ConversationMemory(
                settings=self.settings, gateway=self.gateway
            )
        return self._conversation_memory

    @property
    def settings(self) -> object:
        if self._settings is None:
            return get_settings()
        return self._settings

    @property
    def graph(self) -> object:
        if self._graph is None:
            from agent.graph.graph import graph

            return graph
        return self._graph

    @property
    def telemetry(self) -> object:
        if self._telemetry is None:
            return ChatTelemetry(logger)
        return self._telemetry

    def _get_redis_client(self) -> object:
        if self._redis_client is not None:
            return self._redis_client
        try:
            return get_redis_client()
        except Exception:
            return None

    def _create_client(
        self,
        token: str,
        trace_id: Optional[str] = None,
        correlation_id: Optional[str] = None,
    ) -> object:
        base_url = self.settings.NESTJS_API_URL
        if self._client_factory is not None:
            try:
                client = self._client_factory(
                    base_url=base_url,
                    token=token,
                    trace_id=trace_id,
                    correlation_id=correlation_id,
                )
            except TypeError:
                client = self._client_factory(base_url, token)
            if hasattr(client, "trace_id"):
                client.trace_id = trace_id
            if hasattr(client, "correlation_id"):
                client.correlation_id = correlation_id
            return client
        return NestJSClient(
            base_url=base_url,
            token=token,
            trace_id=trace_id,
            correlation_id=correlation_id,
        )

    async def _finalize_cleanup(
        self,
        turn: TurnLifetime,
        writes: TurnPersistence,
        code: str,
        message: str,
        *,
        detail: str | None = None,
        force: bool = False,
    ) -> ErrorEvent:
        partial_id = await turn.close(writes, force=force)
        return ErrorEvent(
            data=ErrorPayload(
                code=code,
                message=message or "An unexpected error occurred.",
                partialMessageId=partial_id,
                error=detail,
            )
        )

    async def run(
        self,
        command: ChatTurnCommand,
        validated_input: Optional[ValidatedInput] = None,
    ) -> AsyncIterator[ChatTurnEvent]:
        if gateway_required(self.require_gateway, self._settings) and self.gateway is None:
            yield ErrorEvent(
                data=ErrorPayload(
                    code="GUARDRAIL_CONFIGURATION_ERROR",
                    message=(
                        "Chat execution rejected: mandatory guardrail gateway is absent "
                        "or unconfigured."
                    ),
                )
            )
            return

        settings = self.settings
        telemetry = self.telemetry
        queue_manager = self._queue_manager
        redis_client = self._get_redis_client()
        graph = self.graph
        trace_id = safe_opaque_id(command.trace_id)
        correlation_id = safe_opaque_id(command.correlation_id)

        if validated_input is None and self.gateway is not None and command.message:
            admission = await admit_message(command, self.gateway)
            if isinstance(admission, ErrorEvent):
                yield admission
                return
            validated_input = admission

        client = self._create_client(
            token=command.token, trace_id=trace_id, correlation_id=correlation_id
        )
        session_id = command.session_id
        if not session_id:
            try:
                session_data = await client.create_session(title=None)
                session_id = session_data.get("id") or session_data.get("sessionId")
            except Exception:
                logger.error("nestjs_session_creation_failed")
                yield ErrorEvent(
                    data=ErrorPayload(
                        code="PERSISTENCE_ERROR",
                        message="Failed to initialize chat session.",
                        partialMessageId=None,
                    )
                )
                return

        user_message = (
            validated_input.content
            if validated_input is not None
            else (command.message or "Action confirmed")
        )
        writes = TurnPersistence(session_id, client, queue_manager, user_message)
        turn = TurnLifetime(session_id, queue_manager)
        force_persistence = False
        event_stream = None
        try:
            try:
                await turn.acquire(command.user_id, client)
            except Exception:
                logger.error("session_lock_acquisition_failed")
                yield ErrorEvent(
                    data=ErrorPayload(
                        code="PERSISTENCE_ERROR",
                        message="Could not acquire session lock.",
                        partialMessageId=None,
                    )
                )
                return

            context = admission_context(command, session_id)
            try:
                memory = await self.conversation_memory.get_context(
                    session_id=session_id, client=client, admission_context=context
                )
            except SessionNotFoundException:
                logger.error("chat_session_not_found")
                yield await self._finalize_cleanup(
                    turn, writes, "CHAT_SESSION_NOT_FOUND", "Chat session not found."
                )
                return
            except MemoryPersistenceException:
                logger.error("nestjs_memory_fetch_failed")
                yield await self._finalize_cleanup(
                    turn, writes, "PERSISTENCE_ERROR", "Failed to fetch chat session memory."
                )
                return
            except ContextBlockedException as exc:
                logger.warning(
                    "Unsafe historical conversation context blocked by guardrail gateway: %s",
                    exc.error_code,
                )
                yield await self._finalize_cleanup(
                    turn,
                    writes,
                    exc.error_code,
                    "Historical conversation context contains unsafe content.",
                )
                return

            snapshot, snapshot_state = await load_snapshot(
                command, session_id, redis_client, self._snapshot_lifecycle_type
            )
            telemetry.emit_safely(
                "snapshot_read",
                status=snapshot_state,
                trace_id=trace_id,
                correlation_id=correlation_id,
                fields={"outcome": snapshot_state},
            )

            factory = (
                self.gateway.stream_output
                if self.gateway is not None
                else self._output_stream_session_type
            )
            turn.pipeline = factory(
                context=context,
                config=getattr(settings, "output_guardrail", None),
                session_id=session_id,
            )
            if command.message:
                error = await writes.save_user(command.message)
                if error:
                    yield await self._finalize_cleanup(turn, writes, "PERSISTENCE_ERROR", error)
                    return

            event_stream = open_event_stream(
                graph, command, session_id, client, self.gateway, memory, snapshot
            )
            snapshot_lifecycle = (
                self._snapshot_lifecycle_type(TrustedSnapshotRepository(redis_client))
                if redis_client is not None
                else None
            )
            resolver = ToolResultResolver(snapshot_lifecycle=snapshot_lifecycle)
            turn_context: dict[str, object] = {
                "user_id": command.user_id,
                "session_id": session_id,
                "redis_client": redis_client,
                "snapshot_lifecycle": snapshot_lifecycle,
                "telemetry": telemetry,
                "trace_id": trace_id,
                "correlation_id": correlation_id,
            }
            interpreter = GraphEventInterpreter(resolver=resolver, context=turn_context)

            try:
                async for event in interpreter.interpret(event_stream, context=turn_context):
                    if isinstance(event, TokenEvent):
                        async for safe_chunk in turn.pipeline.process_token(event.data.content):
                            writes.response += safe_chunk
                            yield TokenEvent(data=TokenPayload(content=safe_chunk))
                    elif isinstance(event, (ToolCallEvent, ToolResultEvent, FlightResultsEvent)):
                        yield event
                    elif isinstance(event, (ActionRequiredEvent, ActionHandoffEvent)):
                        if queue_manager and not await queue_manager.validate_active_fence(
                            session_id
                        ):
                            logger.warning(
                                "stale_fence_action_required_emission_aborted"
                                if isinstance(event, ActionRequiredEvent)
                                else "stale_fence_handoff_emission_aborted"
                            )
                            yield await self._finalize_cleanup(
                                turn,
                                writes,
                                "PERSISTENCE_ERROR",
                                "The requested action could not be emitted because the session lease was lost.",
                            )
                            return
                        yield event
                        if isinstance(event, ActionRequiredEvent):
                            await turn.close()
                            return
                        telemetry.emit_safely(
                            "handoff_create",
                            status="created",
                            trace_id=trace_id,
                            correlation_id=correlation_id,
                            fields={"outcome": "created"},
                        )
                        force_persistence = True

            except ProjectionBlockedException as exc:
                if exc.error_code == "HANDOFF_FAILED":
                    telemetry.emit_safely(
                        "handoff_create",
                        status="rejected",
                        trace_id=trace_id,
                        correlation_id=correlation_id,
                        fields={"outcome": "rejected", "error_class": "handoff_rejected"},
                    )
                yield await self._finalize_cleanup(
                    turn,
                    writes,
                    exc.error_code,
                    exc.error_message,
                    detail=exc.error_detail,
                    force=force_persistence or exc.error_code == "HANDOFF_FAILED",
                )
                return

            async for safe_chunk in turn.pipeline.flush():
                writes.response += safe_chunk
                yield TokenEvent(data=TokenPayload(content=safe_chunk))

            if not (writes.response.strip() or force_persistence):
                logger.warning("empty_response_generated")
                return

            if queue_manager and not await queue_manager.validate_active_fence(session_id):
                logger.warning("stale_fence_completed_persistence_aborted")
                yield await self._finalize_cleanup(
                    turn,
                    writes,
                    "PERSISTENCE_ERROR",
                    "The response was generated but could not be saved.",
                )
                return

            try:
                agent_message_id = await writes.save_response()
            except Exception:
                logger.error("completed_response_persistence_failed")
                yield await self._finalize_cleanup(
                    turn,
                    writes,
                    "PERSISTENCE_ERROR",
                    "The response was generated but could not be saved.",
                )
                return

            await turn.close()
            yield DoneEvent(data=DonePayload(messageId=agent_message_id, sessionId=session_id))
            self.conversation_memory.schedule_compaction(
                session_id=session_id,
                client=client,
                total_count=memory.total_message_count,
                background_tasks=background_tasks,
            )

        except OutputGuardrailBlockedError as e:
            if hasattr(event_stream, "aclose"):
                await event_stream.aclose()
            guardrails_logger.warning(
                json.dumps(
                    {
                        "event": "security_block",
                        "session_id": session_id,
                        "guardrail_layer": e.layer,
                        "rule_name": e.rule,
                        "message": "LLM output blocked by guardrail",
                    }
                )
            )
            writes.response = e.partial_response or writes.response
            yield await self._finalize_cleanup(
                turn, writes, "OUTPUT_GUARDRAIL_BLOCKED", "Response was blocked for safety reasons."
            )

        except (asyncio.CancelledError, GeneratorExit):
            logger.warning("chat_turn_cancelled")
            await turn.cancel(writes)
            raise

        except Exception:
            logger.error("chat_turn_execution_failed", exc_info=True)
            yield await self._finalize_cleanup(
                turn, writes, "LLM_ERROR", "The AI model encountered an error. Please try again."
            )

        finally:
            await turn.close()
