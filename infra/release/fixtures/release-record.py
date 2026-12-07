# SPDX-License-Identifier: AGPL-3.0-only
"""Writes the record browser/tools/release-build.sh writes beside an archive
it packed, for the tests of release-files.sh and gather-release.sh:

    python3 release-record.py ARCHIVE INPUTS DEPENDENCIES DATABASE [FIELD VALUE]...

The record is of ARCHIVE as it now is, a .tar.xz named as a release's, of
a release build of INPUTS for the platform its name gives, made in one run,
with a revision of each of DEPENDENCIES, the dependencies the release's
patches change, one path per line; and it names DATABASE, the location
database that run put beside it, or none when DATABASE is empty. Each
FIELD VALUE after them replaces that field with VALUE read as JSON, or
drops it when VALUE is -. It is written beside ARCHIVE, as ARCHIVE's name
with .record.json in place of .tar.xz."""

import hashlib
import json
import pathlib
import sys

archive, inputs, dependencies, database, *changes = sys.argv[1:]
path = pathlib.Path(archive)
if path.name.split("-")[-2] == "darwin":
    identity = f"chrome_app {'c' * 64}\nchrome_packaging {'d' * 64}\n"
else:
    identity = f"chrome {'b' * 64}\n"
revisions = "".join(f"dependency {dependency} {'e' * 40}\n" for dependency in dependencies.splitlines() if dependency)
fields = {
    "archive": path.name,
    "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
    "run": "xrio-build-20261207T060000Z-1.scope",
    "outputMade": "2026-12-07T06:00:00Z",
    "buildStarted": "2026-12-07T06:00:01Z",
    "buildEnded": "2026-12-07T06:40:00Z",
    "packStarted": "2026-12-07T06:40:00Z",
    "packEnded": "2026-12-07T06:48:00Z",
    "chromeBuild": f"inputs {inputs}\nvariant release\nsource {'a' * 40}\n{revisions}{identity}",
    "locationDatabase": hashlib.sha256(pathlib.Path(database).read_bytes()).hexdigest() if database else "",
}
for field, value in zip(changes[::2], changes[1::2]):
    if value == "-":
        del fields[field]
    else:
        fields[field] = json.loads(value)
path.with_name(path.name.removesuffix(".tar.xz") + ".record.json").write_text(json.dumps(fields, indent=2) + "\n")
