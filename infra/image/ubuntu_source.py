# SPDX-License-Identifier: AGPL-3.0-only
"""Capture the exact Ubuntu source packages installed in an image."""

import hashlib
import lzma
import re
import shutil
import subprocess
from pathlib import Path, PurePosixPath
from urllib.request import urlopen

ORIGIN = "https://snapshot.ubuntu.com/ubuntu"
SUITES = ("noble", "noble-updates", "noble-security", "noble-backports")
COMPONENTS = ("main", "universe", "restricted", "multiverse")
SOURCE_INDEX = re.compile(r"(?:main|universe|restricted|multiverse)/source/Sources\.xz")
PACKAGE = re.compile(r"[a-z0-9][a-z0-9+.-]*")
VERSION = re.compile(r"[0-9][0-9A-Za-z.+:~\-]*")
FILE = re.compile(r"[A-Za-z0-9][A-Za-z0-9.+_~\-]*")
SHA256 = re.compile(r"[0-9a-f]{64}")
CHUNK = 1 << 20


class SourceError(Exception):
    """A source input cannot be resolved or checked."""


def paragraphs(lines):
    """Read paragraphs from Debian control files, including multiline fields."""
    fields = {}
    name = None
    for raw in lines:
        line = raw.rstrip("\r\n")
        if not line:
            if fields:
                yield fields
            fields = {}
            name = None
        elif line[0].isspace() and name is not None:
            fields[name] += "\n" + line.strip()
        else:
            name, separator, value = line.partition(":")
            if not separator or not name or name in fields:
                raise SourceError(f"invalid control field: {line}")
            fields[name] = value.strip()
    if fields:
        yield fields


def installed_packages(status):
    """Map each installed name, architecture and version to its exact source."""
    packages = []
    for fields in paragraphs(status):
        if fields.get("Status", "").split()[-1:] != ["installed"]:
            continue
        package = fields["Package"]
        architecture = fields["Architecture"]
        version = fields["Version"]
        match = re.fullmatch(r"([a-z0-9][a-z0-9+.-]*)(?: \(([^()]+)\))?", fields.get("Source", package))
        if not match or not PACKAGE.fullmatch(package) or not PACKAGE.fullmatch(architecture):
            raise SourceError(f"invalid installed package: {package}")
        source, source_version = match.groups()
        source_version = source_version or version
        if not VERSION.fullmatch(version) or not VERSION.fullmatch(source_version):
            raise SourceError(f"invalid installed package version: {package}={version}")
        packages.append([package, architecture, version, source, source_version])
    if not packages or len({(row[0], row[1]) for row in packages}) != len(packages):
        raise SourceError("the image's installed package list is empty or contains duplicates")
    return sorted(packages)


def checksums(text, path_pattern=FILE):
    """Read SHA-256 checksum lines with lengths and unique file names."""
    files = {}
    for line in text.splitlines():
        if not line.strip():
            continue
        parts = line.split()
        if len(parts) != 3:
            raise SourceError(f"invalid SHA-256 record: {line}")
        digest, size, name = parts
        if not SHA256.fullmatch(digest) or not size.isdecimal() or not path_pattern.fullmatch(name) or name in files:
            raise SourceError(f"invalid SHA-256 record: {line}")
        files[name] = [digest, int(size)]
    return files


def resolve_sources(required, indexes):
    """Select an exact record per package, preferring the first signed index."""
    remaining = set(required)
    selected = {}
    for (snapshot, suite, component), lines in indexes:
        for fields in paragraphs(lines):
            key = (fields.get("Package"), fields.get("Version"))
            if key not in remaining:
                continue
            directory = fields["Directory"]
            if not re.fullmatch(r"pool(?:/[A-Za-z0-9][A-Za-z0-9+.-]*)+", directory):
                raise SourceError(f"invalid Ubuntu source directory: {directory}")
            files = checksums(fields["Checksums-Sha256"])
            if sum(name.endswith(".dsc") for name in files) != 1:
                raise SourceError(f"{key[0]}={key[1]} has no single .dsc in its source index")
            selected[key] = {
                "snapshot": snapshot, "suite": suite, "component": component,
                "directory": directory, "files": files,
            }
            remaining.remove(key)
            if not remaining:
                return selected
    missing = ", ".join(f"{name}={version}" for name, version in sorted(remaining))
    raise SourceError(f"the pinned Ubuntu snapshots do not serve {missing}")


def digest_of(stream):
    """Return SHA-256 and length without loading the file into memory."""
    digest = hashlib.sha256()
    size = 0
    while chunk := stream.read(CHUNK):
        size += len(chunk)
        digest.update(chunk)
    return [digest.hexdigest(), size]


def download(url, path, expected=None):
    """Fetch an input and hold it to a signed index or an explicit digest."""
    with urlopen(url, timeout=120) as contents, path.open("wb") as output:
        shutil.copyfileobj(contents, output, length=CHUNK)
    with path.open("rb") as contents:
        actual = digest_of(contents)
    if expected is not None and (actual[0] != expected[0] or (expected[1] is not None and actual[1] != expected[1])):
        raise SourceError(f"{url} does not match its SHA-256 and size")
    if not actual[1]:
        raise SourceError(f"{url} is empty")
    return actual


def proof_paths(snapshot, suite, component):
    """Name the signed Release and compressed Sources used for a source record."""
    if not re.fullmatch(r"[0-9]{8}T[0-9]{6}Z", snapshot) or suite not in SUITES or component not in COMPONENTS:
        raise SourceError("invalid Ubuntu source index locator")
    directory = PurePosixPath("ubuntu-indexes", snapshot, suite)
    return str(directory / "InRelease"), str(directory / component / "Sources.xz")


def signed_indexes(release, keyring, snapshot, suite):
    """Read the source index checksums authenticated by the archived Release."""
    result = subprocess.run(
        ["gpgv", "--keyring", str(keyring.resolve()), "--output", "-", str(release)],
        check=False, capture_output=True, text=True,
    )
    if result.returncode:
        raise SourceError(f"the Ubuntu {snapshot} {suite} index signature failed: {result.stderr.strip()}")
    (fields,) = paragraphs(result.stdout.splitlines())
    if fields.get("Suite") != suite:
        raise SourceError(f"the Ubuntu {snapshot} index does not name {suite}")
    relevant = [
        line for line in fields["SHA256"].splitlines()
        if line.split() and SOURCE_INDEX.fullmatch(line.split()[-1])
    ]
    return checksums("\n".join(relevant), SOURCE_INDEX)


def verified_indexes(snapshots, keyring, work):
    """Yield Ubuntu source indexes only after verifying InRelease and the index."""
    for snapshot in snapshots:
        root = f"{ORIGIN}/{snapshot}/dists"
        suites = {}
        for suite in SUITES:
            release_name, _ = proof_paths(snapshot, suite, "main")
            release = work / release_name
            release.parent.mkdir(parents=True, exist_ok=True)
            download(f"{root}/{suite}/InRelease", release)
            suites[suite] = signed_indexes(release, keyring, snapshot, suite)
        for component in COMPONENTS:
            name = f"{component}/source/Sources.xz"
            for suite, files in suites.items():
                if name not in files:
                    continue
                _, index_name = proof_paths(snapshot, suite, component)
                index = work / index_name
                index.parent.mkdir(parents=True, exist_ok=True)
                download(f"{root}/{suite}/{name}", index, files[name])
                with lzma.open(index, "rt", encoding="utf-8") as lines:
                    yield (snapshot, suite, component), lines


def check_source_records(sources, keyring, work):
    """Compare the manifest's package records to its authenticated indexes."""
    groups = {}
    for record in sources:
        locator = (record["snapshot"], record["suite"], record["component"])
        key = (record["name"], record["version"])
        groups.setdefault(locator, {})[key] = {
            name: value for name, value in record.items() if name not in ("name", "version")
        }
    for (snapshot, suite, component), expected in groups.items():
        release, index = proof_paths(snapshot, suite, component)
        files = signed_indexes(work / release, keyring, snapshot, suite)
        with (work / index).open("rb") as contents:
            if digest_of(contents) != files.get(f"{component}/source/Sources.xz"):
                raise SourceError(f"{index} differs from the signed Ubuntu index")
        with lzma.open(work / index, "rt", encoding="utf-8") as lines:
            actual = resolve_sources(expected, [((snapshot, suite, component), lines)])
        if actual != expected:
            raise SourceError("the Ubuntu source manifest differs from the signed Ubuntu index")


def check_dsc(text, name, version, expected):
    """Hold a source package's .dsc to the same version and files as the index."""
    if text.startswith("-----BEGIN PGP SIGNED MESSAGE-----"):
        text = text.partition("\n\n")[2].partition("\n-----BEGIN PGP SIGNATURE-----")[0]
    (fields,) = paragraphs(text.splitlines())
    if fields.get("Source") != name or fields.get("Version") != version:
        raise SourceError(f"the .dsc does not name {name}={version}")
    if checksums(fields["Checksums-Sha256"]) != expected:
        raise SourceError(f"the .dsc and source index disagree for {name}={version}")


def source_member(name, version, filename):
    """Name an archive member, keeping different source versions apart."""
    return str(PurePosixPath("ubuntu", name, version, filename))


def capture_ubuntu(packages, snapshots, keyring, work):
    """Capture and authenticate the exact sources of the installed packages."""
    indexes = verified_indexes(snapshots, keyring, work)
    try:
        selected = resolve_sources({tuple(row[3:]) for row in packages}, indexes)
    finally:
        indexes.close()
    sources = []
    for (name, version), record in sorted(selected.items()):
        snapshot = record["snapshot"]
        directory = record["directory"]
        files = record["files"]
        dsc = next(filename for filename in files if filename.endswith(".dsc"))
        for filename, expected in files.items():
            path = work / source_member(name, version, filename)
            path.parent.mkdir(parents=True, exist_ok=True)
            download(f"{ORIGIN}/{snapshot}/{directory}/{filename}", path, expected)
        description = (work / source_member(name, version, dsc)).read_text(encoding="utf-8")
        check_dsc(description, name, version, {key: value for key, value in files.items() if key != dsc})
        sources.append({"name": name, "version": version, **record})
    return sources
