# SPDX-License-Identifier: AGPL-3.0-only

"""Capture the source paths and tool inputs known to GN and Siso.

The archive includes tracked files in each compiled repository, and every
file of DevTools' npm packages, which its DEPS fetches from Cloud Storage. This is the
only coverage for action inputs absent from the graph, dependency log,
filegroups and explicit command arguments. The recorder uses no syscall trace.
"""

import ast
from base64 import urlsafe_b64decode
from collections import defaultdict
import hashlib
import json
import os
from pathlib import Path
import posixpath
import re
import shlex
import shutil
import subprocess
import tarfile
import tempfile
from zipfile import BadZipFile, ZipFile


MANIFEST = "xrio-source-manifest.json"
SOURCE_FILES = "xrio-source-files"
SOURCE_BEFORE = "xrio-source-before.json"
BUILD_RECORD = "XRIO_CHROME_BUILD.txt"
REPOSITORY = Path(__file__).resolve().parents[2]
PROFILE_LIST = REPOSITORY / "browser" / "optimization_profiles.txt"
ANGLE_METAL_CACHE = "ui/gl/resources/angle-metal/gpu_shader_cache.bin"
ANGLE_METAL_PACKAGE = "chromium/gpu/angle-metal-shader-libraries"
COPIED_INPUTS = frozenset((
    "build/config/gclient_args.gni",
    "build/util/LASTCHANGE",
    "build/util/LASTCHANGE.committime",
    "build/util/MINIBRANCH",
    "components/variations/test_data/cipd/BUILD.gn",
    "gpu/config/gpu_lists_version.h",
    "gpu/webgpu/DAWN_VERSION",
    "gpu/webgpu/dawn_commit_hash.h",
    "skia/ext/skia_commit_hash.h",
))
COPIED_DIRECTORIES = ("xrio/", "third_party/rust-toolchain/lib/rustlib/src/rust/library/")
# Directories gclient extracts from a Cloud Storage object, by the repository
# whose DEPS pins it and the key there. DevTools' npm packages were tracked
# until Chromium 159. The archive takes the whole extraction, as it takes a
# tracked directory, so that the source stays complete without the bucket.
DOWNLOADED_DIRECTORIES = {
    "third_party/devtools-frontend/src/node_modules": ("third_party/devtools-frontend/src", "node_modules"),
}


class SourceArchiveError(ValueError):
    """The archive or the evidence for it cannot be accepted."""


def digest_file(path):
    """Hash the bytes without holding the entire file in memory."""
    digest = hashlib.sha256()
    with path.open("rb") as contents:
        for block in iter(lambda: contents.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def executable_mode(path):
    """Return the portable archive mode while preserving executability."""
    return 0o755 if path.stat().st_mode & 0o111 else 0o644


def pinned_profiles():
    """Read Chromium and V8's profile names and size-indexed SHA-256 pins."""
    names = set()
    digests = defaultdict(set)
    for line in PROFILE_LIST.read_text(encoding="utf-8").splitlines():
        if not line or line.startswith(("#", "version ")):
            continue
        fields = line.split()
        if len(fields) != 4 or not re.fullmatch(r"[0-9]+", fields[2]) or not re.fullmatch(r"[0-9a-f]{64}", fields[3]):
            raise SourceArchiveError(f"invalid optimization profile pin: {line}")
        _, name, size, digest = fields
        names.add(name.lower())
        digests[int(size)].add(digest)
    if not names:
        raise SourceArchiveError("no profiles are pinned")
    return names, digests


def command_output(command, cwd):
    """Run a build-tool query, requiring a successful result."""
    return subprocess.check_output(command, cwd=cwd, text=True, encoding="utf-8", errors="surrogateescape")


def git(src, *arguments):
    """Read repository information without refreshing the index."""
    return command_output(["git", "--no-optional-locks", *arguments], src)


SHELL_WORD = re.compile(
    r"""(?:\\[^\n]|'[^']*'|"(?:\\.|[^"\\])*"|[^\s\\'";&|<>()]+)+"""
)
PATH_START = re.compile(r"(?:(?<=^)|(?<=[=,@])|(?<=-I)|(?<=-L))(?:\.\.?/|/)")


def explicit_paths(command):
    """Find absolute and output-relative paths spelled out by a command."""
    # Scanning only path arguments avoids tokenizing long response contents
    # full of generated object paths, which are already in the graph.
    for match in SHELL_WORD.finditer(command):
        word = match[0]
        if "/" not in word:
            continue
        if any(character in word for character in ("'", '"', "\\")):
            word = shlex.split(word)[0]
        if start := PATH_START.search(word):
            yield word[start.start():]


def recorded_dependencies(src, out, siso, targets):
    """Read Siso's compiler and action dependency records for the given outputs."""
    with subprocess.Popen(
        [str(siso), "query", "deps", "-C", str(out.relative_to(src)), "-raw", "-format", "json"],
        cwd=src, stdout=subprocess.PIPE, text=True,
    ) as process:
        for line in process.stdout:
            record = json.loads(line)
            if record["target"] in targets:
                yield record["target"], record["deps"]
        if process.wait():
            raise SourceArchiveError("Siso could not read its dependency log")


def build_paths(src, out, siso, targets):
    """Read declared inputs, discovered dependencies, filegroups and commands."""
    prefix = [str(siso), "query"]
    build = ["-C", str(out.relative_to(src))]
    static = set(command_output(prefix + ["inputs", *build, *targets], src).splitlines())
    if not static:
        raise SourceArchiveError("Siso lists no inputs")
    named = {out / path for path in static}
    for target, dependencies in recorded_dependencies(src, out, siso, static):
        named.update(out / path for path in dependencies)

    depfile = (out / "build.ninja.d").read_text(encoding="utf-8")
    target, separator, dependencies = depfile.partition(":")
    if target != "build.ninja.stamp" or not separator or not dependencies.strip():
        raise SourceArchiveError("GN regeneration dependencies are missing")
    named.update(out / path for path in shlex.split(dependencies.replace("\\\n", "")))
    groups = json.loads((out / ".siso_filegroups").read_text(encoding="utf-8"))["filegroups"]
    for files in groups.values():
        # Siso uses null for an empty filegroup, including the Rust toolchain group on macOS.
        if files is None:
            continue
        for name in files:
            path = src / name
            # Toolchain filegroups list aliases for other architectures whose libraries
            # are absent. A path already named by the build graph still has to resolve.
            if not (path.is_symlink() and not path.exists()):
                named.add(path)
    command_paths = set()
    with subprocess.Popen(
        prefix + ["commands", *build, *targets], cwd=src, stdout=subprocess.PIPE,
        text=True, encoding="utf-8", errors="surrogateescape",
    ) as process:
        for line in process.stdout:
            command_paths.update(explicit_paths(line))
        if process.wait():
            raise SourceArchiveError("Siso could not list its build commands")
    named.update(out / path for path in command_paths if (out / path).is_file())
    named.add(siso)
    # GN runs before Siso and is absent from some generated command lists.
    named.update(path for path in (src / "buildtools").glob("*/gn") if path.is_file())
    return named


def tracked_repositories(src, paths):
    """Return the commits and tracked paths of the repositories the build touched."""
    roots = {src}
    for path in paths:
        if not path.is_relative_to(src):
            continue
        for parent in path.parents:
            if parent in roots:
                break
            if (parent / ".git").exists():
                roots.add(parent)
                break
    revisions = {}
    tracked = set()
    for root in sorted(roots):
        prefix = root.relative_to(src)
        revision = git(root, "rev-parse", "HEAD").strip()
        revisions[prefix.as_posix()] = revision
        for member in git(root, "ls-tree", "-r", "-z", revision).split("\0"):
            metadata, _, path = member.partition("\t")
            if metadata.startswith(("100644 ", "100755 ", "120000 ")):
                tracked.add((prefix / path).as_posix())
    return revisions, tracked


# These are downloads used as build tools. Rust library source is handled
# separately because the build compiles those files into the shipped binary.
TOOL_ORIGINS = {
    "third_party/llvm-build/": ("Clang", "tools/clang/scripts/update.py"),
    "third_party/llvm-libclang/": ("libclang", "DEPS and tools/clang/scripts/update.py"),
    "third_party/rust-toolchain/": ("Rust", "tools/rust/update_rust.py"),
    "third_party/cpython3/": ("Python", "DEPS: third_party/cpython3"),
    "third_party/node/": ("Node", "DEPS: third_party/node"),
    "third_party/typescript/": ("TypeScript", "DEPS: third_party/typescript"),
    "third_party/siso/cipd/": ("Siso", "DEPS: third_party/siso/cipd"),
    "third_party/gperf/cipd/": ("gperf", "DEPS: third_party/gperf/cipd"),
    "third_party/devtools-frontend/src/third_party/esbuild/": (
        "esbuild", "third_party/devtools-frontend/src/DEPS"
    ),
    "buildtools/linux64-format/": ("clang-format", "DEPS: buildtools/linux64-format"),
    "buildtools/mac-format/": ("clang-format", "DEPS: buildtools/mac-format"),
    "buildtools/linux64/": ("GN", "DEPS: buildtools/linux64"),
    "buildtools/mac/": ("GN", "DEPS: buildtools/mac"),
}


def tool_origin(path):
    """Return the named class and fetch recipe for an untracked tool input."""
    if path == "tools/clang/dsymutil/bin/dsymutil":
        return "dsymutil", "DEPS: dsymutil_mac_arm64 and dsymutil_mac_x64 hooks"
    if match := re.match(r"build/linux/(debian_[^/]+-sysroot)/", path):
        return match[1], "build/linux/sysroot_scripts/sysroots.json"
    windows = {
        "build/win_toolchain.json": ("Windows toolchain", "Chromium's Windows cross-compilation guide"),
        "build/ciopfs": ("ciopfs", "DEPS: ciopfs_linux hook and build/ciopfs.sha1"),
        "build/toolchain/win/rc/linux64/rc": ("Windows resource compiler", "DEPS: Windows rc hook"),
    }
    if path in windows:
        return windows[path]
    return next((origin for prefix, origin in TOOL_ORIGINS.items() if path.startswith(prefix)), None)


def tool_version(name, src, siso, name_paths):
    """Give an installed version where the tool exposes one, otherwise its pinned recipe."""
    if name == "Siso":
        return command_output([str(siso), "version", "-online=false"], src).splitlines()[0]
    version_file = {
        "Clang": "third_party/llvm-build/Release+Asserts/cr_build_revision",
        "Rust": "third_party/rust-toolchain/VERSION",
    }.get(name)
    if version_file:
        return (src / version_file).read_text(encoding="utf-8").splitlines()[0]
    if name.endswith("-sysroot"):
        versions = json.loads((src / "build/linux/sysroot_scripts/sysroots.json").read_text(encoding="utf-8"))
        return next(version for version in versions.values() if version["SysrootDir"] == name)
    executables = {"Python": "python3", "Node": "node", "GN": "gn", "gperf": "gperf", "esbuild": "esbuild",
                   "dsymutil": "dsymutil"}
    executable = next((path for path in sorted(name_paths) if Path(path).name == executables.get(name)), None)
    if executable:
        lines = command_output([str(src / executable), "--version"], src).splitlines()
        if name == "dsymutil":
            return next(line.strip() for line in lines if line.strip().startswith("LLVM version "))
        return lines[0]
    if name == "TypeScript":
        package = next((path for path in sorted(name_paths) if path.endswith("/src/package.json")), None)
        if package:
            return json.loads((src / package).read_text(encoding="utf-8"))["version"]
    if name in ("ciopfs", "Windows resource compiler"):
        return {"pinnedSha1": (src / (next(iter(name_paths)) + ".sha1")).read_text(encoding="utf-8").strip()}
    return {"chromiumDepsSha256": digest_file(src / "DEPS")}


def build_tool_files(copied):
    """The Xrio inputs and scripts used to rebuild, relative to the repository."""
    inventory = "browser/source-archive-files.txt"
    paths = (REPOSITORY / inventory).read_text(encoding="utf-8").splitlines()
    files = {inventory, *(name for name in paths if name and not name.startswith("#"))}
    # Import and export use a series at the root and one in every patched
    # dependency's directory. A newly exported patch belongs to the archive
    # as soon as it belongs to a series.
    patches = REPOSITORY / "browser/patches"
    for series in patches.rglob("series"):
        files.add(series.relative_to(REPOSITORY).as_posix())
        for name in series.read_text(encoding="utf-8").splitlines():
            if not name.strip() or name.lstrip().startswith("#"):
                continue
            if Path(name).name != name or name in (".", ".."):
                raise SourceArchiveError(f"invalid patch name in {series.name}: {name}")
            files.add((series.parent / name).relative_to(REPOSITORY).as_posix())
    files.update(f"browser/{name}" for name in copied if name.startswith("xrio/"))
    result = {}
    for name in sorted(files):
        path = REPOSITORY / name
        digest = digest_file(path)
        if name.startswith("browser/xrio/") and (compiled := copied.get(name.removeprefix("browser/"))):
            if compiled != digest:
                raise SourceArchiveError(f"Xrio source differs from the repository copy: {name}")
        result[name] = {"sha256": digest, "mode": executable_mode(path)}
    return result


def builder_profile_path(args):
    """Find an explicit phase-two profile trained in a Chromium output directory."""
    settings = dict(re.findall(
        r'(?m)^[ \t]*(chrome_pgo_phase|pgo_data_path)[ \t]*=[ \t]*("[^"\n]*"|[0-9]+)[ \t]*(?:#.*)?$',
        args,
    ))
    if settings.get("chrome_pgo_phase") != "2":
        return None
    value = settings.get("pgo_data_path", "").strip('"')
    if not value.startswith("//out/"):
        return None
    name = value[2:]
    path = Path(name)
    if path.as_posix() != name or ".." in path.parts or len(path.parts) < 3 or path.suffix != ".profdata":
        raise SourceArchiveError(f"invalid builder profile path: {value}")
    return path


def prepare_source_manifest(src, out):
    """Snapshot source outside Git before any compile action can read it."""
    files = {path for name in COPIED_INPUTS if (path := src / name).is_file()}
    for directory in COPIED_DIRECTORIES:
        files.update(path for path in (src / directory).rglob("*") if path.is_file())
    digests = {path.relative_to(src).as_posix(): digest_file(path) for path in sorted(files)}
    tool_modes = {name: metadata["mode"] for name, metadata in build_tool_files({}).items()}
    for name in digests:
        if name.startswith("xrio/"):
            tool_modes[f"browser/{name}"] = executable_mode(REPOSITORY / "browser" / name)
    args = (out / "args.gn").read_bytes()
    before = {"args": hashlib.sha256(args).hexdigest(), "files": digests, "toolModes": tool_modes}
    if profile := builder_profile_path(args.decode("utf-8")):
        before["builderProfile"] = digest_file(src / profile)
    (out / SOURCE_BEFORE).write_text(json.dumps(before, sort_keys=True) + "\n", encoding="utf-8")


def require_build_revisions(record, revisions):
    """Match the root and every named patched dependency to the binary record."""
    expected = {}
    for line in record.read_text(encoding="utf-8").splitlines():
        if line.startswith("source "):
            expected["."] = line.split()[1]
        elif line.startswith("dependency "):
            _, prefix, revision = line.split()
            expected[prefix] = revision
    if "." not in expected:
        raise SourceArchiveError("the Chrome build record has no source revision")
    for prefix, revision in expected.items():
        if revisions.get(prefix) != revision:
            raise SourceArchiveError(f"the Chrome build record names another source revision for {prefix}")


def siso_source_digests(src, out, siso):
    """Read the content digests Siso calculated while evaluating its build."""
    state = json.loads(command_output([str(siso), "fs", "export", "-C", str(out.relative_to(src))], src))
    return {Path(entry["name"]): digest for entry in state["entries"] if (digest := entry.get("digest", {}).get("hash"))}


def external_tools(src, system):
    """Describe the installed platform SDK and toolchain without recording host paths."""
    if system == "mac":
        developer = command_output(["xcode-select", "-p"], src).strip()
        if selected := os.environ.get("DEVELOPER_DIR"):
            developer = selected
        root = Path(developer).resolve(strict=True)
        if root.suffix == ".app":
            root /= "Contents/Developer"
        sdk = command_output(["xcrun", "--sdk", "macosx", "--show-sdk-path"], src).strip()
        version = {
            "Xcode": command_output(["xcodebuild", "-version"], src).splitlines(),
            "SDK": command_output(["xcrun", "--sdk", "macosx", "--show-sdk-version"], src).strip(),
        }
        mac_version = {
            "macOS": command_output(["sw_vers", "-productVersion"], src).strip(),
            "build": command_output(["sw_vers", "-buildVersion"], src).strip(),
        }
        return [(Path(sdk).resolve(strict=True), "macOS SDK", "Xcode", version),
                (root, "Xcode", "Apple's Xcode distribution", version),
                (Path("/bin/cp").resolve(strict=True), "macOS cp", "macOS system executable", mac_version)]
    if system == "win":
        configuration = json.loads((src / "build/win_toolchain.json").read_text(encoding="utf-8"))
        root = Path(configuration["path"]).resolve(strict=True)
        sdk = Path(configuration["win_sdk"]).resolve(strict=True)
        versions = {
            "Visual Studio": configuration["version"],
            "Windows SDK": sorted(path.name for path in (sdk / "Include").iterdir() if path.is_dir()),
            "MSVC": sorted(path.name for path in (root / "VC/Tools/MSVC").iterdir() if path.is_dir()),
            "Chromium toolchain ID": root.name,
        }
        return [(root, "Windows toolchain", "Chromium's Windows cross-compilation guide", versions)]
    return []


def is_cipd_instance_id(version):
    """Distinguish immutable CIPD instance IDs from refs and tags."""
    if not isinstance(version, str):
        return False
    # CIPD uses hex for legacy SHA-1 and base64url for SHA-256 followed by
    # the hash algorithm byte (2 for SHA-256).
    if re.fullmatch(r"[0-9a-f]{40}", version):
        return True
    return bool(re.fullmatch(r"[A-Za-z0-9_-]{44}", version)) and urlsafe_b64decode(version)[-1] == 2


def deps_entries(text, dependency):
    """Read each literal entry for a dependency in a DEPS file's deps dictionary."""
    parsed = ast.parse(text)
    for statement in parsed.body:
        if not (isinstance(statement, ast.Assign) and isinstance(statement.value, ast.Dict)
                and any(isinstance(name, ast.Name) and name.id == "deps" for name in statement.targets)):
            continue
        for key, entry in zip(statement.value.keys, statement.value.values):
            if isinstance(key, ast.Constant) and key.value == dependency:
                yield ast.literal_eval(entry)


def angle_metal_dependency(src, digest):
    """Read the pinned package for the binary cache copied into the macOS app."""
    dependency = "src/" + str(Path(ANGLE_METAL_CACHE).parent)
    for entry in deps_entries((src / "DEPS").read_text(encoding="utf-8"), dependency):
        for package in entry.get("packages", ()):
            pin = package.get("version")
            if package.get("package") == ANGLE_METAL_PACKAGE and is_cipd_instance_id(pin):
                return {"package": ANGLE_METAL_PACKAGE, "pin": pin, "sha256": digest}
    raise SourceArchiveError("DEPS does not pin the macOS ANGLE shader cache")


def verify_angle_metal_cache(src, dependency):
    """Check the recorded shader bytes against the CIPD package a rebuilder fetches."""
    member = Path(ANGLE_METAL_CACHE).name
    with tempfile.TemporaryDirectory() as directory:
        package = Path(directory) / "shader.cipd"
        try:
            command_output(["cipd", "pkg-fetch", dependency["package"], "-version", dependency["pin"],
                            "-out", str(package)], src)
        except (OSError, subprocess.CalledProcessError) as error:
            raise SourceArchiveError("could not fetch the pinned macOS ANGLE shader package") from error
        try:
            with ZipFile(package) as archive:
                digest = hashlib.sha256(archive.read(member)).hexdigest()
        except KeyError as error:
            raise SourceArchiveError(f"pinned CIPD instance does not contain {member}") from error
        except BadZipFile as error:
            raise SourceArchiveError("pinned macOS ANGLE shader package is not a valid ZIP archive") from error
    if digest != dependency["sha256"]:
        raise SourceArchiveError("macOS ANGLE shader cache differs from the pinned CIPD instance")


def downloaded_directory(name):
    """Return the downloaded directory that holds a source path, if any."""
    return next((directory for directory in DOWNLOADED_DIRECTORIES if name.startswith(f"{directory}/")), None)


def cloud_storage_pin(text, dependency):
    """Read the one Cloud Storage object a DEPS file pins for a dependency."""
    entries = [entry for entry in deps_entries(text, dependency)
               if isinstance(entry, dict) and entry.get("dep_type") == "gcs"]
    objects = entries[0].get("objects") if len(entries) == 1 else None
    pinned = objects[0] if isinstance(objects, list) and len(objects) == 1 and isinstance(objects[0], dict) else {}
    output = pinned.get("output_file")
    if not (isinstance(pinned.get("sha256sum"), str) and re.fullmatch(r"[0-9a-f]{64}", pinned["sha256sum"])
            and isinstance(pinned.get("object_name"), str) and pinned["object_name"]
            and isinstance(output, str) and re.fullmatch(r"[^/\\]+", output) and output not in (".", "..")):
        raise SourceArchiveError(f"DEPS does not pin one Cloud Storage object for {dependency}")
    return {"bucket": entries[0].get("bucket"), "object": pinned["object_name"],
            "sha256": pinned["sha256sum"], "archive": output}


def object_members(path):
    """Read a Cloud Storage object's members by the paths gclient extracts them to."""
    with tarfile.open(path, "r|*") as archive:
        for member in archive:
            relative = member.name
            while relative.startswith("./") and len(relative) > 2:
                relative = relative[2:]
            if not member.isdir() and (relative.startswith("/") or "\\" in relative
                                       or posixpath.normpath(relative) != relative or ".." in relative.split("/")):
                raise SourceArchiveError(f"{path.name} holds an invalid path: {member.name}")
            if not (member.isdir() or member.issym() or member.isfile()):
                raise SourceArchiveError(f"{path.name} holds an unsupported member: {member.name}")
            yield member, relative, archive.extractfile(member) if member.isfile() else None


def downloaded_dependency(src, directory, revisions):
    """Check a Cloud Storage extraction against its pinned object and gclient's list of it."""
    repository, key = DOWNLOADED_DIRECTORIES[directory]
    if repository not in revisions:
        raise SourceArchiveError(f"no recorded revision of {repository} pins {directory}")
    # The pin comes from the recorded tree, whose DEPS is the one the archive holds.
    pin = cloud_storage_pin(git(src / repository, "show", f"{revisions[repository]}:DEPS"), key)
    root = src / directory
    output = pin["archive"]
    # gclient keeps the object it verified beside what it extracted.
    if digest_file(root / output) != pin["sha256"]:
        raise SourceArchiveError(f"{directory}/{output} differs from the object {repository}/DEPS pins")
    # gclient lists what it extracted in a file named after the object, beside
    # its other records of the download.
    prefix = "." + re.sub(r"[/\\.]", "_", pin["object"])
    marker = f"{prefix}_content_names"
    records = {output, marker, f"{prefix}_hash", f"{prefix}_is_first_class_gcs"}
    listed = json.loads((root / marker).read_text(encoding="utf-8"))
    names, files, links = [], {}, {}
    for member, relative, contents in object_members(root / output):
        names.append(member.name)
        path = root / relative
        name = f"{directory}/{relative}"
        if member.issym():
            if not path.is_symlink() or os.readlink(path) != member.linkname:
                raise SourceArchiveError(f"downloaded link differs from its object: {name}")
            links[name] = member.linkname
        elif contents is not None:
            digest = hashlib.sha256()
            for block in iter(lambda: contents.read(1 << 20), b""):
                digest.update(block)
            mode = 0o755 if member.mode & 0o111 else 0o644
            if path.is_symlink() or not path.is_file() or digest_file(path) != digest.hexdigest() \
                    or executable_mode(path) != mode:
                raise SourceArchiveError(f"downloaded file differs from its object: {name}")
            files[name] = {"sha256": digest.hexdigest(), "mode": mode}
    if names != listed:
        raise SourceArchiveError(f"{directory}/{marker} does not list the object's contents")
    # A file added after the download would build without being archived.
    for parent, folders, leaves in os.walk(root):
        for leaf in [*leaves, *(folder for folder in folders if (Path(parent) / folder).is_symlink())]:
            name = (Path(parent) / leaf).relative_to(src).as_posix()
            if name not in files and name not in links and (parent != str(root) or leaf not in records):
                raise SourceArchiveError(f"{directory} holds a file its object does not list: {name}")
    # The capture keeps the object, so a later sync of the checkout cannot change what is packed.
    return {"from": f"{repository}/DEPS", **pin, "archive": f"{directory}/{output}", "files": files, "links": links}


def source_manifest(src, out, record, system, targets):
    """Record the known inputs from a finished build against its binary record."""
    siso = src / "third_party/siso/cipd/siso"
    before = json.loads((out / SOURCE_BEFORE).read_text(encoding="utf-8"))
    args = (out / "args.gn").read_bytes()
    if hashlib.sha256(args).hexdigest() != before["args"]:
        raise SourceArchiveError("GN arguments changed since before generation")
    builder_profile = builder_profile_path(args.decode("utf-8"))
    paths = build_paths(src, out, siso, targets)
    if system == "win":
        paths.update(src / name for name in ("build/ciopfs", "build/toolchain/win/rc/linux64/rc"))
    files, external = set(), defaultdict(dict)
    platform_tools = external_tools(src, system)
    for path in paths:
        path = Path(os.path.abspath(path))
        sdk_alias = system == "mac" and path.is_relative_to(out / "sdk/xcode_links")
        if (path.is_relative_to(out) and not sdk_alias and path != src / (builder_profile or ".")) or path.is_dir():
            continue
        path = path.resolve(strict=True)
        if path.is_relative_to(src):
            files.add(path)
            continue
        for root, tool, _, _ in platform_tools:
            if path.is_relative_to(root):
                name = path.name if path == root else path.relative_to(root).as_posix()
                external[tool][name] = digest_file(path)
                break
        else:
            raise SourceArchiveError(f"build input is outside the source tree: {path}")
    revisions, tracked = tracked_repositories(src, files)
    require_build_revisions(record, revisions)
    build_digests = siso_source_digests(src, out, siso)
    profile_names, profile_digests = pinned_profiles()
    archived, copied, profiles, builder_profiles, fetched, downloads = {}, {}, {}, {}, {}, {}
    tools, origins, unknown = defaultdict(dict), {}, []
    matched_siso = 0
    for path in sorted(files):
        name = path.relative_to(src).as_posix()
        if name == "third_party/unrar" or name.startswith("third_party/unrar/"):
            raise SourceArchiveError(f"Chrome has an UnRAR input: {name}")
        digest = digest_file(path)
        if path in build_digests:
            if digest != build_digests[path]:
                raise SourceArchiveError(f"source input differs from Siso's build digest: {name}")
            matched_siso += 1
        if builder_profile is not None and path == src / builder_profile:
            if digest in profile_digests.get(path.stat().st_size, ()) or path.name.lower() in profile_names:
                raise SourceArchiveError(f"builder profile matches a downloaded optimization profile: {name}")
            if before.get("builderProfile") != digest:
                raise SourceArchiveError(f"builder profile changed since before generation: {name}")
            builder_profiles[name] = digest
        elif path.name.lower() in profile_names:
            if digest not in profile_digests.get(path.stat().st_size, ()):
                raise SourceArchiveError(f"optimization profile has different bytes: {name}")
            profiles[name] = digest
        elif system == "mac" and name == ANGLE_METAL_CACHE:
            dependency = angle_metal_dependency(src, digest)
            verify_angle_metal_cache(src, dependency)
            fetched[name] = dependency
        elif name in tracked:
            archived[name] = digest
        elif directory := downloaded_directory(name):
            if directory not in downloads:
                downloads[directory] = downloaded_dependency(src, directory, revisions)
            if downloads[directory]["files"].get(name, {}).get("sha256") != digest:
                raise SourceArchiveError(f"build input is not in the object {directory} was extracted from: {name}")
            archived[name] = digest
        elif name.startswith(COPIED_DIRECTORIES) or name in COPIED_INPUTS:
            if before["files"].get(name) != digest:
                raise SourceArchiveError(f"source input changed since the build started: {name}")
            archived[name] = digest
            copied[name] = digest
        elif origin := tool_origin(name):
            tool, locator = origin
            origins[tool] = locator
            tools[tool][name] = digest
        else:
            unknown.append(name)
    if builder_profile is not None and not builder_profiles:
        raise SourceArchiveError(f"builder profile is absent from the recorded build inputs: {builder_profile}")
    if unknown:
        raise SourceArchiveError("unclassified build inputs:\n" + "\n".join(unknown))
    build_tools = build_tool_files(copied)
    for name, metadata in build_tools.items():
        if before["toolModes"].get(name) != metadata["mode"]:
            raise SourceArchiveError(f"build tool mode changed since before generation: {name}")
    tool_records = {
        tool: {"from": origins[tool], "version": tool_version(tool, src, siso, paths), "files": paths}
        for tool, paths in sorted(tools.items())
        if tool not in external
    }
    for _, tool, locator, version in platform_tools:
        tool_records[tool] = {"from": locator, "version": version, "files": external[tool] | tools[tool]}
    return {
        "target": system,
        "chromeBuild": digest_file(record),
        "args": args.decode("utf-8"),
        "matchedSisoDigests": matched_siso,
        "buildTools": build_tools,
        "repositories": revisions,
        "trees": {
            name: git(src / name, "rev-parse", f"{revision}^{{tree}}").strip()
            for name, revision in revisions.items()
        },
        "files": archived,
        "copied": copied,
        "fetched": fetched,
        "downloads": downloads,
        "profiles": profiles,
        "builderProfiles": builder_profiles,
        "tools": tool_records,
    }


def record_source_manifest(src, out, record, system, targets):
    """Publish the manifest only after all evidence has been read and checked."""
    src, out = src.resolve(strict=True), out.resolve(strict=True)
    result = source_manifest(src, out, record, system, targets)
    with tempfile.TemporaryDirectory(dir=out) as temporary:
        staging = Path(temporary)
        copies = staging / SOURCE_FILES
        copies.mkdir()
        for name, digest in result["copied"].items():
            destination = copies / name
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy(src / name, destination)
            if digest_file(destination) != digest:
                raise SourceArchiveError(f"source input changed while it was recorded: {name}")
        for download in result["downloads"].values():
            destination = copies / download["archive"]
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy(src / download["archive"], destination)
            if digest_file(destination) != download["sha256"]:
                raise SourceArchiveError(f"downloaded object changed while it was recorded: {download['archive']}")
        with (staging / MANIFEST).open("w", encoding="utf-8") as file:
            json.dump(result, file, sort_keys=True, indent=2)
            file.write("\n")
        copies.rename(out / SOURCE_FILES)
        (staging / MANIFEST).replace(out / MANIFEST)
