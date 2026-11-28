# SPDX-License-Identifier: MIT
"""The Engine's key file: where it is, and the key it holds, read as the Engine reads it.

It also holds the one form of every key a client sends, the key file's and one given alike, as the contract
defines it, and its words for a refusal of a key outside it.
"""

import errno
import os
import re
import stat
import sys
from pathlib import Path

from xrio._errors import KeyFileError

FILE_NAME = "engine.key"
"""The key file's name in the Engine's state directory."""

KEY_FORM = (
    "32 bytes in base64url without padding: 43 characters, each a letter, a digit, - or _, the last one of "
    "A E I M Q U Y c g k o s w 0 4 8"
)
"""The form of an Engine's key in words, as the contract writes it, for a refusal of a key outside it."""

_KEY = re.compile(r"[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]")
"""The one form of every key an Engine takes, as the contract defines it: 32 bytes in base64url without padding.

43 characters carry 258 bits, so an encoder writes the last character's two low bits as 0: it is one of the 16 this
takes. The key file's key and a key given alike are held to it.
"""


def is_engine_key(text: str) -> bool:
    """Whether ``text`` is in the form of an Engine's key, as the Engine takes one."""
    return _KEY.fullmatch(text) is not None


_AROUND = re.compile(
    r"^[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+"
    r"|[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+$"
)
"""What is taken from around a key, exactly what JavaScript's ``trim`` takes, as the Engine reads the file.

Its white space and line ends, the byte-order mark among them; not Python's
wider white space, which also takes U+001C to U+001F and U+0085, which ``trim``
keeps, so that a file the Engine refuses is refused here too.
"""

_MAX_BYTES = 1024
"""The most bytes a key file holds: well over a key's 43 and a line break, as the Engine reads it."""


def _as_written(base: str, *parts: str) -> str:
    """``base`` and ``parts`` joined as written, not normalized, as the Engine joins its default folders.

    The system then reads the path as it does any other (``_resolved``), so a
    ``..`` after a symbolic link goes up from where the link leads.
    """
    return os.sep.join([base.removesuffix(os.sep), *parts])  # noqa: PTH118 (pathlib would normalize what is written)


def default_state_directory() -> str:
    """Where the Engine keeps its state unless told otherwise, as ``xrio`` finds it, written as it is made.

    ``XRIO_STATE_DIRECTORY`` when it is set; otherwise ``xrio`` in the
    system's folder for an application's data: ``~/Library/Application
    Support`` on macOS, and elsewhere ``XDG_DATA_HOME``, or ``~/.local/share``
    when that is unset, empty or relative. Neither ``--state-directory`` nor
    the config file's ``stateDirectory`` is read: give such a directory as
    ``state_directory``.

    Returns:
        The state directory's path, as written.

    Raises:
        KeyFileError: The folder would be made from a ``HOME`` that is set but
            is not an absolute path, which ``xrio`` refuses too, or no home folder can be found.
    """
    named = os.environ.get("XRIO_STATE_DIRECTORY")
    if named:
        return named
    data = os.environ.get("XDG_DATA_HOME", "")
    if sys.platform != "darwin" and os.path.isabs(data):  # noqa: PTH117 (a path as written, which pathlib reads)
        return _as_written(data, "xrio")
    # With no HOME, the account's own home folder, as Node's and Python's lookups both take it; a HOME that is set
    # but not absolute is refused, as xrio refuses it.
    home = os.environ.get("HOME")
    try:
        if home is None:
            home = str(Path.home())
    except RuntimeError:
        # No HOME, and no entry of this user's in the account database, as in some containers: the Engine cannot
        # find its default either.
        message = (
            "No key was given, and the Engine's default state directory cannot be found: HOME is unset and the "
            "account database has no home folder for this user. Set HOME, or give state_directory"
        )
        raise KeyFileError(message) from None
    if not os.path.isabs(home):  # noqa: PTH117 (the text as written, as the Engine tests it, where a Path parses it first)
        message = (
            "No key was given, and the Engine's default state directory would be made from HOME, which is not "
            "an absolute path: set HOME to one, or give state_directory"
        )
        raise KeyFileError(message)
    if sys.platform == "darwin":
        return _as_written(home, "Library", "Application Support", "xrio")
    return _as_written(home, ".local", "share", "xrio")


def _resolved(state_directory: str | os.PathLike[str]) -> str:
    """The state directory as the system reads it, as the Engine opens it: every symbolic link in it followed.

    So a ``..`` after a link goes up from where the link leads, and two
    spellings of one state directory find one key file.

    Raises:
        KeyFileError: It does not exist, or its resolved name is not UTF-8, which the Engine refuses.
    """
    try:
        resolved = os.path.realpath(state_directory, strict=True)
    except FileNotFoundError:
        message = (
            f"No key was given, and the Engine's state directory {os.fspath(state_directory)} does not exist: "
            "start the Engine with xrio serve"
        )
        raise KeyFileError(message) from None
    except OSError as error:
        message = (
            f"No key was given, and the Engine's state directory {os.fspath(state_directory)} cannot be read: "
            f"{error.strerror}"
        )
        raise KeyFileError(message) from None
    try:
        resolved.encode("utf-8")
    except UnicodeEncodeError:
        message = "No key was given, and the Engine's state directory resolves to a name that is not UTF-8"
        raise KeyFileError(message) from None
    return resolved


def read_key(state_directory: str | os.PathLike[str]) -> str:
    """The key in the key file of ``state_directory``, read as the Engine reads it.

    The state directory is read as the system reads it, every link in it
    followed, as the Engine opens it. The file is opened without following a symbolic link and without waiting,
    so that one put in its place cannot name another file, and a named pipe
    there cannot hold the read. It must be a regular file, and, where the
    system has users, this user's and open to no other, as the Engine
    requires. It is read as UTF-8, and whitespace and a byte-order mark
    around the key are taken, as the Engine takes them.

    Args:
        state_directory: The Engine's state directory.

    Returns:
        The key.

    Raises:
        KeyFileError: The file is missing or cannot be read, holds no key, or
            is one the Engine would refuse. Its message names the file, never what it holds.
    """
    path = os.path.join(_resolved(state_directory), FILE_NAME)  # noqa: PTH118 (a path as the system gave it)
    descriptor = _opened(path)
    refusal = _refusal(os.fstat(descriptor))
    if refusal is not None:
        os.close(descriptor)
        message = f"No key was given, and the Engine's key file {path} {refusal}"
        raise KeyFileError(message)
    with os.fdopen(descriptor, "rb") as file:
        content = file.read(_MAX_BYTES + 1)
    key = _AROUND.sub("", content.decode("utf-8", errors="replace")) if len(content) <= _MAX_BYTES else ""
    if not is_engine_key(key):
        message = f"No key was given, and the Engine's key file {path} holds no key, which is {KEY_FORM}"
        raise KeyFileError(message)
    return key


def _opened(path: str) -> int:
    """``path`` opened for reading, with no symbolic link followed and without waiting."""
    # Where no file can be opened without following a link, as on Windows, the link is looked for first.
    if not hasattr(os, "O_NOFOLLOW") and Path(path).is_symlink():
        message = f"No key was given, and the Engine's key file {path} cannot be read: it is a symbolic link"
        raise KeyFileError(message)
    try:
        return os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
    except FileNotFoundError:
        message = f"No key was given, and the Engine's key file {path} does not exist: start the Engine with xrio serve"
        raise KeyFileError(message) from None
    except OSError as error:
        # O_NOFOLLOW refuses a symbolic link with ELOOP.
        reason = "it is a symbolic link" if error.errno == errno.ELOOP else error.strerror
        message = f"No key was given, and the Engine's key file {path} cannot be read: {reason}"
        raise KeyFileError(message) from None


def _refusal(status: os.stat_result) -> str | None:
    """Why the Engine would refuse a key file of ``status``, in words after its path, or ``None``."""
    if not stat.S_ISREG(status.st_mode):
        return "is not a regular file"
    if not hasattr(os, "geteuid"):
        # A system with no uids, as Windows, where the Engine checks none either.
        return None
    if status.st_uid != os.geteuid():
        return "belongs to another user, and the Engine refuses it"
    if status.st_mode & 0o077:
        return "can be read or changed by other users, and the Engine refuses it"
    return None
