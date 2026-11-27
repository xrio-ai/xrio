# SPDX-License-Identifier: MIT
"""What only a stand-in can show: answers the Engine gives by chance or never, and what a request sends.

A stream cut short, a failure in the same chunk, a malformed answer, and the
body a request carries. The stand-in is httpx's ``MockTransport``, which
answers in the process as a server would and opens no socket. Everything the
Engine gives on demand is tested against the real Engine instead.
"""

import json
from collections.abc import AsyncIterator, Callable, Iterator
from typing import Any

import httpx
import pytest

from xrio import (
    AsyncXrio,
    BlockedError,
    ClickAction,
    EngineConnectionError,
    InternalError,
    PageEndedEvent,
    PersonaRequest,
    RetryRules,
    ScreenshotRequest,
    ScrollAction,
    SelectorCondition,
    UnexpectedResponseError,
    Xrio,
)

KEY = "A" * 43
ENGINE = "http://127.0.0.1:41231"
Answer = Callable[[httpx.Request], httpx.Response]

META = {
    "requestId": "r",
    "status": 200,
    "verdict": "ok",
    "mode": "http",
    "session": {"id": "s", "os": "linux"},
    "cached": False,
    "attempts": 1,
    "timingsMs": {"total": 1.0},
    "cost": {"bytes": 1, "browserMs": 0, "llmTokens": 0},
}


def frame(step: dict[str, Any], *, event_id: str | None = "own") -> str:
    """A step of a Batch's progress as a server-sent event, with its sequence as its id unless told otherwise."""
    data = json.dumps({"data": step, "meta": {"requestId": "r"}})
    own = str(step["sequence"]) if event_id == "own" else event_id
    return ("" if own is None else f"id: {own}\n") + f"event: {step['type']}\ndata: {data}\n\n"


def page_ended(sequence: int, *, event_id: str | None = "own") -> str:
    page = {"url": "u", "status": "succeeded", "data": {"url": "u"}, "meta": META}
    step = {"type": "pageEnded", "sequence": sequence, "position": sequence, "page": page}
    return frame(step, event_id=event_id)


FAILED = "event: failed\ndata: {}\n\n".format(
    json.dumps({"error": {"type": "internal", "message": "The Batch could not be read", "retryable": False}})
)


class _Chunks(httpx.SyncByteStream, httpx.AsyncByteStream):
    def __init__(self, chunks: list[str]) -> None:
        self._chunks = [chunk.encode() for chunk in chunks]

    def __iter__(self) -> Iterator[bytes]:
        yield from self._chunks

    async def __aiter__(self) -> AsyncIterator[bytes]:
        for chunk in self._chunks:
            yield chunk


class _Recorded(_Chunks):
    """A stream that records that it was closed."""

    closed = False

    def close(self) -> None:
        self.closed = True

    async def aclose(self) -> None:
        self.closed = True


class _Engine:
    """A stand-in whose stream of a Batch's events gives ``chunks``, each as it is, and then closes."""

    def __init__(self, chunks: list[str]) -> None:
        self._chunks = chunks

    def __call__(self, request: httpx.Request) -> httpx.Response:
        assert request.url.path.endswith("/events"), request.url.path
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, stream=_Chunks(self._chunks))


def read_sync(answer: Answer, after: int | None) -> tuple[list[object], BaseException | None]:
    steps: list[object] = []
    with (
        httpx.Client(transport=httpx.MockTransport(answer)) as http,
        Xrio(ENGINE, api_key=KEY, http_client=http) as client,
    ):
        try:
            for step in client.batch_events("b", after=after):
                steps.append(step.data)  # noqa: PERF401 (one at a time: the steps before an error are kept)
        except Exception as error:  # noqa: BLE001 (what the caller would see, whatever it is)
            return steps, error
    return steps, None


async def read_async(answer: Answer, after: int | None) -> tuple[list[object], BaseException | None]:
    steps: list[object] = []
    async with (
        httpx.AsyncClient(transport=httpx.MockTransport(answer)) as http,
        AsyncXrio(ENGINE, api_key=KEY, http_client=http) as client,
    ):
        try:
            async for step in client.batch_events("b", after=after):
                steps.append(step.data)  # noqa: PERF401 (one at a time: the steps before an error are kept)
        except Exception as error:  # noqa: BLE001 (what the caller would see, whatever it is)
            return steps, error
    return steps, None


async def read(reader: str, answer: Answer, after: int | None = None) -> tuple[list[object], BaseException | None]:
    """A Batch's events through the client ``reader`` names, ``sync`` or ``async``: the steps given, and the error."""
    return read_sync(answer, after) if reader == "sync" else await read_async(answer, after)


pytestmark = pytest.mark.anyio
both = pytest.mark.parametrize("reader", ["sync", "async"])


@both
@pytest.mark.parametrize("chunks", [[page_ended(0) + FAILED], [page_ended(0), FAILED]], ids=["one chunk", "two"])
async def test_a_step_ahead_of_a_failure_reaches_the_caller_before_the_error_however_the_bytes_come(
    reader: str, chunks: list[str]
) -> None:
    steps, error = await read(reader, _Engine(chunks))
    assert [type(step) for step in steps] == [PageEndedEvent]
    assert isinstance(error, InternalError)


@both
async def test_a_stream_cut_after_a_step_is_an_error_saying_where_to_follow_on_though_the_batch_has_ended(
    reader: str,
) -> None:
    steps, error = await read(reader, _Engine([page_ended(3)]))
    assert len(steps) == 1
    assert isinstance(error, EngineConnectionError)
    assert "follow on with after=3" in str(error)


@both
async def test_a_stream_that_follows_on_from_nothing_and_gives_nothing_is_an_error(reader: str) -> None:
    steps, error = await read(reader, _Engine([]))
    assert steps == []
    assert isinstance(error, EngineConnectionError)
    assert "ended before the Batch did" in str(error)
    assert "follow on with" not in str(error)


@both
async def test_a_stream_that_gives_nothing_after_its_cursor_is_an_error_saying_where_to_follow_on(reader: str) -> None:
    # A stream that closes without batchEnded is taken as cut short. The route is to close every read of an ended job's
    # events with an explicit end; until it does, a follow on from an ended Batch's last event gets this error too.
    steps, error = await read(reader, _Engine([]), after=7)
    assert steps == []
    assert isinstance(error, EngineConnectionError)
    assert "follow on with after=7" in str(error)


@both
async def test_closing_a_batchs_events_early_closes_their_stream_before_it_returns(reader: str) -> None:
    stream = _Recorded([page_ended(0), page_ended(1)])

    def answer(_: httpx.Request) -> httpx.Response:
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, stream=stream)

    if reader == "sync":
        with (
            httpx.Client(transport=httpx.MockTransport(answer)) as http,
            Xrio(ENGINE, api_key=KEY, http_client=http) as client,
        ):
            events = client.batch_events("b")
            next(events)
            events.close()
            assert stream.closed
    else:
        async with (
            httpx.AsyncClient(transport=httpx.MockTransport(answer)) as async_http,
            AsyncXrio(ENGINE, api_key=KEY, http_client=async_http) as async_client,
        ):
            steps = async_client.batch_events("b")
            await anext(steps)
            await steps.aclose()
            assert stream.closed


RENAMED = page_ended(0).replace("event: pageEnded", "event: batchResumed")


@both
@pytest.mark.parametrize(
    ("chunks", "said"),
    [
        ([RENAMED], "'batchResumed' that holds a 'pageEnded'"),
        ([page_ended(4, event_id="99")], "sequence 4 whose own id is '99'"),
        ([page_ended(0, event_id=None)], "sequence 0 whose own id is None"),
        ([page_ended(0), page_ended(1, event_id=None)], "sequence 1 whose own id is None"),
        (["id: 1\n\n", page_ended(1, event_id=None)], "sequence 1 whose own id is None"),
    ],
    ids=["named for another kind", "another id", "no id", "the id before it", "an id of a block before it"],
)
async def test_an_event_whose_name_or_id_is_not_its_own_is_refused(reader: str, chunks: list[str], said: str) -> None:
    _, error = await read(reader, _Engine(chunks))
    assert isinstance(error, UnexpectedResponseError)
    assert said in str(error)


def answering(status: int, body: object) -> httpx.Client:
    def answer(_: httpx.Request) -> httpx.Response:
        # A body given as bytes is sent as it is, as a proxy's page would be; any other, as JSON.
        if isinstance(body, bytes):
            return httpx.Response(status, content=body, headers={"content-type": "text/html"})
        return httpx.Response(status, json=body)

    return httpx.Client(transport=httpx.MockTransport(answer))


@pytest.mark.parametrize(
    ("status", "body", "where"),
    [
        (502, {"error": {"type": "blocked", "message": "m", "retryable": "false"}}, r"at error\.retryable"),
        (200, {"data": {"status": "ok"}, "meta": {"requestId": 5}}, r"at meta\.requestId"),
        (200, {"data": {"status": "ok"}, "meta": {"request_id": "r"}}, r"at meta\.requestId: Field required"),
        (200, b"<html>A proxy's page</html>", r"HealthResponse: Invalid JSON"),
        # A null is read as absent only where the contract has an optional field: where it requires one, it fails.
        (200, {"data": {"status": "ok"}, "meta": {"requestId": None}}, r"at meta\.requestId"),
        (502, {"error": {"type": "blocked", "message": None, "retryable": True}}, r"at error\.message"),
    ],
    ids=[
        "an error's value not of its type",
        "a result's value not of its type",
        "a field by another name",
        "no JSON",
        "a required field null",
        "an error's required field null",
    ],
)
def test_an_answer_that_does_not_read_is_refused_naming_where(status: int, body: object, where: str) -> None:
    with (
        answering(status, body) as http,
        Xrio(ENGINE, api_key=KEY, http_client=http) as client,
        pytest.raises(UnexpectedResponseError, match=where) as raised,
    ):
        client.health()
    assert isinstance(raised.value.__cause__, Exception)
    assert "at :" not in str(raised.value)


class _Receiving:
    """A stand-in that keeps each request's body and answers it with an error, which ends the call at once."""

    def __init__(self) -> None:
        self.bodies: list[object] = []
        self.reads: list[float | None] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.bodies.append(json.loads(request.content))
        self.reads.append(request.extensions["timeout"]["read"])
        error = {"type": "internal", "message": "kept", "retryable": False}
        return httpx.Response(500, json={"error": error})


def test_sends_a_request_as_its_caller_wrote_it_and_fills_in_no_default() -> None:
    # The Engine applies every default: a request given only what it requires sends only that, and a part of one
    # only its own required fields and its kind.
    engine = _Receiving()
    with (
        httpx.Client(transport=httpx.MockTransport(engine)) as http,
        Xrio(ENGINE, api_key=KEY, http_client=http) as client,
    ):
        calls: list[Callable[[], object]] = [
            lambda: client.fetch("https://example.com/"),
            lambda: client.fetch_urls(["https://example.com/a", "https://example.com/b"]),
            lambda: client.submit_batch(["https://example.com/a"]),
            # What the caller wrote is sent, values equal to the Engine's defaults and a null referer included.
            lambda: client.fetch(
                "https://example.com/",
                mode="auto",
                referer=None,
                actions=[ScrollAction(x=0), ClickAction(selector="#go", frame="iframe")],
                wait_for=SelectorCondition(selector="main", visible=False),
            ),
            lambda: client.fetch(
                "https://example.com/",
                actions=[ClickAction(selector="#go"), ScrollAction()],
                wait_for=SelectorCondition(selector="main"),
                retry_rules=RetryRules(),
                screenshot=ScreenshotRequest(),
                persona=PersonaRequest(),
            ),
        ]
        for call in calls:
            with pytest.raises(InternalError):
                call()
    assert engine.bodies == [
        {"url": "https://example.com/"},
        {"urls": ["https://example.com/a", "https://example.com/b"]},
        {"urls": ["https://example.com/a"]},
        {
            "url": "https://example.com/",
            "mode": "auto",
            "referer": None,
            "actions": [{"type": "scroll", "x": 0}, {"type": "click", "selector": "#go", "frame": "iframe"}],
            "waitFor": {"type": "selector", "selector": "main", "visible": False},
        },
        {
            "url": "https://example.com/",
            "actions": [{"type": "click", "selector": "#go"}, {"type": "scroll"}],
            "waitFor": {"type": "selector", "selector": "main"},
            "retryRules": {},
            "screenshot": {},
            "persona": {},
        },
    ]


def test_waits_for_a_fetchs_answer_as_long_as_its_pages_may_take_and_thirty_seconds_more() -> None:
    # With no time of its own, as long as the contract lets any Fetch take, 300 seconds: no default of the Engine's.
    engine = _Receiving()
    with (
        httpx.Client(transport=httpx.MockTransport(engine)) as http,
        Xrio(ENGINE, api_key=KEY, http_client=http) as client,
    ):
        fetches: list[Callable[[], object]] = [
            lambda: client.fetch("https://example.com/"),
            lambda: client.fetch_urls(["https://example.com/a"]),
            lambda: client.fetch("https://example.com/", timeout_ms=5000),
        ]
        for call in fetches:
            with pytest.raises(InternalError):
                call()
    assert engine.reads == [330.0, 330.0, 35.0]


def test_reads_a_null_where_the_contract_has_an_optional_field_as_absent() -> None:
    # A null where the contract's field is optional carries no meaning, so it is read as the field left out, and an
    # answer that writes one still reads.
    body = {"error": {"type": "blocked", "message": "m", "retryable": True, "requestId": None, "details": None}}
    with (
        answering(502, body) as http,
        Xrio(ENGINE, api_key=KEY, http_client=http) as client,
        pytest.raises(BlockedError) as raised,
    ):
        client.health()
    assert (raised.value.request_id, raised.value.details) == (None, {})
