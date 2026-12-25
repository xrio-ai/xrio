# SPDX-License-Identifier: MIT
"""The clients of the Engine's REST API: ``Xrio``, which waits for each answer, and ``AsyncXrio``, which awaits it.

Each operation is described once, as the request it sends and the model its
answer is read as (``_Call``), and each client only sends it, so that the two
clients cannot differ in what they send or read.
"""

import contextlib
import ipaddress
import os
from collections.abc import AsyncGenerator, Generator, Iterator
from dataclasses import dataclass
from importlib.metadata import version
from types import TracebackType
from typing import Any, Generic, TypeVar
from urllib.parse import quote

import httpx
from pydantic import BaseModel, TypeAdapter, ValidationError
from pydantic_core import PydanticCustomError
from typing_extensions import Self, Unpack

from xrio._errors import EngineConnectionError, KeyFileError, UnexpectedResponseError, XrioError, error_from
from xrio._key_file import KEY_FORM, is_engine_key, read_key
from xrio._models import (
    SITE_BYTES,
    BatchPage,
    BatchRequest,
    BatchResponse,
    CrawlOptions,
    CrawlPage,
    CrawlRequest,
    CrawlResponse,
    ErrorBody,
    FetchOptions,
    FetchRequest,
    FetchResponse,
    FetchUrlsRequest,
    FetchUrlsResponse,
    HealthResponse,
    JobEventResponse,
    JobPartResponse,
    JobResponse,
    MapOptions,
    MapRequest,
    MapResponse,
    PageOptions,
    PlaybookResetResponse,
    PlaybookResponse,
    SearchOptions,
    SearchRequest,
    SearchResponse,
    is_site_length,
)
from xrio._server_events import ServerEventReader

DEFAULT_TIMEOUT = httpx.Timeout(30.0)
"""How long a client waits, in seconds, to connect, to send, and for each answer the paragraph below does not name.

A Fetch's, a Search's or a Map's answer is waited for as long as the request gives it,
or the longest the contract lets one take when it gives none, and 30 seconds
more; a job's events, for as long as four of the comments the Engine writes
while it has nothing to say, 15 seconds apart.
"""

_MARGIN_SECONDS = 30.0
"""How much longer than its own time an answer that takes one is waited for: a Fetch's cache, and the way back."""

_MAX_TIMEOUT_MS = 290_000
"""The longest a Fetch may give its pages, or a Search or a Map take, in milliseconds, as the contract bounds it."""

_EVENTS_READ_SECONDS = 60.0
"""How long a job's events may go without a byte before the connection is taken for lost."""

LAST_EVENT_ID = "last-event-id"
"""The header that names the last event of a job already seen, as the contract names it."""

FAILED_EVENT = "failed"
"""The name of the event that ends a job's events with an error, as the contract names it."""

_ENDS = frozenset({"batchEnded", "jobEnded"})
"""The events a job's stream ends with: a Batch's ``batchEnded``, and ``jobEnded`` for a job of any other kind."""

_EVENT_STREAM = b"text/event-stream"
"""The content type of a job's events, server-sent events, as the Engine writes it."""

_TCHAR = frozenset(b"!#$%&'*+-.^_`|~0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz")
"""The bytes of HTTP's token, which a parameter's name, and a value not quoted, are written with."""

_SPACE = frozenset(b" \t")
"""HTTP's white space: a space and a tab."""

_QUOTABLE = frozenset([0x09, *range(0x20, 0x7F), *range(0x80, 0x100)])
"""The bytes a quoted string holds, as its own or after a backslash: a tab, a space, ASCII's visible characters, and
every byte from 0x80, which HTTP takes as ``obs-text``."""


def _skipped(field: bytes, at: int, taken: frozenset[int]) -> int:
    """Where the run of ``taken`` bytes that starts at ``at`` ends: ``at`` itself when there is none."""
    while at < len(field) and field[at] in taken:
        at += 1
    return at


def _quoted_end(field: bytes, at: int) -> int | None:
    """Where the quoted string that starts at ``at``, its opening quote, ends, or ``None`` when it does not."""
    at += 1
    while at < len(field):
        byte = field[at]
        if byte == ord('"'):
            return at + 1
        if byte == ord("\\"):
            at += 1
            if at == len(field):
                return None
            byte = field[at]
        if byte not in _QUOTABLE:
            return None
        at += 1
    return None


def _is_event_stream(field: bytes) -> bool:
    """Whether a ``Content-Type`` field, as its bytes came, is server-sent events', read whole by HTTP's grammar.

    The type ``text/event-stream``, its letters in any case by ASCII's rules, then parameters or none: each a ``;``,
    then nothing or a token, ``=`` and a token or a quoted string, with spaces and tabs around the ``;``, as RFC 9110
    writes a media type. So a type that only begins so is refused, and so is one field that holds two types, as an
    intermediary that joins several fields writes them, ``text/event-stream; charset=utf-8, text/html``, since a comma
    outside a quoted value is no part of a parameter. The bytes are read, not httpx's text, so that a byte from 0x80 in
    a quoted value is read as the grammar has it, and no letter outside ASCII is folded to one of the type's.

    One pass: each step reads the byte at ``at`` and moves it forward, and none moves it back, so the time is the
    field's length.
    """
    if field[: len(_EVENT_STREAM)].lower() != _EVENT_STREAM:
        return False
    at = _skipped(field, len(_EVENT_STREAM), _SPACE)
    while at < len(field):
        if field[at] != ord(";"):
            return False
        at = _skipped(field, at + 1, _SPACE)
        name_end = _skipped(field, at, _TCHAR)
        if name_end == at:
            # An empty parameter: a ``;`` or the end comes next, which the loop reads.
            continue
        if name_end == len(field) or field[name_end] != ord("="):
            return False
        at = name_end + 1
        if at < len(field) and field[at] == ord('"'):
            value_end = _quoted_end(field, at)
        else:
            value_end = _skipped(field, at, _TCHAR)
            value_end = None if value_end == at else value_end
        if value_end is None:
            return False
        at = _skipped(field, value_end, _SPACE)
    return True


_USER_AGENT = f"xrio-python/{version('xrio')}"


_fetch_request = TypeAdapter(FetchRequest)
_fetch_urls_request = TypeAdapter(FetchUrlsRequest)
_batch_request = TypeAdapter(BatchRequest)
_crawl_request = TypeAdapter(CrawlRequest)
_search_request = TypeAdapter(SearchRequest)
_map_request = TypeAdapter(MapRequest)

_Urls = list[str] | tuple[str, ...]
"""URLs, as a list or a tuple: one string, or any other iterable, is refused."""

_ResultModel = TypeVar("_ResultModel", bound=BaseModel)
_RequestBody = TypeVar(
    "_RequestBody", FetchRequest, FetchUrlsRequest, BatchRequest, CrawlRequest, SearchRequest, MapRequest
)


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


def _read_seconds(body: dict[str, Any]) -> float:
    """How long a Fetch's, a Search's or a Map's answer is waited for, from the time its body gives it."""
    # Without a time of its own, the longest any Fetch, Search or Map may take: the client copies no default of the
    # Engine's, whose own may change. A time out of the contract's bounds, which the Engine refuses at once, is held to
    # them, so that neither a negative one nor one too large for a float ends the wait, or the request, before that
    # answer.
    timeout_ms: int = body.get("timeoutMs", _MAX_TIMEOUT_MS)
    taken = min(max(timeout_ms, 0), _MAX_TIMEOUT_MS) / 1000
    return taken + _MARGIN_SECONDS


def _health() -> _Call[HealthResponse]:
    return _Call("GET", "/v1/health", HealthResponse)


def _fetch(url: str, options: FetchOptions) -> _Call[FetchResponse]:
    body = _body(_fetch_request, {**options, "url": url})
    return _Call("POST", "/v1/fetch", FetchResponse, body, _read_seconds(body))


def _fetch_urls(urls: _Urls, options: FetchOptions) -> _Call[FetchUrlsResponse]:
    body = _body(_fetch_urls_request, {**options, "urls": _urls(urls)})
    return _Call("POST", "/v1/fetch", FetchUrlsResponse, body, _read_seconds(body))


def _search(query: str, options: SearchOptions) -> _Call[SearchResponse]:
    body = _body(_search_request, {**options, "query": query})
    return _Call("POST", "/v1/search", SearchResponse, body, _read_seconds(body))


def _map(url: str, options: MapOptions) -> _Call[MapResponse]:
    body = _body(_map_request, {**options, "url": url})
    return _Call("POST", "/v1/map", MapResponse, body, _read_seconds(body))


def _submit_batch(urls: _Urls, options: PageOptions) -> _Call[BatchResponse]:
    return _Call("POST", "/v1/batch", BatchResponse, _body(_batch_request, {**options, "urls": _urls(urls)}))


def _without_inputs(error: ValidationError) -> ValidationError:
    """``error``, each of its errors with its message and where it is, quoting none of the input it refused."""
    return ValidationError.from_exception_data(
        error.title,
        [
            {"type": PydanticCustomError(detail["type"], detail["msg"]), "loc": detail["loc"], "input": None}
            for detail in error.errors(include_url=False, include_context=False, include_input=False)
        ],
        hide_input=True,
    )


def _submit_crawl(url: str, options: CrawlOptions) -> _Call[CrawlResponse]:
    # An error of pydantic's quotes what it refused, a webhook's secret among it, which pydantic's own setting does not
    # keep out of a TypedDict's: it is raised again with none of it, in its text or its `errors()`, and the first,
    # which still holds it as the new one's `__context__`, is not shown in a traceback.
    try:
        body = _body(_crawl_request, {**options, "url": url})
    except ValidationError as error:
        raise _without_inputs(error) from None
    return _Call("POST", "/v1/crawl", CrawlResponse, body)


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


def _job_path(job_id: str, rest: str = "") -> str:
    written = _segment("job_id", job_id, "job's id")
    return f"/v1/jobs/{written}{rest}"


def _get_job(job_id: str) -> _Call[JobResponse]:
    return _Call("GET", _job_path(job_id), JobResponse)


def _cancel_job(job_id: str) -> _Call[JobResponse]:
    return _Call("DELETE", _job_path(job_id), JobResponse)


def _get_job_pages(job_id: str, cursor: str | None) -> _Call[JobPartResponse]:
    # Sent as given: its form is the Engine's, which refuses one it did not write. An empty one names no part, as no
    # part's next is empty, and is refused here, once it is known to be text and read as the string's own.
    query = None
    if cursor is not None:
        given = _text("cursor", cursor)
        if not given:
            message = "cursor is empty: give a part's next as it came, or None for the first part"
            raise ValueError(message)
        query = {"cursor": given}
    return _Call("GET", _job_path(job_id, "/pages"), JobPartResponse, query=query)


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


_LARGEST_PORT = 65535
"""The largest port a TCP connection can name."""

_SCHEMES = frozenset({"http", "https"})
"""The schemes of an Engine's URL: http, which an Engine's listener speaks, and https, for an Engine behind something
that ends TLS."""


def _why_not_an_engines_url(base_url: str) -> str | None:
    """Why ``base_url`` is no URL a request can reach an Engine at, or ``None`` when it is one.

    It is read with ``httpx.URL``, the parser each request is built with, so that the check and the request read one
    URL. The reason quotes nothing of it: a URL may hold a name and a password, and what a URL written without its
    scheme reads as its scheme can be the name. httpx's own refusal, which can quote part of it, is dropped where it
    is caught, here.
    """
    try:
        url = httpx.URL(base_url)
        # Decoded as it is read, as for a host whose first label starts with xn--: idna's refusal of one quotes it.
        host = url.host
    except (httpx.InvalidURL, UnicodeError):
        return "this one does not read as a URL"
    if url.scheme not in _SCHEMES:
        return "this one's scheme is not http or https" if url.scheme else "this one has no scheme"
    if not host:
        return "this one names no host"
    # httpx reads a port as any integer: httpcore reads 0, xrio serve's own default, as no port, and sends each request
    # to 80 or 443, and the socket layer may read one past 65535 as another.
    if url.port is not None and not 1 <= url.port <= _LARGEST_PORT:
        return f"this one's port is not between 1 and {_LARGEST_PORT}"
    # As the TypeScript clients refuse them. A name and a password httpx would send as HTTP's Basic credentials, in
    # the Authorization header in place of the key, so that each request reached the Engine without its key and was
    # refused as unauthorized, and they would put a password wherever an error carries the URL. A query or a fragment
    # would take every call's route: the call's path, joined after it, would be read as part of them. httpx reads an
    # empty one as none, so the text is what is read.
    if url.userinfo or "?" in base_url or "#" in base_url:
        return "this one holds a user name, a password, a query or a fragment, which no Engine's URL has"
    return None


def _undecodable(error: httpx.DecodingError, status: int | None = None) -> UnexpectedResponseError:
    """The error of an answer whose body does not decode as its ``Content-Encoding`` says.

    It is the Engine's answer at fault, as for one not in the contract's shape. ``status`` is the answer's, when it is
    known: a body httpx reads inside ``send``, as a redirect's that a caller's HTTP client follows, has none.
    """
    message = f"The Engine answered with a body that does not decode as its encoding says: {error}"
    return UnexpectedResponseError(message, status=status)


def _is_loopback(base_url: str) -> bool:
    """Whether ``base_url`` names a loopback address itself, as ``xrio serve`` listens on one.

    A name, ``localhost`` included, is not one: what it resolves to is the system's to say, and could send the key
    file's key elsewhere.
    """
    try:
        return ipaddress.ip_address(httpx.URL(base_url).host).is_loopback
    except ValueError:
        return False


def _names_localhost(base_url: str) -> bool:
    """Whether ``base_url`` names ``localhost``, which a request to this machine takes no proxy to reach."""
    # A name with a dot at its end is the same name, written in full.
    return httpx.URL(base_url).host.removesuffix(".") == "localhost"


class _Engine:
    """Where an Engine is, the headers that reach it, and how a request to it is sent and read."""

    def __init__(self, base_url: str, api_key: str | None, state_directory: str | os.PathLike[str] | None) -> None:
        self.base_url = base_url.rstrip("/")
        # Refused here, named for what it is: written without one, as localhost:41231, its host is read as its scheme,
        # and each call would fail as an Engine that could not be reached.
        problem = _why_not_an_engines_url(self.base_url)
        if problem is not None:
            message = (
                f"base_url takes an Engine's http or https URL that names a host, such as http://127.0.0.1:41231: "
                f"{problem}"
            )
            raise ValueError(message)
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
            # A state directory given empty is refused as the Engine refuses one, not taken as none given.
            key = read_key(state_directory)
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

    def events_request(self, http: httpx.Client | httpx.AsyncClient, job_id: str, after: int | None) -> httpx.Request:
        headers = {**self.headers, "accept": "text/event-stream"}
        if after is not None:
            headers[LAST_EVENT_ID] = str(after)
        url = f"{self.base_url}{_job_path(job_id, '/events')}"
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
    among them would read a job's pages from a part the caller did not ask for, and any other the read of a job's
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


def _check_events(response: httpx.Response) -> None:
    """Refuses a follow's answer of another content type than server-sent events, as the TypeScript SDK does.

    Read as events, such a body, a JSON answer or a proxy's page, would give none and end as a cut stream, whose error
    tells the caller to follow again, as if the Engine had stopped mid-stream.

    Raises:
        UnexpectedResponseError: The answer is of another content type, of none, or of several.
    """
    # Each field apart, as its bytes came, since httpx joins several with a comma, so that one of server-sent events
    # would pass for all. An answer with several is not the Engine's, which gives one.
    fields = [value for name, value in response.headers.raw if name.lower() == b"content-type"]
    if len(fields) != 1 or not _is_event_stream(fields[0]):
        content_type = ", ".join(response.headers.get_list("content-type"))
        typed = f"of type {content_type!r}" if content_type else "of no type"
        message = (
            f"The Engine answered a job's events with HTTP {response.status_code} and a body {typed}, "
            "not server-sent events"
        )
        raise UnexpectedResponseError(message, status=response.status_code)


class _Events:
    """A job's events as a client follows them, whichever client reads them.

    A follow ends on the job's end, a Batch's ``batchEnded`` or the ``jobEnded``
    of any other kind, or on a ``failed`` event, which raises its error: a
    stream that closes with none of them was cut, and is an error that says
    where to follow on from. The Engine ends every read of an ended job's
    events explicitly, and gives a follower at or past its end that event
    again, under its own id.
    """

    def __init__(self, after: int | None) -> None:
        self._reader = ServerEventReader()
        # Read once, so that the request and an error's word on where to follow on from name the same event.
        self._after = None if after is None else _after(after)
        self.last: JobEventResponse | None = None
        self.ended: JobEventResponse | None = None
        self.status: int | None = None
        """The status of the answer the events came in, once it is known."""

    @property
    def cursor(self) -> int | None:
        """The sequence to follow on from: the last event's, or the ``after`` given."""
        return self.last.data.sequence if self.last is not None else self._after

    def feed(self, chunk: bytes) -> Iterator[JobEventResponse]:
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
                    message = f"A job's events ended with a failure not in the contract's shape{_named(error)}"
                    raise UnexpectedResponseError(message, status=self.status) from error
                raise error_from(body.error, meta=body.meta)
            try:
                step = _read(JobEventResponse, event.data)
            except ValidationError as error:
                message = (
                    f"A job's events held an event named {event.event!r} that is not in the contract's shape"
                    f"{_named(error)}"
                )
                raise UnexpectedResponseError(message, status=self.status) from error
            if step.data.type != event.event:
                message = f"A job's events held an event named {event.event!r} that holds a {step.data.type!r}"
                raise UnexpectedResponseError(message, status=self.status)
            # The id each step carries, in its own lines, is its sequence, which a follower sends back: one with
            # another, or with none, which takes the stream's last, would make a follower miss events or see them
            # twice.
            if event.own_id != str(step.data.sequence):
                message = (
                    f"A job's events held a {step.data.type!r} event of sequence {step.data.sequence} "
                    f"whose own id is {event.own_id!r}"
                )
                raise UnexpectedResponseError(message, status=self.status)
            self.last = step
            if step.data.type in _ENDS:
                # Kept rather than given: the client closes the stream first, and gives it then.
                self.ended = step
                return
            yield step

    def end(self) -> JobEventResponse:
        """The follow's end, a Batch's ``batchEnded`` or any other kind's ``jobEnded``, once its stream has closed.

        Raises:
            EngineConnectionError: The stream closed with neither.
        """
        if self.ended is None:
            raise self.ended_early()
        return self.ended

    def ended_early(self) -> EngineConnectionError:
        """The error of a stream that ended before its end or a ``failed`` event, saying where to follow on."""
        sequence = self.cursor
        follow = "" if sequence is None else f": follow on with after={sequence}"
        return EngineConnectionError(
            f"The job's events ended before its end, a batchEnded or a jobEnded, or a failed event came{follow}"
        )


class Xrio:
    """A client of an Engine's REST API, which waits for each answer.

    Use it as a context manager, or call ``close`` when done, so that its
    connections close.

    An error of httpx or Python's standard library that this package does not
    raise as its own passes through as it is, such as
    ``httpx.TooManyRedirects`` from a caller's HTTP client that follows the
    Engine's redirects past its limit, or httpx's ``RuntimeError`` for a call
    through an HTTP client that is closed. httpx's transport errors that reach
    the caller are raised as ``EngineConnectionError``, and an answer whose
    body does not decode as ``UnexpectedResponseError``. The client's own
    close of an answer takes nothing from what came before it, a job's end,
    ``batchEnded`` or ``jobEnded``, an answer or an error, whatever ``Exception`` the close
    fails with. A ``BaseException`` that is no ``Exception`` and no exception
    group, as a cancellation or a ``KeyboardInterrupt``, goes on to the caller
    in its place. An exception group that is no ``Exception`` goes on whole
    before Python 3.12, and from 3.12 only what is left of it without its
    ``Exception`` members, if anything is. A close that a caller's own
    transport makes fail inside httpx's ``send`` or ``read``, as of a redirect
    httpx follows or of an answer it has read whole, reaches the caller as
    ``EngineConnectionError``, or as the transport's own error when it is not
    httpx's: httpx's own transport raises no transport error from a close.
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
                It holds no user name, password, query or fragment, as no Engine's URL does: the Engine is given its
                key and no other credentials, and a proxy in front of it that asks for its own goes in the caller's
                own ``http_client``.
            api_key: The Engine's key, as for a server, which an Engine on another
                machine needs. Without one, for a URL whose host is a loopback address, not a name, the
                key in the key file of ``state_directory`` is read, once, as the client is made.
            state_directory: The state directory of the Engine on this
                machine, whose key file holds its key: by default
                ``XRIO_STATE_DIRECTORY``, or the Engine's own default.
            http_client: The HTTP client to send requests with, which the
                caller closes. Its own query parameters are not sent, since
                each request's query is the call's own, and a follow of a
                job's events sends no ``Last-Event-ID`` but the call's.
                Otherwise one of the client's own, with ``DEFAULT_TIMEOUT``,
                which reaches an Engine at a loopback address or
                ``localhost`` directly, whatever proxy the environment names.

        Raises:
            KeyFileError: No key was given, and the state directory could not be found or used, as one given empty,
                or one given, or named by ``XRIO_STATE_DIRECTORY``, that holds a NUL character, U+FFFD, bytes that
                are not UTF-8 or an unpaired surrogate that stands for no byte, or that is relative and read from a
                working directory that cannot be found, or whose name holds U+FFFD or bytes that are not UTF-8; a
                default made from a home folder that is not an absolute path, on Windows a fully qualified one,
                or from a ``HOME``, ``XDG_DATA_HOME``, or on Windows ``USERPROFILE`` or ``LOCALAPPDATA``, that holds
                U+FFFD or bytes that are not UTF-8, or with no home folder to be found; or one that does not exist,
                or resolves through a link to a name that is not UTF-8. Or its key file could not be read, holds no
                key in the one form, or is one the Engine refuses, as one other users can read; or the Engine's URL
                names no loopback address, as the key file holds only this machine's Engine's key.
            ValueError: ``base_url`` is no http or https URL that names a host, as one written without its scheme
                or one httpx cannot read, or its port is not between 1 and 65535, or it holds a user name, a
                password, a query or a fragment; or the key given as
                ``api_key`` is not in the one form of an Engine's key, 32 bytes in base64url without padding.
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
        # Streamed and read here, so that an answer whose body does not decode keeps its status, and a close that
        # fails with an Exception takes nothing from it, as for a job's events.
        try:
            response = self._http.send(self._engine.request(self._http, call), stream=True)
        except httpx.DecodingError as error:
            raise _undecodable(error) from error
        except httpx.TransportError as error:
            raise self._engine.unreachable(error) from error
        try:
            response.read()
        except httpx.DecodingError as error:
            raise _undecodable(error, response.status_code) from error
        except httpx.TransportError as error:
            raise self._engine.unreachable(error) from error
        finally:
            # The client's own close takes nothing from the answer or an error already raised, whatever Exception it
            # fails with.
            with contextlib.suppress(Exception):
                response.close()
        return _result(response, call.model)

    def health(self) -> HealthResponse:
        """The Engine's health: whether it is running and takes requests.

        Raises:
            EngineError: The Engine's error, of the class for its type.
            EngineConnectionError: The Engine could not be reached or did not answer in time, or the connection
                ended or broke, as httpx's transport errors say.
            UnexpectedResponseError: The Engine's answer is not in the contract's shape, or its body does not
                decode as its encoding says.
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
            UnexpectedResponseError: The Engine's answer is not in the contract's shape, or its body does not
                decode as its encoding says.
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
            UnexpectedResponseError: The Engine's answer is not in the contract's shape, or its body does not
                decode as its encoding says.
            pydantic.ValidationError: A URL or an option is not of its type, or an option is not one the Fetch takes.
            TypeError: ``urls`` is one string, or neither a list nor a tuple.
        """
        return self._send(_fetch_urls(urls, options))

    def search(self, query: str, **options: Unpack[SearchOptions]) -> SearchResponse:
        """Searches the web for ``query``, and gives the results a Search Backend's results pages list.

        The answer's ``meta.backend`` names the backend that answered. A results page the site refused is never a
        result. One the site refused, read first as the server sent it, is fetched once more as a browser builds it
        where the site's limits and the Search's time allow, and one a browser built that the site refused makes the
        Search raise ``BlockedError``, but for a Search that names no backend, which may then end otherwise on the other
        backend, as the ``backend`` option says.

        Args:
            query: What to search for, up to 512 characters, with something other than white space.
            **options: The Search's options (``SearchOptions``); each left out is the Engine's default.

        Raises:
            EngineError: The Search's error, of the class for its type, such as ``BlockedError``.
            EngineConnectionError: The Engine could not be reached or did not answer in time, or the connection
                ended or broke, as httpx's transport errors say.
            UnexpectedResponseError: The Engine's answer is not in the contract's shape, or its body does not
                decode as its encoding says.
            pydantic.ValidationError: ``query`` or an option is not of its type, or an option is not one the Search
                takes.
        """
        return self._send(_search(query, options))

    def map(self, url: str, **options: Unpack[MapOptions]) -> MapResponse:
        """Maps the Site of ``url``: gives the URLs its sitemaps list and its pages link to that the rules take.

        Each URL is given once, without its content, with how and where it was found first. When its time or its
        limit ends the Map, it gives the URLs found by then, and the answer's ``data.ended`` says which. A start page
        the site refused raises ``BlockedError``, unless the Site's sitemaps gave a URL; unless the Map ignores
        robots.txt, a robots.txt of the start URL's origin that cannot be read raises ``NavigationFailedError``, its
        reason ``ROBOTS_TXT_UNREACHABLE``, and a Map whose time ends while that robots.txt is still being read gives
        no URLs, ``data.ended`` ``"timeout"``.

        Args:
            url: The URL to start from, ``http`` or ``https``, which sets the Site the Map keeps to.
            **options: The Map's options (``MapOptions``); each left out is the Engine's default.

        Raises:
            EngineError: The Map's error, of the class for its type, such as ``BlockedError``.
            EngineConnectionError: The Engine could not be reached or did not answer in time, or the connection
                ended or broke, as httpx's transport errors say.
            UnexpectedResponseError: The Engine's answer is not in the contract's shape, or its body does not
                decode as its encoding says.
            pydantic.ValidationError: ``url`` or an option is not of its type, or an option is not one the Map
                takes.
        """
        return self._send(_map(url, options))

    def submit_batch(self, urls: list[str] | tuple[str, ...], **options: Unpack[PageOptions]) -> BatchResponse:
        """Submits a Batch of up to 10,000 pages as a job, each with the same options, and gives it at once.

        Args:
            urls: The pages' URLs, ``http`` or ``https``.
            **options: The options of each page's Fetch (``PageOptions``); each left out is the Engine's default.

        Raises:
            EngineError: The submission's error, of the class for its type.
            EngineConnectionError: The Engine could not be reached or did not answer in time, or the connection
                ended or broke, as httpx's transport errors say.
            UnexpectedResponseError: The Engine's answer is not in the contract's shape, or its body does not
                decode as its encoding says.
            pydantic.ValidationError: A URL or an option is not of its type, or an option is not one a Batch takes.
            TypeError: ``urls`` is one string, or neither a list nor a tuple.
        """
        return self._send(_submit_batch(urls, options))

    def submit_crawl(self, url: str, **options: Unpack[CrawlOptions]) -> CrawlResponse:
        """Submits a Crawl of the Site of ``url`` as a job, and gives it at once, its start URL's page alone.

        The Crawl fetches the start URL's page, then the pages it links to that its rules take, and theirs in turn,
        each page once, until it has ``limit`` pages. It is read, followed and cancelled by its id as a Batch is:
        ``get_job``, ``get_job_pages``, ``job_pages``, ``job_events`` and ``cancel_job`` take a job of any
        kind, and give a Crawl as one.

        Args:
            url: The URL to start from, ``http`` or ``https``, which sets the Site the Crawl keeps to. A redirect to
                another Site, of this URL or of the page a redirect within its Site led to, ends the Crawl at that
                page, its target never requested: the page is skipped, ``outOfScope``, or ``tooLong`` for a target
                past the longest URL taken that is an ``http`` or ``https`` URL with no user name or password, or, as
                any page, ``failed`` when its result would pass the bytes the job keeps. To crawl that other Site,
                start a Crawl at the page's ``redirected_to`` when it gives one.
            **options: The Crawl's options (``CrawlOptions``): its rules, its limit, and each page's options; each
                left out is the Engine's default.

        Raises:
            EngineError: The submission's error, of the class for its type, as ``InvalidRequestError`` for rules
                that cannot be followed.
            EngineConnectionError: The Engine could not be reached or did not answer in time, or the connection
                ended or broke, as httpx's transport errors say.
            UnexpectedResponseError: The Engine's answer is not in the contract's shape, or its body does not
                decode as its encoding says.
            pydantic.ValidationError: ``url`` or an option is not of its type, or an option is not one a Crawl takes.
        """
        return self._send(_submit_crawl(url, options))

    def get_job(self, job_id: str) -> JobResponse:
        """The job of that id, of any kind, as it stands: a ``Batch`` or a ``Crawl``, with how many pages are where.

        A job of a kind this package does not know, as from a newer Engine, is an ``UnknownJob``, with all it held.

        Args:
            job_id: The job's id.

        Raises:
            NotFoundError: The Engine has no job of that id.
            EngineError: Another error the Engine answers with, of the class for its type, as ``UnauthorizedError``.
            EngineConnectionError: The Engine could not be reached or did not answer in time, or the connection
                ended or broke, as httpx's transport errors say.
            UnexpectedResponseError: The Engine's answer is not in the contract's shape, or its body does not
                decode as its encoding says.
            TypeError: ``job_id`` is not a string.
            ValueError: ``job_id`` is empty, ``.`` or ``..``, or holds half of a character.
        """
        return self._send(_get_job(job_id))

    def cancel_job(self, job_id: str) -> JobResponse:
        """Cancels the job of that id, of any kind, and gives it as it then stands, as ``get_job`` reads it.

        Args:
            job_id: The job's id.

        Raises:
            NotFoundError: The Engine has no job of that id.
            EngineError: Another error the Engine answers with, of the class for its type, as ``UnauthorizedError``.
            EngineConnectionError: The Engine could not be reached or did not answer in time, or the connection
                ended or broke, as httpx's transport errors say.
            UnexpectedResponseError: The Engine's answer is not in the contract's shape, or its body does not
                decode as its encoding says.
            TypeError: ``job_id`` is not a string.
            ValueError: ``job_id`` is empty, ``.`` or ``..``, or holds half of a character.
        """
        return self._send(_cancel_job(job_id))

    def get_job_pages(self, job_id: str, *, cursor: str | None = None) -> JobPartResponse:
        """A part of a job's pages, each with its result or error once it has ended: a ``BatchPart`` or a ``CrawlPart``.

        A Batch's pages come in the order of its URLs, and a Crawl's in the order it added them, each with its depth
        and what the Crawl did with its links; a Crawl that is still running may add pages after the last part's.

        A part holds up to ten pages, fewer when they are large, and while
        pages follow it, ``next``, the cursor to the part after it. A page
        that had not ended when its part was read may have ended since: a
        caller that wants every page's outcome reads the parts again once the
        job has ended, or follows its events.

        A part of the pages of a job of a kind this package does not know, as
        from a newer Engine, is an ``UnknownPart``: its pages and its cursor
        read as a Batch's are, and all it held, each page's own fields among
        it, its ``payload``.

        Args:
            job_id: The job's id.
            cursor: A part's ``next``, as it was given, to read the part after that part; ``None`` for the first.

        Raises:
            NotFoundError: The Engine has no job of that id.
            InvalidRequestError: The Engine refuses the cursor it is sent, as one no part of this job gave.
            EngineError: Another error the Engine answers with, of the class for its type, as ``UnauthorizedError``.
            EngineConnectionError: The Engine could not be reached or did not answer in time, or the connection
                ended or broke, as httpx's transport errors say.
            UnexpectedResponseError: The Engine's answer is not in the contract's shape, or its body does not
                decode as its encoding says.
            TypeError: ``job_id`` is not a string, or ``cursor`` is neither a string nor ``None``.
            ValueError: ``job_id`` is empty, ``.`` or ``..``, or holds half of a character, or ``cursor`` is empty.
        """
        return self._send(_get_job_pages(job_id, cursor))

    def job_pages(self, job_id: str) -> Generator[BatchPage | CrawlPage, None, None]:
        """Each of a job's pages, of any kind, in the order its parts give them, read a part at a time as asked for.

        Each part is read whole as its first page is asked for, as
        ``get_job_pages`` reads it, and let go before the next is read, so
        that one part at most is held. No answer stays open between parts, so
        a caller that stops early has nothing to close, unlike ``job_events``.
        A job of a kind this package does not know gives each page as its
        part's ``UnknownPart`` reads it, as a Batch's page.

        Args:
            job_id: The job's id.

        Yields:
            Each page, as it stood when its part was read.

        Raises:
            NotFoundError: The Engine has no job of that id.
            EngineError: Another error the Engine answers with, of the class for its type, as ``UnauthorizedError``.
            EngineConnectionError: The Engine could not be reached or did not answer in time, or the connection
                ended or broke, as httpx's transport errors say.
            UnexpectedResponseError: The Engine's answer is not in the contract's shape, or its body does not
                decode as its encoding says.
            TypeError: ``job_id`` is not a string.
            ValueError: ``job_id`` is empty, ``.`` or ``..``, or holds half of a character.
        """
        cursor: str | None = None
        while True:
            part = self.get_job_pages(job_id, cursor=cursor).data
            # Only the pages not yet given are kept: neither the part nor a page given stays while the next is read.
            cursor, pages = part.next, part.pages[::-1]
            del part
            while pages:
                yield pages.pop()
            if cursor is None:
                return

    def job_events(self, job_id: str, *, after: int | None = None) -> Generator[JobEventResponse, None, None]:
        """A job's progress, a Batch's or a Crawl's: the events recorded, then each as it happens, until it ends.

        The request is sent as the first event is asked for. The connection
        closes before the job's end is given; a caller that stops reading
        before then closes the generator, with ``close()`` or
        ``contextlib.closing``, so that the connection closes at once.

        Args:
            job_id: The job's id.
            after: The ``sequence`` of the last event already seen, to follow on from it.

        Yields:
            Each event, the last the job's end, a Batch's ``batchEnded`` or
            the ``jobEnded`` of any other kind, which ends the follow. A
            ``failed`` event raises the Engine's error, and a stream that
            closes with neither was cut, and raises ``EngineConnectionError``.
            A follow on from an ended job's end, or from past it, gives that
            event alone.

        Raises:
            NotFoundError: The Engine has no job of that id.
            InvalidRequestError: ``after``, as sent, is below 0 or past 2^53 - 1, which the Engine takes as no
                event's id.
            EngineError: The error that ended the events, or another the Engine answers with, of the class for its type.
            EngineConnectionError: The Engine could not be reached or did not answer in time, or the connection
                ended or broke, as for the other methods; or the events ended before the job's end, a
                ``batchEnded`` or a ``jobEnded``, or a ``failed`` event came, and then its message says where to
                follow on from, once an event has come or when ``after`` is given.
            UnexpectedResponseError: The Engine's answer is not of server-sent events' content type, or it, or an
                event, is not in the contract's shape, or its body does not decode as its encoding says.
            TypeError: ``job_id`` is not a string, or ``after`` is neither an int nor ``None``, or is a ``bool``.
            ValueError: ``job_id`` is empty, ``.`` or ``..``, or holds half of a character.
        """
        events = _Events(after)
        answered = False
        try:
            response = self._http.send(self._engine.events_request(self._http, job_id, events.cursor), stream=True)
            try:
                if not response.is_success:
                    raise _error(response.status_code, response.read())
                _check_events(response)
                answered = True
                events.status = response.status_code
                for chunk in response.iter_bytes():
                    yield from events.feed(chunk)
                    if events.ended is not None:
                        break
            except httpx.DecodingError as error:
                raise _undecodable(error, response.status_code) from error
            finally:
                # The client's own close, which fails with httpx's error only through a caller's transport, and with the
                # socket's own through any, takes nothing from what came before it, whatever Exception it fails with: a
                # job's end read, an error on its way out, or a caller's own close. A stream that ran out is closed by
                # httpx as it does, in the loop: a failure there with httpx's error is a cut stream's, and one with the
                # socket's own error reaches the caller as it is, as each client's docstring says.
                with contextlib.suppress(Exception):
                    response.close()
        except httpx.DecodingError as error:
            raise _undecodable(error) from error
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
            UnexpectedResponseError: The Engine's answer is not in the contract's shape, or its body does not
                decode as its encoding says.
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
            UnexpectedResponseError: The Engine's answer is not in the contract's shape, or its body does not
                decode as its encoding says.
            TypeError: ``site`` is not a string.
            ValueError: ``site`` is empty, longer than 253 bytes, ``.`` or ``..``, or holds half of a character.
        """
        return self._send(_reset_playbook(site))


class AsyncXrio:
    """A client of an Engine's REST API, which awaits each answer.

    Use it as an async context manager, or await ``close`` when done, so that
    its connections close.

    An error of httpx or Python's standard library that this package does not
    raise as its own passes through as it is, such as
    ``httpx.TooManyRedirects`` from a caller's HTTP client that follows the
    Engine's redirects past its limit, or httpx's ``RuntimeError`` for a call
    through an HTTP client that is closed. httpx's transport errors that reach
    the caller are raised as ``EngineConnectionError``, and an answer whose
    body does not decode as ``UnexpectedResponseError``. The client's own
    close of an answer takes nothing from what came before it, a job's end,
    ``batchEnded`` or ``jobEnded``, an answer or an error, whatever ``Exception`` the close
    fails with. A ``BaseException`` that is no ``Exception`` and no exception
    group, as a cancellation or a ``KeyboardInterrupt``, goes on to the caller
    in its place. An exception group that is no ``Exception`` goes on whole
    before Python 3.12, and from 3.12 only what is left of it without its
    ``Exception`` members, if anything is. A close that a caller's own
    transport makes fail inside httpx's ``send`` or ``read``, as of a redirect
    httpx follows or of an answer it has read whole, reaches the caller as
    ``EngineConnectionError``, or as the transport's own error when it is not
    httpx's: httpx's own transport raises no transport error from a close. A
    cancellation that a caller's own transport raises as the client closes
    goes on to the caller in its place too, honored as the caller's own: the
    client cannot tell the two apart on every Python and loop it runs on, and
    to take a real cancellation for a stray one would be the worse fault.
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
                It holds no user name, password, query or fragment, as no Engine's URL does: the Engine is given its
                key and no other credentials, and a proxy in front of it that asks for its own goes in the caller's
                own ``http_client``.
            api_key: The Engine's key, as for a server, which an Engine on another
                machine needs. Without one, for a URL whose host is a loopback address, not a name, the
                key in the key file of ``state_directory`` is read, once, as the client is made.
            state_directory: The state directory of the Engine on this
                machine, whose key file holds its key: by default
                ``XRIO_STATE_DIRECTORY``, or the Engine's own default.
            http_client: The HTTP client to send requests with, which the
                caller closes. Its own query parameters are not sent, since
                each request's query is the call's own, and a follow of a
                job's events sends no ``Last-Event-ID`` but the call's.
                Otherwise one of the client's own, with ``DEFAULT_TIMEOUT``,
                which reaches an Engine at a loopback address or
                ``localhost`` directly, whatever proxy the environment names.

        Raises:
            KeyFileError: No key was given, and the state directory could not be found or used, as one given empty,
                or one given, or named by ``XRIO_STATE_DIRECTORY``, that holds a NUL character, U+FFFD, bytes that
                are not UTF-8 or an unpaired surrogate that stands for no byte, or that is relative and read from a
                working directory that cannot be found, or whose name holds U+FFFD or bytes that are not UTF-8; a
                default made from a home folder that is not an absolute path, on Windows a fully qualified one,
                or from a ``HOME``, ``XDG_DATA_HOME``, or on Windows ``USERPROFILE`` or ``LOCALAPPDATA``, that holds
                U+FFFD or bytes that are not UTF-8, or with no home folder to be found; or one that does not exist,
                or resolves through a link to a name that is not UTF-8. Or its key file could not be read, holds no
                key in the one form, or is one the Engine refuses, as one other users can read; or the Engine's URL
                names no loopback address, as the key file holds only this machine's Engine's key.
            ValueError: ``base_url`` is no http or https URL that names a host, as one written without its scheme
                or one httpx cannot read, or its port is not between 1 and 65535, or it holds a user name, a
                password, a query or a fragment; or the key given as
                ``api_key`` is not in the one form of an Engine's key, 32 bytes in base64url without padding.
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
        # Streamed and read here, so that an answer whose body does not decode keeps its status, and a close that
        # fails with an Exception takes nothing from it, as for a job's events.
        try:
            response = await self._http.send(self._engine.request(self._http, call), stream=True)
        except httpx.DecodingError as error:
            raise _undecodable(error) from error
        except httpx.TransportError as error:
            raise self._engine.unreachable(error) from error
        try:
            await response.aread()
        except httpx.DecodingError as error:
            raise _undecodable(error, response.status_code) from error
        except httpx.TransportError as error:
            raise self._engine.unreachable(error) from error
        finally:
            # The client's own close takes nothing from the answer or an error already raised, whatever Exception it
            # fails with.
            with contextlib.suppress(Exception):
                await response.aclose()
        return _result(response, call.model)

    async def health(self) -> HealthResponse:
        """The Engine's health: whether it is running and takes requests.

        Raises:
            EngineError: The Engine's error, of the class for its type.
            EngineConnectionError: The Engine could not be reached or did not answer in time, or the connection
                ended or broke, as httpx's transport errors say.
            UnexpectedResponseError: The Engine's answer is not in the contract's shape, or its body does not
                decode as its encoding says.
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
            UnexpectedResponseError: The Engine's answer is not in the contract's shape, or its body does not
                decode as its encoding says.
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
            UnexpectedResponseError: The Engine's answer is not in the contract's shape, or its body does not
                decode as its encoding says.
            pydantic.ValidationError: A URL or an option is not of its type, or an option is not one the Fetch takes.
            TypeError: ``urls`` is one string, or neither a list nor a tuple.
        """
        return await self._send(_fetch_urls(urls, options))

    async def search(self, query: str, **options: Unpack[SearchOptions]) -> SearchResponse:
        """Searches the web for ``query``, and gives the results a Search Backend's results pages list.

        The answer's ``meta.backend`` names the backend that answered. A results page the site refused is never a
        result. One the site refused, read first as the server sent it, is fetched once more as a browser builds it
        where the site's limits and the Search's time allow, and one a browser built that the site refused makes the
        Search raise ``BlockedError``, but for a Search that names no backend, which may then end otherwise on the other
        backend, as the ``backend`` option says.

        Args:
            query: What to search for, up to 512 characters, with something other than white space.
            **options: The Search's options (``SearchOptions``); each left out is the Engine's default.

        Raises:
            EngineError: The Search's error, of the class for its type, such as ``BlockedError``.
            EngineConnectionError: The Engine could not be reached or did not answer in time, or the connection
                ended or broke, as httpx's transport errors say.
            UnexpectedResponseError: The Engine's answer is not in the contract's shape, or its body does not
                decode as its encoding says.
            pydantic.ValidationError: ``query`` or an option is not of its type, or an option is not one the Search
                takes.
        """
        return await self._send(_search(query, options))

    async def map(self, url: str, **options: Unpack[MapOptions]) -> MapResponse:
        """Maps the Site of ``url``: gives the URLs its sitemaps list and its pages link to that the rules take.

        Each URL is given once, without its content, with how and where it was found first. When its time or its
        limit ends the Map, it gives the URLs found by then, and the answer's ``data.ended`` says which. A start page
        the site refused raises ``BlockedError``, unless the Site's sitemaps gave a URL; unless the Map ignores
        robots.txt, a robots.txt of the start URL's origin that cannot be read raises ``NavigationFailedError``, its
        reason ``ROBOTS_TXT_UNREACHABLE``, and a Map whose time ends while that robots.txt is still being read gives
        no URLs, ``data.ended`` ``"timeout"``.

        Args:
            url: The URL to start from, ``http`` or ``https``, which sets the Site the Map keeps to.
            **options: The Map's options (``MapOptions``); each left out is the Engine's default.

        Raises:
            EngineError: The Map's error, of the class for its type, such as ``BlockedError``.
            EngineConnectionError: The Engine could not be reached or did not answer in time, or the connection
                ended or broke, as httpx's transport errors say.
            UnexpectedResponseError: The Engine's answer is not in the contract's shape, or its body does not
                decode as its encoding says.
            pydantic.ValidationError: ``url`` or an option is not of its type, or an option is not one the Map
                takes.
        """
        return await self._send(_map(url, options))

    async def submit_batch(self, urls: list[str] | tuple[str, ...], **options: Unpack[PageOptions]) -> BatchResponse:
        """Submits a Batch of up to 10,000 pages as a job, each with the same options, and gives it at once.

        Args:
            urls: The pages' URLs, ``http`` or ``https``.
            **options: The options of each page's Fetch (``PageOptions``); each left out is the Engine's default.

        Raises:
            EngineError: The submission's error, of the class for its type.
            EngineConnectionError: The Engine could not be reached or did not answer in time, or the connection
                ended or broke, as httpx's transport errors say.
            UnexpectedResponseError: The Engine's answer is not in the contract's shape, or its body does not
                decode as its encoding says.
            pydantic.ValidationError: A URL or an option is not of its type, or an option is not one a Batch takes.
            TypeError: ``urls`` is one string, or neither a list nor a tuple.
        """
        return await self._send(_submit_batch(urls, options))

    async def submit_crawl(self, url: str, **options: Unpack[CrawlOptions]) -> CrawlResponse:
        """Submits a Crawl of the Site of ``url`` as a job, and gives it at once, its start URL's page alone.

        The Crawl fetches the start URL's page, then the pages it links to that its rules take, and theirs in turn,
        each page once, until it has ``limit`` pages. It is read, followed and cancelled by its id as a Batch is:
        ``get_job``, ``get_job_pages``, ``job_pages``, ``job_events`` and ``cancel_job`` take a job of any
        kind, and give a Crawl as one.

        Args:
            url: The URL to start from, ``http`` or ``https``, which sets the Site the Crawl keeps to. A redirect to
                another Site, of this URL or of the page a redirect within its Site led to, ends the Crawl at that
                page, its target never requested: the page is skipped, ``outOfScope``, or ``tooLong`` for a target
                past the longest URL taken that is an ``http`` or ``https`` URL with no user name or password, or, as
                any page, ``failed`` when its result would pass the bytes the job keeps. To crawl that other Site,
                start a Crawl at the page's ``redirected_to`` when it gives one.
            **options: The Crawl's options (``CrawlOptions``): its rules, its limit, and each page's options; each
                left out is the Engine's default.

        Raises:
            EngineError: The submission's error, of the class for its type, as ``InvalidRequestError`` for rules
                that cannot be followed.
            EngineConnectionError: The Engine could not be reached or did not answer in time, or the connection
                ended or broke, as httpx's transport errors say.
            UnexpectedResponseError: The Engine's answer is not in the contract's shape, or its body does not
                decode as its encoding says.
            pydantic.ValidationError: ``url`` or an option is not of its type, or an option is not one a Crawl takes.
        """
        return await self._send(_submit_crawl(url, options))

    async def get_job(self, job_id: str) -> JobResponse:
        """The job of that id, of any kind, as it stands: a ``Batch`` or a ``Crawl``, with how many pages are where.

        A job of a kind this package does not know, as from a newer Engine, is an ``UnknownJob``, with all it held.

        Args:
            job_id: The job's id.

        Raises:
            NotFoundError: The Engine has no job of that id.
            EngineError: Another error the Engine answers with, of the class for its type, as ``UnauthorizedError``.
            EngineConnectionError: The Engine could not be reached or did not answer in time, or the connection
                ended or broke, as httpx's transport errors say.
            UnexpectedResponseError: The Engine's answer is not in the contract's shape, or its body does not
                decode as its encoding says.
            TypeError: ``job_id`` is not a string.
            ValueError: ``job_id`` is empty, ``.`` or ``..``, or holds half of a character.
        """
        return await self._send(_get_job(job_id))

    async def cancel_job(self, job_id: str) -> JobResponse:
        """Cancels the job of that id, of any kind, and gives it as it then stands, as ``get_job`` reads it.

        Args:
            job_id: The job's id.

        Raises:
            NotFoundError: The Engine has no job of that id.
            EngineError: Another error the Engine answers with, of the class for its type, as ``UnauthorizedError``.
            EngineConnectionError: The Engine could not be reached or did not answer in time, or the connection
                ended or broke, as httpx's transport errors say.
            UnexpectedResponseError: The Engine's answer is not in the contract's shape, or its body does not
                decode as its encoding says.
            TypeError: ``job_id`` is not a string.
            ValueError: ``job_id`` is empty, ``.`` or ``..``, or holds half of a character.
        """
        return await self._send(_cancel_job(job_id))

    async def get_job_pages(self, job_id: str, *, cursor: str | None = None) -> JobPartResponse:
        """A part of a job's pages, each with its result or error once it has ended: a ``BatchPart`` or a ``CrawlPart``.

        A Batch's pages come in the order of its URLs, and a Crawl's in the order it added them, each with its depth
        and what the Crawl did with its links; a Crawl that is still running may add pages after the last part's.

        A part holds up to ten pages, fewer when they are large, and while
        pages follow it, ``next``, the cursor to the part after it. A page
        that had not ended when its part was read may have ended since: a
        caller that wants every page's outcome reads the parts again once the
        job has ended, or follows its events.

        A part of the pages of a job of a kind this package does not know, as
        from a newer Engine, is an ``UnknownPart``: its pages and its cursor
        read as a Batch's are, and all it held, each page's own fields among
        it, its ``payload``.

        Args:
            job_id: The job's id.
            cursor: A part's ``next``, as it was given, to read the part after that part; ``None`` for the first.

        Raises:
            NotFoundError: The Engine has no job of that id.
            InvalidRequestError: The Engine refuses the cursor it is sent, as one no part of this job gave.
            EngineError: Another error the Engine answers with, of the class for its type, as ``UnauthorizedError``.
            EngineConnectionError: The Engine could not be reached or did not answer in time, or the connection
                ended or broke, as httpx's transport errors say.
            UnexpectedResponseError: The Engine's answer is not in the contract's shape, or its body does not
                decode as its encoding says.
            TypeError: ``job_id`` is not a string, or ``cursor`` is neither a string nor ``None``.
            ValueError: ``job_id`` is empty, ``.`` or ``..``, or holds half of a character, or ``cursor`` is empty.
        """
        return await self._send(_get_job_pages(job_id, cursor))

    async def job_pages(self, job_id: str) -> AsyncGenerator[BatchPage | CrawlPage, None]:
        """Each of a job's pages, of any kind, in the order its parts give them, read a part at a time as asked for.

        An async generator, read with ``async for``.

        Each part is read whole as its first page is asked for, as
        ``get_job_pages`` reads it, and let go before the next is read, so
        that one part at most is held. No answer stays open between parts, so
        a caller that stops early has nothing to close, unlike ``job_events``.
        A job of a kind this package does not know gives each page as its
        part's ``UnknownPart`` reads it, as a Batch's page.

        Args:
            job_id: The job's id.

        Yields:
            Each page, as it stood when its part was read.

        Raises:
            NotFoundError: The Engine has no job of that id.
            EngineError: Another error the Engine answers with, of the class for its type, as ``UnauthorizedError``.
            EngineConnectionError: The Engine could not be reached or did not answer in time, or the connection
                ended or broke, as httpx's transport errors say.
            UnexpectedResponseError: The Engine's answer is not in the contract's shape, or its body does not
                decode as its encoding says.
            TypeError: ``job_id`` is not a string.
            ValueError: ``job_id`` is empty, ``.`` or ``..``, or holds half of a character.
        """
        cursor: str | None = None
        while True:
            part = (await self.get_job_pages(job_id, cursor=cursor)).data
            # Only the pages not yet given are kept: neither the part nor a page given stays while the next is read.
            cursor, pages = part.next, part.pages[::-1]
            del part
            while pages:
                yield pages.pop()
            if cursor is None:
                return

    async def job_events(self, job_id: str, *, after: int | None = None) -> AsyncGenerator[JobEventResponse, None]:
        """A job's progress, a Batch's or a Crawl's: the events recorded, then each as it happens, until it ends.

        An async generator, read with ``async for``. The request is sent as
        the first event is asked for. The connection closes before the
        job's end is given; a caller that stops reading before then
        closes the generator, with ``aclose()`` or
        ``contextlib.aclosing``, so that the connection closes at once.

        Args:
            job_id: The job's id.
            after: The ``sequence`` of the last event already seen, to follow on from it.

        Yields:
            Each event, the last the job's end, a Batch's ``batchEnded`` or
            the ``jobEnded`` of any other kind, which ends the follow. A
            ``failed`` event raises the Engine's error, and a stream that
            closes with neither was cut, and raises ``EngineConnectionError``.
            A follow on from an ended job's end, or from past it, gives that
            event alone.

        Raises:
            NotFoundError: The Engine has no job of that id.
            InvalidRequestError: ``after``, as sent, is below 0 or past 2^53 - 1, which the Engine takes as no
                event's id.
            EngineError: The error that ended the events, or another the Engine answers with, of the class for its type.
            EngineConnectionError: The Engine could not be reached or did not answer in time, or the connection
                ended or broke, as for the other methods; or the events ended before the job's end, a
                ``batchEnded`` or a ``jobEnded``, or a ``failed`` event came, and then its message says where to
                follow on from, once an event has come or when ``after`` is given.
            UnexpectedResponseError: The Engine's answer is not of server-sent events' content type, or it, or an
                event, is not in the contract's shape, or its body does not decode as its encoding says.
            TypeError: ``job_id`` is not a string, or ``after`` is neither an int nor ``None``, or is a ``bool``.
            ValueError: ``job_id`` is empty, ``.`` or ``..``, or holds half of a character.
        """
        events = _Events(after)
        answered = False
        try:
            request = self._engine.events_request(self._http, job_id, events.cursor)
            response = await self._http.send(request, stream=True)
            try:
                if not response.is_success:
                    raise _error(response.status_code, await response.aread())
                _check_events(response)
                answered = True
                events.status = response.status_code
                async for chunk in response.aiter_bytes():
                    for step in events.feed(chunk):
                        yield step
                    if events.ended is not None:
                        break
            except httpx.DecodingError as error:
                raise _undecodable(error, response.status_code) from error
            finally:
                # The client's own close, which fails with httpx's error only through a caller's transport, and with the
                # socket's own through any, takes nothing from what came before it, whatever Exception it fails with: a
                # job's end read, an error on its way out, or a caller's own close. A stream that ran out is closed by
                # httpx as it does, in the loop: a failure there with httpx's error is a cut stream's, and one with the
                # socket's own error reaches the caller as it is, as each client's docstring says.
                with contextlib.suppress(Exception):
                    await response.aclose()
        except httpx.DecodingError as error:
            raise _undecodable(error) from error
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
            UnexpectedResponseError: The Engine's answer is not in the contract's shape, or its body does not
                decode as its encoding says.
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
            UnexpectedResponseError: The Engine's answer is not in the contract's shape, or its body does not
                decode as its encoding says.
            TypeError: ``site`` is not a string.
            ValueError: ``site`` is empty, longer than 253 bytes, ``.`` or ``..``, or holds half of a character.
        """
        return await self._send(_reset_playbook(site))
