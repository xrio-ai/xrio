# SPDX-License-Identifier: AGPL-3.0-only
"""Pack a Linux release build of Xrio Browser into the archive that
`xrio browser update` downloads and unpacks.

    pack.py --build IDENTIFIER INSTALLER REPO OUT ARCHIVE

INSTALLER is Chromium's Linux installer, chrome/installer/linux/common/
installer.py in the checkout the build was made from; REPO the copy of this
repository whose browser/ it was made from; OUT the build's output directory;
ARCHIVE the .tar.xz to write, which must not exist. IDENTIFIER names the
build, as the hash of its inputs does (infra/ci-runner/browser-inputs.sh), so
that a rebuild of one Chromium version can be told from the build it
replaces.

The archive holds the files Chromium's installer installs in Chrome's own
folder, its binaries and resources, as its InstallerConfig lists them for
this build, with their modes, binaries stripped; none of what it adds to a
desktop, as icons, a wrapper script or a menu entry. Of those, it leaves out
the setuid sandbox, which an archive a user unpacks cannot install with its
owner and mode, and the enterprise key management service, which the
installer builds for itself and the browser never runs. To them it adds
Xrio's own: libffmpeg.so, which a component build of FFmpeg keeps apart; the
fonts Sessions present (browser/fonts/sources.txt), each checked against its
checksum; the Persona library for the build's Chromium version, every entry
of it for that version; and xrio-build.json, the build's version and
identifier, which the Engine reads without starting the browser. Nothing
else of the output directory goes in.

Two packings of one build give the same archive, byte for byte: its entries
are sorted, owned by no one, dated at 0 and written without the system's own
compression settings. Once written, the archive is read back and refused,
and removed, if it holds a file the list does not name, misses one it names,
or holds a binary with a symbol table.
"""

import argparse
import hashlib
import importlib.util
import io
import json
import lzma
import os
import struct
import subprocess
import sys
import tarfile
import tempfile
from dataclasses import dataclass
from pathlib import Path, PurePosixPath

# What the installer installs that the archive leaves out, by the name it
# installs it under, with why.
LEFT_OUT = {
    "chrome-management-service": "the enterprise key management service, which the browser never runs",
}

# The file the Engine reads a build's version and identifier from.
BUILD_FILE = "xrio-build.json"
# Where the archive holds the build's Persona library.
PERSONAS = "personas"
FONTS = "xrio_fonts"

EXECUTABLE = 0o755
REGULAR = 0o644
# The compression preset: the default of xz, which is how Chromium's own
# archives are packed for Linux.
PRESET = 6


class PackError(Exception):
    """The build cannot be packed, or its archive is not what it should be."""


@dataclass(frozen=True)
class File:
    """One file of the archive: where it comes from, its mode, and whether
    its symbols are stripped as it goes in."""

    source: Path
    mode: int
    strip: bool = False


def load_installer(path):
    """Chromium's Linux installer module at PATH, which needs nothing but
    Python's own library."""
    spec = importlib.util.spec_from_file_location("chromium_linux_installer", path)
    if spec is None or spec.loader is None:
        raise PackError(f"{path} is not a Python module")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def installer_files(installer, out):
    """What the installer installs in Chrome's folder for the build in OUT,
    as its InstallerConfig lists it for an unbranded build, without the
    setuid sandbox: the archive path of each file, and its File. An optional
    artifact the build lacks is left out; a required one it lacks is an
    error, as for the installer. A binary the installer takes as its
    stripped copy, NAME.stripped, which only its own targets build, is taken
    as NAME and stripped here."""
    config = installer.InstallerConfig(
        output_dir=out,
        staging_dir=Path("."),
        channel="stable",
        branding="chromium",
        arch="amd64",
        target_os="linux",
        is_official_build=False,
        shlib_perms=installer.StandardPermissions.EXECUTABLE,
        info_vars={"PROGNAME": "chrome"},
        include_setuid_sandbox=False,
    )
    files = {}
    for artifact in config.get_binary_artifacts() + config.get_resource_artifacts():
        destination = PurePosixPath(artifact.dst)
        if str(destination) in LEFT_OUT:
            continue
        source = str(artifact.src)
        strip = artifact.strip
        if source.endswith(".stripped"):
            source = source[: -len(".stripped")]
            strip = True
        path = out / source
        if not path.exists():
            if artifact.is_optional:
                continue
            raise PackError(f"{out} has no {source}, which Chromium's installer requires")
        if artifact.artifact_type == installer.ArtifactType.DIRECTORY:
            # As the installer sets them: a library executable, any other file
            # readable.
            for found in sorted(p for p in path.rglob("*") if p.is_file()):
                name = found.name
                library = name.endswith(".so") or ".so." in name
                files[str(destination / found.relative_to(path).as_posix())] = File(
                    found, EXECUTABLE if library else REGULAR
                )
        else:
            files[str(destination)] = File(path, artifact.mode, strip)
    return files


def read_sources(repo):
    """The fonts browser/fonts/sources.txt lists: each file's path below
    xrio_fonts, and its SHA-256."""
    fonts = {}
    with open(repo / "browser/fonts/sources.txt") as sources:
        for line in sources:
            fields = line.split()
            if not fields or fields[0].startswith("#"):
                continue
            if len(fields) < 2:
                raise PackError(f"browser/fonts/sources.txt: '{line.strip()}' gives no checksum")
            fonts[fields[0]] = fields[1]
    return fonts


def sha256_of(path):
    digest = hashlib.sha256()
    with open(path, "rb") as file:
        for block in iter(lambda: file.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def font_files(repo, out):
    """The fonts Sessions present, as the build installed them: every file
    sources.txt lists, with its checksum, and no other."""
    folder = out / FONTS
    listed = read_sources(repo)
    found = {p.relative_to(folder).as_posix() for p in folder.rglob("*") if p.is_file()} if folder.is_dir() else set()
    if found != set(listed):
        missing, extra = sorted(set(listed) - found), sorted(found - set(listed))
        raise PackError(f"{folder} differs from browser/fonts/sources.txt: missing {missing}, not listed {extra}")
    files = {}
    for name, sha256 in sorted(listed.items()):
        if sha256_of(folder / name) != sha256:
            raise PackError(f"{folder / name} differs from its checksum in browser/fonts/sources.txt")
        files[f"{FONTS}/{name}"] = File(folder / name, REGULAR)
    return files


def persona_files(repo, version):
    """The Persona library of REPO, every entry of which is for VERSION, the
    build's Chromium version: a library for another would refuse the build
    it ships with."""
    folder = repo / "packages/engine/personas"
    entries = sorted(folder.glob("*.json"))
    if not entries:
        raise PackError(f"{folder} holds no Persona library entry")
    files = {}
    for entry in entries:
        with open(entry) as file:
            said = json.load(file).get("device", {}).get("browserVersion")
        if said != version:
            raise PackError(f"{entry} is for browser version {said}, not the build's {version}")
        files[f"{PERSONAS}/{entry.name}"] = File(entry, REGULAR)
    return files


def plan(installer, repo, out, version):
    """Every file the archive holds, by its path in it: the installer's,
    then Xrio's own. The build file is written, not copied, and not here."""
    files = installer_files(installer, out)
    ffmpeg = out / "libffmpeg.so"
    if not ffmpeg.is_file():
        raise PackError(f"{out} has no libffmpeg.so, which a component build of FFmpeg needs beside chrome")
    files["libffmpeg.so"] = File(ffmpeg, EXECUTABLE, strip=True)
    files.update(font_files(repo, out))
    files.update(persona_files(repo, version))
    return files


SHT_SYMTAB = 2


def has_symbol_table(read):
    """Whether the ELF file whose bytes READ(offset, length) gives has a
    symbol table, which `strip` removes; an object of another class or
    order is read as its header says. None for a file that is not ELF."""
    header = read(0, 64)
    if len(header) < 64 or header[:4] != b"\x7fELF":
        return None
    order = "<" if header[5] == 1 else ">"
    if header[4] == 2:
        shoff, = struct.unpack_from(order + "Q", header, 0x28)
        shentsize, shnum = struct.unpack_from(order + "HH", header, 0x3A)
    else:
        shoff, = struct.unpack_from(order + "I", header, 0x20)
        shentsize, shnum = struct.unpack_from(order + "HH", header, 0x2E)
    table = read(shoff, shentsize * shnum)
    return any(
        struct.unpack_from(order + "I", table, index * shentsize + 4)[0] == SHT_SYMTAB
        for index in range(len(table) // shentsize if shentsize else 0)
    )


def stripped_copy(source, folder, name):
    """SOURCE stripped of its symbols, as Chromium's installer strips, into a
    file of FOLDER: refused if it still has a symbol table."""
    target = folder / name.replace("/", "_")
    result = subprocess.run(["strip", "-o", str(target), str(source)], capture_output=True, text=True)
    if result.returncode != 0:
        raise PackError(f"strip failed for {source}: {result.stderr.strip()}")
    with open(target, "rb") as file:
        def read(offset, length):
            file.seek(offset)
            return file.read(length)

        if has_symbol_table(read) is not False:
            raise PackError(f"{source} is no ELF file without a symbol table once stripped")
    return target


def entry(name, kind, mode, size=0):
    """A tar entry for NAME that holds nothing of the machine that packed
    it: no owner, no date."""
    info = tarfile.TarInfo(name)
    info.type = kind
    info.mode = mode
    info.size = size
    info.mtime = 0
    info.uid = info.gid = 0
    info.uname = info.gname = ""
    return info


def build_file(version, identifier):
    return (json.dumps({"version": version, "build": identifier}, indent=2) + "\n").encode()


def write(archive, files, version, identifier, scratch):
    """Writes the archive: folders first where their files need them, every
    entry in sorted order."""
    names = sorted([*files, BUILD_FILE])
    folders = sorted({str(parent) for name in names for parent in PurePosixPath(name).parents if str(parent) != "."})
    with lzma.open(archive, "wb", format=lzma.FORMAT_XZ, check=lzma.CHECK_CRC64, preset=PRESET) as compressed:
        with tarfile.open(fileobj=compressed, mode="w", format=tarfile.PAX_FORMAT) as tar:
            for folder in folders:
                tar.addfile(entry(folder, tarfile.DIRTYPE, EXECUTABLE))
            for name in names:
                if name == BUILD_FILE:
                    data = build_file(version, identifier)
                    tar.addfile(entry(name, tarfile.REGTYPE, REGULAR, len(data)), io.BytesIO(data))
                    continue
                file = files[name]
                source = stripped_copy(file.source, scratch, name) if file.strip else file.source
                with open(source, "rb") as content:
                    tar.addfile(entry(name, tarfile.REGTYPE, file.mode, os.fstat(content.fileno()).st_size), content)
                if file.strip:
                    source.unlink()


def check(archive, expected):
    """Refuses ARCHIVE unless its files are EXPECTED's paths, no more and no
    fewer, and none of its ELF files has a symbol table: the archive's sizes
    by path."""
    sizes = {}
    unstripped = []
    with tarfile.open(archive, "r:xz") as tar:
        for member in tar:
            if member.isdir():
                continue
            if not member.isfile():
                raise PackError(f"{archive} holds {member.name}, which is neither a file nor a folder")
            sizes[member.name] = member.size
            content = tar.extractfile(member)
            position = 0

            def read(offset, length):
                # Forward only, as the archive is read once from its start,
                # skipping a block at a time.
                nonlocal position
                if offset < position:
                    raise PackError(f"{archive}: {member.name} has its section headers before its header's end")
                while position < offset:
                    skipped = len(content.read(min(offset - position, 1 << 20)))
                    if skipped == 0:
                        return b""
                    position += skipped
                data = content.read(length)
                position += len(data)
                return data

            if has_symbol_table(read):
                unstripped.append(member.name)
    extra, missing = sorted(set(sizes) - set(expected)), sorted(set(expected) - set(sizes))
    if extra or missing:
        raise PackError(f"{archive} holds files the list does not name, {extra}, or misses ones it names, {missing}")
    if unstripped:
        raise PackError(f"{archive} holds binaries with a symbol table: {unstripped}")
    return sizes


def pack(installer_path, repo, out, archive, identifier):
    """Packs the build in OUT into ARCHIVE, and gives the sizes of its files
    by their paths in it."""
    if archive.exists():
        raise PackError(f"{archive} exists already")
    version = (repo / "browser/chromium_version.txt").read_text().strip()
    files = plan(load_installer(installer_path), repo, out, version)
    expected = [*files, BUILD_FILE]
    # Beside the archive, which may be large, and gone however packing ends.
    with tempfile.TemporaryDirectory(prefix=".packing-", dir=archive.parent) as scratch:
        partial = Path(scratch) / "archive.tar.xz"
        write(partial, files, version, identifier, Path(scratch))
        sizes = check(partial, expected)
        os.replace(partial, archive)
    return sizes


def main(arguments):
    parser = argparse.ArgumentParser(description="Pack a Linux release build of Xrio Browser.")
    parser.add_argument("--build", required=True, help="the build's identifier, as its inputs hash")
    parser.add_argument("installer", type=Path, help="chrome/installer/linux/common/installer.py of the checkout")
    parser.add_argument("repo", type=Path, help="the copy of this repository the build was made from")
    parser.add_argument("out", type=Path, help="the build's output directory")
    parser.add_argument("archive", type=Path, help="the .tar.xz to write")
    options = parser.parse_args(arguments)
    try:
        sizes = pack(options.installer, options.repo.resolve(), options.out.resolve(), options.archive, options.build)
    except (PackError, OSError) as error:
        print(f"pack.py: {error}", file=sys.stderr)
        return 1
    print(f"archive {options.archive}: {options.archive.stat().st_size} bytes")
    print(f"unpacked: {sum(sizes.values())} bytes in {len(sizes)} files")
    print(f"chrome: {(options.out / 'chrome').stat().st_size} bytes as built, {sizes['chrome']} stripped")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
