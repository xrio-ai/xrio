# SPDX-License-Identifier: AGPL-3.0-only
"""Pack a Linux release build of Xrio Browser into the archive that
`xrio browser update` downloads and unpacks.

    pack.py INSTALLER REPO OUT ARCHIVE

INSTALLER is Chromium's Linux installer, chrome/installer/linux/common/
installer.py in the checkout the build was made from; REPO the copy of this
repository whose browser/ it was made from; OUT the build's output directory,
release variant; ARCHIVE the .tar.xz to write, which must not exist.

The build is the one build.sh recorded last in OUT/XRIO_CHROME_BUILD.txt: its
inputs, as infra/ci-runner/browser-inputs.sh hashes them, must be REPO's, its
chrome the one recorded there; no file of OUT the archive takes may be newer
than the record or change while it is copied, and the record must read the
same once every file is copied. So an output directory with a chrome left
from another version or other patches is refused, and so is one that a
build started while it packs changes.

The archive's xrio-build.json gives the build's Chromium version, those
inputs, and the archive's identifier: a hash of everything the archive
ships, each file's path, mode and bytes, the Persona library among them. So
any change to what a user gets, a rebuild of one Chromium version or a
library corrected for it, gives another identifier, and two packings of one
build give the same.

The archive holds the files Chromium's installer installs in Chrome's own
folder, its binaries and resources, as its InstallerConfig lists them for
this build, with their modes, binaries stripped; none of what it adds to a
desktop, as icons, a wrapper script or a menu entry. Of those, it leaves out
the setuid sandbox, which an archive a user unpacks cannot install with its
owner and mode, and what LEFT_OUT names. To them it adds Xrio's own, as
XRIO_OWN names them. Nothing else of the output directory goes in. So on a
host that restricts unprivileged user namespaces, as Ubuntu 23.10 and later
do with AppArmor, the archive's browser does not start until the host's
AppArmor profile allows it.

Every file is copied once, hashed as it is copied, and every check reads
that copy, which is what goes into the archive: a file changed in OUT or
REPO while it packs is packed as it was checked, or refused. Two packings of
one build give the same archive, byte for byte: its entries are sorted,
owned by no one, dated 0 and compressed at a fixed preset. Once written, the
archive is read back and refused, and removed, if it holds a file the list
does not name, misses one it names, or holds an ELF file with a symbol
table; and it is published only where no file has appeared meanwhile.
"""

import argparse
import hashlib
import importlib.util
import json
import lzma
import os
import re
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
    "chrome-management-service": "the enterprise key management service, which the installer builds for "
    "itself and the browser never runs",
}

# The file of the build's version and identifier.
BUILD_FILE = "xrio-build.json"
# Where the archive holds the build's Persona library.
PERSONAS = "personas"
FONTS = "xrio_fonts"

# What the archive holds beyond the installer's files, with why.
XRIO_OWN = {
    "libffmpeg.so": "FFmpeg, which the build keeps in a library of its own beside chrome",
    f"{FONTS}/": "the fonts Sessions present, as browser/fonts/sources.txt lists them",
    f"{PERSONAS}/": "the Persona library for the build's Chromium version",
    BUILD_FILE: "the build's version, identifier and inputs",
}

# Chromium's Linux installer depends on this locale's pack (its BUILD.gn's
# packaging_files), though its module finds locales by what the build has.
REQUIRED_LOCALE = "locales/en-US.pak"

EXECUTABLE = 0o755
FOLDER = 0o755
REGULAR = 0o644
# xz's default preset, fixed here so that the archive does not change with
# the defaults of the system that packs it.
PRESET = 6

VERSION = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+")
SHA256 = re.compile(r"[0-9a-f]{64}")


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
    setuid sandbox and what LEFT_OUT names: the archive path of each file,
    and its File. An optional artifact the build lacks is left out; a
    required one it lacks is an error, as for the installer. A binary the
    installer takes as its stripped copy, NAME.stripped, which only its own
    targets build, is taken as NAME and stripped here."""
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
    if REQUIRED_LOCALE not in files:
        raise PackError(f"{out} has no {REQUIRED_LOCALE}, which Chromium's installer requires")
    return files


def read_sources(lines):
    """The fonts LINES of browser/fonts/sources.txt list: each file's path
    below xrio_fonts, and its SHA-256. A line is a path, a checksum and
    anything after them; blank lines and lines starting with # are none."""
    fonts = {}
    for line in lines:
        fields = line.split()
        if not fields or fields[0].startswith("#"):
            continue
        if len(fields) < 2 or not SHA256.fullmatch(fields[1]):
            raise PackError(f"browser/fonts/sources.txt: '{line.strip()}' gives no SHA-256 after its font")
        if fields[0] in fonts:
            raise PackError(f"browser/fonts/sources.txt lists {fields[0]} twice")
        fonts[fields[0]] = fields[1]
    return fonts


def font_files(out):
    """The fonts the build installed for Sessions, every file of xrio_fonts:
    which are the ones sources.txt lists is checked on their copies."""
    folder = out / FONTS
    if not folder.is_dir():
        raise PackError(f"{out} has no {FONTS}: build chrome with build.sh, which installs them")
    return {
        f"{FONTS}/{path.relative_to(folder).as_posix()}": File(path, REGULAR)
        for path in sorted(folder.rglob("*"))
        if path.is_file()
    }


def persona_files(repo):
    """The Persona library of REPO: which version it is for is checked on
    the copies."""
    folder = repo / "packages/engine/personas"
    entries = sorted(folder.glob("*.json"))
    if not entries:
        raise PackError(f"{folder} holds no Persona library entry")
    return {f"{PERSONAS}/{path.name}": File(path, REGULAR) for path in entries}


def plan(installer, repo, out):
    """Every file the archive holds but the build file, by its path in it:
    the installer's, then Xrio's own."""
    files = installer_files(installer, out)
    ffmpeg = out / "libffmpeg.so"
    if not ffmpeg.is_file():
        raise PackError(f"{out} has no libffmpeg.so, which a component build of FFmpeg needs beside chrome")
    files["libffmpeg.so"] = File(ffmpeg, EXECUTABLE, strip=True)
    files.update(font_files(out))
    files.update(persona_files(repo))
    return files


def read_record(out):
    """build.sh's record of the last build of chrome in OUT: its fields by
    name, each line a name and a value."""
    path = out / "XRIO_CHROME_BUILD.txt"
    if not path.is_file():
        raise PackError(f"{out} has no XRIO_CHROME_BUILD.txt: build chrome with build.sh")
    record = {}
    for line in path.read_text().splitlines():
        name, _, value = line.partition(" ")
        record.setdefault(name, value)
    if not re.fullmatch(r"[0-9a-f]{16}", record.get("inputs", "")) or not SHA256.fullmatch(record.get("chrome", "")):
        raise PackError(f"{path} names no inputs or no chrome: build chrome with build.sh")
    if record.get("variant") != "release":
        raise PackError(f"{path} is of a {record.get('variant')} build, not a release one")
    # build.sh writes it once the build has ended, after every file it built.
    record["written"] = path.stat().st_mtime_ns
    return record


def inputs_of(repo):
    """The hash of what a release build of REPO is made from."""
    result = subprocess.run(
        ["bash", str(repo / "infra/ci-runner/browser-inputs.sh"), str(repo), "release"],
        capture_output=True,
        text=True,
    )
    if result.returncode != 0:
        raise PackError(f"the browser inputs of {repo} cannot be hashed: {result.stderr.strip()}")
    return result.stdout.strip()


SHT_SYMTAB = 2
# More sections than any binary of Chromium's has by far; a count past it is
# no section table's.
MOST_SECTIONS = 1 << 16


def has_symbol_table(read):
    """Whether the ELF file whose bytes READ(offset, length) gives has a
    symbol table, which `strip` removes, read as its header says, of either
    class and byte order: none when it has no section header table. None
    for a file that is not ELF; refused for one whose section header table
    is cut short or counts more sections than MOST_SECTIONS."""
    header = read(0, 64)
    if len(header) < 52 or header[:4] != b"\x7fELF" or header[4] not in (1, 2) or header[5] not in (1, 2):
        return None
    order = "<" if header[5] == 1 else ">"
    wide = header[4] == 2
    if wide:
        if len(header) < 64:
            raise PackError("an ELF file's header is cut short")
        shoff, = struct.unpack_from(order + "Q", header, 0x28)
        shentsize, shnum = struct.unpack_from(order + "HH", header, 0x3A)
    else:
        shoff, = struct.unpack_from(order + "I", header, 0x20)
        shentsize, shnum = struct.unpack_from(order + "HH", header, 0x2E)
    if shoff == 0 or shentsize < 8:
        return False
    if shnum == 0:
        # More sections than the header's field holds: the first section's
        # size gives their number.
        first = read(shoff, shentsize)
        if len(first) < shentsize:
            raise PackError("an ELF file's section header table is cut short")
        shnum, = struct.unpack_from(order + ("Q" if wide else "I"), first, 0x20 if wide else 0x14)
        if shnum > MOST_SECTIONS:
            raise PackError(f"an ELF file counts {shnum} sections, more than {MOST_SECTIONS}")
        table = first + read(shoff + shentsize, shentsize * (shnum - 1)) if shnum else b""
    else:
        table = read(shoff, shentsize * shnum)
    if len(table) < shentsize * shnum:
        raise PackError("an ELF file's section header table is cut short")
    return any(struct.unpack_from(order + "I", table, index * shentsize + 4)[0] == SHT_SYMTAB for index in range(shnum))


def has_symbol_table_in(path):
    """has_symbol_table of the file at PATH."""
    with open(path, "rb") as file:
        def read(offset, length):
            file.seek(offset)
            return file.read(length)

        return has_symbol_table(read)


def identity(stat):
    """What tells a file's content changed: its file, size and time."""
    return (stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns)


def copy_hashed(source, target, built_before=None):
    """Copies SOURCE to TARGET: the SHA-256 of what it copied. With
    BUILT_BEFORE, a time in nanoseconds, SOURCE must be no newer, and the
    same file, size and time after the copy as before it."""
    target.parent.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256()
    with open(source, "rb") as reading, open(target, "xb") as writing:
        before = os.fstat(reading.fileno())
        if built_before is not None and before.st_mtime_ns > built_before:
            raise PackError(f"{source} is newer than the build's record: build again, and pack once it has ended")
        for block in iter(lambda: reading.read(1 << 20), b""):
            digest.update(block)
            writing.write(block)
    if built_before is not None and identity(os.stat(source)) != identity(before):
        raise PackError(f"{source} changed while it was packed: pack once no build runs in its directory")
    return digest.hexdigest()


def strip_in_place(path, name):
    """Strips PATH of its symbols, as Chromium's installer strips: refused if
    it still has a symbol table."""
    stripped = path.with_name(path.name + ".stripped")
    result = subprocess.run(["strip", "-o", str(stripped), str(path)], capture_output=True, text=True)
    if result.returncode != 0:
        raise PackError(f"strip failed for {name}: {result.stderr.strip()}")
    os.replace(stripped, path)
    if has_symbol_table_in(path) is not False:
        raise PackError(f"{name} is no ELF file without a symbol table once stripped")


def copy_and_check(files, tree, repo, out, record, version):
    """Copies FILES into TREE, by their archive paths, and checks the
    copies: those of OUT were built no later than its record, which is still
    as it was read, chrome is the one the record names, the fonts are those
    sources.txt lists with their checksums, and every Persona library entry
    is for VERSION. Then strips the binaries."""
    copied = {
        name: copy_hashed(file.source, tree / name, record["written"] if file.source.is_relative_to(out) else None)
        for name, file in files.items()
    }
    if read_record(out) != record:
        raise PackError(f"{out}'s build record changed while it was packed: pack once no build runs there")
    if copied["chrome"] != record["chrome"]:
        raise PackError("chrome is not the one build.sh recorded: build chrome with build.sh")
    with open(repo / "browser/fonts/sources.txt") as sources:
        listed = read_sources(sources)
    found = {name[len(FONTS) + 1 :]: sha256 for name, sha256 in copied.items() if name.startswith(f"{FONTS}/")}
    if set(found) != set(listed):
        missing, extra = sorted(set(listed) - set(found)), sorted(set(found) - set(listed))
        raise PackError(f"{FONTS} differs from browser/fonts/sources.txt: missing {missing}, not listed {extra}")
    for name, sha256 in sorted(found.items()):
        if sha256 != listed[name]:
            raise PackError(f"{FONTS}/{name} differs from its checksum in browser/fonts/sources.txt")
    for name in sorted(n for n in files if n.startswith(f"{PERSONAS}/")):
        with open(tree / name) as copy:
            said = json.load(copy).get("device", {}).get("browserVersion")
        if said != version:
            raise PackError(f"{name} is for browser version {said}, not the build's {version}")
    for name, file in sorted(files.items()):
        if file.strip:
            strip_in_place(tree / name, name)


def payload_identifier(tree, modes):
    """The identifier of what TREE ships: a hash of each file's path, mode
    and bytes, in sorted order."""
    digest = hashlib.sha256()
    for name in sorted(modes):
        file = hashlib.sha256()
        with open(tree / name, "rb") as content:
            for block in iter(lambda: content.read(1 << 20), b""):
                file.update(block)
        digest.update(f"{modes[name]:o} {file.hexdigest()} {name}\n".encode())
    return digest.hexdigest()[:16]


def tar_entry(name, kind, mode, size=0):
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


def write(archive, tree, modes):
    """Writes the archive of TREE's files, whose modes MODES gives by name:
    each folder before what it holds, every entry in sorted order."""
    names = sorted(modes)
    folders = sorted({str(parent) for name in names for parent in PurePosixPath(name).parents if str(parent) != "."})
    with lzma.open(archive, "xb", format=lzma.FORMAT_XZ, check=lzma.CHECK_CRC64, preset=PRESET) as compressed:
        with tarfile.open(fileobj=compressed, mode="w", format=tarfile.PAX_FORMAT) as tar:
            for folder in folders:
                tar.addfile(tar_entry(folder, tarfile.DIRTYPE, FOLDER))
            for name in names:
                with open(tree / name, "rb") as content:
                    size = os.fstat(content.fileno()).st_size
                    tar.addfile(tar_entry(name, tarfile.REGTYPE, modes[name], size), content)


def check(archive, expected):
    """Refuses ARCHIVE unless its files are EXPECTED's paths, no more and no
    fewer, it holds nothing but files and folders, and none of its ELF files
    has a symbol table: the archive's sizes by path."""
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
                # skipping a block at a time; behind what was read, the
                # bytes are read again from the member's start.
                nonlocal position
                if offset < position:
                    content.seek(0)
                    position = 0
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


def publish(partial, archive):
    """Gives PARTIAL the name ARCHIVE, only where no file has it: a link
    fails where one does, as a replacing rename would not."""
    try:
        os.link(partial, archive)
    except FileExistsError:
        raise PackError(f"{archive} exists already") from None


def pack(installer_path, repo, out, archive):
    """Packs the build in OUT into ARCHIVE: the archive's identifier, and
    the sizes of its files by their paths in it."""
    if archive.exists():
        raise PackError(f"{archive} exists already")
    version = (repo / "browser/chromium_version.txt").read_text().strip()
    if not VERSION.fullmatch(version):
        raise PackError(f"browser/chromium_version.txt holds '{version}', not a version")
    record = read_record(out)
    inputs = inputs_of(repo)
    if record["inputs"] != inputs:
        raise PackError(f"{out} holds a build of the inputs {record['inputs']}, not {repo}'s {inputs}: build again")
    files = plan(load_installer(installer_path), repo, out)
    # Beside the archive, which may be large, and gone however packing ends.
    with tempfile.TemporaryDirectory(prefix=".packing-", dir=archive.parent) as scratch:
        tree = Path(scratch) / "tree"
        copy_and_check(files, tree, repo, out, record, version)
        modes = {name: file.mode for name, file in files.items()}
        build = payload_identifier(tree, modes)
        said = {"version": version, "build": build, "inputs": inputs}
        (tree / BUILD_FILE).write_text(json.dumps(said, indent=2) + "\n")
        modes[BUILD_FILE] = REGULAR
        partial = Path(scratch) / "archive.tar.xz"
        write(partial, tree, modes)
        sizes = check(partial, modes)
        publish(partial, archive)
    return build, sizes


def main(arguments):
    parser = argparse.ArgumentParser(description="Pack a Linux release build of Xrio Browser.")
    parser.add_argument("installer", type=Path, help="chrome/installer/linux/common/installer.py of the checkout")
    parser.add_argument("repo", type=Path, help="the copy of this repository the build was made from")
    parser.add_argument("out", type=Path, help="the build's output directory")
    parser.add_argument("archive", type=Path, help="the .tar.xz to write")
    options = parser.parse_args(arguments)
    out = options.out.resolve()
    try:
        build, sizes = pack(options.installer, options.repo.resolve(), out, options.archive)
    except (PackError, OSError) as error:
        print(f"pack.py: {error}", file=sys.stderr)
        return 1
    print(f"archive {options.archive}: build {build}, {options.archive.stat().st_size} bytes")
    print(f"unpacked: {sum(sizes.values())} bytes in {len(sizes)} files")
    print(f"chrome: {(out / 'chrome').stat().st_size} bytes as built, {sizes['chrome']} stripped")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
