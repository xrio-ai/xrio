# SPDX-License-Identifier: MIT
"""A client against a newer Engine: what it does not know is read, not refused, and what is malformed still fails.

An older Engine's answer that this client no longer knows is read the same
way. The Engine is a stand-in, httpx's ``MockTransport``, which answers in
the process as a server would, with one value of each kind this client
does not know, so that no socket is opened. Each case that reads an answer
runs through both clients; the last checks the unions they read with. What
the Engine gives on demand is tested against the real Engine.
"""

import asyncio
import json
from collections.abc import Awaitable, Callable
from typing import Any, get_args

import httpx
import pytest
from conftest import ENGINE, KEY, frame
from hypothesis import given
from hypothesis import strategies as st
from pydantic import Discriminator, ValidationError

from xrio import (
    AsyncXrio,
    BatchEndedEvent,
    BatchPage,
    BatchWaitingEvent,
    Crawl,
    CrawlEndedPage,
    CrawlPage,
    CrawlPageEndedEvent,
    CrawlPendingPage,
    CrawlResumedEvent,
    CrawlSkippedPage,
    CrawlWaitingEvent,
    EndedPage,
    EngineError,
    Job,
    JobEndedEvent,
    JobEvent,
    JobPart,
    MapFoundBy,
    MapUrl,
    PageEndedEvent,
    PendingPage,
    SucceededPage,
    UnexpectedResponseError,
    UnknownEvent,
    UnknownJob,
    UnknownPage,
    UnknownPart,
    Xrio,
    XrioError,
)

pytestmark = pytest.mark.anyio

Answer = Callable[[httpx.Request], httpx.Response]

META = {
    "requestId": "r",
    "status": 200,
    "verdict": "throttled",
    "mode": "remote",
    "session": {"id": "s", "os": "android", "region": "eu"},
    "cached": False,
    "attempts": 1,
    "timingsMs": {"total": 1.0},
    "cost": {"bytes": 1, "browserMs": 0},
    "carbonGrams": 0.1,
}
"""A result's meta from a newer Engine: a Verdict, a Mode and a system of its own, and fields this client lacks."""

BATCH = {
    "kind": "batch",
    "id": "b",
    "status": "paused",
    "submittedAt": "2026-11-27T08:00:00.000Z",
    "pages": {"total": 1, "queued": 1, "running": 0, "succeeded": 0, "failed": 0, "cancelled": 0, "paused": 0},
}
"""A Batch from a newer Engine, in a status of its own."""

SUCCEEDED = {"url": "https://example.com/a", "status": "succeeded", "data": {"url": "https://example.com/a"}}
"""A page of several that was fetched, but for its meta."""


def json_answer(status: int, body: object) -> Answer:
    return lambda _: httpx.Response(status, json=body)


def events(*steps: dict[str, Any]) -> Answer:
    written = "".join(frame(step) for step in steps)
    return lambda _: httpx.Response(200, headers={"content-type": "text/event-stream"}, content=written.encode())


async def both(
    answer: Answer, call: Callable[[Xrio], object], awaited: Callable[[AsyncXrio], Awaitable[object]]
) -> list[Any]:
    """What each client gives for the same answer, the one that waits and the one that awaits, or what it raises."""
    given: list[object] = []
    with (
        httpx.Client(transport=httpx.MockTransport(answer)) as http,
        Xrio(ENGINE, api_key=KEY, http_client=http) as client,
    ):
        try:
            given.append(call(client))
        except XrioError as error:
            given.append(error)
    async with (
        httpx.AsyncClient(transport=httpx.MockTransport(answer)) as async_http,
        AsyncXrio(ENGINE, api_key=KEY, http_client=async_http) as async_client,
    ):
        try:
            given.append(await awaited(async_client))
        except XrioError as error:
            given.append(error)
    return given


async def fetched(answer: Answer) -> list[Any]:
    async def awaited(client: AsyncXrio) -> object:
        return await client.fetch("https://example.com/")

    return await both(answer, lambda client: client.fetch("https://example.com/"), awaited)


async def fetched_urls(answer: Answer) -> list[Any]:
    urls = ["https://example.com/a", "https://example.com/b"]

    async def awaited(client: AsyncXrio) -> object:
        return await client.fetch_urls(urls)

    return await both(answer, lambda client: client.fetch_urls(urls), awaited)


async def searched(answer: Answer) -> list[Any]:
    async def awaited(client: AsyncXrio) -> object:
        return await client.search("rivers")

    return await both(answer, lambda client: client.search("rivers"), awaited)


async def mapped(answer: Answer) -> list[Any]:
    async def awaited(client: AsyncXrio) -> object:
        return await client.map("https://example.com/")

    return await both(answer, lambda client: client.map("https://example.com/"), awaited)


async def health(answer: Answer) -> list[Any]:
    async def awaited(client: AsyncXrio) -> object:
        return await client.health()

    return await both(answer, lambda client: client.health(), awaited)


async def batch(answer: Answer) -> list[Any]:
    async def awaited(client: AsyncXrio) -> object:
        return await client.get_job("b")

    return await both(answer, lambda client: client.get_job("b"), awaited)


async def cancelled(answer: Answer) -> list[Any]:
    async def awaited(client: AsyncXrio) -> object:
        return await client.cancel_job("b")

    return await both(answer, lambda client: client.cancel_job("b"), awaited)


async def followed(answer: Answer) -> list[Any]:
    async def awaited(client: AsyncXrio) -> object:
        return [step.data async for step in client.job_events("b")]

    return await both(answer, lambda client: [step.data for step in client.job_events("b")], awaited)


async def playbook(answer: Answer) -> list[Any]:
    async def awaited(client: AsyncXrio) -> object:
        return await client.get_playbook("example.com")

    return await both(answer, lambda client: client.get_playbook("example.com"), awaited)


async def playbook_reset(answer: Answer) -> list[Any]:
    async def awaited(client: AsyncXrio) -> object:
        return await client.reset_playbook("example.com")

    return await both(answer, lambda client: client.reset_playbook("example.com"), awaited)


async def parts_read(answer: Answer) -> list[Any]:
    async def awaited(client: AsyncXrio) -> object:
        return await client.get_job_pages("b")

    return await both(answer, lambda client: client.get_job_pages("b"), awaited)


async def pages_read(answer: Answer) -> list[Any]:
    async def awaited(client: AsyncXrio) -> object:
        return [page async for page in client.job_pages("b")]

    return await both(answer, lambda client: list(client.job_pages("b")), awaited)


async def test_reads_a_verdict_a_mode_and_a_system_it_does_not_know_as_their_text_and_ignores_new_fields() -> None:
    page = {"data": {"url": "https://example.com/", "markdown": "m", "summary": "new"}, "meta": META}
    for answer in await fetched(json_answer(200, page)):
        assert (answer.meta.verdict, answer.meta.mode, answer.meta.session.os) == ("throttled", "remote", "android")
        assert answer.data.markdown == "m"


async def test_reads_a_search_answered_by_a_backend_it_does_not_know_as_its_text_and_ignores_new_fields() -> None:
    result = {
        "position": 1,
        "url": "https://example.com/",
        "title": "Example",
        "rating": {"stars": 4},
        "sitelinks": [{"title": "About", "url": "https://example.com/about", "icon": "a.png"}],
    }
    page = {"status": 200, "verdict": "stale", "mode": "remote", "session": {"id": "s", "os": "android"}, "attempts": 1}
    answered = {
        "data": {
            "results": [result],
            "peopleAlsoAsk": [],
            "relatedSearches": ["more examples"],
            "knowledgePanel": {"title": "Example"},
        },
        "meta": {
            "requestId": "r",
            "backend": "newer-engine",
            "pages": [{**page, "region": "eu"}],
            "timingsMs": {"total": 1.0},
            "cost": {"bytes": 1, "browserMs": 0},
            "carbonGrams": 0.1,
        },
    }
    sent: list[tuple[str, str]] = []

    def answer_search(request: httpx.Request) -> httpx.Response:
        # Each client sends a Search to the operation the Engine serves it at, and to no other.
        sent.append((request.method, request.url.path))
        return httpx.Response(200, json=answered)

    given = await searched(answer_search)
    assert sent == [("POST", "/v1/search"), ("POST", "/v1/search")]
    for answer in given:
        assert answer.meta.backend == "newer-engine"
        (read,) = answer.meta.pages
        assert (read.verdict, read.mode, read.session.os) == ("stale", "remote", "android")
        (found,) = answer.data.results
        assert (found.position, found.url, found.title) == (1, "https://example.com/", "Example")
        assert [(link.title, link.url) for link in found.sitelinks or []] == [("About", "https://example.com/about")]
        assert answer.data.related_searches == ["more examples"]


async def test_reads_a_result_whose_url_is_the_search_engines_own_redirect_as_marked_and_any_other_as_not() -> None:
    redirect = "https://www.google.com/goto?url=abc&gsessionid=def"
    page = {"status": 200, "verdict": "ok", "mode": "headless", "session": {"id": "s", "os": "windows"}, "attempts": 1}
    answered = {
        "data": {
            "results": [
                {
                    "position": 1,
                    "url": redirect,
                    "redirect": True,
                    "title": "Redirected",
                    "sitelinks": [{"title": "Fares", "url": redirect, "redirect": True}],
                },
                {"position": 2, "url": "https://example.com/", "title": "Direct"},
            ],
            "peopleAlsoAsk": [],
            "relatedSearches": [],
        },
        "meta": {
            "requestId": "r",
            "backend": "google",
            "pages": [page],
            "timingsMs": {"total": 1.0},
            "cost": {"bytes": 1, "browserMs": 0},
        },
    }
    for answer in await searched(lambda _request: httpx.Response(200, json=answered)):
        assert answer.meta.backend == "google"
        redirected, direct = answer.data.results
        assert (redirected.url, redirected.redirect) == (redirect, True)
        assert [(link.url, link.redirect) for link in redirected.sitelinks or []] == [(redirect, True)]
        assert (direct.url, direct.redirect) == ("https://example.com/", None)


async def test_reads_a_map_that_found_a_url_a_way_it_does_not_know_and_ended_so_as_their_text() -> None:
    answered = {
        "data": {
            "urls": [
                {"url": "https://example.com/b", "foundBy": "feed", "foundIn": "https://example.com/f", "priority": 1},
                {"url": "https://example.com/", "foundBy": "start"},
                {"url": "https://example.com/a", "foundBy": "sitemap", "foundIn": "https://example.com/s.xml"},
            ],
            "ended": "cancelled",
            "skipped": 3,
        },
        "meta": {
            "requestId": "r",
            "sitemaps": 1,
            "pages": 0,
            "timingsMs": {"total": 1.0},
            "cost": {"bytes": 1, "browserMs": 0},
            "carbonGrams": 0.1,
        },
    }
    sent: list[tuple[str, str]] = []

    def answer_map(request: httpx.Request) -> httpx.Response:
        # Each client sends a Map to the operation the Engine serves it at, and to no other.
        sent.append((request.method, request.url.path))
        return httpx.Response(200, json=answered)

    given = await mapped(answer_map)
    assert sent == [("POST", "/v1/map"), ("POST", "/v1/map")]
    for answer in given:
        assert answer.data.ended == "cancelled"
        assert [(each.url, each.found_by, each.found_in) for each in answer.data.urls] == [
            ("https://example.com/b", "feed", "https://example.com/f"),
            ("https://example.com/", "start", None),
            ("https://example.com/a", "sitemap", "https://example.com/s.xml"),
        ]
        assert answer.meta.sitemaps == 1
        # A field of an entry, of the answer's data or of its meta that the client does not know is left out.
        for read in (answer.data.urls[0], answer.data, answer.meta):
            assert read.model_extra is None
            assert {"priority", "skipped", "carbonGrams"}.isdisjoint(read.model_dump(by_alias=True))


async def test_holds_a_way_of_finding_a_url_it_knows_to_where_it_was_found_and_reads_another_either_way() -> None:
    where = {"foundIn": "https://example.com/s.xml"}
    for found_by in get_args(MapFoundBy):
        for entry, taken in (({}, found_by == "start"), (where, found_by != "start")):
            read = {"url": "https://example.com/a", "foundBy": found_by, **entry}
            if taken:
                MapUrl.model_validate(read)
            else:
                with pytest.raises(ValidationError):
                    MapUrl.model_validate(read)
    for entry in ({}, where):
        assert MapUrl.model_validate({"url": "https://example.com/a", "foundBy": "feed", **entry}).found_by == "feed"


async def test_reads_a_screenshot_of_a_media_type_it_does_not_know_as_its_text() -> None:
    screenshot = {"mediaType": "image/webp", "data": "UklGRg==", "width": 1, "height": 1}
    page = {"data": {"url": "https://example.com/", "screenshot": screenshot}, "meta": META}
    for answer in await fetched(json_answer(200, page)):
        assert answer.data.screenshot.media_type == "image/webp"


async def test_reads_an_error_of_a_type_it_does_not_know_as_a_general_engine_error_with_the_wires_fields() -> None:
    error = {
        "error": {
            "type": "quota_exceeded",
            "message": "No more today",
            "retryable": True,
            "requestId": "r",
            "details": {"resetsAt": "tomorrow"},
        }
    }
    for raised in await health(json_answer(429, error)):
        assert type(raised) is EngineError
        assert (raised.type, raised.message, raised.retryable, raised.request_id) == (
            "quota_exceeded",
            "No more today",
            True,
            "r",
        )
        assert (raised.details, raised.status) == ({"resetsAt": "tomorrow"}, 429)


async def test_reads_an_older_engines_cost_that_counts_language_model_tokens_and_leaves_the_count_out() -> None:
    meta = {**META, "cost": {"bytes": 1, "browserMs": 0, "llmTokens": 0}}
    for answer in await fetched(json_answer(200, {"data": {"url": "https://example.com/"}, "meta": meta})):
        assert answer.meta.cost.model_dump() == {"bytes": 1, "browser_ms": 0, "price": None}


async def test_reads_an_older_engines_extraction_failed_as_a_general_engine_error_with_the_wires_fields() -> None:
    error = {"error": {"type": "extraction_failed", "message": "No match", "retryable": False, "requestId": "r"}}
    for raised in await fetched(json_answer(502, error)):
        assert type(raised) is EngineError
        assert (raised.type, raised.message, raised.retryable, raised.request_id, raised.status) == (
            "extraction_failed",
            "No match",
            False,
            "r",
            502,
        )


async def test_reads_a_failed_fetchs_mode_and_system_it_does_not_know_as_their_text() -> None:
    meta = {key: META[key] for key in ["mode", "session", "attempts", "timingsMs", "cost"]}
    error = {"error": {"type": "navigation_failed", "message": "m", "retryable": True}, "meta": meta}
    for raised in await fetched(json_answer(502, error)):
        assert isinstance(raised, EngineError)
        assert raised.meta is not None
        assert raised.meta.session is not None
        assert (raised.meta.mode, raised.meta.session.os) == ("remote", "android")


async def test_reads_a_job_status_and_a_health_it_does_not_know_as_their_text() -> None:
    for answer in await batch(json_answer(200, {"data": BATCH, "meta": {"requestId": "r"}})):
        assert answer.data.status == "paused"
    for answer in await health(json_answer(200, {"data": {"status": "degraded"}, "meta": {"requestId": "r"}})):
        assert answer.data.status == "degraded"


SURVEY = {"kind": "survey", "id": "s", "status": "running", "found": 12, "rules": {"depth": 2}}
"""A job of a kind this client does not know, from a newer Engine, with fields of its own kind."""


async def test_hands_on_a_job_of_a_kind_it_does_not_know_read_or_cancelled_with_all_it_held() -> None:
    answer = json_answer(200, {"data": SURVEY, "meta": {"requestId": "r"}})
    for read in [*await batch(answer), *await cancelled(answer)]:
        assert isinstance(read.data, UnknownJob)
        assert (read.data.kind, read.data.id, read.data.payload) == ("survey", "s", SURVEY)
        written = read.data.model_dump(by_alias=True)
        assert written == SURVEY
        assert UnknownJob.model_validate(written) == read.data


async def test_hands_on_a_part_of_a_job_of_a_kind_it_does_not_know_with_all_it_held_and_reads_its_pages() -> None:
    part = {"kind": "survey", "found": 4, "pages": [{"url": "https://example.com/a", "status": "running", "depth": 2}]}
    answer = json_answer(200, {"data": part, "meta": {"requestId": "r"}})
    for read in await parts_read(answer):
        assert isinstance(read.data, UnknownPart)
        assert (read.data.kind, read.data.payload) == ("survey", part)
        assert [(page.url, page.status) for page in read.data.pages] == [("https://example.com/a", "running")]
        assert read.data.model_dump(by_alias=True) == part
    for pages in await pages_read(answer):
        assert [page.status for page in pages] == ["running"]


CRAWL = {
    "kind": "crawl",
    "id": "c",
    "status": "running",
    "submittedAt": "2026-12-02T08:00:00.000Z",
    "limit": 50000,
    "pages": {
        "total": 1,
        "queued": 1,
        "running": 0,
        "succeeded": 0,
        "failed": 0,
        "skipped": 0,
        "cancelled": 0,
        "deferred": 0,
    },
    "dropped": 0,
    "webhook": {"settledThrough": 4, "givenUp": 1, "pending": True, "nextTryAt": "2026-12-02T08:01:00.000Z"},
    "rules": {"sitemaps": True},
}
"""A Crawl from a newer Engine: a limit past today's most, and fields of its own, its webhook's progress among them."""


async def test_reads_a_newer_engines_crawl_with_a_limit_past_todays_and_leaves_out_fields_it_does_not_know() -> None:
    # The most a Crawl takes is the Engine's to raise: the limit it was given is read as it stands, and a count or a
    # field the client does not know is left out, not refused.
    for read in await batch(json_answer(200, {"data": CRAWL, "meta": {"requestId": "r"}})):
        assert isinstance(read.data, Crawl)
        assert read.data.limit == 50000
        assert read.data.model_extra is None
        assert "rules" not in read.data.model_dump(by_alias=True)
        assert "deferred" not in read.data.pages.model_dump(by_alias=True)
        # Its webhook's progress read, the field the client does not know in it left out.
        progress = read.data.webhook
        assert progress is not None
        assert (progress.settled_through, progress.given_up, progress.pending) == (4, 1, True)
        assert progress.model_extra is None
        assert "nextTryAt" not in progress.model_dump(by_alias=True)


async def test_a_crawl_whose_limit_is_no_count_of_pages_fails() -> None:
    # A Crawl takes at least one page, its start URL's, whatever the most a newer Engine takes; the TypeScript clients
    # refuse the same.
    for limit in (0, -1):
        for read in await batch(json_answer(200, {"data": {**CRAWL, "limit": limit}, "meta": {"requestId": "r"}})):
            assert isinstance(read, UnexpectedResponseError), read


def crawl_skipped(reason: str, **fields: object) -> dict[str, Any]:
    """A page of a Crawl it skipped for ``reason``, at depth 1, with ``fields``."""
    return {"url": "https://example.com/a", "status": "skipped", "depth": 1, "reason": reason, **fields}


TARGET = {"redirectedTo": "https://example.com/b"}
"""Where a skipped page led."""

TARGET_LINKS = {"links": {"found": 1, "added": 0, "dropped": 1}}
"""What a Crawl did with where a skipped page led."""


def crawl_pages(*pages: dict[str, Any]) -> Answer:
    return json_answer(200, {"data": {"kind": "crawl", "pages": list(pages)}, "meta": {"requestId": "r"}})


async def test_reads_a_crawl_page_skipped_for_a_reason_it_does_not_know_with_or_without_where_it_led() -> None:
    # A newer Engine's reason comes with the fields its own rule gives, which this client cannot know: it reads the
    # reason as its text with any of them, in a part of the Crawl's pages and in its events alike.
    shapes: list[dict[str, Any]] = [{}, TARGET, TARGET_LINKS, {**TARGET, **TARGET_LINKS}]
    pages = [crawl_skipped("tooDeep", **fields) for fields in shapes]
    stream = events(
        *[
            {"type": "crawlPageEnded", "sequence": at + 1, "position": at, "page": page}
            for at, page in enumerate(pages)
        ],
        {"type": "jobEnded", "kind": "crawl", "sequence": len(pages) + 1, "status": "completed"},
    )
    ended_pages = [[step.page for step in steps[:-1]] for steps in await followed(stream)]
    for read in [*await pages_read(crawl_pages(*pages)), *ended_pages]:
        assert all(isinstance(page, CrawlSkippedPage) for page in read), read
        assert [(page.reason, page.redirected_to, page.links is not None) for page in read] == [
            ("tooDeep", None, False),
            ("tooDeep", "https://example.com/b", False),
            ("tooDeep", None, True),
            ("tooDeep", "https://example.com/b", True),
        ]


async def test_hands_on_a_crawl_page_in_a_status_it_does_not_know_with_all_it_held() -> None:
    # Its depth stays in its payload, and its URL is read as it stands, a fragment included: the rule that a found
    # page has none is a known page's, and a status of a newer Engine is that Engine's to shape.
    unknown = {"url": "https://example.com/b#part", "status": "deferred", "depth": 2, "until": "tomorrow"}
    known = {"url": "https://example.com/a", "status": "queued", "depth": 1}
    stream = events(
        {"type": "crawlPageEnded", "sequence": 1, "position": 1, "page": unknown},
        {"type": "jobEnded", "kind": "crawl", "sequence": 2, "status": "completed"},
    )
    for queued, deferred in await pages_read(crawl_pages(known, unknown)):
        assert type(queued) is CrawlPendingPage
        assert isinstance(deferred, UnknownPage)
        assert (deferred.url, deferred.status, deferred.payload) == ("https://example.com/b#part", "deferred", unknown)
        assert deferred.payload["depth"] == 2
        assert deferred.model_dump(by_alias=True) == unknown
    for ended, _ in await followed(stream):
        assert isinstance(ended, CrawlPageEndedEvent)
        assert isinstance(ended.page, UnknownPage)
        assert ended.page.payload == unknown


async def test_reads_why_a_crawl_waits_as_its_text_when_it_does_not_know_the_reason() -> None:
    stream = events(
        {"type": "crawlWaiting", "sequence": 1, "reason": "network"},
        {"type": "crawlResumed", "sequence": 2},
        {"type": "jobEnded", "kind": "crawl", "sequence": 3, "status": "completed"},
    )
    for waiting, resumed, ended in await followed(stream):
        assert isinstance(waiting, CrawlWaitingEvent)
        assert waiting.reason == "network"
        assert isinstance(resumed, CrawlResumedEvent)
        assert isinstance(ended, JobEndedEvent)
        assert ended.kind == "crawl"


@pytest.mark.parametrize(
    ("page", "said"),
    [
        (crawl_skipped("redirected", **TARGET), "Expected what the Crawl did with the target"),
        (crawl_skipped("excluded", **TARGET, **TARGET_LINKS), "Expected what the Crawl did with the target"),
        (crawl_skipped("disallowed", **TARGET_LINKS), "Expected what the Crawl did with the target"),
        (crawl_skipped("tooLong", **TARGET), "Expected no URL where it led past the longest URL taken"),
        (crawl_skipped("excluded"), "Expected the URL the page led to"),
        (crawl_skipped("notIncluded"), "Expected the URL the page led to"),
        (crawl_skipped("redirected", **TARGET_LINKS), "Expected the URL the page led to"),
        (
            crawl_skipped("excluded", redirectedTo="https://example.com/b#part"),
            "Expected where the page led without its fragment",
        ),
        (
            crawl_skipped("tooDeep", redirectedTo="https://example.com/b#part"),
            "Expected where the page led without its fragment",
        ),
        (
            {"url": "https://example.com/a#part", "status": "queued", "depth": 1},
            "Expected a page found without its URL's fragment",
        ),
        (
            {**crawl_skipped("excluded", **TARGET), "url": "https://example.com/a#part"},
            "Expected a page found without its URL's fragment",
        ),
        # Null is no field left out: the contract writes neither field as null, and a client that read it so would
        # take a page its rule refuses.
        (crawl_skipped("disallowed", links=None), "Expected a value, or the field left out, not null"),
        (crawl_skipped("outOfScope", redirectedTo=None), "Expected a value, or the field left out, not null"),
    ],
    ids=[
        "redirected without links",
        "excluded with links",
        "disallowed with links",
        "tooLong with where it led",
        "excluded without where it led",
        "notIncluded without where it led",
        "redirected without where it led",
        "where it led with a fragment",
        "where it led with a fragment for a reason it does not know",
        "a found page with a fragment",
        "a found skipped page with a fragment",
        "disallowed with links as null",
        "outOfScope with where it led as null",
    ],
)
async def test_a_crawl_page_whose_fields_break_the_contracts_rule_fails(page: dict[str, Any], said: str) -> None:
    # A reason the client knows keeps the contract's rule of which fields come with it, and a URL found or led to
    # never holds a fragment, so a page that breaks either is no page the contract gives, read as a part or as an
    # event. A pending page goes in no event, so it is read as a part alone.
    stream = events(
        {"type": "crawlPageEnded", "sequence": 1, "position": 1, "page": page},
        {"type": "jobEnded", "kind": "crawl", "sequence": 2, "status": "completed"},
    )
    read = await parts_read(crawl_pages(page))
    if page["status"] != "queued":
        read += await followed(stream)
    for one in read:
        assert isinstance(one, UnexpectedResponseError), one
        assert said in str(one)


async def test_the_start_urls_page_of_a_crawl_keeps_its_fragment() -> None:
    # At depth 0 the URL is the request's own, as the caller wrote it, which may hold a fragment.
    page = {"url": "https://example.com/#top", "status": "queued", "depth": 0}
    for (read,) in await pages_read(crawl_pages(page)):
        assert type(read) is CrawlPendingPage
        assert read.url == "https://example.com/#top"


async def test_a_batch_that_is_malformed_is_not_taken_for_a_job_of_a_kind_it_does_not_know() -> None:
    countless = {"kind": "batch", "id": "b", "status": "running", "submittedAt": "2026-11-27T08:00:00.000Z"}
    for raised in await batch(json_answer(200, {"data": countless, "meta": {"requestId": "r"}})):
        assert isinstance(raised, UnexpectedResponseError)
        assert "at data.Batch.pages" in str(raised)


async def test_reads_a_pinned_mode_it_does_not_know_as_its_text_and_leaves_out_a_mode_it_does_not_know() -> None:
    record = {"attempts": 1, "succeeded": 1, "successRate": 1, "shownMs": 5}
    newer = {"site": "example.com", "pinnedMode": "remote", "modes": {"http": record, "remote": record}, "trust": 1}
    for answer in await playbook(json_answer(200, {"data": newer, "meta": {"requestId": "r"}})):
        assert answer.data.pinned_mode == "remote"
        assert answer.data.modes.http is not None
        assert answer.data.modes.http.attempts == 1
        assert answer.data.modes.model_dump() == {
            "http": answer.data.modes.http.model_dump(),
            "headless": None,
            "headed": None,
        }


async def test_hands_on_an_event_of_a_kind_it_does_not_know_and_reads_on_to_the_batchs_end() -> None:
    stream = events(
        {"type": "pageRetried", "sequence": 1, "position": 0, "payload": "its own"},
        {"type": "batchWaiting", "sequence": 2, "reason": "network"},
        {"type": "batchEnded", "sequence": 3, "status": "expired"},
    )
    for unknown, waiting, ended in await followed(stream):
        assert isinstance(unknown, UnknownEvent)
        assert (unknown.type, unknown.sequence) == ("pageRetried", 1)
        assert unknown.payload == {"type": "pageRetried", "sequence": 1, "position": 0, "payload": "its own"}
        assert isinstance(waiting, BatchWaitingEvent)
        assert waiting.reason == "network"
        assert isinstance(ended, BatchEndedEvent)
        assert ended.status == "expired"


async def test_an_event_of_a_kind_it_knows_is_read_as_that_kind() -> None:
    page = {**SUCCEEDED, "meta": META}
    stream = events(
        {"type": "pageEnded", "sequence": 1, "position": 0, "page": page},
        {"type": "batchEnded", "sequence": 2, "status": "completed"},
    )
    for steps in await followed(stream):
        assert [type(step) for step in steps] == [PageEndedEvent, BatchEndedEvent]
        assert type(steps[0].page) is SucceededPage


async def test_reads_a_page_in_a_status_it_does_not_know_and_the_rest_of_the_answer_stands() -> None:
    unknown = {"url": "https://example.com/b", "status": "deferred", "until": "tomorrow"}
    answer = {"data": {"kind": "batch", "pages": [{**SUCCEEDED, "meta": META}, unknown]}, "meta": {"requestId": "r"}}
    for read in await fetched_urls(json_answer(200, answer)):
        succeeded, deferred = read.data.pages
        assert type(succeeded) is SucceededPage
        assert isinstance(deferred, UnknownPage)
        assert (deferred.url, deferred.status, deferred.payload) == ("https://example.com/b", "deferred", unknown)


async def test_reads_a_part_of_a_batchs_pages_with_a_page_in_a_status_it_does_not_know() -> None:
    known = {"url": "https://example.com/a", "status": "queued"}
    unknown = {"url": "https://example.com/b", "status": "deferred", "reason": "capacity"}
    for queued, deferred in await pages_read(
        json_answer(200, {"data": {"kind": "batch", "pages": [known, unknown]}, "meta": {"requestId": "r"}})
    ):
        assert type(queued) is PendingPage
        assert (queued.url, queued.status) == ("https://example.com/a", "queued")
        assert isinstance(deferred, UnknownPage)
        assert (deferred.url, deferred.status, deferred.payload) == ("https://example.com/b", "deferred", unknown)


async def test_hands_on_a_page_ended_event_whose_page_is_in_a_status_it_does_not_know() -> None:
    stream = events(
        {
            "type": "pageEnded",
            "sequence": 1,
            "position": 1,
            "page": {"url": "https://example.com/b", "status": "deferred"},
        },
        {"type": "batchEnded", "sequence": 2, "status": "completed"},
    )
    for ended, _ in await followed(stream):
        assert isinstance(ended, PageEndedEvent)
        assert isinstance(ended.page, UnknownPage)
        assert ended.page.status == "deferred"


async def test_an_unknown_page_written_back_reads_as_it_was() -> None:
    unknown = {"url": "https://example.com/b", "status": "deferred", "payload": "its own"}
    for read in await fetched_urls(
        json_answer(200, {"data": {"kind": "batch", "pages": [unknown]}, "meta": {"requestId": "r"}})
    ):
        (page,) = read.data.pages
        written = page.model_dump(by_alias=True)
        assert written == unknown
        assert UnknownPage.model_validate(written) == page


async def test_a_known_value_that_is_malformed_still_fails_saying_what_it_should_be() -> None:
    page = {"data": {"url": "https://example.com/"}, "meta": {**META, "verdict": 5}}
    for raised in await fetched(json_answer(200, page)):
        assert isinstance(raised, UnexpectedResponseError)
        assert "at meta.verdict: Input should be text, not int" in str(raised)


RECORD = {"attempts": 1, "succeeded": 1, "successRate": 1}
"""How a Site's attempts in one Mode ended, as the contract bounds it."""

CHECKS = {"cleared": 1, "medianMs": 1, "longestMs": 1}
"""How long a Site's checks took to clear, as the contract bounds it."""


@pytest.mark.parametrize(
    ("data", "where"),
    [
        ({"site": "", "modes": {}}, "at data.site: Expected a Site of 1 to 253 bytes"),
        ({"site": "\u00e9" * 127, "modes": {}}, "at data.site: Expected a Site of 1 to 253 bytes"),
        ({"site": "example.com", "modes": {"http": {**RECORD, "attempts": -1}}}, "at data.modes.http.attempts"),
        (
            {"site": "example.com", "modes": {"headless": {**RECORD, "succeeded": -1}}},
            "at data.modes.headless.succeeded",
        ),
        (
            {"site": "example.com", "modes": {"headed": {**RECORD, "successRate": 1.5}}},
            "at data.modes.headed.successRate",
        ),
        ({"site": "example.com", "modes": {"http": {**RECORD, "attempts": 2**53}}}, "at data.modes.http.attempts"),
        ({"site": "example.com", "modes": {}, "checks": {**CHECKS, "cleared": -1}}, "at data.checks.cleared"),
        ({"site": "example.com", "modes": {}, "checks": {**CHECKS, "medianMs": -1}}, "at data.checks.medianMs"),
        ({"site": "example.com", "modes": {}, "checks": {**CHECKS, "longestMs": -1}}, "at data.checks.longestMs"),
    ],
)
async def test_a_playbook_outside_the_contracts_bounds_fails_naming_where(data: dict[str, Any], where: str) -> None:
    # A newer Engine may add to a Playbook, but a count below 0 or past the largest a JSON reader keeps whole, a
    # share past 1, a time below 0, or a Site of a length no DNS name has is no Playbook the contract gives.
    for raised in await playbook(json_answer(200, {"data": data, "meta": {"requestId": "r"}})):
        assert isinstance(raised, UnexpectedResponseError), raised
        assert where in str(raised)


@pytest.mark.parametrize(
    ("written", "where"),
    [
        ('"modes": {"http": {"attempts": 1, "succeeded": 1, "successRate": NaN}}', "at data.modes.http.successRate"),
        ('"modes": {}, "checks": {"cleared": 1, "medianMs": 1e309, "longestMs": 1}', "at data.checks.medianMs"),
        ('"modes": {}, "checks": {"cleared": 1, "medianMs": 1, "longestMs": Infinity}', "at data.checks.longestMs"),
    ],
)
async def test_a_playbook_with_a_number_that_is_not_finite_fails_naming_where(written: str, where: str) -> None:
    # JSON has no such number, but a reader of it may take 1e309 for infinity, and NaN and Infinity as written, where
    # the contract gives a finite number; httpx writes none of them, so the answer is written out.
    content = f'{{"data": {{"site": "example.com", {written}}}, "meta": {{"requestId": "r"}}}}'.encode()

    def answer(_: httpx.Request) -> httpx.Response:
        return httpx.Response(200, headers={"content-type": "application/json"}, content=content)

    for raised in await playbook(answer):
        assert isinstance(raised, UnexpectedResponseError), raised
        assert where in str(raised)


@pytest.mark.parametrize(
    ("data", "where"),
    [
        ({"site": "example.com", "forgotten": -1}, "at data.forgotten"),
        ({"site": "", "forgotten": 0}, "at data.site: Expected a Site of 1 to 253 bytes"),
    ],
)
async def test_a_reset_outside_the_contracts_bounds_fails_naming_where(data: dict[str, Any], where: str) -> None:
    for raised in await playbook_reset(json_answer(200, {"data": data, "meta": {"requestId": "r"}})):
        assert isinstance(raised, UnexpectedResponseError), raised
        assert where in str(raised)


async def test_an_event_of_a_known_kind_that_is_malformed_still_fails_naming_where() -> None:
    for raised in await followed(events({"type": "pageEnded", "sequence": 1, "position": "first", "page": {}})):
        assert isinstance(raised, UnexpectedResponseError)
        assert "at data.PageEndedEvent.position" in str(raised)


@pytest.mark.parametrize("value", [[], {}], ids=["a list", "an object"])
async def test_a_value_that_selects_a_shape_and_is_not_text_fails_naming_where(value: object) -> None:
    pages = {
        "data": {"kind": "batch", "pages": [{"url": "https://example.com/a", "status": value}]},
        "meta": {"requestId": "r"},
    }
    ended = {
        "type": "pageEnded",
        "sequence": 1,
        "position": 0,
        "page": {"url": "https://example.com/u", "status": value},
    }
    stepped = {"type": value, "sequence": 1}
    job = {"data": {**SURVEY, "kind": value}, "meta": {"requestId": "r"}}
    cases = [
        (await batch(json_answer(200, job)), "at data.UnknownJob.kind"),
        (await fetched_urls(json_answer(200, pages)), "at data.pages.0.UnknownPage.status"),
        (await pages_read(json_answer(200, pages)), "at data.BatchPart.pages.0.UnknownPage.status"),
        (await followed(events(ended)), "at data.PageEndedEvent.page.UnknownPage.status"),
        (await followed(events(stepped)), "at data.UnknownEvent.type"),
    ]
    for given_by_both, where in cases:
        for raised in given_by_both:
            assert isinstance(raised, UnexpectedResponseError), raised
            assert where in str(raised)


async def test_a_known_value_the_contract_never_gives_there_is_refused() -> None:
    queued = {"url": "https://example.com/a", "status": "queued"}
    cases = [
        (
            await fetched(
                json_answer(200, {"data": {"url": "https://example.com/u"}, "meta": {**META, "mode": "auto"}})
            ),
            "at meta.mode",
        ),
        (
            await fetched_urls(
                json_answer(200, {"data": {"kind": "batch", "pages": [queued]}, "meta": {"requestId": "r"}})
            ),
            "at data.pages.0: A page that has not ended, where an ended page goes",
        ),
        (
            await followed(events({"type": "pageEnded", "sequence": 1, "position": 0, "page": queued})),
            "at data.PageEndedEvent.page: A page that has not ended, where an ended page goes",
        ),
        (
            await followed(events({"type": "batchEnded", "sequence": 1, "status": "running"})),
            "at data.BatchEndedEvent.status",
        ),
        (
            await playbook(
                json_answer(
                    200,
                    {"data": {"site": "example.com", "pinnedMode": "auto", "modes": {}}, "meta": {"requestId": "r"}},
                )
            ),
            "at data.pinnedMode",
        ),
    ]
    for given_by_both, where in cases:
        for raised in given_by_both:
            assert isinstance(raised, UnexpectedResponseError), raised
            assert where in str(raised)


@pytest.mark.parametrize("sequence", [-1, 2**53], ids=["below 0", "past what Last-Event-ID takes"])
async def test_an_event_of_a_kind_it_does_not_know_with_no_sequence_to_follow_on_from_is_refused(sequence: int) -> None:
    for raised in await followed(events({"type": "pageRetried", "sequence": sequence})):
        assert isinstance(raised, UnexpectedResponseError)
        assert "at data.UnknownEvent.sequence" in str(raised)


async def test_a_page_with_any_url_reads_it_as_text() -> None:
    # A page's URL is the one its request named, which the Engine checked as it came in and gives back as written: the
    # client reads it as text, on every page, known or not.
    for url in ["https:example.com", "https://example.com\\@example.org/", "not a URL"]:
        for page in [{"url": url, "status": "deferred"}, {**SUCCEEDED, "url": url, "meta": META}]:
            answer = json_answer(200, {"data": {"kind": "batch", "pages": [page]}, "meta": {"requestId": "r"}})
            for read in [*await fetched_urls(answer), *await pages_read(answer)]:
                assert not isinstance(read, XrioError), read
                pages = read.data.pages if hasattr(read, "data") else read
                assert [each.url for each in pages] == [url]


JSON = st.recursive(
    st.none() | st.booleans() | st.integers() | st.floats(allow_nan=False, allow_infinity=False) | st.text(),
    lambda inner: st.lists(inner, max_size=3) | st.dictionaries(st.text(), inner, max_size=3),
    max_leaves=5,
)
"""Any value JSON can carry."""


def selecting(value: object) -> tuple[Answer, Answer]:
    """Pages, of several URLs or of a Batch, whose one page's status is ``value``, and events led by its type."""
    pages = {
        "data": {"kind": "batch", "pages": [{"url": "https://example.com/a", "status": value}]},
        "meta": {"requestId": "r"},
    }
    # Named by its type where a line can carry it, so that a text type reaches the reader; another name refuses it.
    name = value if isinstance(value, str) and not any(mark in value for mark in "\r\n") else "step"
    step = json.dumps({"data": {"type": value, "sequence": 1}, "meta": {"requestId": "r"}})
    stream = f"id: 1\nevent: {name}\ndata: {step}\n\n" + frame(
        {"type": "batchEnded", "sequence": 2, "status": "completed"}
    )
    return json_answer(200, pages), lambda _: httpx.Response(
        200, headers={"content-type": "text/event-stream"}, content=stream.encode()
    )


@given(JSON)
def test_any_value_where_a_page_or_an_event_selects_its_shape_reads_or_is_refused(value: object) -> None:
    # Read, or refused as not in the contract's shape, through both clients: never another error.
    pages, stream = selecting(value)
    given_by_both = [
        *asyncio.run(fetched_urls(pages)),
        *asyncio.run(pages_read(pages)),
        *asyncio.run(followed(stream)),
    ]
    for given_by_one in given_by_both:
        assert not isinstance(given_by_one, XrioError) or isinstance(given_by_one, UnexpectedResponseError), (
            given_by_one
        )


@given(JSON)
def test_any_value_where_a_job_names_its_kind_reads_or_is_refused(value: object) -> None:
    # A job read or cancelled, and a part of its pages: read, or refused as not in the contract's shape, never another
    # error, through both clients.
    job = json_answer(200, {"data": {**SURVEY, "kind": value}, "meta": {"requestId": "r"}})
    part = {"kind": value, "pages": [{"url": "https://example.com/a", "status": "queued"}]}
    given_by_both = [
        *asyncio.run(batch(job)),
        *asyncio.run(cancelled(job)),
        *asyncio.run(pages_read(json_answer(200, {"data": part, "meta": {"requestId": "r"}}))),
    ]
    for given_by_one in given_by_both:
        assert not isinstance(given_by_one, XrioError) or isinstance(given_by_one, UnexpectedResponseError), (
            given_by_one
        )


@pytest.mark.parametrize(
    ("union", "field"),
    [
        (EndedPage, "status"),
        (BatchPage, "status"),
        (CrawlEndedPage, "status"),
        (CrawlPage, "status"),
        (JobEvent, "type"),
        (Job, "kind"),
        (JobPart, "kind"),
    ],
    ids=["ended page", "page of a Batch", "ended page of a Crawl", "page of a Crawl", "event", "job", "part"],
)
def test_each_value_a_member_names_selects_that_member(union: object, field: str) -> None:
    # Each member is tagged by its class's name, and selected by the values its own Literal names, so that a member
    # whose tag and values disagree fails here rather than reading its answers as unknown.
    members, discriminator = get_args(union)
    assert isinstance(discriminator, Discriminator)
    select = discriminator.discriminator
    assert callable(select)
    for member in get_args(members):
        model, tag = get_args(member)
        assert tag.tag == model.__name__
        if model in {UnknownPage, UnknownEvent, UnknownJob, UnknownPart}:
            assert select({field: "of a newer Engine"}) == model.__name__
            continue
        for value in get_args(model.model_fields[field].annotation):
            assert select({field: value}) == model.__name__, value
