# SPDX-License-Identifier: MIT
"""The clients of the Engine's REST API: ``Xrio``, which waits for each answer, and ``AsyncXrio``, which awaits it.

Each operation is described once, as the request it sends and the model its
answer is read as (``_Call``), and each client only sends it, so that the two
clients cannot differ in what they send or read.
"""

import ipaddress
import os
import re
from collections.abc import AsyncGenerator, Generator, Iterator, Sequence
from dataclasses import dataclass
from importlib.metadata import version
from types import TracebackType
from typing import Any, Generic, TypeVar
from urllib.parse import quote, urlsplit

import httpx
from pydantic import BaseModel, TypeAdapter, ValidationError
from typing_extensions import Self, Unpack

from xrio._errors import EngineConnectionError, KeyFileError, UnexpectedResponseError, XrioError, error_from
from xrio._key_file import default_state_directory, read_key
from xrio._models import (
    BatchEventResponse,
    BatchRequest,
    BatchResponse,
    ErrorBody,
    FetchOptions,
    FetchRequest,
    FetchResponse,
    FetchUrlsRequest,
    FetchUrlsResponse,
    HealthResponse,
    PageOptions,
)
from xrio._server_events import ServerEventReader

DEFAULT_TIMEOUT = httpx.Timeout(30.0)
"""How long a client waits to connect, to send, and for an answer other than a Fetch's or a Batch's events, in seconds.

A Fetch's answer is waited for as long as the request gives its pages, or the
longest the contract lets a Fetch take when it gives none, and 30 seconds
more; a Batch's events, for as long as four of the comments the Engine writes
while it has nothing to say, 15 seconds apart.
"""

_MARGIN_SECONDS = 30.0
"""How much longer than its pages' time a Fetch's answer is waited for: for the cache, and the answer's way back."""

_MAX_PAGE_MS = 300_000
"""The longest a Fetch may give its pages, in milliseconds, as the contract bounds ``timeout_ms``."""

_EVENTS_READ_SECONDS = 60.0
"""How long a Batch's events may go without a byte before the connection is taken for lost."""

LAST_EVENT_ID = "last-event-id"
"""The header that names the last event of a Batch already seen, as the contract names it."""

FAILED_EVENT = "failed"
"""The name of the event that ends a Batch's events with an error, as the contract names it."""

_USER_AGENT = f"xrio-python/{version('xrio')}"

_HEADER_VALUE = re.compile(r"[\x21-\x7e]+")
"""What a key may hold: the visible ASCII characters, all an HTTP header carries without changing them."""

_fetch_request = TypeAdapter(FetchRequest)
_fetch_urls_request = TypeAdapter(FetchUrlsRequest)
_batch_request = TypeAdapter(BatchRequest)

_ResultModel = TypeVar("_ResultModel", bound=BaseModel)
_RequestBody = TypeVar("_RequestBody", FetchRequest, FetchUrlsRequest, BatchRequest)


@dataclass(frozen=True)
class _Call(Generic[_ResultModel]):
    """One request to the Engine, and the model its answer is read as."""

    method: str
    path: str
    model: type[_ResultModel]
    body: dict[str, Any] | None = None
    read: float | None = None
    """How long its answer is waited for, in seconds; ``None`` for the HTTP client's own limit."""


def _body(adapter: TypeAdapter[_RequestBody], request: dict[str, object]) -> dict[str, Any]:
    """``request`` checked as ``adapter``'s type, and written as the Engine reads it, under the contract's names."""
    written: dict[str, Any] = adapter.dump_python(adapter.validate_python(request), mode="json", by_alias=True)
    return written


def _urls(urls: Sequence[str]) -> list[str]:
    # A string is a sequence of strings too: one URL given alone would be sent as a URL for each of its characters.
    if isinstance(urls, str):
        message = "urls takes a list of URLs: give one URL as [url], or fetch it with fetch(url)"
        raise TypeError(message)
    return list(urls)


def _fetch_read_seconds(body: dict[str, Any]) -> float:
    """How long a Fetch's answer is waited for, from the time its body gives its pages."""
    # Without a time of its own, the longest any Fetch may take: the client copies no default of the Engine's, whose
    # own may change. A time out of the contract's bounds, which the Engine refuses at once, is held to them, so that
    # neither a negative one nor one too large for a float ends the wait, or the request, before that answer.
    timeout_ms: int = body.get("timeoutMs", _MAX_PAGE_MS)
    pages = min(max(timeout_ms, 0), _MAX_PAGE_MS) / 1000
    return pages + _MARGIN_SECONDS


def _health() -> _Call[HealthResponse]:
    return _Call("GET", "/v1/health", HealthResponse)


def _fetch(url: str, options: FetchOptions) -> _Call[FetchResponse]:
    body = _body(_fetch_request, {**options, "url": url})
    return _Call("POST", "/v1/fetch", FetchResponse, body, _fetch_read_seconds(body))


def _fetch_urls(urls: Sequence[str], options: FetchOptions) -> _Call[FetchUrlsResponse]:
    body = _body(_fetch_urls_request, {**options, "urls": _urls(urls)})
    return _Call("POST", "/v1/fetch", FetchUrlsResponse, body, _fetch_read_seconds(body))


def _submit_batch(urls: Sequence[str], options: PageOptions) -> _Call[BatchResponse]:
    return _Call("POST", "/v1/batch", BatchResponse, _body(_batch_request, {**options, "urls": _urls(urls)}))


def _job_path(batch_id: str, rest: str = "") -> str:
    return f"/v1/jobs/{quote(batch_id, safe='')}{rest}"


def _get_batch(batch_id: str) -> _Call[BatchResponse]:
    return _Call("GET", _job_path(batch_id), BatchResponse)


def _cancel_batch(batch_id: str) -> _Call[BatchResponse]:
    return _Call("DELETE", _job_path(batch_id), BatchResponse)


def _is_loopback(base_url: str) -> bool:
    """Whether ``base_url`` names a loopback address itself, as ``xrio serve`` listens on one.

    A name, ``localhost`` included, is not one: what it resolves to is the system's to say, and could send the key
    file's key elsewhere.
    """
    try:
        return ipaddress.ip_address(urlsplit(base_url).hostname or "").is_loopback
    except ValueError:
        return False


def _names_localhost(base_url: str) -> bool:
    """Whether ``base_url`` names ``localhost``, which a request to this machine takes no proxy to reach."""
    # A name with a dot at its end is the same name, written in full.
    return (urlsplit(base_url).hostname or "").removesuffix(".") == "localhost"


class _Engine:
    """Where an Engine is, the headers that reach it, and how a request to it is sent and read."""

    def __init__(self, base_url: str, api_key: str | None, state_directory: str | os.PathLike[str] | None) -> None:
        self.base_url = base_url.rstrip("/")
        on_this_machine = _is_loopback(self.base_url)
        if api_key is None and not on_this_machine:
            # The key file holds this machine's Engine's key: sent to another, it would give that one this one's key.
            # Only an address on loopback is known to be this machine: a name, as localhost, resolves as the system
            # says.
            message = (
                f"No key was given for the Engine at {self.base_url}, which is not a loopback address: "
                "give its api_key. The key file holds the key of this machine's own Engine alone"
            )
            raise KeyFileError(message)
        key = api_key if api_key is not None else read_key(state_directory or default_state_directory())
        if _HEADER_VALUE.fullmatch(key) is None:
            # Refused here, so that the HTTP client never meets it: its refusal of a header would quote the key.
            message = "The API key is empty, or holds a character an HTTP header cannot carry as it is, such as a space"
            raise ValueError(message)
        # Sent with each request, and kept nowhere else, so that no repr or log of the client shows it.
        self.headers = {"authorization": f"Bearer {key}", "user-agent": _USER_AGENT, "accept": "application/json"}
        self.trusts_environment = not (on_this_machine or _names_localhost(self.base_url))
        """Whether the HTTP client may take a proxy from the environment: never for a loopback address or
        ``localhost``, so that a key sent there goes to no proxy that ``HTTP_PROXY`` names."""

    def request(self, http: httpx.Client | httpx.AsyncClient, call: _Call[_ResultModel]) -> httpx.Request:
        read = call.read if call.read is not None else http.timeout.read
        return http.build_request(
            call.method,
            f"{self.base_url}{call.path}",
            json=call.body,
            headers=self.headers,
            timeout=_timeout(http.timeout, read),
        )

    def events_request(self, http: httpx.Client | httpx.AsyncClient, batch_id: str, after: int | None) -> httpx.Request:
        headers = {**self.headers, "accept": "text/event-stream"}
        if after is not None:
            headers[LAST_EVENT_ID] = str(after)
        url = f"{self.base_url}{_job_path(batch_id, '/events')}"
        return http.build_request("GET", url, headers=headers, timeout=_timeout(http.timeout, _EVENTS_READ_SECONDS))

    def unreachable(self, error: httpx.TransportError) -> EngineConnectionError:
        return EngineConnectionError(f"The Engine at {self.base_url} could not be reached, or did not answer: {error}")


def _timeout(client: httpx.Timeout, read: float | None) -> httpx.Timeout:
    """The HTTP client's timeouts, with ``read`` for the answer."""
    return httpx.Timeout(connect=client.connect, read=read, write=client.write, pool=client.pool)


def _named(error: ValidationError) -> str:
    """``, at <where>: <why>`` for ``error``'s first failure, or ``: <why>`` for a body that failed as a whole.

    The place is the path of the contract's names, with pydantic's name for a
    member of a union where the path enters one, such as ``pageEnded``. It
    never holds the value, which can hold a page.
    """
    first = error.errors(include_url=False, include_input=False)[0]
    where = ".".join(str(part) for part in first["loc"])
    return f", at {where}: {first['msg']}" if where else f": {first['msg']}"


def _read(model: type[_ResultModel], content: bytes | str) -> _ResultModel:
    """``content`` read as ``model``, by the contract's names alone, as the Engine writes them."""
    return model.model_validate_json(content, by_alias=True, by_name=False)


def _result(response: httpx.Response, model: type[_ResultModel]) -> _ResultModel:
    """The result ``response`` holds, or the error it answers with, raised."""
    if not response.is_success:
        raise _error(response.status_code, response.content)
    try:
        return _read(model, response.content)
    except ValidationError as error:
        message = (
            f"The Engine answered with HTTP {response.status_code} and a body that is not a {model.__name__}"
            f"{_named(error)}"
        )
        raise UnexpectedResponseError(message, status=response.status_code) from error


def _error(status: int, content: bytes) -> XrioError:
    """The error a response of ``status`` answers with, from its body, or why its body does not read."""
    try:
        body = _read(ErrorBody, content)
    except ValidationError as error:
        message = (
            f"The Engine answered with HTTP {status} and a body that is not an error in the contract's shape"
            f"{_named(error)}"
        )
        unexpected = UnexpectedResponseError(message, status=status)
        unexpected.__cause__ = error
        return unexpected
    return error_from(body.error, status=status, meta=body.meta)


class _Events:
    """A Batch's events as a client follows them, whichever client reads them.

    A follow ends on ``batchEnded`` alone: a stream that closes without one is
    taken as cut short, and is an error that says where to follow on from. The
    Engine's route is to close every read of an ended job's events with an
    explicit end; until it does, a follow on from an ended Batch's last event
    gets nothing, and so raises this error too.
    """

    def __init__(self, after: int | None) -> None:
        self._reader = ServerEventReader()
        self._after = after
        self.last: BatchEventResponse | None = None
        self.ended: BatchEventResponse | None = None

    @property
    def cursor(self) -> int | None:
        """The sequence to follow on from: the last event's, or the ``after`` given."""
        return self.last.data.sequence if self.last is not None else self._after

    def feed(self, chunk: bytes) -> Iterator[BatchEventResponse]:
        """Each step the stream's next bytes complete, given before the next is read.

        So a step ahead of a ``failed`` event, or of one that does not read,
        reaches the caller before the error does, however the bytes came.

        Raises:
            EngineError: A ``failed`` event's error.
            UnexpectedResponseError: An event not in the contract's shape, or
                whose name or id is not its kind's or its sequence's.
        """
        for event in self._reader.feed(chunk):
            if event.event == FAILED_EVENT:
                try:
                    body = _read(ErrorBody, event.data)
                except ValidationError as error:
                    message = f"A Batch's events ended with a failure not in the contract's shape{_named(error)}"
                    raise UnexpectedResponseError(message) from error
                raise error_from(body.error, meta=body.meta)
            try:
                step = _read(BatchEventResponse, event.data)
            except ValidationError as error:
                message = (
                    f"A Batch's events held an event named {event.event!r} that is not in the contract's shape"
                    f"{_named(error)}"
                )
                raise UnexpectedResponseError(message) from error
            if step.data.type != event.event:
                message = f"A Batch's events held an event named {event.event!r} that holds a {step.data.type!r}"
                raise UnexpectedResponseError(message)
            # The id each step carries, in its own lines, is its sequence, which a follower sends back: one with
            # another, or with none, which takes the stream's last, would make a follower miss events or see them
            # twice.
            if event.own_id != str(step.data.sequence):
                message = (
                    f"A Batch's events held a {step.data.type!r} event of sequence {step.data.sequence} "
                    f"whose own id is {event.own_id!r}"
                )
                raise UnexpectedResponseError(message)
            self.last = step
            if step.data.type == "batchEnded":
                # Kept rather than given: the client closes the stream first, and gives it then.
                self.ended = step
                return
            yield step

    def end(self) -> BatchEventResponse:
        """The follow's ``batchEnded``, once its stream has closed.

        Raises:
            EngineConnectionError: The stream closed with no ``batchEnded``.
        """
        if self.ended is None:
            raise self.ended_early()
        return self.ended

    def ended_early(self) -> EngineConnectionError:
        """The error of a stream that ended before its Batch did, saying where to follow on from."""
        sequence = self.cursor
        follow = "" if sequence is None else f": follow on with after={sequence}"
        return EngineConnectionError(f"The Batch's events ended before the Batch did{follow}")


class Xrio:
    """A client of an Engine's REST API, which waits for each answer.

    Use it as a context manager, or call ``close`` when done, so that its
    connections close.
    """

    def __init__(
        self,
        base_url: str,
        *,
        api_key: str | None = None,
        state_directory: str | os.PathLike[str] | None = None,
        http_client: httpx.Client | None = None,
    ) -> None:
        """Makes a client of the Engine at ``base_url``.

        Args:
            base_url: The URL the Engine listens on, as ``xrio serve`` writes it, such as ``http://127.0.0.1:41231``.
            api_key: The Engine's key, as for a server, which an Engine on another
                machine needs. Without one, for a URL whose host is a loopback address, not a name, the
                key in the key file of ``state_directory`` is read, once, as the client is made.
            state_directory: The state directory of the Engine on this
                machine, whose key file holds its key: by default
                ``XRIO_STATE_DIRECTORY``, or the Engine's own default.
            http_client: The HTTP client to send requests with, which the
                caller closes. Otherwise one of the client's own, with
                ``DEFAULT_TIMEOUT``, which reaches an Engine at a loopback
                address or ``localhost`` directly, whatever proxy the environment names.

        Raises:
            KeyFileError: No key was given, and the key file could not be read, or
                the Engine's URL names no loopback address, as the key file holds only this machine's Engine's key.
            ValueError: The key is empty, or holds a character an HTTP header cannot carry as it is.
        """
        self._engine = _Engine(base_url, api_key, state_directory)
        self._http = http_client or httpx.Client(timeout=DEFAULT_TIMEOUT, trust_env=self._engine.trusts_environment)
        self._owns_http = http_client is None

    def __repr__(self) -> str:
        """The client, by the Engine it reaches."""
        return f"Xrio(base_url={self._engine.base_url!r})"

    def __enter__(self) -> Self:
        """The client itself."""
        return self

    def __exit__(
        self, kind: type[BaseException] | None, error: BaseException | None, traceback: TracebackType | None
    ) -> None:
        """Closes the client."""
        self.close()

    def close(self) -> None:
        """Closes the client's connections, unless its HTTP client is the caller's."""
        if self._owns_http:
            self._http.close()

    def _send(self, call: _Call[_ResultModel]) -> _ResultModel:
        try:
            response = self._http.send(self._engine.request(self._http, call))
        except httpx.TransportError as error:
            raise self._engine.unreachable(error) from error
        return _result(response, call.model)

    def health(self) -> HealthResponse:
        """The Engine's health: whether it is running and takes requests.

        Raises:
            EngineError: The Engine's error, of the class for its type.
            EngineConnectionError: The Engine could not be reached.
        """
        return self._send(_health())

    def fetch(self, url: str, **options: Unpack[FetchOptions]) -> FetchResponse:
        """Fetches one page, and gives its content in the Formats asked for, with how it was fetched.

        Args:
            url: The page's URL, ``http`` or ``https``.
            **options: The Fetch's options (``FetchOptions``); each left out is the Engine's default.

        Raises:
            EngineError: The Fetch's error, of the class for its type, such as ``BlockedError``.
            EngineConnectionError: The Engine could not be reached, or did not answer in time.
            pydantic.ValidationError: An option is not one the Fetch takes, or not of its type.
        """
        return self._send(_fetch(url, options))

    def fetch_urls(self, urls: Sequence[str], **options: Unpack[FetchOptions]) -> FetchUrlsResponse:
        """Fetches up to 10 pages side by side, each with the same options, and gives each one's content or error.

        One page's failure is its own: its page in the result holds its error,
        and the others' results stay.

        Args:
            urls: The pages' URLs, ``http`` or ``https``, in the order the result gives them.
            **options: The options of each page's Fetch (``FetchOptions``); each left out is the Engine's default.

        Raises:
            EngineError: The request's error, as for an option the pages cannot share.
            EngineConnectionError: The Engine could not be reached, or did not answer in time.
            pydantic.ValidationError: An option is not one the Fetch takes, or not of its type.
            TypeError: ``urls`` is one string, not a list of them.
        """
        return self._send(_fetch_urls(urls, options))

    def submit_batch(self, urls: Sequence[str], **options: Unpack[PageOptions]) -> BatchResponse:
        """Submits a Batch of up to 10,000 pages as a job, each with the same options, and gives it at once.

        Args:
            urls: The pages' URLs, ``http`` or ``https``.
            **options: The options of each page's Fetch (``PageOptions``); each left out is the Engine's default.

        Raises:
            EngineError: The submission's error, of the class for its type.
            EngineConnectionError: The Engine could not be reached.
            pydantic.ValidationError: An option is not one a Batch takes, or not of its type.
            TypeError: ``urls`` is one string, not a list of them.
        """
        return self._send(_submit_batch(urls, options))

    def get_batch(self, batch_id: str) -> BatchResponse:
        """A Batch, as it stands, with how many of its pages are where.

        Args:
            batch_id: The Batch's id.

        Raises:
            NotFoundError: The Engine has no Batch of that id.
            EngineConnectionError: The Engine could not be reached.
        """
        return self._send(_get_batch(batch_id))

    def cancel_batch(self, batch_id: str) -> BatchResponse:
        """Cancels a Batch, and gives it as it then stands.

        Args:
            batch_id: The Batch's id.

        Raises:
            NotFoundError: The Engine has no Batch of that id.
            EngineConnectionError: The Engine could not be reached.
        """
        return self._send(_cancel_batch(batch_id))

    def batch_events(self, batch_id: str, *, after: int | None = None) -> Generator[BatchEventResponse, None, None]:
        """A Batch's progress: the events recorded, then each as it happens, until the Batch ends.

        The request is sent as the first event is asked for. The connection
        closes before ``batchEnded`` is given; a caller that stops reading
        before then closes the generator, with ``close()`` or
        ``contextlib.closing``, so that the connection closes at once.

        Args:
            batch_id: The Batch's id.
            after: The ``sequence`` of the last event already seen, to follow on from it.

        Yields:
            Each event, the last a ``batchEnded``. A stream that closes
            without one is taken as cut short, and raises; so, until the
            Engine's route ends every read of an ended Batch's events
            explicitly, does a follow on from its ``batchEnded``'s own sequence.

        Raises:
            NotFoundError: The Engine has no Batch of that id.
            EngineError: The error that ended the events, of the class for its type.
            EngineConnectionError: The Engine could not be reached, or the
                events ended before the Batch did; its message says where to follow on from.
        """
        events = _Events(after)
        answered = False
        try:
            response = self._http.send(self._engine.events_request(self._http, batch_id, events.cursor), stream=True)
            try:
                if not response.is_success:
                    raise _error(response.status_code, response.read())
                answered = True
                for chunk in response.iter_bytes():
                    yield from events.feed(chunk)
                    if events.ended is not None:
                        break
            finally:
                response.close()
        except httpx.TransportError as error:
            raise (events.ended_early() if answered else self._engine.unreachable(error)) from error
        yield events.end()


class AsyncXrio:
    """A client of an Engine's REST API, which awaits each answer.

    Use it as an async context manager, or await ``close`` when done, so that
    its connections close.
    """

    def __init__(
        self,
        base_url: str,
        *,
        api_key: str | None = None,
        state_directory: str | os.PathLike[str] | None = None,
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        """Makes a client of the Engine at ``base_url``.

        Args:
            base_url: The URL the Engine listens on, as ``xrio serve`` writes it, such as ``http://127.0.0.1:41231``.
            api_key: The Engine's key, as for a server, which an Engine on another
                machine needs. Without one, for a URL whose host is a loopback address, not a name, the
                key in the key file of ``state_directory`` is read, once, as the client is made.
            state_directory: The state directory of the Engine on this
                machine, whose key file holds its key: by default
                ``XRIO_STATE_DIRECTORY``, or the Engine's own default.
            http_client: The HTTP client to send requests with, which the
                caller closes. Otherwise one of the client's own, with
                ``DEFAULT_TIMEOUT``, which reaches an Engine at a loopback
                address or ``localhost`` directly, whatever proxy the environment names.

        Raises:
            KeyFileError: No key was given, and the key file could not be read, or
                the Engine's URL names no loopback address, as the key file holds only this machine's Engine's key.
            ValueError: The key is empty, or holds a character an HTTP header cannot carry as it is.
        """
        self._engine = _Engine(base_url, api_key, state_directory)
        self._http = http_client or httpx.AsyncClient(
            timeout=DEFAULT_TIMEOUT, trust_env=self._engine.trusts_environment
        )
        self._owns_http = http_client is None

    def __repr__(self) -> str:
        """The client, by the Engine it reaches."""
        return f"AsyncXrio(base_url={self._engine.base_url!r})"

    async def __aenter__(self) -> Self:
        """The client itself."""
        return self

    async def __aexit__(
        self, kind: type[BaseException] | None, error: BaseException | None, traceback: TracebackType | None
    ) -> None:
        """Closes the client."""
        await self.close()

    async def close(self) -> None:
        """Closes the client's connections, unless its HTTP client is the caller's."""
        if self._owns_http:
            await self._http.aclose()

    async def _send(self, call: _Call[_ResultModel]) -> _ResultModel:
        try:
            response = await self._http.send(self._engine.request(self._http, call))
        except httpx.TransportError as error:
            raise self._engine.unreachable(error) from error
        return _result(response, call.model)

    async def health(self) -> HealthResponse:
        """The Engine's health: whether it is running and takes requests.

        Raises:
            EngineError: The Engine's error, of the class for its type.
            EngineConnectionError: The Engine could not be reached.
        """
        return await self._send(_health())

    async def fetch(self, url: str, **options: Unpack[FetchOptions]) -> FetchResponse:
        """Fetches one page, and gives its content in the Formats asked for, with how it was fetched.

        Args:
            url: The page's URL, ``http`` or ``https``.
            **options: The Fetch's options (``FetchOptions``); each left out is the Engine's default.

        Raises:
            EngineError: The Fetch's error, of the class for its type, such as ``BlockedError``.
            EngineConnectionError: The Engine could not be reached, or did not answer in time.
            pydantic.ValidationError: An option is not one the Fetch takes, or not of its type.
        """
        return await self._send(_fetch(url, options))

    async def fetch_urls(self, urls: Sequence[str], **options: Unpack[FetchOptions]) -> FetchUrlsResponse:
        """Fetches up to 10 pages side by side, each with the same options, and gives each one's content or error.

        One page's failure is its own: its page in the result holds its error,
        and the others' results stay.

        Args:
            urls: The pages' URLs, ``http`` or ``https``, in the order the result gives them.
            **options: The options of each page's Fetch (``FetchOptions``); each left out is the Engine's default.

        Raises:
            EngineError: The request's error, as for an option the pages cannot share.
            EngineConnectionError: The Engine could not be reached, or did not answer in time.
            pydantic.ValidationError: An option is not one the Fetch takes, or not of its type.
            TypeError: ``urls`` is one string, not a list of them.
        """
        return await self._send(_fetch_urls(urls, options))

    async def submit_batch(self, urls: Sequence[str], **options: Unpack[PageOptions]) -> BatchResponse:
        """Submits a Batch of up to 10,000 pages as a job, each with the same options, and gives it at once.

        Args:
            urls: The pages' URLs, ``http`` or ``https``.
            **options: The options of each page's Fetch (``PageOptions``); each left out is the Engine's default.

        Raises:
            EngineError: The submission's error, of the class for its type.
            EngineConnectionError: The Engine could not be reached.
            pydantic.ValidationError: An option is not one a Batch takes, or not of its type.
            TypeError: ``urls`` is one string, not a list of them.
        """
        return await self._send(_submit_batch(urls, options))

    async def get_batch(self, batch_id: str) -> BatchResponse:
        """A Batch, as it stands, with how many of its pages are where.

        Args:
            batch_id: The Batch's id.

        Raises:
            NotFoundError: The Engine has no Batch of that id.
            EngineConnectionError: The Engine could not be reached.
        """
        return await self._send(_get_batch(batch_id))

    async def cancel_batch(self, batch_id: str) -> BatchResponse:
        """Cancels a Batch, and gives it as it then stands.

        Args:
            batch_id: The Batch's id.

        Raises:
            NotFoundError: The Engine has no Batch of that id.
            EngineConnectionError: The Engine could not be reached.
        """
        return await self._send(_cancel_batch(batch_id))

    async def batch_events(
        self, batch_id: str, *, after: int | None = None
    ) -> AsyncGenerator[BatchEventResponse, None]:
        """A Batch's progress: the events recorded, then each as it happens, until the Batch ends.

        The request is sent as the first event is asked for. The connection
        closes before ``batchEnded`` is given; a caller that stops reading
        before then closes the generator, with ``aclose()`` or
        ``contextlib.aclosing``, so that the connection closes at once.

        Args:
            batch_id: The Batch's id.
            after: The ``sequence`` of the last event already seen, to follow on from it.

        Yields:
            Each event, the last a ``batchEnded``. A stream that closes
            without one is taken as cut short, and raises; so, until the
            Engine's route ends every read of an ended Batch's events
            explicitly, does a follow on from its ``batchEnded``'s own sequence.

        Raises:
            NotFoundError: The Engine has no Batch of that id.
            EngineError: The error that ended the events, of the class for its type.
            EngineConnectionError: The Engine could not be reached, or the
                events ended before the Batch did; its message says where to follow on from.
        """
        events = _Events(after)
        answered = False
        try:
            request = self._engine.events_request(self._http, batch_id, events.cursor)
            response = await self._http.send(request, stream=True)
            try:
                if not response.is_success:
                    raise _error(response.status_code, await response.aread())
                answered = True
                async for chunk in response.aiter_bytes():
                    for step in events.feed(chunk):
                        yield step
                    if events.ended is not None:
                        break
            finally:
                await response.aclose()
        except httpx.TransportError as error:
            raise (events.ended_early() if answered else self._engine.unreachable(error)) from error
        yield events.end()
