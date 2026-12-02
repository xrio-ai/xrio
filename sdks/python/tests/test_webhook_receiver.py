# SPDX-License-Identifier: MIT
"""A receiver's check of a delivery to a Crawl's webhook, as a receiver writes it without a Standard Webhooks library.

The check is kept here word for word as receivers are given it to copy, so that it is known to take a delivery signed
as the specification signs and to refuse one altered or too old. The SDK has no helper of its own for it. A case
refused for its headers carries a signature over them, so that the line it is named for refuses it, not the signature.
"""

import base64
import hashlib
import hmac
import time
from collections.abc import Mapping

import pytest


def is_from_xrio(secret: str, headers: Mapping[str, str], body: bytes) -> bool:
    """secret: as the Crawl was given it, "whsec_..."; headers: by lowercase name; body: the bytes as they came."""
    delivery_id = headers.get("webhook-id")
    timestamp = headers.get("webhook-timestamp")
    signatures = headers.get("webhook-signature")
    if delivery_id is None or timestamp is None or signatures is None:
        return False
    if not (timestamp.isascii() and timestamp.isdigit() and len(timestamp) <= 15):
        return False
    if abs(time.time() - int(timestamp)) > 300:
        return False
    key = base64.b64decode(secret.removeprefix("whsec_"))
    mac = hmac.new(key, f"{delivery_id}.{timestamp}.".encode() + body, hashlib.sha256).digest()
    expected = b"v1," + base64.b64encode(mac)
    return any(hmac.compare_digest(given.encode(), expected) for given in signatures.split(" "))


SECRET = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw"
"""The Standard Webhooks specification's own example, its secret, then its delivery."""
ID = "msg_p5jXN8AQM9LWM0D4loKWxJek"
TIMESTAMP = "1614265330"
BODY = b'{"test": 2432232314}'
SIGNATURE = "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE="


def signed_over(delivery_id: str, timestamp: str) -> str:
    """The example's body signed with its secret over ``delivery_id`` and ``timestamp`` as text."""
    key = base64.b64decode(SECRET.removeprefix("whsec_"))
    return (
        "v1,"
        + base64.b64encode(
            hmac.new(key, f"{delivery_id}.{timestamp}.".encode() + BODY, hashlib.sha256).digest()
        ).decode()
    )


def headers_of(**changes: str) -> dict[str, str]:
    """The example's headers, with ``changes`` by their names, ``_`` for ``-``."""
    headers = {"webhook-id": ID, "webhook-timestamp": TIMESTAMP, "webhook-signature": SIGNATURE}
    return headers | {name.replace("_", "-"): value for name, value in changes.items()}


def clock_at(monkeypatch: pytest.MonkeyPatch, seconds: int) -> None:
    """Sets the clock to ``seconds`` past the example's timestamp, for the check's tolerance of 300 s either way."""
    monkeypatch.setattr(time, "time", lambda: float(int(TIMESTAMP) + seconds))


def test_takes_the_specifications_example_its_clock_at_the_examples_time_or_within_300_s(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    for seconds in (0, 300, -300):
        clock_at(monkeypatch, seconds)
        assert is_from_xrio(SECRET, headers_of(), BODY), seconds
    # One signature among several, as a later Engine may send more.
    clock_at(monkeypatch, 0)
    assert is_from_xrio(SECRET, headers_of(webhook_signature=f"v1,bm90IGEgc2lnbmF0dXJl {SIGNATURE}"), BODY)


@pytest.mark.parametrize(
    ("seconds", "secret", "headers", "body"),
    [
        pytest.param(0, SECRET, headers_of(), b'{"test": 2432232315}', id="a body altered"),
        pytest.param(0, SECRET, headers_of(webhook_id="msg_other"), BODY, id="another id"),
        pytest.param(0, SECRET, headers_of(webhook_timestamp="1614265331"), BODY, id="another timestamp"),
        pytest.param(301, SECRET, headers_of(), BODY, id="too old"),
        pytest.param(-301, SECRET, headers_of(), BODY, id="too new"),
        pytest.param(0, "whsec_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", headers_of(), BODY, id="another secret"),
        pytest.param(0, SECRET, headers_of(webhook_timestamp="1614265330.0"), BODY, id="a timestamp that is no number"),
        # Two that int() reads as the example's time, each signed over: the ASCII digits' check alone refuses them.
        pytest.param(
            0,
            SECRET,
            headers_of(webhook_timestamp=" 1614265330", webhook_signature=signed_over(ID, " 1614265330")),
            BODY,
            id="a timestamp after a space",
        ),
        pytest.param(
            0,
            SECRET,
            headers_of(
                webhook_timestamp="\uff11\uff16\uff11\uff14\uff12\uff16\uff15\uff13\uff13\uff10",
                webhook_signature=signed_over(ID, "\uff11\uff16\uff11\uff14\uff12\uff16\uff15\uff13\uff13\uff10"),
            ),
            BODY,
            id="a timestamp in fullwidth digits",
        ),
        pytest.param(0, SECRET, headers_of(webhook_signature=f"v2{SIGNATURE[2:]}"), BODY, id="another scheme"),
        # Signed over what a check without its test of the id would sign, so that that test alone refuses it.
        pytest.param(
            0,
            SECRET,
            {"webhook-timestamp": TIMESTAMP, "webhook-signature": signed_over("None", TIMESTAMP)},
            BODY,
            id="no id",
        ),
        pytest.param(0, SECRET, {"webhook-id": ID, "webhook-signature": SIGNATURE}, BODY, id="no timestamp"),
        pytest.param(0, SECRET, {"webhook-id": ID, "webhook-timestamp": TIMESTAMP}, BODY, id="no signature"),
    ],
)
def test_refuses_the_example_altered_too_old_or_too_new_under_another_secret_or_without_a_header(
    monkeypatch: pytest.MonkeyPatch, seconds: int, secret: str, headers: dict[str, str], body: bytes
) -> None:
    clock_at(monkeypatch, seconds)
    assert not is_from_xrio(secret, headers, body)
