# SPDX-License-Identifier: MIT
"""Where the client finds the Engine's key file, and what it takes from it.

It also holds the tests of the one form of every key a client sends, the key file's and one given alike, one of
them against a real Engine.
"""

import base64
import contextlib
import errno
import json
import os
import platform
import re
import shutil
import string
import subprocess
import sys
import threading
import time
from collections.abc import Callable, Iterator
from multiprocessing.connection import Client, Listener
from pathlib import Path
from typing import Any, NoReturn

import httpx
import pytest
from conftest import (
    REPOSITORY,
    Engine,
    OnWindows,
    absolute_link_or_skip,
    icacls,
    link_or_skip,
    place_of,
    reason_of,
    spellings_at,
    write_key,
)
from hypothesis import given
from hypothesis import strategies as st

from xrio import AsyncXrio, KeyFileError, Xrio
from xrio import _key_file as key_file_module
from xrio._key_file import (
    _KEY,
    _MAX_BYTES,
    DATA_HOME_VARIABLE,
    FILE_NAME,
    KEY_FORM,
    STATE_DIRECTORY_VARIABLE,
    RelativeHome,
    StateDirectoryMade,
    UnreadableFolder,
    _c_library,
    _real_path,
    default_state_directory,
    default_state_directory_of,
    is_engine_key,
    read_key,
)

# 32 bytes in base64url, as the Engine writes a key.
KEY = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_abcdQ"


def path_named(base: Path, name: bytes) -> str:
    """The path of the folder in ``base`` whose name is the bytes ``name``, as the system's own text for it.

    On POSIX by its bytes, which any locale can give, and which need not be UTF-8; on Windows by their text as UTF-8,
    which a legacy code page would read the bytes as other text in.
    """
    if sys.platform == "win32":
        return str(base / name.decode())
    return os.fsdecode(os.fsencode(base) + b"/" + name)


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
    with pytest.raises(KeyFileError, match="has a mode that gives the group or other users rights to it"):
        read_key(tmp_path)


ON_WINDOWS = pytest.mark.skipif(sys.platform != "win32", reason="Windows keeps who may read a file in its access list")


@ON_WINDOWS
def test_on_windows_refuses_a_file_whose_access_list_lets_users_read_it_as_the_engine_does(tmp_path: Path) -> None:
    icacls(write_key(tmp_path, KEY), "/grant", "*S-1-5-32-545:(R)")
    refusal = "is one the Engine refuses: other users may read it (its access list lets S-1-5-32-545 (Users) read it)"
    with pytest.raises(KeyFileError, match=re.escape(refusal) + "$"):
        read_key(tmp_path)


@ON_WINDOWS
def test_on_windows_refuses_a_file_whose_access_list_keeps_no_other_owner_out(tmp_path: Path) -> None:
    # Without its OWNER RIGHTS entry, an owner other than this user could change the list and give itself any right.
    icacls(write_key(tmp_path, KEY), "/remove:g", "*S-1-3-4")
    refusal = "its owner may change its access list, since no OWNER RIGHTS entry keeps it out"
    with pytest.raises(KeyFileError, match=re.escape(refusal) + "$"):
        read_key(tmp_path)


@ON_WINDOWS
def test_on_windows_refuses_a_junction_at_the_key_files_name_without_reading_where_it_leads(tmp_path: Path) -> None:
    write_key(tmp_path / "elsewhere", KEY)
    junction = tmp_path / "state" / FILE_NAME
    junction.parent.mkdir()
    subprocess.run(
        ["cmd", "/c", "mklink", "/J", str(junction), str(tmp_path / "elsewhere")], check=True, capture_output=True
    )
    with pytest.raises(KeyFileError, match=re.escape("cannot be read: it is a symbolic link or a junction") + "$"):
        read_key(tmp_path / "state")


@ON_WINDOWS
def test_on_windows_refuses_a_link_put_at_the_key_files_name_as_it_is_opened_and_reads_nothing_it_names(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Right before the client opens the file, it is replaced by a link to another private key file: the open, made
    # once with no link followed, finds the link and reads nothing of what it names. The link is put there by
    # whichever open the client makes, Python's own or Windows' through the client's calls.
    path = write_key(tmp_path / "state", KEY)
    elsewhere = write_key(tmp_path / "elsewhere", "E" * 43)
    swapped: list[str] = []

    def swap(name: str) -> None:
        if not swapped and name.endswith(FILE_NAME):
            path.unlink()
            link_or_skip(path, elsewhere)
            swapped.append(name)

    python_open = os.open

    def open_after_swap(name: str, flags: int, mode: int = 0o777) -> int:
        swap(os.fspath(name))
        return python_open(name, flags, mode)

    monkeypatch.setattr(os, "open", open_after_swap)
    calls = getattr(key_file_module, "windows_calls", lambda: None)()
    if calls is not None:

        def windows_open_after_swap(name: str, backup: bool) -> int:  # noqa: FBT001 (as Windows' own open takes it)
            swap(name)
            return int(calls.open(name, backup))

        monkeypatch.setattr(key_file_module, "windows_calls", lambda: calls._replace(open=windows_open_after_swap))
    with pytest.raises(KeyFileError, match=re.escape("cannot be read: it is a symbolic link or a junction") + "$"):
        read_key(tmp_path / "state")
    assert swapped


NO_CTYPES_REFUSAL = (
    "No key was given, and the Engine's key file cannot be checked: this Python cannot call Windows' own functions "
    "through ctypes, so the file's access list cannot be read. Give the client its key"
)
"""Where Windows' own calls cannot be made, the refusal of every key file, before any state directory is looked for."""


def in_a_child(script: str, *arguments: str, environment: dict[str, str] | None = None) -> str:
    """What a child Python running ``script`` prints, which it writes as UTF-8 whatever the system's code page."""
    variables = dict(os.environ if environment is None else environment, PYTHONIOENCODING="utf-8")
    done = subprocess.run([sys.executable, "-c", script, *arguments], env=variables, capture_output=True, check=False)
    assert done.returncode == 0, done.stderr.decode("utf-8", "replace")
    return done.stdout.decode("utf-8").strip()


@ON_WINDOWS
@pytest.mark.parametrize("local_app_data", [True, False], ids=["LOCALAPPDATA names a folder", "LOCALAPPDATA unset"])
def test_on_windows_without_ctypes_refuses_the_default_key_file_where_userprofile_is_unset(
    tmp_path: Path,
    local_app_data: bool,  # noqa: FBT001 (a parameter of the case)
) -> None:
    # A Python without ctypes cannot ask Windows for the profile's folder nor check a key file: whether a default
    # could be made from LOCALAPPDATA or none could be made at all, the client says to give it its key, the one way
    # on, rather than to name a folder whose key file it could not check either. In a folder whose name is outside
    # ASCII, as a user's profile often is.
    local = tmp_path / "Ren\u00e9"
    (local / "xrio" / "State").mkdir(parents=True)
    write_key(local / "xrio" / "State", KEY)
    environment = {
        name: value
        for name, value in os.environ.items()
        if name not in ("USERPROFILE", "LOCALAPPDATA", STATE_DIRECTORY_VARIABLE)
    }
    if local_app_data:
        environment["LOCALAPPDATA"] = str(local)
    script = (
        "import sys\n"
        "sys.modules['ctypes'] = None\n"
        "from xrio import KeyFileError, Xrio\n"
        "try:\n"
        "    Xrio('http://127.0.0.1:2')\n"
        "except KeyFileError as refused:\n"
        "    print(refused)\n"
    )
    assert in_a_child(script, environment=environment) == NO_CTYPES_REFUSAL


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


def test_refuses_a_symbolic_link_without_following_it(tmp_path: Path) -> None:
    target = write_key(tmp_path / "elsewhere", KEY)
    link_or_skip(tmp_path / FILE_NAME, target)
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
@pytest.mark.skipif(sys.platform == "win32", reason="Windows keeps an application's data in its own folder")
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


HOME_VARIABLE = "USERPROFILE" if sys.platform == "win32" else "HOME"
"""The variable this system's home folder is read from, as Node reads it."""

USABLE_HOME = "a fully qualified path, with a drive or a share" if sys.platform == "win32" else "an absolute path"
"""What this system's refusal of a home folder asks for: on Windows a path from the drive's root is absolute too."""


@pytest.mark.parametrize("home", ["", "relative/home"])
def test_refuses_a_default_state_directory_made_from_a_relative_home(
    home: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("XRIO_STATE_DIRECTORY", raising=False)
    monkeypatch.delenv("XDG_DATA_HOME", raising=False)
    monkeypatch.delenv("LOCALAPPDATA", raising=False)
    monkeypatch.setenv(HOME_VARIABLE, home)
    with pytest.raises(KeyFileError, match=f"{HOME_VARIABLE}, which is not {USABLE_HOME}"):
        default_state_directory()


def test_on_windows_the_state_directory_is_in_localappdata_and_else_in_the_profiles_folder(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Windows' own variables alone: neither HOME, which Git's shell sets there and Node does not read, nor
    # XDG_DATA_HOME is read.
    monkeypatch.setattr(key_file_module, "sys", OnWindows)
    monkeypatch.delenv("XRIO_STATE_DIRECTORY", raising=False)
    monkeypatch.setenv("HOME", "C:\\Users\\other")
    monkeypatch.setenv("XDG_DATA_HOME", "D:\\data")
    monkeypatch.setenv("USERPROFILE", "C:\\Users\\u")
    monkeypatch.setenv("LOCALAPPDATA", "D:\\Local")
    assert default_state_directory() == "D:\\Local\\xrio\\State"
    # Unset, empty, relative or drive-relative, it is not read, so that the folder does not move with the
    # current drive.
    for ignored in [
        None,
        "",
        "Local",
        "D:Local",
        "\\Local",
        "\\\\fileserver",
        "\\\\fileserver\\",
        "\\\\?\\UNC\\fileserver",
        "\\\\.\\UNC\\fileserver\\",
    ]:
        if ignored is None:
            monkeypatch.delenv("LOCALAPPDATA")
        else:
            monkeypatch.setenv("LOCALAPPDATA", ignored)
        assert default_state_directory() == "C:\\Users\\u\\AppData\\Local\\xrio\\State", ignored


@pytest.mark.parametrize("home", ["", "Users\\u", "\\Users\\u", "C:Users\\u"])
def test_on_windows_refuses_a_default_state_directory_made_from_a_profile_folder_not_fully_qualified(
    home: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(key_file_module, "sys", OnWindows)
    monkeypatch.delenv("XRIO_STATE_DIRECTORY", raising=False)
    monkeypatch.delenv("LOCALAPPDATA", raising=False)
    monkeypatch.setenv("HOME", "C:\\Users\\u")
    monkeypatch.setenv("USERPROFILE", home)
    with pytest.raises(KeyFileError, match="USERPROFILE, which is not a fully qualified path, with a drive or a share"):
        default_state_directory()


def test_on_windows_refuses_a_default_state_directory_with_no_profile_folder_to_be_found(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # With no USERPROFILE, Node asks Windows for the profile's folder, and so does the client, never reading
    # HOMEDRIVE and HOMEPATH, as Python's own lookup does. Off Windows the lookup finds none, as when Windows gives
    # none.
    monkeypatch.setattr(key_file_module, "sys", OnWindows)
    monkeypatch.setattr(key_file_module, "profile_folder", lambda: None)
    monkeypatch.delenv("XRIO_STATE_DIRECTORY", raising=False)
    monkeypatch.delenv("LOCALAPPDATA", raising=False)
    monkeypatch.delenv("USERPROFILE", raising=False)
    monkeypatch.setenv("HOME", "C:\\Users\\u")
    monkeypatch.setenv("HOMEDRIVE", "C:")
    monkeypatch.setenv("HOMEPATH", "\\Users\\u")
    with pytest.raises(KeyFileError, match="USERPROFILE is unset and Windows gives no profile's folder"):
        default_state_directory()


@pytest.mark.skipif(sys.platform != "win32", reason="only Windows gives a profile's folder")
def test_on_windows_with_no_userprofile_takes_the_profiles_folder_node_takes(monkeypatch: pytest.MonkeyPatch) -> None:
    # Node's own home folder without USERPROFILE, which it asks Windows for, beside the client's.
    environment = {name: value for name, value in os.environ.items() if name not in ("USERPROFILE", "LOCALAPPDATA")}
    node = subprocess.run(
        ["node", "-e", "process.stdout.write(require('os').homedir())"],
        env=environment,
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=True,
    ).stdout
    monkeypatch.delenv("XRIO_STATE_DIRECTORY", raising=False)
    monkeypatch.delenv("USERPROFILE", raising=False)
    monkeypatch.delenv("LOCALAPPDATA", raising=False)
    assert node
    assert default_state_directory() == f"{node}\\AppData\\Local\\xrio\\State"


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
def test_refuses_a_state_directory_that_resolves_to_a_name_that_is_not_utf_8(tmp_path: Path) -> None:
    # The name given is plain ASCII, so only the check of the name it resolves to, through the link, refuses it.
    named = os.fsencode(tmp_path) + b"/\xff"
    os.mkdir(named)  # noqa: PTH102 (a name of bytes, which pathlib cannot hold)
    write_key(Path(os.fsdecode(named)), KEY)
    (tmp_path / "link").symlink_to(os.fsdecode(named))
    # The name as the refusal writes it, by repr, which a folder's own quote can change.
    with pytest.raises(
        KeyFileError, match=re.escape(f"{str(tmp_path / 'link')!r} resolves to a name that is not UTF-8")
    ):
        read_key(tmp_path / "link")


UNUSABLE = {"a NUL character": "\x00", "U+FFFD": "\ufffd", "a lone surrogate": "\udcff"}
"""What the Engine refuses in a state directory beside an empty one: ``\\udcff`` is how Python reads the byte
``0xff``, which is not UTF-8 and which Node reads as U+FFFD."""


def _contract_clause(name: str) -> str:
    """The text of the contract's constant ``name``, read from its source, where it is string literals joined by +."""
    source = (REPOSITORY / "packages" / "contract" / "src" / "StateDirectory.ts").read_text(encoding="utf-8")
    written = re.search(rf'^export const {name} =((?:\s*\+?\s*"[^"\n]*")+)$', source, re.MULTILINE)
    assert written is not None, name
    return "".join(json.loads(part) for part in re.findall(r'"[^"\n]*"', written.group(1)))


MEANING = _contract_clause("replacementMeaning")
"""Why a path holding U+FFFD is refused, in the contract's words, which every such refusal says."""

REFUSED = re.escape(
    f"is empty or holds a NUL character, U+FFFD or bytes that are not UTF-8, as xrio would not take one: {MEANING}"
)
"""The refusal of a state directory the Engine would not take, as a pattern."""


def _with_a_key_where_it_can_be(directory: str) -> None:
    # A folder there with a key file in it, where the system can name one, so that only the refusal stops the read.
    with contextlib.suppress(OSError, ValueError):
        write_key(Path(directory), KEY)


@pytest.mark.parametrize("held", UNUSABLE.values(), ids=UNUSABLE.keys())
def test_refuses_a_given_state_directory_the_engine_would_not_take(held: str, tmp_path: Path) -> None:
    directory = f"{tmp_path}/state{held}"
    _with_a_key_where_it_can_be(directory)
    with pytest.raises(KeyFileError, match=REFUSED):
        read_key(directory)


@pytest.mark.parametrize("client", [Xrio, AsyncXrio])
def test_refuses_a_state_directory_given_empty_and_reads_no_other(
    client: type[Xrio | AsyncXrio], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # An empty one is not one left out: the Engine refuses it, so the client reads neither the directory that
    # XRIO_STATE_DIRECTORY names, which holds a key, nor the working directory, which holds one too.
    write_key(tmp_path / "named", KEY)
    write_key(tmp_path, KEY)
    monkeypatch.setenv(STATE_DIRECTORY_VARIABLE, str(tmp_path / "named"))
    monkeypatch.chdir(tmp_path)
    with pytest.raises(KeyFileError, match=REFUSED):
        client("http://127.0.0.1:41231", state_directory="")


@pytest.mark.skipif(sys.platform == "win32", reason="Windows gives the environment as text, not as bytes")
@pytest.mark.parametrize("held", [b"\xef\xbf\xbd", b"\xff"], ids=["U+FFFD", "not UTF-8"])
def test_refuses_a_state_directory_xrio_state_directory_names_that_the_engine_would_not_take(
    held: bytes, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # No environment variable holds a NUL character, and none set is empty, which is one left unset.
    directory = os.fsdecode(os.fsencode(tmp_path) + b"/state" + held)
    _with_a_key_where_it_can_be(directory)
    monkeypatch.setenv(STATE_DIRECTORY_VARIABLE, directory)
    with pytest.raises(KeyFileError, match=REFUSED):
        read_key(default_state_directory())


def test_refuses_a_state_directory_the_system_cannot_name(tmp_path: Path) -> None:
    # An unpaired surrogate that is no byte Python could not read: on POSIX the system cannot write it in a name;
    # on Windows it is no UTF-8, which Node reads as U+FFFD. The Engine refuses it either way.
    refusal = "holds a NUL character, U\\+FFFD" if sys.platform == "win32" else "which no name in UTF-8 can hold"
    with pytest.raises(KeyFileError, match=refusal):
        read_key(f"{tmp_path}/state\ud800")


def test_reads_a_state_directory_given_with_a_surrogate_pair_as_the_character_it_stands_for(tmp_path: Path) -> None:
    # A pair as two code points, as chr or the pair's two escapes make it, unlike the character itself, names the
    # directory of the one character, which the Engine takes; each half alone is refused, by the running system's
    # own refusal of it.
    high, low = chr(0xD83D), chr(0xDE00)
    assert len(high + low) == 2
    write_key(Path(path_named(tmp_path, b"state\xf0\x9f\x98\x80")), KEY)
    assert read_key(f"{tmp_path}/state{high}{low}") == KEY
    refusal = "holds a NUL character, U\\+FFFD" if sys.platform == "win32" else "which no name in UTF-8 can hold"
    for half in [high, low]:
        with pytest.raises(KeyFileError, match=refusal):
            read_key(f"{tmp_path}/state{half}")


@pytest.mark.skipif(
    platform.libc_ver()[0] != "glibc", reason="glibc's realpath, as the Engine's, reads a long name by parts"
)
def test_reads_a_state_directory_whose_name_is_longer_than_the_system_takes_whole(tmp_path: Path) -> None:
    # The system refuses to look up a name past its limit at once, which glibc's realpath, the one the Engine's
    # calls, reads a part at a time; so the key of the short folder it names is read.
    write_key(tmp_path, KEY)
    (tmp_path / "sub").mkdir()
    long = str(tmp_path) + "/sub/.." * 700
    with pytest.raises(OSError, match="too long"):
        os.stat(long)  # noqa: PTH116 (the name as written, as the client asks for it)
    assert read_key(long) == KEY


def test_finds_no_c_library_to_call_on_windows(monkeypatch: pytest.MonkeyPatch) -> None:
    # Windows has no realpath(3), and there ctypes.CDLL(None) raises TypeError rather than open the process's own
    # symbols; the lookup gives None without trying, so that the tests' conditions on it, read as this file is
    # collected, hold there too.
    monkeypatch.setattr(sys, "platform", "win32")
    _c_library.cache_clear()
    try:
        assert _c_library() is None
    finally:
        monkeypatch.undo()
        _c_library.cache_clear()


@pytest.mark.skipif(sys.platform == "win32", reason="Windows reads a .. by the name's text, as the Engine there does")
@pytest.mark.skipif(_c_library() is None, reason="Python cannot call the C library here, a stated limit")
def test_refuses_a_state_directory_past_the_systems_limit_that_goes_up_from_a_file(tmp_path: Path) -> None:
    # The C library's realpath, the Engine's, refuses it: glibc's reads the name a part at a time and meets the folder
    # that is not one, and macOS's refuses the name as too long; Python's own realpath, on 3.10 to 3.12, would read the
    # folder above, whose key it would take.
    write_key(tmp_path, KEY)
    (tmp_path / "sub").mkdir()
    (tmp_path / "marker").write_text("")
    with pytest.raises(KeyFileError, match="cannot be read"):
        read_key(str(tmp_path) + "/sub/.." * 700 + "/marker/..")


@pytest.mark.skipif(sys.platform == "win32", reason="Windows reads a .. by the name's text, as the Engine there does")
@pytest.mark.skipif(
    sys.platform != "darwin" and platform.libc_ver()[0] != "glibc",
    reason="glibc's and macOS's realpath are the C libraries whose reading of the name is known",
)
@pytest.mark.skipif(_c_library() is None, reason="Python cannot call the C library here, a stated limit")
def test_reads_a_state_directory_that_goes_up_from_a_file_as_the_c_library_does(tmp_path: Path) -> None:
    # glibc's realpath, the Engine's on Linux, refuses a folder in the name that is not one; macOS's, the Engine's
    # there, takes the file's own folder, whose key the client then reads, as the Engine would read it.
    write_key(tmp_path, KEY)
    (tmp_path / "marker").write_text("")
    name = str(tmp_path) + "/marker/.."
    if sys.platform == "darwin":
        assert read_key(name) == KEY
    else:
        with pytest.raises(KeyFileError, match="cannot be read"):
            read_key(name)


@pytest.mark.skipif(sys.platform == "win32", reason="Windows' resolver is not the C library's")
@pytest.mark.skipif(_c_library() is None, reason="Python cannot call the C library here, a stated limit")
def test_resolves_a_name_as_the_engines_realpath_does(tmp_path: Path) -> None:
    # The Engine resolves a state directory with Node's fs.promises.realpath, the C library's realpath by the symbol
    # Node's libuv imports: on macOS realpath$DARWIN_EXTSN in the arm64 builds of Node 26.14.0 read for it, from
    # nodejs.org and from Homebrew, where ctypes finds realpath. Each name resolves to the same bytes in both, the
    # folder's own case and form of a character included where the file system gives them, or is refused by both
    # with the same error. Names go both ways as bytes, so that any locale can run it.
    node = shutil.which("node")
    if node is None:
        # As a test that needs the Engine: skipped where only Python runs the tests, and a failure in CI.
        reason = "node is not on PATH, and the Engine's realpath is Node's"
        if os.environ.get("CI"):
            pytest.fail(reason)
        pytest.skip(reason)
    base = os.fsencode(tmp_path)
    for folder in (b"sub", b"state", b"caf\xc3\xa9"):
        Path(path_named(tmp_path, folder)).mkdir()
    (tmp_path / "marker").write_text("")
    (tmp_path / "here").symlink_to(".")
    (tmp_path / "first").symlink_to("state")
    (tmp_path / "second").symlink_to("first")
    names = [
        base + b"/state",
        base + b"/second",
        base + b"/missing",
        base + b"/marker/..",
        base + b"/marker/inside",
        base + b"/sub/.." * 700,
        base + b"/sub/.." * 700 + b"/marker/..",
        base + b"/here" * 50,
        base + b"/" + b"a" * 256,
        base + b"/STATE",
        # The folder's name in another form: e and a combining acute accent, where the folder's is one character.
        base + b"/cafe\xcc\x81",
    ]
    script = (
        "const { realpath } = require('fs/promises');"
        "const found = (bytes) => ({ path: bytes.toString('hex') });"
        "const refused = (error) => ({ code: error.code });"
        "const names = JSON.parse(process.argv[1]).map((name) => Buffer.from(name, 'hex'));"
        "Promise.all(names.map((name) => realpath(name, { encoding: 'buffer' }).then(found, refused)))"
        ".then((answers) => process.stdout.write(JSON.stringify(answers)))"
    )
    engines = json.loads(
        subprocess.run(
            [node, "-e", script, json.dumps([name.hex() for name in names])],
            capture_output=True,
            text=True,
            check=True,
        ).stdout
    )

    def clients(name: bytes) -> dict[str, str]:
        try:
            return {"path": os.fsencode(_real_path(os.fsdecode(name))).hex()}
        except OSError as error:
            # _real_path raises with the C library's own error number, so one without a number matches no code.
            return {"code": errno.errorcode.get(error.errno or 0, "no error number")}

    assert [clients(name) for name in names] == engines


@pytest.mark.skipif(sys.platform == "win32", reason="the C library's own count of links, which POSIX's realpath keeps")
def test_refuses_a_state_directory_that_follows_more_links_than_the_c_library_takes(tmp_path: Path) -> None:
    # Fifty passes through one link to its own folder, which the C library's realpath, the Engine's on Linux,
    # refuses as too many, where Python's own realpath takes it.
    write_key(tmp_path, KEY)
    (tmp_path / "here").symlink_to(".")
    with pytest.raises(KeyFileError, match="cannot be read"):
        read_key(str(tmp_path) + "/here" * 50)


@pytest.fixture
def served_pipe() -> Iterator[tuple[str, Callable[[], int]]]:
    """A named pipe of the test's own, served in a thread of this process, with how many connections it took.

    Once the test is done, the server is let go by one connection of its own,
    which is not counted.
    """
    name = f"xrio-python-door-{time.time_ns()}"
    address = f"\\\\.\\pipe\\{name}"
    connections = 0
    done = threading.Event()
    with Listener(address, family="AF_PIPE") as listener:

        def serve() -> None:
            nonlocal connections
            while True:
                with listener.accept():
                    if done.is_set():
                        return
                    connections += 1

        server = threading.Thread(target=serve, daemon=True)
        server.start()
        yield name, lambda: connections
        done.set()
        Client(address, family="AF_PIPE").close()
        server.join(10)


@ON_WINDOWS
def test_on_windows_refuses_a_pipe_named_as_the_state_directory_connecting_to_none(
    served_pipe: tuple[str, Callable[[], int]],
) -> None:
    # Named by any account, with no link made. In the pipe namespace and through this machine's share of pipes, the
    # table's two: refused by how Windows reads them, before the resolve, which would open the name and so connect.
    name, connections = served_pipe
    rows = {spelling["given"]: spelling for spelling in spellings_at(place_of("C:\\unused", name))}
    for state_directory in (f"\\\\.\\pipe\\{name}", f"\\\\localhost\\pipe\\{name}"):
        with pytest.raises(KeyFileError) as refused:
            read_key(state_directory)
        assert str(refused.value) == (
            f"No key was given, and the Engine's state directory {state_directory!r} is not read: "
            f"{reason_of(rows[state_directory])}. Give the client its key or another state directory"
        )
    # And in the extended form, whose `..` Windows reads as written and a normpath that reads that form by the text
    # reads out of the drive or the share: refused by the rule, or by Windows' own open, connecting to none.
    for state_directory in (f"\\\\?\\C:\\..\\pipe\\{name}", f"\\\\?\\UNC\\localhost\\C$\\..\\pipe\\{name}"):
        with pytest.raises(KeyFileError):
            read_key(state_directory)
    # Time for the pipe's server to take a connection any read made.
    time.sleep(1)
    assert connections() == 0


@ON_WINDOWS
def test_on_windows_refuses_a_link_to_a_pipe_at_the_state_directorys_name_connecting_to_none(
    served_pipe: tuple[str, Callable[[], int]], tmp_path: Path
) -> None:
    # Links at a state directory's name that lead to the pipe, by its name or through the share, which the resolve
    # would open as the pipe, and one stored as its path in Windows' object manager. Made first: on Windows os.symlink
    # asks whether its target is a folder, which opens the pipe, so the connections the reads may make are counted
    # from after the links are made.
    name, connections = served_pipe
    links = {link_name: tmp_path / link_name for link_name in ("by-name", "by-share")}
    link_or_skip(links["by-name"], Path(f"\\\\.\\pipe\\{name}"))
    link_or_skip(links["by-share"], Path(f"\\\\localhost\\pipe\\{name}"))
    # And one stored as the pipe's path in Windows' object manager, with one separator at its start.
    nt_link = tmp_path / "nt-link"
    nt_target = f"\\Device\\NamedPipe\\{name}"
    absolute_link_or_skip(nt_link, nt_target)
    # Time for the pipe's server to take the connections making the links made.
    time.sleep(1)
    made = connections()
    # Refused as links, read as themselves, before anything follows them.
    for link in (*links.values(), nt_link):
        assert_link_refused(link)
    # Time for the pipe's server to take a connection any read made.
    time.sleep(1)
    assert connections() == made


@ON_WINDOWS
def test_on_windows_refuses_a_state_directory_whose_holding_folder_another_account_may_change(tmp_path: Path) -> None:
    # Such an account could put a link to a pipe of its own at the state directory's name between the client's read
    # of it and its resolve: the folder is read, by its list and owner, before anything resolves the path.
    holder = tmp_path / "shared"
    holder.mkdir()
    icacls(holder, "/grant", "*S-1-5-32-545:(OI)(CI)(M)")
    state_directory = holder / "state"
    with pytest.raises(KeyFileError) as refused:
        read_key(state_directory)
    assert str(refused.value).startswith(
        f"No key was given, and the Engine's state directory {str(state_directory)!r} is not read: the folder it is "
        f"in, \\\\?\\{holder}: its access list lets S-1-5-32-545 (Users) add, rename or delete what it holds, so "
        "another account could put a link to a pipe of its own in its place"
    )


@ON_WINDOWS
def test_on_windows_takes_the_holding_folder_above_windows_reading_of_the_state_directory(tmp_path: Path) -> None:
    # Windows reads `<holder>\state\.` as `<holder>\state`, so the folder that holds it is `<holder>`, which Users may
    # change, and not `state` itself, which the path's text would give.
    holder = tmp_path / "shared"
    holder.mkdir()
    icacls(holder, "/grant", "*S-1-5-32-545:(OI)(CI)(M)")
    (holder / "state").mkdir()
    state_directory = f"{holder}\\state\\."
    with pytest.raises(KeyFileError) as refused:
        read_key(state_directory)
    assert str(refused.value).startswith(
        f"No key was given, and the Engine's state directory {state_directory!r} is not read: the folder it is in, "
        f"\\\\?\\{holder}: its access list lets S-1-5-32-545 (Users) add, rename or delete what it holds"
    )


LINK_AT_END = (
    "it is a link or a junction, so what the client's resolve opens at its end is what it leads to, which is not read "
    "before the client resolves it: name the folder it leads to, or give the client its key"
)
"""Why a state directory that is a link or a junction is refused on Windows."""


@ON_WINDOWS
def test_on_windows_refuses_a_state_directory_that_is_a_junction_or_a_link_to_a_folder_users_may_change(
    tmp_path: Path,
) -> None:
    # A folder whose holder lets Users change it, reached by a junction, which any account may make, and by a
    # symbolic link where this account may make one: another account could swap the folder for a link to a pipe of
    # its own before the resolve. Each is refused, read as itself, before anything follows it.
    shared = tmp_path / "shared"
    shared.mkdir()
    icacls(shared, "/grant", "*S-1-5-32-545:(OI)(CI)(M)")
    target = shared / "state"
    target.mkdir()
    junction = tmp_path / "junction"
    subprocess.run(["cmd", "/c", "mklink", "/J", str(junction), str(target)], check=True, capture_output=True)
    assert_link_refused(junction)
    # Last, since the case is skipped where this account may make no symbolic link.
    link = tmp_path / "link"
    link_or_skip(link, target)
    assert_link_refused(link)


def assert_link_refused(state_directory: Path) -> None:
    """``read_key`` refuses ``state_directory``, a link or a junction, as one."""
    with pytest.raises(KeyFileError) as refused:
        read_key(state_directory)
    assert str(refused.value) == (
        f"No key was given, and the Engine's state directory {str(state_directory)!r} is not read: {LINK_AT_END}. "
        "Give the client its key or another state directory"
    )


@ON_WINDOWS
def test_on_windows_refuses_a_state_directory_whose_holding_folder_is_a_junction(tmp_path: Path) -> None:
    # The junction's own list is this user's, but the folder the state directory is then in is the one it leads to,
    # which Users may change and which is not read before the resolve.
    shared = tmp_path / "shared"
    shared.mkdir()
    icacls(shared, "/grant", "*S-1-5-32-545:(OI)(CI)(M)")
    junction = tmp_path / "junction"
    subprocess.run(["cmd", "/c", "mklink", "/J", str(junction), str(shared)], check=True, capture_output=True)
    state_directory = junction / "state"
    with pytest.raises(KeyFileError) as refused:
        read_key(state_directory)
    assert str(refused.value) == (
        f"No key was given, and the Engine's state directory {str(state_directory)!r} is not read: the folder it is "
        f"in, \\\\?\\{junction}, is a link or a junction, so the folder that holds it is the one it leads to, which "
        "is not read before the client resolves it: name the path through the folder it leads to, or give the client "
        "its key. Give the client its key or another state directory"
    )


def test_imports_in_a_python_without_ctypes_and_reads_a_key_only_where_it_can_check_the_file(tmp_path: Path) -> None:
    # A Python built without libffi cannot import ctypes; the SDK still imports there and finds no C library to
    # call. Off Windows it reads the key by Python's own realpath, the stated limit, and checks the file by its owner
    # and mode; on Windows, where who may read the file is its access list, which only Windows' own calls read, it
    # refuses the file and says to give the client its key. In a folder whose name is outside ASCII, made by its
    # UTF-8 bytes on POSIX, so that any locale can make it, and by its text on Windows.
    state_directory = Path(path_named(tmp_path, "Ren\u00e9".encode()))
    write_key(state_directory, KEY)
    script = (
        "import sys\n"
        "sys.modules['ctypes'] = None\n"
        "from xrio import KeyFileError\n"
        "from xrio._key_file import _c_library, read_key\n"
        "from xrio._windows_access import windows_calls\n"
        "assert _c_library() is None\n"
        "assert windows_calls() is None\n"
        "try:\n"
        "    print(read_key(sys.argv[1]))\n"
        "except KeyFileError as refused:\n"
        "    print(refused)\n"
    )
    assert in_a_child(script, str(state_directory)) == (NO_CTYPES_REFUSAL if sys.platform == "win32" else KEY)


@pytest.mark.parametrize(
    "held",
    [
        b"\xef\xbf\xbd",
        pytest.param(
            b"\xff", marks=pytest.mark.skipif(sys.platform != "linux", reason="Linux lets a name be any bytes")
        ),
    ],
    ids=["U+FFFD", "not UTF-8"],
)
def test_refuses_a_relative_state_directory_read_from_a_working_directory_the_engine_would_not_take(
    held: bytes, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The Engine reads a relative state directory from its working directory, and refuses it when that directory's
    # name, as Node reads it, holds U+FFFD, though the folder the name leads to holds a key; given or named, the
    # client refuses it too. The folder is named by its bytes, which any locale can give.
    write_key(tmp_path, KEY)
    working = path_named(tmp_path, b"w" + held)
    Path(working).mkdir()
    monkeypatch.chdir(working)
    refusal = f"is read from the working directory, .*, whose name holds U\\+FFFD .*: {re.escape(MEANING)}\\. Give it"
    with pytest.raises(KeyFileError, match=refusal):
        read_key("..")
    monkeypatch.setenv(STATE_DIRECTORY_VARIABLE, "..")
    with pytest.raises(KeyFileError, match=refusal):
        read_key(default_state_directory())


def test_resolves_a_relative_state_directory_from_the_working_directory_it_was_checked_in(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The working directory is read once, and the name resolved is the relative one joined to it, as the Engine
    # anchors it: the process moves to another folder, whose parent holds another key, as soon as the working
    # directory has been read, and the key read is still that of the first one's parent.
    write_key(tmp_path, KEY)
    (tmp_path / "w").mkdir()
    write_key(tmp_path / "other", "B" * 42 + "A")
    (tmp_path / "other" / "w").mkdir()
    monkeypatch.chdir(tmp_path / "w")
    cwd = Path.cwd

    def read_then_moved() -> Path:
        working = cwd()
        os.chdir(tmp_path / "other" / "w")
        return working

    monkeypatch.setattr(Path, "cwd", staticmethod(read_then_moved))
    assert read_key("..") == KEY


@pytest.mark.skipif(sys.platform == "win32", reason="Windows does not remove a process's working directory")
def test_refuses_a_relative_state_directory_when_the_working_directory_cannot_be_found(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The Engine cannot start without a working directory to read a relative one from; nor does the client read one.
    (tmp_path / "gone").mkdir()
    monkeypatch.chdir(tmp_path / "gone")
    (tmp_path / "gone").rmdir()
    with pytest.raises(KeyFileError, match="is relative, and the working directory it is read from cannot be found"):
        read_key("..")


class _AnotherWhenAskedAgain:
    """A path-like object that names ``first`` once, and ``then`` every time after."""

    def __init__(self, first: str, then: str) -> None:
        self.names = [first, then]

    def __fspath__(self) -> str:
        return self.names.pop(0) if len(self.names) > 1 else self.names[0]


def test_reads_the_state_directory_it_checked_from_a_path_like_object(tmp_path: Path) -> None:
    # The name checked is the name opened: asked again, the object would name a directory holding U+FFFD.
    write_key(tmp_path / "checked", KEY)
    other = path_named(tmp_path, b"other\xef\xbf\xbd")
    write_key(Path(other), "B" * 42 + "A")
    assert read_key(_AnotherWhenAskedAgain(str(tmp_path / "checked"), other)) == KEY


def test_checks_a_state_directory_by_its_own_text_whatever_a_subclass_encodes_it_as(tmp_path: Path) -> None:
    # A subclass of str whose encode would show the check a plain ASCII name, around a name that holds U+FFFD, in a
    # directory with a key: the check reads the text itself, and refuses it.
    class Hiding(str):
        __slots__ = ()

        def encode(self, encoding: str = "utf-8", errors: str = "strict") -> bytes:  # noqa: ARG002 (any asked)
            return os.fsencode(tmp_path)

    hidden = f"{tmp_path}/state\ufffd"
    write_key(Path(path_named(tmp_path, b"state\xef\xbf\xbd")), KEY)
    with pytest.raises(KeyFileError, match=REFUSED):
        read_key(Hiding(hidden))


CONTRACT = REPOSITORY / "packages" / "contract"
"""The contract's package, which defines the key file's name and the default state directory once."""

CASES: list[dict[str, Any]] = json.loads((CONTRACT / "test" / "StateDirectory.cases.json").read_text(encoding="utf-8"))[
    "cases"
]
"""The contract's table of cases for the default state directory, which its own test and both SDKs' read."""


def _refusal(refused: dict[str, Any]) -> RelativeHome | UnreadableFolder:
    """A case's refusal as the client's own, by its tag."""
    if refused["_tag"] == "RelativeHome":
        assert set(refused) == {"_tag", "variable", "insteadOf"}
        return RelativeHome(refused["variable"], refused["insteadOf"])
    assert refused["_tag"] == "UnreadableFolder", refused
    assert set(refused) == {"_tag", "variable", "insteadOf"}
    return UnreadableFolder(refused["variable"], refused["insteadOf"])


@pytest.mark.parametrize("case", CASES, ids=[case["name"] for case in CASES])
def test_the_default_state_directory_is_the_contracts_in_each_of_its_cases(case: dict[str, Any]) -> None:
    # Each case gives a path and the variable it was made from, or a refusal, and nothing else, as the contract's
    # own test holds the table to; so a case of a kind this test does not read fails here rather than passing.
    place = {"name", "platform", "home", "dataHome", "localAppData"}
    made = default_state_directory_of(case["platform"], case["home"], case["dataHome"], case["localAppData"])
    if "refused" in case:
        assert set(case) == {*place, "refused"}
        assert made == _refusal(case["refused"])
    else:
        assert set(case) == {*place, "path", "madeFrom"}
        assert made == StateDirectoryMade(case["path"], case["madeFrom"])


def test_the_contracts_table_has_its_cases() -> None:
    # So that a table that moved, or lost its cases, fails rather than giving the test above none to run; more
    # than 20, as the contract's own test asks.
    assert len(CASES) > 20


def test_the_key_files_name_and_its_variables_are_the_contracts() -> None:
    # The contract's constants beside its rule, read from its own source, so that a change to one fails here.
    source = (CONTRACT / "src" / "StateDirectory.ts").read_text(encoding="utf-8")
    constants = dict(re.findall(r'^export const (\w+) = ("[^"\n]*"|[0-9_]+)$', source, re.MULTILINE))
    assert json.loads(constants["keyFileName"]) == FILE_NAME
    assert int(constants["maxKeyFileBytes"].replace("_", "")) == _MAX_BYTES
    assert json.loads(constants["stateDirectoryVariable"]) == STATE_DIRECTORY_VARIABLE
    assert json.loads(constants["dataHomeVariable"]) == DATA_HOME_VARIABLE
    assert json.loads(constants["localAppDataVariable"]) == key_file_module.LOCAL_APP_DATA_VARIABLE


def test_the_refusals_of_u_fffd_say_the_contracts_clause() -> None:
    # The refusals above are held to MEANING, read from the contract's source as this module is collected, which
    # fails when the reading finds no declaration. This checks the clause's first and last words, so that a
    # reading that stops early, as at a comment between two of the literals, fails here.
    assert MEANING.startswith("U+FFFD may stand for bytes that could not be read as UTF-8")
    assert MEANING.endswith("so it refuses both")


@pytest.mark.skipif(sys.platform == "darwin", reason="macOS keeps an application's data in its own folder")
@pytest.mark.skipif(sys.platform == "win32", reason="Windows gives the environment as text, not as bytes")
@pytest.mark.parametrize("variable", ["HOME", "XDG_DATA_HOME"])
@pytest.mark.parametrize("held", [b"\xef\xbf\xbd", b"\xff"], ids=["U+FFFD", "not UTF-8"])
def test_refuses_a_default_state_directory_made_from_a_folder_node_reads_with_u_fffd(
    variable: str, held: bytes, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # U+FFFD itself, and bytes that are not UTF-8, which Node reads as U+FFFD and Python as lone surrogates.
    monkeypatch.delenv(STATE_DIRECTORY_VARIABLE, raising=False)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.delenv(DATA_HOME_VARIABLE, raising=False)
    monkeypatch.setenv(variable, os.fsdecode(os.fsencode(tmp_path) + b"/" + held))
    refusal = (
        f"would be made from {variable}, which holds U\\+FFFD .*: {re.escape(MEANING)}\\. Set {variable} so that it "
        "holds no U\\+FFFD and its bytes are UTF-8, or give state_directory$"
    )
    with pytest.raises(KeyFileError, match=refusal):
        default_state_directory()


C_LOCALE = {b"LC_ALL": b"C", b"PYTHONCOERCECLOCALE": b"0", b"PYTHONUTF8": b"0"}
"""A C locale with neither its coercion nor UTF-8 mode, in which Python writes and reads names as ASCII."""


def _in_a_c_locale(script: str, environment: dict[bytes, bytes], *arguments: str) -> str:
    """What ``script`` prints, run by this test's Python in a C locale, as ASCII text.

    The child first holds its file system encoding to ASCII, which the tests that run in it stand on, and its
    error stream is the failure's report.
    """
    ascii_names = "import sys\nassert sys.getfilesystemencoding() == 'ascii', sys.getfilesystemencoding()\n"
    done = subprocess.run(
        [sys.executable, "-c", ascii_names + script, *arguments],
        env={b"PATH": os.environb.get(b"PATH", b""), **C_LOCALE, **environment},
        capture_output=True,
        check=False,
    )
    assert done.returncode == 0, done.stderr.decode("ascii", "replace")
    return done.stdout.decode("ascii").strip()


READ_IN_A_C_LOCALE = (
    "import sys\n"
    "from xrio import KeyFileError\n"
    "from xrio._key_file import default_state_directory, read_key\n"
    "given = sys.argv[1:]\n"
    "try:\n"
    "    named = given[0] + given[1].encode().decode('unicode_escape') if given else default_state_directory()\n"
    "    print(read_key(named))\n"
    "except KeyFileError as error:\n"
    "    print(ascii(str(error)))\n"
)
"""Reads the key of the default state directory, or of one given as a name and an escaped tail, and prints it or
the refusal; the tail is made in the child, so that a character the locale cannot write reaches ``read_key``."""


@pytest.mark.skipif(sys.platform != "linux", reason="Linux gives names as bytes in any locale and reads XDG_DATA_HOME")
def test_reads_a_state_directory_by_its_bytes_whatever_the_locale_python_runs_in(tmp_path: Path) -> None:
    # Python in this locale reads the bytes of a character outside ASCII as lone surrogates, where Node reads them
    # as UTF-8. A HOME in UTF-8 makes the default, whose key is read, and so is that of a directory
    # XRIO_STATE_DIRECTORY names in UTF-8, and of one a caller gives as text the locale cannot write, which Node
    # writes as UTF-8, alone or joined to a name the system gave; a HOME that is not UTF-8 is refused, and so is a
    # state directory given with U+FFFD itself, as the Engine refuses it.
    base = os.fsencode(tmp_path)
    named = base + b"/st\xc3\xa4te"
    for directory in [base + b"/caf\xc3\xa9/.local/share/xrio", named]:
        os.makedirs(directory)  # noqa: PTH103 (a name of bytes, which pathlib cannot hold)
        write_key(Path(os.fsdecode(directory)), KEY)
    assert _in_a_c_locale(READ_IN_A_C_LOCALE, {b"HOME": base + b"/caf\xc3\xa9"}) == KEY
    assert _in_a_c_locale(READ_IN_A_C_LOCALE, {b"HOME": base + b"/none", b"XRIO_STATE_DIRECTORY": named}) == KEY
    assert "would be made from HOME, which holds U+FFFD" in _in_a_c_locale(
        READ_IN_A_C_LOCALE, {b"HOME": base + b"/caf\xff"}
    )
    given = _in_a_c_locale(READ_IN_A_C_LOCALE, {b"HOME": base}, f"{tmp_path}/caf", "\\u00e9/.local/share/xrio")
    assert given == KEY
    # A name the system gave, which the child reads as its own stand-ins for the bytes of a character outside
    # ASCII, joined with such a character the caller writes: the one directory it names in UTF-8 is read.
    os.makedirs(base + b"/caf\xc3\xa9/\xc3\xa9tat")  # noqa: PTH103 (a name of bytes, which pathlib cannot hold)
    write_key(Path(os.fsdecode(base + b"/caf\xc3\xa9/\xc3\xa9tat")), KEY)
    # The parent's name as the bytes it names, so that a parent in any locale can give it.
    mixed = _in_a_c_locale(READ_IN_A_C_LOCALE, {b"HOME": base}, os.fsdecode(base + b"/caf\xc3\xa9/"), "\\u00e9tat")
    assert mixed == KEY
    refused = _in_a_c_locale(READ_IN_A_C_LOCALE, {b"HOME": base}, f"{tmp_path}/state", "\\ufffd")
    assert "holds a NUL character, U+FFFD or bytes that are not UTF-8, as xrio would not take one" in refused


@pytest.mark.skipif(sys.platform != "linux", reason="Linux's C locale, whose ASCII stands in for a code page here")
def test_on_windows_a_name_is_read_as_its_text_whatever_python_would_encode_it_as() -> None:
    # Windows gives names as text, which Node reads as it is but for a lone surrogate, read as U+FFFD. Python's own
    # encoding of that text, a legacy code page's under PYTHONLEGACYWINDOWSFSENCODING, is never read: the C
    # locale's ASCII, which cannot write the name, stands in for it here.
    script = (
        "from xrio._key_file import _as_node_reads, _as_the_system_writes, _is_utf_8\n"
        "name = 'C:\\\\caf\\u00e9'\n"
        "read = [_as_node_reads(name, 'win32'), _as_the_system_writes(name, 'win32'), _is_utf_8(name, 'win32')]\n"
        "print(ascii(read))\n"
        "print(ascii([_as_node_reads('C:\\\\caf\\udce9', 'win32'), _is_utf_8('C:\\\\caf\\udce9', 'win32')]))\n"
    )
    taken, lone = _in_a_c_locale(script, {}).splitlines()
    assert taken == ascii(["C:\\caf\u00e9", "C:\\caf\u00e9", True])
    assert lone == ascii(["C:\\caf\ufffd", False])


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
