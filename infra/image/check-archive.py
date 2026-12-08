# SPDX-License-Identifier: AGPL-3.0-only
"""Check an archive of the xrio image, as `docker save` writes it, against
the release it is to be: the commit of the release's tag and the release's
version. It reads the archive's files alone, without Docker and without
running anything of the image, so that it can run where no Docker daemon
is, and before anything else is done with the archive.

    check-archive.py [--unpinned | --release-list <list>] [--sha256-file <file>]
                     [--source <bundle> | --write-source <bundle>] <archive> <commit> <version>

It refuses an archive that is not one image for linux/amd64; whose labels
(the Dockerfile's last step, from build.sh's build-args) name another commit
than <commit>, or no SHA-256 of an input; whose xrio package is not
xrio-dev at <version>; whose package pins no build of Xrio Browser, as a
release's does, or a pin without the build's version and its Linux
download's build and SHA-256, or one that names a browser archive other
than the one the labels name, which a step of the Dockerfile checked its
input against, or a location database download other than the gzip file
build.sh checked and unpacked; or whose location database is not the
unpacked file the labels name, by its SHA-256. The pin's length of the
database is the download's, so the unpacked file's length is not held to
it. --unpinned lets an image whose package pins no build pass, as a
maintainer's build from a browser that no release lists yet, which no
release publishes; a pin it holds is still checked. On success it prints
the archive's SHA-256, which the files that travel with it are checked by,
the SHA-256 of the image's configuration, which a registry keeps as the
image's config digest, and what it checked.

Files are read as a container sees them: each layer in order, a later one's
copy replacing an earlier one's, a whiteout, `.wh.<name>` or a folder's
`.wh..wh..opq`, removing what earlier layers hold there, and anything else
than a folder at a path removing what earlier layers hold under it. A file
read must be a regular file, under folders alone: a link could name another
file than the one checked."""

import argparse
import hashlib
import io
import json
import re
import sys
import tarfile
from pathlib import Path, PurePosixPath

from image_source import check_bundle, pins, write_bundle
from ubuntu_source import SourceError, digest_of, installed_packages

PACKAGE = PurePosixPath("opt/xrio/lib/node_modules/xrio-dev")
PACKAGE_JSON = PACKAGE / "package.json"
PIN = PACKAGE / "pinned-build.json"
DATABASE = PurePosixPath("opt/xrio/dbip-city-lite.mmdb")
DPKG_STATUS = PurePosixPath("var/lib/dpkg/status")
UBUNTU_KEYRING = PurePosixPath("usr/share/keyrings/ubuntu-archive-keyring.gpg")
NODE_EXECUTABLE = PurePosixPath("usr/local/bin/node")
PLATFORM = "linux-x64"

REVISION_LABEL = "org.opencontainers.image.revision"
REPOSITORY = "https://github.com/xrio-dev/xrio"
SUM_LABELS = {
    "package": "com.xrio.package.sha256",
    "browser archive": "com.xrio.browser-archive.sha256",
    "location database": "com.xrio.location-database.sha256",
    "location database download": "com.xrio.location-database-download.sha256",
}

SHA256 = re.compile(r"[0-9a-f]{64}")
COMMIT = re.compile(r"[0-9a-f]{40}|[0-9a-f]{64}")
CHUNK = 1 << 20


class Refused(Exception):
    """The archive is not the release's image, and why."""


def sha256_of(stream):
    digest = hashlib.sha256()
    size = 0
    while chunk := stream.read(CHUNK):
        digest.update(chunk)
        size += len(chunk)
    return digest.hexdigest(), size


def member_path(name):
    """A member's name as a path from the image's root, without ./ or /."""
    return PurePosixPath(name.lstrip("/"))


def read_member(archive, name):
    try:
        member = archive.getmember(name)
    except KeyError:
        raise Refused(f"the archive holds no {name}") from None
    if not member.isfile():
        raise Refused(f"the archive's {name} is not a regular file")
    return archive.extractfile(member)


def image_of(archive):
    """The one image's configuration, the SHA-256 of its bytes, and its
    layers' names, in order."""
    manifest = json.load(read_member(archive, "manifest.json"))
    if not isinstance(manifest, list) or len(manifest) != 1:
        raise Refused("the archive does not hold exactly one image")
    (entry,) = manifest
    config_bytes = read_member(archive, entry["Config"]).read()
    config = json.loads(config_bytes)
    platform = (config.get("os"), config.get("architecture"))
    if platform != ("linux", "amd64"):
        raise Refused(f"the image is for {platform[0]}/{platform[1]}, not linux/amd64")
    return config, hashlib.sha256(config_bytes).hexdigest(), entry["Layers"]


def removes(whiteout, wanted):
    """Whether the whiteout at `whiteout` removes what lower layers hold at
    `wanted`: an opaque folder's, everything under that folder; another,
    the file or folder it names."""
    if whiteout.name == ".wh..wh..opq":
        return whiteout.parent in wanted.parents
    removed = whiteout.parent / whiteout.name[len(".wh."):]
    return wanted == removed or removed in wanted.parents


def find_files(archive, layers, paths):
    """For each of `paths`, the layer name and member that hold it as a
    container sees it, or None where no layer leaves it; or Refused when what
    the layers leave at a folder above one is not a folder. A layer's
    whiteouts remove only what the layers below it hold, wherever they come
    in its own order, so they are applied before its files; and anything
    other than a folder that it puts at a path above a wanted one, such as a
    link, removes what the layers below hold under it."""
    found = dict.fromkeys(paths)
    above = {parent for path in paths for parent in path.parents if parent != PurePosixPath(".")}
    # For each path above a wanted one that a layer names, whether the
    # highest such layer leaves a folder there.
    folder = {}
    for layer in layers:
        with tarfile.open(fileobj=read_member(archive, layer), mode="r:*") as files:
            members = [(member_path(member.name), member) for member in files.getmembers()]
        for path, _ in members:
            if path.name.startswith(".wh."):
                for wanted in found:
                    if removes(path, wanted):
                        found[wanted] = None
                for parent in list(folder):
                    if removes(path, parent):
                        del folder[parent]
        for path, member in members:
            if path in above:
                folder[path] = member.isdir()
                if not member.isdir():
                    for wanted in found:
                        if path in wanted.parents:
                            found[wanted] = None
        for path, member in members:
            if path in found:
                found[path] = (layer, member)
    for wanted, where in found.items():
        for parent in wanted.parents:
            if where is not None and folder.get(parent) is False:
                raise Refused(f"the image's /{parent}, above /{wanted}, is not a folder")
    return found


def open_file(archive, where, path):
    if where is None:
        raise Refused(f"the image holds no /{path}")
    layer, member = where
    if not member.isfile():
        raise Refused(f"the image's /{path} is not a regular file")
    files = tarfile.open(fileobj=read_member(archive, layer), mode="r:*")
    return files, files.extractfile(member)


def read_json(archive, where, path):
    files, stream = open_file(archive, where, path)
    with files:
        try:
            return json.load(stream)
        except ValueError as error:
            raise Refused(f"the image's /{path} is not JSON: {error}") from None


def check_pin(pin, sums):
    """The pinned build's version, or Refused when the pin does not name the
    build, by its version and its Linux download's build and SHA-256, or
    names another browser archive or location database download than the
    image was built from."""
    if not isinstance(pin, dict):
        raise Refused("the package's pin is not an object")
    version = pin.get("version")
    if not isinstance(version, str) or version == "":
        raise Refused("the package's pin names no version of Xrio Browser")
    download = (pin.get("downloads") or {}).get(PLATFORM) or {}
    if not isinstance(download.get("build"), str) or download.get("build") == "":
        raise Refused(f"the package's pin names no build of its download for {PLATFORM}")
    if download.get("sha256") != sums["browser archive"]:
        raise Refused(
            f"the package pins the browser archive {download.get('sha256') or 'none'} for {PLATFORM}, "
            f"and the image was built from {sums['browser archive']}"
        )
    pinned_database = pin.get("locationDatabase") or {}
    if pinned_database.get("sha256") != sums["location database download"]:
        raise Refused(
            f"the package pins the location database download {pinned_database.get('sha256') or 'none'}, "
            f"and the image was built from {sums['location database download']}"
        )
    return version


def pin_of_build(first):
    """Read a release list build in the form the installed package pins it."""
    pin = {
        "version": first["version"],
        "downloads": {
            platform: {"build": download["build"], "sha256": download["sha256"]}
            for platform, download in first["downloads"].items()
        },
        "locationDatabase": {key: first["locationDatabase"][key] for key in ("sha256", "size", "buildEpoch")},
    }
    if "channel" in first:
        pin["channel"] = first["channel"]
    return pin


def check(path, commit, version, unpinned=False, release_list=None, sha256_file=None, source=None, write_source=None):
    """What was checked, in lines, or Refused. With `unpinned`, an image
    whose package pins no build passes, as a maintainer's build from a
    browser that no release lists yet does; a pin it has is still checked.
    With a release list, the image must use its first build. When given
    a digest file, the image must match the archive approved for release."""
    if not COMMIT.fullmatch(commit):
        raise Refused(f"{commit} is not a commit's full name in lowercase hexadecimal digits")
    with open(path, "rb") as file:
        archive_sum, _ = sha256_of(file)
    if sha256_file is not None:
        with open(sha256_file, encoding="ascii") as stream:
            expected = stream.read(66).removesuffix("\n")
        if not SHA256.fullmatch(expected) or archive_sum != expected:
            raise Refused("the archive does not match the SHA-256 recorded in the package release")
    with tarfile.open(path, mode="r:") as archive:
        config, config_sum, layers = image_of(archive)
        labels = (config.get("config") or {}).get("Labels") or {}
        if labels.get(REVISION_LABEL) != commit:
            raise Refused(f"the image was built from {labels.get(REVISION_LABEL) or 'no commit it names'}, not {commit}")
        sums = {}
        for what, label in SUM_LABELS.items():
            value = labels.get(label, "")
            if not SHA256.fullmatch(value):
                raise Refused(f"the image's label {label} names no SHA-256 of its {what}")
            sums[what] = value

        wanted = [PACKAGE_JSON, PIN, DATABASE]
        if source or write_source:
            wanted.extend([DPKG_STATUS, NODE_EXECUTABLE, UBUNTU_KEYRING])
        where = find_files(archive, layers, wanted)
        package = read_json(archive, where[PACKAGE_JSON], PACKAGE_JSON)
        if package.get("name") != "xrio-dev" or package.get("version") != version:
            raise Refused(f"the image's package is {package.get('name')} {package.get('version')}, not xrio-dev {version}")
        source_labels = {
            "org.opencontainers.image.source": REPOSITORY,
            "org.opencontainers.image.licenses": "AGPL-3.0-only",
            "com.xrio.source.ghcr": f"ghcr.io/xrio-dev/xrio:{version}-source",
            "com.xrio.source.docker-hub": f"docker.io/xriodev/xrio:{version}-source",
            "com.xrio.source.release": f"{REPOSITORY}/releases/download/v{version}/xrio-image-{version}-source.tar.xz",
        }
        for label, expected in source_labels.items():
            if labels.get(label) != expected:
                raise Refused(f"the image's label {label} does not name {expected}")
        pinned = where[PIN] is not None
        if not pinned and not unpinned:
            raise Refused("the image's package pins no build of Xrio Browser, as a release's does")
        pin = read_json(archive, where[PIN], PIN) if pinned else None
        browser = check_pin(pin, sums) if pinned else None
        nightly = re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+-next\.[0-9]{8}", version) is not None
        if nightly and (not pinned or pin.get("channel") != "next"):
            raise Refused("a nightly image requires a nightly browser pin")
        if not nightly and pinned and pin.get("channel", "stable") != "stable":
            raise Refused("a stable image requires a stable browser pin")
        first = None
        if release_list is not None:
            with open(release_list, encoding="utf-8") as stream:
                try:
                    first = json.load(stream)["builds"][0]
                    expected_pin = pin_of_build(first)
                except (ValueError, KeyError, IndexError, TypeError, AttributeError):
                    raise Refused("the release list has no valid first build") from None
            if pin != expected_pin:
                raise Refused("the image's package pins a different build than the release list's first build")
        files, stream = open_file(archive, where[DATABASE], DATABASE)
        with files:
            database_sum, database_size = sha256_of(stream)
        if database_sum != sums["location database"]:
            raise Refused(
                f"the image's location database has the SHA-256 {database_sum}, "
                f"and the image was built from {sums['location database']}"
            )
        if source or write_source:
            if source is not None and not Path(source).is_file():
                raise Refused(f"the image source bundle {source} is missing")
            files, stream = open_file(archive, where[DPKG_STATUS], DPKG_STATUS)
            with files, io.TextIOWrapper(stream, encoding="utf-8") as status:
                packages = installed_packages(status)
            download = first["downloads"][PLATFORM]["url"] if first is not None else None
            identity = {
                "configSha256": config_sum,
                "version": version,
                "engineSource": f"{REPOSITORY}/tree/{commit}",
                "browser": {
                    "sha256": sums["browser archive"],
                    "pin": {"version": browser, **pin["downloads"][PLATFORM]} if pinned else None,
                    "download": download,
                },
            }
            dockerfile = Path(__file__).with_name("Dockerfile")
            _, node, keyring_sha256 = pins(dockerfile)
            files, stream = open_file(archive, where[NODE_EXECUTABLE], NODE_EXECUTABLE)
            with files:
                executable, _ = digest_of(stream)
            if executable != node["executableSha256"]:
                raise Refused("the image's Node.js executable does not match the pinned source")
            files, stream = open_file(archive, where[UBUNTU_KEYRING], UBUNTU_KEYRING)
            with files:
                keyring = stream.read()
            if hashlib.sha256(keyring).hexdigest() != keyring_sha256:
                raise Refused("the image's Ubuntu archive keyring does not match its pin")
            if write_source is not None:
                write_bundle(write_source, identity, packages, keyring, dockerfile)
            else:
                check_bundle(source, identity, packages, dockerfile, keyring)
    whose = "as the package pins it" if pinned else "as the labels name it; the package pins no build"
    lines = [
        f"{archive_sum}  the archive",
        f"config sha256:{config_sum}",
        f"commit {commit}, xrio-dev {version}, Xrio Browser {browser if pinned else 'not pinned'}",
        f"browser archive {sums['browser archive']}, {whose}",
        f"location database download {sums['location database download']}, {whose}",
        f"location database {database_sum}, {database_size} bytes, unpacked from it",
        f"package {sums['package']}",
    ]
    if source or write_source:
        with open(source or write_source, "rb") as stream:
            source_sum, source_size = digest_of(stream)
        lines.append(f"{source_sum}  the source bundle ({source_size} bytes)")
    return lines


def main(arguments):
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n", 1)[0])
    pin_options = parser.add_mutually_exclusive_group()
    pin_options.add_argument("--unpinned", action="store_true")
    pin_options.add_argument("--release-list")
    parser.add_argument("--sha256-file")
    sources = parser.add_mutually_exclusive_group()
    sources.add_argument("--source")
    sources.add_argument("--write-source")
    parser.add_argument("path", metavar="archive")
    parser.add_argument("commit")
    parser.add_argument("version")
    options = parser.parse_args(arguments)
    if options.source == "" or options.write_source == "":
        parser.error("the image source path is empty")
    try:
        lines = check(**vars(options))
    except (Refused, SourceError, OSError, tarfile.TarError, ValueError, KeyError, IndexError, TypeError, AttributeError) as error:
        reason = error if isinstance(error, (Refused, SourceError)) else f"{type(error).__name__}: {error}"
        print(f"check-archive.py: {options.path} is refused: {reason}", file=sys.stderr)
        return 1
    print("\n".join(lines))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
