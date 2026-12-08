# SPDX-License-Identifier: AGPL-3.0-only
"""Pack and check the source bundle that accompanies a saved image."""

import io
import json
import lzma
import re
import shutil
import tarfile
from pathlib import Path
from tempfile import TemporaryDirectory

from ubuntu_source import (
    FILE,
    PACKAGE,
    SHA256,
    VERSION,
    SourceError,
    capture_ubuntu,
    check_dsc,
    check_source_records,
    digest_of,
    download,
    proof_paths,
    source_member,
)

MANIFEST = "manifest.json"
ARCHIVE = "xrio-image-source.tar.xz"


def pins(dockerfile):
    """Read the snapshots and Node source pinned by the image's build."""
    text = Path(dockerfile).read_text(encoding="utf-8")

    def arg(name, pattern):
        values = re.findall(rf"^ARG {name}=({pattern})$", text, re.M)
        if len(values) != 1:
            raise SourceError(f"the Dockerfile does not pin {name} once")
        return values[0]

    timestamp = r"[0-9]{8}T[0-9]{6}Z"
    snapshots = [arg("UBUNTU_SNAPSHOT", timestamp), arg("UBUNTU_BASE_SOURCE_SNAPSHOT", timestamp)]
    version = arg("NODE_VERSION", r"[0-9]+\.[0-9]+\.[0-9]+")
    checksum = arg("NODE_SOURCE_SHA256", SHA256.pattern)
    filename = f"node-v{version}.tar.xz"
    node = {
        "path": f"node/{filename}",
        "url": f"https://nodejs.org/dist/v{version}/{filename}",
        "sha256": checksum,
        "executableSha256": arg("NODE_BINARY_SHA256", SHA256.pattern),
    }
    return snapshots, node, arg("UBUNTU_ARCHIVE_KEYRING_SHA256", SHA256.pattern)


def source_proofs(records):
    """Each signed Release and Sources index needed to prove the sources."""
    return sorted({
        path for record in records
        for path in proof_paths(record["snapshot"], record["suite"], record["component"])
    })


def write_bundle(path, identity, packages, keyring, dockerfile):
    """Capture the installed package sources and write a checked bundle."""
    path = Path(path)
    snapshots, node, _ = pins(dockerfile)
    browser = browser_source(identity)
    with TemporaryDirectory(prefix=".image-source-", dir=path.parent) as directory:
        work = Path(directory)
        ubuntu_keyring = work / "ubuntu.gpg"
        ubuntu_keyring.write_bytes(keyring)
        sources = capture_ubuntu(packages, snapshots, ubuntu_keyring, work)
        node_path = work / node["path"]
        node_path.parent.mkdir()
        _, size = download(node["url"], node_path, [node["sha256"], None])
        manifest = {
            "format": 1,
            "image": identity,
            "browserSource": browser,
            "installed": packages,
            "ubuntu": sources,
            "node": {**node, "size": size},
        }
        partial = work / ARCHIVE
        with tarfile.open(partial, "w:xz", preset=1) as bundle:
            contents = (json.dumps(manifest, indent=2, sort_keys=True) + "\n").encode()
            info = tarfile.TarInfo(MANIFEST)
            info.size = len(contents)
            bundle.addfile(info, io.BytesIO(contents))
            for name in source_proofs(sources):
                bundle.add(work / name, arcname=name)
            for record in sources:
                for filename in sorted(record["files"]):
                    member = source_member(record["name"], record["version"], filename)
                    bundle.add(work / member, arcname=member)
            bundle.add(node_path, arcname=node["path"])
        check_bundle(partial, identity, packages, dockerfile, keyring)
        if path.exists() or path.is_symlink():
            raise SourceError(f"{path} already exists")
        partial.chmod(0o644)
        partial.rename(path)


def browser_source(identity):
    """Name the source parts beside the exact pinned browser archive."""
    browser = identity["browser"]
    if browser["pin"] is None:
        return None
    version = re.escape(browser["pin"]["version"])
    prefix = "https://github.com/xrio-dev/xrio/releases"
    release = re.escape(prefix + "/download/")
    archive = rf"xrio-browser-{version}-linux-x64\.tar\.xz"
    match = re.fullmatch(rf"{release}(browser-{version}(?:-[0-9]+)?)/{archive}", browser["download"] or "")
    if not match:
        raise SourceError("the pinned browser has no exact release locator for its source")
    tag = match[1]
    return {
        "archive": f"{prefix}/download/{tag}/xrio-browser-{browser['pin']['version']}-linux-x64.tar.xz",
        "release": f"{prefix}/tag/{tag}",
        "partPrefix": f"xrio-browser-{browser['pin']['version']}.source.tar.xz.part",
    }


def bundle_files(manifest, identity, packages, dockerfile):
    """Read the exact expected members from a bundle bound to an image."""
    snapshots, node, _ = pins(dockerfile)
    recorded_image = manifest.get("image")
    recorded_browser = recorded_image["browser"]
    browser = identity["browser"]
    download = browser["download"]
    if browser["pin"] is not None and download is None:
        download = recorded_browser["download"]
    expected_image = {**identity, "browser": {**browser, "download": download}}
    if manifest.get("format") != 1 or recorded_image != expected_image:
        raise SourceError("the source bundle names a different image or format")
    if manifest.get("browserSource") != browser_source(expected_image):
        raise SourceError("the source bundle names different browser source")
    if manifest.get("installed") != packages:
        raise SourceError("the source bundle does not list the image's installed packages")
    recorded_node = manifest["node"]
    size = recorded_node["size"]
    if type(size) is not int or size < 1 or recorded_node != {**node, "size": size}:
        raise SourceError("the source bundle does not name the pinned Node.js source")
    files = {node["path"]: [node["sha256"], size]}
    descriptions = {}
    sources = set()
    for record in manifest["ubuntu"]:
        name, version = record["name"], record["version"]
        if not PACKAGE.fullmatch(name) or not VERSION.fullmatch(version) or (name, version) in sources:
            raise SourceError(f"invalid or duplicate Ubuntu source: {name}={version}")
        sources.add((name, version))
        if record["snapshot"] not in snapshots:
            raise SourceError(f"{name}={version} names an unpinned Ubuntu snapshot")
        by_name = record["files"]
        dsc = [filename for filename in by_name if filename.endswith(".dsc")]
        if len(dsc) != 1 or len(by_name) < 2:
            raise SourceError(f"{name}={version} has no complete source file list")
        descriptions[source_member(name, version, dsc[0])] = (
            name, version, {filename: entry for filename, entry in by_name.items() if filename != dsc[0]}
        )
        for filename, (checksum, length) in by_name.items():
            if not FILE.fullmatch(filename) or not SHA256.fullmatch(checksum) or type(length) is not int or length < 1:
                raise SourceError(f"invalid source file record: {filename}")
            files[source_member(name, version, filename)] = [checksum, length]
    if sources != {tuple(row[3:]) for row in packages}:
        raise SourceError("the source bundle does not resolve each installed source version")
    return files, descriptions


def check_bundle(path, identity, packages, dockerfile, keyring):
    """Verify each flat bundle member and its source record without extracting."""
    try:
        with TemporaryDirectory(prefix="image-source-check-") as directory, lzma.open(path, "rb") as compressed:
            work = Path(directory)
            keyring_path = work / "ubuntu.gpg"
            keyring_path.write_bytes(keyring)
            read_bundle(compressed, identity, packages, dockerfile, keyring_path, work)
    except (EOFError, lzma.LZMAError) as error:
        raise SourceError(f"invalid XZ source bundle: {error}") from error


def read_bundle(compressed, identity, packages, dockerfile, keyring, work):
    """Check the tar payload all the way to its end blocks."""
    with tarfile.open(fileobj=compressed, mode="r|") as archive:
        first = archive.next()
        if first is None or first.name != MANIFEST or not first.isfile() or not 0 < first.size <= 8 * 1024 * 1024:
            raise SourceError("the source bundle has no manifest")
        manifest = json.load(archive.extractfile(first))
        files, descriptions = bundle_files(manifest, identity, packages, dockerfile)
        last = first
        for name in source_proofs(manifest["ubuntu"]):
            member = archive.next()
            if member is None or member.name != name or not member.isfile() or member.size < 1:
                raise SourceError(f"the source bundle is missing its authenticated index {name}")
            proof = work / name
            proof.parent.mkdir(parents=True, exist_ok=True)
            with archive.extractfile(member) as contents, proof.open("wb") as output:
                shutil.copyfileobj(contents, output)
            last = member
        check_source_records(manifest["ubuntu"], keyring, work)
        while (member := archive.next()) is not None:
            last = member
            expected = files.pop(member.name, None)
            if expected is None or not member.isfile() or member.size != expected[1]:
                raise SourceError(f"unexpected or invalid source bundle member: {member.name}")
            with archive.extractfile(member) as contents:
                if member.name in descriptions:
                    description = contents.read()
                    actual = digest_of(io.BytesIO(description))
                    check_dsc(description.decode("utf-8"), *descriptions[member.name])
                else:
                    actual = digest_of(contents)
            if actual != expected:
                raise SourceError(f"{member.name} differs from the source manifest")
        if files:
            raise SourceError(f"the source bundle is missing {min(files)}")
        # tarfile has consumed the first zero block. Drain its read-ahead and
        # the XZ stream so that physical truncation also fails the check.
        end = last.offset_data + last.size + (-last.size % tarfile.BLOCKSIZE)
        if archive.fileobj.tell() != end + tarfile.BLOCKSIZE:
            raise SourceError("the source bundle is missing its first tar end block")
        first_padding = archive.fileobj.read(tarfile.BLOCKSIZE)
        if first_padding != bytes(tarfile.BLOCKSIZE):
            raise SourceError("the source bundle is missing its second tar end block")
        while padding := archive.fileobj.read(1 << 20):
            if any(padding):
                raise SourceError("the source bundle has nonzero bytes after its tar end blocks")
