# SPDX-License-Identifier: MIT
"""The key file on Windows: its access list read from the bytes Windows keeps it in, judged as the Engine judges it,
and the file read through one handle.

Every test here runs on every system: Windows' own calls are given by stand-ins, which record each handle a call
was made on. The tests that read a real key file on Windows are with the key file's other tests.
"""

import json
import re
from typing import Any

import pytest
from conftest import REPOSITORY, OnWindows
from hypothesis import given
from hypothesis import strategies as st

from xrio import KeyFileError
from xrio import _key_file as key_file_module
from xrio._key_file import _read_on_windows, read_key
from xrio._windows_access import (
    FILE_ATTRIBUTE_DIRECTORY,
    FILE_ATTRIBUTE_REPARSE_POINT,
    Calls,
    Found,
    ListEntry,
    entries_of,
    parent_problem_of,
    problem_of,
    read_entry,
    read_file,
    sid_text,
    token_user_account,
)

TABLE: dict[str, Any] = json.loads(
    (REPOSITORY / "packages" / "contract" / "test" / "FileAccess.cases.json").read_text(encoding="utf-8")
)
"""The table of key files' access lists with the Engine's verdicts, which the contract's own test of the judge the
Engine uses reads too, kept in the contract's package beside the other table the clients share."""


def sid_bytes(text: str) -> bytes:
    """A security identifier written as Windows writes it, as the bytes Windows keeps it in."""
    revision, authority, *parts = text.split("-")[1:]
    written = int(authority, 16) if authority.startswith("0x") else int(authority)
    numbers = b"".join(int(part).to_bytes(4, "little") for part in parts)
    return bytes([int(revision), len(parts)]) + written.to_bytes(6, "big") + numbers


def entry_bytes(entry: ListEntry, tail: bytes = b"cond") -> bytes:
    """``entry`` as Windows keeps it in a list: a plain one with its account after its mask, any other with ``tail``,
    which stands for what such an entry holds there and is never read."""
    body = sid_bytes(entry.account) if entry.account is not None else tail
    size = 8 + len(body)
    return bytes([entry.type, entry.flags]) + size.to_bytes(2, "little") + entry.rights.to_bytes(4, "little") + body


def acl_bytes(entries: list[ListEntry], revision: int = 2) -> bytes:
    """An access list of ``entries`` as Windows keeps it: its header, then each entry."""
    body = b"".join(entry_bytes(entry) for entry in entries)
    size = 8 + len(body)
    return bytes([revision, 0]) + size.to_bytes(2, "little") + len(entries).to_bytes(2, "little") + b"\0\0" + body


def table_entries(case: dict[str, Any]) -> list[ListEntry] | None:
    """A case's entries as the client reads them, or ``None`` for a file with no list."""
    if case["entries"] is None:
        return None
    return [ListEntry(e["type"], e["flags"], e["rights"], e["account"]) for e in case["entries"]]


@pytest.mark.parametrize("case", TABLE["cases"], ids=[case["name"] for case in TABLE["cases"]])
def test_judges_each_list_of_the_table_as_the_engine_does_in_its_exact_words(case: dict[str, Any]) -> None:
    # Each case's list is written as Windows keeps it and read back, so that the reader and the judge are held
    # together to the Engine's verdict.
    assert set(case) == {"name", "entries", "problem"}
    entries = table_entries(case)
    read = None if entries is None else entries_of(acl_bytes(entries))
    if entries is not None:
        assert read == tuple(entries)
    assert problem_of(read, TABLE["user"]) == case["problem"]


def test_the_tables_cases_are_there() -> None:
    # So that a table that moved, or lost its cases, fails rather than giving the test above none to run.
    assert len(TABLE["cases"]) > 20


identifiers = st.builds(
    lambda authority, parts: "-".join(
        ["S-1", str(authority) if authority < 2**32 else f"0x{authority:012X}", *map(str, parts)]
    ),
    st.integers(0, 2**48 - 1),
    st.lists(st.integers(0, 2**32 - 1), max_size=15),
)
"""Security identifiers as Windows writes them, of every authority and number of parts a SID can hold."""

plain_entries = st.builds(
    ListEntry, st.sampled_from([0, 1]), st.integers(0, 255), st.integers(0, 2**32 - 1), identifiers
)
other_entries = st.builds(ListEntry, st.integers(2, 255), st.integers(0, 255), st.integers(0, 2**32 - 1), st.just(None))


@given(identifiers)
def test_writes_a_security_identifier_as_windows_writes_it(text: str) -> None:
    assert sid_text(sid_bytes(text)) == text
    # Bytes past its last part, as a record holds after it, are not read.
    assert sid_text(sid_bytes(text) + b"\x01\x02\x03") == text


@given(st.binary(max_size=80))
def test_reads_any_bytes_as_a_security_identifier_or_as_none_without_failing(data: bytes) -> None:
    written = sid_text(data)
    assert written is None or written.startswith("S-1-")


@given(st.binary(max_size=200), st.integers(0, 2**64 - 1), st.sampled_from([4, 8]))
def test_reads_any_bytes_as_a_token_record_or_as_none_without_failing(record: bytes, address: int, size: int) -> None:
    account = token_user_account(record, address, size)
    assert account is None or account.startswith("S-1-")


@given(identifiers, st.sampled_from([4, 8]), st.data())
def test_reads_the_account_a_token_record_names_after_its_own_fields_alone(
    text: str, size: int, data: st.DataObject
) -> None:
    # A record as GetTokenInformation writes it: a pointer and a 32-bit field, padded to two pointers, 8 bytes on a
    # 32-bit Python and 16 on a 64-bit one, then the identifier, at an address anywhere in the pointer's range.
    sid = sid_bytes(text)
    address: int = data.draw(st.integers(0, (1 << (8 * size)) - 1))
    fields = 2 * size

    def record_pointing_at(at: int) -> bytes:
        pointer = (address + at) % (1 << (8 * size))
        return pointer.to_bytes(size, "little") + b"\0" * (fields - size) + sid

    assert token_user_account(record_pointing_at(fields), address, size) == text
    # A pointer into the record's own fields, to its end or past it, or before its start, reads nothing.
    record = record_pointing_at(fields)
    for at in [0, data.draw(st.integers(0, fields - 1)), len(record), len(record) + 1, -1]:
        assert token_user_account(record_pointing_at(at), address, size) is None, at


@given(st.lists(plain_entries | other_entries, max_size=8), st.sampled_from([2, 4]))
def test_reads_each_entry_of_a_list_as_windows_keeps_it(entries: list[ListEntry], revision: int) -> None:
    assert entries_of(acl_bytes(entries, revision)) == tuple(entries)


@given(st.binary(max_size=120))
def test_reads_any_bytes_as_a_list_or_as_none_without_failing(data: bytes) -> None:
    read = entries_of(data)
    assert read is None or all(isinstance(entry, ListEntry) for entry in read)


@given(st.lists(plain_entries, min_size=1, max_size=4), st.data())
def test_reads_a_list_cut_short_anywhere_as_none(entries: list[ListEntry], data: st.DataObject) -> None:
    # The header still counts every entry, so a list cut short is not one whole.
    whole = acl_bytes(entries)
    cut = data.draw(st.integers(0, len(whole) - 1))
    assert entries_of(whole[:cut]) is None
    # And with the size written as the bytes cut, so that each entry's own bounds refuse it, not the list's size.
    if cut >= 8:
        assert entries_of(whole[:2] + cut.to_bytes(2, "little") + whole[4:cut]) is None


def oversized(acl: bytes) -> bytes:
    """``acl`` with a size in its header four bytes past its end."""
    return acl[:2] + (len(acl) + 4).to_bytes(2, "little") + acl[4:]


@pytest.mark.parametrize(
    ("acl", "why"),
    [
        (acl_bytes([], revision=3), "a revision but 2 or 4"),
        (bytes([2, 0, 16, 0, 1, 0, 0, 0]) + bytes([9, 0, 4, 0, 0, 0, 0, 0]), "an entry shorter than its own header"),
        (oversized(acl_bytes([ListEntry(0, 0, 1, "S-1-5-18")])), "a list whose size is past its bytes"),
        (bytes([2, 0, 16, 0, 1, 0, 0, 0]) + bytes([0, 0, 8, 0, 1, 0, 0, 0]), "a plain grant with no account"),
    ],
)
def test_reads_a_list_that_is_not_whole_as_none(acl: bytes, why: str) -> None:
    assert entries_of(acl) is None, why


USER = TABLE["user"]
PRIVATE_ENTRIES = [
    ListEntry(0, 0, 0x1F01FF, USER),
    ListEntry(0, 0, 0x1F01FF, "S-1-5-18"),
    ListEntry(0, 0, 0x20000, "S-1-3-4"),
]
"""A private key file's list: this user and the system with every right, and OWNER RIGHTS reading the list."""
PRIVATE = acl_bytes(PRIVATE_ENTRIES)


class StandIn:
    """Windows' calls for one entry, given by what each gives, recording each call with the handle it was made on."""

    def __init__(
        self, *, bits: int = 0, acl: bytes | None = PRIVATE, contents: bytes = b"", chunk: int = 4096, owner: str = USER
    ) -> None:
        self.bits, self.acl, self.contents, self.chunk, self.owner_account = bits, acl, contents, chunk, owner
        self.plain: OSError | None = None
        """What the plain open fails with, if it does."""
        self.backup: OSError | None = None
        """What the open with backup semantics fails with, if it does."""
        self.calls: list[tuple[str, Any]] = []
        self.handles = iter(range(7, 100))
        self.at = 0

    def open(self, name: str, backup: bool) -> int:  # noqa: FBT001 (as Calls.open takes it)
        self.calls.append(("open", (name, backup)))
        refused = self.backup if backup else self.plain
        if refused is not None:
            raise refused
        return next(self.handles)

    def attributes(self, handle: int) -> int:
        self.calls.append(("attributes", handle))
        return self.bits

    def access_list(self, handle: int) -> bytes | None:
        self.calls.append(("access_list", handle))
        return self.acl

    def read(self, handle: int, size: int) -> bytes:
        self.calls.append(("read", handle))
        chunk = self.contents[self.at : self.at + min(size, self.chunk)]
        self.at += len(chunk)
        return chunk

    def close(self, handle: int) -> None:
        self.calls.append(("close", handle))

    def user(self) -> str:
        return str(USER)

    def owner(self, handle: int) -> str:
        self.calls.append(("owner", handle))
        return self.owner_account

    def as_calls(self) -> Calls:
        return Calls(self.open, self.attributes, self.access_list, self.read, self.close, self.user, self.owner)

    def handles_of(self, name: str) -> list[Any]:
        """What each call of ``name`` was made on, in order: a handle, or for an open its name and backup flag."""
        return [handle for call, handle in self.calls if call == name]


ACCESS_DENIED = PermissionError(13, "Access is denied")


def test_reads_the_list_and_the_bytes_through_the_one_handle_it_opened_and_closes_it() -> None:
    stand_in = StandIn(contents=b"a key\n")
    found = read_file(stand_in.as_calls(), "C:\\state\\engine.key", 1024)
    assert found == Found("File", tuple(PRIVATE_ENTRIES), b"a key\n")
    assert stand_in.calls[0] == ("open", ("\\\\?\\C:\\state\\engine.key", False))
    # One open, and every read, of the list as of the bytes, made on the handle it gave, which is then closed.
    assert stand_in.handles_of("open") == [("\\\\?\\C:\\state\\engine.key", False)]
    assert stand_in.handles_of("access_list") == [7]
    assert set(stand_in.handles_of("read")) == {7}
    assert stand_in.handles_of("close") == [7]


@pytest.mark.parametrize(
    ("path", "opened"),
    [
        ("C:\\state\\engine.key.", "\\\\?\\C:\\state\\engine.key."),
        ("\\\\server\\share\\engine.key", "\\\\?\\UNC\\server\\share\\engine.key"),
        ("\\\\?\\C:\\state\\engine.key", "\\\\?\\C:\\state\\engine.key"),
    ],
)
def test_opens_the_name_in_its_extended_form_which_windows_does_not_change(path: str, opened: str) -> None:
    stand_in = StandIn()
    read_file(stand_in.as_calls(), path, 1024)
    assert stand_in.handles_of("open") == [(opened, False)]


@pytest.mark.parametrize(
    "attributes", [FILE_ATTRIBUTE_REPARSE_POINT, FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY]
)
def test_reads_a_link_or_a_junction_as_itself_and_nothing_of_it(attributes: int) -> None:
    stand_in = StandIn(bits=attributes, contents=b"a key")
    assert read_file(stand_in.as_calls(), "C:\\state\\engine.key", 1024) == Found("Link", None, b"")
    assert stand_in.handles_of("access_list") == []
    assert stand_in.handles_of("read") == []
    assert stand_in.handles_of("close") == [7]


def test_reads_a_folder_that_opens_only_with_backup_semantics_as_a_folder_and_nothing_of_it() -> None:
    stand_in = StandIn(bits=FILE_ATTRIBUTE_DIRECTORY)
    stand_in.plain = ACCESS_DENIED
    assert read_file(stand_in.as_calls(), "C:\\state\\engine.key", 1024) == Found("Folder", None, b"")
    assert [backup for _, backup in stand_in.handles_of("open")] == [False, True]
    assert stand_in.handles_of("access_list") == []
    assert stand_in.handles_of("read") == []
    assert stand_in.handles_of("close") == [7]


def test_refuses_a_file_that_opens_only_with_backup_semantics_with_the_first_opens_error() -> None:
    # Backup semantics would read it whatever its list says, for an account whose backup privilege is enabled.
    stand_in = StandIn(contents=b"a key")
    stand_in.plain = ACCESS_DENIED
    with pytest.raises(PermissionError) as raised:
        read_file(stand_in.as_calls(), "C:\\state\\engine.key", 1024)
    assert raised.value is ACCESS_DENIED
    assert stand_in.handles_of("access_list") == []
    assert stand_in.handles_of("read") == []
    assert stand_in.handles_of("close") == [7]


def test_refuses_with_the_first_opens_error_where_the_open_with_backup_semantics_fails_too() -> None:
    stand_in = StandIn()
    stand_in.plain, stand_in.backup = ACCESS_DENIED, OSError(None, "the device is not ready")
    with pytest.raises(PermissionError):
        read_file(stand_in.as_calls(), "C:\\state\\engine.key", 1024)


def test_gives_none_only_where_windows_says_nothing_is_there() -> None:
    stand_in = StandIn()
    stand_in.plain = FileNotFoundError(2, "The system cannot find the file specified")
    assert read_file(stand_in.as_calls(), "C:\\state\\engine.key", 1024) is None
    assert [backup for _, backup in stand_in.handles_of("open")] == [False]


def test_refuses_a_list_that_is_not_whole_and_reads_none_of_the_bytes() -> None:
    stand_in = StandIn(acl=acl_bytes([], revision=3), contents=b"a key")
    with pytest.raises(OSError, match="its access list could not be read whole"):
        read_file(stand_in.as_calls(), "C:\\state\\engine.key", 1024)
    assert stand_in.handles_of("read") == []
    assert stand_in.handles_of("close") == [7]


def test_gives_a_file_with_no_list_as_one_with_none() -> None:
    stand_in = StandIn(acl=None, contents=b"a key")
    assert read_file(stand_in.as_calls(), "C:\\state\\engine.key", 1024) == Found("File", None, b"a key")


@pytest.mark.parametrize(("size", "chunk"), [(0, 1), (5, 1), (10, 3), (11, 4), (40, 7)])
def test_reads_up_to_one_byte_past_the_limit_in_as_many_reads_as_the_file_gives(size: int, chunk: int) -> None:
    contents = bytes(range(size))
    stand_in = StandIn(contents=contents, chunk=chunk)
    found = read_file(stand_in.as_calls(), "C:\\state\\engine.key", 10)
    assert found is not None
    assert found.contents == contents[:11]


@pytest.fixture
def stand_in() -> StandIn:
    """Stands in for Windows' calls, which the key file's reader is given, for a private file that holds a key."""
    return StandIn(contents=b"AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_abcdQ\n")


def test_gives_a_private_files_bytes(stand_in: StandIn) -> None:
    assert (
        _read_on_windows(stand_in.as_calls(), "C:\\state\\engine.key")
        == b"AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_abcdQ\n"
    )
    assert stand_in.handles_of("access_list") == [7]


def test_refuses_a_file_whose_list_lets_users_read_it_in_the_engines_words(stand_in: StandIn) -> None:
    stand_in.acl = acl_bytes([*PRIVATE_ENTRIES, ListEntry(0, 0, 0x120089, "S-1-5-32-545")])
    with pytest.raises(KeyFileError) as raised:
        _read_on_windows(stand_in.as_calls(), "C:\\state\\engine.key")
    assert str(raised.value) == (
        "No key was given, and the Engine's key file C:\\state\\engine.key is one the Engine refuses: other users "
        "may read it (its access list lets S-1-5-32-545 (Users) read it)"
    )


@pytest.mark.parametrize(
    ("attributes", "words"),
    [
        (FILE_ATTRIBUTE_REPARSE_POINT, "cannot be read: it is a symbolic link or a junction"),
        (FILE_ATTRIBUTE_DIRECTORY, "is not a regular file"),
    ],
)
def test_refuses_a_link_and_a_folder(stand_in: StandIn, attributes: int, words: str) -> None:
    stand_in.bits = attributes
    with pytest.raises(KeyFileError, match=re.escape(f"key file C:\\state\\engine.key {words}") + "$"):
        _read_on_windows(stand_in.as_calls(), "C:\\state\\engine.key")


def test_refuses_a_missing_file_saying_how_to_make_one(stand_in: StandIn) -> None:
    stand_in.plain = FileNotFoundError(2, "The system cannot find the file specified")
    with pytest.raises(KeyFileError, match=re.escape("does not exist: start the Engine with xrio serve") + "$"):
        _read_on_windows(stand_in.as_calls(), "C:\\state\\engine.key")


def test_refuses_a_file_it_cannot_open_with_the_systems_words(stand_in: StandIn) -> None:
    stand_in.plain = ACCESS_DENIED
    with pytest.raises(KeyFileError, match=re.escape("engine.key cannot be read: Access is denied") + "$"):
        _read_on_windows(stand_in.as_calls(), "C:\\state\\engine.key")


def test_refuses_where_the_user_it_runs_as_cannot_be_read(stand_in: StandIn, monkeypatch: pytest.MonkeyPatch) -> None:
    def unread() -> str:
        raise OSError(None, "the record of its token holds no valid account identifier")

    monkeypatch.setattr(stand_in, "user", unread)
    with pytest.raises(KeyFileError) as raised:
        _read_on_windows(stand_in.as_calls(), "C:\\state\\engine.key")
    assert str(raised.value) == (
        "No key was given, and the Engine's key file C:\\state\\engine.key cannot be checked: the account this program "
        "runs as cannot be read from Windows (the record of its token holds no valid account identifier). Give the "
        "client its key"
    )


@pytest.mark.parametrize("state_directory", [None, "C:\\state"])
def test_refuses_where_windows_calls_cannot_be_made_before_any_state_directory_is_looked_for(
    monkeypatch: pytest.MonkeyPatch, state_directory: str | None
) -> None:
    # No key file could be checked there, so no state directory is looked for or resolved, and only a key given is
    # named as the way on: a setting of a folder would lead to this same refusal. Looked for first, the default would
    # be refused for its missing profile's folder, and the given one for not existing, each in other words.
    monkeypatch.setattr(key_file_module, "sys", OnWindows)
    monkeypatch.setattr(key_file_module, "windows_calls", lambda: None)
    with pytest.raises(KeyFileError) as raised:
        read_key(state_directory)
    assert str(raised.value) == (
        "No key was given, and the Engine's key file cannot be checked: this Python cannot call Windows' own "
        "functions through ctypes, so the file's access list cannot be read. Give the client its key"
    )


PARENTS: dict[str, Any] = json.loads(
    (REPOSITORY / "packages" / "contract" / "test" / "ParentAccess.cases.json").read_text(encoding="utf-8")
)
"""The table of the lists and owners of a folder that holds a state directory, with the Engine's verdicts, which the
Engine's own test of its rule on that folder reads too."""


@pytest.mark.parametrize("case", PARENTS["cases"], ids=[case["name"] for case in PARENTS["cases"]])
def test_judges_each_folder_of_the_table_as_the_engine_does_in_its_exact_words(case: dict[str, Any]) -> None:
    entries = None if case["entries"] is None else tuple(ListEntry(**entry) for entry in case["entries"])
    assert parent_problem_of(entries, case["owner"], PARENTS["user"]) == case["problem"]


def test_the_parent_tables_cases_are_there() -> None:
    # More than 20, so that a table that moved or lost its cases fails here rather than checking none.
    assert len(PARENTS["cases"]) > 20


def test_reads_a_folders_kind_owner_and_list_through_the_one_handle_it_opened_with_backup_semantics() -> None:
    # A folder opens only with backup semantics; its owner and list are read through that handle, which is closed.
    folder = StandIn(bits=FILE_ATTRIBUTE_DIRECTORY, owner="S-1-5-18")
    folder.plain = PermissionError(13, "Access is denied")
    entry = read_entry(folder.as_calls(), "C:\\state")
    assert entry is not None
    assert (entry.kind, entry.owner, entry.access_list) == ("Folder", "S-1-5-18", tuple(PRIVATE_ENTRIES))
    assert folder.handles_of("open") == [("\\\\?\\C:\\state", False), ("\\\\?\\C:\\state", True)]
    assert folder.handles_of("owner") == folder.handles_of("access_list") == folder.handles_of("close") == [7]


def test_reads_nothing_for_an_entry_windows_says_is_not_there_and_refuses_one_it_cannot_open() -> None:
    gone = StandIn()
    gone.plain = FileNotFoundError(2, "The system cannot find the file specified")
    assert read_entry(gone.as_calls(), "C:\\gone") is None
    refused = StandIn()
    refused.plain = PermissionError(13, "Access is denied")
    refused.backup = PermissionError(5, "Access is denied by backup")
    # The first open's error, not the second's.
    with pytest.raises(PermissionError) as failed:
        read_entry(refused.as_calls(), "C:\\refused")
    assert failed.value.errno == 13


def test_reads_a_link_as_itself_with_its_own_owner_and_list() -> None:
    link = StandIn(bits=FILE_ATTRIBUTE_REPARSE_POINT)
    entry = read_entry(link.as_calls(), "C:\\link")
    assert entry is not None
    assert entry.kind == "Link"
    assert link.handles_of("read") == []
