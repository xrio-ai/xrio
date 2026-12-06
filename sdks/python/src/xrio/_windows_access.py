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
no text parsed (``entries_of``), and judged as the Engine judges a private
file's (``problem_of``). No program is started.
"""

import functools
import sys
from collections.abc import Callable
from typing import Final, Literal, NamedTuple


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


class Calls(NamedTuple):
    """Windows' own calls ``read_file`` makes, each failing with ``OSError`` and Windows' error, as ``WinError``."""

    open: Callable[[str, bool], int]
    """A handle on the entry at an extended path, opened as itself, to read its list and data, or with backup semantics
    to read its list alone, which only opens a folder for this user."""
    attributes: Callable[[int], int]
    """The entry's attributes, read through its handle (``GetFileInformationByHandle``)."""
    access_list: Callable[[int], bytes | None]
    """The bytes of the entry's access list, read through its handle (``GetSecurityInfo``); none where it has none."""
    read: Callable[[int, int], bytes]
    """Up to so many of the entry's bytes, read through its handle from where it stands (``ReadFile``)."""
    close: Callable[[int], None]
    """Closes a handle."""
    user: Callable[[], bytes]
    """The security identifier of the account this process runs as, read from its token."""


FILE_ATTRIBUTE_DIRECTORY: Final = 0x10
FILE_ATTRIBUTE_REPARSE_POINT: Final = 0x400


def _extended(path: str) -> str:
    """``path``, absolute, in its extended form, ``\\\\?\\`` before it, which Windows does not normalize.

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
    """What is at ``path``, absolute, read through ``calls`` from one handle on the entry itself, or ``None``.

    The entry is opened as any account opens it, so that a deny of reading it
    holds against this user, with no link or junction at ``path`` followed. A
    folder opens only with backup semantics, which for an account whose
    backup privilege is enabled reads it whatever its list says; so that open
    is made only where the first failed, and only tells a folder, which is no
    key file: a file that opens only so is refused with the first open's error,
    as one this user may not read. A regular file's access list and its bytes,
    up to one past ``limit``, come from the one handle; a link or a junction is
    read as itself and nothing of what it names is read.

    Returns:
        What is there, or ``None`` where Windows says no such entry is there.

    Raises:
        OSError: An open failed for another reason than that nothing is there, or
            a read through the handle failed, with Windows' error.
    """
    name = _extended(path)
    try:
        handle = calls.open(name, False)  # noqa: FBT003 (the backup flag, positional as Windows' own)
    except FileNotFoundError:
        return None
    except OSError as refused:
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
    try:
        found = _not_a_file(calls.attributes(handle))
        if found is not None:
            return found
        access_list = calls.access_list(handle)
        entries = None if access_list is None else entries_of(access_list)
        if access_list is not None and entries is None:
            message = "its access list could not be read whole"
            raise OSError(message)
        chunks: list[bytes] = []
        total = 0
        while total <= limit:
            chunk = calls.read(handle, limit + 1 - total)
            if not chunk:
                break
            chunks.append(chunk)
            total += len(chunk)
        return Found("File", entries, b"".join(chunks))
    finally:
        calls.close(handle)


def sid_text(sid: bytes) -> str | None:
    """A security identifier's bytes written as Windows writes it, as ``S-1-5-21-...``, or ``None`` for none.

    Its revision, its authority, in hex past 32 bits, and its parts.
    """
    if len(sid) < 8 or sid[0] != 1:  # noqa: PLR2004 (a SID's revision, and its header's size)
        return None
    parts = sid[1]
    if parts > 15 or len(sid) < 8 + 4 * parts:  # noqa: PLR2004 (the most parts a SID has)
        return None
    authority = int.from_bytes(sid[2:8], "big")
    written = str(authority) if authority < 2**32 else f"0x{authority:012X}"
    numbers = (str(int.from_bytes(sid[8 + 4 * index : 12 + 4 * index], "little")) for index in range(parts))
    return "-".join(("S-1", written, *numbers))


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
_GENERIC_READ: Final = 0x80000000
_READ_RIGHTS: Final = 0x00000001 | 0x00000008 | _GENERIC_READ | _GENERIC_ALL
"""Reading a file's data or its extended attributes, or every right."""
_CHANGE_RIGHTS: Final = (
    0x00000002 | 0x00000004 | 0x00000010 | 0x00000040 | 0x00000100 | 0x00010000 | 0x00040000 | 0x00080000
) | 0x40000000 | _GENERIC_ALL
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


def problem_of(access_list: AccessList, user: str) -> str | None:
    """Why a file with ``access_list`` is not private to ``user``, a security identifier, or ``None`` when it is.

    As the Engine judges the access list of its key file: a grant lets anyone
    but the user, the system and the Administrators group read or change it;
    an OWNER RIGHTS grant gives the owner more than reading the list, or none
    that holds for the file keeps the owner out; there is no list at all; or
    it holds an entry of another type than a plain grant or deny, which is
    named after any grant to another, so that such a grant beside it is
    named. A grant passed on alone counts as if it held for the file, but a
    CREATOR OWNER grant passed on alone gives nothing. A deny is no reason to
    refuse, since it only takes rights away.
    """
    if access_list is None:
        return "it has no access list, so anyone may read or change it"
    readers: dict[str, None] = {}
    changers: dict[str, None] = {}
    for entry in access_list:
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


@functools.cache
def windows_calls() -> Calls | None:
    """Windows' own calls through ``ctypes``, or ``None`` where Python cannot make them.

    ``ctypes`` is imported here and not as the module is, so that a Python
    built without libffi, which has none, still imports the SDK; a client
    there cannot check the key file, and refuses it.
    """
    if sys.platform != "win32":
        return None
    try:
        import ctypes  # noqa: PLC0415 (a Python built without libffi has none, and the SDK still imports there)
        from ctypes import wintypes  # noqa: PLC0415 (as ctypes)
    except ImportError:
        return None
    try:
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        security = ctypes.WinDLL("advapi32", use_last_error=True)
    except OSError:
        return None
    handle_type = wintypes.HANDLE
    pointer = ctypes.c_void_p
    signatures = [
        (
            kernel.CreateFileW,
            [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, pointer, wintypes.DWORD, wintypes.DWORD, handle_type],
            handle_type,
        ),
        (kernel.GetFileInformationByHandle, [handle_type, pointer], wintypes.BOOL),
        (kernel.ReadFile, [handle_type, pointer, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD), pointer], wintypes.BOOL),
        (kernel.CloseHandle, [handle_type], wintypes.BOOL),
        (kernel.LocalFree, [pointer], pointer),
        (kernel.GetCurrentProcess, [], handle_type),
        (
            security.GetSecurityInfo,
            [handle_type, ctypes.c_int, wintypes.DWORD, *[ctypes.POINTER(pointer)] * 5],
            wintypes.DWORD,
        ),
        (security.OpenProcessToken, [handle_type, wintypes.DWORD, ctypes.POINTER(handle_type)], wintypes.BOOL),
        (
            security.GetTokenInformation,
            [handle_type, ctypes.c_int, pointer, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD)],
            wintypes.BOOL,
        ),
        (security.GetLengthSid, [pointer], wintypes.DWORD),
    ]
    for function, arguments, result in signatures:
        function.argtypes = arguments
        function.restype = result
    invalid = pointer(-1).value

    def failed() -> OSError:
        # This thread's last error, kept by use_last_error as each call returned.
        return ctypes.WinError(ctypes.get_last_error())

    def open_entry(name: str, backup: bool) -> int:  # noqa: FBT001 (as Calls.open takes it)
        read_control, read_attributes, read_data = 0x00020000, 0x80, 0x1
        share_all, open_existing = 0x7, 3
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
        if handle is None or handle == invalid:
            raise failed()
        return int(handle)

    def attributes(handle: int) -> int:
        # BY_HANDLE_FILE_INFORMATION, whose first field is the attributes.
        information = ctypes.create_string_buffer(52)
        if not kernel.GetFileInformationByHandle(handle, information):
            raise failed()
        return int.from_bytes(information.raw[:4], "little")

    def access_list(handle: int) -> bytes | None:
        file_object, dacl_information = 1, 0x4
        dacl, descriptor = pointer(), pointer()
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

    def read(handle: int, size: int) -> bytes:
        chunk = ctypes.create_string_buffer(size)
        count = wintypes.DWORD()
        if not kernel.ReadFile(handle, chunk, size, ctypes.byref(count), None):
            raise failed()
        return chunk.raw[: count.value]

    def close(handle: int) -> None:
        kernel.CloseHandle(handle)

    def user() -> bytes:
        token_query, token_user = 0x0008, 1
        token = handle_type()
        if not security.OpenProcessToken(kernel.GetCurrentProcess(), token_query, ctypes.byref(token)):
            raise failed()
        try:
            # TOKEN_USER: a pointer to the account's identifier, which Windows writes in the same record after it.
            record = ctypes.create_string_buffer(256)
            if not security.GetTokenInformation(token, token_user, record, len(record), ctypes.byref(wintypes.DWORD())):
                raise failed()
            sid = pointer.from_buffer(record).value
            return ctypes.string_at(sid, security.GetLengthSid(sid))
        finally:
            kernel.CloseHandle(token)

    return Calls(open_entry, attributes, access_list, read, close, user)
