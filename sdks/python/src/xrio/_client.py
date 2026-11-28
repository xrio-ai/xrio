# SPDX-License-Identifier: MIT
"""The clients of the Engine's REST API: ``Xrio``, which waits for each answer, and ``AsyncXrio``, which awaits it.

Each operation is described once, as the request it sends and the model its
answer is read as (``_Call``), and each client only sends it, so that the two
clients cannot differ in what they send or read.
"""

import ipaddress
import os
from collections.abc import AsyncGenerator, Generator, Iterator
from dataclasses import dataclass
from importlib.metadata import version
from types import TracebackType
from typing import Any, Generic, TypeVar
from urllib.parse import quote, urlsplit

import httpx
from pydantic import BaseModel, TypeAdapter, ValidationError
from typing_extensions import Self, Unpack

from xrio._errors import EngineConnectionError, KeyFileError, UnexpectedResponseError, XrioError, error_from
from xrio._key_file import KEY_FORM, default_state_directory, is_engine_key, read_key
from xrio._models import (
    SITE_BYTES,
    BatchEventResponse,
    BatchPage,
    BatchPartResponse,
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
    PlaybookResetResponse,
    PlaybookResponse,
    is_site_length,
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


_fetch_request = TypeAdapter(FetchRequest)
_fetch_urls_request = TypeAdapter(FetchUrlsRequest)
_batch_request = TypeAdapter(BatchRequest)

_Urls = list[str] | tuple[str, ...]
"""URLs, as a list or a tuple: one string, or any other iterable, is refused."""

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
    query: dict[str, str] | None = None
    """The parameters of its URL's query."""


def _body(adapter: TypeAdapter[_RequestBody], request: dict[str, object]) -> dict[str, Any]:
    """``request`` checked as ``adapter``'s type, and written as the Engine reads it, under the contract's names."""
    written: dict[str, Any] = adapter.dump_python(adapter.validate_python(request), mode="json", by_alias=True)
    return written


def _urls(urls: _Urls) -> list[str]:
    # A string is a sequence of strings too: one URL given alone would be sent as a URL for each of its characters.
    if isinstance(urls, str):
        message = "urls takes a list of URLs: give one URL as [url], or fetch it with fetch(url)"
        raise TypeError(message)
    # A list or a tuple alone: any other iterable would be sent as what iterating it gives, a mapping as its keys, and
    # a buffer of bytes, which counts as a sequence, as no URL at all when empty.
    if not isinstance(urls, (list, tuple)):
        message = f"urls takes a list of URLs, not {type(urls).__name__}"
        raise TypeError(message)
    return list(urls)


def _after(after: int) -> int:
    """``after`` as an int, refused unless it is one, so that the error names it.

    Text would be sent as written, and ``True``, an int to ``isinstance``, as ``True``, which the Engine refuses as no
    event's id. An int of another class is sent as the number it holds: an ``IntEnum``'s member, which Python 3.10's
    ``str()`` writes as its name, and one whose own ``__int__`` or ``__str__`` gives another.
    """
    if isinstance(after, bool) or not isinstance(after, int):
        message = f"after takes an event's sequence, an int, not {type(after).__name__}"
        raise TypeError(message)
    # int's own reading of the value, which no subclass's methods take part in.
    return int.__int__(after)


def _text(name: str, value: str) -> str:
    """``value``'s own text, refused unless it is a string: bytes or a number would be sent as other text.

    The text is the string's own, read by ``str``'s own method, so that a subclass's ``__str__`` or ``encode``, which
    the HTTP client or ``quote`` would call, sends nothing else. It is for the strings the client puts in a request's
    path and query, and the key in its header; what goes in a body is checked by the request's models.
    """
    if not isinstance(value, str):
        message = f"{name} takes a string, not {type(value).__name__}"
        raise TypeError(message)
    return str.__str__(value)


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


def _fetch_urls(urls: _Urls, options: FetchOptions) -> _Call[FetchUrlsResponse]:
    body = _body(_fetch_urls_request, {**options, "urls": _urls(urls)})
    return _Call("POST", "/v1/fetch", FetchUrlsResponse, body, _fetch_read_seconds(body))


def _submit_batch(urls: _Urls, options: PageOptions) -> _Call[BatchResponse]:
    return _Call("POST", "/v1/batch", BatchResponse, _body(_batch_request, {**options, "urls": _urls(urls)}))


def _segment(name: str, value: str, what: str) -> str:
    """``value``'s own text (``_text``) written as one segment of a request's path, for the route that names it.

    It is refused before anything is sent when it is empty, which names no segment, or ``.`` or ``..``, which a URL
    reads as a step through its path rather than as a segment, so that the request would go to another route, or
    when it holds half of a character, a lone surrogate, which no URL can carry. ``what`` names it in the refusal.
    """
    text = _text(name, value)
    if not text:
        message = f"{name} is empty: no path can name it"
        raise ValueError(message)
    if text in {".", ".."}:
        message = f"{text} is no {what}: no path can name it"
        raise ValueError(message)
    try:
        text.encode()
    except UnicodeEncodeError:
        message = f"A {what} is text that is well formed: this one holds half of a character"
        raise ValueError(message) from None
    return quote(text, safe="")


def _job_path(batch_id: str, rest: str = "") -> str:
    written = _segment("batch_id", batch_id, "Batch's id")
    return f"/v1/jobs/{written}{rest}"


def _get_batch(batch_id: str) -> _Call[BatchResponse]:
    return _Call("GET", _job_path(batch_id), BatchResponse)


def _cancel_batch(batch_id: str) -> _Call[BatchResponse]:
    return _Call("DELETE", _job_path(batch_id), BatchResponse)


def _get_batch_pages(batch_id: str, cursor: str | None) -> _Call[BatchPartResponse]:
    # Sent as given: its form is the Engine's, which refuses one it did not write. An empty one names no part, as no
    # part's next is empty, and is refused here, once it is known to be text and read as the string's own.
    query = None
    if cursor is not None:
        given = _text("cursor", cursor)
        if not given:
            message = "cursor is empty: give a part's next as it came, or None for the first part"
            raise ValueError(message)
        query = {"cursor": given}
    return _Call("GET", _job_path(batch_id, "/pages"), BatchPartResponse, query=query)


def _playbook_path(site: str) -> str:
    # Refused as the Engine refuses it, before anything is sent: empty text, or text longer than a DNS name
    # (is_site_length). Its length first, so that text too long for a Site is refused for its length, whatever else
    # it holds. Which text is a Site, and which a host inside one, is the Engine's to read, by the Public Suffix List.
    text = _text("site", site)
    if not is_site_length(text):
        message = f"A Site is a host name, such as example.com, of at most {SITE_BYTES} bytes"
        raise ValueError(message)
    return f"/v1/playbooks/{_segment('site', text, 'Site')}"


def _get_playbook(site: str) -> _Call[PlaybookResponse]:
    return _Call("GET", _playbook_path(site), PlaybookResponse)


def _reset_playbook(site: str) -> _Call[PlaybookResetResponse]:
    return _Call("DELETE", _playbook_path(site), PlaybookResetResponse)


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
        if api_key is None:
            # The key file's key, which read_key holds to the one form.
            key = read_key(state_directory or default_state_directory())
        else:
            # The key's own text, read once, is the one checked and the one sent, whatever its class writes.
            key = _text("api_key", api_key)
            if not is_engine_key(key):
                # Refused here, before anything is sent, as the Engine refuses it: every key an Engine takes has the
                # one form, and the HTTP client, whose refusal of a header would quote the key, never meets another.
                message = f"The API key is not in the form of an Engine's key, which is {KEY_FORM}"
                raise ValueError(message)
        # Sent with each request, and kept nowhere else, so that no repr or log of the client shows it.
        self.headers = {"authorization": f"Bearer {key}", "user-agent": _USER_AGENT, "accept": "application/json"}
        self.trusts_environment = not (on_this_machine or _names_localhost(self.base_url))
        """Whether the HTTP client may take a proxy from the environment: never for a loopback address or
        ``localhost``, so that a key sent there goes to no proxy that ``HTTP_PROXY`` names."""

    def request(self, http: httpx.Client | httpx.AsyncClient, call: _Call[_ResultModel]) -> httpx.Request:
        read = call.read if call.read is not None else http.timeout.read
        request = http.build_request(
            call.method,
            f"{self.base_url}{call.path}",
            json=call.body,
            headers=self.headers,
            timeout=_timeout(http.timeout, read),
        )
        _set_query(request, call.query)
        return request

    def events_request(self, http: httpx.Client | httpx.AsyncClient, batch_id: str, after: int | None) -> httpx.Request:
        headers = {**self.headers, "accept": "text/event-stream"}
        if after is not None:
            headers[LAST_EVENT_ID] = str(after)
        url = f"{self.base_url}{_job_path(batch_id, '/events')}"
        request = http.build_request("GET", url, headers=headers, timeout=_timeout(http.timeout, _EVENTS_READ_SECONDS))
        _set_query(request, None)
        if after is None:
            # Nor an HTTP client's own: it would follow on from an event the caller did not name.
            request.headers.pop(LAST_EVENT_ID, None)
        return request

    def unreachable(self, error: httpx.TransportError) -> EngineConnectionError:
        return EngineConnectionError(f"The Engine at {self.base_url} could not be reached, or did not answer: {error}")


def _set_query(request: httpx.Request, query: dict[str, str] | None) -> None:
    """Sets ``query`` as ``request``'s whole query, or none.

    An HTTP client's own default parameters, which it adds to every request, would otherwise go with it: a cursor
    among them would read a Batch's pages from a part the caller did not ask for, and any other the read of a Batch's
    pages refuses.
    """
    request.url = request.url.copy_with(params=query or {})


def _timeout(client: httpx.Timeout, read: float | None) -> httpx.Timeout:
    """The HTTP client's timeouts, with ``read`` for the answer."""
    return httpx.Timeout(connect=client.connect, read=read, write=client.write, pool=client.pool)


def _named(error: ValidationError) -> str:
    """``, at <where>: <why>`` for ``error``'s first failure, or ``: <why>`` for a body that failed as a whole.

    The place is the path of the contract's names, with the member's class's
    name where the path enters a union, such as ``PageEndedEvent``. It holds
    no value from the answer, which can hold a page, but for a known value of
    the contract's refused where the contract never gives it, as ``auto``.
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

    A follow ends on ``batchEnded``, or on a ``failed`` event, which raises its
    error: a stream that closes with neither was cut, and is an error that
    says where to follow on from. The Engine ends every read of an ended
    Batch's events explicitly, and gives a follower at or past its
    ``batchEnded`` that event again, under its own id.
    """

    def __init__(self, after: int | None) -> None:
        self._reader = ServerEventReader()
        # Read once, so that the request and an error's word on where to follow on from name the same event.
        self._after = None if after is None else _after(after)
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
            UnexpectedResponseError: An event of a known kind not in the
                contract's shape, one of any kind without a type and a
                sequence, or one whose name or id is not its kind's or its
                sequence's. An event of a kind this package does not know is
                an ``UnknownEvent``, and the stream goes on.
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

    An error of httpx or Python's standard library that this package does not
    raise as its own passes through as it is, such as ``httpx.InvalidURL`` at
    each call for a ``base_url`` whose port httpx cannot read, or
    ``httpx.DecodingError`` for an answer whose body httpx cannot decode;
    httpx's transport errors, for one, are raised as ``EngineConnectionError``.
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
                caller closes. Its own query parameters are not sent, since
                each request's query is the call's own, and a follow of a
                Batch's events sends no ``Last-Event-ID`` but the call's.
                Otherwise one of the client's own, with ``DEFAULT_TIMEOUT``,
                which reaches an Engine at a loopback address or
                ``localhost`` directly, whatever proxy the environment names.

        Raises:
            KeyFileError: No key was given, and the state directory could not be found or used, as one whose name
                is not UTF-8, or its key file could not be read, holds no key in the one form, or is one the
                Engine refuses, as one other users can read;
                or the Engine's URL names no loopback address, as the key file holds only this machine's Engine's key.
            ValueError: The key given as ``api_key`` is not in the one form of an Engine's key, 32 bytes in base64url
                without padding.
            TypeError: ``api_key`` is neither a string nor ``None``.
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
            EngineConnectionError: The Engine could not be reached or did not answer in time, or the connection
                ended or broke, as httpx's transport errors say.
            UnexpectedResponseError: The Engine's answer is not in the contract's shape.
        """
        return self._send(_health())

    def fetch(self, url: str, **options: Unpack[FetchOptions]) -> FetchResponse:
        """Fetches one page, and gives its content in the Formats asked for, with how it was fetched.

        Args:
            url: The page's URL, ``http`` or ``https``.
            **options: The Fetch's options (``FetchOptions``); each left out is the Engine's default.

        Raises:
            EngineError: The Fetch's error, of the class for its type, such as ``BlockedError``.
            EngineConnectionError: The Engine could not be reached or did not answer in time, or the connection
                ended or broke, as httpx's transport errors say.
            UnexpectedResponseError: The Engine's answer is not in the contract's shape.
            pydantic.ValidationError: ``url`` or an option is not of its type, or an option is not one the Fetch takes.
        """
        return self._send(_fetch(url, options))

    def fetch_urls(self, urls: list[str] | tuple[str, ...], **options: Unpack[FetchOptions]) -> FetchUrlsResponse:
        """Fetches up to 10 pages side by side, each with the same options, and gives each one's content or error.

        One page's failure is its own: its page in the result holds its error,
        and the others' results stay.

        Args:
            urls: The pages' URLs, ``http`` or ``https``, in the order the result gives them.
            **options: The options of each page's Fetch (``FetchOptions``); each left out is the Engine's default.

        Raises:
            EngineError: The request's error, as for an option the pages cannot share.
            EngineConnectionError: The Engine could not be reached or did not answer in time, or the connection
                ended or broke, as httpx's transport errors say.
            UnexpectedResponseError: The Engine's answer is not in the contract's shape.
            pydantic.ValidationError: A URL or an option is not of its type, or an option is not one the Fetch takes.
            TypeError: ``urls`` is one string, or neither a list nor a tuple.
        """
        return self._send(_fetch_urls(urls, options))

    def submit_batch(self, urls: list[str] | tuple[str, ...], **options: Unpack[PageOptions]) -> BatchResponse:
        """Submits a Batch of up to 10,000 pages as a job, each with the same options, and gives it at once.

        Args:
            urls: The pages' URLs, ``http`` or ``https``.
            **options: The options of each page's Fetch (``PageOptions``); each left out is the Engine's default.

        Raises:
            EngineError: The submission's error, of the class for its type.
            EngineConnectionError: The Engine could not be reached or did not answer in time, or the connection
                ended or broke, as httpx's transport errors say.
            UnexpectedResponseError: The Engine's answer is not in the contract's shape.
            pydantic.ValidationError: A URL or an option is not of its type, or an option is not one a Batch takes.
            TypeError: ``urls`` is one string, or neither a list nor a tuple.
        """
        return self._send(_submit_batch(urls, options))

    def get_batch(self, batch_id: str) -> BatchResponse:
        """A Batch, as it stands, with how many of its pages are where.

        Args:
            batch_id: The Batch's id.

        Raises:
            NotFoundError: The Engine has no Batch of that id.
            EngineError: Another error the Engine answers with, of the class for its type, as ``UnauthorizedError``.
            EngineConnectionError: The Engine could not be reached or did not answer in time, or the connection
                ended or broke, as httpx's transport errors say.
            UnexpectedResponseError: The Engine's answer is not in the contract's shape.
            TypeError: ``batch_id`` is not a string.
            ValueError: ``batch_id`` is empty, ``.`` or ``..``, or holds half of a character.
        """
        return self._send(_get_batch(batch_id))

    def cancel_batch(self, batch_id: str) -> BatchResponse:
        """Cancels a Batch, and gives it as it then stands.

        Args:
            batch_id: The Batch's id.

        Raises:
            NotFoundError: The Engine has no Batch of that id.
            EngineError: Another error the Engine answers with, of the class for its type, as ``UnauthorizedError``.
            EngineConnectionError: The Engine could not be reached or did not answer in time, or the connection
                ended or broke, as httpx's transport errors say.
            UnexpectedResponseError: The Engine's answer is not in the contract's shape.
            TypeError: ``batch_id`` is not a string.
            ValueError: ``batch_id`` is empty, ``.`` or ``..``, or holds half of a character.
        """
        return self._send(_cancel_batch(batch_id))

    def get_batch_pages(self, batch_id: str, *, cursor: str | None = None) -> BatchPartResponse:
        """A part of a Batch's pages, in the order of its URLs, each with its result or error once it has ended.

        A part holds up to ten pages, fewer when they are large, and while
        pages follow it, ``next``, the cursor to the part after it. A page
        that had not ended when its part was read may have ended since: a
        caller that wants every page's outcome reads the parts again once the
        Batch has ended, or follows its events.

        Args:
            batch_id: The Batch's id.
            cursor: A part's ``next``, as it was given, to read the part after that part; ``None`` for the first.

        Raises:
            NotFoundError: The Engine has no Batch of that id.
            InvalidRequestError: The Engine refuses the cursor it is sent, as one no part of this Batch gave.
            EngineError: Another error the Engine answers with, of the class for its type, as ``UnauthorizedError``.
            EngineConnectionError: The Engine could not be reached or did not answer in time, or the connection
                ended or broke, as httpx's transport errors say.
            UnexpectedResponseError: The Engine's answer is not in the contract's shape.
            TypeError: ``batch_id`` is not a string, or ``cursor`` is neither a string nor ``None``.
            ValueError: ``batch_id`` is empty, ``.`` or ``..``, or holds half of a character, or ``cursor`` is empty.
        """
        return self._send(_get_batch_pages(batch_id, cursor))

    def batch_pages(self, batch_id: str) -> Generator[BatchPage, None, None]:
        """Each of a Batch's pages, in the order of its URLs, read a part at a time as they are asked for.

        Each part is read whole as its first page is asked for, as
        ``get_batch_pages`` reads it, and let go before the next is read, so
        that one part at most is held. No answer stays open between parts, so
        a caller that stops early has nothing to close, unlike ``batch_events``.

        Args:
            batch_id: The Batch's id.

        Yields:
            Each page, as it stood when its part was read.

        Raises:
            NotFoundError: The Engine has no Batch of that id.
            EngineError: Another error the Engine answers with, of the class for its type, as ``UnauthorizedError``.
            EngineConnectionError: The Engine could not be reached or did not answer in time, or the connection
                ended or broke, as httpx's transport errors say.
            UnexpectedResponseError: The Engine's answer is not in the contract's shape.
            TypeError: ``batch_id`` is not a string.
            ValueError: ``batch_id`` is empty, ``.`` or ``..``, or holds half of a character.
        """
        cursor: str | None = None
        while True:
            part = self.get_batch_pages(batch_id, cursor=cursor).data
            # Only the pages not yet given are kept: neither the part nor a page given stays while the next is read.
            cursor, pages = part.next, part.pages[::-1]
            del part
            while pages:
                yield pages.pop()
            if cursor is None:
                return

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
            Each event, the last a ``batchEnded``, which ends the follow. A
            ``failed`` event raises the Engine's error, and a stream that
            closes with neither was cut, and raises ``EngineConnectionError``.
            A follow on from an ended Batch's ``batchEnded``, or from past
            it, gives that event alone.

        Raises:
            NotFoundError: The Engine has no Batch of that id.
            InvalidRequestError: ``after``, as sent, is below 0 or past 2^53 - 1, which the Engine takes as no
                event's id.
            EngineError: The error that ended the events, or another the Engine answers with, of the class for its type.
            EngineConnectionError: The Engine could not be reached or did not answer in time, or the connection
                ended or broke, as for the other methods; or the events ended before a ``batchEnded`` or a
                ``failed`` event came, and then its message says where to follow on from, once an event has come or
                when ``after`` is given.
            UnexpectedResponseError: The Engine's answer, or an event, is not in the contract's shape.
            TypeError: ``batch_id`` is not a string, or ``after`` is neither an int nor ``None``, or is a ``bool``.
            ValueError: ``batch_id`` is empty, ``.`` or ``..``, or holds half of a character.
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

    def get_playbook(self, site: str) -> PlaybookResponse:
        """What the Engine has learned works for a Site, from its own attempts there.

        It holds how the Site's attempts ended in each Mode, how long its
        checks took to clear, and the Mode the Engine's settings pin it to. A
        Site is a registrable domain, such as ``example.com``, or a host with
        none, such as an IP address or ``localhost``, written as the Engine
        writes it: in lowercase and punycode, with no port and no trailing
        dot. A Site the Engine has no attempts at has a Playbook of no Modes.

        Args:
            site: The Site.

        Raises:
            InvalidRequestError: ``site`` is a host inside a Site, such as
                ``shop.example.com``, or a Site written otherwise, as ``Example.com``,
                which the error names; or it is no host.
            EngineError: Another error the Engine answers with, of the class for its type, as ``UnauthorizedError``.
            EngineConnectionError: The Engine could not be reached or did not answer in time, or the connection
                ended or broke, as httpx's transport errors say.
            UnexpectedResponseError: The Engine's answer is not in the contract's shape.
            TypeError: ``site`` is not a string.
            ValueError: ``site`` is empty, longer than 253 bytes, ``.`` or ``..``, or holds half of a character.
        """
        return self._send(_get_playbook(site))

    def reset_playbook(self, site: str) -> PlaybookResetResponse:
        """Forgets a Site's attempts, so that its Playbook is learned again from scratch, and gives how many there were.

        A Site with nothing to forget gives 0, and a Mode the Engine's
        settings pin the Site to stays pinned. Beside another Engine that
        holds the database's write lock at that moment, an attempt recorded
        just before the reset can land after it. A Site is named as
        ``get_playbook`` names one.

        Args:
            site: The Site.

        Raises:
            InvalidRequestError: ``site`` is a host inside a Site, or a Site written otherwise, which the error
                names; or it is no host.
            EngineError: Another error the Engine answers with, of the class for its type, as ``UnauthorizedError``.
            EngineConnectionError: The Engine could not be reached or did not answer in time, or the connection
                ended or broke, as httpx's transport errors say.
            UnexpectedResponseError: The Engine's answer is not in the contract's shape.
            TypeError: ``site`` is not a string.
            ValueError: ``site`` is empty, longer than 253 bytes, ``.`` or ``..``, or holds half of a character.
        """
        return self._send(_reset_playbook(site))


class AsyncXrio:
    """A client of an Engine's REST API, which awaits each answer.

    Use it as an async context manager, or await ``close`` when done, so that
    its connections close.

    An error of httpx or Python's standard library that this package does not
    raise as its own passes through as it is, such as ``httpx.InvalidURL`` at
    each call for a ``base_url`` whose port httpx cannot read, or
    ``httpx.DecodingError`` for an answer whose body httpx cannot decode;
    httpx's transport errors, for one, are raised as ``EngineConnectionError``.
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
                caller closes. Its own query parameters are not sent, since
                each request's query is the call's own, and a follow of a
                Batch's events sends no ``Last-Event-ID`` but the call's.
                Otherwise one of the client's own, with ``DEFAULT_TIMEOUT``,
                which reaches an Engine at a loopback address or
                ``localhost`` directly, whatever proxy the environment names.

        Raises:
            KeyFileError: No key was given, and the state directory could not be found or used, as one whose name
                is not UTF-8, or its key file could not be read, holds no key in the one form, or is one the
                Engine refuses, as one other users can read;
                or the Engine's URL names no loopback address, as the key file holds only this machine's Engine's key.
            ValueError: The key given as ``api_key`` is not in the one form of an Engine's key, 32 bytes in base64url
                without padding.
            TypeError: ``api_key`` is neither a string nor ``None``.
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
            EngineConnectionError: The Engine could not be reached or did not answer in time, or the connection
                ended or broke, as httpx's transport errors say.
            UnexpectedResponseError: The Engine's answer is not in the contract's shape.
        """
        return await self._send(_health())

    async def fetch(self, url: str, **options: Unpack[FetchOptions]) -> FetchResponse:
        """Fetches one page, and gives its content in the Formats asked for, with how it was fetched.

        Args:
            url: The page's URL, ``http`` or ``https``.
            **options: The Fetch's options (``FetchOptions``); each left out is the Engine's default.

        Raises:
            EngineError: The Fetch's error, of the class for its type, such as ``BlockedError``.
            EngineConnectionError: The Engine could not be reached or did not answer in time, or the connection
                ended or broke, as httpx's transport errors say.
            UnexpectedResponseError: The Engine's answer is not in the contract's shape.
            pydantic.ValidationError: ``url`` or an option is not of its type, or an option is not one the Fetch takes.
        """
        return await self._send(_fetch(url, options))

    async def fetch_urls(self, urls: list[str] | tuple[str, ...], **options: Unpack[FetchOptions]) -> FetchUrlsResponse:
        """Fetches up to 10 pages side by side, each with the same options, and gives each one's content or error.

        One page's failure is its own: its page in the result holds its error,
        and the others' results stay.

        Args:
            urls: The pages' URLs, ``http`` or ``https``, in the order the result gives them.
            **options: The options of each page's Fetch (``FetchOptions``); each left out is the Engine's default.

        Raises:
            EngineError: The request's error, as for an option the pages cannot share.
            EngineConnectionError: The Engine could not be reached or did not answer in time, or the connection
                ended or broke, as httpx's transport errors say.
            UnexpectedResponseError: The Engine's answer is not in the contract's shape.
            pydantic.ValidationError: A URL or an option is not of its type, or an option is not one the Fetch takes.
            TypeError: ``urls`` is one string, or neither a list nor a tuple.
        """
        return await self._send(_fetch_urls(urls, options))

    async def submit_batch(self, urls: list[str] | tuple[str, ...], **options: Unpack[PageOptions]) -> BatchResponse:
        """Submits a Batch of up to 10,000 pages as a job, each with the same options, and gives it at once.

        Args:
            urls: The pages' URLs, ``http`` or ``https``.
            **options: The options of each page's Fetch (``PageOptions``); each left out is the Engine's default.

        Raises:
            EngineError: The submission's error, of the class for its type.
            EngineConnectionError: The Engine could not be reached or did not answer in time, or the connection
                ended or broke, as httpx's transport errors say.
            UnexpectedResponseError: The Engine's answer is not in the contract's shape.
            pydantic.ValidationError: A URL or an option is not of its type, or an option is not one a Batch takes.
            TypeError: ``urls`` is one string, or neither a list nor a tuple.
        """
        return await self._send(_submit_batch(urls, options))

    async def get_batch(self, batch_id: str) -> BatchResponse:
        """A Batch, as it stands, with how many of its pages are where.

        Args:
            batch_id: The Batch's id.

        Raises:
            NotFoundError: The Engine has no Batch of that id.
            EngineError: Another error the Engine answers with, of the class for its type, as ``UnauthorizedError``.
            EngineConnectionError: The Engine could not be reached or did not answer in time, or the connection
                ended or broke, as httpx's transport errors say.
            UnexpectedResponseError: The Engine's answer is not in the contract's shape.
            TypeError: ``batch_id`` is not a string.
            ValueError: ``batch_id`` is empty, ``.`` or ``..``, or holds half of a character.
        """
        return await self._send(_get_batch(batch_id))

    async def cancel_batch(self, batch_id: str) -> BatchResponse:
        """Cancels a Batch, and gives it as it then stands.

        Args:
            batch_id: The Batch's id.

        Raises:
            NotFoundError: The Engine has no Batch of that id.
            EngineError: Another error the Engine answers with, of the class for its type, as ``UnauthorizedError``.
            EngineConnectionError: The Engine could not be reached or did not answer in time, or the connection
                ended or broke, as httpx's transport errors say.
            UnexpectedResponseError: The Engine's answer is not in the contract's shape.
            TypeError: ``batch_id`` is not a string.
            ValueError: ``batch_id`` is empty, ``.`` or ``..``, or holds half of a character.
        """
        return await self._send(_cancel_batch(batch_id))

    async def get_batch_pages(self, batch_id: str, *, cursor: str | None = None) -> BatchPartResponse:
        """A part of a Batch's pages, in the order of its URLs, each with its result or error once it has ended.

        A part holds up to ten pages, fewer when they are large, and while
        pages follow it, ``next``, the cursor to the part after it. A page
        that had not ended when its part was read may have ended since: a
        caller that wants every page's outcome reads the parts again once the
        Batch has ended, or follows its events.

        Args:
            batch_id: The Batch's id.
            cursor: A part's ``next``, as it was given, to read the part after that part; ``None`` for the first.

        Raises:
            NotFoundError: The Engine has no Batch of that id.
            InvalidRequestError: The Engine refuses the cursor it is sent, as one no part of this Batch gave.
            EngineError: Another error the Engine answers with, of the class for its type, as ``UnauthorizedError``.
            EngineConnectionError: The Engine could not be reached or did not answer in time, or the connection
                ended or broke, as httpx's transport errors say.
            UnexpectedResponseError: The Engine's answer is not in the contract's shape.
            TypeError: ``batch_id`` is not a string, or ``cursor`` is neither a string nor ``None``.
            ValueError: ``batch_id`` is empty, ``.`` or ``..``, or holds half of a character, or ``cursor`` is empty.
        """
        return await self._send(_get_batch_pages(batch_id, cursor))

    async def batch_pages(self, batch_id: str) -> AsyncGenerator[BatchPage, None]:
        """Each of a Batch's pages, in the order of its URLs, read a part at a time as they are asked for.

        An async generator, read with ``async for``.

        Each part is read whole as its first page is asked for, as
        ``get_batch_pages`` reads it, and let go before the next is read, so
        that one part at most is held. No answer stays open between parts, so
        a caller that stops early has nothing to close, unlike ``batch_events``.

        Args:
            batch_id: The Batch's id.

        Yields:
            Each page, as it stood when its part was read.

        Raises:
            NotFoundError: The Engine has no Batch of that id.
            EngineError: Another error the Engine answers with, of the class for its type, as ``UnauthorizedError``.
            EngineConnectionError: The Engine could not be reached or did not answer in time, or the connection
                ended or broke, as httpx's transport errors say.
            UnexpectedResponseError: The Engine's answer is not in the contract's shape.
            TypeError: ``batch_id`` is not a string.
            ValueError: ``batch_id`` is empty, ``.`` or ``..``, or holds half of a character.
        """
        cursor: str | None = None
        while True:
            part = (await self.get_batch_pages(batch_id, cursor=cursor)).data
            # Only the pages not yet given are kept: neither the part nor a page given stays while the next is read.
            cursor, pages = part.next, part.pages[::-1]
            del part
            while pages:
                yield pages.pop()
            if cursor is None:
                return

    async def batch_events(
        self, batch_id: str, *, after: int | None = None
    ) -> AsyncGenerator[BatchEventResponse, None]:
        """A Batch's progress: the events recorded, then each as it happens, until the Batch ends.

        An async generator, read with ``async for``. The request is sent as
        the first event is asked for. The connection closes before
        ``batchEnded`` is given; a caller that stops reading before then
        closes the generator, with ``aclose()`` or
        ``contextlib.aclosing``, so that the connection closes at once.

        Args:
            batch_id: The Batch's id.
            after: The ``sequence`` of the last event already seen, to follow on from it.

        Yields:
            Each event, the last a ``batchEnded``, which ends the follow. A
            ``failed`` event raises the Engine's error, and a stream that
            closes with neither was cut, and raises ``EngineConnectionError``.
            A follow on from an ended Batch's ``batchEnded``, or from past
            it, gives that event alone.

        Raises:
            NotFoundError: The Engine has no Batch of that id.
            InvalidRequestError: ``after``, as sent, is below 0 or past 2^53 - 1, which the Engine takes as no
                event's id.
            EngineError: The error that ended the events, or another the Engine answers with, of the class for its type.
            EngineConnectionError: The Engine could not be reached or did not answer in time, or the connection
                ended or broke, as for the other methods; or the events ended before a ``batchEnded`` or a
                ``failed`` event came, and then its message says where to follow on from, once an event has come or
                when ``after`` is given.
            UnexpectedResponseError: The Engine's answer, or an event, is not in the contract's shape.
            TypeError: ``batch_id`` is not a string, or ``after`` is neither an int nor ``None``, or is a ``bool``.
            ValueError: ``batch_id`` is empty, ``.`` or ``..``, or holds half of a character.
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

    async def get_playbook(self, site: str) -> PlaybookResponse:
        """What the Engine has learned works for a Site, from its own attempts there.

        It holds how the Site's attempts ended in each Mode, how long its
        checks took to clear, and the Mode the Engine's settings pin it to. A
        Site is a registrable domain, such as ``example.com``, or a host with
        none, such as an IP address or ``localhost``, written as the Engine
        writes it: in lowercase and punycode, with no port and no trailing
        dot. A Site the Engine has no attempts at has a Playbook of no Modes.

        Args:
            site: The Site.

        Raises:
            InvalidRequestError: ``site`` is a host inside a Site, such as
                ``shop.example.com``, or a Site written otherwise, as ``Example.com``,
                which the error names; or it is no host.
            EngineError: Another error the Engine answers with, of the class for its type, as ``UnauthorizedError``.
            EngineConnectionError: The Engine could not be reached or did not answer in time, or the connection
                ended or broke, as httpx's transport errors say.
            UnexpectedResponseError: The Engine's answer is not in the contract's shape.
            TypeError: ``site`` is not a string.
            ValueError: ``site`` is empty, longer than 253 bytes, ``.`` or ``..``, or holds half of a character.
        """
        return await self._send(_get_playbook(site))

    async def reset_playbook(self, site: str) -> PlaybookResetResponse:
        """Forgets a Site's attempts, so that its Playbook is learned again from scratch, and gives how many there were.

        A Site with nothing to forget gives 0, and a Mode the Engine's
        settings pin the Site to stays pinned. Beside another Engine that
        holds the database's write lock at that moment, an attempt recorded
        just before the reset can land after it. A Site is named as
        ``get_playbook`` names one.

        Args:
            site: The Site.

        Raises:
            InvalidRequestError: ``site`` is a host inside a Site, or a Site written otherwise, which the error
                names; or it is no host.
            EngineError: Another error the Engine answers with, of the class for its type, as ``UnauthorizedError``.
            EngineConnectionError: The Engine could not be reached or did not answer in time, or the connection
                ended or broke, as httpx's transport errors say.
            UnexpectedResponseError: The Engine's answer is not in the contract's shape.
            TypeError: ``site`` is not a string.
            ValueError: ``site`` is empty, longer than 253 bytes, ``.`` or ``..``, or holds half of a character.
        """
        return await self._send(_reset_playbook(site))
