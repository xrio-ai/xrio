# SPDX-License-Identifier: MIT
"""Where the client finds the Engine's key file, and what it takes from it.

It also holds the tests of the one form of every key a client sends, the key file's and one given alike, one of
them against a real Engine.
"""

import base64
import os
import re
import string
import sys
from pathlib import Path
from typing import NoReturn

import httpx
import pytest
from conftest import REPOSITORY, Engine
from hypothesis import given
from hypothesis import strategies as st

from xrio import KeyFileError
from xrio._key_file import _KEY, FILE_NAME, KEY_FORM, default_state_directory, is_engine_key, read_key

# 32 bytes in base64url, as the Engine writes a key.
KEY = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_abcdQ"


def write_key(state_directory: Path, content: str) -> Path:
    state_directory.mkdir(exist_ok=True)
    path = state_directory / FILE_NAME
    path.write_text(content)
    path.chmod(0o600)
    return path


def test_reads_the_key_with_the_whitespace_around_it(tmp_path: Path) -> None:
    write_key(tmp_path, f"  {KEY}\n")
    assert read_key(tmp_path) == KEY


def test_takes_a_byte_order_mark_and_other_unicode_whitespace_around_the_key_as_the_engine_does(tmp_path: Path) -> None:
    write_key(tmp_path, f"\ufeff{KEY}\u00a0\n")
    assert read_key(tmp_path) == KEY


@pytest.mark.skipif(sys.platform == "win32", reason="Windows has no modes for other users")
@pytest.mark.parametrize("mode", [0o640, 0o604, 0o620])
def test_refuses_a_file_other_users_may_read_or_change_as_the_engine_does(tmp_path: Path, mode: int) -> None:
    write_key(tmp_path, KEY).chmod(mode)
    with pytest.raises(KeyFileError, match="can be read or changed by other users"):
        read_key(tmp_path)


@pytest.mark.skipif(
    sys.platform == "win32", reason="the test makes a symbolic link, which Windows lets only some users make"
)
def test_reads_a_state_directory_with_a_link_and_a_parent_as_the_system_and_the_engine_read_it(
    tmp_path: Path,
) -> None:
    # The Engine opens "link/.." as the system reads it: the parent of where the link leads, not tmp_path itself.
    (tmp_path / "elsewhere" / "inside").mkdir(parents=True)
    (tmp_path / "link").symlink_to(tmp_path / "elsewhere" / "inside")
    write_key(tmp_path, "E" * 43)
    write_key(tmp_path / "elsewhere", KEY)
    assert read_key(f"{tmp_path}/link/..") == KEY


def test_refuses_a_state_directory_that_does_not_exist(tmp_path: Path) -> None:
    with pytest.raises(KeyFileError, match=r"state directory .* does not exist: start the Engine"):
        read_key(tmp_path / "missing")


def test_refuses_a_missing_file_saying_how_to_make_one(tmp_path: Path) -> None:
    with pytest.raises(KeyFileError, match="does not exist: start the Engine with xrio serve"):
        read_key(tmp_path)


# U+0085 and U+001C are white space to Python, but not to JavaScript's trim, so the Engine refuses them.
@pytest.mark.parametrize(
    "content",
    [
        "",
        "short",
        f"{KEY}!",
        f"{KEY} {KEY}",
        " " * 1024 + KEY,
        f"\x85{KEY}",
        f"{KEY}\x1c",
        f"{KEY[:42]}e",
        f"{KEY[:42]}=",
    ],
)
def test_refuses_a_file_that_holds_no_key_without_saying_what_it_holds(tmp_path: Path, content: str) -> None:
    write_key(tmp_path, content)
    # An Engine's key ends in one of the 16 characters a 32 bytes' encoding ends in, which the refusal names.
    with pytest.raises(
        KeyFileError, match=r"holds no key, which is 32 bytes in base64url .* A E I M Q U Y c g k o s w 0 4 8$"
    ) as raised:
        read_key(tmp_path)
    assert KEY not in str(raised.value)
    assert not content.strip() or content.strip() not in str(raised.value)


@pytest.mark.skipif(sys.platform == "win32", reason="Windows does not open with O_NOFOLLOW")
def test_refuses_a_symbolic_link_without_following_it(tmp_path: Path) -> None:
    target = write_key(tmp_path / "elsewhere", KEY)
    (tmp_path / FILE_NAME).symlink_to(target)
    with pytest.raises(KeyFileError, match="it is a symbolic link"):
        read_key(tmp_path)


@pytest.mark.skipif(sys.platform == "win32", reason="Windows has no named pipes in its file system")
def test_refuses_a_named_pipe_without_waiting_for_a_writer(tmp_path: Path) -> None:
    os.mkfifo(tmp_path / FILE_NAME)
    with pytest.raises(KeyFileError, match="is not a regular file"):
        read_key(tmp_path)


def test_refuses_a_directory(tmp_path: Path) -> None:
    (tmp_path / FILE_NAME).mkdir()
    with pytest.raises(KeyFileError, match="is not a regular file"):
        read_key(tmp_path)


def test_the_state_directory_is_the_one_xrio_state_directory_names(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # As written: the system reads it when the key file is opened.
    monkeypatch.setenv("XRIO_STATE_DIRECTORY", f"{tmp_path}/link/..")
    assert default_state_directory() == f"{tmp_path}/link/.."


@pytest.mark.skipif(sys.platform == "darwin", reason="macOS keeps an application's data in its own folder")
def test_the_state_directory_is_in_xdg_data_home_when_it_is_absolute_and_else_in_home(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("XRIO_STATE_DIRECTORY", raising=False)
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path / "data"))
    assert default_state_directory() == str(tmp_path / "data" / "xrio")
    monkeypatch.setenv("XDG_DATA_HOME", f"{tmp_path}/link/..")
    assert default_state_directory() == f"{tmp_path}/link/../xrio"
    monkeypatch.delenv("XDG_DATA_HOME")
    monkeypatch.setenv("HOME", f"{tmp_path}/link/..")
    assert default_state_directory() == f"{tmp_path}/link/../.local/share/xrio"
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    for ignored in ["", "relative/data"]:
        monkeypatch.setenv("XDG_DATA_HOME", ignored)
        assert default_state_directory() == str(tmp_path / "home" / ".local" / "share" / "xrio")


@pytest.mark.parametrize("home", ["", "relative/home"])
def test_refuses_a_default_state_directory_made_from_a_relative_home(
    home: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("XRIO_STATE_DIRECTORY", raising=False)
    monkeypatch.delenv("XDG_DATA_HOME", raising=False)
    monkeypatch.setenv("HOME", home)
    with pytest.raises(KeyFileError, match="HOME, which is not an absolute path"):
        default_state_directory()


@pytest.mark.skipif(sys.platform == "darwin", reason="macOS keeps an application's data in its own folder")
@pytest.mark.skipif(sys.platform == "win32", reason="Windows has no account database for pwd to read")
def test_takes_the_accounts_home_folder_when_home_is_unset(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("XRIO_STATE_DIRECTORY", raising=False)
    monkeypatch.delenv("XDG_DATA_HOME", raising=False)
    monkeypatch.delenv("HOME")
    # The account database's entry for this user, which the Engine's lookup reads too without HOME.
    import pwd  # noqa: PLC0415 (a module of the systems this test runs on alone)

    home = pwd.getpwuid(os.geteuid()).pw_dir
    assert default_state_directory() == f"{home}/.local/share/xrio"


@pytest.mark.skipif(sys.platform != "linux", reason="Linux lets a name be any bytes; other systems refuse one")
def test_refuses_a_state_directory_whose_name_is_not_utf_8(tmp_path: Path) -> None:
    named = os.fsencode(tmp_path) + b"/\xff"
    os.mkdir(named)  # noqa: PTH102 (a name of bytes, which pathlib cannot hold)
    with pytest.raises(KeyFileError, match="not UTF-8"):
        read_key(os.fsdecode(named))


@pytest.mark.skipif(sys.platform != "darwin", reason="only macOS keeps an application's data in its own folder")
def test_the_state_directory_is_in_application_support_on_macos(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("XRIO_STATE_DIRECTORY", raising=False)
    monkeypatch.setenv("HOME", str(tmp_path))
    assert default_state_directory() == str(tmp_path / "Library" / "Application Support" / "xrio")


@pytest.mark.skipif(sys.platform == "win32", reason="Windows has no account database for pwd to read")
def test_refuses_a_default_state_directory_with_no_home_to_be_found(monkeypatch: pytest.MonkeyPatch) -> None:
    import pwd  # noqa: PLC0415 (a module of the systems this test runs on alone)

    def no_entry(uid: int) -> NoReturn:
        raise KeyError(uid)

    # No HOME, and no entry of this user's in the account database, as in some containers.
    monkeypatch.delenv("XRIO_STATE_DIRECTORY", raising=False)
    monkeypatch.delenv("XDG_DATA_HOME", raising=False)
    monkeypatch.delenv("HOME", raising=False)
    monkeypatch.setattr(pwd, "getpwuid", no_entry)
    with pytest.raises(KeyFileError, match="HOME is unset"):
        default_state_directory()


BASE64URL = string.ascii_letters + string.digits + "-_"
"""The characters of base64url, as RFC 4648 writes them."""


LAST = frozenset(KEY_FORM.rsplit("the last one of ", 1)[1].split())
"""The 16 characters a key ends in, read from the words the drift test holds to the Engine's document."""

OUTSIDE_ASCII = "\u00e9\u00df\u00b2\u0663"
"""A letter, a letter, a digit and a digit outside ASCII, é, ß, ² and ٣, each of which a ``str`` pattern's ``\\w``
takes, and the form does not."""


@given(st.binary(min_size=32, max_size=32))
def test_every_encoding_of_32_bytes_is_a_key(made: bytes) -> None:
    # As the Engine makes a key: 32 random bytes in base64url without padding.
    assert is_engine_key(base64.urlsafe_b64encode(made).rstrip(b"=").decode())


@given(st.text(alphabet=BASE64URL, min_size=40, max_size=46) | st.text(min_size=40, max_size=46))
def test_a_key_is_the_encoding_of_32_bytes_and_nothing_else(text: str) -> None:
    # A text the form takes is all base64url and decodes to 32 bytes that encode back to it; any other is refused.
    # The text is drawn from base64url and from all of Unicode, which it samples: the test below tries each place.
    decoded, written = b"", ""
    if set(text) <= set(BASE64URL):
        try:
            decoded = base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))
            written = base64.urlsafe_b64encode(decoded).rstrip(b"=").decode()
        except ValueError:
            decoded, written = b"", ""
    assert is_engine_key(text) == (len(decoded) == 32 and written == text)


VISIBLE_ASCII = "".join(map(chr, range(0x21, 0x7F)))
"""Every visible ASCII character, each of which a header can carry."""


def one_at(character: str, place: int) -> str:
    """A key of 43 ``A``s, in the form, but for ``character`` at ``place``."""
    return "A" * place + character + "A" * (42 - place)


def test_a_key_holds_base64url_alone_at_each_place() -> None:
    # Every visible ASCII character, and letters and digits outside ASCII, at each of a key's 43 places, is taken only
    # where base64url has it there, the last place taking the 16 the form's words name alone; and only 43 characters.
    assert len(LAST) == 16
    for character in VISIBLE_ASCII + OUTSIDE_ASCII:
        for place in range(43):
            expected = character in BASE64URL and (place < 42 or character in LAST)
            assert is_engine_key(one_at(character, place)) == expected, (character, place)
    assert not is_engine_key("A" * 42)
    assert not is_engine_key("A" * 44)


def test_a_key_is_held_to_the_pattern_of_the_contracts_engine_key() -> None:
    # The contract's EngineKey holds a key to one regular expression, from its start to its end. The client's is that
    # one, read from the contract's own source, so that a change to that expression fails here, whatever it is.
    source = (REPOSITORY / "packages" / "contract" / "src" / "EngineKey.ts").read_text()
    assert re.findall(r"Schema\.isPattern\(/\^(.*?)\$/u,", source) == [_KEY.pattern]


def test_takes_a_key_exactly_when_the_engine_reads_it_as_in_the_form(engine: Engine) -> None:
    # The Engine's refusal says whether it read a key as in the form, by the contract's own rule, so this holds the
    # client's pattern to the rule the Engine runs: every visible ASCII character at a key's first, a middle and its
    # last place, keys a character short and long, and a key padded, each sent past the client as it is.
    keys = [one_at(character, place) for character in VISIBLE_ASCII for place in (0, 21, 42)]
    with httpx.Client(base_url=engine.url, trust_env=False) as raw:
        for key in [*keys, "A" * 42, "A" * 44, f"{'A' * 43}=", f"{'A' * 43}=="]:
            response = raw.get("/v1/health", headers={"Authorization": f"Bearer {key}"})
            assert response.status_code == 401, key
            message = response.json()["error"]["message"]
            in_form = message == "The key is not the key in this Engine's key file"
            assert in_form or message.startswith("The key is not in the form of an Engine's key, "), message
            assert is_engine_key(key) == in_form, key
