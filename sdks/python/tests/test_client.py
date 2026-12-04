# SPDX-License-Identifier: MIT
"""``Xrio``, the client that waits for each answer, against a real Engine."""

import base64
import logging
import re
import sys
import time
from collections.abc import Iterator
from contextlib import closing
from datetime import datetime
from pathlib import Path
from typing import Annotated, Literal

import httpx
import pytest
from conftest import PINNED_SITE, Engine, Site, batch_of
from pydantic import Field, ValidationError

from xrio import (
    BatchEndedEvent,
    BatchPage,
    BatchPageCounts,
    BlockedError,
    EndedPage,
    EngineConnectionError,
    FailedPage,
    ForbiddenTargetError,
    InvalidRequestError,
    NavigationFailedError,
    NotFoundError,
    PageEndedEvent,
    PendingPage,
    PersonaRequest,
    PlaybookModes,
    RetryRules,
    ScreenshotRequest,
    ScriptAction,
    SelectorCondition,
    SucceededPage,
    UnauthorizedError,
    Xrio,
    error_from,
)
from xrio._key_file import FILE_NAME
from xrio._models import _LAST_SEQUENCE, RequestMeta, _Result
from xrio._server_events import ServerEventReader

# A port on this machine where nothing listens.
NOWHERE = "http://127.0.0.1:2/"

# One attempt, so that a page that fails fails at once.
ONCE = RetryRules(max_attempts=1)


@pytest.fixture
def client(engine: Engine) -> Iterator[Xrio]:
    with Xrio(engine.url, state_directory=engine.state_directory) as client:
        yield client


def test_answers_its_health_with_the_key_in_the_key_file(client: Xrio) -> None:
    health = client.health()
    assert health.data.status == "ok"
    assert health.meta.request_id


def test_reads_the_key_file_of_the_state_directory_xrio_state_directory_names(
    engine: Engine, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("XRIO_STATE_DIRECTORY", str(engine.state_directory))
    with Xrio(engine.url) as client:
        assert client.health().data.status == "ok"


def test_reaches_an_engine_on_this_machine_directly_whatever_proxy_the_environment_names(
    engine: Engine, monkeypatch: pytest.MonkeyPatch
) -> None:
    # A proxy that is not there: a request sent through it would fail, and carry the key to it.
    for variable in ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]:
        monkeypatch.setenv(variable, NOWHERE)
    for variable in ["NO_PROXY", "no_proxy"]:
        monkeypatch.delenv(variable, raising=False)
    with Xrio(engine.url, state_directory=engine.state_directory) as client:
        assert client.health().data.status == "ok"
    # At localhost too, whose key is given, since a name is not known to be this machine.
    at_localhost = engine.url.replace("127.0.0.1", "localhost")
    with Xrio(at_localhost, api_key=engine.key) as client:
        assert client.health().data.status == "ok"


def test_takes_a_key_given_without_reading_a_key_file(engine: Engine, tmp_path: Path) -> None:
    # tmp_path holds no key file: the key given is the one sent.
    with Xrio(engine.url, api_key=engine.key, state_directory=tmp_path) as client:
        assert client.health().data.status == "ok"


def test_a_key_the_engine_issues_is_one_the_client_sends(engine: Engine) -> None:
    # The Engine made its key file's key itself, with the contract's own maker. The fixture reads it with read_key,
    # which holds it to the one form, so this reads it as the file holds it and gives it to the client: it sends it,
    # and the Engine takes it.
    issued = (engine.state_directory / FILE_NAME).read_text().strip()
    with Xrio(engine.url, api_key=issued) as client:
        assert client.health().data.status == "ok"


def test_a_wrong_key_is_unauthorized(engine: Engine) -> None:
    with Xrio(engine.url, api_key="A" * 43) as client, pytest.raises(UnauthorizedError) as raised:
        client.health()
    assert raised.value.status == 401
    assert raised.value.retryable is False


class _Lines(logging.Handler):
    """The lines logged while it is attached, at every level, kept here alone."""

    def __init__(self) -> None:
        super().__init__(logging.DEBUG)
        self.lines: list[str] = []

    def emit(self, record: logging.LogRecord) -> None:
        self.lines.append(self.format(record))


def test_never_writes_the_key_in_a_log_a_repr_or_an_error(engine: Engine, site: Site) -> None:
    # Every logger at DEBUG, through the root logger, whose handlers are the test's own while it runs: so that what
    # any library logs is kept, and pytest's own handlers, whose report of a failure would show it, see none of it.
    # Each text is reported by its name alone, for the same reason.
    lines = _Lines()
    root = logging.getLogger()
    kept = (root.level, root.handlers[:])
    root.handlers[:] = [lines]
    root.setLevel(logging.DEBUG)
    try:
        with Xrio(engine.url, state_directory=engine.state_directory) as client:
            client.health()
            with pytest.raises(InvalidRequestError) as raised:
                client.fetch(site.url("/article/keys"), timeout_ms=10)
            shown = {
                "the client's repr": repr(client),
                "the error's message": str(raised.value),
                "the error's repr": repr(raised.value),
                "the error's details": str(raised.value.details),
                "the log": "\n".join(lines.lines),
            }
    finally:
        root.setLevel(kept[0])
        root.handlers[:] = kept[1]
    assert any("httpcore" in line for line in lines.lines), "httpcore logged nothing at DEBUG: the log was not checked"
    holding_the_key = [name for name, text in shown.items() if engine.key in text]
    assert holding_the_key == []


def test_fetches_a_page_in_http_mode(client: Xrio, site: Site) -> None:
    url = site.url("/article/rivers")
    page = client.fetch(url, mode="http", formats=["markdown", "links", "metadata"])
    assert "This page is about rivers" in (page.data.markdown or "")
    assert page.data.metadata is not None
    assert page.data.metadata.title == "About rivers"
    assert site.url("/article/rivers-more") in (page.data.links or [])
    assert page.data.url == url
    assert (page.meta.mode, page.meta.verdict, page.meta.status, page.meta.cached) == ("http", "ok", 200, False)
    assert page.meta.request_id


def test_fetches_a_page_in_a_browser_with_its_wait_its_script_and_its_screenshot(client: Xrio, site: Site) -> None:
    page = client.fetch(
        site.url("/article/lakes"),
        formats=["text"],
        wait_for=SelectorCondition(selector="h1"),
        actions=[ScriptAction(code="return document.title")],
        screenshot=ScreenshotRequest(),
    )
    assert page.meta.mode == "headless"
    assert "This page is about lakes" in (page.data.text or "")
    assert [(script.index, script.value) for script in page.data.scripts or []] == [(0, "About lakes")]
    assert page.data.screenshot is not None
    assert page.data.screenshot.media_type == "image/png"
    assert base64.b64decode(page.data.screenshot.data).startswith(b"\x89PNG")


def test_a_request_the_engine_refuses_is_invalid_request(client: Xrio, site: Site) -> None:
    with pytest.raises(InvalidRequestError) as raised:
        client.fetch(site.url("/article/limits"), timeout_ms=10)
    assert (raised.value.type, raised.value.status, raised.value.retryable) == ("invalid_request", 400, False)
    assert raised.value.request_id
    assert raised.value.meta is None


MACOS_ON_LINUX = (
    "a macOS Persona would be an Apple silicon Mac's, whose processor is arm64, and a Session presents only "
    "devices of its machine's processor architecture, which its pages can tell; Xrio Browser for Linux is built "
    "for x64 alone, so Sessions on Linux present no macOS"
)
"""Why an Engine on Linux refuses a macOS Session, written out, so that the test holds the words a caller reads."""


@pytest.mark.skipif(sys.platform != "linux", reason="an Engine on Linux alone refuses macOS for this reason")
def test_a_macos_session_on_linux_is_refused_with_why(client: Xrio, site: Site) -> None:
    with pytest.raises(InvalidRequestError) as raised:
        client.fetch(site.url("/article/macos"), persona=PersonaRequest(os="macos"))
    assert (raised.value.status, raised.value.message) == (400, f"Cannot present macos: {MACOS_ON_LINUX}")


@pytest.mark.parametrize(
    "timeout_ms", [10**400, -(10**400), -31_000], ids=["too long for a float", "negative", "below"]
)
def test_a_time_out_of_any_size_is_sent_as_it_is_and_the_engine_refuses_it(
    client: Xrio, site: Site, timeout_ms: int
) -> None:
    # Held to the contract's bounds for the client's own wait alone: a value cut down there would have been fetched.
    with pytest.raises(InvalidRequestError):
        client.fetch(site.url("/article/bounds"), timeout_ms=timeout_ms)


def test_an_option_the_fetch_does_not_take_is_refused_before_it_is_sent(client: Xrio, site: Site) -> None:
    with pytest.raises(ValidationError, match="timeout"):
        client.fetch(site.url("/article/options"), timeout=5)  # type: ignore[call-arg]


def test_a_private_address_the_engine_may_not_fetch_is_a_forbidden_target(client: Xrio) -> None:
    with pytest.raises(ForbiddenTargetError) as raised:
        client.fetch("http://10.255.255.1/")
    assert raised.value.status == 403
    assert raised.value.details["url"] == "http://10.255.255.1/"


def test_a_page_that_cannot_be_loaded_failed_its_navigation_and_says_how_its_fetch_ran(client: Xrio) -> None:
    with pytest.raises(NavigationFailedError) as raised:
        client.fetch(NOWHERE, mode="http", retry_rules=ONCE)
    assert (raised.value.status, raised.value.retryable) == (502, True)
    assert raised.value.details["reason"]
    assert raised.value.meta is not None
    assert (raised.value.meta.mode, raised.value.meta.attempts) == ("http", 1)


def test_a_page_the_site_refuses_is_blocked_with_its_page_when_asked_for(client: Xrio, site: Site) -> None:
    with pytest.raises(BlockedError) as raised:
        client.fetch(site.url("/refused"), mode="http", retry_rules=ONCE, blocked_page=True)
    assert (raised.value.status, raised.value.retryable) == (502, True)
    assert (raised.value.details["verdict"], raised.value.details["status"]) == ("blocked", 403)
    assert "Access denied" in raised.value.details["page"]["markdown"]


def test_fetches_several_urls_with_each_ones_content_or_error(client: Xrio, site: Site) -> None:
    answer = client.fetch_urls([site.url("/article/seas"), NOWHERE], mode="http", retry_rules=ONCE)
    succeeded, failed = answer.data.pages
    assert isinstance(succeeded, SucceededPage)
    assert "This page is about seas" in (succeeded.data.markdown or "")
    assert isinstance(failed, FailedPage)
    assert failed.url == NOWHERE
    assert isinstance(error_from(failed.error, meta=failed.meta), NavigationFailedError)
    assert answer.meta.request_id


def test_follows_a_batch_from_its_submission_to_its_end(client: Xrio, site: Site) -> None:
    urls = [site.url("/article/hills"), site.url("/article/valleys")]
    submitted = client.submit_batch(urls, mode="http")
    assert submitted.data.status == "running"
    assert submitted.data.pages.total == 2
    events = [event.data for event in client.job_events(submitted.data.id)]
    ended = [event for event in events if isinstance(event, PageEndedEvent)]
    assert sorted(event.position for event in ended) == [0, 1]
    assert all(isinstance(event.page, SucceededPage) for event in ended)
    assert isinstance(events[-1], BatchEndedEvent)
    assert events[-1].status == "completed"
    assert [event.sequence for event in events] == sorted(event.sequence for event in events)
    batch = batch_of(client.get_job(submitted.data.id))
    assert (batch.status, batch.pages.succeeded, batch.pages.total) == ("completed", 2, 2)
    assert batch.ended_at is not None

    # Followed again after its first event, it gives those after it alone; and followed on from its batchEnded, or
    # from past it, that event alone, which the Engine gives again under its own id.
    later = [event.data for event in client.job_events(submitted.data.id, after=events[0].sequence)]
    assert later == events[1:]
    for after in [events[-1].sequence, events[-1].sequence + 5]:
        again = [event.data for event in client.job_events(submitted.data.id, after=after)]
        assert again == [events[-1]]


def test_reads_a_batchs_pages_a_part_at_a_time_in_the_order_of_its_urls(client: Xrio, site: Site) -> None:
    urls = [site.url(f"/article/part-{number}") for number in range(12)]
    submitted = client.submit_batch(urls, mode="http")
    for _ in client.job_events(submitted.data.id):
        pass
    # Twelve small pages are two parts: ten, and the two after the cursor the first gives.
    first = client.get_job_pages(submitted.data.id)
    assert len(first.data.pages) == 10
    assert first.data.next is not None
    assert first.meta.request_id
    second = client.get_job_pages(submitted.data.id, cursor=first.data.next).data
    assert (len(second.pages), second.next) == (2, None)
    pages = list(client.job_pages(submitted.data.id))
    assert pages == [*first.data.pages, *second.pages]
    assert [page.url for page in pages] == urls
    assert all(isinstance(page, SucceededPage) and page.data.markdown for page in pages)
    # A cursor is taken only from a part of this Batch.
    other = client.submit_batch([site.url("/article/other")], mode="http")
    with pytest.raises(InvalidRequestError):
        client.get_job_pages(other.data.id, cursor=first.data.next)
    # Followed to its end, so that no attempt of it is left to teach the Site's Playbook in a later test.
    assert isinstance(list(client.job_events(other.data.id))[-1].data, BatchEndedEvent)
    # And one the Engine did not write is sent as given, which it refuses.
    with pytest.raises(InvalidRequestError):
        client.get_job_pages(submitted.data.id, cursor="not a cursor")


def test_a_batchs_events_close_their_connection_before_they_give_its_end(engine: Engine, site: Site) -> None:
    # One connection, and no wait for it: a request can be sent only once the events have let theirs go.
    http = httpx.Client(limits=httpx.Limits(max_connections=1), timeout=httpx.Timeout(30.0, pool=1.0))
    with http, Xrio(engine.url, state_directory=engine.state_directory, http_client=http) as client:
        submitted = client.submit_batch([site.url("/article/tides")], mode="http")
        events = client.job_events(submitted.data.id)
        while not isinstance(next(events).data, BatchEndedEvent):
            pass
        # The generator has not been asked past its end, yet its connection is free.
        assert batch_of(client.get_job(submitted.data.id)).status == "completed"
        events.close()

        # Closed before its end, after the quick page's event and with the slow page still to come, as a caller that
        # stops reading closes it, it lets its connection go too.
        slow = client.submit_batch([site.url("/article/shores"), site.url("/slow")], mode="http")
        with closing(client.job_events(slow.data.id)) as early:
            for _ in early:
                break
        assert batch_of(client.cancel_job(slow.data.id)).status == "cancelled"


def test_cancels_a_batch_and_its_events_end_with_it(client: Xrio, site: Site) -> None:
    submitted = client.submit_batch([site.url("/slow"), site.url("/slow")], mode="http")
    cancelled = batch_of(client.cancel_job(submitted.data.id))
    assert cancelled.status == "cancelled"
    events = [event.data for event in client.job_events(submitted.data.id)]
    assert isinstance(events[-1], BatchEndedEvent)
    assert events[-1].status == "cancelled"
    # Its pages, stopped before they ended, are read with their URLs alone.
    pages = list(client.job_pages(submitted.data.id))
    assert [(type(page), page.status) for page in pages] == [(PendingPage, "cancelled")] * 2


# How this client read a Batch's answers before jobs had kinds, at d12fb464, written out field for field, so that a
# later change to its models or to the contract leaves these as they were. Each reads what the test's answers hold, a
# Batch, its pages, its pageEnded with a page's result and its batchEnded, at least as strictly as that client did,
# which is enough to show that a Batch's answers still read; and each ignores a field it does not know, as that
# client's models did.


class _BatchBefore(_Result):
    """A Batch, which names no kind, its status any text, as that client read it openly."""

    id: str
    status: str
    submitted_at: datetime
    ended_at: datetime | None = None
    expires_at: datetime | None = None
    pages: BatchPageCounts


class _BatchResponseBefore(_Result):
    data: _BatchBefore
    meta: RequestMeta


class _BatchPartBefore(_Result):
    """A part of a Batch's pages, which names no kind, each page as ``BatchPage``, unchanged here, reads it."""

    pages: list[BatchPage]
    next: str | None = None


class _BatchPartResponseBefore(_Result):
    data: _BatchPartBefore
    meta: RequestMeta


# An event's sequence, with the bounds this package's models give it, as that client's did.
_Sequence = Annotated[int, Field(ge=0, le=_LAST_SEQUENCE)]


class _BatchEndedBefore(_Result):
    """A Batch's ``batchEnded``, with its status, which that client required."""

    type: Literal["batchEnded"]
    sequence: _Sequence
    status: Literal["completed", "cancelled"]


class _PageEndedBefore(_Result):
    """A Batch's ``pageEnded``, its page as ``EndedPage``, unchanged here, reads it, which that client required."""

    type: Literal["pageEnded"]
    sequence: _Sequence
    position: int
    page: EndedPage


class _EventResponseBefore(_Result):
    data: Annotated[_PageEndedBefore | _BatchEndedBefore, Field(discriminator="type")]
    meta: RequestMeta


def _events_before(stream: bytes) -> list[_PageEndedBefore | _BatchEndedBefore]:
    """The events of a job's stream as the client before jobs had kinds read it.

    Read by the SDK's own read path, as the change that gave jobs kinds left it: its reader of the format,
    ``ServerEventReader``, as the client reads a follow; each event's data then read by ``_EventResponseBefore``, with
    the bounds the SDK's models give its fields, its own id its sequence and its name its type, which that client
    refused otherwise, as a follower that sends the id back would miss events or see them twice. That client read a
    follow's body whatever its content type, so this does too.
    """
    events = ServerEventReader().feed(stream)
    ended = [_EventResponseBefore.model_validate_json(event.data).data for event in events]
    assert [(event.own_id, event.event) for event in events] == [(str(each.sequence), each.type) for each in ended]
    return ended


_ENDED_DATA = '{"data":{"type":"batchEnded","sequence":1,"status":"cancelled"},"meta":{"requestId":"r"}}'
_ENDED_FRAME = f"id: 1\nevent: batchEnded\ndata: {_ENDED_DATA}\n"


def test_the_client_before_jobs_had_kinds_reads_a_frame_a_blank_line_ends_and_none_no_blank_line_ends() -> None:
    read = _events_before(f": open\n\n{_ENDED_FRAME}\n".encode())
    assert [(each.type, each.sequence, isinstance(each, _BatchEndedBefore) and each.status) for each in read] == [
        ("batchEnded", 1, "cancelled")
    ]
    assert _events_before(f": open\n\n{_ENDED_FRAME}".encode()) == []


def test_the_client_before_jobs_had_kinds_refuses_a_frame_with_its_data_line_twice() -> None:
    # The reader joins an event's data lines into one text, which holds two JSON documents.
    with pytest.raises(ValidationError):
        _events_before(f": open\n\n{_ENDED_FRAME}data: {_ENDED_DATA}\n\n".encode())


def test_the_client_before_jobs_had_kinds_refuses_an_event_whose_sequence_and_id_are_below_0() -> None:
    data = '{"data":{"type":"batchEnded","sequence":-1,"status":"cancelled"},"meta":{"requestId":"r"}}'
    with pytest.raises(ValidationError):
        _events_before(f"id: -1\nevent: batchEnded\ndata: {data}\n\n".encode())


def test_gives_a_batchs_answers_on_its_submission_and_every_job_route_as_the_client_before_jobs_had_kinds_read_them(
    engine: Engine, site: Site
) -> None:
    headers = {"authorization": f"Bearer {engine.key}"}
    with httpx.Client(base_url=engine.url, headers=headers, timeout=30.0) as http:
        submitted = http.post("/v1/batch", json={"urls": [site.url("/slow"), site.url("/slow")], "mode": "http"})
        batch_id = _BatchResponseBefore.model_validate_json(submitted.content).data.id
        answers = [submitted, http.get(f"/v1/jobs/{batch_id}"), http.delete(f"/v1/jobs/{batch_id}")]
        part = http.get(f"/v1/jobs/{batch_id}/pages")
        stream = http.get(f"/v1/jobs/{batch_id}/events")
    read = [_BatchResponseBefore.model_validate_json(answer.content).data for answer in answers]
    assert [each.id for each in read] == [batch_id] * 3
    assert read[-1].status == "cancelled"
    # The answers name the kind, which only a client that knows kinds reads.
    assert {answer.json()["data"]["kind"] for answer in [*answers, part]} == {"batch"}
    pages = _BatchPartResponseBefore.model_validate_json(part.content).data.pages
    assert [page.status for page in pages] == ["cancelled", "cancelled"]
    ended = _events_before(stream.content)
    assert [(each.type, each.sequence, isinstance(each, _BatchEndedBefore) and each.status) for each in ended] == [
        ("batchEnded", 1, "cancelled")
    ]


def test_the_client_before_jobs_had_kinds_refuses_a_page_ended_with_no_page() -> None:
    data = '{"data":{"type":"pageEnded","sequence":1,"position":0},"meta":{"requestId":"r"}}'
    with pytest.raises(ValidationError):
        _events_before(f"id: 1\nevent: pageEnded\ndata: {data}\n\n".encode())


def test_gives_a_batchs_ended_pages_in_its_part_and_its_stream_as_the_client_before_jobs_had_kinds_read_them(
    engine: Engine, site: Site
) -> None:
    urls = [site.url("/article/rivers"), site.url("/article/lakes")]
    headers = {"authorization": f"Bearer {engine.key}"}
    with httpx.Client(base_url=engine.url, headers=headers, timeout=60.0) as http:
        submitted = http.post("/v1/batch", json={"urls": urls, "mode": "http"})
        batch_id = _BatchResponseBefore.model_validate_json(submitted.content).data.id
        # Followed to its end, which a stream of a Batch that ends gives last: each page's result comes before it.
        stream = http.get(f"/v1/jobs/{batch_id}/events")
        part = http.get(f"/v1/jobs/{batch_id}/pages")
    events = _events_before(stream.content)
    assert [each.type for each in events] == ["pageEnded", "pageEnded", "batchEnded"]
    results = {each.position: each.page for each in events if isinstance(each, _PageEndedBefore)}
    assert [(type(results[at]), results[at].url) for at in (0, 1)] == [(SucceededPage, url) for url in urls]
    assert all(isinstance(page, SucceededPage) and page.data.markdown for page in results.values())
    pages = _BatchPartResponseBefore.model_validate_json(part.content).data.pages
    assert [(type(page), page.url) for page in pages] == [(SucceededPage, url) for url in urls]


def test_a_batch_the_engine_does_not_have_is_not_found(client: Xrio) -> None:
    with pytest.raises(NotFoundError) as raised:
        client.get_job("no-such-batch")
    assert raised.value.status == 404
    with pytest.raises(NotFoundError):
        next(iter(client.job_events("no-such-batch")))
    with pytest.raises(NotFoundError):
        next(client.job_pages("no-such-batch"))


def test_an_engine_that_is_not_there_cannot_be_reached() -> None:
    with Xrio(NOWHERE, api_key="A" * 43) as client, pytest.raises(EngineConnectionError, match="could not be reached"):
        client.health()


def test_reads_what_a_site_taught_its_playbook_and_resets_it(client: Xrio, site: Site) -> None:
    # The session's Engine has fetched this Site before, so its attempts are forgotten first, and the one the Playbook
    # then holds is this Fetch's.
    client.reset_playbook("127.0.0.1")
    client.fetch(site.url("/article/playbooks"), mode="http", retry_rules=ONCE)
    # The Engine records an attempt as its Fetch answers, without waiting for it, so the read waits for it a while.
    deadline = time.monotonic() + 10
    learned = client.get_playbook("127.0.0.1")
    while learned.data.modes.http is None and time.monotonic() < deadline:
        time.sleep(0.1)
        learned = client.get_playbook("127.0.0.1")
    assert (learned.data.site, learned.data.pinned_mode) == ("127.0.0.1", None)
    # One attempt, in http alone; whether it counts as a success is the Engine's reading of how much the page shows.
    http = learned.data.modes.http
    assert http is not None
    assert (http.attempts, learned.data.modes.headless, learned.data.modes.headed) == (1, None, None)
    reset = client.reset_playbook("127.0.0.1")
    assert (reset.data.site, reset.data.forgotten) == ("127.0.0.1", 1)
    assert client.get_playbook("127.0.0.1").data.modes == PlaybookModes()
    assert client.reset_playbook("127.0.0.1").data.forgotten == 0


def test_reads_the_mode_a_site_is_pinned_to_and_a_reset_keeps_it(client: Xrio) -> None:
    assert client.reset_playbook(PINNED_SITE).data.forgotten == 0
    pinned = client.get_playbook(PINNED_SITE).data
    assert (pinned.site, pinned.pinned_mode, pinned.modes, pinned.checks) == (
        PINNED_SITE,
        "headed",
        PlaybookModes(),
        None,
    )


def test_a_host_inside_a_site_is_refused_naming_its_site(client: Xrio) -> None:
    for call in (client.get_playbook, client.reset_playbook):
        with pytest.raises(InvalidRequestError, match=f"its Site is {re.escape(PINNED_SITE)}$"):
            call(f"shop.{PINNED_SITE}")
        with pytest.raises(InvalidRequestError, match="is no host name"):
            call("not a host")
