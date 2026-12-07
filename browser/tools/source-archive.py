# SPDX-License-Identifier: AGPL-3.0-only

"""Check a Corresponding Source archive without extracting its files."""

import argparse
from collections import defaultdict
import hashlib
from pathlib import Path, PurePosixPath
import posixpath
import re
import sys
import tarfile


PROFILE_LIST = Path(__file__).resolve().parents[1] / "optimization_profiles.txt"
PROFILE_DIRECTORIES = ("src/chrome/build/pgo_profiles/", "src/v8/tools/builtins-pgo/profiles/")


class SourceArchiveError(ValueError):
    """The archive or the evidence for it cannot be accepted."""


def pinned_profiles():
    """Read the profile names and digests so a renamed copy is also refused."""
    names = set()
    digests = defaultdict(set)
    for line in PROFILE_LIST.read_text(encoding="utf-8").splitlines():
        if not line or line.startswith(("#", "version ")):
            continue
        fields = line.split()
        if len(fields) != 4 or not fields[2].isdigit() or not re.fullmatch(r"[0-9a-f]{64}", fields[3]):
            raise SourceArchiveError(f"invalid optimization profile pin: {line}")
        _, name, size, digest = fields
        names.add(name.lower())
        digests[int(size)].add(digest)
    if not names:
        raise SourceArchiveError("no profiles are pinned")
    return names, digests


def refuse_excluded(name, profile_names):
    """Reject excluded paths even when the member carries only a link."""
    path = PurePosixPath(name.lower())
    if path == PurePosixPath("src/third_party/unrar") or path.is_relative_to("src/third_party/unrar"):
        raise SourceArchiveError(f"archive holds UnRAR: {name}")
    if path.name in profile_names or (str(path).startswith(PROFILE_DIRECTORIES) and path.name.endswith((".profile", ".profdata"))):
        raise SourceArchiveError(f"archive holds an optimization profile: {name}")


def check_archive(path):
    """Check restricted paths and profile digests in the archive's files."""
    profile_names, profile_digests = pinned_profiles()
    with tarfile.open(path, "r|xz") as archive:
        members = set()
        links = set()
        has_file = False
        for member in archive:
            name = member.name
            if name in members or name.startswith("/") or posixpath.normpath(name) != name or ".." in name.split("/"):
                raise SourceArchiveError(f"archive holds an invalid or repeated path: {name}")
            members.add(name)
            refuse_excluded(name, profile_names)
            if member.isdir():
                continue
            if member.issym():
                target = posixpath.normpath(posixpath.join(posixpath.dirname(name), member.linkname))
                if target.startswith(("/", "../")) or target in (".", ".."):
                    raise SourceArchiveError(f"link leaves the source archive: {name}")
                refuse_excluded(target, profile_names)
                links.add(name)
                continue
            if not member.isfile():
                raise SourceArchiveError(f"archive holds an unsupported member: {name}")
            has_file = True
            if member.size in profile_digests:
                with archive.extractfile(member) as contents:
                    digest = hashlib.sha256()
                    for block in iter(lambda: contents.read(1 << 20), b""):
                        digest.update(block)
                if digest.hexdigest() in profile_digests[member.size]:
                    raise SourceArchiveError(f"archive holds an optimization profile: {name}")
    if not has_file:
        raise SourceArchiveError("archive contains no files")
    for name in members:
        if any(str(parent) in links for parent in PurePosixPath(name).parents):
            raise SourceArchiveError(f"archive holds a member below a link: {name}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("check",))
    parser.add_argument("archive", type=Path)
    args = parser.parse_args()
    try:
        check_archive(args.archive)
    except (OSError, SourceArchiveError, tarfile.TarError) as error:
        parser.exit(1, f"source-archive: {error}\n")


if __name__ == "__main__":
    main()
