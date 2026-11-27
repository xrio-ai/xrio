# SPDX-License-Identifier: MIT
"""The package as it is installed."""

import json
from importlib.metadata import metadata, requires, version

from conftest import REPOSITORY
from packaging.requirements import Requirement
from packaging.utils import canonicalize_name


def test_shares_the_one_version_of_every_package_of_xrio() -> None:
    contract = json.loads((REPOSITORY / "packages" / "contract" / "package.json").read_text())
    assert version("xrio") == contract["version"]


# What a runtime dependency of the MIT SDK may be licensed under: permissive licenses, and MPL-2.0, whose
# conditions attach to its own files and to whoever distributes them, for a dependency the SDK declares and a
# user's installer fetches from its publisher, never one the SDK's archives hold, which check.sh refuses.
ALLOWED_LICENSES = {"MIT", "BSD-3-Clause", "PSF-2.0", "MPL-2.0"}
CLASSIFIERS = {"License :: OSI Approved :: MIT License": "MIT"}


def _license(name: str) -> str:
    """A distribution's license, as its metadata gives it: its SPDX expression, its license field, or a classifier's."""
    meta = metadata(name)
    for field in ["License-Expression", "License"]:
        given = meta.get_all(field) or []
        if len(given) == 1 and given[0].strip():
            return str(given[0]).strip()
    named = {CLASSIFIERS[c] for c in meta.get_all("Classifier") or [] if c in CLASSIFIERS}
    return named.pop() if len(named) == 1 else "unknown"


def _runtime_dependencies() -> set[str]:
    """Every distribution the SDK needs at run time on this Python, followed from its own requirements."""
    found: set[str] = set()
    waiting = ["xrio"]
    while waiting:
        for written in requires(waiting.pop()) or []:
            requirement = Requirement(written)
            if requirement.marker is not None and not requirement.marker.evaluate({"extra": ""}):
                continue
            name = canonicalize_name(requirement.name)
            if name not in found:
                found.add(name)
                waiting.append(name)
    return found


def test_depends_at_run_time_on_no_package_under_a_license_the_mit_sdk_cannot_take() -> None:
    licenses = {name: _license(name) for name in _runtime_dependencies()}
    assert {"httpx", "pydantic", "certifi"} <= licenses.keys()
    assert {name: given for name, given in licenses.items() if given not in ALLOWED_LICENSES} == {}
