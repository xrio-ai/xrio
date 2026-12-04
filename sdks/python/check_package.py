# SPDX-License-Identifier: MIT
"""The checks check.sh makes of the SDK's archives, with Python's own modules alone.

Each runs on the Python check.sh gives it, with -I, so that neither the
environment nor this file's folder changes what it imports: `held` on the
oldest Python the SDK supports, and `pinned` and `installed` on the Python
of the new environment an archive was installed into.

usage: check_package.py held <archive>
       check_package.py pinned <requirements file>
       check_package.py installed <environment> <version>
"""

from __future__ import annotations

import re
import sys
import tarfile
import zipfile
from importlib.metadata import distributions, version
from importlib.resources import files
from pathlib import Path


def held(archive: str) -> None:
    """Writes the files the wheel or source archive at `archive` holds, its directories left out, in byte order."""
    if archive.endswith(".whl"):
        with zipfile.ZipFile(archive) as wheel:
            names = [name for name in wheel.namelist() if not name.endswith("/")]
    else:
        with tarfile.open(archive) as source:
            names = [member.name for member in source.getmembers() if not member.isdir()]
    sys.stdout.write("".join(f"{name}\n" for name in sorted(names)))


def _normalized(name: str) -> str:
    """A distribution's name as PEP 503 compares names."""
    return re.sub(r"[-_.]+", "-", name).lower()


def pinned(requirements: str) -> None:
    """Fails unless every distribution installed beside the SDK is one the requirements file pins, at its version.

    A constraint pins only what is asked for, so a distribution an archive
    brings that the lock does not name installs all the same.
    """
    with Path(requirements).open() as locked_file:
        locked = {
            (_normalized(match[1]), match[2])
            for match in re.finditer(r"^([A-Za-z0-9._-]+)==([^\s;]+)", locked_file.read(), re.MULTILINE)
        }
    installed = {(_normalized(distribution.metadata["Name"]), distribution.version) for distribution in distributions()}
    unpinned = sorted(f"{name}=={pin}" for name, pin in installed - locked if name != "xrio")
    if unpinned:
        sys.exit(f"installed but not pinned by the lock: {unpinned}")


def installed(environment: str, expected: str) -> None:
    """Fails unless the SDK imports from the environment at `environment`, with its type information, at `expected`.

    Run from a folder outside the SDK's sources, so that they are not what
    imports.
    """
    import xrio  # noqa: PLC0415 - imported here alone, from the environment it is checked in.

    if not Path(xrio.__file__).is_relative_to(Path(environment).resolve()):
        sys.exit(f"imported {xrio.__file__}")
    if not files("xrio").joinpath("py.typed").is_file():
        sys.exit("the installed package has no py.typed")
    found = version("xrio")
    if found != expected:
        sys.exit(f"installed version {found}, not {expected}")


if __name__ == "__main__":
    match sys.argv[1:]:
        case ["held", archive]:
            held(archive)
        case ["pinned", requirements]:
            pinned(requirements)
        case ["installed", environment, expected]:
            installed(environment, expected)
        case _:
            sys.exit(__doc__)
