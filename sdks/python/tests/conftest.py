# SPDX-License-Identifier: MIT
"""A real Engine for the tests, ``xrio serve`` from this repository, a site on this machine for it to fetch, and what
the stand-ins share.

The Engine needs a browser, named by ``XRIO_BROWSER_PATH``, and a location
database, named by ``XRIO_LOCATION_DATABASE``. Without them the tests that
need the Engine are skipped, except in CI, where they fail.
"""

import contextlib
import functools
import json
import os
import queue
import shutil
import signal
import subprocess
import sys
import threading
import time
from collections.abc import Iterator
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest

from xrio import Batch, JobResponse
from xrio._key_file import FILE_NAME, read_key

REPOSITORY = Path(__file__).resolve().parents[3]
"""The repository's root, whose ``xrio`` command the tests run."""

STARTING_SECONDS = 120
"""How long ``xrio serve`` may take to write the URL it listens on, its browser's start included."""

STOPPING_SECONDS = 30
"""How long ``xrio serve`` may take to stop, its browser included, before it is killed."""


KEY = "A" * 43
"""A key of the Engine's form, for a stand-in, which takes any."""

ENGINE = "http://127.0.0.1:41231"
"""Where a stand-in answers: no socket is opened at it."""


def write_key(state_directory: Path, content: str) -> Path:
    """A key file holding ``content`` in ``state_directory``, made if missing, private as the Engine requires.

    Off Windows by its mode, ``0600``. On Windows, which keeps no modes, by
    its access list, given to the file directly, with nothing taken from its
    folder: this user and the system with every right, and OWNER RIGHTS
    reading the list, as the private list a file in the Engine's private
    state directory takes from it.
    """
    state_directory.mkdir(exist_ok=True)
    path = state_directory / FILE_NAME
    # In UTF-8, as the Engine writes and reads the file, whatever locale the tests run in.
    path.write_text(content, encoding="utf-8")
    path.chmod(0o600)
    if sys.platform == "win32":
        icacls(path, "/inheritance:r", "/grant:r", "*S-1-3-4:(RC)", "*S-1-5-18:(F)", f"*{windows_user()}:(F)")
    return path


def icacls(path: Path, *arguments: str) -> None:
    """Windows' ``icacls`` on ``path``, which changes its access list by security identifiers, in any language."""
    subprocess.run(["icacls", str(path), *arguments], check=True, capture_output=True)


@functools.cache
def windows_user() -> str:
    """The security identifier of the account the tests run as, as Windows' own ``whoami`` gives it.

    Read apart from the client's own read of its token, so that the key file a
    test makes private is private to the account Windows names.
    """
    given = subprocess.run(["whoami", "/user", "/fo", "csv", "/nh"], check=True, capture_output=True, text=True)
    return given.stdout.strip().rsplit(",", 1)[1].strip('"')


class OnWindows:
    """``sys`` as the client reads it on Windows, so that its Windows branch runs on any system."""

    platform = "win32"


WINDOWS_MAY_NOT_LINK = 1314
"""Windows' error for an account without the right to make a symbolic link, as a standard one without Developer Mode."""


def link_or_skip(link: Path, target: Path) -> None:
    """``link`` made a symbolic link to ``target``, or the test skipped where Windows lets this account make none.

    A hosted runner's account may, so the case runs there.
    """
    try:
        link.symlink_to(target)
    except OSError as refused:
        if getattr(refused, "winerror", None) == WINDOWS_MAY_NOT_LINK:
            pytest.skip("Windows does not let this account make a symbolic link")
        raise


def _symbolic_link_data(target: str) -> bytes:
    """The reparse data of an absolute symbolic link to ``target``, as Windows keeps it.

    Its tag and length, then the offsets and lengths of the substitute and the
    print name, its flags, none, which mark it absolute, and the two names.
    """
    name = target.encode("utf-16-le")
    names = name + b"\0\0" + name + b"\0\0"
    fields = (0, len(name), len(name) + 2, len(name))
    header = (0xA000000C).to_bytes(4, "little") + (12 + len(names)).to_bytes(2, "little") + bytes(2)
    return header + b"".join(field.to_bytes(2, "little") for field in fields) + bytes(4) + names


if sys.platform == "win32":

    def absolute_link_or_skip(link: Path, target: str) -> None:
        r"""``link`` made a symbolic link whose target, stored as an absolute link, is ``target`` as written.

        By Windows' own ``FSCTL_SET_REPARSE_POINT`` through ``ctypes``, so that a
        target Python's own ``os.symlink`` would not store, as an object manager's
        path such as ``\Device\NamedPipe\<name>``, can be made; nothing is opened
        but the link. The test is skipped where Windows lets this account make no
        symbolic link, as ``link_or_skip``.
        """
        import ctypes  # noqa: PLC0415 (Windows' own calls, made on Windows alone)
        from ctypes import wintypes  # noqa: PLC0415 (as above)

        link.write_bytes(b"")
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.CreateFileW.argtypes = [
            wintypes.LPCWSTR,
            wintypes.DWORD,
            wintypes.DWORD,
            ctypes.c_void_p,
            wintypes.DWORD,
            wintypes.DWORD,
            wintypes.HANDLE,
        ]
        kernel.CreateFileW.restype = wintypes.HANDLE
        kernel.DeviceIoControl.argtypes = [
            wintypes.HANDLE,
            wintypes.DWORD,
            ctypes.c_char_p,
            wintypes.DWORD,
            ctypes.c_void_p,
            wintypes.DWORD,
            ctypes.POINTER(wintypes.DWORD),
            ctypes.c_void_p,
        ]
        kernel.DeviceIoControl.restype = wintypes.BOOL
        generic_write, open_existing, open_reparse_point, backup_semantics = 0x40000000, 3, 0x00200000, 0x02000000
        handle = kernel.CreateFileW(
            str(link), generic_write, 0, None, open_existing, open_reparse_point | backup_semantics, None
        )
        data = _symbolic_link_data(target)
        try:
            made = kernel.DeviceIoControl(
                handle, 0x000900A4, data, len(data), None, 0, ctypes.byref(wintypes.DWORD()), None
            )
            error = ctypes.get_last_error()
        finally:
            kernel.CloseHandle(handle)
        if not made:
            if error == WINDOWS_MAY_NOT_LINK:
                pytest.skip("Windows does not let this account make a symbolic link")
            raise ctypes.WinError(error)

else:

    def absolute_link_or_skip(link: Path, target: str) -> None:  # noqa: ARG001 (as on Windows)
        """Skips the test: off Windows no link holds a target as Windows' object manager names it."""
        pytest.skip("only Windows keeps a link's target as its object manager names it")


@functools.cache
def spellings_table() -> dict[str, Any]:
    """The spellings of a path, each with Windows' answer for it and the read's verdict, which the contract's tests read
    too, each written by the names of a place's parts in braces, as ``{base}``.

    Read from the repository at the first call, not as this module loads, so that a run of the package's tests from a
    copy of the SDK alone, which ``test-check.sh`` makes, collects them.
    """
    table: dict[str, Any] = json.loads(
        (REPOSITORY / "packages" / "contract" / "test" / "Spellings.cases.json").read_text(encoding="utf-8")
    )
    return table


@functools.cache
def folder_above_table() -> dict[str, Any]:
    """Names in the extended form, each with its root and the folder above it, which the Engine's tests read too.

    Read from the repository at the first call, as ``spellings_table`` is, for the same reason.
    """
    table: dict[str, Any] = json.loads(
        (REPOSITORY / "packages" / "contract" / "test" / "FolderAbove.cases.json").read_text(encoding="utf-8")
    )
    return table


def place_of(base: str, pipe: str) -> dict[str, str]:
    """The parts of a place the spellings are written at, as the contract's ``placeOf`` gives them, for ``base``."""
    drive = base[:2]
    share_name = drive[0] + "$"
    return {
        "base": base,
        "drive": drive,
        "rest": base[2:],
        "slashed": base.replace("\\", "/"),
        "share": "\\\\localhost\\" + share_name,
        "shareName": share_name,
        "pipe": pipe,
        "long": base + ("\\" + "l" * 40) * 7,
    }


def spellings_at(place: dict[str, str]) -> list[dict[str, Any]]:
    """Every spelling of the table written at ``place``: each name of a part in braces replaced by that part."""

    def at(value: Any) -> Any:  # noqa: ANN401 (any value of the table)
        if not isinstance(value, str):
            return value
        for part, text in place.items():
            value = value.replace("{" + part + "}", text)
        return value

    return [{key: at(value) for key, value in spelling.items()} for spelling in spellings_table()["spellings"]]


def reason_of(spelling: dict[str, Any]) -> str | None:
    """The words a state directory spelled so is refused with, or ``None`` where the rule takes it.

    A separator at the end, which the read of a file refuses, a folder may have.
    """
    refused = spelling.get("refused")
    if refused is None or refused == "separator":
        return None
    read = (
        "it"
        if spelling.get("asked") is False or spelling["answer"] == spelling["given"]
        else f"Windows reads it as {spelling['answer']}, which"
    )
    if refused == "notFull":
        return (
            "it is not fully qualified, from a drive's letter and its separator or a share's server and name, so "
            "Windows would read it from this process's current folder or drive: name it in full"
        )
    if refused == "noDisk":
        return (
            f"{read} names no drive and no share, as a pipe's or another device's name does, and only a file or a "
            "folder on a drive or a share is read"
        )
    return (
        f"{read} is in the share {json.dumps(spelling['share'], ensure_ascii=False)}, through which a server gives "
        "its pipes and mailslots, not files, and only a file or a folder is read"
    )


def batch_of(response: JobResponse) -> Batch:
    """The Batch a read of a job or its cancel gave, which these tests make: a job of another kind fails them."""
    assert isinstance(response.data, Batch), response.data
    return response.data


def frame(step: dict[str, Any], *, event_id: str | None = "own") -> str:
    """A step of a Batch's progress as a server-sent event, with its sequence as its id unless told otherwise."""
    data = json.dumps({"data": step, "meta": {"requestId": "r"}})
    own = str(step["sequence"]) if event_id == "own" else event_id
    return ("" if own is None else f"id: {own}\n") + f"event: {step['type']}\ndata: {data}\n\n"


@dataclass(frozen=True)
class Engine:
    """An Engine the tests reach."""

    url: str
    """The URL it listens on."""
    state_directory: Path
    """Its state directory, which holds its key file."""
    key: str = field(repr=False)
    """Its key, which no test's report shows."""


@dataclass(frozen=True)
class Site:
    """A site on this machine, which the Engine is allowed to fetch."""

    origin: str
    """Its origin, such as ``http://127.0.0.1:8123``."""

    def url(self, path: str) -> str:
        """The URL of ``path`` on the site."""
        return f"{self.origin}{path}"


SLOW_SECONDS = 20
"""How long a slow page takes to answer: longer than the tests that wait on one."""


class _Pages(BaseHTTPRequestHandler):
    """The site's pages: an article for every path under ``/article/``, one that refuses, and one that is slow."""

    def do_GET(self) -> None:
        if self.path.startswith("/article/"):
            name = self.path.removeprefix("/article/")
            title = f"About {name}"
            paragraph = f"This page is about {name}, written for the tests of the Python client. " * 8
            body = (
                f"<!doctype html><html lang=en><head><title>{title}</title>"
                f'<meta name="description" content="A page about {name}"></head>'
                f"<body><main><article><h1>{title}</h1><p>{paragraph}</p><p>{paragraph}</p>"
                f'<p><a href="/article/{name}-more">More about {name}</a></p></article></main></body></html>'
            )
            self._answer(200, body)
        elif self.path == "/refused":
            self._answer(403, "<!doctype html><title>Access denied</title><h1>Access denied</h1>")
        elif self.path == "/slow":
            time.sleep(SLOW_SECONDS)
            self._answer(200, "<!doctype html><title>Slow</title><p>At last.</p>")
        else:
            self._answer(404, "<!doctype html><title>Not found</title>")

    def _answer(self, status: int, body: str) -> None:
        encoded = body.encode()
        self.send_response(status)
        self.send_header("content-type", "text/html; charset=utf-8")
        self.send_header("content-length", str(len(encoded)))
        self.end_headers()
        # A page whose Fetch was cancelled or ran out of time: no one reads its answer.
        with contextlib.suppress(BrokenPipeError, ConnectionResetError):
            self.wfile.write(encoded)

    def log_message(self, format: str, *args: object) -> None:  # noqa: A002 (the standard library's name)
        pass


@pytest.fixture
def anyio_backend() -> str:
    """The event loop the asynchronous tests run on: asyncio's, the one most callers use."""
    return "asyncio"


@pytest.fixture(scope="session")
def site() -> Iterator[Site]:
    """The site, on 127.0.0.1 at a port the system picks."""
    server = ThreadingHTTPServer(("127.0.0.1", 0), _Pages)
    server.daemon_threads = True
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield Site(origin=f"http://127.0.0.1:{server.server_address[1]}")
    finally:
        server.shutdown()
        server.server_close()


def _needs(variable: str) -> str:
    value = os.environ.get(variable)
    if not value:
        reason = f"{variable} is not set, and the tests that need the Engine cannot start one without it"
        if os.environ.get("CI"):
            pytest.fail(reason)
        pytest.skip(reason)
    return value


PINNED_SITE = "pinned.example"
"""A Site the test Engine's settings pin to ``headed``, which no test fetches."""


@pytest.fixture(scope="session")
def engine(tmp_path_factory: pytest.TempPathFactory) -> Iterator[Engine]:
    """``xrio serve``, on 127.0.0.1 at a port the system picks, with a state directory of its own.

    It stays in the tests' own process group, so that whatever stops the
    tests as a group, as CI's cancellation does, stops it too. It reads none
    of the developer's settings: its config file is the test's
    own, which names the location database, lifts the politeness limits,
    since the tests' pages share one Site, and pins ``PINNED_SITE`` to
    ``headed``, so that its Playbook has a pinned Mode, and every ``XRIO_`` variable but
    the browser is left out. Its release check is off, so that it reads no public
    release list. It may fetch 127.0.0.1, where the site is.
    """
    browser = _needs("XRIO_BROWSER_PATH")
    location_database = _needs("XRIO_LOCATION_DATABASE")
    node = shutil.which("node")
    if node is None:
        pytest.fail("node is not on PATH, and xrio serve runs on it")
    folder = tmp_path_factory.mktemp("engine")
    config = folder / "xrio.yaml"
    config.write_text(
        f"locationDatabase: {json.dumps(location_database)}\n"
        "siteLimits: {maxInFlight: 100, intervalMs: 0, backoffMs: 0, maxBackoffMs: 0}\n"
        f"playbooks: {{pinnedModes: {{{PINNED_SITE}: headed}}}}\n"
    )
    state_directory = folder / "state"
    environment = {name: value for name, value in os.environ.items() if not name.startswith(("XRIO_", "OTEL_"))}
    environment |= {
        "XRIO_STATE_DIRECTORY": str(state_directory),
        "XRIO_CONFIG": str(config),
        "XDG_CACHE_HOME": str(folder / "cache"),
        "XRIO_BROWSER_PATH": browser,
        "XRIO_RELEASE_CHECK": "false",
    }
    with (folder / "serve.log").open("wb") as log:
        process = subprocess.Popen(
            [node, str(REPOSITORY / "apps" / "xrio" / "src" / "main.ts"), "serve", "--allow", "127.0.0.1"],
            cwd=REPOSITORY,
            env=environment,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=log,
        )
    assert process.stdout is not None
    stdout = process.stdout
    lines: queue.Queue[bytes] = queue.Queue()

    def read() -> None:
        # Its first line is the URL; what it writes after that is read and dropped, so that its pipe never fills.
        for line in stdout:
            lines.put(line)
        lines.put(b"")

    reader = threading.Thread(target=read, daemon=True)
    reader.start()
    try:
        url = _listening(process, lines, folder / "serve.log")
        yield Engine(url=url, state_directory=state_directory, key=read_key(state_directory))
    finally:
        _stop(process)
        reader.join(timeout=STOPPING_SECONDS)
        stdout.close()


def _listening(process: subprocess.Popen[bytes], lines: queue.Queue[bytes], log: Path) -> str:
    """The URL ``process`` writes once it listens, its first line of ``lines``."""
    try:
        line = lines.get(timeout=STARTING_SECONDS)
    except queue.Empty:
        pytest.fail(f"xrio serve wrote no URL within {STARTING_SECONDS} seconds: {log.read_text()}")
    if not line:
        pytest.fail(f"xrio serve exited with {process.wait()} before it listened: {log.read_text()}")
    return line.decode().strip()


def _stop(process: subprocess.Popen[bytes]) -> None:
    """Stops ``process`` as a user would, by SIGTERM, and kills it if it does not stop in time."""
    if process.poll() is not None:
        return
    process.send_signal(signal.SIGTERM)
    try:
        process.wait(timeout=STOPPING_SECONDS)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait()
