# SPDX-License-Identifier: AGPL-3.0-only
"""Set the Python SDK's version to the one every package of a release has,
which `changeset version` writes in the npm packages' manifests alone:

    set-python-version.py SDK VERSION

SDK is the SDK's folder, sdks/python; VERSION a release's version,
MAJOR.MINOR.PATCH, or MAJOR.MINOR.PATCH.devYYYYMMDD in a nightly checkout.
It writes the [project] table's version in
SDK/pyproject.toml, and the version uv's lock records for the SDK itself,
the package of SDK/uv.lock with its own name and the source { editable =
"." }, which `uv run --locked` holds to the project's.

Each file is changed in one line, found by its text, and the change is
checked by Python's own TOML reader: the file must read as it did before
but for that one version. So a line that only looks like the version, as
in a multi-line string, is never the one changed. A file already at
VERSION is left as it is. It exits 0 once both files hold VERSION, and 2,
saying why, when it cannot set it."""

import os
import re
import sys
import tempfile
import tomllib
from pathlib import Path

VERSION = re.compile(r"(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:\.dev[0-9]{8})?")
VERSION_LINE = re.compile(r'version = "[^"\\]*"[ \t]*(#.*)?')


def fail(why):
    print(f"set-python-version.py: {why}", file=sys.stderr)
    sys.exit(2)


def read(path):
    try:
        text = path.read_text(encoding="utf-8")
        return text, tomllib.loads(text)
    except (OSError, UnicodeDecodeError, tomllib.TOMLDecodeError) as error:
        fail(f"{path} could not be read as TOML: {error}")


def write(path, text):
    """Replace path's text in one rename, keeping its mode."""
    descriptor, temporary = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.")
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8", newline="") as file:
            file.write(text)
        os.chmod(temporary, path.stat().st_mode & 0o7777)
        os.replace(temporary, path)
    except OSError as error:
        Path(temporary).unlink(missing_ok=True)
        fail(f"{path} could not be written: {error}")


def set_one_line(path, version, wanted):
    """Set the one version line of path whose change reads as wanted(before,
    after) says it must, trying each line that looks like a version in turn."""
    text, before = read(path)
    if wanted(before, before, version, check_only=True):
        return
    lines = text.splitlines(keepends=True)
    for index, line in enumerate(lines):
        if not VERSION_LINE.fullmatch(line.rstrip("\r\n")):
            continue
        changed = re.sub(r'"[^"\\]*"', f'"{version}"', line, count=1)
        candidate = "".join(lines[:index] + [changed] + lines[index + 1 :])
        try:
            after = tomllib.loads(candidate)
        except tomllib.TOMLDecodeError:
            continue
        if wanted(before, after, version):
            write(path, candidate)
            return
    fail(f"{path} has no line whose change sets the version alone")


def project_version(before, after, version, check_only=False):
    """Whether after is before with [project]'s version set to version."""
    project = after.get("project")
    if not isinstance(project, dict) or project.get("version") != version:
        return False
    if check_only:
        return True
    return {**before, "project": {**before.get("project", {}), "version": version}} == after


def locked_version(name):
    """Whether after is before with the version of the locked package name,
    from the source { editable = "." }, set to version."""

    def own(package):
        return package.get("name") == name and package.get("source") == {"editable": "."}

    def wanted(before, after, version, check_only=False):
        packages = after.get("package")
        if not isinstance(packages, list) or [p.get("version") for p in packages if own(p)] != [version]:
            return False
        if check_only:
            return True
        expected = [{**p, "version": version} if own(p) else p for p in before.get("package", [])]
        return {**before, "package": expected} == after

    return wanted


def main():
    if len(sys.argv) != 3:
        fail("usage: set-python-version.py SDK VERSION")
    sdk, version = Path(sys.argv[1]), sys.argv[2]
    if not VERSION.fullmatch(version):
        fail(f"{version!r} is not a release's version, MAJOR.MINOR.PATCH or MAJOR.MINOR.PATCH.devYYYYMMDD")
    pyproject = sdk / "pyproject.toml"
    _, project = read(pyproject)
    name = project.get("project", {}).get("name")
    if not isinstance(name, str):
        fail(f"{pyproject} names no project")
    set_one_line(pyproject, version, project_version)
    # uv's lock writes a name as PEP 503 normalizes it.
    set_one_line(sdk / "uv.lock", version, locked_version(re.sub(r"[-_.]+", "-", name).lower()))
    print(f"set-python-version.py: {name} in {sdk} is at {version}")


if __name__ == "__main__":
    main()
