# SPDX-License-Identifier: MIT
"""What the clients refuse before they send anything, the errors they raise, and how they will reach an Engine.

None of it needs an Engine.
"""

import asyncio
import pickle
from array import array
from pathlib import Path
from typing import get_args
from unittest import mock

import pytest
from pydantic import ValidationError

from xrio import AsyncXrio, ErrorReport, ErrorType, FailureMeta, KeyFileError, Xrio, error_from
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


def test_refuses_one_url_given_as_the_list_of_several() -> None:
    with Xrio(NOWHERE, api_key=KEY) as client:
        with pytest.raises(TypeError, match="list of URLs"):
            client.fetch_urls("https://example.com/")  # type: ignore[arg-type]
        with pytest.raises(TypeError, match="list of URLs"):
            client.submit_batch("https://example.com/")  # type: ignore[arg-type]


async def _get_pages_with(cursor: object) -> None:
    async with AsyncXrio(NOWHERE, api_key=KEY) as client:
        await client.get_batch_pages("b", cursor=cursor)  # type: ignore[arg-type]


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
                next(client.batch_events("b", after=not_an_int))  # type: ignore[arg-type]
        with pytest.raises(TypeError, match="batch_id takes a string, not bytes"):
            client.get_batch(b"b")  # type: ignore[arg-type]
        with pytest.raises(TypeError, match="batch_id takes a string, not bytes"):
            client.get_batch_pages(b"b")  # type: ignore[arg-type]
        with pytest.raises(ValueError, match="cursor is empty"):
            client.get_batch_pages("b", cursor="")
        # Its type is checked first, so that a value that only compares equal to the empty text is no cursor at all.
        with pytest.raises(TypeError, match=f"cursor takes a string, not {type(mock.ANY).__name__}"):
            client.get_batch_pages("b", cursor=mock.ANY)
        with pytest.raises(TypeError, match="cursor takes a string, not int"):
            client.get_batch_pages("b", cursor=1)  # type: ignore[arg-type]
    # The client that awaits refuses the same, before anything is sent.
    with pytest.raises(ValueError, match="cursor is empty"):
        asyncio.run(_get_pages_with(""))
    for not_text in [mock.ANY, 1]:
        with pytest.raises(TypeError, match=f"cursor takes a string, not {type(not_text).__name__}"):
            asyncio.run(_get_pages_with(not_text))


@pytest.mark.parametrize("error_type", get_args(ErrorType))
def test_each_engine_error_survives_pickle_as_a_process_pool_hands_it_back(error_type: ErrorType) -> None:
    report = ErrorReport(type=error_type, message="m", retryable=True, request_id="r", details={"a": 1})
    meta = FailureMeta.model_validate(
        {
            "mode": "http",
            "attempts": 1,
            "timingsMs": {"total": 1.5},
            "cost": {"bytes": 1, "browserMs": 0, "llmTokens": 0},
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
    (tmp_path / "engine.key").write_text(KEY)
    (tmp_path / "engine.key").chmod(0o600)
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
