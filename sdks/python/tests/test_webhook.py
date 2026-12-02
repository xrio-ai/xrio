# SPDX-License-Identifier: MIT
"""A Crawl's webhook, as the client sends it: whole, through both clients, and its secret in no repr and no error.

The Engine is a stand-in, httpx's ``MockTransport``, which keeps each request's body and answers it with an error,
so that no socket is opened.
"""

import asyncio
import json
from base64 import b64encode
from typing import Any

import httpx
import pytest
from conftest import ENGINE, KEY
from pydantic import ValidationError

from xrio import AsyncXrio, CrawlWebhook, Xrio, XrioError

SECRET = f"whsec_{b64encode(bytes(range(32))).decode()}"
"""A webhook's secret in its form, which no other text of a request holds."""

REFUSED = {"error": {"type": "internal", "message": "m", "retryable": False}}
"""An answer the client raises an error for, whatever it reads it as: the request, sent, is what is checked."""


def test_each_client_sends_a_crawls_webhook_whole() -> None:
    sent: list[Any] = []

    def answer(request: httpx.Request) -> httpx.Response:
        sent.append(json.loads(request.content))
        return httpx.Response(500, json=REFUSED)

    webhook = CrawlWebhook(url="https://hooks.example/in?token=t", events=["crawlPageEnded", "jobEnded"], secret=SECRET)
    with (
        httpx.Client(transport=httpx.MockTransport(answer)) as http,
        Xrio(ENGINE, api_key=KEY, http_client=http) as client,
        pytest.raises(XrioError),
    ):
        client.submit_crawl("https://example.com/", webhook=webhook)

    async def awaited() -> None:
        async with (
            httpx.AsyncClient(transport=httpx.MockTransport(answer)) as http,
            AsyncXrio(ENGINE, api_key=KEY, http_client=http) as client,
        ):
            await client.submit_crawl("https://example.com/", webhook=webhook)

    with pytest.raises(XrioError):
        asyncio.run(awaited())
    whole = {"url": "https://hooks.example/in?token=t", "events": ["crawlPageEnded", "jobEnded"], "secret": SECRET}
    assert [body["webhook"] for body in sent] == [whole, whole]
    # Its kinds left out, the Engine's default, every kind, is not written in.
    assert CrawlWebhook(url="https://hooks.example/", secret=SECRET).model_dump(by_alias=True, exclude_none=True) == {
        "url": "https://hooks.example/",
        "secret": SECRET,
    }


def test_writes_a_webhooks_secret_in_no_repr_or_error_text_nor_the_clients_errors_or_json() -> None:
    webhook = CrawlWebhook(url="https://hooks.example/", secret=SECRET)
    # The start and the end of the secret's text: pydantic shortens a long input it quotes to its start and its end.
    hidden = [SECRET.removeprefix("whsec_")[:6], SECRET[-6:]]
    shown = {"repr": repr(webhook), "str": str(webhook)}
    # A webhook with no URL, an easy slip, made directly and through the client's own check of a Crawl's options.
    with pytest.raises(ValidationError) as made:
        CrawlWebhook(secret=SECRET)  # type: ignore[call-arg]
    # The model's own error still holds its input in `errors()` and `json()`, as its documentation says.
    shown |= {"the model's error": str(made.value), "the model's error's repr": repr(made.value)}
    with Xrio(ENGINE, api_key=KEY) as client, pytest.raises(ValidationError) as checked:
        client.submit_crawl("https://example.com/", webhook={"secret": SECRET})  # type: ignore[arg-type]
    shown |= {
        "the client's error": str(checked.value),
        "the client's error's repr": repr(checked.value),
        "the client's error's errors": str(checked.value.errors()),
        "the client's error's JSON": checked.value.json(),
    }
    assert [name for name, text in shown.items() if any(part in text for part in hidden)] == []
    assert "url" in str(made.value)
