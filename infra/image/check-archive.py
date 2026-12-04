# SPDX-License-Identifier: AGPL-3.0-only
"""Check an archive of the xrio image, as `docker save` writes it, against
the release it is to be: the commit of the release's tag and the release's
version. It reads the archive's files alone, without Docker and without
running anything of the image, so that it can run where no Docker daemon
is, and before anything else is done with the archive.

    check-archive.py [--unpinned] <archive> <commit> <version>

It refuses an archive that is not one image for linux/amd64; whose labels
(the Dockerfile's last step, from build.sh's build-args) name another commit
than <commit>, or no SHA-256 of an input; whose xrio package is not
xrio-dev at <version>; whose package pins no build of Xrio Browser, as a
release's does, or pins a browser archive or location database other than
the ones the labels name, each of which a step of the Dockerfile checked its
input against; or whose location database is not the one the labels name,
by its SHA-256, and the pin by its length. --unpinned lets an image whose
package pins no build pass, as a maintainer's build from a browser that no
release lists yet, which no release publishes; a pin it holds is still
checked. On success it prints the archive's SHA-256, which
the files that travel with it are checked by, and what it checked.

Files are read as a container sees them: each layer in order, a later one's
copy replacing an earlier one's, and a whiteout, `.wh.<name>` or a folder's
`.wh..wh..opq`, removing what earlier layers hold there. A file read must be
a regular file: a link could name another file than the one checked."""

import hashlib
import json
import re
import sys
import tarfile
from pathlib import PurePosixPath

PACKAGE = PurePosixPath("opt/xrio/lib/node_modules/xrio-dev")
PACKAGE_JSON = PACKAGE / "package.json"
PIN = PACKAGE / "pinned-build.json"
DATABASE = PurePosixPath("opt/xrio/dbip-city-lite.mmdb")
PLATFORM = "linux-x64"

REVISION_LABEL = "org.opencontainers.image.revision"
SUM_LABELS = {
    "package": "com.xrio.package.sha256",
    "browser archive": "com.xrio.browser-archive.sha256",
    "location database": "com.xrio.location-database.sha256",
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
    """The one image's configuration and its layers' names, in order."""
    manifest = json.load(read_member(archive, "manifest.json"))
    if not isinstance(manifest, list) or len(manifest) != 1:
        raise Refused("the archive does not hold exactly one image")
    (entry,) = manifest
    config = json.load(read_member(archive, entry["Config"]))
    platform = (config.get("os"), config.get("architecture"))
    if platform != ("linux", "amd64"):
        raise Refused(f"the image is for {platform[0]}/{platform[1]}, not linux/amd64")
    return config, entry["Layers"]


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
    container sees it, or None where no layer leaves it. A layer's whiteouts
    remove only what the layers below it hold, wherever they come in its
    own order, so they are applied before its files."""
    found = dict.fromkeys(paths)
    for layer in layers:
        with tarfile.open(fileobj=read_member(archive, layer), mode="r:*") as files:
            members = [(member_path(member.name), member) for member in files.getmembers()]
        for path, _ in members:
            if path.name.startswith(".wh."):
                for wanted in found:
                    if removes(path, wanted):
                        found[wanted] = None
        for path, member in members:
            if path in found:
                found[path] = (layer, member)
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
    """The pinned build's version, or Refused when the pin names another
    browser archive or location database than the image was built from."""
    pinned_archive = ((pin.get("downloads") or {}).get(PLATFORM) or {}).get("sha256")
    if pinned_archive != sums["browser archive"]:
        raise Refused(
            f"the package pins the browser archive {pinned_archive or 'none'} for {PLATFORM}, "
            f"and the image was built from {sums['browser archive']}"
        )
    pinned_database = pin.get("locationDatabase") or {}
    if pinned_database.get("sha256") != sums["location database"]:
        raise Refused(
            f"the package pins the location database {pinned_database.get('sha256') or 'none'}, "
            f"and the image was built from {sums['location database']}"
        )
    return pin.get("version"), pinned_database.get("size")


def check(path, commit, version, unpinned=False):
    """What was checked, in lines, or Refused. With `unpinned`, an image
    whose package pins no build passes, as a maintainer's build from a
    browser that no release lists yet does; a pin it has is still checked."""
    if not COMMIT.fullmatch(commit):
        raise Refused(f"{commit} is not a commit's full name in lowercase hexadecimal digits")
    with open(path, "rb") as file:
        archive_sum, _ = sha256_of(file)
    with tarfile.open(path, mode="r:") as archive:
        config, layers = image_of(archive)
        labels = (config.get("config") or {}).get("Labels") or {}
        if labels.get(REVISION_LABEL) != commit:
            raise Refused(f"the image was built from {labels.get(REVISION_LABEL) or 'no commit it names'}, not {commit}")
        sums = {}
        for what, label in SUM_LABELS.items():
            value = labels.get(label, "")
            if not SHA256.fullmatch(value):
                raise Refused(f"the image's label {label} names no SHA-256 of its {what}")
            sums[what] = value

        where = find_files(archive, layers, [PACKAGE_JSON, PIN, DATABASE])
        package = read_json(archive, where[PACKAGE_JSON], PACKAGE_JSON)
        if package.get("name") != "xrio-dev" or package.get("version") != version:
            raise Refused(f"the image's package is {package.get('name')} {package.get('version')}, not xrio-dev {version}")
        if where[PIN] is None and not unpinned:
            raise Refused("the image's package pins no build of Xrio Browser, as a release's does")
        browser, pinned_size = (None, None) if where[PIN] is None else check_pin(read_json(archive, where[PIN], PIN), sums)
        files, stream = open_file(archive, where[DATABASE], DATABASE)
        with files:
            database_sum, database_size = sha256_of(stream)
        if database_sum != sums["location database"] or (browser is not None and database_size != pinned_size):
            raise Refused(
                f"the image's location database has the SHA-256 {database_sum} and {database_size} bytes, "
                f"and the image was built from {sums['location database']}"
                + ("" if browser is None else f", which the pin names with {pinned_size} bytes")
            )
    whose = "as the package pins it" if browser is not None else "as the labels name it; the package pins no build"
    return [
        f"{archive_sum}  the archive",
        f"commit {commit}, xrio-dev {version}, Xrio Browser {browser or 'not pinned'}",
        f"browser archive {sums['browser archive']}, {whose}",
        f"location database {database_sum}, {database_size} bytes, {whose}",
        f"package {sums['package']}",
    ]


def main(arguments):
    unpinned = arguments[:1] == ["--unpinned"]
    arguments = arguments[1:] if unpinned else arguments
    if len(arguments) != 3:
        print("usage: check-archive.py [--unpinned] <archive> <commit> <version>", file=sys.stderr)
        return 2
    try:
        lines = check(*arguments, unpinned=unpinned)
    except (Refused, OSError, tarfile.TarError, ValueError, KeyError, TypeError, AttributeError) as error:
        reason = error if isinstance(error, Refused) else f"{type(error).__name__}: {error}"
        print(f"check-archive.py: {arguments[0]} is refused: {reason}", file=sys.stderr)
        return 1
    print("\n".join(lines))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
