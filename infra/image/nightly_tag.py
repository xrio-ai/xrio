# SPDX-License-Identifier: AGPL-3.0-only
"""Read a package tag's nightly date and base version in promotion order."""

import datetime
import re

PART = r"(0|[1-9][0-9]{0,15})"
PATTERN = re.compile(rf"v{PART}\.{PART}\.{PART}-next\.([1-9][0-9]{{7}})")


def nightly_version(tag):
    """Return the UTC date and three numeric version components, or None."""
    match = PATTERN.fullmatch(tag)
    if match is None:
        return None
    version = tuple(map(int, match.groups()[:3]))
    if max(version) > 2**53 - 1:
        return None
    try:
        return datetime.date.fromisoformat(match[4]), version
    except ValueError:
        return None
