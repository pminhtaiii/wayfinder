"""Fenced writes for one chat turn, including interrupted responses."""

import asyncio
import logging
from dataclasses import dataclass

logger = logging.getLogger("agent.chat_turn.coordinator")


async def _persist_response(
    client: object,
    session_id: str,
    user_msg: str,
    response_text: str,
    user_already_persisted: bool = False,
    use_shield: bool = False,
    queue_manager: object = None,
) -> dict[str, object]:
    """
    Persists the user and agent messages as a batch.
    Revalidates active fence if queue_manager is provided before performing persistence.
    Returns the batch result dictionary.
    """
    if queue_manager is not None:
        is_valid = await queue_manager.validate_active_fence(session_id)
        if not is_valid:
            logger.warning("stale_fence_persistence_aborted")
            raise RuntimeError("Session fence is no longer active")

    if user_already_persisted:
        payload = [{"sender": "AGENT", "type": "STANDARD", "content": response_text}]
    else:
        payload = [
            {"sender": "USER", "type": "STANDARD", "content": user_msg},
            {"sender": "AGENT", "type": "STANDARD", "content": response_text},
        ]
    coro = client.create_message_batch(session_id, payload)
    if use_shield:
        return await asyncio.shield(coro)
    return await coro


def _agent_message_id(batch: dict) -> str | None:
    message_id = None
    for message in batch.get("messages", []):
        if message.get("sender") == "AGENT":
            message_id = message.get("id")
    return message_id


@dataclass
class TurnPersistence:
    session_id: str
    client: object
    queue_manager: object
    user_message: str
    response: str = ""
    user_saved: bool = False
    saved: bool = False

    async def save_user(self, message: str) -> str | None:
        if self.queue_manager and not await self.queue_manager.validate_active_fence(
            self.session_id
        ):
            logger.warning("stale_fence_pre_persistence_aborted")
            return "The session lease was lost."
        try:
            await self.client.create_message_batch(
                self.session_id,
                [{"sender": "USER", "type": "STANDARD", "content": message}],
            )
            self.user_saved = True
            return None
        except Exception:
            logger.warning("user_message_persistence_failed")
            return "Failed to persist user message before tool execution."

    async def save_response(self) -> str | None:
        batch = await _persist_response(
            client=self.client,
            session_id=self.session_id,
            user_msg=self.user_message,
            response_text=self.response,
            user_already_persisted=self.user_saved,
            queue_manager=self.queue_manager,
        )
        self.saved = True
        return _agent_message_id(batch)

    async def save_partial(self, *, force: bool = False) -> str | None:
        if self.saved or not (self.response.strip() or force):
            return None
        try:
            if self.queue_manager is not None and not await asyncio.wait_for(
                self.queue_manager.validate_active_fence(self.session_id), timeout=1.0
            ):
                logger.warning("stale_fence_partial_persistence_aborted")
                return None
            # wait_for cancels the write and waits for it to finish on timeout.
            # Keep the lease until the batch can no longer mutate this session.
            return await asyncio.wait_for(self.save_response(), timeout=3.0)
        except (Exception, asyncio.CancelledError):
            logger.error("cleanup_partial_persistence_failed")
            return None
