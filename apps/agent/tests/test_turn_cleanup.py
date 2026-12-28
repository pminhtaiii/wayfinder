"""Observable resource and persistence ordering at the chat runner boundary."""

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, call, patch

import pytest

from agent.chat_turn import ChatTurnCommand, ChatTurnRunner, DoneEvent, ErrorEvent, TokenEvent


class TurnHarness:
    def __init__(self) -> None:
        self.history = []
        self.messages = []
        self.queue = MagicMock()
        self.queue.acquire = AsyncMock(return_value="first")
        self.queue.validate_active_fence = AsyncMock(return_value=True)
        self.queue.release = AsyncMock(side_effect=self.release)
        self.client = MagicMock()
        self.client.get_memory = AsyncMock(
            return_value={"recentMessages": [], "summary": None, "totalMessageCount": 0}
        )
        self.client.create_message_batch = AsyncMock(side_effect=self.save)
        self.graph = SimpleNamespace(astream_events=self.stream)
        self.runner = ChatTurnRunner(
            graph=self.graph,
            queue_manager=self.queue,
            client_factory=lambda **kwargs: self.client,
            redis_client=MagicMock(),
        )

    async def stream(self, *args, **kwargs):
        yield {"event": "on_chat_model_stream", "data": {"chunk": SimpleNamespace(content="Hi")}}

    async def release(self, session, request):
        self.history.append(("release", session, request))

    async def save(self, session, messages):
        self.messages.extend((session, item["sender"], item["content"]) for item in messages)
        self.history.append(("persist", session, messages[-1]["sender"]))
        return {"messages": [{"id": "response", "sender": "AGENT"}]}

    def pipeline(self, *, session_id, **kwargs):
        async def tokens(text):
            yield text

        async def flush():
            for chunk in ():
                yield chunk

        async def close():
            self.history.append(("close", session_id))

        return SimpleNamespace(process_token=tokens, flush=flush, aclose=close)

    async def run(self, session="alpha", message="Hello"):
        command = ChatTurnCommand(user_id="user", session_id=session, message=message, token="fake")
        events = []
        with patch("agent.chat_turn.runner.OutputStreamSession", side_effect=self.pipeline):
            async for event in self.runner.run(command):
                events.append(event)
                self.history.append((type(event).__name__, session))
        return events


async def test_success_releases_after_persistence_and_before_done():
    chat = TurnHarness()
    events = await chat.run()
    assert [type(event) for event in events] == [TokenEvent, DoneEvent]
    assert chat.history == [
        ("persist", "alpha", "USER"),
        ("TokenEvent", "alpha"),
        ("persist", "alpha", "AGENT"),
        ("close", "alpha"),
        ("release", "alpha", "first"),
        ("DoneEvent", "alpha"),
    ]
    assert chat.messages == [("alpha", "USER", "Hello"), ("alpha", "AGENT", "Hi")]


async def test_no_release_without_acquisition():
    chat = TurnHarness()
    chat.queue.acquire.side_effect = RuntimeError("queue unavailable")
    events = await chat.run()
    assert len(events) == 1 and isinstance(events[0], ErrorEvent)
    assert events[0].data.code == "PERSISTENCE_ERROR"
    chat.queue.release.assert_not_awaited()
    assert chat.messages == []


@pytest.mark.parametrize("second_session", ["alpha", "beta"])
async def test_delayed_exit_cannot_release_the_next_request(second_session):
    chat = TurnHarness()
    chat.queue.acquire.side_effect = ["first", "second"]
    started = asyncio.Event()
    resume = asyncio.Event()

    async def delayed_release(session, request):
        if request == "first":
            started.set()
            await resume.wait()
        await chat.release(session, request)

    chat.queue.release.side_effect = delayed_release
    earlier = asyncio.create_task(chat.run())
    await asyncio.wait_for(started.wait(), timeout=5)
    try:
        later = await chat.run(second_session, "Next")
        assert isinstance(later[-1], DoneEvent)
        assert later[-1].data.sessionId == second_session
        assert not earlier.done()
    finally:
        resume.set()
    assert isinstance((await earlier)[-1], DoneEvent)
    assert chat.queue.release.await_args_list == [
        call("alpha", "first"),
        call(second_session, "second"),
    ]
    assert chat.messages == [
        ("alpha", "USER", "Hello"),
        ("alpha", "AGENT", "Hi"),
        (second_session, "USER", "Next"),
        (second_session, "AGENT", "Hi"),
    ]


async def test_release_timeout_is_bounded_and_does_not_retry():
    chat = TurnHarness()
    interrupted = asyncio.Event()

    async def stuck_release(*args):
        try:
            await asyncio.Event().wait()
        finally:
            interrupted.set()

    chat.queue.release.side_effect = stuck_release
    events = await asyncio.wait_for(chat.run(), timeout=5)
    assert interrupted.is_set()
    assert isinstance(events[-1], DoneEvent)
    chat.queue.release.assert_awaited_once_with("alpha", "first")


@pytest.mark.parametrize("stage", ["stream", "persist"])
async def test_cancellation_saves_partial_response_before_releasing(stage):
    chat = TurnHarness()
    started = asyncio.Event()

    async def pause_stream(*args, **kwargs):
        async for event in chat.stream():
            yield event
        started.set()
        await asyncio.Event().wait()

    async def pause_write(session, messages):
        if messages[0]["sender"] == "AGENT" and not started.is_set():
            started.set()
            await asyncio.Event().wait()
        return await chat.save(session, messages)

    if stage == "stream":
        chat.graph.astream_events = pause_stream
    else:
        chat.client.create_message_batch.side_effect = pause_write

    task = asyncio.create_task(chat.run())
    await asyncio.wait_for(started.wait(), timeout=5)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert chat.messages == [("alpha", "USER", "Hello"), ("alpha", "AGENT", "Hi")]
    assert chat.history[-3:] == [
        ("persist", "alpha", "AGENT"),
        ("close", "alpha"),
        ("release", "alpha", "first"),
    ]
    chat.queue.release.assert_awaited_once_with("alpha", "first")


@pytest.mark.parametrize("failure", ["LLM_ERROR", "PERSISTENCE_ERROR"])
async def test_failure_releases_before_error_without_done(failure):
    chat = TurnHarness()

    async def broken_stream(*args, **kwargs):
        async for event in chat.stream():
            yield event
        raise RuntimeError("model unavailable")

    async def broken_storage(session, messages):
        if messages[0]["sender"] == "AGENT":
            raise RuntimeError("cannot save response")
        return await chat.save(session, messages)

    if failure == "LLM_ERROR":
        chat.graph.astream_events = broken_stream
    else:
        chat.client.create_message_batch.side_effect = broken_storage
    events = await chat.run()
    assert [type(event) for event in events] == [TokenEvent, ErrorEvent]
    assert events[-1].data.code == failure
    expected = [("alpha", "USER", "Hello")]
    if failure == "LLM_ERROR":
        expected.append(("alpha", "AGENT", "Hi"))
        assert events[-1].data.partialMessageId == "response"
    assert chat.messages == expected
    assert chat.history[-3:] == [
        ("close", "alpha"),
        ("release", "alpha", "first"),
        ("ErrorEvent", "alpha"),
    ]
    chat.queue.release.assert_awaited_once_with("alpha", "first")
