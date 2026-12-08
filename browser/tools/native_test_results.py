# SPDX-License-Identifier: AGPL-3.0-only
"""Combine Chromium's summary status with exact results from its full log,
and find the patterns of a test filter that selected nothing."""

from collections.abc import Iterable
import re


def native_test_statuses(results: dict[str, list[dict[str, object]]], output: str) -> dict[str, str]:
    """Count runtime skips from the log because the summary labels them SUCCESS."""
    output = re.sub(r"\x1b\[[0-9;]*m", "", output)
    outcomes: dict[str, list[str]] = {}
    for match in re.finditer(r"^\[[ \t]*(OK|SKIPPED)[ \t]*\][ \t]+(\S+)[ \t]+\([0-9]+ ms\)",
                             output, re.MULTILINE):
        outcomes.setdefault(match[2], []).append(match[1])
    statuses = {}
    for name, runs in results.items():
        if not runs:
            raise ValueError("native test has no recorded run: " + name)
        status = runs[-1]["status"]
        if not isinstance(status, str):
            raise ValueError("native test status must be a string")
        if status == "SUCCESS":
            own_results = outcomes.get(name, [])
            if len(own_results) != 1:
                raise ValueError("native log has no unambiguous result for " + name)
            if own_results[0] == "SKIPPED":
                status = "SKIPPED"
        statuses[name] = status
    return statuses


def unmatched_patterns(selection: str, names: Iterable[str]) -> list[str]:
    """The positive patterns of the GoogleTest filter `selection` that match
    none of the tests `names`, so that a suite left out of the build cannot
    pass behind the others its filter names."""
    names = list(names)
    unmatched = []
    for pattern in (selection.partition("-")[0] or "*").split(":"):
        expression = re.escape(pattern).replace(r"\*", ".*").replace(r"\?", ".")
        if not any(re.fullmatch(expression, name) for name in names):
            unmatched.append(pattern)
    return unmatched
