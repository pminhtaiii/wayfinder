"""Resources acquired by a single chat turn."""

import asyncio
import logging

from agent.chat_turn.turn_persistence import TurnPersistence
from agent.guardrails.gateway import OutputStreamSession

logger = logging.getLogger("agent.chat_turn.coordinator")


class TurnLifetime:
    """Keep a lease paired with its request until every outstanding write finishes."""

    def __init__(self, session_id: str, queue_manager: object):
        self.session_id = session_id
        self.queue = queue_manager
        self._request_id: str | None = None
        self.pipeline: OutputStreamSession | None = None

    async def acquire(self, user_id: str, client: object) -> None:
        if self.queue is not None:
            self._request_id = await self.queue.acquire(self.session_id, user_id=user_id)
            client.set_fencing_token(self.queue.get_fence(self.session_id))

    async def cancel(self, writes: TurnPersistence) -> None:
        """Let interrupted response persistence finish before propagating cancellation."""
        cleanup = asyncio.create_task(self.close(writes))
        while True:
            try:
                await asyncio.shield(cleanup)
                return
            except asyncio.CancelledError:
                if cleanup.done():
                    await cleanup
                    return

    async def close(
        self, partial: TurnPersistence | None = None, *, force: bool = False
    ) -> str | None:
        partial_id = await partial.save_partial(force=force) if partial is not None else None
        await self._close_pipeline()
        self.pipeline = None
        if self.queue is not None and self.session_id is not None and self._request_id is not None:
            try:
                await asyncio.wait_for(
                    self.queue.release(self.session_id, self._request_id), timeout=2.0
                )
            except Exception:
                logger.error("session_lease_release_failed")
            self._request_id = None
        return partial_id

    async def _close_pipeline(self) -> None:
        pipeline = self.pipeline
        if pipeline is None or getattr(pipeline, "closed", False):
            return
        try:
            if hasattr(pipeline, "aclose"):
                await asyncio.wait_for(pipeline.aclose(), timeout=1.0)
            elif hasattr(pipeline, "close"):
                pipeline.close()
        except Exception:
            logger.warning("guardrail_pipeline_close_failed")
