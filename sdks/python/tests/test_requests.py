# SPDX-License-Identifier: MIT
"""What the clients refuse before they send anything, the errors they raise, and how they will reach an Engine.

None of it needs an Engine.
"""

import asyncio
import json
import pickle
from array import array
from pathlib import Path
from typing import Any, cast, get_args
from unittest import mock

import httpx
import pytest
from conftest import write_key
from pydantic import ValidationError

from xrio import (
    AsyncXrio,
    ErrorReport,
    ErrorType,
    FailureMeta,
    FetchOptions,
    KeyFileError,
    PageOptions,
    Xrio,
    error_from,
)
from xrio._client import _Engine

# Nothing listens there: each case is refused before anything is sent.
NOWHERE = "http://127.0.0.1:2"
KEY = "A" * 43


@pytest.mark.parametrize("client", [Xrio, AsyncXrio])
def test_refuses_a_key_that_is_not_a_string(client: type[Xrio | AsyncXrio]) -> None:
    # Bytes or a number would be written as other text: refused before anything is sent.
    for key in [KEY.encode(), 1]:
        with pytest.raises(TypeError, match=f"api_key takes a string, not {type(key).__name__}"):
            client(NOWHERE, api_key=key)  # type: ignore[arg-type]


@pytest.mark.parametrize("client", [Xrio, AsyncXrio])
@pytest.mark.parametrize("key", [f"{KEY}\n", f" {KEY}", f"{KEY}é", "", f"{KEY[:42]}B", KEY[:42], f"{KEY}A"])
def test_refuses_a_key_not_in_the_one_form_without_quoting_it(client: type[Xrio | AsyncXrio], key: str) -> None:
    # Every key an Engine takes has the one form: another is refused before anything is sent, naming the form.
    with pytest.raises(
        ValueError, match="not in the form of an Engine's key, which is 32 bytes in base64url"
    ) as raised:
        client(NOWHERE, api_key=key)
    assert KEY not in str(raised.value)
    assert not key.strip() or key.strip() not in str(raised.value)
    assert raised.value.__cause__ is None


def test_reads_the_key_file_when_no_key_is_given(tmp_path: Path) -> None:
    with pytest.raises(KeyFileError, match="does not exist"):
        Xrio(NOWHERE, state_directory=str(tmp_path))


@pytest.mark.parametrize(
    "options",
    [{"full_page": "false"}, {"timeout_ms": "5000"}, {"timeout_ms": 5000.0}, {"formats": "markdown"}],
)
def test_refuses_an_option_not_of_its_type_rather_than_change_it(options: dict[str, object]) -> None:
    with Xrio(NOWHERE, api_key=KEY) as client, pytest.raises(ValidationError):
        client.fetch("https://example.com/", **options)  # type: ignore[arg-type]


# Every option a request takes at its top level whose None is not sent as null: referer's None alone is, as a page
# reached from no page.
FETCH_OPTIONS = sorted(FetchOptions.__optional_keys__ - {"referer"})
BATCH_OPTIONS = sorted(PageOptions.__optional_keys__ - {"referer"})


def _nothing_sent(request: httpx.Request) -> httpx.Response:
    message = f"sent {request.method} {request.url.path}, where a refused option sends nothing"
    raise AssertionError(message)


@pytest.mark.parametrize("option", FETCH_OPTIONS)
def test_refuses_an_option_given_none_at_the_top_of_a_fetch_before_sending(option: str) -> None:
    # None is no such option's value, so it is refused, naming the option on a line of its own, rather than left
    # out, which would send the Engine's default for what the caller wrote: through each client, and nothing
    # reaches the stand-in.
    url, options, named = "https://example.com/", cast("dict[str, Any]", {option: None}), f"\n{option}\n"
    with (
        httpx.Client(transport=httpx.MockTransport(_nothing_sent)) as http,
        Xrio(NOWHERE, api_key=KEY, http_client=http) as client,
    ):
        with pytest.raises(ValidationError, match=named):
            client.fetch(url, **options)
        with pytest.raises(ValidationError, match=named):
            client.fetch_urls([url], **options)

    async def awaited() -> None:
        async with (
            httpx.AsyncClient(transport=httpx.MockTransport(_nothing_sent)) as http,
            AsyncXrio(NOWHERE, api_key=KEY, http_client=http) as client,
        ):
            with pytest.raises(ValidationError, match=named):
                await client.fetch(url, **options)
            with pytest.raises(ValidationError, match=named):
                await client.fetch_urls([url], **options)

    asyncio.run(awaited())


def _loaded(url: str) -> dict[str, object]:
    """A page's result at ``url``, as an Engine answers a Fetch that loaded it."""
    return {
        "data": {"url": url, "markdown": "# A page"},
        "meta": {
            "requestId": "r",
            "status": 200,
            "verdict": "ok",
            "mode": "http",
            "session": {"id": "s1", "os": "linux"},
            "cached": False,
            "attempts": 1,
            "timingsMs": {"total": 10},
            "cost": {"bytes": 10, "browserMs": 0},
        },
    }


def test_sends_a_maximum_age_only_where_the_caller_gives_one_so_the_engine_reads_live_by_default() -> None:
    # A Fetch with no maxAgeMs takes the Engine's own setting, which reads every page live unless set: so neither
    # client adds one of its own, while a caller's own, 0 included, is sent as given.
    sent: list[dict[str, object]] = []

    def answer(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        sent.append(body)
        if "urls" in body:
            pages = [{"url": url, "status": "succeeded", **_loaded(url)} for url in body["urls"]]
            return httpx.Response(200, json={"data": {"pages": pages}, "meta": {"requestId": "r"}})
        return httpx.Response(200, json=_loaded(body["url"]))

    url = "https://example.com/"
    with (
        httpx.Client(transport=httpx.MockTransport(answer)) as http,
        Xrio(NOWHERE, api_key=KEY, http_client=http) as client,
    ):
        client.fetch(url)
        client.fetch_urls([url])
        client.fetch(url, max_age_ms=0)

    async def awaited() -> None:
        async with (
            httpx.AsyncClient(transport=httpx.MockTransport(answer)) as http,
            AsyncXrio(NOWHERE, api_key=KEY, http_client=http) as client,
        ):
            await client.fetch(url)
            await client.fetch_urls([url])
            await client.fetch(url, max_age_ms=0)

    asyncio.run(awaited())
    assert [body.get("maxAgeMs") for body in sent] == [None, None, 0] * 2
    assert ["maxAgeMs" in body for body in sent] == [False, False, True] * 2


@pytest.mark.parametrize("option", BATCH_OPTIONS)
def test_refuses_an_option_given_none_at_the_top_of_a_batch_before_sending(option: str) -> None:
    urls, options, named = ["https://example.com/"], cast("dict[str, Any]", {option: None}), f"\n{option}\n"
    with (
        httpx.Client(transport=httpx.MockTransport(_nothing_sent)) as http,
        Xrio(NOWHERE, api_key=KEY, http_client=http) as client,
        pytest.raises(ValidationError, match=named),
    ):
        client.submit_batch(urls, **options)

    async def awaited() -> None:
        async with (
            httpx.AsyncClient(transport=httpx.MockTransport(_nothing_sent)) as http,
            AsyncXrio(NOWHERE, api_key=KEY, http_client=http) as client,
        ):
            with pytest.raises(ValidationError, match=named):
                await client.submit_batch(urls, **options)

    asyncio.run(awaited())


def test_refuses_a_search_on_google_before_sending_as_on_any_name_the_contract_does_not_list() -> None:
    # Through each client, naming backend in the same words for google as for any other name, and nothing reaches
    # the stand-in.
    def refusals(backend: str) -> list[str]:
        options = cast("dict[str, Any]", {"backend": backend})
        with (
            httpx.Client(transport=httpx.MockTransport(_nothing_sent)) as http,
            Xrio(NOWHERE, api_key=KEY, http_client=http) as client,
            pytest.raises(ValidationError, match="\nbackend\n") as refused,
        ):
            client.search("rivers", **options)

        async def awaited() -> ValidationError:
            async with (
                httpx.AsyncClient(transport=httpx.MockTransport(_nothing_sent)) as http,
                AsyncXrio(NOWHERE, api_key=KEY, http_client=http) as client,
            ):
                with pytest.raises(ValidationError, match="\nbackend\n") as refused_awaiting:
                    await client.search("rivers", **options)
                return refused_awaiting.value

        return [
            str(error.errors(include_url=False)).replace(backend, "<name>")
            for error in (refused.value, asyncio.run(awaited()))
        ]

    assert refusals("google") == refusals("altavista")


def test_refuses_one_url_given_as_the_list_of_several() -> None:
    with Xrio(NOWHERE, api_key=KEY) as client:
        with pytest.raises(TypeError, match="list of URLs"):
            client.fetch_urls("https://example.com/")  # type: ignore[arg-type]
        with pytest.raises(TypeError, match="list of URLs"):
            client.submit_batch("https://example.com/")  # type: ignore[arg-type]


async def _get_pages_with(cursor: object) -> None:
    async with AsyncXrio(NOWHERE, api_key=KEY) as client:
        await client.get_job_pages("b", cursor=cursor)  # type: ignore[arg-type]


async def _read_and_reset_playbook_of(site: object) -> None:
    async with AsyncXrio(NOWHERE, api_key=KEY) as client:
        for call in (client.get_playbook, client.reset_playbook):
            with pytest.raises(TypeError, match=f"site takes a string, not {type(site).__name__}"):
                await call(site)  # type: ignore[arg-type]


def test_refuses_what_would_be_sent_as_other_than_the_caller_wrote() -> None:
    # Iterated, a mapping gives its keys, and a buffer of bytes or a range numbers or, empty, no URL; bytes or a
    # number would be written as text; and an after of another type would fail at the Engine, naming the header, or
    # not at all: none is sent.
    urls = {"https://example.com/": "a page"}
    with Xrio(NOWHERE, api_key=KEY) as client:
        with pytest.raises(TypeError, match="urls takes a list of URLs, not dict"):
            client.fetch_urls(urls)  # type: ignore[arg-type]
        with pytest.raises(TypeError, match="urls takes a list of URLs, not dict"):
            client.submit_batch(urls)  # type: ignore[arg-type]
        for no_list in [b"", bytearray(b"https://example.com/"), memoryview(b""), array("B"), range(0)]:
            with pytest.raises(TypeError, match=f"urls takes a list of URLs, not {type(no_list).__name__}$"):
                client.fetch_urls(no_list)  # type: ignore[arg-type]
            with pytest.raises(TypeError, match=f"urls takes a list of URLs, not {type(no_list).__name__}$"):
                client.submit_batch(no_list)  # type: ignore[arg-type]
        for not_an_int in ["2", True]:
            with pytest.raises(
                TypeError, match=f"after takes an event's sequence, an int, not {type(not_an_int).__name__}$"
            ):
                next(client.job_events("b", after=not_an_int))  # type: ignore[arg-type]
        with pytest.raises(TypeError, match="job_id takes a string, not bytes"):
            client.get_job(b"b")  # type: ignore[arg-type]
        with pytest.raises(TypeError, match="job_id takes a string, not bytes"):
            client.get_job_pages(b"b")  # type: ignore[arg-type]
        for call in (client.get_playbook, client.reset_playbook):
            with pytest.raises(TypeError, match="site takes a string, not bytes"):
                call(b"example.com")  # type: ignore[arg-type]
        with pytest.raises(ValueError, match="cursor is empty"):
            client.get_job_pages("b", cursor="")
        # Its type is checked first, so that a value that only compares equal to the empty text is no cursor at all.
        with pytest.raises(TypeError, match=f"cursor takes a string, not {type(mock.ANY).__name__}"):
            client.get_job_pages("b", cursor=mock.ANY)
        with pytest.raises(TypeError, match="cursor takes a string, not int"):
            client.get_job_pages("b", cursor=1)  # type: ignore[arg-type]
    # The client that awaits refuses the same, before anything is sent.
    with pytest.raises(ValueError, match="cursor is empty"):
        asyncio.run(_get_pages_with(""))
    for not_text in [mock.ANY, 1]:
        with pytest.raises(TypeError, match=f"cursor takes a string, not {type(not_text).__name__}"):
            asyncio.run(_get_pages_with(not_text))
    asyncio.run(_read_and_reset_playbook_of(b"example.com"))


NOT_A_SITE_LENGTH = "A Site is a host name, such as example.com, of at most 253 bytes"
HALF = "is text that is well formed: this one holds half of a character"


@pytest.mark.parametrize(
    ("site", "refusal"),
    [
        ("", NOT_A_SITE_LENGTH),
        # 254 bytes in 127 characters: a Site's length is its bytes'.
        ("\u00e9" * 127, NOT_A_SITE_LENGTH),
        # A lone surrogate counts as the three bytes of the character that stands for it, as the contract counts it,
        # and the length is read first, so that these are refused for it rather than for their halves.
        ("\ud800" * 85, NOT_A_SITE_LENGTH),
        (".", r"^\. is no Site: no path can name it$"),
        ("..", r"^\.\. is no Site: no path can name it$"),
        ("example\ud800.com", f"^A Site {HALF}$"),
    ],
)
def test_refuses_a_site_no_request_can_name_before_sending_it(site: str, refusal: str) -> None:
    # As the Engine refuses it, or as no URL can carry it: nothing is sent, so nothing waits on the port nothing
    # listens on.
    with Xrio(NOWHERE, api_key=KEY) as client:
        for call in (client.get_playbook, client.reset_playbook):
            with pytest.raises(ValueError, match=refusal):
                call(site)

    async def awaited() -> None:
        async with AsyncXrio(NOWHERE, api_key=KEY) as client:
            for call in (client.get_playbook, client.reset_playbook):
                with pytest.raises(ValueError, match=refusal):
                    await call(site)

    asyncio.run(awaited())


@pytest.mark.parametrize(
    ("job_id", "refusal"),
    [
        ("", r"^job_id is empty: no path can name it$"),
        (".", r"^\. is no job's id: no path can name it$"),
        ("..", r"^\.\. is no job's id: no path can name it$"),
        ("b\udc00", f"^A job's id {HALF}$"),
    ],
)
def test_refuses_a_job_id_no_path_can_name_before_sending_it(job_id: str, refusal: str) -> None:
    # A URL reads . and .. as steps through its path, so that a request would go to another route.
    with Xrio(NOWHERE, api_key=KEY) as client:
        for call in (client.get_job, client.cancel_job, client.get_job_pages):
            with pytest.raises(ValueError, match=refusal):
                call(job_id)
        with pytest.raises(ValueError, match=refusal):
            next(client.job_pages(job_id))
        with pytest.raises(ValueError, match=refusal):
            next(client.job_events(job_id))

    async def awaited() -> None:
        async with AsyncXrio(NOWHERE, api_key=KEY) as client:
            for call in (client.get_job, client.cancel_job, client.get_job_pages):
                with pytest.raises(ValueError, match=refusal):
                    await call(job_id)
            with pytest.raises(ValueError, match=refusal):
                await anext(client.job_pages(job_id))
            with pytest.raises(ValueError, match=refusal):
                await anext(client.job_events(job_id))

    asyncio.run(awaited())


@pytest.mark.parametrize("client", [Xrio, AsyncXrio])
def test_reads_a_job_of_any_kind_by_names_of_no_kind(client: type[Xrio | AsyncXrio]) -> None:
    # A job's reads take a Batch or a Crawl, so none is named for a Batch, and no old name is kept beside them.
    for name in ("get_job", "cancel_job", "get_job_pages", "job_pages", "job_events", "submit_batch", "submit_crawl"):
        assert callable(getattr(client, name))
    for name in ("get_batch", "cancel_batch", "get_batch_pages", "batch_pages", "batch_events"):
        assert not hasattr(client, name)


HOLDS_WHAT_NONE_HAS = "this one holds a user name, a password, a query or a fragment, which no Engine's URL has"
"""The refusal of a ``base_url`` that holds a user name, a password, a query or a fragment, worded as the
TypeScript clients' is."""


@pytest.mark.parametrize(
    ("base_url", "problem"),
    [
        ("localhost:41231", "this one's scheme is not http or https"),
        ("127.0.0.1:41231", "this one has no scheme"),
        # A space before it, which urlsplit would strip and httpx, which each request is built with, does not.
        (" http://127.0.0.1:41231", "this one has no scheme"),
        ("ftp://alice:secret@127.0.0.1:41231", "this one's scheme is not http or https"),
        # A URL written without its scheme reads its user's name as one: it is not quoted either.
        ("alice:secret@engine.example.com", "this one's scheme is not http or https"),
        ("https:///engine", "this one names no host"),
        # httpx refuses a character that is not printable, a line break and a NUL among them, and a port it cannot
        # read; its refusal of a host it cannot encode quotes the host.
        ("http://127.0.0.1\n:41231", "this one does not read as a URL"),
        ("http://127.0.0.1/\x00", "this one does not read as a URL"),
        ("http://127.0.0.1:port", "this one does not read as a URL"),
        # A port httpx reads as a number, and the socket layer as another, 106767 being 41231 past 65536.
        ("http://127.0.0.1:106767", "this one's port is not between 1 and 65535"),
        # Port 0, xrio serve's own default, which httpcore reads as no port, and one below it, which httpx reads too.
        ("http://127.0.0.1:0", "this one's port is not between 1 and 65535"),
        ("http://127.0.0.1:-1", "this one's port is not between 1 and 65535"),
        ("http://alice:secret@exa\uff0fmple.com", "this one does not read as a URL"),
        # A label that starts with xn-- but does not decode, which idna refuses as httpx reads the host, quoting it.
        ("http://xn--ls8h.la:41231", "this one does not read as a URL"),
        # A name and a password, a name alone, and a password alone, which httpx would send as HTTP's Basic
        # credentials in place of the key.
        ("http://alice:secret@127.0.0.1:41231", HOLDS_WHAT_NONE_HAS),
        ("http://alice@127.0.0.1:41231", HOLDS_WHAT_NONE_HAS),
        ("http://:secret@127.0.0.1:41231", HOLDS_WHAT_NONE_HAS),
        # A query or a fragment, even an empty one, which httpx reads as none, would take every call's route.
        ("http://127.0.0.1:41231/?", HOLDS_WHAT_NONE_HAS),
        ("http://127.0.0.1:41231?ready=1", HOLDS_WHAT_NONE_HAS),
        ("http://127.0.0.1:41231/#", HOLDS_WHAT_NONE_HAS),
        ("http://127.0.0.1:41231#engine", HOLDS_WHAT_NONE_HAS),
    ],
)
@pytest.mark.parametrize("client", [Xrio, AsyncXrio])
@pytest.mark.parametrize("api_key", [KEY, None], ids=["a key given", "none"])
def test_refuses_a_base_url_that_is_no_engines_url_as_the_client_is_made(
    client: type[Xrio | AsyncXrio], api_key: str | None, base_url: str, problem: str
) -> None:
    # Named for what it is, before any key file is looked for, rather than as an Engine each call cannot reach; and
    # with nothing of the URL, which may hold a name and a password, in it or in an error it carries.
    pattern = (
        f"^base_url takes an Engine's http or https URL that names a host, such as http://127.0.0.1:41231: {problem}$"
    )
    with pytest.raises(ValueError, match=pattern) as raised:
        client(base_url, api_key=api_key)
    assert "secret" not in str(raised.value)
    assert "alice" not in str(raised.value)
    assert raised.value.__cause__ is None
    assert raised.value.__context__ is None


@pytest.mark.parametrize("error_type", get_args(ErrorType))
def test_each_engine_error_survives_pickle_as_a_process_pool_hands_it_back(error_type: ErrorType) -> None:
    report = ErrorReport(type=error_type, message="m", retryable=True, request_id="r", details={"a": 1})
    meta = FailureMeta.model_validate(
        {
            "mode": "http",
            "attempts": 1,
            "timingsMs": {"total": 1.5},
            "cost": {"bytes": 1, "browserMs": 0},
        }
    )
    error = error_from(report, status=502, meta=meta)
    again = pickle.loads(pickle.dumps(error))
    assert type(again) is type(error)
    assert (again.message, again.retryable, again.request_id, again.details, again.status, again.meta) == (
        "m",
        True,
        "r",
        {"a": 1},
        502,
        meta,
    )


def test_takes_no_proxy_from_the_environment_for_this_machine() -> None:
    # A key sent to this machine's Engine goes to no proxy, which would hold it, and could not reach this machine.
    for base_url in [
        "http://127.0.0.1:41231",
        "http://[::1]:41231",
        "http://localhost:41231",
        "http://LOCALHOST:41231",
        "http://localhost.:41231",
    ]:
        assert not _Engine(base_url, KEY, None).trusts_environment, base_url
    for base_url in ["https://engine.example.com", "http://localhost.example.com:41231", "http://0.0.0.0:41231"]:
        assert _Engine(base_url, KEY, None).trusts_environment, base_url


@pytest.mark.parametrize("client", [Xrio, AsyncXrio])
def test_reads_the_key_file_for_a_loopback_address_alone(client: type[Xrio | AsyncXrio], tmp_path: Path) -> None:
    # A key file there would hold this machine's Engine's key, which another Engine must never be sent.
    write_key(tmp_path, KEY)
    for base_url in ["https://engine.example.com", "http://localhost:41231", "http://0.0.0.0:41231"]:
        # Neither a name, localhost included, nor an address off loopback is known to be this machine.
        with pytest.raises(KeyFileError, match="not a loopback address: give its api_key"):
            client(base_url, state_directory=str(tmp_path))
    for loopback in ["http://127.0.0.1:41231", "http://127.0.0.2:41231", "http://[::1]:41231"]:
        made = client(loopback, state_directory=str(tmp_path))
        if isinstance(made, Xrio):
            made.close()
        else:
            asyncio.run(made.close())
    # Given its key, the same client is made, and closed.
    made = client("https://engine.example.com", api_key=KEY)
    if isinstance(made, Xrio):
        made.close()
    else:
        asyncio.run(made.close())
