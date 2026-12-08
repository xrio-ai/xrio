# SPDX-License-Identifier: AGPL-3.0-only
"""Read the shared stable package tag, vMAJOR.MINOR.PATCH."""

import re
import sys

_COMPONENT = r"(?:0|[1-9][0-9]*)"
_TAG = re.compile(rf"v({_COMPONENT}\.{_COMPONENT}\.{_COMPONENT})")


def parse_package_tag(tag: str) -> str | None:
    """Return the version only if the whole tag names a stable version."""
    match = _TAG.fullmatch(tag)
    return match[1] if match else None


if __name__ == "__main__":
    version = parse_package_tag(sys.argv[1]) if len(sys.argv) == 2 else None
    if version is None:
        sys.exit(1)
    print(version)
