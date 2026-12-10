# SPDX-License-Identifier: MIT
"""What only a stand-in can show: answers the Engine gives by chance or never, and what a request sends.

A stream cut short, a failure in the same chunk, a malformed answer, and the
body a request carries. The stand-in is httpx's ``MockTransport``, which
answers in the process as a server would and opens no socket. Everything the
Engine gives on demand is tested against the real Engine instead.
"""

import gc
import json
import re
import subprocess
import sys
import weakref
from collections.abc import AsyncIterator, Callable, Iterator
from contextlib import closing
from enum import Enum, IntEnum
from pathlib import Path
from typing import Any

import httpx
import pytest
from conftest import ENGINE, KEY, frame
from hypothesis import given
from hypothesis import strategies as st
from pydantic import ValidationError

from xrio import (
    AsyncXrio,
    BatchEndedEvent,
    BatchPage,
    BatchPart,
    BlockedError,
    ClickAction,
    Crawl,
    CrawlFailedPage,
    CrawlLinks,
    CrawlPage,
    CrawlPageEndedEvent,
    CrawlPart,
    CrawlPendingPage,
    CrawlResumedEvent,
    CrawlSkippedPage,
    CrawlSucceededPage,
    CrawlWaitingEvent,
    EngineConnectionError,
    InternalError,
    JobEndedEvent,
    PageEndedEvent,
    PersonaRequest,
    PlaybookChecks,
    PlaybookModeRecord,
    PlaybookModes,
    RetryRules,
    ScreenshotRequest,
    ScrollAction,
    SelectorCondition,
    UnexpectedResponseError,
    Xrio,
)
from xrio._client import LAST_EVENT_ID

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
    "cost": {"bytes": 1, "browserMs": 0},
}


def page_ended(sequence: int, *, event_id: str | None = "own") -> str:
    page = {
        "url": "https://example.com/u",
        "status": "succeeded",
        "data": {"url": "https://example.com/u"},
        "meta": META,
    }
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


class _FailingClose(_Chunks):
    """A stream whose close fails with ``error``, httpx's transport error, as a caller's transport may make it fail."""

    error: type[Exception] = httpx.CloseError

    def close(self) -> None:
        message = "the connection broke as the stream closed"
        raise self.error(message)

    async def aclose(self) -> None:
        message = "the connection broke as the stream closed"
        raise self.error(message)


class _RawFailingClose(_FailingClose):
    """A stream whose close fails with the socket's own error, as a caller's transport may make it fail."""

    error = OSError


FAILING_CLOSES = pytest.mark.parametrize(
    "failing", [_FailingClose, _RawFailingClose], ids=["httpx's error", "the socket's"]
)
"""Each way the client's own close can fail."""

EVERY_CLOSE = pytest.mark.parametrize(
    "stream", [_Chunks, _FailingClose, _RawFailingClose], ids=["closing", "httpx's error", "the socket's"]
)
"""A close that closes, and each way it can fail."""


class _Engine:
    """A stand-in whose stream of a Batch's events gives ``chunks``, each as it is, and then closes."""

    def __init__(self, chunks: list[str], stream: type[_Chunks] = _Chunks) -> None:
        self._chunks = chunks
        self._stream = stream

    def __call__(self, request: httpx.Request) -> httpx.Response:
        assert request.url.path.endswith("/events"), request.url.path
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, stream=self._stream(self._chunks))


def read_sync(answer: Answer, after: int | None) -> tuple[list[object], BaseException | None]:
    steps: list[object] = []
    with (
        httpx.Client(transport=httpx.MockTransport(answer)) as http,
        Xrio(ENGINE, api_key=KEY, http_client=http) as client,
    ):
        try:
            for step in client.job_events("b", after=after):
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
            async for step in client.job_events("b", after=after):
                steps.append(step.data)  # noqa: PERF401 (one at a time: the steps before an error are kept)
        except Exception as error:  # noqa: BLE001 (what the caller would see, whatever it is)
            return steps, error
    return steps, None


async def read(reader: str, answer: Answer, after: int | None = None) -> tuple[list[object], BaseException | None]:
    """A Batch's events through the client ``reader`` names, ``sync`` or ``async``: the steps given, and the error."""
    return read_sync(answer, after) if reader == "sync" else await read_async(answer, after)


class _Sequence(IntEnum):
    SECOND = 2


class _Overriding(int):
    """An int whose own methods give another number than the one it holds."""

    def __int__(self) -> int:
        return 9

    def __str__(self) -> str:
        return "9"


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
    assert "ended before its end, a batchEnded or a jobEnded, or a failed event came" in str(error)
    assert "follow on with" not in str(error)


@both
async def test_a_follow_of_a_job_of_a_kind_it_does_not_know_ends_on_its_job_ended(reader: str) -> None:
    unknown = {"type": "pagesFound", "sequence": 1, "found": 4}
    ended = {"type": "jobEnded", "kind": "survey", "sequence": 2, "status": "completed"}
    steps, error = await read(reader, _Engine([frame(unknown), frame(ended)]))
    assert error is None
    assert [type(step).__name__ for step in steps] == ["UnknownEvent", "JobEndedEvent"]
    # Cut before that end, it is still told from it.
    steps, error = await read(reader, _Engine([frame(unknown)]))
    assert [type(step).__name__ for step in steps] == ["UnknownEvent"]
    assert isinstance(error, EngineConnectionError)
    assert "follow on with after=1" in str(error)


@both
@pytest.mark.parametrize("after", [7, _Overriding(7)], ids=["an int", "an int whose own methods say 9"])
async def test_a_stream_that_gives_nothing_after_its_cursor_is_an_error_saying_where_to_follow_on(
    reader: str, after: int
) -> None:
    # A stream that closes without batchEnded or failed was cut, since the Engine ends every read of an ended Batch's
    # events explicitly. The error names the event the request followed on from, even for an int whose own methods
    # give another number.
    steps, error = await read(reader, _Engine([]), after=after)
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
            events = client.job_events("b")
            next(events)
            events.close()
            assert stream.closed
    else:
        async with (
            httpx.AsyncClient(transport=httpx.MockTransport(answer)) as async_http,
            AsyncXrio(ENGINE, api_key=KEY, http_client=async_http) as async_client,
        ):
            steps = async_client.job_events("b")
            await anext(steps)
            await steps.aclose()
            assert stream.closed


RENAMED = page_ended(0).replace("event: pageEnded", "event: batchResumed")


@both
@pytest.mark.parametrize(
    ("chunks", "said"),
    [
        ([RENAMED], "A job's events held an event named 'batchResumed' that holds a 'pageEnded'"),
        ([page_ended(4, event_id="99")], "A job's events held a 'pageEnded' event of sequence 4 whose own id is '99'"),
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
    # The status of the answer the events came in, which the client saw.
    assert error.status == 200


@both
@pytest.mark.parametrize(
    ("chunks", "said"),
    [
        (["event: failed\ndata: {}\n\n"], "A job's events ended with a failure not in the contract's shape"),
        (
            [frame({"type": "pageEnded", "sequence": 1, "position": "first", "page": {}})],
            "A job's events held an event named 'pageEnded' that is not in the contract's shape",
        ),
    ],
    ids=["a failure that is no error", "an event not in its shape"],
)
async def test_an_event_not_in_the_contracts_shape_carries_its_answers_status(
    reader: str, chunks: list[str], said: str
) -> None:
    _, error = await read(reader, _Engine(chunks))
    assert isinstance(error, UnexpectedResponseError), error
    assert said in str(error)
    assert error.status == 200


BATCH_ENDED = frame({"type": "batchEnded", "sequence": 1, "status": "completed"})
"""The end of a Batch's events, after one page."""


CONTENT_TYPE = b"content-type"


@both
@pytest.mark.parametrize(
    "content_type",
    [
        b"text/event-stream",
        b"text/event-stream; charset=utf-8",
        b"text/event-stream ;charset=utf-8",
        b"Text/Event-Stream",
        # A quoted value may hold a comma, a semicolon and an escaped quote; a parameter may be empty.
        b'text/event-stream; charset="utf-8"; note="a, b; \\"c\\""',
        b"text/event-stream;",
        # A quoted value may hold any byte from 0x80, which httpx reads as UTF-8 here and as Latin-1 there.
        'text/event-stream; note="\u2603"'.encode(),
        b'text/event-stream; note="\xe9"',
    ],
)
async def test_reads_a_follow_of_server_sent_events_content_type_with_parameters_or_none(
    reader: str, content_type: bytes
) -> None:
    def answer(_: httpx.Request) -> httpx.Response:
        return httpx.Response(200, headers=[(CONTENT_TYPE, content_type)], stream=_Chunks([BATCH_ENDED]))

    steps, error = await read(reader, answer)
    assert error is None
    assert [type(step) for step in steps] == [BatchEndedEvent]


EVENTS = page_ended(0) + BATCH_ENDED
"""A stream of events the client would read whole, so that it is the type alone that refuses an answer that holds it."""


@both
@pytest.mark.parametrize(
    ("fields", "body", "typed"),
    [
        (
            [b"application/json"],
            json.dumps({"data": {"status": "ok"}, "meta": {"requestId": "r"}}),
            "'application/json'",
        ),
        ([b"text/html"], "<html>A proxy's page</html>", "'text/html'"),
        ([b"text/event-streams"], EVENTS, "'text/event-streams'"),
        ([b"text/event-stream-invalid"], EVENTS, "'text/event-stream-invalid'"),
        # A long s, which Python's Unicode rules fold to an s, sent as UTF-8, which httpx reads as such.
        (["text/event-\u017ftream".encode()], EVENTS, "'text/event-\u017ftream'"),
        # A control character and a no-break space after the type, which Python's Unicode white space holds.
        ([b"text/event-stream\x1c"], EVENTS, "'text/event-stream\\x1c'"),
        ([b"text/event-stream\xa0; charset=utf-8"], EVENTS, "'text/event-stream\\xa0; charset=utf-8'"),
        # Two fields, which httpx joins with a comma, the first of server-sent events.
        ([b"text/event-stream; charset=utf-8", b"text/html"], EVENTS, "'text/event-stream; charset=utf-8, text/html'"),
        ([b"text/event-stream", b"text/event-stream"], EVENTS, "'text/event-stream, text/event-stream'"),
        # One field of two types, as an intermediary that joins two fields writes them.
        ([b"text/event-stream; charset=utf-8, text/html"], EVENTS, "'text/event-stream; charset=utf-8, text/html'"),
        ([b"text/event-stream; charset"], EVENTS, "'text/event-stream; charset'"),
        ([b""], EVENTS, None),
        ([], EVENTS, None),
    ],
    ids=[
        "JSON",
        "a proxy's page",
        "a longer word",
        "a type that only begins so",
        "a long s",
        "a control character after it",
        "a no-break space before its parameter",
        "two fields of two types",
        "two fields of one type",
        "one field of two types",
        "a parameter with no value",
        "an empty type",
        "no type",
    ],
)
async def test_refuses_a_follow_whose_answer_is_not_server_sent_events_and_closes_it(
    reader: str, fields: list[bytes], body: str, typed: str | None
) -> None:
    stream = _Recorded([body])

    def answer(_: httpx.Request) -> httpx.Response:
        return httpx.Response(200, headers=[(CONTENT_TYPE, field) for field in fields], stream=stream)

    steps, error = await read(reader, answer)
    assert steps == []
    assert isinstance(error, UnexpectedResponseError), error
    said = "no type" if typed is None else f"type {typed}"
    assert f"The Engine answered a job's events with HTTP 200 and a body of {said}, not server-sent events" in str(
        error
    )
    assert error.status == 200
    assert stream.closed


EVENT_STREAM = "text/event-stream"
_header_characters = st.characters(blacklist_categories=["Cs"], blacklist_characters="\r\n\0")
_look_alikes = st.sampled_from(["\u017f", "\u212a", "\u0130", "\u0131"])
"""The letters Unicode's case rules fold to an ASCII one: a long s, the Kelvin sign, and the dotted and dotless i."""
_spaces = st.sampled_from([" ", "\t", "\x0b", "\x0c", "\x1c", "\x1f", "\x85", "\xa0", "\u2028", "\u3000"])
"""HTTP's white space, a space and a tab, and others that Unicode's rules or JavaScript's take as white space."""


_parameter_characters = st.sampled_from([" ", "\t", ";", "=", '"', "\\", ",", "a", "-", "\x7f", "\xe9", "\u2603"])
"""The characters a media type's parameters are written with, and some that HTTP's grammar puts nowhere in them."""


@st.composite
def _parameters(draw: st.DrawFn) -> str:
    """Parameters as a server writes them, ``; charset=utf-8`` or ``;note="a, b"``, or any text of their characters."""
    if draw(st.booleans()):
        return draw(st.text(alphabet=_parameter_characters | _spaces | _header_characters, max_size=12))
    written = ""
    for _ in range(draw(st.integers(min_value=0, max_value=3))):
        space = draw(st.sampled_from(["", " ", "\t "]))
        value = draw(st.sampled_from(["utf-8", '"utf-8"', '"a, b"', '"a; b"', '"\\""', '"\\', '"\u2603"', "a,b", ""]))
        written += f"{space};{space}charset={value}"
    return written


@st.composite
def _content_types(draw: st.DrawFn) -> str:
    """The type of server-sent events in any case, one character of it replaced by another or none, then parameters."""
    spelled = "".join(each.upper() if draw(st.booleans()) else each for each in EVENT_STREAM)
    if draw(st.booleans()):
        at = draw(st.integers(min_value=0, max_value=len(spelled) - 1))
        spelled = spelled[:at] + draw(_look_alikes | _header_characters) + spelled[at + 1 :]
    return spelled + draw(_parameters())


_TCHARS = rb"[!#$%&'*+.^_`|~0-9A-Za-z-]+"
_QUOTED = rb'"(?:[\t \x21\x23-\x5b\x5d-\x7e\x80-\xff]|\\[\t \x20-\x7e\x80-\xff])*"'
_GRAMMAR = re.compile(
    rb"text/event-stream[ \t]*(?:;[ \t]*(?:" + _TCHARS + rb"=(?:" + _TCHARS + rb"|" + _QUOTED + rb")[ \t]*)?)*",
    re.IGNORECASE,
)
"""A media type of server-sent events, as RFC 9110's grammar writes it, over bytes, whose case rules are ASCII's: the
type, then parameters, each a ``;`` and nothing or a token, ``=`` and a token or a quoted string, with spaces and tabs
around the ``;``. The test's reading, apart from the client's: a pattern, where the client scans by hand."""


@given(content_type=_content_types())
def test_reads_a_follow_exactly_when_its_one_content_type_is_server_sent_events(content_type: str) -> None:
    def answer(_: httpx.Request) -> httpx.Response:
        return httpx.Response(200, headers=[(CONTENT_TYPE, content_type.encode())], stream=_Chunks([BATCH_ENDED]))

    steps, error = read_sync(answer, None)
    if _GRAMMAR.fullmatch(content_type.encode()):
        assert error is None
        assert [type(step) for step in steps] == [BatchEndedEvent]
    else:
        assert steps == []
        assert isinstance(error, UnexpectedResponseError), error


@both
@pytest.mark.parametrize(
    "parameters",
    [b"; " * 20_000, b" " * 20_000, b"\t" * 20_000, b";" * 20_000, b";a=b" * 20_000, b'; a="' + b'\\"' * 20_000],
    ids=["a semicolon and a space", "a space", "a tab", "an empty parameter", "a parameter", "a quoted pair"],
)
def test_refuses_a_long_field_that_is_not_server_sent_events_in_time_of_its_length(
    reader: str, parameters: bytes
) -> None:
    # Each part the grammar lets repeat, 20,000 times, the quoted pairs in one value with no end, then a comma, which
    # no parameter holds, so that the whole field is read before it is refused. A reading that backtracks takes time
    # that grows without bound with such a field, read before any byte of the body, and a pattern's match holds the
    # interpreter's lock all through, so that no thread of this process could end the case: the read runs in a
    # process of its own, given the field once it has started, and killed once its time is up.
    field = b"text/event-stream" + parameters + b","
    command = [sys.executable, "-c", _READ_IN_A_PROCESS, str(Path(__file__).parent), reader]
    with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as child:
        assert child.stdout is not None
        assert child.stdout.readline() == b"started\n"
        try:
            read, _ = child.communicate(field, timeout=2)
        except subprocess.TimeoutExpired:
            child.kill()
            pytest.fail("the field was not read within 2 s")
    # No step given, and the refusal.
    assert read == b"0 UnexpectedResponseError\n"


_READ_IN_A_PROCESS = """
import asyncio, sys
sys.path.insert(0, sys.argv[1])
from test_stand_in import read, with_content_type
sys.stdout.buffer.write(b"started\\n")
sys.stdout.buffer.flush()
steps, error = asyncio.run(read(sys.argv[2], with_content_type(sys.stdin.buffer.read())))
sys.stdout.buffer.write(f"{len(steps)} {type(error).__name__}\\n".encode())
"""
"""Reads a follow through the client its second argument names, of an answer whose ``Content-Type`` is the bytes it is
given, once it says it has started, and writes how many steps it gave and its error's class, as bytes, so that each
line ends in ``\\n`` on Windows too, where text written to a pipe ends its lines in ``\\r\\n``."""


def with_content_type(field: bytes) -> Answer:
    """An answer of a ``batchEnded`` whose one ``Content-Type`` field is ``field``, as its bytes."""
    return lambda _: httpx.Response(200, headers=[(CONTENT_TYPE, field)], stream=_Chunks([BATCH_ENDED]))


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


@both
async def test_a_part_of_a_jobs_pages_that_does_not_read_is_refused_naming_the_model_of_a_jobs_part(
    reader: str,
) -> None:
    # A part is read as a job's of either kind, so the refusal of a success's body names that model, as the refusal
    # of any success's body that does not read names the model it is read by.
    def answer(_: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={})

    refusal = r"^The Engine answered with HTTP 200 and a body that is not a JobPartResponse, at data: Field required$"
    if reader == "sync":
        with (
            httpx.Client(transport=httpx.MockTransport(answer)) as http,
            Xrio(ENGINE, api_key=KEY, http_client=http) as client,
        ):
            with pytest.raises(UnexpectedResponseError, match=refusal):
                client.get_job_pages("j1")
            with pytest.raises(UnexpectedResponseError, match=refusal):
                next(client.job_pages("j1"))
        return
    async with (
        httpx.AsyncClient(transport=httpx.MockTransport(answer)) as async_http,
        AsyncXrio(ENGINE, api_key=KEY, http_client=async_http) as async_client,
    ):
        with pytest.raises(UnexpectedResponseError, match=refusal):
            await async_client.get_job_pages("j1")
        with pytest.raises(UnexpectedResponseError, match=refusal):
            await anext(async_client.job_pages("j1"))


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
            lambda: client.search("rivers"),
            lambda: client.map("https://example.com/"),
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
        {"query": "rivers"},
        {"url": "https://example.com/"},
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


def test_waits_for_a_fetchs_a_searchs_or_a_maps_answer_as_long_as_it_may_take_and_thirty_seconds_more() -> None:
    # With no time of its own, as long as the contract lets any Fetch, Search or Map take, 290 seconds: no default of
    # the Engine's.
    engine = _Receiving()
    with (
        httpx.Client(transport=httpx.MockTransport(engine)) as http,
        Xrio(ENGINE, api_key=KEY, http_client=http) as client,
    ):
        fetches: list[Callable[[], object]] = [
            lambda: client.fetch("https://example.com/"),
            lambda: client.fetch_urls(["https://example.com/a"]),
            lambda: client.fetch("https://example.com/", timeout_ms=5000),
            lambda: client.search("rivers"),
            lambda: client.search("rivers", timeout_ms=5000),
            lambda: client.map("https://example.com/"),
            lambda: client.map("https://example.com/", timeout_ms=5000),
        ]
        for call in fetches:
            with pytest.raises(InternalError):
                call()
    assert engine.reads == [320.0, 320.0, 35.0, 320.0, 35.0, 320.0, 35.0]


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


class _Parts:
    """A stand-in that answers each read of a Batch's pages with the next of ``parts``, and keeps each query.

    As it answers the second, it records the pages and parts of the first still alive, which should be none: the
    reader has let them go, and the caller holds none.
    """

    def __init__(self, parts: list[dict[str, Any]]) -> None:
        self._parts = iter(parts)
        self.queries: list[str] = []
        self.given_pages: list[weakref.ref[BatchPage | CrawlPage]] = []
        self.kept: list[object] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        # The id is one segment of the path, its slash encoded.
        assert (request.method, request.url.raw_path.partition(b"?")[0]) == ("GET", b"/v1/jobs/b%2Fc/pages")
        self.queries.append(request.url.query.decode())
        if len(self.queries) == 2:
            gc.collect()
            self.kept = [page for page in (ref() for ref in self.given_pages) if page is not None]
            self.kept += [kept for kept in gc.get_objects() if isinstance(kept, BatchPart)]
        return httpx.Response(200, json={"data": next(self._parts), "meta": {"requestId": "r"}})


# The first part's cursor is outside the form the Engine writes today: it is sent back as given, since the client keeps
# no copy of that form.
PARTS: list[dict[str, Any]] = [
    {
        "kind": "batch",
        "pages": [
            {"url": "https://example.com/u0", "status": "running"},
            {"url": "https://example.com/u1", "status": "queued"},
        ],
        "next": "MS5i.x~",
    },
    {"kind": "batch", "pages": [{"url": "https://example.com/u2", "status": "cancelled"}]},
]
# An HTTP client's own parameters, which it would add to every request: a saved cursor among them.
DEFAULT_QUERY = {"cursor": "saved", "other": "x"}


async def test_reads_every_part_by_the_cursor_each_gives_holding_one_part_at_most() -> None:
    engine, async_engine = _Parts(PARTS), _Parts(PARTS)
    with (
        httpx.Client(transport=httpx.MockTransport(engine), params=DEFAULT_QUERY) as http,
        Xrio(ENGINE, api_key=KEY, http_client=http) as client,
    ):
        read_pages = []
        for page in client.job_pages("b/c"):
            engine.given_pages.append(weakref.ref(page))
            read_pages.append((page.url, page.status))
            del page
    async with (
        httpx.AsyncClient(transport=httpx.MockTransport(async_engine), params=DEFAULT_QUERY) as async_http,
        AsyncXrio(ENGINE, api_key=KEY, http_client=async_http) as async_client,
    ):
        async_read_pages = []
        async for async_page in async_client.job_pages("b/c"):
            async_engine.given_pages.append(weakref.ref(async_page))
            async_read_pages.append((async_page.url, async_page.status))
            del async_page
    for pages_read, stand_in in [(read_pages, engine), (async_read_pages, async_engine)]:
        assert pages_read == [
            ("https://example.com/u0", "running"),
            ("https://example.com/u1", "queued"),
            ("https://example.com/u2", "cancelled"),
        ]
        # Each read carries its own query alone, none of the HTTP client's.
        assert stand_in.queries == ["", "cursor=MS5i.x~"]
        assert stand_in.kept == []


def test_sends_no_query_or_event_to_follow_on_from_but_its_own_whatever_the_http_client_adds() -> None:
    seen: list[httpx.Request] = []

    def answer(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        if request.url.path == "/v1/health":
            return httpx.Response(200, json={"data": {"status": "ok"}, "meta": {"requestId": "r"}})
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, stream=_Chunks([page_ended(3)]))

    with (
        httpx.Client(transport=httpx.MockTransport(answer), params=DEFAULT_QUERY, headers={LAST_EVENT_ID: "5"}) as http,
        Xrio(ENGINE, api_key=KEY, http_client=http) as client,
    ):
        client.health()
        for after in [None, 2, _Sequence.SECOND, _Overriding(2)]:
            with closing(client.job_events("b", after=after)) as events:
                next(events)
    assert [str(request.url) for request in seen] == [f"{ENGINE}/v1/health"] + [f"{ENGINE}/v1/jobs/b/events"] * 4
    # The HTTP client's Last-Event-ID goes with no read of the events: a follow from the start sends none, and one on
    # from an event sends the call's own, by the number the int holds, whatever its class's methods say.
    assert [request.headers.get(LAST_EVENT_ID) for request in seen[1:]] == [None, "2", "2", "2"]


class _Loose(str):
    """Text that compares equal to any other once both are stripped, as a caller's own class of string may."""

    __slots__ = ()

    def __eq__(self, other: object) -> bool:
        return isinstance(other, str) and self.strip() == other.strip()

    __hash__ = str.__hash__


class _Disguised(str):
    """Text whose own ``__str__`` gives other text, as the HTTP client would write it."""

    __slots__ = ()

    def __str__(self) -> str:
        return ""


class _Encoded(str):
    """Text whose own ``encode`` gives other bytes, as ``quote`` would call it for a path."""

    __slots__ = ()

    def encode(self, encoding: str = "utf-8", errors: str = "strict") -> bytes:  # noqa: ARG002 (str's own signature)
        return b"other"


def test_a_batchs_id_is_sent_as_its_own_text_whatever_its_class_encodes() -> None:
    # The id is one segment of the path, as its own text, not what its class's encode gives.
    engine = _Parts([{"kind": "batch", "pages": [{"url": "https://example.com/u0", "status": "queued"}]}])
    with (
        httpx.Client(transport=httpx.MockTransport(engine)) as http,
        Xrio(ENGINE, api_key=KEY, http_client=http) as client,
    ):
        client.get_job_pages(_Encoded("b/c"))
    assert engine.queries == [""]


def test_a_cursor_of_any_non_empty_text_is_sent_as_given_whatever_its_class_compares_or_writes() -> None:
    # A space is text the Engine may judge; a class whose equality says it is empty does not make it so.
    engine = _Parts([{"kind": "batch", "pages": [{"url": "https://example.com/u0", "status": "queued"}]}] * 2)
    with (
        httpx.Client(transport=httpx.MockTransport(engine)) as http,
        Xrio(ENGINE, api_key=KEY, http_client=http) as client,
    ):
        client.get_job_pages("b/c", cursor=_Loose(" "))
        # And its own text is what goes, not what its class's __str__ would write.
        client.get_job_pages("b/c", cursor=_Disguised("MS5i"))
    assert engine.queries == ["cursor=+", "cursor=MS5i"]


@pytest.mark.parametrize(
    ("part", "where"),
    [
        ({"kind": "batch", "pages": []}, r"at data\.BatchPart\.pages"),
        (
            {"kind": "batch", "pages": [{"url": "https://example.com/u", "status": "queued"}], "next": ""},
            r"at data\.BatchPart\.next",
        ),
    ],
    ids=["no page", "an empty cursor"],
)
def test_a_part_with_no_page_or_an_empty_cursor_is_refused(part: dict[str, Any], where: str) -> None:
    # A cursor is the Engine's own text, read as any but the empty, which names no part and would be sent as none.
    with (
        answering(200, {"data": part, "meta": {"requestId": "r"}}) as http,
        Xrio(ENGINE, api_key=KEY, http_client=http) as client,
        pytest.raises(UnexpectedResponseError, match=where),
    ):
        client.get_job_pages("b")


CRAWL: dict[str, Any] = {
    "kind": "crawl",
    "id": "c",
    "status": "running",
    "submittedAt": "2026-12-02T08:00:00.000Z",
    "limit": 5,
    "pages": {"total": 1, "queued": 1, "running": 0, "succeeded": 0, "failed": 0, "skipped": 0, "cancelled": 0},
    "dropped": 0,
}
"""A Crawl as its submission answers it: its start URL's page alone."""


async def test_submits_a_crawl_as_its_caller_wrote_it_and_reads_its_answer_as_a_crawl() -> None:
    # Only what the caller wrote is sent, its options under the Engine's names, so that the Engine applies every
    # default; the 202 a submission is answered with reads as the Crawl, through each client.
    sent: list[tuple[str, str, object]] = []

    def answer(request: httpx.Request) -> httpx.Response:
        sent.append((request.method, request.url.path, json.loads(request.content)))
        return httpx.Response(202, json={"data": CRAWL, "meta": {"requestId": "r"}})

    with (
        httpx.Client(transport=httpx.MockTransport(answer)) as http,
        Xrio(ENGINE, api_key=KEY, http_client=http) as client,
    ):
        answers = [
            client.submit_crawl("https://example.com/"),
            client.submit_crawl("https://example.com/", limit=5, max_depth=2, include=["/docs/*"]),
        ]
    async with (
        httpx.AsyncClient(transport=httpx.MockTransport(answer)) as async_http,
        AsyncXrio(ENGINE, api_key=KEY, http_client=async_http) as async_client,
    ):
        answers += [
            await async_client.submit_crawl("https://example.com/"),
            await async_client.submit_crawl("https://example.com/", limit=5, max_depth=2, include=["/docs/*"]),
        ]
    with_options = {"url": "https://example.com/", "limit": 5, "maxDepth": 2, "include": ["/docs/*"]}
    assert sent == [("POST", "/v1/crawl", {"url": "https://example.com/"}), ("POST", "/v1/crawl", with_options)] * 2
    for submitted in answers:
        assert isinstance(submitted.data, Crawl)
        crawl = submitted.data
        assert (crawl.id, crawl.status, crawl.limit, crawl.dropped, crawl.ended_at) == ("c", "running", 5, 0, None)
        assert (crawl.pages.total, crawl.pages.queued, crawl.pages.skipped) == (1, 1, 0)
        assert submitted.meta.request_id == "r"


def _nothing_sent(request: httpx.Request) -> httpx.Response:
    message = f"nothing should be sent, but {request.method} {request.url} was"
    raise AssertionError(message)


@pytest.mark.parametrize(
    ("options", "named"),
    [
        ({"screenshot": ScreenshotRequest()}, "screenshot"),
        ({"max_dept": 2}, "max_dept"),
        ({"urls": ["https://example.com/a"]}, "urls"),
    ],
    ids=["a Screenshot", "a misspelled option", "a Batch's URLs"],
)
async def test_refuses_an_option_a_crawl_does_not_take_before_sending(options: dict[str, Any], named: str) -> None:
    # A Crawl's results are kept in the Engine's database, which takes no Screenshot, and no one waits on a Crawl to
    # see an option it went without: each is refused by name, through each client, and nothing reaches the stand-in.
    with (
        httpx.Client(transport=httpx.MockTransport(_nothing_sent)) as http,
        Xrio(ENGINE, api_key=KEY, http_client=http) as client,
        pytest.raises(ValidationError, match=f"\n{named}\n"),
    ):
        client.submit_crawl("https://example.com/", **options)
    async with (
        httpx.AsyncClient(transport=httpx.MockTransport(_nothing_sent)) as async_http,
        AsyncXrio(ENGINE, api_key=KEY, http_client=async_http) as async_client,
    ):
        with pytest.raises(ValidationError, match=f"\n{named}\n"):
            await async_client.submit_crawl("https://example.com/", **options)


async def test_reads_a_crawl_read_or_cancelled_by_its_id_as_a_crawl() -> None:
    # The job routes take a job of any kind: a Crawl's id gives the Crawl, not a job of a kind the client does not
    # know.
    ended = {
        **CRAWL,
        "status": "cancelled",
        "endedAt": "2026-12-02T08:01:00.000Z",
        "expiresAt": "2026-12-09T08:01:00.000Z",
        "pages": {**CRAWL["pages"], "total": 4, "queued": 0, "succeeded": 1, "skipped": 1, "cancelled": 2},
        "dropped": 7,
    }
    sent: list[tuple[str, str]] = []

    def answer(request: httpx.Request) -> httpx.Response:
        sent.append((request.method, request.url.path))
        return httpx.Response(200, json={"data": ended, "meta": {"requestId": "r"}})

    with (
        httpx.Client(transport=httpx.MockTransport(answer)) as http,
        Xrio(ENGINE, api_key=KEY, http_client=http) as client,
    ):
        answers = [client.get_job("c"), client.cancel_job("c")]
    async with (
        httpx.AsyncClient(transport=httpx.MockTransport(answer)) as async_http,
        AsyncXrio(ENGINE, api_key=KEY, http_client=async_http) as async_client,
    ):
        answers += [await async_client.get_job("c"), await async_client.cancel_job("c")]
    assert sent == [("GET", "/v1/jobs/c"), ("DELETE", "/v1/jobs/c")] * 2
    for read in answers:
        assert isinstance(read.data, Crawl)
        assert (read.data.status, read.data.dropped, read.data.pages.skipped, read.data.pages.cancelled) == (
            "cancelled",
            7,
            1,
            2,
        )
        assert read.data.ended_at is not None
        assert read.data.expires_at is not None


LINKS = {"found": 3, "added": 2, "dropped": 1}
"""What a Crawl did with a page's links: one of them past its limit."""

CRAWL_PAGES: list[dict[str, Any]] = [
    # The start URL's page, at depth 0, keeps the URL as the request gave it, its fragment included.
    {
        "url": "https://example.com/#top",
        "status": "succeeded",
        "depth": 0,
        "data": {"url": "https://example.com/"},
        "meta": META,
        "links": LINKS,
    },
    {"url": "https://example.com/a", "status": "running", "depth": 1},
    {
        "url": "https://example.com/b",
        "status": "failed",
        "depth": 1,
        "error": {"type": "navigation_failed", "message": "m", "retryable": True},
    },
    {
        "url": "https://example.com/c",
        "status": "skipped",
        "depth": 1,
        "reason": "redirected",
        "redirectedTo": "https://example.com/d",
        "links": {"found": 1, "added": 1, "dropped": 0},
    },
    # robots.txt refused it at its own URL: there is nowhere it led to give.
    {"url": "https://example.com/private", "status": "skipped", "depth": 2, "reason": "disallowed"},
]
"""A part of a Crawl's pages, one of each kind."""


async def test_reads_a_part_of_a_crawls_pages_each_as_its_kind() -> None:
    # A part names its job's kind, so a Crawl's pages are read as a Crawl's, each with its depth and what the Crawl
    # did with its links, and a Crawl's pages are given one at a time as a Batch's are, through each client.
    def answer(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/v1/jobs/c/pages", request.url.path
        first = request.url.query == b""
        part = (
            {"kind": "crawl", "pages": CRAWL_PAGES[:3], "next": "two"}
            if first
            else {"kind": "crawl", "pages": CRAWL_PAGES[3:]}
        )
        return httpx.Response(200, json={"data": part, "meta": {"requestId": "r"}})

    with (
        httpx.Client(transport=httpx.MockTransport(answer)) as http,
        Xrio(ENGINE, api_key=KEY, http_client=http) as client,
    ):
        parts = [client.get_job_pages("c")]
        each: list[list[BatchPage | CrawlPage]] = [list(client.job_pages("c"))]
    async with (
        httpx.AsyncClient(transport=httpx.MockTransport(answer)) as async_http,
        AsyncXrio(ENGINE, api_key=KEY, http_client=async_http) as async_client,
    ):
        parts.append(await async_client.get_job_pages("c"))
        each.append([page async for page in async_client.job_pages("c")])
    for read in parts:
        assert isinstance(read.data, CrawlPart)
        assert (len(read.data.pages), read.data.next) == (3, "two")
    for pages in each:
        succeeded, running, failed, redirected, disallowed = pages
        assert isinstance(succeeded, CrawlSucceededPage)
        assert (succeeded.url, succeeded.depth, succeeded.data.url) == (
            "https://example.com/#top",
            0,
            "https://example.com/",
        )
        assert succeeded.links == CrawlLinks(found=3, added=2, dropped=1)
        assert isinstance(running, CrawlPendingPage)
        assert (running.status, running.depth) == ("running", 1)
        assert isinstance(failed, CrawlFailedPage)
        assert (failed.error.type, failed.links, failed.meta) == ("navigation_failed", None, None)
        assert isinstance(redirected, CrawlSkippedPage)
        assert (redirected.reason, redirected.redirected_to) == ("redirected", "https://example.com/d")
        assert redirected.links == CrawlLinks(found=1, added=1, dropped=0)
        assert isinstance(disallowed, CrawlSkippedPage)
        assert (disallowed.reason, disallowed.depth, disallowed.redirected_to, disallowed.links) == (
            "disallowed",
            2,
            None,
            None,
        )


CRAWL_STEPS: list[dict[str, Any]] = [
    {"type": "crawlPageEnded", "sequence": 1, "position": 0, "page": CRAWL_PAGES[0]},
    {"type": "crawlWaiting", "sequence": 2, "reason": "storage"},
    {"type": "crawlResumed", "sequence": 3},
    {
        "type": "crawlPageEnded",
        "sequence": 4,
        "position": 1,
        "page": {
            "url": "https://example.com/old",
            "status": "skipped",
            "depth": 1,
            "reason": "excluded",
            "redirectedTo": "https://example.com/admin/",
        },
    },
    {"type": "jobEnded", "kind": "crawl", "sequence": 5, "status": "completed"},
]
"""A Crawl's events, from its first page to its end."""


@both
async def test_reads_a_crawls_events_each_as_its_kind_and_ends_on_its_job_ended(reader: str) -> None:
    steps, error = await read(reader, _Engine([frame(step) for step in CRAWL_STEPS]))
    assert error is None
    assert [type(step) for step in steps] == [
        CrawlPageEndedEvent,
        CrawlWaitingEvent,
        CrawlResumedEvent,
        CrawlPageEndedEvent,
        JobEndedEvent,
    ]
    fetched, waiting, _, skipped, ended = steps
    assert isinstance(fetched, CrawlPageEndedEvent)
    assert isinstance(fetched.page, CrawlSucceededPage)
    assert fetched.page.links == CrawlLinks(found=3, added=2, dropped=1)
    assert isinstance(waiting, CrawlWaitingEvent)
    assert waiting.reason == "storage"
    assert isinstance(skipped, CrawlPageEndedEvent)
    assert isinstance(skipped.page, CrawlSkippedPage)
    assert (skipped.position, skipped.page.reason, skipped.page.redirected_to) == (
        1,
        "excluded",
        "https://example.com/admin/",
    )
    assert isinstance(ended, JobEndedEvent)
    assert (ended.kind, ended.status) == ("crawl", "completed")
    # Cut before that end, the Crawl's own events still tell where to follow on.
    steps, error = await read(reader, _Engine([frame(step) for step in CRAWL_STEPS[:4]]))
    assert [type(step) for step in steps][-1] is CrawlPageEndedEvent
    assert isinstance(error, EngineConnectionError)
    assert "follow on with after=4" in str(error)


async def test_an_error_keeps_the_request_id_its_answer_carried() -> None:
    # The id the Engine's logs and traces carry, as the body gave it: an answer's error, through both clients, and the
    # error a Batch's events ended with.
    error = {"type": "blocked", "message": "m", "retryable": True, "requestId": "req-7", "details": {"verdict": "x"}}
    with (
        answering(502, {"error": error}) as http,
        Xrio(ENGINE, api_key=KEY, http_client=http) as client,
        pytest.raises(BlockedError) as raised,
    ):
        client.health()
    async with (
        httpx.AsyncClient(
            transport=httpx.MockTransport(lambda _: httpx.Response(502, json={"error": error}))
        ) as async_http,
        AsyncXrio(ENGINE, api_key=KEY, http_client=async_http) as async_client,
    ):
        with pytest.raises(BlockedError) as async_raised:
            await async_client.health()
    failed = "event: failed\ndata: {}\n\n".format(json.dumps({"error": {**error, "type": "internal"}}))
    for reader in ["sync", "async"]:
        _, ended = await read(reader, _Engine([page_ended(1), failed]))
        assert isinstance(ended, InternalError)
        assert ended.request_id == "req-7"
    assert (raised.value.request_id, async_raised.value.request_id) == ("req-7", "req-7")


class _Key(str, Enum):
    """A key as a member of an enum of keys, whose own __str__ writes its name."""

    ENGINE = KEY


async def test_a_key_given_as_a_subclass_of_str_is_sent_as_its_own_text() -> None:
    # The key checked is the key sent: its own text, not what its class's __str__ or __format__ writes, which for an
    # enum's member is its name from Python 3.12 on.
    sent: list[str] = []

    def answer(request: httpx.Request) -> httpx.Response:
        sent.append(request.headers["authorization"])
        return httpx.Response(200, json={"data": {"status": "ok"}, "meta": {"requestId": "r"}})

    with (
        httpx.Client(transport=httpx.MockTransport(answer)) as http,
        Xrio(ENGINE, api_key=_Key.ENGINE, http_client=http) as client,
    ):
        client.health()
    async with (
        httpx.AsyncClient(transport=httpx.MockTransport(answer)) as async_http,
        AsyncXrio(ENGINE, api_key=_Key.ENGINE, http_client=async_http) as async_client,
    ):
        await async_client.health()
    assert sent == [f"Bearer {KEY}"] * 2


PLAYBOOK = {
    "site": "example.com",
    "modes": {"headless": {"attempts": 3, "succeeded": 2, "successRate": 2 / 3}},
    "checks": {"cleared": 1, "medianMs": 1500, "longestMs": 1500.5},
}
"""A Playbook of one Mode and a check that cleared, as the Engine writes one."""


@pytest.mark.parametrize(
    ("site", "path"),
    [
        ("example.com", b"/v1/playbooks/example.com"),
        # One segment of the path whatever it holds, so that no slash, query or fragment in it names another route.
        ("a/b?c#d", b"/v1/playbooks/a%2Fb%3Fc%23d"),
        # 253 bytes, the most a Site may hold, is sent.
        ("\u00e9" * 126 + "a", b"/v1/playbooks/" + b"%C3%A9" * 126 + b"a"),
    ],
)
async def test_a_site_is_sent_as_one_segment_of_its_path_and_its_answer_read(site: str, path: bytes) -> None:
    sent: list[tuple[str, bytes]] = []

    def answer(request: httpx.Request) -> httpx.Response:
        sent.append((request.method, request.url.raw_path))
        data = PLAYBOOK if request.method == "GET" else {"site": "example.com", "forgotten": 3}
        return httpx.Response(200, json={"data": data, "meta": {"requestId": "r"}})

    with (
        httpx.Client(transport=httpx.MockTransport(answer)) as http,
        Xrio(ENGINE, api_key=KEY, http_client=http) as client,
    ):
        read = [client.get_playbook(site)]
        reset = [client.reset_playbook(site)]
    async with (
        httpx.AsyncClient(transport=httpx.MockTransport(answer)) as async_http,
        AsyncXrio(ENGINE, api_key=KEY, http_client=async_http) as async_client,
    ):
        read.append(await async_client.get_playbook(site))
        reset.append(await async_client.reset_playbook(site))
    assert sent == [("GET", path), ("DELETE", path)] * 2
    for playbook in read:
        assert (playbook.data.site, playbook.data.pinned_mode, playbook.meta.request_id) == ("example.com", None, "r")
        assert playbook.data.modes == PlaybookModes(
            headless=PlaybookModeRecord(attempts=3, succeeded=2, success_rate=2 / 3)
        )
        assert playbook.data.checks == PlaybookChecks(cleared=1, median_ms=1500, longest_ms=1500.5)
    for forgotten in reset:
        assert (forgotten.data.site, forgotten.data.forgotten) == ("example.com", 3)


@both
@FAILING_CLOSES
async def test_a_close_that_fails_once_the_batch_ended_takes_nothing_from_its_end(
    reader: str, failing: type[_Chunks]
) -> None:
    # The batchEnded is read before the stream closes: a close that fails then gives the caller the end all the same.
    steps, error = await read(reader, _Engine([page_ended(0), BATCH_ENDED], failing))
    assert error is None
    assert [type(step) for step in steps] == [PageEndedEvent, BatchEndedEvent]


@both
@FAILING_CLOSES
async def test_a_close_that_fails_after_a_failed_event_takes_nothing_from_its_error(
    reader: str, failing: type[_Chunks]
) -> None:
    steps, error = await read(reader, _Engine([page_ended(0), FAILED], failing))
    assert [type(step) for step in steps] == [PageEndedEvent]
    assert isinstance(error, InternalError)


@both
async def test_a_close_that_fails_before_an_end_is_still_a_cut_stream(reader: str) -> None:
    steps, error = await read(reader, _Engine([page_ended(2)], _FailingClose))
    assert len(steps) == 1
    assert isinstance(error, EngineConnectionError)
    assert "follow on with after=2" in str(error)


GZIP_THAT_IS_NOT = {"content-encoding": "gzip"}
"""Headers of an answer whose body is marked gzip, which a body of plain text, long enough for its header to be read,
is not."""


@pytest.mark.parametrize("status", [200, 500])
@EVERY_CLOSE
async def test_an_answer_whose_body_does_not_decode_is_one_not_in_the_contracts_shape(
    status: int, stream: type[_Chunks]
) -> None:
    # Streamed, as httpx's transport gives every answer, the body is read and decoded by the client, which keeps the
    # answer's status; a close that fails takes nothing from the error.
    def answer(_: httpx.Request) -> httpx.Response:
        headers = {"content-type": "application/json", **GZIP_THAT_IS_NOT}
        return httpx.Response(status, headers=headers, stream=stream(["not gzip"]))

    with (
        httpx.Client(transport=httpx.MockTransport(answer)) as http,
        Xrio(ENGINE, api_key=KEY, http_client=http) as client,
        pytest.raises(UnexpectedResponseError, match="does not decode as its encoding says") as raised,
    ):
        client.health()
    assert raised.value.status == status
    async with (
        httpx.AsyncClient(transport=httpx.MockTransport(answer)) as async_http,
        AsyncXrio(ENGINE, api_key=KEY, http_client=async_http) as async_client,
    ):
        with pytest.raises(UnexpectedResponseError, match="does not decode as its encoding says") as awaited:
            await async_client.health()
    assert awaited.value.status == status


async def test_a_call_whose_answer_is_decoded_as_it_is_sent_and_does_not_decode_has_no_status() -> None:
    # A body httpx reads inside its send, as a redirect's that a caller's HTTP client follows, or a stand-in's given
    # whole, is decoded before the answer is given: an error all the same, with no status, through each client.
    def answer(_: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200, headers={"content-type": "application/json", **GZIP_THAT_IS_NOT}, content=b"not gzip"
        )

    with (
        httpx.Client(transport=httpx.MockTransport(answer)) as http,
        Xrio(ENGINE, api_key=KEY, http_client=http) as client,
        pytest.raises(UnexpectedResponseError, match="does not decode as its encoding says") as raised,
    ):
        client.health()
    assert raised.value.status is None
    async with (
        httpx.AsyncClient(transport=httpx.MockTransport(answer)) as async_http,
        AsyncXrio(ENGINE, api_key=KEY, http_client=async_http) as async_client,
    ):
        with pytest.raises(UnexpectedResponseError, match="does not decode as its encoding says") as awaited:
            await async_client.health()
    assert awaited.value.status is None


@both
async def test_an_answer_decoded_as_it_is_sent_that_does_not_decode_has_no_status(reader: str) -> None:
    # A body httpx reads inside its send, as a redirect's that a caller's HTTP client follows, or a stand-in's given
    # whole, is decoded before the answer is given: an error all the same, with no status.
    def answer(_: httpx.Request) -> httpx.Response:
        headers = {"content-type": "text/event-stream", **GZIP_THAT_IS_NOT}
        return httpx.Response(200, headers=headers, content=b"not gzip")

    steps, error = await read(reader, answer)
    assert steps == []
    assert isinstance(error, UnexpectedResponseError), error
    assert error.status is None


@both
@pytest.mark.parametrize("status", [200, 500])
@EVERY_CLOSE
async def test_a_batchs_events_whose_body_does_not_decode_are_an_answer_not_in_the_contracts_shape(
    reader: str, status: int, stream: type[_Chunks]
) -> None:
    # Streamed, as an Engine's events are, the body is decoded as it is read: in the events' loop for a 200, and in
    # the read of an error's body for another status. A close that fails then takes nothing from the error.
    def answer(_: httpx.Request) -> httpx.Response:
        headers = {"content-type": "text/event-stream", **GZIP_THAT_IS_NOT}
        return httpx.Response(status, headers=headers, stream=stream(["not gzip"]))

    steps, error = await read(reader, answer)
    assert steps == []
    assert isinstance(error, UnexpectedResponseError), error
    assert "does not decode as its encoding says" in str(error)
    assert error.status == status
