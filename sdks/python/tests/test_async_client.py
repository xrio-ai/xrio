# SPDX-License-Identifier: MIT
"""``AsyncXrio``, the client that awaits each answer, against a real Engine."""

import re
from contextlib import aclosing

import httpx
import pytest
from conftest import PINNED_SITE, Engine, Site, batch_of

from xrio import (
    AsyncXrio,
    BatchEndedEvent,
    BlockedError,
    EngineConnectionError,
    InvalidRequestError,
    NotFoundError,
    PageEndedEvent,
    PlaybookModes,
    RetryRules,
    SucceededPage,
)
from xrio._key_file import FILE_NAME

pytestmark = pytest.mark.anyio


async def test_a_key_the_engine_issues_is_one_the_client_sends(engine: Engine) -> None:
    # As the same case for Xrio: the key file's text, as the Engine wrote it, given to the client, which sends it.
    issued = (engine.state_directory / FILE_NAME).read_text().strip()
    async with AsyncXrio(engine.url, api_key=issued) as client:
        assert (await client.health()).data.status == "ok"


async def test_answers_its_health_with_the_key_in_the_key_file(engine: Engine) -> None:
    async with AsyncXrio(engine.url, state_directory=engine.state_directory) as client:
        health = await client.health()
    assert health.data.status == "ok"


async def test_fetches_a_page_and_several(engine: Engine, site: Site) -> None:
    async with AsyncXrio(engine.url, state_directory=engine.state_directory) as client:
        page = await client.fetch(site.url("/article/forests"), mode="http")
        several = await client.fetch_urls([site.url("/article/fields"), site.url("/article/meadows")], mode="http")
    assert "This page is about forests" in (page.data.markdown or "")
    assert [isinstance(page, SucceededPage) for page in several.data.pages] == [True, True]


async def test_raises_the_class_of_the_engines_error(engine: Engine, site: Site) -> None:
    async with AsyncXrio(engine.url, state_directory=engine.state_directory) as client:
        with pytest.raises(BlockedError) as raised:
            await client.fetch(site.url("/refused"), mode="http", retry_rules=RetryRules(max_attempts=1))
        with pytest.raises(NotFoundError):
            await client.cancel_batch("no-such-batch")
    assert raised.value.status == 502


async def test_follows_a_batch_from_its_submission_to_its_end(engine: Engine, site: Site) -> None:
    async with AsyncXrio(engine.url, state_directory=engine.state_directory) as client:
        submitted = await client.submit_batch([site.url("/article/rain"), site.url("/article/snow")], mode="http")
        events = [event.data async for event in client.batch_events(submitted.data.id)]
        batch = batch_of(await client.get_batch(submitted.data.id))
    assert sorted(event.position for event in events if isinstance(event, PageEndedEvent)) == [0, 1]
    assert isinstance(events[-1], BatchEndedEvent)
    assert batch.status == "completed"


async def test_reads_a_batchs_pages_a_part_at_a_time(engine: Engine, site: Site) -> None:
    urls = [site.url(f"/article/part-{number}") for number in range(12)]
    async with AsyncXrio(engine.url, state_directory=engine.state_directory) as client:
        submitted = await client.submit_batch(urls, mode="http")
        async for _ in client.batch_events(submitted.data.id):
            pass
        first = await client.get_batch_pages(submitted.data.id)
        second = await client.get_batch_pages(submitted.data.id, cursor=first.data.next)
        pages = [page async for page in client.batch_pages(submitted.data.id)]
        with pytest.raises(NotFoundError):
            await anext(aiter(client.batch_pages("no-such-batch")))
    assert (len(first.data.pages), len(second.data.pages), second.data.next) == (10, 2, None)
    assert pages == [*first.data.pages, *second.data.pages]
    assert [page.url for page in pages] == urls
    assert all(isinstance(page, SucceededPage) for page in pages)


async def test_an_engine_that_is_not_there_cannot_be_reached() -> None:
    async with AsyncXrio("http://127.0.0.1:2/", api_key="A" * 43) as client:
        with pytest.raises(EngineConnectionError, match="could not be reached"):
            await client.health()


async def test_reaches_an_engine_on_this_machine_directly_whatever_proxy_the_environment_names(
    engine: Engine, monkeypatch: pytest.MonkeyPatch
) -> None:
    # A proxy that is not there: a request sent through it would fail, and carry the key to it.
    for variable in ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]:
        monkeypatch.setenv(variable, "http://127.0.0.1:2")
    for variable in ["NO_PROXY", "no_proxy"]:
        monkeypatch.delenv(variable, raising=False)
    async with AsyncXrio(engine.url, state_directory=engine.state_directory) as client:
        assert (await client.health()).data.status == "ok"
    # At localhost too, whose key is given, since a name is not known to be this machine.
    async with AsyncXrio(engine.url.replace("127.0.0.1", "localhost"), api_key=engine.key) as client:
        assert (await client.health()).data.status == "ok"


async def test_follows_a_batch_on_from_an_event_and_from_its_end(engine: Engine, site: Site) -> None:
    async with AsyncXrio(engine.url, state_directory=engine.state_directory) as client:
        submitted = await client.submit_batch([site.url("/article/dunes"), site.url("/article/cliffs")], mode="http")
        events = [event.data async for event in client.batch_events(submitted.data.id)]
        later = [event.data async for event in client.batch_events(submitted.data.id, after=events[0].sequence)]
        # On from its batchEnded, and from past it.
        at_end = [event.data async for event in client.batch_events(submitted.data.id, after=events[-1].sequence)]
        past_end = [event.data async for event in client.batch_events(submitted.data.id, after=events[-1].sequence + 5)]
    assert later == events[1:]
    assert at_end == past_end == [events[-1]]


async def test_a_batchs_events_close_their_connection_before_they_give_its_end(engine: Engine, site: Site) -> None:
    # One connection, and no wait for it: a request can be sent only once the events have let theirs go.
    http = httpx.AsyncClient(limits=httpx.Limits(max_connections=1), timeout=httpx.Timeout(30.0, pool=1.0))
    async with http, AsyncXrio(engine.url, state_directory=engine.state_directory, http_client=http) as client:
        submitted = await client.submit_batch([site.url("/article/reefs")], mode="http")
        events = client.batch_events(submitted.data.id)
        while not isinstance((await anext(events)).data, BatchEndedEvent):
            pass
        # The generator has not been asked past its end, yet its connection is free.
        assert batch_of(await client.get_batch(submitted.data.id)).status == "completed"
        await events.aclose()

        # Closed before its end, after the quick page's event and with the slow page still to come.
        slow = await client.submit_batch([site.url("/article/lagoons"), site.url("/slow")], mode="http")
        early = client.batch_events(slow.data.id)
        async with aclosing(early):
            async for _ in early:
                break
        assert batch_of(await client.cancel_batch(slow.data.id)).status == "cancelled"


async def test_reads_and_resets_a_sites_playbook(engine: Engine) -> None:
    async with AsyncXrio(engine.url, state_directory=engine.state_directory) as client:
        reset = await client.reset_playbook(PINNED_SITE)
        pinned = await client.get_playbook(PINNED_SITE)
        with pytest.raises(InvalidRequestError, match=f"its Site is {re.escape(PINNED_SITE)}$"):
            await client.get_playbook(f"shop.{PINNED_SITE}")
    assert (reset.data.site, reset.data.forgotten) == (PINNED_SITE, 0)
    assert (pinned.data.pinned_mode, pinned.data.modes) == ("headed", PlaybookModes())
