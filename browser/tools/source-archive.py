# SPDX-License-Identifier: AGPL-3.0-only

"""Record a browser build and pack or check its Corresponding Source archive."""

import argparse
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import posixpath
import re
import subprocess
import tarfile
import tempfile

from source_inputs import BUILD_RECORD, MANIFEST, REPOSITORY, SOURCE_FILES
from source_inputs import SourceArchiveError, digest_file, git, pinned_profiles, record_source_manifest


PROFILE_DIRECTORIES = ("/chrome/build/pgo_profiles/", "/v8/tools/builtins-pgo/profiles/")
REBUILDING = """# Rebuilding Xrio Browser

The archive contains the patched Chromium source and the Xrio build scripts.
Each platform's manifest under `platforms/` identifies the source trees,
toolchain versions and download recipes used by its binary. Set up the
toolchains for your platform using those versions and Chromium's build
guide for Linux, macOS or cross-compiling for Windows. Use the recipes in `DEPS` for Chromium's downloaded
build tools. Keep this archive's source files when setting up the tools.

Choose a platform directory: `linux`, `mac` or `win`. Copy its `src/`
over the archive's `src/` to supply the generated files and downloaded
source used by that build. Copy its `args.gn` to `src/out/rebuild/args.gn`.

## With no profile

Set `chrome_pgo_phase = 0` and `v8_enable_builtins_optimization = false`
in that copy of `args.gn`. From `src`, run
`gn gen --fail-on-unused-args out/rebuild` and `autoninja -C out/rebuild chrome`.

## With a profile you make

Copy the platform's `args.gn` into `out/pgoinstr` under `src`. Set
`chrome_pgo_phase = 1`, `v8_enable_builtins_optimization = false`,
`enable_resource_allowlist_generation = false` and `symbol_level = 0`.
Run `gn gen --fail-on-unused-args out/pgoinstr` and
`autoninja -C out/pgoinstr chrome`. From `src`, run
`python3 tools/pgo/generate_profile.py -C out/pgoinstr --run-public-benchmarks-only`.
That runs Speedometer and JetStream and writes `out/pgoinstr/profile.profdata`.
See Chromium's profile-guided optimization guide for platform prerequisites.

Copy the platform's `args.gn` into `out/pgofinal`. Set `chrome_pgo_phase = 2`,
`pgo_data_path = "//out/pgoinstr/profile.profdata"` and
`v8_enable_builtins_optimization = false`. Run
`gn gen --fail-on-unused-args out/pgofinal` and `autoninja -C out/pgofinal chrome`.

GN's and Siso's records cover declared inputs, dependency logs, filegroups
and files named in action commands. An action's other source reads are
covered when the files are tracked in one of the compiled repositories.
"""


def safe_name(name):
    """Whether a path names a member inside the archive."""
    return bool(name and "\\" not in name and not name.startswith("/") and name != "."
                and posixpath.normpath(name) == name and ".." not in name.split("/"))

def refuse_excluded(name, profile_names):
    """Reject excluded paths even when the member carries only a link."""
    path = PurePosixPath(name.lower())
    directory = f"/{path}/"
    if "/third_party/unrar/" in directory:
        raise SourceArchiveError(f"archive holds UnRAR: {name}")
    in_profile_directory = any(part in directory for part in PROFILE_DIRECTORIES) and path.name.endswith((".profile", ".profdata"))
    if path.name in profile_names or in_profile_directory:
        raise SourceArchiveError(f"archive holds an optimization profile: {name}")


def check_archive(path, expected=None):
    """Check restrictions and, when supplied, compare the build input digests."""
    profile_names, profile_digests = pinned_profiles()
    missing = dict(expected or {})
    with tarfile.open(path, "r|xz") as archive:
        members = set()
        links = set()
        has_file = False
        for member in archive:
            name = member.name
            if name in members or not safe_name(name):
                raise SourceArchiveError(f"archive holds an invalid or repeated path: {name}")
            members.add(name)
            refuse_excluded(name, profile_names)
            if member.isdir():
                continue
            if member.issym():
                target = posixpath.normpath(posixpath.join(posixpath.dirname(name), member.linkname))
                if not safe_name(target):
                    raise SourceArchiveError(f"link leaves the source archive: {name}")
                refuse_excluded(target, profile_names)
                links.add(name)
                continue
            if not member.isfile():
                raise SourceArchiveError(f"archive holds an unsupported member: {name}")
            has_file = True
            if member.size in profile_digests or name in missing:
                with archive.extractfile(member) as contents:
                    digest = hashlib.sha256()
                    for block in iter(lambda: contents.read(1 << 20), b""):
                        digest.update(block)
                checksum = digest.hexdigest()
                if checksum in profile_digests.get(member.size, ()):
                    raise SourceArchiveError(f"archive holds an optimization profile: {name}")
                if name in missing and missing.pop(name) != checksum:
                    raise SourceArchiveError(f"archive input differs from the build: {name}")
    if not has_file:
        raise SourceArchiveError("archive contains no files")
    if missing:
        raise SourceArchiveError("archive is missing build inputs:\n" + "\n".join(sorted(missing)))
    for name in members:
        if any(str(parent) in links for parent in PurePosixPath(name).parents):
            raise SourceArchiveError(f"archive holds a member below a link: {name}")


def archive_member(tar, name, size, mode, contents):
    """Write a regular file with the source's executable bit and no host data."""
    member = tarfile.TarInfo(name)
    member.size = size
    member.mode = mode
    tar.addfile(member, contents)


def add_file(tar, name, path):
    """Write a build record, script or captured source file to the archive."""
    with path.open("rb") as contents:
        stat = os.fstat(contents.fileno())
        archive_member(tar, name, stat.st_size, 0o755 if stat.st_mode & 0o111 else 0o644, contents)


def write_git_tree(tar, root, prefix, tree, names):
    """Write the full Git tree, keeping exact blob bytes, modes and symlinks."""
    entries = git(root, "ls-tree", "-r", "-z", tree).split("\0")
    with subprocess.Popen(["git", "cat-file", "--batch"], cwd=root, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as blobs:
        for entry in filter(None, entries):
            metadata, path = entry.split("\t", 1)
            mode, kind, object_id = metadata.split()
            if kind != "blob":
                continue
            name = (PurePosixPath("src") / prefix / path).as_posix()
            # The tree may track these sources even when GN never reads them.
            if "/third_party/unrar/" in f"/{name}/":
                continue
            if not safe_name(name) or name in names:
                raise SourceArchiveError(f"repeated or invalid tracked path: {name}")
            names.add(name)
            blobs.stdin.write(f"{object_id}\n".encode("ascii"))
            blobs.stdin.flush()
            header = blobs.stdout.readline().split()
            if len(header) != 3 or header[1] != b"blob":
                raise SourceArchiveError(f"Git could not read the source blob for {name}")
            size = int(header[2])
            if mode == "120000":
                member = tarfile.TarInfo(name)
                member.type = tarfile.SYMTYPE
                member.linkname = os.fsdecode(blobs.stdout.read(size))
                tar.addfile(member)
            else:
                archive_member(tar, name, size, int(mode, 8) & 0o777, blobs.stdout)
            if blobs.stdout.read(1) != b"\n":
                raise SourceArchiveError(f"Git returned an incomplete blob for {name}")
        blobs.stdin.close()
        if blobs.wait():
            raise SourceArchiveError(f"Git could not read the source tree in {root}")


def build_manifest(folder):
    """Read the manifest and refuse one belonging to a different build."""
    manifest = json.loads((folder / MANIFEST).read_text(encoding="utf-8"))
    if manifest["chromeBuild"] != digest_file(folder / BUILD_RECORD):
        raise SourceArchiveError(f"{folder} holds a manifest for a different Chrome build")
    if manifest["target"] not in ("linux", "mac", "win") or not manifest["files"] or "." not in manifest["trees"]:
        raise SourceArchiveError(f"{folder} holds an incomplete build manifest")
    return manifest


def require_digest(expected, name, digest):
    """Require two builds using the same archive path to agree on its bytes."""
    if not safe_name(name) or not re.fullmatch("[0-9a-f]{64}", digest):
        raise SourceArchiveError(f"invalid file record: {name}")
    if expected.setdefault(name, digest) != digest:
        raise SourceArchiveError(f"builds expect different contents for {name}")


def archive_plan(folders):
    """Name the Git trees, added files and checksums needed by the builds."""
    trees, additions, expected, platforms = {}, {}, {}, set()
    for folder in folders:
        manifest = build_manifest(folder)
        system = manifest["target"]
        if system in platforms:
            raise SourceArchiveError(f"multiple build manifests for {system}")
        platforms.add(system)
        platform = f"platforms/{system}"
        for name, tree in manifest["trees"].items():
            if name != "." and not safe_name(name):
                raise SourceArchiveError(f"invalid repository path: {name}")
            if not re.fullmatch("[0-9a-f]{40}", tree) or trees.setdefault(name, tree) != tree:
                raise SourceArchiveError(f"builds use different source trees for {name}")
        for name, digest in manifest["files"].items():
            if not safe_name(name):
                raise SourceArchiveError(f"invalid source path: {name}")
            if name in manifest["copied"]:
                entry = f"{platform}/src/{name}"
                additions[entry] = folder / SOURCE_FILES / name
            else:
                entry = f"src/{name}"
            require_digest(expected, entry, digest)
        for name, digest in manifest["buildTools"].items():
            if not safe_name(name) or not name.startswith("browser/"):
                raise SourceArchiveError(f"invalid build tool path: {name}")
            additions[name] = REPOSITORY / name
            require_digest(expected, name, digest)
        for name in (MANIFEST, BUILD_RECORD, "args.gn"):
            entry = f"{platform}/{name}"
            additions[entry] = folder / name
            digest = hashlib.sha256(manifest["args"].encode("utf-8")).hexdigest() if name == "args.gn" else digest_file(folder / name)
            require_digest(expected, entry, digest)
    return trees, additions, expected


def pack_archive(path, src, folders):
    """Write the archive, compare it with the builds, then publish it."""
    if path.exists() or path.is_symlink():
        raise SourceArchiveError(f"archive already exists: {path}")
    trees, additions, expected = archive_plan(folders)
    with tempfile.TemporaryDirectory(dir=path.parent) as directory:
        staged = Path(directory) / "source.tar.xz"
        with staged.open("xb") as destination:
            with subprocess.Popen(["xz", "-T8", "-9", "-c"], stdin=subprocess.PIPE, stdout=destination) as compressor:
                with tarfile.open(fileobj=compressor.stdin, mode="w|", format=tarfile.PAX_FORMAT) as tar:
                    names = set()
                    for prefix, tree in sorted(trees.items()):
                        root = src / prefix
                        if not (root / ".git").exists():
                            raise SourceArchiveError(f"checkout is missing the source repository {prefix}")
                        write_git_tree(tar, root, prefix, tree, names)
                    for name, file in sorted(additions.items()):
                        add_file(tar, name, file)
                    guide = REBUILDING.encode("utf-8")
                    archive_member(tar, "REBUILDING.md", len(guide), 0o644, io.BytesIO(guide))
                compressor.stdin.close()
                if compressor.wait():
                    raise SourceArchiveError("xz could not compress the source archive")
        check_archive(staged, expected)
        os.link(staged, path)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    check = commands.add_parser("check", help="check one source archive")
    check.add_argument("archive", type=Path)
    check.add_argument("--build", type=Path, action="append")
    pack = commands.add_parser("pack", help="pack the source of recorded builds")
    pack.add_argument("archive", type=Path)
    pack.add_argument("src", type=Path)
    pack.add_argument("--build", type=Path, action="append", required=True)
    record = commands.add_parser("record", help="record a completed build's source inputs")
    record.add_argument("src", type=Path)
    record.add_argument("out", type=Path)
    record.add_argument("chrome_build", type=Path)
    record.add_argument("system", choices=("linux", "mac", "win"))
    record.add_argument("targets", nargs="*", default=["chrome"])
    args = parser.parse_args()
    try:
        if args.command == "check":
            expected = archive_plan(args.build)[2] if args.build else None
            check_archive(args.archive, expected)
        elif args.command == "pack":
            pack_archive(args.archive, args.src, args.build)
        else:
            record_source_manifest(args.src, args.out, args.chrome_build, args.system, args.targets)
    except (OSError, ValueError, KeyError, subprocess.CalledProcessError, tarfile.TarError) as error:
        parser.exit(1, f"source-archive: {error}\n")


if __name__ == "__main__":
    main()
