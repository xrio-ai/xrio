# SPDX-License-Identifier: MIT
"""Where the client finds the Engine's key file, and what it takes from it."""

import os
import sys
from pathlib import Path
from typing import NoReturn

import pytest

from xrio import KeyFileError
from xrio._key_file import FILE_NAME, default_state_directory, read_key

# 32 bytes in base64url, as the Engine writes a key.
KEY = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_abcde"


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
    write_key(tmp_path, "B" * 43)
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
    "content", ["", "short", f"{KEY}!", f"{KEY} {KEY}", " " * 1024 + KEY, f"\x85{KEY}", f"{KEY}\x1c"]
)
def test_refuses_a_file_that_holds_no_key_without_saying_what_it_holds(tmp_path: Path, content: str) -> None:
    write_key(tmp_path, content)
    with pytest.raises(KeyFileError, match=r"holds no key$") as raised:
        read_key(tmp_path)
    assert KEY not in str(raised.value)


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
