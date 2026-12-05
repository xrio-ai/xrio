# SPDX-License-Identifier: AGPL-3.0-only
"""Pack a Linux or Windows build of Xrio Browser into an archive of the form
`xrio browser update` downloads and unpacks. The release list carries
Linux archives alone so far: its writer refuses a Windows one.

    pack.py [--variant VARIANT] SRC REPO OUT ARCHIVE
    pack.py --list SRC OUT
    pack.py --library REPO FOLDER

SRC is the src directory of the Chromium checkout the build was made from,
with git on PATH, and depot_tools' gn for a Linux build; REPO the copy of
this repository whose browser/ it was made from; OUT the build's output
directory; ARCHIVE the .tar.xz to write, which must not exist. VARIANT is
release, the default, or dcheck, the browser/args file the build was made
with: no user gets a DCHECK build, but infra/ci-runner/stage-browser.sh
stages each build CI tests as it unpacks it from its archive, so that
pack.py alone decides what a stage holds and how its binaries are stripped.

With --list, it prints the files of OUT the archive takes from the build
itself, the installer's and libffmpeg.so, or a Windows build's as below,
one path in OUT per line, for a build of any variant, and writes nothing.
It chooses them as below, and of the checks below runs those of the choice
alone: build.sh's record names inputs and a chrome, its settings are no
newer than it, the files the installer requires are among what the build
made, every other file the list names is one too or one the packer names
as left out, and the build made no pseudo-locale pack. The rest, the inputs,
chrome's checksum and each file's time, are the packing's. Staging lists
the files to hold them to its own checks while it runs the build's native
tests, before it packs the build.

With --library, it writes into FOLDER, which must not exist, what an
archive of REPO's browser version carries of its Persona library: its
personas/, chosen, copied and checked as below, and an xrio-build.json
that gives the version and the library's Persona schema alone. It needs no
build, so that a test of a commit can load the library its archive would
carry with that commit's Engine before any build is made.

The build is the one build.sh recorded last in OUT/XRIO_CHROME_BUILD.txt:
its inputs, as infra/ci-runner/browser-inputs.sh hashes them for VARIANT
and the target system the record names, must be REPO's, its variant
VARIANT, its chrome the one recorded there, and a Windows build's
chrome.dll too; no file of OUT the archive takes may be newer than the
record or change while it is copied, and the record must read the same
once every file is copied. So an output directory with a chrome left from
another version or other patches is refused, and so is one that a build
started while it packs changes.

The archive's xrio-build.json gives the build's Chromium version, its
variant, by which the release list's writer refuses a DCHECK build's
archive, those inputs, the Persona schema its library is in, the
schemaVersion every device of it gives, which the list says of the archive
so that a release that reads another schema is told so before it downloads
the archive, and the archive's identifier: a hash of those inputs
and of everything else the archive ships, each file's path, mode and bytes,
the Persona library among them, but not of xrio-build.json itself. So any
change to the files it ships or to what they were built from, a rebuild of
one Chromium version or a library corrected for it, gives another
identifier, and two packings of one build give the same.

The archive holds the files Chromium's installer installs in Chrome's own
folder, its binaries and resources, as its InstallerConfig, in Chromium's
chrome/installer/linux/common/installer.py, lists them for this build, with
their modes, binaries stripped; none of what it adds to a desktop, as icons,
a wrapper script or a menu entry. A file the installer lists goes in only
if this build makes it: if `gn desc OUT //chrome:chrome runtime_deps` names
it among what chrome needs to run. gn answers that by evaluating SRC's
build files again with OUT's args.gn, so it names what this build made only
while SRC is the checkout as it was built and args.gn the build's own: it
and build.ninja, which gn gen writes from it, must be no newer than the
record: settings written again since the build, as `build.sh --gen-only`
writes them, may name files that build did not make. A file the installer
lists that gn does not name is no file this build made, as one an earlier
build left in OUT, which the installer would find there: it refuses the
build, by name, before anything is copied, unless LEFT_OUT_ON_LINUX names
it with why, as it names the pseudo-locales' packs, which an output
directory may still hold from a build made before they were turned off.
So no file the list names is left out without a word, and none an earlier
build left goes in. An artifact the installer marks optional that OUT
lacks is passed over, as the installer passes over it, and a required one
OUT lacks is refused. Of the files the installer lists, the archive also
leaves out what LEFT_OUT names and the setuid sandbox, which an archive a
user unpacks cannot install with its owner and mode. So on a host that
restricts unprivileged user namespaces, as Ubuntu 23.10 and later do with
AppArmor, the archive's browser does not start until an AppArmor profile
allows it, which `xrio browser apparmor-profile` writes for the browser
xrio runs, with the two commands an administrator runs to install and load
it. A pseudo-locale's pack the build made refuses the build: Chromium makes
them to test its translations, Google Chrome's Linux package ships none,
and it is the build that leaves them out, with enable_pseudolocales set to
false, not the list. To those files it adds Xrio's own, as XRIO_OWN names
them: libffmpeg.so only if gn names it too, and the fonts of xrio_fonts
exactly as browser/fonts/sources.txt lists them, with their checksums,
which build.sh holds that folder to. Nothing else of the output directory
goes in.

A Windows build, whose record names target_os win, is packed by Chromium's
Windows installer list instead, Chromium's chrome/installer/mini_installer/
chrome.release: of its sections, those Chromium's own archive step takes
for this build, as gn gen wrote that step's command line in OUT's
toolchain.ninja; of their files, those chrome's runtime dependencies name,
which gn gen writes for that step, as the Linux list is held to what gn
names; and of those, all but what LEFT_OUT_ON_WINDOWS names, each with why.
A file of OUT the list names that the dependencies do not refuses the
build, by name, unless LEFT_OUT_ON_WINDOWS names it, by the one function
that holds the Linux list to the same rule; and a file both name that OUT
lacks is refused. A name of those sections that matches no file of OUT and
nothing the dependencies name refuses the build too, unless
NOT_MADE_ON_WINDOWS names it, with why no Windows build of Xrio Browser
makes it, or LEFT_OUT_ON_WINDOWS does, since the archive goes without it
either way: the list marks none of its names as optional, as the Linux
installer marks its artifacts, and Chromium's own step passes over such a
name. A wildcard may match nothing. No gn runs, since on a Windows output
it would evaluate the build files again, which needs Microsoft's toolchain
set up and copies its files into OUT once more: toolchain.ninja, like
args.gn and build.ninja, and the runtime dependencies must be no newer
than the record. The archive keeps the build's own layout, every file where
the build wrote it, as chrome.exe finds chrome.dll beside it when it has no
folder named for its version. Its binaries are taken as built, since the
build writes their symbols, where it writes any, into .pdb files the list
does not name. To them it adds the Persona library and the build file, and
no fonts, since a Session on Windows presents the machine's own.

Either list is read from SRC's history at the revision the record names
as the build's source, as the build compiled it, not from the checkout as
it stands: a checkout moved on since the build, while OUT still holds it,
may list fewer files, and would have the build packed without them.

No archive holds a file MICROSOFT_FILES names, which Chromium's build copies
into a Windows output from Microsoft's toolchain: Xrio ships none of that
toolchain. A list that takes one is refused before any file is copied or
listed, and the archive is checked for them again once it is written.

Every file is copied once, hashed as it is copied, and every check reads
that copy, which is what goes into the archive: a file changed in OUT or
REPO while it packs is packed as it was checked, or refused. Two packings of
one build give the same archive, byte for byte: its entries are sorted,
owned by no one, dated 0 and compressed at a fixed preset. Once written, the
archive is read back and refused, and removed, if it holds a file the list
does not name, misses one it names, holds an ELF file with a symbol table
or a file MICROSOFT_FILES names; and it is published only where no file has
appeared meanwhile.
"""

import argparse
import configparser
import fnmatch
import hashlib
import json
import lzma
import os
import re
import shlex
import struct
import subprocess
import sys
import tarfile
import tempfile
import types
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import NamedTuple, Optional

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
    BUILD_FILE: "the build's version, identifier, variant, inputs and Persona schema",
}

# Chromium's Linux installer module, whose InstallerConfig lists what its
# package installs.
INSTALLER = "chrome/installer/linux/common/installer.py"

# Chromium's list of what its Windows installer installs, and its archive
# step's script, which gn gen gives the list's sections to take for a build.
RELEASE_LIST = "chrome/installer/mini_installer/chrome.release"
ARCHIVE_STEP = "../../chrome/tools/build/win/create_installer_archive.py"

# What Chromium's Windows installer list names that the archive leaves out,
# by its path in the output directory, with why.
LEFT_OUT_ON_WINDOWS = {
    "d3dcompiler_47.dll": "Microsoft's Direct3D shader compiler, which the build copies from Microsoft's toolchain: "
    "where the browser's folder has none, the browser loads Windows's own (ui/gl/init/gl_initializer_win.cc)",
    "Logo.png": "the Start menu tile's image, which only the VisualElementsManifest.xml that Chromium's installer "
    "writes points to: an archive has no installer",
    "SmallLogo.png": "the Start menu tile's small image, which only the VisualElementsManifest.xml that Chromium's "
    "installer writes points to: an archive has no installer",
}

# The names of Chromium's Windows installer list that no Windows build of
# Xrio Browser makes, which therefore match no file, with why. The list marks
# none of its names as optional, as the Linux installer marks its artifacts,
# and Chromium's own archive step passes over a name that matches nothing.
NOT_MADE_ON_WINDOWS = {
    "chrome_child.dll": "a library of earlier Chromium versions, which no target of Chromium builds any more",
    "chrome_renderer.dll": "made only with enable_separate_renderer_binary, false by default "
    "(content/public/common/features.gni), as Xrio Browser's settings leave it",
    "libLiteRtWebGpuAccelerator.dll": "made only with enable_ml_internal, which needs "
    "build_with_internal_optimization_guide (services/on_device_model/on_device_model.gni)",
    "optimization_guide_internal.dll": "made only with build_with_internal_optimization_guide, which is "
    "is_chrome_branded, Google Chrome's own builds (components/optimization_guide/features.gni)",
}

# The files Chromium's build copies into a Windows output from Microsoft's
# toolchain, by their names in lower case: the shader compiler, the
# debugger's and the C++ runtime's.
MICROSOFT_FILES = (
    "d3dcompiler_47.dll", "dbgcore.dll", "dbghelp.dll", "symsrv.dll", "msdia140.dll", "msvcp140.dll",
    "msvcp140_atomic_wait.dll", "vccorlib140.dll", "vcruntime140.dll", "vcruntime140_1.dll",
)

# The executable build.sh records, by the target system its record names.
EXECUTABLES = {"linux": "chrome", "win": "chrome.exe"}

# Chromium's Linux installer depends on this locale's pack (its BUILD.gn's
# packaging_files), though its module finds locales by what the build has.
# Its Windows archive step requires it too.
REQUIRED_LOCALE = "locales/en-US.pak"

# Chromium's pseudo-locales, as build/config/locales.gni lists them, whose
# packs it makes, with a gendered form of each, as en-XA_FEMININE.pak, unless
# enable_pseudolocales is false.
PSEUDO_LOCALES = ("ar-XB", "en-XA")
GENDERED_FORMS = ("", "_FEMININE", "_MASCULINE", "_NEUTER")

# What Chromium's Linux installer lists that chrome's runtime dependencies do
# not name and the archive leaves out, by its path in the output directory,
# with why. Beside LEFT_OUT, which names what the archive leaves out whatever
# gn names, by the name the installer installs it under.
LEFT_OUT_ON_LINUX = {
    f"locales/{locale}{form}.pak": "a pseudo-locale's pack, which no build of Xrio Browser makes, with "
    "enable_pseudolocales set to false: one in an output directory is an earlier build's leftover"
    for locale in PSEUDO_LOCALES
    for form in GENDERED_FORMS
}

EXECUTABLE = 0o755
FOLDER = 0o755
REGULAR = 0o644
# xz's default preset, fixed here so that the archive does not change with
# the defaults of the system that packs it.
PRESET = 6

VERSION = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+")
SHA256 = re.compile(r"[0-9a-f]{64}")
# A Git commit's name, by SHA-1 or by SHA-256.
REVISION = re.compile(r"[0-9a-f]{40}(?:[0-9a-f]{24})?")


class PackError(Exception):
    """The build cannot be packed, or its archive is not what it should be."""


@dataclass(frozen=True)
class File:
    """One file of the archive: where it comes from, its mode, and whether
    its symbols are stripped as it goes in."""

    source: Path
    mode: int
    strip: bool = False


def at_source(src, record, path):
    """The text of PATH, a file of the Chromium checkout whose src is SRC, at
    the revision RECORD names as the build's source: as the build compiled
    it, whatever the checkout holds now."""
    try:
        result = subprocess.run(
            ["git", "-C", str(src), "cat-file", "blob", f"{record.source}:{path}"], capture_output=True
        )
    except FileNotFoundError:
        raise PackError("git is not on PATH") from None
    if result.returncode != 0:
        raise PackError(
            f"{src} has no {path} at {record.source}, the revision the build's record names: "
            f"{result.stderr.decode(errors='replace').strip()}"
        )
    return result.stdout.decode()


def installer_of(src, record):
    """Chromium's Linux installer module in the checkout whose src is SRC, as
    the build whose record is RECORD compiled it, which needs nothing but
    Python's own library. Compiled from its text, so that no compiled copy
    is written beside it in the checkout."""
    module = types.ModuleType("chromium_linux_installer")
    module.__file__ = str(src / INSTALLER)
    exec(compile(at_source(src, record, INSTALLER), module.__file__, "exec"), module.__dict__)
    return module


def runtime_deps(src, out):
    """The files of OUT that the build graph in SRC makes for chrome to run,
    as `gn desc` names them, by their paths in OUT: what it names in the
    source tree, as ../../, is none of them."""
    try:
        result = subprocess.run(
            ["gn", "desc", os.path.relpath(out, src), "//chrome:chrome", "runtime_deps"],
            cwd=src,
            capture_output=True,
            text=True,
        )
    except FileNotFoundError:
        raise PackError("gn is not on PATH: put depot_tools on it") from None
    if result.returncode != 0:
        raise PackError(f"gn desc of chrome's runtime dependencies failed: {result.stdout.strip()} {result.stderr.strip()}")
    return made_of(result.stdout.splitlines())


def made_of(lines):
    """The files of an output directory that LINES, runtime dependencies as
    gn names them, name by their paths there: what they name in the source
    tree, as ../../, is none of them."""
    made = set()
    for line in lines:
        entry = line.strip()
        if entry and not entry.startswith("../"):
            made.add(str(PurePosixPath(entry)))
    return made


def generated_lines(path, written):
    """The lines of PATH, a file gn gen wrote for the build whose record was
    written at WRITTEN: refused if the file, as it was read, is newer than
    the record. Its time is read from the file opened, once it is read, so
    that a file written again after any earlier look at its path, or while
    it is read, is refused rather than read as the build's."""
    with open(path) as file:
        lines = file.read().splitlines()
        if os.fstat(file.fileno()).st_mtime_ns > written:
            raise PackError(f"{path} is newer than the build's record: build again, and pack once it has ended")
    return lines


def archive_step(out, written):
    """The options gn gen gave Chromium's Windows installer archive step for
    the build in OUT, whose record was written at WRITTEN, from the one
    command in its toolchain.ninja that runs ARCHIVE_STEP, read as that
    script reads them."""
    commands = []
    for line in generated_lines(out / "toolchain.ninja", written):
        command = line.strip()
        if command.startswith("command = ") and ARCHIVE_STEP in command:
            words = shlex.split(command[len("command = ") :])
            if ARCHIVE_STEP in words:
                commands.append(words[words.index(ARCHIVE_STEP) + 1 :])
    if len(commands) != 1:
        raise PackError(f"{out / 'toolchain.ninja'} runs Chromium's installer archive step {len(commands)} times, not once")
    parser = argparse.ArgumentParser(add_help=False, allow_abbrev=False)
    for name in ("distribution", "enable_hidpi", "include_snapshotblob", "include_dxc", "component_build",
                 "component_ffmpeg_build", "use_static_angle", "chrome_runtime_deps"):
        parser.add_argument(f"--{name}", default="")
    options, _ = parser.parse_known_args(commands[0])
    if not options.chrome_runtime_deps:
        raise PackError(f"{out / 'toolchain.ninja'} gives Chromium's installer archive step no runtime dependencies")
    return options


def sections_of(step, listed):
    """The sections of LISTED, Chromium's Windows installer list, that its
    archive step with the options STEP takes, as CopyAllFilesToStagingDir in
    its script takes them."""
    sections = ["GENERAL"]
    distribution = step.distribution[1:] if step.distribution.startswith("_") else step.distribution
    if listed.has_section(distribution.upper()):
        sections.append(distribution.upper())
    for option, section in (("enable_hidpi", "HIDPI"), ("include_snapshotblob", "SNAPSHOTBLOB"), ("include_dxc", "DXC")):
        if getattr(step, option) == "1":
            sections.append(section)
    if step.component_build != "1" and step.component_ffmpeg_build == "1":
        sections.append("FFMPEG")
    return sections


def matches(pattern, name):
    """Whether NAME, a path, matches PATTERN, a name of the installer list
    with / for \\, in any case, as the archive step globs the list's names,
    which its parser makes lower case: a wildcard matches within one folder
    of the path, and, as glob's does, no name that starts with a dot unless
    the pattern's part does."""
    parts, names = pattern.lower().split("/"), name.lower().split("/")
    return len(parts) == len(names) and all(
        fnmatch.fnmatchcase(n, p) and (p.startswith(".") or not n.startswith(".")) for p, n in zip(parts, names)
    )


def found_in(out, pattern):
    """The files of OUT that PATTERN, a name of the installer list with /
    for \\, matches as matches() does, by their paths there, as the archive
    step globs the list's names in the build's folder: found folder by
    folder, so that only the folders the pattern reaches are read."""
    found = [""]
    parts = pattern.split("/")
    for depth, part in enumerate(parts):
        last = depth == len(parts) - 1
        reached = []
        for folder in found:
            try:
                with os.scandir(out / folder) as entries:
                    for entry in entries:
                        if matches(part, entry.name) and (entry.is_file() if last else entry.is_dir()):
                            reached.append(f"{folder}/{entry.name}" if folder else entry.name)
            except (FileNotFoundError, NotADirectoryError):
                continue
        found = reached
    return found


def windows_files(src, out, record):
    """The files of the Windows build in OUT, whose record is RECORD, that
    Chromium's Windows installer list in SRC, as the build compiled it,
    names in the sections its archive step takes, as taken_of_list takes
    them with LEFT_OUT_ON_WINDOWS: the path of each in OUT, which is its
    path in the archive, and its File. Such a file that OUT lacks, a name
    of those sections that matches nothing in OUT or the dependencies and
    that neither NOT_MADE_ON_WINDOWS nor LEFT_OUT_ON_WINDOWS names, or a
    missing chrome.exe, chrome.dll or English locale, is an error."""
    step = archive_step(out, record.written)
    try:
        made = made_of(generated_lines(out / step.chrome_runtime_deps, record.written))
    except FileNotFoundError:
        raise PackError(f"{out} has no {step.chrome_runtime_deps}: build chrome with build.sh") from None
    release_list = configparser.ConfigParser(interpolation=None)
    release_list.read_string(at_source(src, record, RELEASE_LIST), source=RELEASE_LIST)
    # Names the archive goes without whether or not the build made them, by
    # pattern: the list's parser gives its names in lower case.
    not_made = {name.lower() for name in NOT_MADE_ON_WINDOWS} | {name.lower() for name in LEFT_OUT_ON_WINDOWS}
    listed = set()
    unmatched = []
    for section in sections_of(step, release_list):
        for option in release_list.options(section):
            # A build with ANGLE linked in makes its libraries for tests alone.
            if step.use_static_angle == "True" and option in ("libegl.dll", "libglesv2.dll"):
                continue
            pattern = option.replace("\\", "/")
            found = set(found_in(out, pattern)) | {name for name in made if matches(pattern, name)}
            # A wildcard names a folder's or a version's files, which may be
            # none; a name names one file.
            if not found and not any(character in option for character in "*?[") and pattern not in not_made:
                unmatched.append(f"{option} in {section}")
            listed |= found
    if unmatched:
        raise PackError(
            f"Chromium's installer list names files that are neither in {out} nor named by chrome's runtime "
            f"dependencies: {sorted(unmatched)}: build chrome with build.sh, or name each, with why, among what pack.py "
            "knows no Windows build of Xrio Browser makes"
        )
    files = {}
    for name in taken_of_list(listed, made, LEFT_OUT_ON_WINDOWS):
        path = out / name
        if not path.is_file():
            raise PackError(f"{out} has no {name}, which this build makes and Chromium's installer list names")
        files[name] = File(path, EXECUTABLE if name.endswith((".exe", ".dll")) else REGULAR)
    # A list that names chrome.exe and chrome.dll has either refused above
    # when it lacks one; this holds for the English locale, which a wildcard
    # names, and for a list that stops naming either.
    for required in ("chrome.exe", "chrome.dll", REQUIRED_LOCALE):
        if required not in files:
            raise PackError(f"{required}, which Chromium's installer list names, is not a file this build makes")
    return files


def taken_of_list(listed, made, left_out):
    """What an archive takes of LISTED, the paths in an output directory of
    the files an installer's list names there, on either system: the listed
    files MADE names, less those LEFT_OUT names, sorted, where MADE is what
    chrome's runtime dependencies name there. A listed file MADE does not
    name is no file this build made, as one an earlier build left, or one a
    later Chromium's dependencies stop naming: it stays out only where
    LEFT_OUT names it, with why, and any other refuses the list, by name,
    before anything is copied, so that no file the list names is left out
    without a word. A pseudo-locale's pack MADE names refuses the build:
    Chromium makes them to test its translations, Chrome ships none, and it
    is the build that leaves them out, with enable_pseudolocales set to
    false, not the list."""
    for name in sorted(listed):
        if name in made and name.startswith("locales/") and pseudo_locale(name):
            raise PackError(
                f"{name} is a pseudo-locale's pack, which Chrome does not ship: "
                "build with enable_pseudolocales = false, as browser/args/common.gn sets it"
            )
    unnamed = sorted(name for name in listed if name not in made and name not in left_out)
    if unnamed:
        raise PackError(
            f"the installer's list names files that chrome's runtime dependencies do not, so this build did not "
            f"make them: {unnamed}: pack a build whose output directory holds none of them, or name each, with "
            "why, among what pack.py leaves out"
        )
    return sorted(name for name in listed if name in made and name not in left_out)


def pseudo_locale(path):
    """Whether PATH is the pack of a pseudo-locale, or of a gendered form of
    one."""
    return PurePosixPath(path).stem.split("_")[0] in PSEUDO_LOCALES


def installer_files(installer, out, made):
    """What the installer installs in Chrome's folder for the build in OUT,
    as its InstallerConfig lists it for an unbranded build, without the
    setuid sandbox and what LEFT_OUT names, as taken_of_list takes it with
    MADE, the files this build makes, and LEFT_OUT_ON_LINUX: the archive
    path of each file, and its File. An optional artifact the build lacks is
    left out; a required one it lacks, or a required folder that holds
    nothing this build makes, is an error. The installer lists locale packs
    by what OUT holds. A binary the installer takes as its stripped copy,
    NAME.stripped, which only its own targets build, is taken as NAME and
    stripped here."""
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
    # Each listed file by its path in OUT: its path in the archive, and its
    # File.
    listed = {}
    required_folders = []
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
            for found in (p for p in sorted(path.rglob("*")) if p.is_file()):
                library = found.name.endswith(".so") or ".so." in found.name
                listed[found.relative_to(out).as_posix()] = (
                    str(destination / found.relative_to(path).as_posix()),
                    File(found, EXECUTABLE if library else REGULAR),
                )
            if not artifact.is_optional:
                required_folders.append(source)
        else:
            listed[source] = (str(destination), File(path, artifact.mode, strip))
    taken = taken_of_list(listed, made, LEFT_OUT_ON_LINUX)
    for folder in required_folders:
        if not any(name.startswith(f"{folder}/") for name in taken):
            raise PackError(f"{folder}, which Chromium's installer requires, holds nothing this build makes")
    files = dict(listed[name] for name in taken)
    if REQUIRED_LOCALE not in files:
        if not (out / REQUIRED_LOCALE).exists():
            raise PackError(f"{out} has no {REQUIRED_LOCALE}, which Chromium's installer requires")
        # The installer lists locale packs by what OUT holds, so one there is
        # taken or already refused: this holds only if it stops doing so.
        raise PackError(f"Chromium's installer does not list {REQUIRED_LOCALE}, which it requires")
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


def build_files(installer, out, made):
    """The files the archive takes from the build itself, by their paths in
    it: the installer's, then libffmpeg.so."""
    files = installer_files(installer, out, made)
    ffmpeg = out / "libffmpeg.so"
    if not ffmpeg.is_file():
        raise PackError(f"{out} has no libffmpeg.so, which a component build of FFmpeg needs beside chrome")
    if "libffmpeg.so" not in made:
        raise PackError("libffmpeg.so, which a component build of FFmpeg needs beside chrome, is not a file this build makes")
    files["libffmpeg.so"] = File(ffmpeg, EXECUTABLE, strip=True)
    return files


def taken_from_build(src, out, record):
    """The files the archive takes from the build in OUT, whose record is
    RECORD, by their paths in it: by Chromium's Windows installer list for a
    Windows build, and otherwise by its Linux installer, with libffmpeg.so."""
    if record.system == "win":
        files = windows_files(src, out, record)
    else:
        files = build_files(installer_of(src, record), out, runtime_deps(src, out))
    refuse_microsoft_files(files)
    return files


def refuse_microsoft_files(names):
    """Refuses NAMES, paths in an archive, if any is a file MICROSOFT_FILES
    names, in any case and in any folder: before anything is copied or
    listed, as check() refuses an archive holding one once it is written."""
    microsoft = sorted(name for name in names if PurePosixPath(name).name.lower() in MICROSOFT_FILES)
    if microsoft:
        raise PackError(f"the build's list takes files of Microsoft's toolchain: {microsoft}")


def plan(src, repo, out, record):
    """Every file the archive holds but the build file, by its path in it:
    the build's, then a Linux build's fonts, then the Persona library."""
    files = taken_from_build(src, out, record)
    if record.system == "linux":
        files.update(font_files(out))
    files.update(persona_files(repo))
    return files


class FileIdentity(NamedTuple):
    """What tells a file changed: which file it is, its size and its time,
    in nanoseconds."""

    device: int
    inode: int
    size: int
    modified: int


@dataclass(frozen=True)
class Record:
    """build.sh's record of the last build of chrome in an output directory:
    the inputs and chrome's SHA-256 it names, the revision of src it
    compiled, the target system, linux or win, chrome.dll's SHA-256 for a
    Windows build, and its text and file, by which it is told from a record
    written since."""

    inputs: str
    chrome: str
    source: str
    system: str
    chrome_dll: Optional[str]
    text: bytes
    file: FileIdentity

    @property
    def written(self):
        """When build.sh wrote it, in nanoseconds: once the build had ended,
        after every file it built."""
        return self.file.modified


def read_record(out, variant):
    """build.sh's record of the last build of chrome in OUT, whose lines are
    each a name and a value, naming its inputs, chrome's SHA-256 and the
    revision of src it compiled once each: a build of VARIANT, or of any
    variant when VARIANT is None."""
    path = out / "XRIO_CHROME_BUILD.txt"
    try:
        with open(path, "rb") as file:
            stat = os.fstat(file.fileno())
            text = file.read()
    except FileNotFoundError:
        raise PackError(f"{out} has no XRIO_CHROME_BUILD.txt: build chrome with build.sh") from None
    fields = {}
    for line in text.decode(errors="replace").splitlines():
        name, _, value = line.partition(" ")
        fields.setdefault(name, []).append(value)
    inputs, chrome, sources, variants, systems, dlls = (
        fields.get(name, []) for name in ("inputs", "chrome", "source", "variant", "target_os", "chrome_dll")
    )
    if not (len(inputs) == len(chrome) == 1 and re.fullmatch(r"[0-9a-f]{16}", inputs[0]) and SHA256.fullmatch(chrome[0])):
        raise PackError(f"{path} names no inputs or no chrome: build chrome with build.sh")
    if not (len(sources) == 1 and REVISION.fullmatch(sources[0])):
        raise PackError(f"{path} names no source revision: build chrome with build.sh")
    if variant is not None and variants != [variant]:
        raise PackError(f"{path} is of a {' '.join(variants) or 'unnamed'} build, not a {variant} one")
    # build.sh names the target system only for a Windows build.
    if systems not in ([], ["win"]):
        raise PackError(f"{path} names the target system {' '.join(systems)}, which pack.py does not pack")
    system = "win" if systems else "linux"
    chrome_dll = None
    if system == "win":
        if not (len(dlls) == 1 and SHA256.fullmatch(dlls[0])):
            raise PackError(f"{path} names no chrome.dll: build chrome with build.sh")
        chrome_dll = dlls[0]
    return Record(inputs[0], chrome[0], sources[0], system, chrome_dll, text, file_identity(stat))


# The settings build.sh writes for gn, which `gn desc` evaluates the build
# files with, and the file gn gen writes from them, without which `gn desc`
# takes OUT for no build directory. A Windows build's list also reads
# toolchain.ninja, where gn gen writes the installer's archive step.
GRAPH = ("args.gn", "build.ninja")
WINDOWS_GRAPH = GRAPH + ("toolchain.ninja",)


def check_graph(out, written, system):
    """Refuses OUT unless its settings are the ones of the build for SYSTEM
    whose record was written at WRITTEN: no file of GRAPH, or of
    WINDOWS_GRAPH for a Windows build, newer than the record. Settings
    written again since, by `build.sh --gen-only` or by hand, may have gn
    name files that build did not make, which an earlier build left there."""
    for name in WINDOWS_GRAPH if system == "win" else GRAPH:
        try:
            generated = os.stat(out / name).st_mtime_ns
        except FileNotFoundError:
            raise PackError(f"{out} has no {name}: build chrome with build.sh") from None
        if generated > written:
            raise PackError(f"{out / name} is newer than the build's record: build again, and pack or stage the build once it has ended")


def inputs_of(repo, variant, system):
    """The hash of what a build of REPO's VARIANT for SYSTEM is made from."""
    result = subprocess.run(
        ["bash", str(repo / "infra/ci-runner/browser-inputs.sh"), str(repo), variant] + (["win"] if system == "win" else []),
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


def file_identity(stat):
    """The FileIdentity of the file STAT describes."""
    return FileIdentity(stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns)


class Copied(NamedTuple):
    """What copy_hashed copied: its SHA-256 and its length."""

    sha256: str
    length: int


def copy_hashed(source, target, built_before=None):
    """Copies SOURCE to TARGET: what it copied, as Copied. With
    BUILT_BEFORE, a time in nanoseconds, SOURCE must be no newer, and the
    same file, size and time after the copy as before it."""
    target.parent.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256()
    length = 0
    with open(source, "rb") as reading, open(target, "xb") as writing:
        before = os.fstat(reading.fileno())
        if built_before is not None and before.st_mtime_ns > built_before:
            raise PackError(f"{source} is newer than the build's record: build again, and pack once it has ended")
        for block in iter(lambda: reading.read(1 << 20), b""):
            digest.update(block)
            length += len(block)
            writing.write(block)
    if built_before is not None and file_identity(os.stat(source)) != file_identity(before):
        raise PackError(f"{source} changed while it was packed: pack once no build runs in its directory")
    return Copied(digest.hexdigest(), length)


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
    as it was read, chrome, and a Windows build's chrome.dll, are the ones
    the record names, a Linux build's fonts are those sources.txt lists with
    their checksums, and every Persona library entry is for VERSION, in one
    Persona schema. Then strips the binaries. Gives the length of chrome as
    it was copied, before it was stripped, and that schema."""
    copied = {
        name: copy_hashed(file.source, tree / name, record.written if file.source.is_relative_to(out) else None)
        for name, file in files.items()
    }
    if read_record(out, variant=None) != record:
        raise PackError(f"{out}'s build record changed while it was packed: pack once no build runs there")
    hashes = {name: copy.sha256 for name, copy in copied.items()}
    executable = EXECUTABLES[record.system]
    if hashes[executable] != record.chrome:
        raise PackError(f"{executable} is not the one build.sh recorded: build chrome with build.sh")
    if record.chrome_dll is not None and hashes["chrome.dll"] != record.chrome_dll:
        raise PackError("chrome.dll is not the one build.sh recorded: build chrome with build.sh")
    if record.system == "linux":
        check_fonts(repo, hashes)
    schema = library_schema(tree, files, version)
    for name, file in sorted(files.items()):
        if file.strip:
            strip_in_place(tree / name, name)
    return copied[executable].length, schema


def check_fonts(repo, hashes):
    """Refuses the fonts among HASHES, the SHA-256 of each copied file by its
    archive path, unless they are those REPO's sources.txt lists, with their
    checksums."""
    with open(repo / "browser/fonts/sources.txt") as sources:
        listed = read_sources(sources)
    found = {name[len(FONTS) + 1 :]: sha256 for name, sha256 in hashes.items() if name.startswith(f"{FONTS}/")}
    if set(found) != set(listed):
        missing, extra = sorted(set(listed) - set(found)), sorted(set(found) - set(listed))
        raise PackError(f"{FONTS} differs from browser/fonts/sources.txt: missing {missing}, not listed {extra}")
    for name, sha256 in sorted(found.items()):
        if sha256 != listed[name]:
            raise PackError(f"{FONTS}/{name} differs from its checksum in browser/fonts/sources.txt")


def library_schema(tree, files, version):
    """Checks the copies in TREE of the Persona library's entries among
    FILES: every one is for VERSION, in one Persona schema, which it gives."""
    schemas = set()
    for name in sorted(n for n in files if n.startswith(f"{PERSONAS}/")):
        with open(tree / name) as copy:
            device = json.load(copy).get("device", {})
        if device.get("browserVersion") != version:
            raise PackError(f"{name} is for browser version {device.get('browserVersion')}, not the build's {version}")
        schema = device.get("schemaVersion")
        if type(schema) is not int or schema < 1:
            raise PackError(f"{name} gives no Persona schema version, as a whole number from 1")
        schemas.add(schema)
    if len(schemas) != 1:
        raise PackError(f"the Persona library is in more than one Persona schema: {sorted(schemas)}")
    return schemas.pop()


def payload_identifier(inputs, tree, modes):
    """The identifier of a build of INPUTS that ships TREE: a hash of the
    inputs, then of each file's path, mode and bytes, in sorted order."""
    digest = hashlib.sha256(f"inputs {inputs}\n".encode())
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
    """Refuses ARCHIVE unless it holds no file MICROSOFT_FILES names, its
    files are EXPECTED's paths, no more and no fewer, it holds nothing but
    files and folders, and none of its ELF files has a symbol table: the
    archive's sizes by path."""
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
    microsoft = sorted(name for name in sizes if PurePosixPath(name).name.lower() in MICROSOFT_FILES)
    if microsoft:
        raise PackError(f"{archive} holds files of Microsoft's toolchain: {microsoft}")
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


def browser_version(repo):
    """The Chromium version REPO's browser/ is made for."""
    version = (repo / "browser/chromium_version.txt").read_text().strip()
    if not VERSION.fullmatch(version):
        raise PackError(f"browser/chromium_version.txt holds '{version}', not a version")
    return version


def write_library(repo, folder):
    """Writes into FOLDER, which must not exist, the Persona library an
    archive of REPO carries, chosen, copied and checked as packing does,
    and the build file's version and Persona schema: that schema."""
    version = browser_version(repo)
    files = persona_files(repo)
    folder.mkdir()
    for name, file in files.items():
        copy_hashed(file.source, folder / name)
    schema = library_schema(folder, files, version)
    build_file = {"version": version, "personaSchema": schema}
    (folder / BUILD_FILE).write_text(json.dumps(build_file, indent=2) + "\n")
    return schema


def pack(src, repo, out, archive, variant="release"):
    """Packs the build of VARIANT in OUT into ARCHIVE: the archive's
    identifier, the sizes of its files by their paths in it, the path of
    chrome's executable in it, and its size as it was built."""
    if archive.exists():
        raise PackError(f"{archive} exists already")
    version = browser_version(repo)
    record = read_record(out, variant)
    inputs = inputs_of(repo, variant, record.system)
    if record.inputs != inputs:
        raise PackError(f"{out} holds a build of the inputs {record.inputs}, not {repo}'s {inputs}: build again")
    check_graph(out, record.written, record.system)
    files = plan(src, repo, out, record)
    # Beside the archive, which may be large, and gone however packing ends.
    with tempfile.TemporaryDirectory(prefix=".packing-", dir=archive.parent) as scratch:
        tree = Path(scratch) / "tree"
        built, persona_schema = copy_and_check(files, tree, repo, out, record, version)
        modes = {name: file.mode for name, file in files.items()}
        build = payload_identifier(inputs, tree, modes)
        build_file = {
            "version": version,
            "build": build,
            "variant": variant,
            "inputs": inputs,
            "personaSchema": persona_schema,
        }
        (tree / BUILD_FILE).write_text(json.dumps(build_file, indent=2) + "\n")
        modes[BUILD_FILE] = REGULAR
        partial = Path(scratch) / "archive.tar.xz"
        write(partial, tree, modes)
        sizes = check(partial, modes)
        publish(partial, archive)
    return build, sizes, EXECUTABLES[record.system], built


def build_paths(src, out):
    """The paths in OUT of the files the archive takes from the build itself,
    sorted, for a build of any variant: what --list prints."""
    record = read_record(out, variant=None)
    check_graph(out, record.written, record.system)
    files = taken_from_build(src, out, record)
    return sorted(file.source.relative_to(out).as_posix() for file in files.values())


def main(arguments):
    if arguments[:1] == ["--library"]:
        parser = argparse.ArgumentParser(
            prog="pack.py --library",
            description="Write the Persona library an archive of this repository carries, with no build.",
        )
        parser.add_argument("repo", type=Path, help="the copy of this repository")
        parser.add_argument("folder", type=Path, help="the folder to write, which must not exist")
        options = parser.parse_args(arguments[1:])
        try:
            schema = write_library(options.repo.resolve(), options.folder)
        except (PackError, OSError) as error:
            print(f"pack.py: {error}", file=sys.stderr)
            return 1
        print(f"library {options.folder}: Persona schema {schema}")
        return 0
    if arguments[:1] == ["--list"]:
        parser = argparse.ArgumentParser(
            prog="pack.py --list",
            description="Print the files of a build of Xrio Browser that its archive takes from the build itself.",
        )
        parser.add_argument("src", type=Path, help="the src directory of the Chromium checkout, with gn on PATH for a Linux build")
        parser.add_argument("out", type=Path, help="the build's output directory")
        options = parser.parse_args(arguments[1:])
        try:
            paths = build_paths(options.src.resolve(), options.out.resolve())
        except (PackError, OSError) as error:
            print(f"pack.py: {error}", file=sys.stderr)
            return 1
        print("\n".join(paths))
        return 0
    parser = argparse.ArgumentParser(description="Pack a Linux or Windows build of Xrio Browser.")
    parser.add_argument(
        "--variant",
        choices=("release", "dcheck"),
        default="release",
        help="the browser/args file the build was made with",
    )
    parser.add_argument("src", type=Path, help="the src directory of the Chromium checkout, with gn on PATH for a Linux build")
    parser.add_argument("repo", type=Path, help="the copy of this repository the build was made from")
    parser.add_argument("out", type=Path, help="the build's output directory")
    parser.add_argument("archive", type=Path, help="the .tar.xz to write")
    options = parser.parse_args(arguments)
    out = options.out.resolve()
    try:
        build, sizes, executable, built = pack(
            options.src.resolve(), options.repo.resolve(), out, options.archive, options.variant
        )
    except (PackError, OSError) as error:
        print(f"pack.py: {error}", file=sys.stderr)
        return 1
    print(f"archive {options.archive}: build {build}, {options.archive.stat().st_size} bytes")
    print(f"unpacked: {sum(sizes.values())} bytes in {len(sizes)} files")
    print(f"{executable}: {built} bytes as built, {sizes[executable]} in the archive")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
