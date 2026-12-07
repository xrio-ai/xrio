# SPDX-License-Identifier: MIT
"""A state directory on Windows, held to how Windows reads it and how the client opens it, before anything opens it.

The rule is read against the contract's table of spellings, which the contract's and the Engine's tests of the same
rule read too: on every system with Windows' answers as the table records them, and on Windows with Windows' own.
Its properties and the contract's named cases hold it where the table does not reach. The case of a pipe named as
the state directory, read through the client, is with the key file's other tests.
"""

import json
import ntpath
import platform
import sys
from collections.abc import Callable
from pathlib import Path

import pytest
from conftest import place_of, reason_of, spellings_at, spellings_table
from hypothesis import given
from hypothesis import strategies as st
from test_windows_access import acl_bytes

from xrio._key_file import _folder_above, _holder_refusal, _Windows, _windows_door, _windows_refusal
from xrio._windows_access import Calls, ListEntry, Reading, windows_reading

ON_WINDOWS = pytest.mark.skipif(sys.platform != "win32", reason="only Windows reads a path as Windows does")

ORDINAL_LESS, ORDINAL_EQUAL, ORDINAL_GREATER = 1, 2, 3
"""``CompareStringOrdinal``'s answers."""

NORMPATH_READS_EXTENDED = ntpath.normpath("\\\\?\\C:\\a\\..\\b") != "\\\\?\\C:\\a\\..\\b"
r"""Whether this Python's ``ntpath.normpath``, which ``os.path.realpath`` opens, reads a ``..`` in the extended form
by the text: 3.15 does, 3.10 does not."""


def ordinal(first: str, second: str) -> int:
    """Two names compared without case, as ``CompareStringOrdinal`` does for ASCII."""
    upper_first, upper_second = first.upper(), second.upper()
    if upper_first == upper_second:
        return ORDINAL_EQUAL
    return ORDINAL_LESS if upper_first < upper_second else ORDINAL_GREATER


def stand_in(answers: dict[str, str], asked: list[str], compare: Callable[[str, str], int] = ordinal) -> Reading:
    """Windows' reading as a stand-in: each path read as ``answers`` gives it, or as itself, each asked recorded."""

    def full_path(path: str) -> str:
        asked.append(path)
        return answers.get(path, path)

    return Reading(full_path, compare)


def rewritten(opened: str) -> str:
    """The words of a refusal of a path in the extended form that Python reads as ``opened``."""
    return (
        f"Python, which opens it, reads it as {opened}, where Windows opens a path in the extended form as written, "
        "so that the two would reach different entries: name it in the ordinary form, as C:\\folder"
    )


SPELLINGS = spellings_table()
"""The table of spellings, which this module reads throughout."""

RECORDED = place_of(SPELLINGS["recorded"]["base"], SPELLINGS["recorded"]["pipe"])
"""The place the answers were recorded at, on the runner."""


def test_holds_each_spelling_of_the_table_to_the_rule_the_engine_holds_its_state_directory_to() -> None:
    spellings = spellings_at(RECORDED)
    assert len(spellings) == 80
    answers = {spelling["given"]: spelling["answer"] for spelling in spellings}
    base = RECORDED["base"]
    # The spellings in the extended form with a `..`, a `.` or a doubled separator, which a normpath that reads such
    # a form by the text opens as another entry than Windows does.
    by_python = (
        {f"\\\\?\\{base}\\{part}y": rewritten(f"\\\\?\\{base}\\y") for part in ("x\\..\\", "\\", ".\\")}
        if NORMPATH_READS_EXTENDED
        else {}
    )
    for spelling in spellings:
        path = spelling["given"]
        asked: list[str] = []
        expected = reason_of(spelling) or by_python.get(path)
        assert _windows_refusal(path, stand_in(answers, asked)) == expected, path
        # Windows is asked how it reads the path, but for one in the extended form or one not fully qualified.
        assert asked[:1] == ([] if spelling.get("asked") is False else [path]), path


@pytest.mark.parametrize(
    ("path", "reason"),
    [
        ("\\\\?\\Volume{0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0}\\state", "names no drive and no share"),
        ("\\\\?\\GLOBALROOT\\Device\\Null", "names no drive and no share"),
        # A `/` in the extended form is part of a name, so neither is a share's root, nor a share's path.
        ("\\\\?\\UNC\\server\\share/file/", "names no drive and no share"),
        ("\\\\?\\UNC\\server/share\\x", "names no drive and no share"),
        ("\\\\?\\UNC\\server\\pipe/x", "names no drive and no share"),
        # The Kelvin sign and the long s, which a folding of case takes for a K and an s, name no drive to Windows.
        ("\\\\?\\\u212a:\\file", "names no drive and no share"),
        ("\\\\?\\\u017f:\\file", "names no drive and no share"),
        ("\\\\.\\\u212a:\\file", "names no drive and no share"),
        ("\u017f:\\file", "it is not fully qualified"),
        # A server alone is no share's, and is not fully qualified.
        ("\\\\?\\UNC\\server", "it is not fully qualified"),
        ("\\\\server", "it is not fully qualified"),
    ],
)
def test_refuses_the_contracts_named_spellings_that_name_no_drive_and_no_share(path: str, reason: str) -> None:
    why = _windows_refusal(path, stand_in({}, []))
    assert why is not None
    assert reason in why


@pytest.mark.parametrize(
    "path",
    [
        "\\\\server\\pipes\\state",
        "\\\\server\\share\\pipe\\state",
        "\\\\server\\share\\",
        # `UNC` in any case, and a drive's letter in either, as Windows reads them.
        "\\\\?\\unc\\server\\share\\x",
        "\\\\?\\c:\\x",
    ],
)
def test_takes_the_contracts_named_spellings_on_a_drive_or_a_share(path: str) -> None:
    assert _windows_refusal(path, stand_in({}, [])) is None


@pytest.mark.parametrize(
    ("share", "compared", "refused"),
    [
        ("conduit", ORDINAL_EQUAL, True),
        ("pipes", ORDINAL_GREATER, False),
        ("share", 0, True),
        ("share", ORDINAL_LESS, False),
    ],
    ids=["one Windows compares as one of pipes", "another share", "one Windows cannot compare", "an ordinary share"],
)
def test_refuses_a_share_windows_compares_as_one_of_pipes_or_cannot_compare(
    share: str,
    compared: int,
    refused: bool,  # noqa: FBT001 (a parameter of the case)
) -> None:
    # Windows' own comparison, which may take for one letter a character Python's folding keeps apart, decides as
    # well as Python's folding: a share it compares as one of pipes, or cannot compare, is refused rather than opened.
    path = f"\\\\server\\{share}\\state"
    why = _windows_refusal(path, stand_in({}, [], lambda _share, _name: compared))
    expected = json.dumps(share, ensure_ascii=False)
    assert (why is not None and f"is in the share {expected}, through which" in why) == refused, why


@pytest.mark.parametrize(
    "path",
    ["\\\\?\\C:\\..\\pipe\\xrio", "\\\\?\\C:\\a\\..\\..\\pipe\\xrio", "\\\\?\\UNC\\localhost\\C$\\..\\pipe\\xrio"],
)
def test_refuses_an_extended_path_whose_dot_dot_python_reads_out_of_its_drive_or_share(path: str) -> None:
    # Where normpath reads such a `..` by the text, Python would open another entry than Windows: refused. Where it
    # does not, Python opens it as written, as Windows does, and Windows refuses a `..` there itself.
    expected = rewritten(ntpath.normpath(path)) if NORMPATH_READS_EXTENDED else None
    assert _windows_refusal(path, stand_in({}, [])) == expected


def test_refuses_a_device_path_python_reads_into_the_pipes_where_windows_reads_a_drive() -> None:
    # Windows reads a device path's `..` from the device's root; a normpath that reads the device form clamps it at the
    # first part, and would open a pipe's name.
    path = "\\\\.\\pipe\\x\\..\\..\\C:\\Windows"
    why = _windows_refusal(path, stand_in({path: "\\\\.\\C:\\Windows"}, []))
    if ntpath.normpath(path) == path:
        assert why is None
    else:
        assert why == (
            f"Python, which opens it, reads it as {ntpath.normpath(path)}, and it names no drive and no share, as a "
            "pipe's or another device's name does, and only a file or a folder on a drive or a share is read"
        )


ROOTS = ["C:\\", "\\\\server\\share\\", "\\\\?\\C:\\", "\\\\.\\C:\\", "\\\\?\\UNC\\server\\share\\"]
"""The start of a path, each form of a drive and a share Windows may give or a caller write in the extended form."""

NAMES = st.lists(st.text(alphabet="a. ", min_size=1, max_size=4), max_size=3)
"""Up to three names of one to four characters, each a letter, a period or a space."""


@given(st.sampled_from(ROOTS), NAMES, st.sampled_from(["", "\\", "/"]))
def test_takes_a_path_on_a_drive_or_a_share_unless_python_would_open_another_entry(
    root: str, names: list[str], end: str
) -> None:
    # Windows' answer is the path itself, so that the rule is held on every path the strategies make: each names a
    # drive or a share, which Windows' reading takes; only Python's own reading of it refuses one.
    path = root + "\\".join(names) + end
    why = _windows_refusal(path, stand_in({}, []))
    assert why is None or why.startswith(f"Python, which opens it, reads it as {ntpath.normpath(path)}"), path


SERVER_PART = st.text(alphabet="a./", min_size=1, max_size=3)
"""A server's or a share's name of one to three characters, each a letter, a period or a ``/``."""


@given(SERVER_PART, SERVER_PART)
def test_refuses_an_extended_share_whose_server_or_share_holds_a_slash(server: str, share: str) -> None:
    path = f"\\\\?\\UNC\\{server}\\{share}\\x"
    why = _windows_refusal(path, stand_in({}, []))
    if "/" in server + share:
        assert why is not None
        assert "names no drive and no share" in why or why.startswith("it is not fully qualified"), path
    else:
        # As written, but where Python's own reading of a `.` or `..` name would open another entry.
        assert why is None or why.startswith("Python, which opens it"), path


PIPE_SHARES_AND_OTHERS = ["pipe", "mailslot", "ipc$", "pipes", "share", "pip"]


@given(st.sampled_from(PIPE_SHARES_AND_OTHERS), st.lists(st.sampled_from(["lower", "upper", "dotless"]), max_size=8))
def test_refuses_a_share_of_pipes_in_any_case_and_no_other(share: str, cases: list[str]) -> None:
    # Each letter in either case, and an i as the dotless one, which Python's upper case reads as an I; with
    # Windows' own comparison as a stand-in that never finds two names one, so that the rule's own reading holds it.
    cased = "".join(
        letter.upper()
        if index < len(cases) and cases[index] == "upper"
        else "\u0131"
        if index < len(cases) and cases[index] == "dotless" and letter == "i"
        else letter
        for index, letter in enumerate(share)
    )
    why = _windows_refusal(f"\\\\server\\{cased}\\x", stand_in({}, [], lambda _share, _name: ORDINAL_LESS))
    is_pipes = share in ("pipe", "mailslot", "ipc$")
    assert (why is not None) == is_pipes, cased
    if why is not None:
        assert f"is in the share {json.dumps(cased, ensure_ascii=False)}" in why


@given(
    st.sampled_from(["C:\\", "C:/", "c:\\", "\\\\", "//", "\\\\.\\", "\\\\?\\", "C:", "\\", "/", "", "a\\", "?:\\"]),
    st.text(alphabet="a. ", min_size=1, max_size=4),
)
def test_asks_windows_first_for_every_fully_qualified_path_but_one_in_the_extended_form(start: str, name: str) -> None:
    path = start + name
    asked: list[str] = []
    why = _windows_refusal(path, stand_in({}, asked))
    full = start in ("C:\\", "C:/", "c:\\", "\\\\.\\", "\\\\?\\")
    assert asked[:1] == ([path] if full and start != "\\\\?\\" else []), path
    if not full:
        assert why is not None
        assert why.startswith("it is not fully qualified"), path


@ON_WINDOWS
def test_on_windows_reads_each_spelling_as_the_table_records_it_and_holds_it_to_the_rule(tmp_path: Path) -> None:
    # Windows' own reading, which only reads text: each answer as the runner the table was recorded on gave it, and
    # each verdict of Windows' reading the table's. A device's name is read as each release reads it, so its rows hold
    # only on the release they were recorded on.
    reading = windows_reading()
    assert reading is not None
    recorded_here = platform.version() == SPELLINGS["release"]
    for spelling in spellings_at(place_of(str(tmp_path / "norm"), "xrio-reading")):
        path = spelling["given"]
        if spelling.get("byRelease") is True and not recorded_here:
            continue
        if spelling.get("asked") is not False:
            assert reading.full_path(path) == spelling["answer"], path
        expected = reason_of(spelling)
        why = _windows_refusal(path, reading)
        if expected is not None:
            assert why == expected, path
        else:
            # Taken by Windows' reading; refused only where Python's own would open another entry.
            assert why is None or why.startswith("Python, which opens it"), path


class _Folders:
    """Windows' entry calls as stand-ins: every name opened is a folder whose list is ``acl``, owned by ``owner``.

    A name in ``links`` reads as a link or a junction, by its attributes.
    """

    def __init__(self, acl: bytes, owner: str, links: frozenset[str] = frozenset()) -> None:
        self.acl, self.owner_account, self.links = acl, owner, links
        self.opened: list[str] = []

    def open(self, name: str, _backup: bool) -> int:  # noqa: FBT001 (as Calls.open takes it)
        self.opened.append(name)
        # One handle for each open, by which the stand-in tells the name opened.
        return len(self.opened)

    def attributes(self, handle: int) -> int:
        return 0x410 if self.opened[handle - 1] in self.links else 0x10

    def access_list(self, _handle: int) -> bytes:
        return self.acl

    def read(self, _handle: int, _size: int) -> bytes:
        return b""

    def close(self, _handle: int) -> None:
        return None

    def user(self) -> str:
        return USER

    def owner(self, _handle: int) -> str:
        return self.owner_account

    def as_calls(self) -> Calls:
        return Calls(self.open, self.attributes, self.access_list, self.read, self.close, self.user, self.owner)


USER = "S-1-5-21-3844424287-2097225502-1594716964-1001"
"""The user the stand-ins run as."""


def _list_of(*entries: tuple[int, str]) -> bytes:
    """A list of plain grants, each with its rights and its account, as Windows keeps it, through the access tests'."""
    return acl_bytes([ListEntry(0, 0, rights, account) for rights, account in entries])


def test_refuses_a_state_directory_whose_holding_folder_another_account_may_change_opening_only_that_folder() -> None:
    # The folder that holds it lets Users add what it holds: refused by that folder's list, read before anything
    # resolves the path, and the path itself never opened.
    shared = _Folders(_list_of((0x1F01FF, USER), (0x1F01FF, "S-1-5-18"), (0x2, "S-1-5-32-545")), USER)
    why = _windows_door("C:\\a\\state", _Windows(stand_in({}, []), shared.as_calls()))
    assert why is not None
    assert why.startswith(
        "the folder it is in, \\\\?\\C:\\a: its access list lets S-1-5-32-545 (Users) add, rename or delete what it "
        "holds"
    )
    assert shared.opened == ["\\\\?\\C:\\a"]


def test_takes_the_holding_folder_above_windows_reading_of_the_path_not_above_its_text() -> None:
    # Windows reads `C:\a\state\.` as `C:\a\state`, so the folder that holds it is `C:\a`, not `C:\a\state` itself,
    # which the path's text would give.
    shared = _Folders(_list_of((0x1F01FF, USER), (0x1F01FF, "S-1-5-18"), (0x2, "S-1-5-32-545")), USER)
    reading = stand_in({"C:\\a\\state\\.": "C:\\a\\state"}, [])
    why = _holder_refusal("C:\\a\\state\\.", _Windows(reading, shared.as_calls()))
    assert why is not None
    assert why.startswith("the folder it is in, \\\\?\\C:\\a: its access list lets S-1-5-32-545 (Users) add")
    assert shared.opened == ["\\\\?\\C:\\a"]


def test_refuses_a_holding_folder_that_is_a_link_or_a_junction_opening_nothing_beyond_it() -> None:
    # Its own list is private, but the folder the path is in is the one it leads to, which is not read.
    linked = _Folders(_list_of((0x1F01FF, USER), (0x1F01FF, "S-1-5-18")), USER, frozenset({"\\\\?\\C:\\a"}))
    why = _windows_door("C:\\a\\state", _Windows(stand_in({}, []), linked.as_calls()))
    assert why == (
        "the folder it is in, \\\\?\\C:\\a, is a link or a junction, so the folder that holds it is the one it "
        "leads to, which is not read before the client resolves it: name the path through the folder it leads to, or "
        "give the client its key"
    )
    assert linked.opened == ["\\\\?\\C:\\a"]


def test_refuses_a_state_directory_that_is_a_link_or_a_junction_opening_nothing_it_leads_to() -> None:
    # Its folder is private, but the resolve would follow the entry at its end by its name again, to a place the door
    # did not read: refused, read as itself, with only the folder and the entry opened.
    linked = _Folders(_list_of((0x1F01FF, USER), (0x1F01FF, "S-1-5-18")), USER, frozenset({"\\\\?\\C:\\a\\state"}))
    why = _windows_door("C:\\a\\state\\", _Windows(stand_in({}, []), linked.as_calls()))
    assert why == (
        "it is a link or a junction, so what the client's resolve opens at its end is what it leads to, which is not "
        "read before the client resolves it: name the folder it leads to, or give the client its key"
    )
    assert linked.opened == ["\\\\?\\C:\\a", "\\\\?\\C:\\a\\state"]


def test_takes_a_state_directory_that_is_no_link_reading_its_folder_and_itself_alone() -> None:
    private = _Folders(_list_of((0x1F01FF, USER), (0x1F01FF, "S-1-5-18")), USER)
    assert _windows_door("C:\\a\\state", _Windows(stand_in({}, []), private.as_calls())) is None
    assert private.opened == ["\\\\?\\C:\\a", "\\\\?\\C:\\a\\state"]


def test_refuses_a_state_directory_whose_holding_folder_another_account_owns() -> None:
    owned = _Folders(_list_of((0x1F01FF, USER), (0x1F01FF, "S-1-5-18")), "S-1-5-19")
    why = _windows_door("C:\\a\\state", _Windows(stand_in({}, []), owned.as_calls()))
    assert why is not None
    assert why.startswith("the folder it is in, \\\\?\\C:\\a: it is owned by S-1-5-19, another account")
    assert owned.opened == ["\\\\?\\C:\\a"]


def test_reads_no_folder_above_a_drives_root_given_as_the_state_directory() -> None:
    # A root, which no folder holds: nothing is opened for it, and a private root is no reason to refuse.
    folders = _Folders(_list_of((0x1F01FF, USER)), USER)
    assert _holder_refusal("C:\\", _Windows(stand_in({}, []), folders.as_calls())) is None
    assert folders.opened == []


def _extended_name(kind: str, parts: list[str], ending: int) -> tuple[str, str]:
    r"""A name in the extended form as ``_folder_named`` gives it, with its root, of the ``kind`` it names.

    The root, then ``parts`` with any ``\`` taken out, an empty one standing for a doubled separator, then
    ``ending`` separators. A drive's root always ends in its separator; a share's only where more of the name follows.
    """
    share = kind == "share"
    bare = "\\\\?\\UNC\\server\\share" if share else "\\\\?\\C:"
    rest = "\\".join(part.replace("\\", "") for part in parts) + "\\" * ending
    root = bare if share and rest == "" else bare + "\\"
    return root + rest, root


@given(st.sampled_from(["drive", "share"]), st.lists(st.text(max_size=6), max_size=5), st.integers(0, 3))
def test_folder_above_is_the_root_or_a_proper_prefix_that_ends_before_a_separator(
    kind: str, parts: list[str], ending: int
) -> None:
    """The folder above a name is its root, or a proper prefix that ends just before a separator, past the root."""
    name, root = _extended_name(kind, parts, ending)
    bare = root.rstrip("\\")
    above = _folder_above(name, root)
    if len(name.rstrip("\\")) <= len(bare):
        assert above is None, name
        return
    assert above is not None, name
    if above == root:
        return
    assert name.startswith(above), name
    assert len(above) < len(name), name
    assert name[len(above)] == "\\", name
    assert not above.endswith("\\"), name
    assert len(above) > len(bare), name


@pytest.mark.parametrize(
    ("name", "root", "above"),
    [
        ("\\\\?\\C:\\a\\state", "\\\\?\\C:\\", "\\\\?\\C:\\a"),
        ("\\\\?\\C:\\a\\\\state\\\\", "\\\\?\\C:\\", "\\\\?\\C:\\a"),
        ("\\\\?\\C:\\a", "\\\\?\\C:\\", "\\\\?\\C:\\"),
        ("\\\\?\\C:\\", "\\\\?\\C:\\", None),
        ("\\\\?\\UNC\\server\\share\\a", "\\\\?\\UNC\\server\\share\\", "\\\\?\\UNC\\server\\share\\"),
        ("\\\\?\\UNC\\server\\share", "\\\\?\\UNC\\server\\share", None),
    ],
)
def test_folder_above_reads_a_name_as_windows_splits_it(name: str, root: str, above: str | None) -> None:
    """The folder above, read as Windows splits a name in the extended form, as the Engine's ``folderAbove`` is."""
    assert _folder_above(name, root) == above
