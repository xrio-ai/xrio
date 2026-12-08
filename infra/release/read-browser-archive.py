# SPDX-License-Identifier: AGPL-3.0-only
"""Reads a release archive's identity and checks the four license members."""

from hashlib import file_digest
import json
from pathlib import Path, PurePosixPath
from shutil import copyfileobj
import sys
import tarfile

# Release workflows run this reader in isolated mode. Read the packer's
# resource rule from the same checkout.
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "browser/tools"))
from pack import MAC_SHADER_CACHE


def read(path, notices=None, spdx=None):
    """Writes the build version, input hash and generated license digests."""
    required = {"xrio-build.json", "LICENSE", "NOTICE", "THIRD_PARTY_NOTICES.html", "xrio-browser.spdx.json"}
    destinations = {"THIRD_PARTY_NOTICES.html": notices, "xrio-browser.spdx.json": spdx}
    files = {}
    with tarfile.open(path, "r|xz") as tar:
        for member in tar:
            if MAC_SHADER_CACHE.fullmatch(PurePosixPath(member.name).as_posix()):
                sys.exit(f"{path.name} holds the omitted ANGLE Metal shader cache: {member.name}")
            if member.name not in required:
                continue
            if member.name in files:
                sys.exit(f"{path.name} holds {member.name} twice")
            if not member.isfile() or not member.size:
                sys.exit(f"{path.name} does not hold a nonempty {member.name} file at its top")
            with tar.extractfile(member) as file:
                if member.name == "xrio-build.json":
                    if member.size > 65536:
                        sys.exit(f"{path.name} has a build file larger than 64 KiB")
                    files[member.name] = file.read()
                elif destination := destinations.get(member.name):
                    with destination.open("x+b") as copy:
                        copyfileobj(file, copy)
                        copy.seek(0)
                        files[member.name] = file_digest(copy, "sha256").hexdigest()
                else:
                    files[member.name] = file_digest(file, "sha256").hexdigest()
    missing = required - files.keys()
    if missing:
        name = "xrio-build.json" if "xrio-build.json" in missing else min(missing)
        sys.exit(f"{path.name} has no {name} at its top")
    try:
        identity = json.loads(files["xrio-build.json"])
    except ValueError:
        identity = None
    if not (
        isinstance(identity, dict) and all(isinstance(identity.get(key), str) for key in ("version", "inputs"))
        and all("\n" not in identity[key] and "\r" not in identity[key] for key in ("version", "inputs"))
    ):
        sys.exit(f"{path.name}'s xrio-build.json does not give a version and inputs")
    print(identity["version"])
    print(identity["inputs"])
    print(files["THIRD_PARTY_NOTICES.html"])
    print(files["xrio-browser.spdx.json"])


if __name__ == "__main__":
    if len(sys.argv) not in (2, 4):
        sys.exit("usage: read-browser-archive.py <archive> [<notices> <spdx>]")
    try:
        read(*map(Path, sys.argv[1:]))
    except (OSError, tarfile.TarError) as error:
        sys.exit(f"{Path(sys.argv[1]).name} cannot be read: {error}")
