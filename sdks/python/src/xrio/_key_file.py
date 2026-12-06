# SPDX-License-Identifier: MIT
"""The Engine's key file: where it is, and the key it holds, read as the Engine reads it.

It also holds the one form of every key a client sends, the key file's and one given alike, as the contract
defines it, and its words for a refusal of a key outside it.
"""

import errno
import functools
import json
import ntpath
import os
import re
import stat
import sys
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Final, Literal, NamedTuple

from xrio._errors import KeyFileError
from xrio._windows_access import (
    Calls,
    Reading,
    parent_problem_of,
    problem_of,
    profile_folder,
    read_entry,
    read_file,
    windows_calls,
    windows_reading,
)

FILE_NAME = "engine.key"
"""The key file's name in the Engine's state directory, the contract's ``keyFileName``."""

STATE_DIRECTORY_VARIABLE: Final = "XRIO_STATE_DIRECTORY"
"""The environment variable that names a state directory, the contract's ``stateDirectoryVariable``."""

DATA_HOME_VARIABLE: Final = "XDG_DATA_HOME"
"""The XDG variable the default state directory is made from where it is read, the contract's ``dataHomeVariable``."""

LOCAL_APP_DATA_VARIABLE: Final = "LOCALAPPDATA"
"""Windows' folder for data kept on this machine, the default state directory's there: ``localAppDataVariable``."""

_HomeVariable = Literal["HOME", "USERPROFILE"]
"""The variable a home folder is read from: ``USERPROFILE`` on Windows, ``HOME`` elsewhere, as Node reads it."""

_FolderVariable = Literal["HOME", "USERPROFILE", "XDG_DATA_HOME", "LOCALAPPDATA"]
"""A variable the default state directory may be made from."""


def _home_variable_of(platform: str) -> _HomeVariable:
    """The variable a home folder is read from on ``platform``, the contract's ``homeVariableOf``."""
    return "USERPROFILE" if platform == "win32" else "HOME"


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
"""The most bytes a key file holds, the contract's ``maxKeyFileBytes``: well over a key's 43 and a line break."""


_REPLACEMENT_CHARACTER = "\ufffd"
"""U+FFFD, the contract's ``replacementCharacter``: what Node puts in place of bytes it cannot read as UTF-8."""

_LONE_SURROGATE = re.compile("[\ud800-\udfff]")
"""Half of a surrogate pair, which no UTF-8 holds: a whole pair a caller writes is made one character first."""


def _as_node_reads(text: str, platform: str) -> str:
    """``text`` as Node reads the name the system gives for it, so that the client reads what the Engine reads.

    On POSIX, the system gives bytes: Python reads them with the system's
    encoding, which is not UTF-8 in every locale, and gives bytes it cannot
    read as lone surrogates, where Node reads them as UTF-8, with U+FFFD in
    place of bytes that are not. So the bytes themselves are read. On Windows,
    the system gives text, which Node reads as it is, but for a lone
    surrogate, which UTF-8 cannot hold and Node reads as U+FFFD; Python's own
    encoding of it, which a legacy code page may make, is not read.

    A stated limit: on POSIX, a locale whose file system codec does not
    give back the bytes it read, as CP932's, can change a name before the
    client reads it, so that the client refuses, or reads, another folder
    than the one named, as Python's own reading of the name does for every
    caller of ``os.path``. And in a locale whose encoding is neither UTF-8
    nor ASCII, as ISO-8859-1's, a caller's text that the encoding can write
    is written in it, not as UTF-8 as Node writes it, since Python reads
    every name the system gives there as such text: the client cannot tell
    the two apart.

    Raises:
        UnicodeEncodeError: On POSIX, the system's encoding cannot write
            ``text``, as a character outside ASCII given in a C locale.
    """
    if platform == "win32":
        return _LONE_SURROGATE.sub(_REPLACEMENT_CHARACTER, text)
    return os.fsencode(text).decode("utf-8", errors="replace")


def _as_the_system_writes(text: str, platform: str) -> str:
    """``text``, read by ``_as_node_reads`` and holding no U+FFFD, as the system's own text for the same name."""
    if platform == "win32":
        return text
    return os.fsdecode(text.encode("utf-8"))


@dataclass(frozen=True)
class StateDirectoryMade:
    """The default state directory, and the variable whose folder it was made from, as the contract makes them."""

    path: str
    made_from: _FolderVariable


@dataclass(frozen=True)
class RelativeHome:
    """The default state directory would be made from a home folder that is not an absolute path, the contract's own.

    ``variable`` names the home's variable, ``HOME``, or ``USERPROFILE`` on
    Windows, where a home folder must also be fully qualified; ``instead_of``
    the variable that, set to an absolute path, would have been used
    instead: ``XDG_DATA_HOME`` on a system that reads it, ``LOCALAPPDATA`` on
    Windows.
    """

    variable: _HomeVariable
    instead_of: Literal["XDG_DATA_HOME", "LOCALAPPDATA"] | None


@dataclass(frozen=True)
class UnreadableFolder:
    """The default state directory would be made from a folder that holds U+FFFD, the contract's own.

    ``variable`` names whose, and ``instead_of`` the variable that the home
    folder stands in for, if any.
    """

    variable: _FolderVariable
    instead_of: Literal["XDG_DATA_HOME", "LOCALAPPDATA"] | None


def _separator_of(platform: str) -> str:
    """A path's separator on ``platform``, as ``sys.platform`` names it: a backslash on Windows, ``/`` elsewhere."""
    return "\\" if platform == "win32" else "/"


_ABSOLUTE_ON_WINDOWS = re.compile(r"[\\/]|[A-Za-z]:[\\/]")
"""A path absolute on Windows as Node's ``path`` reads it: from a separator, or from a drive's letter and one."""


def _is_absolute_on(platform: str, path: str) -> bool:
    """Whether ``path`` is absolute on ``platform``, as the contract reads it, Node's ``path`` there.

    Not ``os.path.isabs``, which reads the running system's paths, and on
    Windows, from Python 3.13, takes a path from the root without a drive as
    relative.
    """
    if platform == "win32":
        return _ABSOLUTE_ON_WINDOWS.match(path) is not None
    return path.startswith("/")


_FULLY_QUALIFIED_ON_WINDOWS = re.compile(
    r"[A-Za-z]:[\\/]"
    r"|[\\/]{2}[?.][\\/][Uu][Nn][Cc][\\/]+[^\\/]+[\\/]+[^\\/]+"
    r"|[\\/]{2}(?![?.][\\/][Uu][Nn][Cc](?:[\\/]|\Z))[^\\/]+[\\/]+[^\\/]+"
)
r"""A path that names one place on Windows whatever the current drive: from a drive's root, or a share's.

The contract's ``isFullyQualifiedOn``: a drive's letter, a colon and a
separator, or a share's server and name after two separators, or after
``\\?\UNC\`` or ``\\.\UNC\`` in a device path, so that a name joined to
it is a folder in it and not the share's own name, or a device's name, as
``\\?\C:\``. A drive-relative ``C:folder`` or ``\folder`` is not, nor
``\\server`` or ``\\?\UNC\server`` alone. The lookahead in its last
branch ends at ``\Z``, as JavaScript's ``$`` does, never before a final
line feed.
"""


_EXTENDED: Final = "\\\\?\\"
r"""The start of a path in the extended form, ``\\?\``, which Windows opens as written."""

_DISK_ROOT = re.compile(r"\\\\\?\\(?:[A-Za-z]:\\|[Uu][Nn][Cc]\\[^\\/]+\\([^\\/]+)(?:\\|\Z))")
r"""The root of a drive or a share a name in the extended form starts with, as the contract's ``diskRoot`` reads it.

``\\?\`` and a drive's letter, a colon and a separator, or ``\\?\UNC\``, a
server's name and a share's, which hold no ``/``, with the share's as its
group. A drive's letter is one of ASCII's and ``UNC`` is matched letter by
letter, with no folding of case, which would take the Kelvin sign for a
``K``. Any other name in that form starts at a device, as a pipe, the null
device or a volume does.
"""

_PIPE_SHARES: Final = ("PIPE", "MAILSLOT", "IPC$")
"""The shares through which a server gives its named pipes and mailslots, and the one SMB serves them through."""

_NOT_FULLY_QUALIFIED: Final = (
    "it is not fully qualified, from a drive's letter and its separator or a share's server and name, so Windows "
    "would read it from this process's current folder or drive: name it in full"
)


def _is_pipe_share(share: str, reading: Reading) -> bool:
    """Whether ``share`` is one of ``_PIPE_SHARES``, as Python folds case or as Windows compares names without case.

    Windows compares by its own table of upper case (``Reading.compare``),
    which may take for one letter a character Python's folding keeps apart;
    a share Windows cannot compare is taken as one, so that it is refused.
    """
    return any(
        share.upper() == name or share.lower() == name.lower() or reading.compare(share, name) not in (1, 3)
        for name in _PIPE_SHARES
    )


class _Named(NamedTuple):
    """A folder's path as Windows reads it, in the extended form, and the root of the drive or the share it is on."""

    name: str
    root: str


def _folder_named(path: str, reading: Reading) -> _Named | str:
    r"""The folder Windows reads ``path`` as, or why it names none, by the contract's rule for a folder.

    The contract's ``folderNameOf``: a path that is not fully qualified, which
    Windows would read from this process's current folder or drive, is
    refused; so is one whose reading names no drive and no share, as a pipe's,
    the null device's or a volume's name does, or is in a share of pipes, as
    Windows compares a share's name. A path in the extended form, ``\\?\``
    before it, is read as written, as Windows opens it; any other as Windows
    reads it (``Reading.full_path``).
    """
    if not _FULLY_QUALIFIED_ON_WINDOWS.match(path):
        return _NOT_FULLY_QUALIFIED
    answer = path if path.startswith(_EXTENDED) else reading.full_path(path)
    if answer is None:
        return "Windows could not read it as a path"
    if re.match(r"[A-Za-z]:\\", answer):
        name = _EXTENDED + answer
    elif re.match(r"\\\\[?.]\\", answer):
        name = _EXTENDED + answer[4:]
    elif answer.startswith(r"\\"):
        name = _EXTENDED + "UNC\\" + answer[2:]
    else:
        name = answer
    read = "it" if answer == path else f"Windows reads it as {answer}, which"
    root = _DISK_ROOT.match(name)
    if root is None:
        return (
            f"{read} names no drive and no share, as a pipe's or another device's name does, and only a file or a "
            "folder on a drive or a share is read"
        )
    share = root.group(1)
    if share is not None and _is_pipe_share(share, reading):
        return (
            f"{read} is in the share {json.dumps(share, ensure_ascii=False)}, through which a server gives its pipes "
            "and mailslots, not files, and only a file or a folder is read"
        )
    return _Named(name, root.group(0))


def _windows_refusal(path: str, reading: Reading) -> str | None:
    r"""Why ``path``, a state directory, is refused on Windows before anything opens it, or ``None`` where it is taken.

    By how Windows reads it and how this client opens it, both held to the
    contract's rule for a folder (``_folder_named``), which the Engine holds
    its state directory to: opening a pipe's name connects to whatever process
    serves it. The client resolves the state directory with
    ``os.path.realpath``, which opens ``ntpath.normpath``'s reading of it.
    On a hosted runner, Python 3.15's reads a ``..`` part by the text in the
    extended form too, where Windows opens a path as written, so that
    ``\\?\C:\Windows\..\Windows\System32`` opened another entry than Windows
    reads, while 3.10's leaves that form as written; which a Python does is read
    as it runs, by its reading. So that reading must name the drive or the share Windows reads
    the path on, and a path in the extended form it reads otherwise, but for a
    separator at its end, is refused, since Windows would open another entry.
    """
    as_windows = _folder_named(path, reading)
    if isinstance(as_windows, str):
        return as_windows
    opened = ntpath.normpath(path)
    if path.startswith(_EXTENDED) and opened not in (path, re.sub(r"[\\/]\Z", "", path)):
        return (
            f"Python, which opens it, reads it as {opened}, where Windows opens a path in the extended form as "
            "written, so that the two would reach different entries: name it in the ordinary form, as C:\\folder"
        )
    as_python = _folder_named(opened, reading)
    if isinstance(as_python, str):
        return f"Python, which opens it, reads it as {opened}, and {as_python}"
    if as_python.root.rstrip("\\") != as_windows.root.rstrip("\\"):
        return (
            f"Python, which opens it, reads it as {opened}, on another drive or share than Windows reads it on, "
            f'{as_windows.name}: name it in full, without a ".." part'
        )
    return None


_MAX_LINKS: Final = 63
"""The most links ``_windows_door`` follows from one path, as Windows follows at most 63."""

_LINK_TAGS: Final = (0xA000000C, 0xA0000003)
"""The reparse tags of a symbolic link and of a junction, ``IO_REPARSE_TAG_SYMLINK`` and ``..._MOUNT_POINT``."""


class _Unfollowed(NamedTuple):
    """Why a link's target is not followed."""

    reason: str


def _followed(link: str, target: str) -> str | _Unfollowed:
    r"""The path Windows follows the link at ``link`` to, whose target, as ``os.readlink`` gives it, is ``target``.

    One in the object manager's form, ``\??\`` before it, as a symbolic link to
    a device's or a pipe's name holds it, in the extended form, which names the
    same; one in the extended form or fully qualified as written; and any
    other with no separator at its start read from the folder the link is in,
    as Windows reads a relative target, by the text in place of the link's own
    name. Refused, failing closed: a target with one separator at its start,
    which Windows follows as a path of its object manager, as
    ``\Device\NamedPipe\<name>``, where the link is absolute, and from the root
    of the link's drive where it is relative, and which the target as read
    cannot tell apart, as a hosted runner showed of a link stored as
    ``\Device\NamedPipe\<name>``, which ``os.readlink`` gave as it is and
    ``os.path.realpath`` opened as the pipe; and one whose second character is
    a colon but that starts with no drive's letter and separator, which a
    drive's current folder, or no drive at all, would be read from, and which
    ``ntpath`` reads as a drive of its own.
    """
    named = _EXTENDED + target[4:] if target.startswith("\\??\\") else target
    if re.match(r"[\\/]{2}|[A-Za-z]:[\\/]", named):
        return named
    if re.match(r"[\\/]|.:", named, re.DOTALL):
        return _Unfollowed(
            f"the link at {link} has the target {target}, which is neither a full path nor one from the link's "
            "folder: Windows may follow a target that starts with one separator as a path of its object manager, as "
            "\\Device\\NamedPipe\\<name>, or from the root of the link's drive, which the target as read cannot tell "
            "apart: make the link's target a full path, or one from the link's folder"
        )
    return ntpath.normpath(ntpath.join(ntpath.dirname(link), named))


def _link_target(path: str) -> str | None:
    """The target of the link or junction at ``path``, or ``None`` where nothing is there or it is neither.

    Read by ``os.lstat`` and ``os.readlink``, which open the link itself and
    follow nothing, as a hosted runner showed of a link to a pipe, which
    neither connected to.

    Raises:
        OSError: The entry could not be read for another reason than that nothing is there.
    """
    try:
        found = os.lstat(path)
    except FileNotFoundError:
        return None
    if not stat.S_ISLNK(found.st_mode) and getattr(found, "st_reparse_tag", 0) not in _LINK_TAGS:
        return None
    return os.readlink(path)  # noqa: PTH115 (the target as text: a Path would parse it)


class _Windows(NamedTuple):
    """Windows' own calls the client's door makes there: how Windows reads a path, and an entry's reads."""

    reading: Reading
    calls: Calls


def _folder_above(name: str, root: str) -> str | None:
    r"""The folder above ``name``, a name in the extended form as ``_folder_named`` gives it, within ``root``.

    ``root`` is the root of the drive or the share ``name`` starts with. By
    Windows' reading, which splits such a name at ``\`` alone, without the
    separators a doubled one leaves at its end, and never above ``root``,
    which no folder holds; ``None`` where ``name`` is that root.
    """
    bare = root.rstrip("\\")
    trimmed = name.rstrip("\\")
    if len(trimmed) <= len(bare):
        return None
    above = trimmed[: trimmed.rindex("\\")].rstrip("\\")
    return root if len(above) <= len(bare) else above


def _holder_refusal(path: str, windows: _Windows) -> str | None:
    r"""Why ``path``, a state directory as given, is refused by the folder that holds it, or ``None`` where it is not.

    The folder that holds it is the one above Windows' reading of it
    (``_folder_named``), not above its text, so that the folder that holds
    ``<folder>\state\.`` is the one ``<folder>`` is in; it is named in the
    extended form, which Windows opens as written. That folder, or, where it
    is not there, the nearest folder above it that is, must let no account but
    this user, the system and the Administrators group add, rename or delete
    what it holds, and be owned by one of them, as the Engine holds it
    (``parent_problem_of``), by its owner and access list read from one handle
    (``read_entry``) before anything resolves the path: such an account could
    put a link to a pipe of its own at the path between the client's read of
    it and its resolve, which opens the path by its name again. A folder there
    that is a link or a junction is refused, failing closed, since the folder
    the path is then in is the one it leads to, which is not read. A drive's
    or a share's root, which no folder holds, has none to read. No folder
    above that one is read: an account that can change one of those can move
    the whole path, as the Engine says too.

    Raises:
        OSError: The folder or the account this process runs as could not be read.
    """
    named = _folder_named(path, windows.reading)
    if isinstance(named, str):
        # ``_windows_refusal`` holds the same rule and refuses first; refused here too, failing closed.
        return named
    holder = _folder_above(named.name, named.root)
    while holder is not None:
        entry = read_entry(windows.calls, holder)
        if entry is not None:
            if entry.kind == "Link":
                return (
                    f"the folder it is in, {holder}, is a link or a junction, so the folder that holds it is the one "
                    "that leads to, which is not read before the client resolves it: name the path through the folder "
                    "it leads to, or give the client its key"
                )
            problem = parent_problem_of(entry.access_list, entry.owner, windows.calls.user())
            if problem is None:
                return None
            return (
                f"the folder it is in, {holder}: {problem}, so another account could put a link to a pipe of its own "
                "in its place before the client resolves it: choose a folder within one only this user may change, as "
                "one under this user's profile, or give the client its key"
            )
        holder = _folder_above(holder, named.root)
    return None if named.name.rstrip("\\") == named.root.rstrip("\\") else "no folder above it is there"


def _windows_door(path: str, windows: _Windows) -> str | None:
    """Why ``path``, a state directory, is refused on Windows before anything opens it, or ``None`` where it is taken.

    By the rule on Windows' reading and the client's (``_windows_refusal``),
    for the path; by the folder that holds it (``_holder_refusal``); and, since
    ``os.path.realpath`` opens a link at the path as what it leads to and a link
    to a pipe's name connects as the name itself does, by the same rule for
    each link the path leads through at its end, read without following it
    (``_link_target``), as Windows follows it (``_followed``), up to
    ``_MAX_LINKS`` of them. A link within the path, before its end, is opened
    as a folder, which a pipe is not: no part of a path beyond it reaches one.

    Raises:
        OSError: The folder that holds the path, a link on the way, or the account this process runs as could not
            be read.
    """
    why = _windows_refusal(path, windows.reading) or _holder_refusal(path, windows)
    if why is not None:
        return why
    current = path
    for links in range(_MAX_LINKS + 1):
        target = _link_target(current)
        if target is None:
            return None
        if links == _MAX_LINKS:
            break
        followed = _followed(current, target)
        if isinstance(followed, _Unfollowed):
            return followed.reason
        current = followed
        why = _windows_refusal(current, windows.reading)
        if why is not None:
            return f"it leads by a link to {current}, which is refused: {why}"
    return f"it leads through more than {_MAX_LINKS} links"


def _as_written(platform: str, base: str, *parts: str) -> str:
    """``base`` and ``parts`` joined with ``platform``'s separator as written, not normalized, as the contract joins.

    The system then reads the path as it does any other (``_resolved``): on
    Linux and macOS a ``..`` after a symbolic link goes up from where the
    link leads, where Windows reads a ``..`` by the path's text alone.
    """
    separator = _separator_of(platform)
    return separator.join([base.removesuffix(separator), *parts])


def _on_windows(home: str, local_app_data: str | None) -> StateDirectoryMade | RelativeHome | UnreadableFolder:
    r"""The default state directory on Windows, the contract's: ``xrio\State`` in its ``localAppDataFolder``.

    The folder ``local_app_data`` (``LOCALAPPDATA``) names when it is fully
    qualified, or ``AppData\Local`` in the home folder when it is unset,
    empty or not, so that the folder does not move with the current drive.
    """
    if local_app_data is not None and _FULLY_QUALIFIED_ON_WINDOWS.match(local_app_data):
        if _REPLACEMENT_CHARACTER in local_app_data:
            return UnreadableFolder(LOCAL_APP_DATA_VARIABLE, None)
        return StateDirectoryMade(_as_written("win32", local_app_data, "xrio", "State"), LOCAL_APP_DATA_VARIABLE)
    if not _FULLY_QUALIFIED_ON_WINDOWS.match(home):
        return RelativeHome("USERPROFILE", LOCAL_APP_DATA_VARIABLE)
    if _REPLACEMENT_CHARACTER in home:
        return UnreadableFolder("USERPROFILE", LOCAL_APP_DATA_VARIABLE)
    return StateDirectoryMade(_as_written("win32", home, "AppData", "Local", "xrio", "State"), "USERPROFILE")


def _elsewhere(platform: str, home: str, data_home: str | None) -> StateDirectoryMade | RelativeHome | UnreadableFolder:
    """The default state directory off Windows, the contract's: ``xrio`` in macOS's folder or ``XDG_DATA_HOME``'s."""
    if platform != "darwin" and data_home is not None and _is_absolute_on(platform, data_home):
        if _REPLACEMENT_CHARACTER in data_home:
            return UnreadableFolder(DATA_HOME_VARIABLE, None)
        return StateDirectoryMade(_as_written(platform, data_home, "xrio"), DATA_HOME_VARIABLE)
    instead_of: Literal["XDG_DATA_HOME"] | None = None if platform == "darwin" else DATA_HOME_VARIABLE
    if not _is_absolute_on(platform, home):
        return RelativeHome("HOME", instead_of)
    if _REPLACEMENT_CHARACTER in home:
        return UnreadableFolder("HOME", instead_of)
    if platform == "darwin":
        return StateDirectoryMade(_as_written(platform, home, "Library", "Application Support", "xrio"), "HOME")
    return StateDirectoryMade(_as_written(platform, home, ".local", "share", "xrio"), "HOME")


def default_state_directory_of(
    platform: str, home: str, data_home: str | None, local_app_data: str | None
) -> StateDirectoryMade | RelativeHome | UnreadableFolder:
    r"""The default state directory made from a place, the contract's ``defaultStateDirectory``.

    ``xrio`` in ``~/Library/Application Support`` on macOS; ``xrio\State``
    in ``local_app_data`` (``LOCALAPPDATA``) on Windows, or in
    ``AppData\Local`` in the home folder when that is unset, empty or not
    fully qualified; on any other system, ``xrio`` in ``data_home``
    (``XDG_DATA_HOME``), or in ``~/.local/share`` when that is unset, empty
    or relative. A pure function of what it is given, the system as
    ``sys.platform`` names it and each folder as Node reads it, so that the
    contract's table of cases holds it to the Engine's rule.
    """
    if platform == "win32":
        return _on_windows(home, local_app_data)
    return _elsewhere(platform, home, data_home)


def default_state_directory() -> str:
    r"""Where the Engine keeps its state unless told otherwise, as ``xrio`` finds it, written as it is made.

    ``XRIO_STATE_DIRECTORY`` when it is set; otherwise the default in the
    system's folder for an application's data, by the contract's rule
    (``default_state_directory_of``), each folder read as Node reads its bytes:
    ``xrio`` in ``~/Library/Application Support`` on macOS; ``xrio\State``
    in ``LOCALAPPDATA`` on Windows, or in ``AppData\Local`` in the home
    folder, which ``USERPROFILE`` names there, when that is unset, empty or
    not fully qualified; and elsewhere ``xrio`` in ``XDG_DATA_HOME``, or in
    ``~/.local/share`` when that is unset, empty or relative. Neither ``--state-directory`` nor the config file's
    ``stateDirectory`` is read: give such a directory as ``state_directory``.

    Returns:
        The state directory's path, as written.

    Raises:
        KeyFileError: The folder would be made from a home folder that is set
            but is not an absolute path, or from a folder that holds U+FFFD or
            bytes that are not UTF-8, which ``xrio`` refuses too, or no home
            folder can be found.
    """
    named = os.environ.get(STATE_DIRECTORY_VARIABLE)
    if named:
        return named
    home_variable = _home_variable_of(sys.platform)
    home = os.environ.get(home_variable)
    if home is None and sys.platform == "win32":
        # With no USERPROFILE, the folder Windows gives for the account's profile, as Node's lookup takes it.
        home = profile_folder()
    elif home is None:
        # With no HOME, the account's own home folder, as Node's and Python's lookups both take it.
        try:
            home = str(Path.home())
        except RuntimeError:
            # No HOME, and no entry of this user's in the account database, as in some containers.
            home = None
    data = os.environ.get(DATA_HOME_VARIABLE) if sys.platform not in ("darwin", "win32") else None
    local_app_data = os.environ.get(LOCAL_APP_DATA_VARIABLE) if sys.platform == "win32" else None
    # No home folder is read as an empty one, which is no absolute path: the default is then made from the
    # system's own variable when it names a folder, or refused for want of a home below.
    made = default_state_directory_of(
        sys.platform,
        "" if home is None else _as_node_reads(home, sys.platform),
        None if data is None else _as_node_reads(data, sys.platform),
        None if local_app_data is None else _as_node_reads(local_app_data, sys.platform),
    )
    if isinstance(made, StateDirectoryMade):
        return _as_the_system_writes(made.path, sys.platform)
    if isinstance(made, UnreadableFolder):
        message = (
            f"No key was given, and the Engine's default state directory would be made from {made.variable}, "
            "which holds U+FFFD or bytes that are not UTF-8, as xrio refuses it: U+FFFD stands for bytes that "
            f"could not be read as UTF-8. Set {made.variable} so that its bytes are UTF-8, or give state_directory"
        )
        raise KeyFileError(message)
    if home is None:
        # Windows gives no profile's folder, or the account database no home folder, to the Engine either, which
        # asks the same; a client that cannot ask Windows is refused before this (read_key).
        unfound = (
            "the account database has no home folder for this user"
            if made.variable == "HOME"
            else "Windows gives no profile's folder for this account"
        )
        message = (
            f"No key was given, and the Engine's default state directory cannot be found: {made.variable} is "
            f"unset and {unfound}. Set {made.variable}, or give state_directory"
        )
        raise KeyFileError(message)
    # A path from the current drive's root is absolute on Windows too, so there the message names what is asked.
    usable = "a fully qualified path, with a drive or a share" if made.variable == "USERPROFILE" else "an absolute path"
    message = (
        f"No key was given, and the Engine's default state directory would be made from {made.variable}, which "
        f"is not {usable}: set {made.variable} to one, or give state_directory"
    )
    raise KeyFileError(message)


def _is_utf_8(text: str, platform: str) -> bool:
    """Whether the name the system gives for ``text`` is UTF-8, as the Engine reads a name (``_as_node_reads``)."""
    if platform == "win32":
        return _LONE_SURROGATE.search(text) is None
    try:
        os.fsencode(text).decode("utf-8")
    except UnicodeDecodeError:
        return False
    return True


_NOT_TAKEN_BY_THE_ENGINE = (
    "is empty or holds a NUL character, U+FFFD or bytes that are not UTF-8, as xrio would not take one: U+FFFD "
    "stands for bytes that could not be read as UTF-8"
)
"""Why a state directory the Engine would not take is refused, as a clause after its name."""

_UNWRITABLE = "holds an unpaired surrogate, which no name in UTF-8 can hold, as xrio would not take one"
"""Why a state directory no system can name in UTF-8 is refused, as a clause after its name."""


def _as_the_system_names(text: str, platform: str) -> str | None:
    """``text``, a name a caller gives, as the system's own text for the name Node would write for it.

    Node writes a name as UTF-8. On POSIX, text the system's encoding cannot
    write, as a character outside ASCII in a C locale, is turned into the
    system's own text for the bytes it names: each character as UTF-8, as
    Node writes it, and each of the system's own stand-ins for a byte, as
    a name it gave holds, as that byte. Text it can write, its own, is kept.
    On Windows the system takes text as it is. ``None`` for an unpaired
    surrogate that stands for no byte, which no name in UTF-8 can hold.
    """
    if platform == "win32":
        return text
    try:
        os.fsencode(text)
    except UnicodeEncodeError:
        try:
            return os.fsdecode(text.encode("utf-8", "surrogateescape"))
        except UnicodeEncodeError:
            return None
    return text


def _why_unusable(state_directory: str, platform: str) -> str | None:
    """Why the client refuses ``state_directory``, the system's own text for it, before the system is asked.

    As the Engine's settings refuse one, by the TypeScript client's rule:
    empty, or holding a NUL character, U+FFFD or bytes that are not UTF-8,
    read as Node reads the name (``_as_node_reads``), each of which would name
    another folder than the one meant.
    """
    if state_directory == "" or "\x00" in state_directory:
        return _NOT_TAKEN_BY_THE_ENGINE
    return _NOT_TAKEN_BY_THE_ENGINE if _REPLACEMENT_CHARACTER in _as_node_reads(state_directory, platform) else None


def _paired(text: str) -> str:
    """``text`` with each surrogate pair in it as the one character the pair stands for, as Node reads a pair.

    A caller's text can hold a pair as two code points, which a name in UTF-8
    holds as one character. A caller's half alone is kept, and refused as
    one; one of the system's stand-ins for a byte stays that byte.
    """
    return text.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "surrogatepass")


class _CLibrary(NamedTuple):
    """The C library's ``realpath`` and ``free``, and the ``ctypes`` functions that read its error and its answer."""

    realpath: Callable[[bytes, None], int | None]
    """``realpath(3)``, whose answer is a pointer to memory it allocates, ``None`` when it fails."""
    free: Callable[[int], None]
    """``free(3)``, for that memory."""
    get_errno: Callable[[], int]
    """The error number the last call in this thread left, kept by ``use_errno``."""
    string_at: Callable[[int], bytes]
    """The bytes a pointer points at, up to the NUL that ends them."""


@functools.cache
def _c_library() -> _CLibrary | None:
    """The C library's ``realpath(3)`` and ``free(3)``, or ``None`` where Python cannot call them.

    ``ctypes`` is imported here and not as the module is, so that a Python
    built without libffi, which has none, still imports the SDK; a C library
    without either symbol gives ``None`` too.
    """
    try:
        import ctypes  # noqa: PLC0415 (a Python built without libffi has none, and the SDK still imports there)
    except ImportError:
        return None
    try:
        library = ctypes.CDLL(None, use_errno=True)
        realpath, free = library.realpath, library.free
    except (OSError, AttributeError):
        return None
    # The answer is taken as a pointer, not as text, so that the memory realpath gives can be freed.
    realpath.argtypes = [ctypes.c_char_p, ctypes.c_void_p]
    realpath.restype = ctypes.c_void_p
    free.argtypes = [ctypes.c_void_p]
    free.restype = None
    return _CLibrary(realpath, free, ctypes.get_errno, ctypes.string_at)


def _real_path(name: str, platform: str) -> str:
    """``name`` as the system reads it, every symbolic link followed, as the Engine resolves a state directory.

    On POSIX by the C library's own ``realpath(3)``, which the Engine's
    ``fs.promises.realpath`` calls. Where Python and Node both use glibc, on a
    Linux whose C library it is, the two are one function, so they read one
    name alike: a folder in it that is not one, as a name that goes up from a
    file, too many links, or a name longer than the C library takes, is
    refused as the Engine refuses it. On another C library, as musl or
    macOS's, the same call is made, and its agreement with the Engine is not
    checked here; macOS's may give a program built there another symbol than
    the one ``ctypes`` finds. The name goes as the file system's bytes, and
    the answer comes back the same way, stand-ins for bytes included. On
    Windows by ``os.path.realpath``, given the name anchored as the Engine
    anchors it; its agreement with the Engine's resolver there is not checked
    here.

    A stated limit: where Python cannot call the C library (``_c_library``),
    the client reads the name with ``os.path.realpath``, which takes, where
    the Engine refuses, a name that goes up from a file on Python 3.10, more
    passes through links than the C library takes, and a name longer than it
    takes.

    Raises:
        OSError: The name is refused, with the system's own error, as
            ``FileNotFoundError`` for one that does not exist.
    """
    library = None if platform == "win32" else _c_library()
    if library is None:
        return os.path.realpath(name, strict=True)
    found = library.realpath(os.fsencode(name), None)
    if not found:
        # This call's own error, kept for this thread by use_errno.
        number = library.get_errno()
        raise OSError(number, os.strerror(number), name)
    try:
        return os.fsdecode(library.string_at(found))
    finally:
        library.free(found)


def _checked_name(written: str, platform: str) -> str:
    """The name the system opens for ``written``, a state directory given or named, refused as the Engine refuses it.

    Checked alone, and then made absolute where it is read from, as the
    Engine anchors a flag or a variable: an absolute name as it is, and a
    relative one, relative as the contract reads ``platform``'s names, joined
    to the working directory, read once, as written and not normalized, and
    checked again whole. So the name resolved is the name checked, whatever
    the working directory becomes after, and on Windows ``D:state`` is joined
    to it as the Engine joins it.

    Raises:
        KeyFileError: It is empty or holds a NUL character, U+FFFD, bytes that
            are not UTF-8, or an unpaired surrogate that stands for no byte
            (``_why_unusable``, ``_as_the_system_names``); or it is relative,
            and the working directory it is read from cannot be found, as the
            Engine cannot start without one, or holds U+FFFD or bytes that are
            not UTF-8.
    """
    named = _as_the_system_names(_paired(written), platform)
    why = _UNWRITABLE if named is None else _why_unusable(named, platform)
    if named is None or why is not None:
        message = (
            f"No key was given, and the Engine's state directory {written!r} {why}. Give the client its key or "
            "another state directory"
        )
        raise KeyFileError(message)
    if _is_absolute_on(platform, named):
        return named
    try:
        working = str(Path.cwd())
    except OSError as error:
        message = (
            f"No key was given, and the Engine's state directory {written!r} is relative, and the working directory "
            f"it is read from cannot be found: {error.strerror}. Give it as an absolute path, or give the client its "
            "key"
        )
        raise KeyFileError(message) from None
    anchored = _as_written(platform, working, named)
    if _why_unusable(anchored, platform) is not None:
        message = (
            f"No key was given, and the Engine's state directory {written!r} is read from the working directory, "
            f"{working!r}, whose name holds U+FFFD or bytes that are not UTF-8, which xrio refuses in a path read from "
            "there: U+FFFD stands for bytes that could not be read as UTF-8. Give it as an absolute path, or give the "
            "client its key"
        )
        raise KeyFileError(message)
    return anchored


def _resolved(state_directory: str | os.PathLike[str], windows: _Windows | None) -> str:
    """The state directory as the system reads it, as the Engine opens it: every symbolic link in it followed.

    So a ``..`` after a link goes up from where the link leads, and two
    spellings of one state directory find one key file. On Windows, where
    ``windows`` gives Windows' own calls, the name, the folder that holds it
    and each link it leads through at its end are first held to the rules the
    Engine holds its state directory to (``_windows_door``), before anything
    resolves it: the resolve opens the name, and opening a pipe's name
    connects to whatever process serves it.

    Raises:
        KeyFileError: It is empty or holds a NUL character, U+FFFD, bytes that are not UTF-8 or an unpaired
            surrogate that stands for no byte, as the Engine refuses a state directory that does, or it is relative
            and read from a working directory that cannot be found, or whose name holds U+FFFD or bytes that are
            not UTF-8; or, on Windows, it is not fully qualified, or it, or a link it leads to, is read by Windows
            or by the client as naming no drive and no share, or as in a share of pipes, or elsewhere than Windows
            reads it; or it does not exist or cannot be read, as the Engine reads it, or its resolved name is not
            UTF-8, which the Engine refuses too.
    """
    # The name's own text, read once by str's own method: a subclass's methods, which os.path would call, could
    # name another directory than the one checked.
    written = str.__str__(os.fspath(state_directory))
    named = _checked_name(written, sys.platform)
    try:
        why = None if windows is None else _windows_door(named, windows)
    except OSError as error:
        message = f"No key was given, and the Engine's state directory {written!r} cannot be read: {error.strerror}"
        raise KeyFileError(message) from None
    if why is not None:
        message = (
            f"No key was given, and the Engine's state directory {written!r} is not read: {why}. Give the client its "
            "key or another state directory"
        )
        raise KeyFileError(message)
    try:
        # The name checked, not the path-like object, which could give another when asked again.
        resolved = _real_path(named, sys.platform)
    except FileNotFoundError:
        message = (
            f"No key was given, and the Engine's state directory {written!r} does not exist: start the Engine with "
            "xrio serve"
        )
        raise KeyFileError(message) from None
    except OSError as error:
        message = f"No key was given, and the Engine's state directory {written!r} cannot be read: {error.strerror}"
        raise KeyFileError(message) from None
    if not _is_utf_8(resolved, sys.platform):
        message = f"No key was given, and the Engine's state directory {written!r} resolves to a name that is not UTF-8"
        raise KeyFileError(message) from None
    return resolved


def read_key(state_directory: str | os.PathLike[str] | None) -> str:
    """The key in the key file of ``state_directory``, or of the default one for ``None``, read as the Engine reads it.

    On Windows, where only Windows' own calls read who may read the file, a
    Python that cannot make them, as one built without libffi, is refused
    first, before any state directory is looked for, since no key file could
    be checked there and only a key given leads on.
    The state directory is read as the system reads it, every link in it
    followed, as the Engine opens it; on Windows, a state directory Windows
    reads as naming no drive and no share, as a pipe's name does, or as in a
    share of pipes, or one not fully qualified, is refused before anything
    opens it, as the Engine refuses it. The file is then opened once, with no
    link at its name followed, and what it is, who may read it and its bytes
    are all read through that one open, so that what is judged is the file
    whose key is used. It must be a regular file, and private as the Engine
    requires: on Windows, by its access list, which only this user, the system
    and the Administrators group may read or change by, with an OWNER RIGHTS
    entry that keeps another owner from changing it (``_read_on_windows``); on
    any other system, this user's and with no right for the group or other
    users by its mode, opened without waiting, so that a named pipe there
    cannot hold the read (``_read_elsewhere``). It is read as UTF-8, and
    whitespace and a byte-order mark around the key are taken, as the Engine
    takes them.

    Args:
        state_directory: The Engine's state directory, or ``None`` for the
            default one (``default_state_directory``).

    Returns:
        The key.

    Raises:
        KeyFileError: The state directory is empty or holds a NUL character,
            U+FFFD, bytes that are not UTF-8 or an unpaired surrogate that
            stands for no byte, or is relative and read from a working
            directory that cannot be found, or whose name holds U+FFFD or
            bytes that are not UTF-8; or, on Windows, it is not fully
            qualified, or Windows reads it as naming no drive and no share, or
            as in a share of pipes; or it does not exist or cannot be read,
            or resolves to a name that is not UTF-8; or the file is missing or
            cannot be read, holds no key, or is one the Engine would refuse;
            or, on Windows, Python here cannot call Windows' own functions, or
            cannot read the account it runs as, so that the file cannot be
            checked; or no default state directory can be found or made.
            Its message names the state directory, the file, or the variable
            the default is made from, where there is one, never what the file
            holds.
    """
    if sys.platform == "win32":
        calls, reading = windows_calls(), windows_reading()
        if calls is None or reading is None:
            message = (
                "No key was given, and the Engine's key file cannot be checked: this Python cannot call Windows' own "
                "functions through ctypes, so the file's access list cannot be read. Give the client its key"
            )
            raise KeyFileError(message)
        path = _key_file_of(state_directory, _Windows(reading, calls))
        content = _read_on_windows(calls, path)
    else:
        path = _key_file_of(state_directory, None)
        content = _read_elsewhere(path)
    key = _AROUND.sub("", content.decode("utf-8", errors="replace")) if len(content) <= _MAX_BYTES else ""
    if not is_engine_key(key):
        message = f"No key was given, and the Engine's key file {path} holds no key, which is {KEY_FORM}"
        raise KeyFileError(message)
    return key


def _missing(path: str) -> KeyFileError:
    """The refusal of a key file that is not there."""
    message = f"No key was given, and the Engine's key file {path} does not exist: start the Engine with xrio serve"
    return KeyFileError(message)


def _key_file_of(state_directory: str | os.PathLike[str] | None, windows: _Windows | None) -> str:
    """The key file's path in ``state_directory``, or in the default one for ``None``, read as the Engine opens it.

    On Windows, ``windows`` gives Windows' own calls (``_resolved``).
    """
    named = default_state_directory() if state_directory is None else state_directory
    return os.path.join(_resolved(named, windows), FILE_NAME)  # noqa: PTH118 (a path as the system gave it)


def _read_on_windows(calls: Calls, path: str) -> bytes:
    """The bytes of the key file at ``path``, up to one past the most it holds, once its access list is judged.

    Read through one handle on the entry at ``path`` itself, by Windows' own
    calls (``_windows_access.read_file``): a symbolic link or a junction
    there is refused and never followed, a folder is no regular file, and the
    list judged (``_windows_access.problem_of``) is that of the file whose
    bytes are given, by ``calls``.
    """
    try:
        found = read_file(calls, path, _MAX_BYTES)
    except OSError as error:
        message = f"No key was given, and the Engine's key file {path} cannot be read: {error.strerror}"
        raise KeyFileError(message) from None
    if found is None:
        raise _missing(path)
    if found.kind == "Link":
        message = (
            f"No key was given, and the Engine's key file {path} cannot be read: it is a symbolic link or a junction"
        )
        raise KeyFileError(message)
    if found.kind == "Folder":
        message = f"No key was given, and the Engine's key file {path} is not a regular file"
        raise KeyFileError(message)
    try:
        user = calls.user()
    except OSError as error:
        message = (
            f"No key was given, and the Engine's key file {path} cannot be checked: the account this program runs as "
            f"cannot be read from Windows ({error.strerror}). Give the client its key"
        )
        raise KeyFileError(message) from None
    problem = problem_of(found.access_list, user)
    if problem is not None:
        message = f"No key was given, and the Engine's key file {path} is one the Engine refuses: {problem}"
        raise KeyFileError(message)
    return found.contents


if sys.platform != "win32":

    def _read_elsewhere(path: str) -> bytes:
        """The key file's bytes at ``path``, up to one past the most it holds, once its owner and mode are judged."""
        descriptor = _opened(path)
        refusal = _refusal(os.fstat(descriptor))
        if refusal is not None:
            os.close(descriptor)
            message = f"No key was given, and the Engine's key file {path} {refusal}"
            raise KeyFileError(message)
        with os.fdopen(descriptor, "rb") as file:
            return file.read(_MAX_BYTES + 1)

    def _opened(path: str) -> int:
        """``path`` opened for reading, with no symbolic link followed and without waiting."""
        try:
            return os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except FileNotFoundError:
            raise _missing(path) from None
        except OSError as error:
            # O_NOFOLLOW refuses a symbolic link with ELOOP.
            reason = "it is a symbolic link" if error.errno == errno.ELOOP else error.strerror
            message = f"No key was given, and the Engine's key file {path} cannot be read: {reason}"
            raise KeyFileError(message) from None

    def _refusal(status: os.stat_result) -> str | None:
        """Why the Engine would refuse a key file of ``status``, in words after its path, or ``None``.

        Off Windows, where a file's owner and mode say who may read it.
        """
        if not stat.S_ISREG(status.st_mode):
            return "is not a regular file"
        if status.st_uid != os.geteuid():
            return "belongs to another user, and the Engine refuses it"
        if status.st_mode & 0o077:
            return "has a mode that gives the group or other users rights to it, and the Engine refuses it"
        return None
