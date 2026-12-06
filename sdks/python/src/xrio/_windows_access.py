# SPDX-License-Identifier: MIT
"""On Windows, the key file read as the Engine reads it there: through one handle, with its access list judged.

Windows keeps no mode bits, and a file's mode as Python reports it there says
nothing of who may read it: who may is the file's access list. So the key
file is opened once, by Windows' own ``CreateFileW`` through ``ctypes``,
without following a link or a junction at its name, and its kind, its access
list and its bytes all come from that one handle (``read_file``), so that the
list judged is the list of the file whose bytes are used and no entry put at
the name between two opens is read. The list's entries are read from the
bytes Windows keeps them in, each one's type, flags, rights and account, with
no text parsed (``entries_of``), and judged as the Engine judges the access
list of its key file (``problem_of``). No program is started.

It also reads the profile's folder of the account this process runs as
(``profile_folder``), through the same libraries and the same open of the
process's token, as the default state directory is made from where
``USERPROFILE`` is unset; and how Windows reads a path and a share's name
(``windows_reading``), by calls that read text and open nothing, so that a
state directory is judged by Windows' reading of it before anything opens it.
"""

import contextlib
import functools
import sys
from collections.abc import Callable, Iterator
from typing import Any, Final, Literal, NamedTuple


class ListEntry(NamedTuple):
    """One entry of an access list, as Windows keeps it."""

    type: int
    """0 for a plain grant, 1 for a plain deny; any other is one with a condition, or for an object, or else."""
    flags: int
    """How it is passed on, and whether it was taken from the folder above."""
    rights: int
    """The rights it gives or takes, as a mask."""
    account: str | None
    """For a plain grant or deny, whom it is about, as Windows writes a security identifier; for any other, none."""


AccessList = tuple[ListEntry, ...] | None
"""An access list's entries in their order, or ``None`` for an entry with no list at all, which lets anyone do all."""


class Found(NamedTuple):
    """What is at a path, read from one handle on the entry itself."""

    kind: Literal["File", "Folder", "Link"]
    """A regular file, a folder, or a link or a junction, which is read as itself and never followed."""
    access_list: AccessList
    """A regular file's access list; none read for a folder or a link."""
    contents: bytes
    """A regular file's bytes, up to one past the limit asked for; none read for a folder or a link."""


class Entry(NamedTuple):
    """What is at a path, its kind, its owner and its access list, read from one handle on the entry itself."""

    kind: Literal["File", "Folder", "Link"]
    """A regular file, a folder, or a link or a junction, which is read as itself and never followed."""
    owner: str
    """The account that owns it, as Windows writes a security identifier."""
    access_list: "AccessList"
    """Its access list."""


class Calls(NamedTuple):
    """Windows' own calls ``read_file`` makes, each failing with ``OSError`` and Windows' error, as ``WinError``."""

    open: Callable[[str, bool], int]
    """A handle on the entry at an extended path, opened as itself, to read its list and its data, or, with backup
    semantics, its list alone, which is how a folder opens."""
    attributes: Callable[[int], int]
    """The entry's attributes, read through its handle (``GetFileInformationByHandle``)."""
    access_list: Callable[[int], bytes | None]
    """The bytes of the entry's access list, read through its handle (``GetSecurityInfo``); none where it has none."""
    read: Callable[[int, int], bytes]
    """Up to so many of the entry's bytes, read through its handle from where it stands (``ReadFile``)."""
    close: Callable[[int], None]
    """Closes a handle."""
    user: Callable[[], str]
    """The account this process runs as, read from its token, as Windows writes a security identifier."""
    owner: Callable[[int], str]
    """The account that owns the entry, read through its handle (``GetSecurityInfo``), as Windows writes it."""


class Reading(NamedTuple):
    """How Windows reads a path and a share's name, by its own calls, which read text and open nothing."""

    full_path: Callable[[str], str | None]
    """The full path Windows reads a path as (``GetFullPathNameW``), or ``None`` where it gives none."""
    compare: Callable[[str, str], int]
    """Two names compared as Windows compares them without case (``CompareStringOrdinal``): 1 where the first comes
    before the second, 2 where they are equal, 3 where it comes after, 0 where Windows cannot compare them."""


FILE_ATTRIBUTE_DIRECTORY: Final = 0x10
FILE_ATTRIBUTE_REPARSE_POINT: Final = 0x400


def _extended(path: str) -> str:
    r"""``path``, absolute and resolved, in its extended form, ``\\?\`` before it, which Windows does not normalize.

    So that a name that ends in a period or a space is opened as named, as the
    Engine opens it.
    """
    if path.startswith(("\\\\?\\", "\\\\.\\")):
        return path
    if path.startswith("\\\\"):
        return "\\\\?\\UNC\\" + path[2:]
    return "\\\\?\\" + path


def _not_a_file(attributes: int) -> Found | None:
    """A link or a junction, or a folder, by an entry's ``attributes``; ``None`` for a regular file."""
    if attributes & FILE_ATTRIBUTE_REPARSE_POINT:
        return Found("Link", None, b"")
    if attributes & FILE_ATTRIBUTE_DIRECTORY:
        return Found("Folder", None, b"")
    return None


def read_file(calls: Calls, path: str, limit: int) -> Found | None:
    """What is at ``path``, absolute and resolved, read through ``calls`` from one handle on the entry itself.

    The entry is opened as any account opens it, so that a deny of reading it
    holds against this user, with no link or junction at ``path`` followed. A
    folder opens only with backup semantics, which for an account whose
    backup privilege is enabled reads it whatever its list says; so that open
    is made only where the first failed, and only tells a folder or a link,
    neither of which is read further: a file that opens only so is refused
    with the first open's error, as one this user may not read. A regular file's access list and its bytes,
    up to one past ``limit``, come from the one handle; a link or a junction is
    read as itself and nothing of what it names is read.

    Returns:
        What is there, or ``None`` where Windows says no such entry is there.

    Raises:
        OSError: An open failed for another reason than that nothing is there, or
            a read through the handle failed, with Windows' error, or the list
            read is not one whole.
    """
    name = _extended(path)
    try:
        handle = calls.open(name, False)  # noqa: FBT003 (the backup flag, positional as Windows' own)
    except FileNotFoundError:
        return None
    except OSError as refused:
        return _opened_with_backup(calls, name, refused)
    try:
        found = _not_a_file(calls.attributes(handle))
        if found is not None:
            return found
        access_list = calls.access_list(handle)
        entries = None if access_list is None else entries_of(access_list)
        if access_list is not None and entries is None:
            raise OSError(None, "its access list could not be read whole")
        return Found("File", entries, _contents(calls, handle, limit))
    finally:
        calls.close(handle)


def _opened_with_backup(calls: Calls, name: str, refused: OSError) -> Found:
    """What is at ``name`` where the plain open was ``refused``: a folder, or a link, opened with backup semantics.

    Raises:
        OSError: ``refused``, where that open fails too or finds a regular file.
    """
    try:
        handle = calls.open(name, True)  # noqa: FBT003 (the backup flag, positional as Windows' own)
    except OSError:
        raise refused from None
    try:
        found = _not_a_file(calls.attributes(handle))
    finally:
        calls.close(handle)
    if found is None:
        raise refused from None
    return found


def read_entry(calls: Calls, path: str) -> Entry | None:
    """What is at ``path``, absolute, read through ``calls`` from one handle on the entry itself.

    Opened as ``read_file`` opens an entry, with no link or junction at
    ``path`` followed: as any account opens it, and, where that fails, as a
    folder opens, with backup semantics. Its kind, its owner and its access
    list all come from that one handle, so that what is judged of them is of
    one entry.

    Returns:
        What is there, or ``None`` where Windows says no such entry is there.

    Raises:
        OSError: Both opens failed for another reason than that nothing is
            there, with the first's error, or a read through the handle
            failed, or the list read is not one whole.
    """
    name = _extended(path)
    try:
        handle = calls.open(name, False)  # noqa: FBT003 (the backup flag, positional as Windows' own)
    except FileNotFoundError:
        return None
    except OSError as refused:
        try:
            handle = calls.open(name, True)  # noqa: FBT003 (the backup flag, positional as Windows' own)
        except FileNotFoundError:
            return None
        except OSError:
            raise refused from None
    try:
        attributes = calls.attributes(handle)
        kind: Literal["File", "Folder", "Link"] = (
            "Link"
            if attributes & FILE_ATTRIBUTE_REPARSE_POINT
            else "Folder"
            if attributes & FILE_ATTRIBUTE_DIRECTORY
            else "File"
        )
        access_list = calls.access_list(handle)
        entries = None if access_list is None else entries_of(access_list)
        if access_list is not None and entries is None:
            raise OSError(None, "its access list could not be read whole")
        return Entry(kind, calls.owner(handle), entries)
    finally:
        calls.close(handle)


def _contents(calls: Calls, handle: int, limit: int) -> bytes:
    """The bytes of the file open as ``handle``, from where it stands, up to one past ``limit``."""
    chunks: list[bytes] = []
    total = 0
    while total <= limit:
        chunk = calls.read(handle, limit + 1 - total)
        if not chunk:
            break
        chunks.append(chunk)
        total += len(chunk)
    return b"".join(chunks)


_SID_HEADER_SIZE: Final = 8
_SID_MOST_PARTS: Final = 15


def sid_text(sid: bytes) -> str | None:
    """A security identifier's bytes written as Windows writes it, as ``S-1-5-21-...``, or ``None`` for none.

    Its revision, its authority, in hex past 32 bits, and its parts; bytes
    past its last part are not read.
    """
    if len(sid) < _SID_HEADER_SIZE or sid[0] != 1:
        return None
    parts = sid[1]
    if parts > _SID_MOST_PARTS or len(sid) < _SID_HEADER_SIZE + 4 * parts:
        return None
    authority = int.from_bytes(sid[2:_SID_HEADER_SIZE], "big")
    written = str(authority) if authority < 2**32 else f"0x{authority:012X}"
    at = _SID_HEADER_SIZE
    numbers = (str(int.from_bytes(sid[at + 4 * index : at + 4 * index + 4], "little")) for index in range(parts))
    return "-".join(("S-1", written, *numbers))


def token_user_account(record: bytes, address: int, pointer_size: int) -> str | None:
    """The account a TOKEN_USER record names, as ``GetTokenInformation`` writes it at ``address``, or ``None``.

    The record is a pointer to the account's identifier and a 32-bit field,
    which take two of the machine's pointers, ``pointer_size`` bytes each,
    and Windows writes the identifier in the same record after them. It is
    read there, and a pointer that leads into those fields or past the
    record's end, counted modulo the pointer's range as the machine counts,
    gives none, so that no memory but the record's is read.
    """
    fields = 2 * pointer_size
    if len(record) < fields:
        return None
    at = (int.from_bytes(record[:pointer_size], "little") - address) % 2 ** (8 * pointer_size)
    return sid_text(record[at:]) if fields <= at < len(record) else None


_ACL_HEADER_SIZE: Final = 8
_ENTRY_FIXED_SIZE: Final = 8
_ACCESS_ALLOWED: Final = 0
_ACCESS_DENIED: Final = 1


def entries_of(acl: bytes) -> tuple[ListEntry, ...] | None:
    """The entries of the access list ``acl`` holds, the bytes of Windows' ``ACL``, or ``None`` where it is not whole.

    Not whole: a revision but 2 or 4, an entry past the list's end or shorter
    than its header and mask, or a plain grant's or deny's account that is no
    security identifier. For a plain grant or deny, its account follows its
    mask; any other type is seen by its type, flags and mask alone, and
    nothing after them read, so that a condition is never read.
    """
    if len(acl) < _ACL_HEADER_SIZE or acl[0] not in (2, 4):
        return None
    size = int.from_bytes(acl[2:4], "little")
    count = int.from_bytes(acl[4:6], "little")
    if size > len(acl):
        return None
    entries: list[ListEntry] = []
    offset = _ACL_HEADER_SIZE
    for _ in range(count):
        if offset + _ENTRY_FIXED_SIZE > size:
            return None
        kind, flags = acl[offset], acl[offset + 1]
        entry_size = int.from_bytes(acl[offset + 2 : offset + 4], "little")
        if entry_size < _ENTRY_FIXED_SIZE or offset + entry_size > size:
            return None
        plain = kind in (_ACCESS_ALLOWED, _ACCESS_DENIED)
        account = sid_text(acl[offset + _ENTRY_FIXED_SIZE : offset + entry_size]) if plain else None
        if plain and account is None:
            return None
        entries.append(ListEntry(kind, flags, int.from_bytes(acl[offset + 4 : offset + 8], "little"), account))
        offset += entry_size
    return tuple(entries)


# An entry's flag, and the rights a mask may hold, by the names Windows gives them.
_INHERIT_ONLY: Final = 0x08
_READ_CONTROL: Final = 0x00020000
_GENERIC_ALL: Final = 0x10000000
_GENERIC_WRITE: Final = 0x40000000
_GENERIC_READ: Final = 0x80000000
_READ_RIGHTS: Final = 0x00000001 | 0x00000008 | _GENERIC_READ | _GENERIC_ALL
"""Reading a file's data or its extended attributes, or every right."""
_CHANGE_RIGHTS: Final = (
    0x00000002 | 0x00000004 | 0x00000010 | 0x00000040 | 0x00000100 | 0x00010000 | 0x00040000 | 0x00080000
) | (_GENERIC_WRITE | _GENERIC_ALL)
"""Writing or adding to a file, its extended attributes or attributes, removing it, changing its list or its owner,
or every right."""

_SYSTEM: Final = "S-1-5-18"
"""LocalSystem, the account Windows' own services run as."""
_ADMINISTRATORS: Final = "S-1-5-32-544"
"""This machine's Administrators group, which may take any entry's ownership and so its list."""
_OWNER_RIGHTS: Final = "S-1-3-4"
"""OWNER RIGHTS: an entry for it takes the place of what an owner may otherwise always do with an entry."""
_CREATOR_OWNER: Final = "S-1-3-0"
"""CREATOR OWNER: passed on as the account that makes an entry, which gives nothing where it is passed on alone."""

_GROUP_NAMES: Final = {
    "S-1-1-0": "Everyone",
    "S-1-5-11": "Authenticated Users",
    "S-1-5-4": "Interactive",
    "S-1-5-32-545": "Users",
    "S-1-5-32-546": "Guests",
    "S-1-5-7": "Anonymous Logon",
    "S-1-15-2-1": "All Application Packages",
}
"""Words for the groups a refusal names, so that a reader knows who they are."""


def _named(account: str) -> str:
    """``account`` as a refusal names it: with its group's name where it is a well-known one."""
    name = _GROUP_NAMES.get(account)
    return account if name is None else f"{account} ({name})"


def _others(entries: tuple[ListEntry, ...], user: str) -> tuple[list[str], list[str]]:
    """Whom ``entries`` let change, and whom they let read but not change, of all but ``user``, each named once.

    The system and the Administrators group are not others, nor a CREATOR
    OWNER grant passed on alone, which gives nothing on the file. An OWNER
    RIGHTS grant of more than reading the list lets its owner change it.
    """
    changers: dict[str, None] = {}
    readers: dict[str, None] = {}
    for entry in entries:
        if entry.type != _ACCESS_ALLOWED or entry.account in (user, _SYSTEM, _ADMINISTRATORS):
            continue
        if entry.account == _CREATOR_OWNER and entry.flags & _INHERIT_ONLY:
            continue
        if entry.account == _OWNER_RIGHTS:
            if entry.rights & ~_READ_CONTROL:
                changers["its owner"] = None
        elif entry.rights & _CHANGE_RIGHTS:
            changers[_named(str(entry.account))] = None
        elif entry.rights & _READ_RIGHTS:
            readers[_named(str(entry.account))] = None
    return list(changers), list(readers)


def problem_of(access_list: AccessList, user: str) -> str | None:
    """Why a file with ``access_list`` is not private to ``user``, a security identifier, or ``None`` when it is.

    As the Engine judges the access list of its key file: a grant lets anyone
    but the user, the system and the Administrators group change it, or read
    it (``_others``); there is no list at all; it holds an entry of another
    type than a plain grant or deny, which is named after any grant to
    another, so that such a grant beside it is named; or no OWNER RIGHTS grant
    that holds for the file keeps its owner from changing its list. A grant
    passed on alone counts as if it held for the file, since the Engine
    judges it so. A deny is no reason to refuse, since it only takes rights
    away.
    """
    if access_list is None:
        return "it has no access list, so anyone may read or change it"
    changers, readers = _others(access_list, user)
    if changers:
        return f"others may change it (its access list lets {', '.join(changers)} change it)"
    if readers:
        return f"other users may read it (its access list lets {', '.join(readers)} read it)"
    if any(entry.type not in (_ACCESS_ALLOWED, _ACCESS_DENIED) for entry in access_list):
        return (
            "its access list holds an entry with a condition, or of another kind than a plain grant or deny, "
            "which a private folder's list does not hold"
        )
    keeps_owner_out = any(
        entry.type == _ACCESS_ALLOWED and not entry.flags & _INHERIT_ONLY and entry.account == _OWNER_RIGHTS
        for entry in access_list
    )
    if not keeps_owner_out:
        return "its owner may change its access list, since no OWNER RIGHTS entry keeps it out"
    return None


_CTYPES = False
"""Whether ``ctypes`` imports, on Windows: a Python built without libffi has none, and the SDK still imports there."""

_HOLDING_RIGHTS: Final = 0x00000002 | 0x00000004 | 0x00000040 | 0x00040000 | 0x00080000 | _GENERIC_WRITE | _GENERIC_ALL
"""Adding a file or a folder to a folder, deleting what it holds, changing its list or its owner, by which an account
could give itself those, or every right."""


def parent_problem_of(access_list: AccessList, owner: str, user: str) -> str | None:
    """Why a folder with ``access_list`` and ``owner`` may not hold a state directory of ``user``'s, or ``None``.

    The rule the Engine holds the folder that holds its state directory to:
    no account but the user, the system and the Administrators group may add,
    rename or delete what the folder holds, by a grant that holds for the
    folder itself, what it takes from the folder above included, since such
    an account could put an entry of its own in the place of one the folder
    holds; there must be a list at all; no entry of another type than a plain
    grant or deny may hold for the folder, since what it lets cannot be read;
    and its owner, who may change its list whatever it says, must be the
    user, the system or the Administrators group. A grant to OWNER RIGHTS
    gives its rights to the folder's owner alone, so it is judged as the
    owner is, not as another account's. A grant passed on alone holds for
    what the folder holds, not for the folder, and a deny only takes rights
    away. The list's reason is given before the owner's.
    """
    if access_list is None:
        return "it has no access list, so any account may add, rename or delete what it holds"
    holding = [entry for entry in access_list if not entry.flags & _INHERIT_ONLY]
    if any(entry.type not in (_ACCESS_ALLOWED, _ACCESS_DENIED) for entry in holding):
        return (
            "its access list holds an entry with a condition, or of another kind than a plain grant or deny, which "
            "may let another account add, rename or delete what it holds"
        )
    others = {
        _named(str(entry.account)): None
        for entry in holding
        if entry.type == _ACCESS_ALLOWED
        and entry.rights & _HOLDING_RIGHTS
        and entry.account not in (user, _SYSTEM, _ADMINISTRATORS, _OWNER_RIGHTS)
    }
    if others:
        return f"its access list lets {', '.join(others)} add, rename or delete what it holds"
    if owner not in (user, _SYSTEM, _ADMINISTRATORS):
        return (
            f"it is owned by {_named(owner)}, another account, which may change its access list whatever the list says"
        )
    return None


if sys.platform == "win32":
    try:
        import ctypes
        from ctypes import wintypes
    except ImportError:
        pass
    else:
        _CTYPES = True

    _INVALID_HANDLE: Final = ctypes.c_void_p(-1).value if _CTYPES else None
    _TOKEN_USER_SIZE: Final = 128
    """Room for a TOKEN_USER record: its pointer and attributes, and the longest security identifier after them."""

    # The annotations that name ctypes' types are written as text, so that a Python before 3.14, which reads
    # annotations as a function is defined, imports this module where ctypes cannot be imported.

    @functools.cache
    def _libraries() -> "tuple[ctypes.WinDLL, ctypes.WinDLL, ctypes.WinDLL]":
        """``kernel32``, ``advapi32`` and ``userenv``, with the signatures of the functions read here.

        Each keeps its error for ``_failed``.
        """
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        security = ctypes.WinDLL("advapi32", use_last_error=True)
        profiles = ctypes.WinDLL("userenv", use_last_error=True)
        handle, pointer, dword = wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD
        dword_pointer = ctypes.POINTER(dword)
        signatures: list[tuple[Any, list[Any], Any]] = [
            (kernel.CreateFileW, [wintypes.LPCWSTR, dword, dword, pointer, dword, dword, handle], handle),
            (kernel.GetFileInformationByHandle, [handle, pointer], wintypes.BOOL),
            (kernel.ReadFile, [handle, pointer, dword, dword_pointer, pointer], wintypes.BOOL),
            (kernel.CloseHandle, [handle], wintypes.BOOL),
            (kernel.LocalFree, [pointer], pointer),
            (kernel.GetCurrentProcess, [], handle),
            (security.GetSecurityInfo, [handle, ctypes.c_int, dword, *[ctypes.POINTER(pointer)] * 5], dword),
            (security.OpenProcessToken, [handle, dword, ctypes.POINTER(handle)], wintypes.BOOL),
            (security.GetTokenInformation, [handle, ctypes.c_int, pointer, dword, dword_pointer], wintypes.BOOL),
            (profiles.GetUserProfileDirectoryW, [handle, wintypes.LPWSTR, dword_pointer], wintypes.BOOL),
            (kernel.GetFullPathNameW, [wintypes.LPCWSTR, dword, wintypes.LPWSTR, pointer], dword),
            (
                kernel.CompareStringOrdinal,
                [wintypes.LPCWSTR, ctypes.c_int, wintypes.LPCWSTR, ctypes.c_int, wintypes.BOOL],
                ctypes.c_int,
            ),
        ]
        for function, arguments, result in signatures:
            function.argtypes = arguments
            function.restype = result
        return kernel, security, profiles

    def _loaded() -> "tuple[ctypes.WinDLL, ctypes.WinDLL, ctypes.WinDLL] | None":
        """Windows' libraries (``_libraries``), or ``None`` where this Python has no ``ctypes`` or cannot load them."""
        if not _CTYPES:
            return None
        try:
            return _libraries()
        except (OSError, AttributeError):
            return None

    def _failed() -> OSError:
        """This thread's last error, which ``use_last_error`` kept as the call that failed returned."""
        return ctypes.WinError(ctypes.get_last_error())

    @contextlib.contextmanager
    def _process_token(kernel: "ctypes.WinDLL", security: "ctypes.WinDLL") -> "Iterator[wintypes.HANDLE]":
        """This process's own token, opened to query it, and closed once used."""
        token_query = 0x0008
        token = wintypes.HANDLE()
        if not security.OpenProcessToken(kernel.GetCurrentProcess(), token_query, ctypes.byref(token)):
            raise _failed()
        try:
            yield token
        finally:
            kernel.CloseHandle(token)

    def _open(kernel: "ctypes.WinDLL", name: str, backup: bool) -> int:  # noqa: FBT001 (as Calls.open takes it)
        """``CreateFileW`` on the entry itself, for its security, attributes and, but with ``backup``, its data."""
        read_data, read_attributes, read_control = 0x1, 0x80, 0x00020000
        share_all, open_existing = 0x1 | 0x2 | 0x4, 3
        open_reparse_point, backup_semantics = 0x00200000, 0x02000000
        handle = kernel.CreateFileW(
            name,
            read_control | read_attributes | (0 if backup else read_data),
            share_all,
            None,
            open_existing,
            open_reparse_point | (backup_semantics if backup else 0),
            None,
        )
        if handle is None or handle == _INVALID_HANDLE:
            raise _failed()
        return int(handle)

    def _attributes(kernel: "ctypes.WinDLL", handle: int) -> int:
        """The first field of the entry's BY_HANDLE_FILE_INFORMATION, its attributes."""
        information = ctypes.create_string_buffer(52)
        if not kernel.GetFileInformationByHandle(handle, information):
            raise _failed()
        return int.from_bytes(information.raw[:4], "little")

    def _access_list(kernel: "ctypes.WinDLL", security: "ctypes.WinDLL", handle: int) -> bytes | None:
        """The bytes of the entry's access list, through ``GetSecurityInfo``, which gives its error as its result."""
        file_object, dacl_information = 1, 0x4
        dacl, descriptor = ctypes.c_void_p(), ctypes.c_void_p()
        status = security.GetSecurityInfo(
            handle, file_object, dacl_information, None, None, ctypes.byref(dacl), None, ctypes.byref(descriptor)
        )
        if status != 0:
            raise ctypes.WinError(status)
        # The list points into the descriptor Windows made for this call, so it is read before that is freed.
        try:
            if dacl.value is None:
                return None
            size = int.from_bytes(ctypes.string_at(dacl.value, _ACL_HEADER_SIZE)[2:4], "little")
            return ctypes.string_at(dacl.value, size)
        finally:
            kernel.LocalFree(descriptor)

    def _read(kernel: "ctypes.WinDLL", handle: int, size: int) -> bytes:
        """Up to ``size`` of the file's bytes, through ``ReadFile``, into a buffer of this call's own."""
        chunk = ctypes.create_string_buffer(size)
        count = wintypes.DWORD()
        if not kernel.ReadFile(handle, chunk, size, ctypes.byref(count), None):
            raise _failed()
        return chunk.raw[: count.value]

    def _close(kernel: "ctypes.WinDLL", handle: int) -> None:
        kernel.CloseHandle(handle)

    def _user(kernel: "ctypes.WinDLL", security: "ctypes.WinDLL") -> str:
        """The account of this process's token, from its TOKEN_USER record (``token_user_account``)."""
        token_user = 1
        record = ctypes.create_string_buffer(_TOKEN_USER_SIZE)
        with _process_token(kernel, security) as token:
            if not security.GetTokenInformation(token, token_user, record, len(record), ctypes.byref(wintypes.DWORD())):
                raise _failed()
        account = token_user_account(record.raw, ctypes.addressof(record), ctypes.sizeof(ctypes.c_void_p))
        if account is None:
            raise OSError(None, "the record of its token holds no valid account identifier")
        return account

    def _owner(kernel: "ctypes.WinDLL", security: "ctypes.WinDLL", handle: int) -> str:
        """The account that owns the entry, through ``GetSecurityInfo``, which gives its error as its result."""
        file_object, owner_information = 1, 0x1
        owner, descriptor = ctypes.c_void_p(), ctypes.c_void_p()
        status = security.GetSecurityInfo(
            handle, file_object, owner_information, ctypes.byref(owner), None, None, None, ctypes.byref(descriptor)
        )
        if status != 0:
            raise ctypes.WinError(status)
        # The identifier points into the descriptor Windows made for this call, so it is read before that is freed.
        try:
            if owner.value is None:
                raise OSError(None, "it has no owner")
            parts = ctypes.string_at(owner.value, 2)[1]
            account = sid_text(ctypes.string_at(owner.value, 8 + 4 * parts))
        finally:
            kernel.LocalFree(descriptor)
        if account is None:
            raise OSError(None, "its owner is no valid account identifier")
        return account

    def profile_folder() -> str | None:
        """The profile's folder of the account this process runs as, as Node finds it without ``USERPROFILE``.

        Node's ``os.homedir`` asks Windows then, through ``GetUserProfileDirectoryW``
        with the process's own token, and so does this. ``None`` where Windows
        gives none, or where this Python cannot ask it, as one without
        ``ctypes``.
        """
        libraries = _loaded()
        if libraries is None:
            return None
        kernel, security, profiles = libraries
        try:
            with _process_token(kernel, security) as token:
                size = wintypes.DWORD(0)
                # The first call gives the size the folder's name needs, as Node's does.
                profiles.GetUserProfileDirectoryW(token, None, ctypes.byref(size))
                if size.value == 0:
                    return None
                name = ctypes.create_unicode_buffer(size.value)
                return name.value if profiles.GetUserProfileDirectoryW(token, name, ctypes.byref(size)) else None
        except OSError:
            return None

    def _full_path(kernel: "ctypes.WinDLL", path: str) -> str | None:
        """The full path Windows reads ``path`` as, by ``GetFullPathNameW``, which only rewrites text; or ``None``.

        The answer cannot change between two calls made one after the other on
        this thread, so a second, at the size the first asked for, is the last.
        """
        size = max(len(path) + 1, 260)
        for _ in range(2):
            buffer = ctypes.create_unicode_buffer(size)
            length = kernel.GetFullPathNameW(path, size, buffer, None)
            if length == 0:
                return None
            if length < size:
                return buffer.value
            size = length
        return None

    def _compare(kernel: "ctypes.WinDLL", first: str, second: str) -> int:
        """``first`` and ``second`` compared by ``CompareStringOrdinal``, ignoring case, as ``Reading.compare``."""
        ignore_case = True
        return int(kernel.CompareStringOrdinal(first, -1, second, -1, ignore_case))

    @functools.cache
    def windows_reading() -> Reading | None:
        """How Windows reads a path and a share's name, through ``ctypes``, or ``None`` where Python cannot ask it."""
        libraries = _loaded()
        if libraries is None:
            return None
        kernel, _, _ = libraries
        return Reading(functools.partial(_full_path, kernel), functools.partial(_compare, kernel))

    @functools.cache
    def windows_calls() -> Calls | None:
        """Windows' own calls through ``ctypes``, or ``None`` where Python cannot make them.

        ``None`` on a Python built without libffi, which has no ``ctypes`` and
        still imports the SDK, or where Windows' libraries cannot be loaded: a
        client there cannot check the key file, and refuses it.
        """
        libraries = _loaded()
        if libraries is None:
            return None
        kernel, security, _ = libraries
        return Calls(
            functools.partial(_open, kernel),
            functools.partial(_attributes, kernel),
            functools.partial(_access_list, kernel, security),
            functools.partial(_read, kernel),
            functools.partial(_close, kernel),
            functools.partial(_user, kernel, security),
            functools.partial(_owner, kernel, security),
        )

else:

    def windows_calls() -> Calls | None:
        """None: off Windows, the key file is checked by its owner and its mode, and no call of Windows' is made."""
        return None

    def windows_reading() -> Reading | None:
        """None: off Windows, a path is read as the system reads it, and no call of Windows' is made."""
        return None

    def profile_folder() -> str | None:
        """None: off Windows there is no profile's folder, and the account database gives the home folder."""
        return None
