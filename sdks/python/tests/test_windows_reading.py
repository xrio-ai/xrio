# SPDX-License-Identifier: MIT
"""A state directory on Windows, held to how Windows reads it before anything opens it, as the Engine holds its own.

The rule is read against the contract's table of spellings, which the contract's tests of the same rule read too:
on every system with Windows' answers as the table records them, and on Windows with Windows' own. The case of a
pipe named as the state directory, read through the client, is with the key file's other tests.
"""

import json
import platform
import sys
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest
from conftest import REPOSITORY

from xrio._key_file import _windows_refusal
from xrio._windows_access import Reading, windows_reading

TABLE: dict[str, Any] = json.loads(
    (REPOSITORY / "packages" / "contract" / "test" / "Spellings.cases.json").read_text(encoding="utf-8")
)
"""The spellings of a path, each with Windows' answer for it and the read's verdict, which the contract's tests read
too, each written by the names of a place's parts in braces, as ``{base}``."""

ON_WINDOWS = pytest.mark.skipif(sys.platform != "win32", reason="only Windows reads a path as Windows does")

ORDINAL_LESS, ORDINAL_EQUAL, ORDINAL_GREATER = 1, 2, 3
"""``CompareStringOrdinal``'s answers."""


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

    return [{key: at(value) for key, value in spelling.items()} for spelling in TABLE["spellings"]]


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
        "its pipes and "
        "mailslots, not files, and only a file or a folder is read"
    )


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


RECORDED = place_of(TABLE["recorded"]["base"], TABLE["recorded"]["pipe"])
"""The place the answers were recorded at, on the runner."""


def test_holds_each_spelling_of_the_table_to_the_rule_the_engine_holds_its_state_directory_to() -> None:
    spellings = spellings_at(RECORDED)
    assert len(spellings) == 80
    answers = {spelling["given"]: spelling["answer"] for spelling in spellings}
    for spelling in spellings:
        given = spelling["given"]
        asked: list[str] = []
        assert _windows_refusal(given, stand_in(answers, asked)) == reason_of(spelling), given
        # Windows is asked how it reads the path, but for one in the extended form or one not fully qualified.
        assert asked == ([] if spelling.get("asked") is False else [given]), given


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


@ON_WINDOWS
def test_on_windows_reads_each_spelling_as_the_table_records_it_and_holds_it_to_the_rule(tmp_path: Path) -> None:
    # Windows' own reading, which only reads text: each answer as the runner the table was recorded on gave it,
    # and each verdict the table's. A device's name is read as each release reads it, so its rows hold only on the
    # release they were recorded on.
    reading = windows_reading()
    assert reading is not None
    recorded_here = platform.version() == TABLE["release"]
    for spelling in spellings_at(place_of(str(tmp_path / "norm"), "xrio-reading")):
        given = spelling["given"]
        if spelling.get("byRelease") is True and not recorded_here:
            continue
        if spelling.get("asked") is not False:
            assert reading.full_path(given) == spelling["answer"], given
        assert _windows_refusal(given, reading) == reason_of(spelling), given
