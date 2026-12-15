# SPDX-License-Identifier: AGPL-3.0-only

"""Record a browser build and pack or check its Corresponding Source archive."""

import argparse
from contextlib import ExitStack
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
from typing import NamedTuple

from pack import PROFILE_HEADS
from source_inputs import ANGLE_METAL_CACHE, BUILD_RECORD, MANIFEST, REPOSITORY, SOURCE_FILES
from source_inputs import SourceArchiveError, digest_file, git, object_members, pinned_profiles, prepare_source_manifest
from source_inputs import record_source_manifest


PROFILE_DIRECTORIES = ("/chrome/build/pgo_profiles/", "/v8/tools/builtins-pgo/profiles/")
DXC_SOURCE = "src/third_party/dawn/third_party/directx-shader-compiler/src"
# LLVM tools and Clang tests keep indexed profiles in Git. Match both the
# path and the bytes so other profiles with that header still fail.
PROFILE_FIXTURES = {
    f"{DXC_SOURCE}/test/tools/llvm-cov/Inputs/highlightedRanges.profdata":
        "c4f8ce109e157eb6ce974de97cb42db2e299e948b0358c5617008d1daa87b807",
    f"{DXC_SOURCE}/test/tools/llvm-cov/Inputs/report.profdata":
        "a0ae80ff4f4c67ac385734a69ad181f7a7ec0c66f7a46680b4ced6bd611e1a86",
    f"{DXC_SOURCE}/test/tools/llvm-cov/Inputs/showExpansions.profdata":
        "6b29dfab9b021d2ee85e81b6bab4d8709d459cff537dfad13e5ea6a5bc071e7e",
    f"{DXC_SOURCE}/test/tools/llvm-cov/Inputs/templateInstantiations.profdata":
        "9393761e0c0a4b309e9d0eb5e99226f6b53e977e257b3f9d76434e083b256c9e",
    f"{DXC_SOURCE}/test/tools/llvm-profdata/Inputs/compat.profdata.v1":
        "54f755d2f381a1947bcab7bb2aae4d452e830cb06e981a9094978a9b8213012c",
    f"{DXC_SOURCE}/tools/clang/test/Profile/Inputs/c-general.profdata.v1":
        "710f7e0b7ad782f7a18abf94538537682d261ca7833f7806139ae2b046f854c3",
}
REBUILDING = """# Rebuilding Xrio Browser

The archive contains the patched Chromium source and the Xrio build scripts.
Each platform's manifest under `platforms/` identifies the source trees,
toolchain versions and download recipes used by its binary. Set up the
toolchains for your platform using those versions and Chromium's build
guide for Linux, macOS or cross-compiling for Windows. Use the recipes in
`DEPS` for Chromium's downloaded build tools and the macOS ANGLE shader
cache identified in the macOS manifest. Keep this archive's source
files when setting up the tools. From the archive root, run
`gclient config --name src https://chromium.googlesource.com/chromium/src.git`
so depot_tools finds the source tree.

Choose a platform directory: `linux`, `mac` or `win`. Copy its `src/`
over the archive's `src/` to supply the generated files and downloaded
source used by that build. Copy its `args.gn` to `src/out/rebuild/args.gn`.

## With no profile

Set `chrome_pgo_phase = 0` and `v8_enable_builtins_optimization = false`
in that copy of `args.gn`. From `src`, run
`gn gen --fail-on-unused-args out/rebuild` and `autoninja -C out/rebuild chrome`.
On macOS add `chrome/installer/mac:copies` to the autoninja targets to build
the packaging folder used to sign the app. This applies to the final build
below as well. On Linux and macOS prepare the browser fonts with
`bash ../browser/tools/fetch-fonts.sh "$PWD/out/rebuild"`, using the output
directory of the build you are packaging.

## With a profile you make

If the archive lacks the training dependencies, prepare a separate Chromium
checkout with `sync.sh` and `import.sh` as described in
[Packing a binary archive](#packing-a-binary-archive). Use that checkout for
both builds and training. The pinned Chromium `DEPS` supplies Crossbench
and the benchmark files. If the checkout lacks `llvm-profdata`, run
`python3 tools/clang/scripts/update.py --package=coverage_tools --output-dir /path/to/coverage-tools`
from `src`. Copy `bin/llvm-profdata` (or `bin/llvm-profdata.exe` on Windows)
from that directory to `third_party/llvm-build/Release+Asserts/bin/`.

Copy the platform's `args.gn` into `out/pgoinstr` under `src`. Set
`chrome_pgo_phase = 1`, `v8_enable_builtins_optimization = false`,
`enable_resource_allowlist_generation = false` and `symbol_level = 0`.
Run `gn gen --fail-on-unused-args out/pgoinstr` and
`autoninja -C out/pgoinstr chrome chromedriver`. Crossbench uses the
ChromeDriver from the instrumented build's output directory.

Save a copy of `tools/pgo/generate_profile.py` in the training checkout before
editing it. In its desktop Crossbench command, remove the line that appends
`--enable-field-trial-config=benchmarking`. Xrio's build excludes the field
trial testing config and exits when that flag is passed. For headless Linux,
make this replacement:

```diff
-            cmd += ['--enable-field-trial-config=benchmarking']
+            cmd += ['--viewport=headless']
             cmd += ['--'] + browser_args
```

Before training headless, run `unset DISPLAY WAYLAND_DISPLAY`. Crossbench
rejects Xvfb's zero refresh rate when it probes the display.
Keep the browser sandbox enabled and the benchmark listeners on loopback.

From `src`, run
`vpython3 tools/pgo/generate_profile.py -C out/pgoinstr --run-public-benchmarks-only`.
That runs Speedometer and JetStream and writes `out/pgoinstr/profile.profdata`.
See Chromium's profile-guided optimization guide for platform prerequisites.
For a Windows cross-build, copy the unpacked instrumented browser output
to `src/out/pgoinstr` on a Windows machine with the same source and tools
for profile training. Run the profile generator on Windows from that
`src` directory. Copy `out/pgoinstr/profile.profdata` back to the Linux
cross-build checkout at the same relative path before the final build.

Restore the saved `tools/pgo/generate_profile.py` before the final build.
The packing build requires a clean Chromium checkout to write its build record.

Copy the platform's `args.gn` into `out/pgofinal`. Set `chrome_pgo_phase = 2`,
`pgo_data_path = "//out/pgoinstr/profile.profdata"` and
`v8_enable_builtins_optimization = false`. Run
`gn gen --fail-on-unused-args out/pgofinal` and `autoninja -C out/pgofinal chrome`.

## Packing a binary archive

Use a Chromium checkout with Git history for packing. From the extracted
archive root, run `bash browser/tools/sync.sh /path/to/chromium/src` and
`bash browser/tools/import.sh /path/to/chromium/src` in an existing gclient
checkout. They select the archived version and apply the archived patch
series. Compare the checkout's Git trees with the manifest before building.
Copy the platform's generated source overlay into that checkout. Apply the
profile settings you chose above to `browser/args/release.gn` in your
extracted tools, and for training use the profile at the relative path
that setting names. It is recorded separately from downloaded profiles and
its bytes are left out of the source archive.

Run `bash browser/tools/build.sh --out rebuilt /path/to/chromium/src release chrome`.
For a Windows cross-build, put `--target-os win --source-manifest` before `--out` and set up
the Windows toolchain as that script's header describes. The wrapper prepares
the fonts where used and makes the SPDX document and the browser build
record. Then run
`python3 browser/tools/pack.py /path/to/chromium/src . /path/to/chromium/src/out/rebuilt browser-rebuilt.tar.xz`.

GN's and Siso's records cover declared inputs, dependency logs and
filegroups. The manifest also checks existing absolute and output-relative
paths explicitly named as command arguments or option values. Other action
reads are covered when the files are tracked in a compiled repository, or
belong to DevTools' `node_modules`, which its `DEPS` fetches from Cloud
Storage and the archive holds whole.
"""


class ArchivePlan(NamedTuple):
    """What the archive holds beside the Git trees, and what the builds recorded of it."""

    trees: dict
    additions: dict
    expected: dict
    modes: dict
    downloads: dict
    links: dict


class GitBlob(NamedTuple):
    """A tracked member and the recorded tree used for its checkout attributes."""

    mode: str
    object_id: str
    root: Path
    tree: str
    path: str


class CheckoutFiles:
    """Use Git's checkout conversion without reading files from the live worktree."""

    def __init__(self, cleanup):
        self.cleanup = cleanup
        self.repositories = {}

    def get(self, blob):
        """Materialize a regular file from the recorded tree in private scratch."""
        key = (blob.root, blob.tree)
        if key not in self.repositories:
            directory = Path(self.cleanup.enter_context(tempfile.TemporaryDirectory()))
            worktree = directory / "worktree"
            worktree.mkdir()
            # An empty worktree makes Git read .gitattributes from the recorded
            # index. Keep exported files outside it so they cannot change that.
            git_dir = git(blob.root, "rev-parse", "--absolute-git-dir").rstrip("\n")
            command = ["git", f"--git-dir={git_dir}", f"--work-tree={worktree}",
                       "-c", "core.splitIndex=false", "-c", "core.sparseCheckout=false"]
            environment = {**os.environ, "GIT_INDEX_FILE": str(directory / "index")}
            subprocess.run([*command, "read-tree", blob.tree], cwd=worktree, env=environment, check=True)
            self.repositories[key] = command, environment, worktree, directory / "files"
        command, environment, worktree, files = self.repositories[key]
        path = files / blob.path
        if not path.exists():
            subprocess.run([*command, "checkout-index", f"--prefix={files}/", "--", blob.path],
                           cwd=worktree, env=environment, check=True)
        return path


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
    if f"/{path}".endswith(f"/{ANGLE_METAL_CACHE}"):
        raise SourceArchiveError(f"archive holds the downloaded macOS ANGLE shader cache: {name}")
    in_profile_directory = any(part in directory for part in PROFILE_DIRECTORIES) and path.name.endswith((".profile", ".profdata"))
    if path.name in profile_names or in_profile_directory:
        raise SourceArchiveError(f"archive holds an optimization profile: {name}")


def check_archive(path, expected=None, tracked=None, modes=None, checkout=None, links=None):
    """Check restrictions and, when supplied, compare the build input digests."""
    profile_names, profile_digests = pinned_profiles()
    missing = dict(expected or {})
    tree_files = dict(tracked or {})
    downloaded_links = dict(links or {})
    with ExitStack() as cleanup, subprocess.Popen(["xz", "-dc", "--", str(path)], stdout=subprocess.PIPE) as decompress:
        read_tar(TarStream(decompress.stdout), profile_names, profile_digests, missing, tree_files,
                 tracked is not None, modes or {}, checkout or CheckoutFiles(cleanup), downloaded_links)
        if decompress.wait():
            raise SourceArchiveError("XZ end-of-stream validation failed")
    if missing or tree_files or downloaded_links:
        absent = missing.keys() | tree_files.keys() | downloaded_links.keys()
        raise SourceArchiveError("archive is missing source files:\n" + "\n".join(sorted(absent)))


class TarStream:
    """Keep the bytes the tar parser may have read beyond its last member."""

    def __init__(self, source):
        self.source = source
        self.offset = 0
        self.tail = b""

    def read(self, size):
        """Read sequentially and retain at least one record of read-ahead."""
        chunk = self.source.read(size)
        self.offset += len(chunk)
        self.tail = (self.tail + chunk)[-(tarfile.RECORDSIZE + 2 * tarfile.BLOCKSIZE):]
        return chunk

    def check_end(self, last_member_end):
        """Require two zero end blocks, followed only by optional zero padding."""
        padding_start = last_member_end - (self.offset - len(self.tail))
        if not 0 <= padding_start <= len(self.tail):
            raise SourceArchiveError("could not check the tar end blocks")
        padding = self.tail[padding_start:]
        length = len(padding)
        if any(padding):
            raise SourceArchiveError("archive has nonzero bytes at or after the tar end blocks")
        while padding := self.source.read(1 << 20):
            length += len(padding)
            if any(padding):
                raise SourceArchiveError("archive has nonzero bytes after the tar end blocks")
        if length < 2 * tarfile.BLOCKSIZE:
            raise SourceArchiveError("archive is missing tar end blocks")


def read_tar(uncompressed, profile_names, profile_digests, missing, tree_files, comparing, modes, checkout,
             downloaded_links):
    """Validate the tar payload and drain the decompressor through the physical end."""
    with tarfile.open(fileobj=uncompressed, mode="r|") as archive:
        members = set()
        links = set()
        has_file = False
        last_member_end = 0
        for member in archive:
            name = member.name
            last_member_end = member.offset_data + member.size + (-member.size % tarfile.BLOCKSIZE)
            if name in members or not safe_name(name):
                raise SourceArchiveError(f"archive holds an invalid or repeated path: {name}")
            members.add(name)
            refuse_excluded(name, profile_names)
            if member.isdir():
                continue
            git_file = tree_files.pop(name, None)
            downloaded_link = downloaded_links.pop(name, None)
            if comparing and git_file is None and downloaded_link is None and name not in missing:
                raise SourceArchiveError(f"archive holds a file outside the recorded trees: {name}")
            if member.issym():
                target = posixpath.normpath(posixpath.join(posixpath.dirname(name), member.linkname))
                if not safe_name(target):
                    raise SourceArchiveError(f"link leaves the source archive: {name}")
                refuse_excluded(target, profile_names)
                links.add(name)
                if comparing and downloaded_link is not None:
                    if git_file is not None or name in missing or downloaded_link != member.linkname:
                        raise SourceArchiveError(f"archive link differs from the download: {name}")
                elif comparing:
                    link = os.fsencode(member.linkname)
                    checksum = hashlib.sha1(f"blob {len(link)}\0".encode("ascii") + link).hexdigest()
                    if git_file is None or git_file.mode != "120000" or git_file.object_id != checksum or name in missing:
                        raise SourceArchiveError(f"archive link differs from Git: {name}")
                continue
            if downloaded_link is not None:
                raise SourceArchiveError(f"archive link differs from the download: {name}")
            if not member.isfile():
                raise SourceArchiveError(f"archive holds an unsupported member: {name}")
            if name in modes and modes[name] != member.mode:
                raise SourceArchiveError(f"archive executable mode differs from the build: {name}")
            has_file |= bool(member.size and name.startswith("src/"))
            with archive.extractfile(member) as contents:
                head = contents.read(max(map(len, PROFILE_HEADS)))
                verify_contents(name, member, head, contents, profile_digests, missing, git_file, checkout)
        uncompressed.check_end(last_member_end)
    if not has_file:
        raise SourceArchiveError("archive contains no nonempty source file")
    for name in members:
        if any(str(parent) in links for parent in PurePosixPath(name).parents):
            raise SourceArchiveError(f"archive holds a member below a link: {name}")


def verify_contents(name, member, head, contents, profiles, missing, git_file, checkout):
    """Check the file against Git and the build's digest, where recorded."""
    fixture_digest = PROFILE_FIXTURES.get(name)
    if fixture_digest is None and head.startswith(PROFILE_HEADS):
        raise SourceArchiveError(f"archive holds an optimization profile: {name}")
    build_digest = missing.pop(name, None)
    check_sha256 = fixture_digest is not None or build_digest is not None or member.size in profiles
    if git_file is None and not check_sha256:
        return
    sha1 = hashlib.sha1(f"blob {member.size}\0".encode("ascii")) if git_file else None
    sha256 = hashlib.sha256() if check_sha256 else None
    if sha1:
        sha1.update(head)
    if sha256:
        sha256.update(head)
    for block in iter(lambda: contents.read(1 << 20), b""):
        if sha1:
            sha1.update(block)
        if sha256:
            sha256.update(block)
    if sha256:
        checksum = sha256.hexdigest()
        if checksum in profiles.get(member.size, ()):
            raise SourceArchiveError(f"archive holds an optimization profile: {name}")
        if fixture_digest is not None and fixture_digest != checksum:
            raise SourceArchiveError(f"DXC fixture differs from its recorded SHA-256: {name}")
        if build_digest is not None and build_digest != checksum:
            raise SourceArchiveError(f"archive input differs from the build: {name}")
    if sha1:
        mode = f"{0o100000 | member.mode:06o}"
        if git_file.mode != mode:
            raise SourceArchiveError(f"archive source file differs from Git: {name}")
        if git_file.object_id != sha1.hexdigest():
            if build_digest is None or digest_file(checkout.get(git_file)) != build_digest:
                raise SourceArchiveError(f"archive source file differs from Git: {name}")


def archive_member(tar, name, size, mode, contents):
    """Write a regular file with the source's executable bit and no host data."""
    member = tarfile.TarInfo(name)
    member.size = size
    member.mode = mode
    tar.addfile(member, contents)


def archive_link(tar, name, target):
    """Write a symbolic link with no host data."""
    member = tarfile.TarInfo(name)
    member.type = tarfile.SYMTYPE
    member.linkname = target
    tar.addfile(member)


def add_file(tar, name, path):
    """Write a build record, script or captured source file to the archive."""
    with path.open("rb") as contents:
        stat = os.fstat(contents.fileno())
        archive_member(tar, name, stat.st_size, 0o755 if stat.st_mode & 0o111 else 0o644, contents)


def git_entries(src, trees):
    """List every admissible Git blob in each recorded tree."""
    repositories = {}
    names = set()
    for prefix, tree in sorted(trees.items()):
        root = src / prefix
        if not (root / ".git").exists():
            raise SourceArchiveError(f"checkout is missing the source repository {prefix}")
        members = {}
        for entry in filter(None, git(root, "ls-tree", "-r", "-z", tree).split("\0")):
            metadata, path = entry.split("\t", 1)
            mode, kind, object_id = metadata.split()
            name = (PurePosixPath("src") / prefix / path).as_posix()
            if kind != "blob" or "/third_party/unrar/" in f"/{name}/":
                continue
            if not safe_name(name) or name in names:
                raise SourceArchiveError(f"repeated or invalid tracked path: {name}")
            names.add(name)
            members[name] = GitBlob(mode, object_id, root, tree, path)
        repositories[root] = members
    return repositories


def write_build_blob(tar, name, blob, size, contents, build_digest, checkout):
    """Write the raw blob when it matches the build, or try Git's checkout bytes."""
    mode = int(blob.mode, 8) & 0o777
    with tempfile.SpooledTemporaryFile(max_size=1 << 20) as staged:
        digest = hashlib.sha256()
        remaining = size
        while remaining:
            block = contents.read(min(remaining, 1 << 20))
            if not block:
                raise SourceArchiveError(f"Git returned an incomplete blob for {name}")
            remaining -= len(block)
            digest.update(block)
            staged.write(block)
        if digest.hexdigest() == build_digest:
            staged.seek(0)
            archive_member(tar, name, size, mode, staged)
            return
    converted = checkout.get(blob)
    if digest_file(converted) != build_digest:
        raise SourceArchiveError(f"archive input differs from the build: {name}")
    with converted.open("rb") as contents:
        archive_member(tar, name, os.fstat(contents.fileno()).st_size, mode, contents)


def write_download(tar, directory, kept, digest, modes):
    """Write a downloaded dependency's files and links from the object the capture kept."""
    if digest_file(kept) != digest:
        raise SourceArchiveError(f"the kept object for {directory} differs from the one recorded")
    # The check after packing compares each member with what the builds recorded.
    for member, relative, contents in object_members(kept):
        name = f"src/{directory}/{relative}"
        if member.issym():
            archive_link(tar, name, member.linkname)
        elif contents is not None:
            archive_member(tar, name, member.size, modes.get(name, 0o644), contents)


def write_git_tree(tar, root, entries, expected, checkout):
    """Write the full Git tree, using the recorded bytes for build inputs."""
    with subprocess.Popen(["git", "cat-file", "--batch"], cwd=root, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as blobs:
        for name, blob in entries.items():
            blobs.stdin.write(f"{blob.object_id}\n".encode("ascii"))
            blobs.stdin.flush()
            header = blobs.stdout.readline().split()
            if len(header) != 3 or header[1] != b"blob":
                raise SourceArchiveError(f"Git could not read the source blob for {name}")
            size = int(header[2])
            if blob.mode == "120000":
                archive_link(tar, name, os.fsdecode(blobs.stdout.read(size)))
            elif name in expected:
                write_build_blob(tar, name, blob, size, blobs.stdout, expected[name], checkout)
            else:
                archive_member(tar, name, size, int(blob.mode, 8) & 0o777, blobs.stdout)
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


def require_mode(modes, name, mode):
    """Require a portable mode that every build using the path agrees on."""
    if mode not in (0o644, 0o755) or modes.setdefault(name, mode) != mode:
        raise SourceArchiveError(f"builds disagree on the executable mode for {name}")


def plan_downloads(folder, manifest, expected, modes, downloads, links):
    """Take each downloaded dependency whole, from the object its capture kept."""
    # Captures recorded before downloads were classified have none.
    for directory, download in manifest.get("downloads", {}).items():
        names = [*download["files"], *download["links"], download["archive"]]
        if not safe_name(directory) or not all(safe_name(name) and name.startswith(f"{directory}/") for name in names):
            raise SourceArchiveError(f"invalid download record: {directory}")
        if not re.fullmatch("[0-9a-f]{64}", download["sha256"]):
            raise SourceArchiveError(f"invalid download record: {directory}")
        kept = downloads.setdefault(directory, (folder / SOURCE_FILES / download["archive"], download["sha256"]))
        if kept[1] != download["sha256"]:
            raise SourceArchiveError(f"builds downloaded different objects for {directory}")
        for name, metadata in download["files"].items():
            entry = f"src/{name}"
            require_digest(expected, entry, metadata["sha256"])
            require_mode(modes, entry, metadata["mode"])
        for name, target in download["links"].items():
            if links.setdefault(f"src/{name}", target) != target:
                raise SourceArchiveError(f"builds expect different links for src/{name}")


def archive_plan(folders, build_tools=REPOSITORY):
    """Name the Git trees, added files and checksums needed by the builds."""
    trees, additions, expected, modes, platforms = {}, {}, {}, {}, set()
    downloads, links = {}, {}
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
        for name, metadata in manifest["buildTools"].items():
            if not safe_name(name) or not (
                name.startswith(("browser/", "packages/engine/personas/")) or name == "infra/ci-runner/browser-inputs.sh"
            ):
                raise SourceArchiveError(f"invalid build tool path: {name}")
            additions[name] = build_tools / name
            require_digest(expected, name, metadata["sha256"])
            require_mode(modes, name, metadata["mode"])
        plan_downloads(folder, manifest, expected, modes, downloads, links)
        for name in (MANIFEST, BUILD_RECORD, "args.gn"):
            entry = f"{platform}/{name}"
            additions[entry] = folder / name
            digest = hashlib.sha256(manifest["args"].encode("utf-8")).hexdigest() if name == "args.gn" else digest_file(folder / name)
            require_digest(expected, entry, digest)
    if "browser/tools/license_inventory.py" in expected:
        # The release policy can be reviewed after compilation. Package the
        # checkout's current lists with its tools without pinning them at build time.
        for target in sorted(platforms):
            platform = {"linux": "linux-x64", "mac": "darwin-arm64", "win": "win-x64"}[target]
            name = f"browser/license-inventory/{platform}.json"
            file = build_tools / name
            additions[name] = file
            require_digest(expected, name, digest_file(file))
    expected["REBUILDING.md"] = hashlib.sha256(REBUILDING.encode("utf-8")).hexdigest()
    return ArchivePlan(trees, additions, expected, modes, downloads, links)


def pack_archive(path, src, folders, build_tools):
    """Write the archive, compare it with the builds, then publish it."""
    if path.exists() or path.is_symlink():
        raise SourceArchiveError(f"archive already exists: {path}")
    plan = archive_plan(folders, build_tools)
    repositories = git_entries(src, plan.trees)
    tracked = {name: entry for entries in repositories.values() for name, entry in entries.items()}
    with tempfile.TemporaryDirectory(dir=path.parent) as directory, ExitStack() as cleanup:
        checkout = CheckoutFiles(cleanup)
        staged = Path(directory) / "source.tar.xz"
        with staged.open("xb") as destination:
            with subprocess.Popen(["xz", "-T8", "-9", "-c"], stdin=subprocess.PIPE, stdout=destination) as compressor:
                with tarfile.open(fileobj=compressor.stdin, mode="w|", format=tarfile.PAX_FORMAT) as tar:
                    for root, entries in repositories.items():
                        write_git_tree(tar, root, entries, plan.expected, checkout)
                    for directory, (kept, digest) in sorted(plan.downloads.items()):
                        write_download(tar, directory, kept, digest, plan.modes)
                    for name, file in sorted(plan.additions.items()):
                        add_file(tar, name, file)
                    guide = REBUILDING.encode("utf-8")
                    archive_member(tar, "REBUILDING.md", len(guide), 0o644, io.BytesIO(guide))
                compressor.stdin.close()
                if compressor.wait():
                    raise SourceArchiveError("xz could not compress the source archive")
        check_archive(staged, plan.expected, tracked, plan.modes, checkout, plan.links)
        os.link(staged, path)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    check = commands.add_parser("check", help="check one source archive")
    check.add_argument("archive", type=Path)
    check.add_argument("--src", type=Path)
    check.add_argument("--build", type=Path, action="append")
    check.add_argument("--record", nargs=2, action="append", default=[], metavar=("SYSTEM", "SHA256"),
                       help="require the given build record in the archive")
    pack = commands.add_parser("pack", help="pack the source of recorded builds")
    pack.add_argument("archive", type=Path)
    pack.add_argument("src", type=Path)
    pack.add_argument("--build", type=Path, action="append", required=True)
    pack.add_argument("--build-tools", type=Path, default=REPOSITORY,
                      help="Xrio checkout that supplied the recorded build tools (default: this checkout)")
    prepare = commands.add_parser("prepare", help="snapshot generated source before compiling")
    prepare.add_argument("src", type=Path)
    prepare.add_argument("out", type=Path)
    record = commands.add_parser("record", help="record a completed build's source inputs")
    record.add_argument("src", type=Path)
    record.add_argument("out", type=Path)
    record.add_argument("chrome_build", type=Path)
    record.add_argument("system", choices=("linux", "mac", "win"))
    record.add_argument("targets", nargs="*", default=["chrome"])
    args = parser.parse_args()
    try:
        if args.command == "check":
            if bool(args.build) != bool(args.src):
                raise SourceArchiveError("--src and --build are required together")
            expected, tracked, modes, links = {}, None, {}, {}
            if args.build:
                plan = archive_plan(args.build)
                expected, modes, links = plan.expected, plan.modes, plan.links
                repositories = git_entries(args.src, plan.trees)
                tracked = {name: entry for entries in repositories.values() for name, entry in entries.items()}
            for system, digest in args.record:
                if system not in ("linux", "mac", "win") or not re.fullmatch("[0-9a-f]{64}", digest):
                    raise SourceArchiveError("--record requires linux, mac or win and a SHA-256 digest")
                require_digest(expected, f"platforms/{system}/{BUILD_RECORD}", digest)
            check_archive(args.archive, expected, tracked, modes, links=links)
        elif args.command == "pack":
            pack_archive(args.archive, args.src, args.build, args.build_tools)
        elif args.command == "prepare":
            prepare_source_manifest(args.src, args.out)
        else:
            record_source_manifest(args.src, args.out, args.chrome_build, args.system, args.targets)
    except (OSError, ValueError, KeyError, EOFError, subprocess.CalledProcessError, tarfile.TarError) as error:
        parser.exit(1, f"source-archive: {error}\n")


if __name__ == "__main__":
    main()
