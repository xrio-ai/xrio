# SPDX-License-Identifier: AGPL-3.0-only
"""Writes the record browser/tools/release-build.sh writes beside an archive
it packed, for the tests of release-files.sh and gather-release.sh:

    python3 release-record.py ARCHIVE REPOSITORY INPUTS DATABASE [FIELD VALUE]...

The record is of ARCHIVE as it now is, a .tar.xz named as a release's, of
a release build of INPUTS for the platform its name gives, made in one run,
with a revision of each dependency REPOSITORY's browser/patches change, as
its browser/tools/common.sh lists them, and for a Windows build the target
system and chrome.dll beside chrome.exe; and it names DATABASE, the location
database that run put beside it, or none when DATABASE is empty. Each
FIELD VALUE after them replaces that field with VALUE read as JSON, or
drops it when VALUE is -. A FIELD written FIELD:START does so to the first
line of that field's text that starts with START and a space alone, with
VALUE's lines in its place, and fails when no line does; so a case changes
one line of build.sh's record and keeps the rest whole. It is written
beside ARCHIVE, as ARCHIVE's name with .record.json in place of .tar.xz."""

import hashlib
import json
import pathlib
import subprocess
import sys
import tarfile

archive, repository, inputs, database, *changes = sys.argv[1:]
path = pathlib.Path(archive)
dependencies = subprocess.run(
    ["bash", "-c", 'source "$1" && patched_dependencies', "bash", f"{repository}/browser/tools/common.sh"],
    check=True,
    capture_output=True,
    text=True,
).stdout.splitlines()
system = path.name.split("-")[-2]
target = ""
if system == "darwin":
    identity = f"chrome_app {'c' * 64}\nchrome_packaging {'d' * 64}\n"
elif system == "win32":
    # As common.sh's build_record_head and chrome_build_record write a
    # Windows build's record: its target system after the variant, and the
    # browser's code in chrome.dll, which chrome.exe loads.
    target = "target_os win\n"
    identity = f"chrome {'b' * 64}\nchrome_dll {'f' * 64}\n"
else:
    identity = f"chrome {'b' * 64}\n"
with tarfile.open(path) as tar:
    license_hashes = ""
    for key, name in (("notices", "THIRD_PARTY_NOTICES.html"), ("spdx", "xrio-browser.spdx.json")):
        try:
            with tar.extractfile(name) as file:
                digest = hashlib.file_digest(file, "sha256").hexdigest()
        except KeyError:
            digest = "0" * 64
        license_hashes += f"{key} {digest}\n"
revisions = "".join(f"dependency {dependency} {'e' * 40}\n" for dependency in dependencies if dependency)
fields = {
    "archive": path.name,
    "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
    "run": "xrio-build-20261207T060000Z-1.scope",
    "outputMade": "2026-12-07T06:00:00Z",
    "buildStarted": "2026-12-07T06:00:01Z",
    "buildEnded": "2026-12-07T06:40:00Z",
    "packStarted": "2026-12-07T06:40:00Z",
    "packEnded": "2026-12-07T06:48:00Z",
    "chromeBuild": f"inputs {inputs}\nvariant release\n{target}source {'a' * 40}\n{revisions}{license_hashes}{identity}",
    "locationDatabase": hashlib.sha256(pathlib.Path(database).read_bytes()).hexdigest() if database else "",
}
for field, value in zip(changes[::2], changes[1::2]):
    field, _, start = field.partition(":")
    if start:
        lines = fields[field].splitlines(keepends=True)
        line = next((i for i, text in enumerate(lines) if text.startswith(f"{start} ")), None)
        if line is None:
            sys.exit(f"release-record.py: no line of {field} starts with {start}")
        lines[line : line + 1] = [] if value == "-" else [json.loads(value) + "\n"]
        fields[field] = "".join(lines)
    elif value == "-":
        del fields[field]
    else:
        fields[field] = json.loads(value)
path.with_name(path.name.removesuffix(".tar.xz") + ".record.json").write_text(json.dumps(fields, indent=2) + "\n")
