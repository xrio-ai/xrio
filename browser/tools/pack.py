# SPDX-License-Identifier: AGPL-3.0-only
"""Pack a Linux, Windows or macOS build of Xrio Browser into an archive of
the form `xrio browser update` downloads and unpacks, which the release
list carries for each system.

    pack.py [--variant VARIANT] [--require-inventory] SRC REPO OUT ARCHIVE
    pack.py --inventory-only SRC REPO OUT
    pack.py --list SRC OUT
    pack.py --library REPO FOLDER
    pack.py --signed [--certificate RECORD] UNSIGNED SIGNED ARCHIVE
    pack.py --tests [--variant VARIANT] SRC REPO OUT BUNDLE

SRC is the src directory of the Chromium checkout the build was made from,
with git on PATH, and depot_tools' gn for a Linux build; REPO the copy of
this repository whose browser/ it was made from; OUT the build's output
directory; ARCHIVE the .tar.xz to write, which must not exist. VARIANT is
release, the default, dcheck or asan, the browser/args file the build was
made with: no user gets a DCHECK or ASan build, but
infra/ci-runner/stage-browser.sh stages each build CI tests as it unpacks it
from its archive, so that pack.py alone decides what a stage holds and how
its binaries are stripped, and a Windows ASan build is packed for its run on
a hosted Windows runner.

For releases, use --require-inventory with the capture from build.sh
--source-manifest. Windows release archives always require that capture.
The check classifies every file in the packed targets' recorded input and
dependency graph, including compiler depfiles, with host-only tools excluded.
It reads Chromium license metadata and its named license files, opening SPDX
and license comments in C-family, assembly, Rust, IDL, GRIT, JavaScript
(including modules), TypeScript, CSS, HTML, SVG and XML sources, and the
captured terms and provenance of packed assets and SDK inputs.
--inventory-only prints findings and license declarations from the same
build and packing plan without writing an archive.

With --list, it prints the files of OUT the archive takes from the build
itself, including the generated credits and SPDX file. On macOS it lists
the build's links too. It prints one path in OUT per line for a
Linux or Windows build of any variant and a macOS release build, and
writes nothing. It chooses them as below, and of
the checks below runs those of the choice alone: build.sh's record names
inputs and the browser, its settings are no newer than it, the files the
installer requires are among what the build made, every other file the
list names is one too or one the packer names as left out, and the build
made no pseudo-locale pack. The rest, the inputs, the browser's checksum
and each file's time, are the packing's. Staging lists the files to hold
them to its own checks while it runs the build's native tests, before it
packs the build.

With --signed, it writes ARCHIVE, which must not exist, from UNSIGNED, the
archive it wrote of a macOS build, and SIGNED, a tar file of that build's
app alone as the release signed it, on a Mac, with the scripts of the
packaging folder UNSIGNED carries. It needs no Mac, no build and no
checkout. It checks the signed app against the unsigned one first: the
same files, links, link targets and modes; each Mach-O file the same bytes
up to where its code signature starts, at the same place, but for the
signature's length and the size of the segment that holds it; the app's
Info.plist, which Chromium's signing writes again in its own format, the
same keys and values of the same types; every other file the same bytes;
and no file more but the seals signing adds to the app's own bundles and
framework version and the notarization ticket it staples. The
signature itself is codesign's to verify, on a Mac. Then it packs that app
with the unsigned archive's Persona library and four license files, and
leaves the packaging folder out: the archive's xrio-build.json gives the same version, variant,
inputs and Persona schema, and the identifier of what this archive ships,
so that the release list, SHA256SUMS and an install's checks are those of
the signed archive.

With --signed and --certificate, it writes ARCHIVE from UNSIGNED, the
archive it wrote of a Windows build, and SIGNED, a tar file of that
archive's PE files alone as the release signed them, on Windows, each
with an Authenticode signature. It needs no Windows. SIGNED must hold
exactly the archive's PE files, found by their header, and each must be
the one as built, the same bytes but for the header's CheckSum and its
certificate table's entry, with fewer than eight zero bytes and the
signature appended, as signtool appends one. The signature must be of
those bytes, by the certificate whose SHA-1 and SHA-256 thumbprints the
record RECORD gives, in the form of infra/release/windows/certificate.txt:
the signer is read from the signature and its RSA signature checked with
that certificate's key, so that a file signed by another certificate, a
test's own among them, is refused as an unsigned one is. The signature
must also be dated by an RFC 3161 time stamp of it; the time stamp
server's own signature, and the certificate's chain, are Windows' to
check. Then it packs the unsigned archive again with those files in
place of the unsigned ones, and its xrio-build.json with the identifier
of what this archive ships, the rest of it as it was, and reads the two
archives entry by entry before it publishes: every entry but those files
and xrio-build.json the same, header and bytes, and in the same order.

With --library, it writes into FOLDER, which must not exist, what an
archive of REPO's browser version carries of its Persona library: its
personas/, chosen, copied and checked as below, and an xrio-build.json
that gives the version and the library's Persona schema alone. It needs no
build, so that a test of a commit can load the library its archive would
carry with that commit's Engine before any build is made.

With --tests, it writes BUNDLE, a .tar.xz that must not exist, of a
Windows build's native test binaries, so that a machine that runs Windows
can run them: no other system's leave the machine that builds them, which
runs them where they are. The binaries are those build.sh recorded last in
OUT/XRIO_NATIVE_TESTS_BUILD.txt, each of browser/unit_tests.txt's, whose
inputs must be REPO's for VARIANT on Windows and its binaries the ones it
identifies. With each it takes what it needs to run, as gn gen wrote its
runtime dependencies in OUT/<binary>.runtime_deps, which must be no newer
than that record: the files of OUT they name, each no newer than the record
and the same once copied, and the files of the source tree they name, a
folder's with everything below it, read from SRC's history at the revision
the record names as the build's source, as the build compiled them, with
the modes that history gives them. A path of the source tree they name
that history does not hold, and a repository of its own that history holds
in a folder they name, refuse the build unless NOT_IN_SOURCE_HISTORY names
it, with why. What the checkout holds in a folder they name that history
does not, as the data a hook of Chromium's DEPS downloads there, is not in
the bundle: a test that reads it fails where the bundle runs. The bundle
holds no symbolic link. One that history holds on a named path or in a
named folder is left out, as SOURCE_LINK says why, and named with what else
the bundle goes without: a test that reads it finds nothing there where the
bundle runs. One of OUT among the files the bundle takes, on a named path
or in a named folder, refuses the build. The bundle lays them out as the
checkout does, OUT at its path in SRC, which must be two folders deep, as a
Chromium test binary on Windows finds the source tree two folders above
itself. A dependency named as a folder must be one, and one named as a file
a file, but for a link of history, which is left out. The bundle leaves out
the files of OUT that LEFT_OUT_OF_TESTS names, each with why, and the files
MICROSOFT_FILES names, which the dependencies name and which no bundle
holds, as no archive does, whether or not OUT holds them: a test binary
loads Windows's own copy where Windows has one. Since a test binary's
dependencies are no list Chromium keeps, as its installer's is, the bundle
also refuses, whatever its name, any signed binary, one whose PE header
gives it a certificate table: no build of Xrio Browser signs its binaries,
and every binary of Microsoft's that Chromium's build copies into a Windows
output is signed. And it refuses any file that holds the same bytes as a
file below the folder the build set Microsoft's toolchain up from, whatever
either's name, signed or not, binary or not; an empty file holds nothing,
and is not compared. That folder is not the caller's to name: the record
gives it, as build.sh wrote it from XRIO_WIN_TOOLCHAIN, and a record that
gives none is refused. It must still be that toolchain: OUT's own folder,
where a Windows build copies the files MICROSOFT_FILES names, must hold at
least one of them, and the folder the same bytes as each it holds, or
nothing is packed. Both refusals are made of every file before any is
copied, so that a refused file is never copied beside BUNDLE, and again of
the copies. The folder's path is the machine's that builds, and the bundle
does not hold it. To them it adds xrio-tests.json, which gives the version,
the variant, the inputs and each binary's path in the bundle. It holds no file
of the browser's that the dependencies do not name: a test that reads one
beside its binary, as SessionContextTest reads chrome's locale packs
(browser/unit_tests.txt), needs the browser's archive of the same inputs
unpacked there too. It is written and read back as an archive is, below,
but for what check() refuses of its files: a signed binary, rather than
symbols, which a Windows build's binaries keep in files the bundle leaves
out; and the read refuses any link, since the bundle names none.

The build is the one build.sh recorded last in OUT/XRIO_CHROME_BUILD.txt:
its inputs, as infra/ci-runner/browser-inputs.sh hashes them for VARIANT
and the target system the record names, must be REPO's, its variant
VARIANT, and its browser the one recorded there: chrome, a Windows build's
chrome.dll too, and a macOS build's whole Chromium.app. No file of OUT the
archive takes may be newer than the record or change while it is copied,
and the record must read the same once every file is copied. So an output
directory with a browser left from another version or other patches is
refused, and so is one that a build started while it packs changes.
The macOS archive omits the precompiled ANGLE Metal shader cache from
the framework resources. The build record still covers the whole app.

What a build's archive takes is its target system's description, LINUX,
WINDOWS or MACOS, each a System: its executable and the record's lines
that identify it, its list's source, what it leaves out, what it strips,
whether it ships fonts, and the generated files that must be no newer than
the record.

The archive's xrio-build.json gives the build's Chromium version, its
variant, by which the release list's writer refuses a DCHECK or ASan
build's archive (packages/engine/scripts/ReleaseListWriter.ts), those inputs, the Persona schema its library is in, the
schemaVersion every device of it gives, which the list says of the archive
so that a release that reads another schema is told so before it downloads
the archive, and the archive's identifier: a hash of those inputs and of
everything else the archive ships, each file's path, mode and bytes and
each link's path and target, the Persona library among them, but not of
xrio-build.json itself. So any change to the files it ships or to what
they were built from, a rebuild of one Chromium version or a library
corrected for it, gives another identifier, and two packings of one build
give the same.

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

A macOS build, whose record names chrome_app, build.sh's checksum of the
whole Chromium.app, and chrome_packaging, its checksum of the packaging
folder, is packed as that app bundle, as Chromium's own
packaging takes it, copying the whole bundle with rsync --archive
(chrome/installer/mac/signing/pipeline.py, by commands.copy_files): every
file and symbolic link in it, at its path in OUT, its copy held to that
checksum. The framework's links, its Versions/Current and those through
it, go in as links. It reads no list and runs no gn: the build removes the
framework's other versions itself, keeping only its own and Current
(chrome/BUILD.gn's clean_up_old_versions, by
chrome/tools/build/mac/clean_up_old_versions.py), and the checksum ties
the complete bundle to the build. The release archive leaves out the
precompiled ANGLE Metal shader cache, which the checksum still covers.
A link whose target is the omitted cache or is absolute, is
not written in its shortest form, leaves the bundle by its text or where
the system resolves it, or names nothing there or a folder that holds
nothing, and a pseudo-locale's folder, named as build/config/locales.gni's
locales_as_apple_outputs names a locale's, are refused. Each file goes in
with mode 0755 where the build gave it any execute bit, and 0644
otherwise. Its Mach-O files are stripped of their local and debugging
symbols with SRC's own llvm-strip, -x -S, as Chromium's official build
strips every binary it links (build/config/apple/BUILD.gn's strip_all).
The linker-defined executable header may remain as the sole local entry.
The archive packs on the Mac, with the checkout it was built in. Beside the bundle,
it takes the packaging folder, Chromium Packaging, whose scripts and
entitlements files a release signs the app with, the same way, held to the
record's checksum of that folder: --signed leaves it out. build.sh makes
that folder for a release build alone, so a macOS build of another variant
is refused, by --list too. To them it adds
the Persona library and the build file, and no fonts, since a macOS build
applies no Persona and a Session on a Mac presents the Mac's own.

No archive holds a file MICROSOFT_FILES names, which Chromium's build copies
into a Windows output from Microsoft's toolchain: Xrio ships none of that
toolchain. A list that takes one is refused before any file is copied or
listed, and the archive is checked for them again once it is written.

No archive holds a profile a build is optimized with, Chromium's or V8's,
which a release build fetches into the checkout and Xrio does not
redistribute. A list that takes a file named as one is refused before any
file is copied or listed, and once the archive is written, a file named as
one or that begins as one is refused.

Every file is copied once, hashed as it is copied, and every check reads
that copy, which is what goes into the archive: a file changed in OUT or
REPO while it packs is packed as it was checked, or refused. Two packings of
one build give the same archive, byte for byte: its entries are sorted,
owned by no one, dated 0 and compressed at a fixed preset. Once written, the
archive is read back and refused, and removed, if it holds a file or a link
the list does not name, misses one it names, holds a link to another target
than the list's, an ELF file with a symbol table, a Mach-O file with a local
symbol other than the sole executable header entry, a file MICROSOFT_FILES
names or a profile; and it is published only where no file has appeared
meanwhile.
"""

import argparse
import configparser
import filecmp
import fnmatch
import hashlib
import html
import itertools
import json
import lzma
import os
import plistlib
import posixpath
import re
import shlex
import shutil
import struct
import subprocess
import sys
import tarfile
import tempfile
import types
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import Callable, NamedTuple, Optional
from xml.parsers.expat import ExpatError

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

NOTICES = "THIRD_PARTY_NOTICES.html"
SPDX = "xrio-browser.spdx.json"
LICENSE_OUTPUTS = {NOTICES: "gen/components/resources/about_credits.html", SPDX: SPDX}
LICENSE_SOURCES = {"LICENSE": "browser/xrio/notices/xrio-browser/LICENSE", "NOTICE": "browser/NOTICE"}
LICENSE_FILES = {*LICENSE_SOURCES, *LICENSE_OUTPUTS}

CREDITS_CHECKSUMS = "browser/required-credits.json"
REPOSITORY = Path(__file__).resolve().parents[2]


# What the archive holds beyond the installer's files, with why.
XRIO_OWN = {
    "libffmpeg.so": "FFmpeg, which the build keeps in a library of its own beside chrome",
    f"{FONTS}/": "the fonts Sessions present, as browser/fonts/sources.txt lists them",
    f"{PERSONAS}/": "the Persona library for the build's Chromium version",
    BUILD_FILE: "the build's version, identifier, variant, inputs and Persona schema",
    "LICENSE": "Xrio Browser's license",
    "NOTICE": "Xrio Browser's copyright and where its source is",
    NOTICES: "the browser's generated credits, with the supplementary notices",
    SPDX: "the bill of materials generated for the build",
}

# Chromium's Linux installer module, whose InstallerConfig lists what its
# package installs.
INSTALLER = "chrome/installer/linux/common/installer.py"

# Chromium's list of what its Windows installer installs, and its archive
# step's script, which gn gen gives the list's sections to take for a build.
RELEASE_LIST = "chrome/installer/mini_installer/chrome.release"

# LLVM's AddressSanitizer runtime, which a Windows ASan build's chrome loads
# and its runtime dependencies name; it is LLVM's, not Microsoft's.
ASAN_RUNTIME = "clang_rt.asan_dynamic-x86_64.dll"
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

# A profile for profile-guided optimization, by its name's ending: Chromium's,
# as LLVM's tools write one, and V8's for its builtins.
PROFILE_SUFFIXES = (".profdata", ".profile")
# How one begins: an indexed LLVM profile, which Chromium's is, by its magic
# number; and V8's, a text file of lines each starting with its kind.
PROFILE_HEADS = (
    b"\xfflprofi\x81", b"block,", b"block_count,", b"block_hint,", b"builtin_count,", b"builtin_hash,",
)

# build.sh's record of the native test binaries it built last in an output
# directory, and the test bundle's file that says what it holds.
TESTS_RECORD = "XRIO_NATIVE_TESTS_BUILD.txt"
TESTS_FILE = "xrio-tests.json"

# What a test binary's runtime dependencies name in the output directory that
# the test bundle leaves out, by the ending of its name, with why.
LEFT_OUT_OF_TESTS = {
    ".pdb": "a binary's symbols, which no test reads to run: a failing test's stack is printed without names",
}

# The paths of the source tree that a test binary's runtime dependencies name,
# or that a folder they name holds, which the source's history does not hold
# as files, and the test bundle goes without, with why.
NOT_IN_SOURCE_HISTORY = {
    "content/test/data/plugin": "Google's internal plugin tests, a repository of their own, which Chromium's DEPS "
    "checks out only with checkout_src_internal, which no checkout of Xrio Browser's sets",
    "testing/location_tags.json": "the tests' locations for Chromium's results service, which a hook of its DEPS "
    "writes and only the harness that uploads results reads (testing/test.gni's tests_have_location_tags)",
    # An ASan build's tests name these three of LLVM's, which Chromium's DEPS
    # downloads rather than its history holding them.
    "third_party/llvm-build/Release+Asserts/bin/llvm-symbolizer": "LLVM's symbolizer for the Linux host that built "
    "the bundle, where a report is symbolized, against symbols no bundle holds",
    "third_party/llvm-build/Release+Asserts/bin/llvm-symbolizer.exe": "LLVM's symbolizer for Windows, of no use "
    "without the symbols no bundle holds: a report is symbolized on the host that built the bundle",
    "third_party/llvm-build/Release+Asserts/lib/clang/24/lib/windows/clang_rt.asan_dynamic-x86_64.dll": "LLVM's ASan "
    "runtime as the toolchain keeps it, whose copy in the output directory the bundle holds",
}

# Why the test bundle goes without each symbolic link the source's history
# holds where a test binary's runtime dependencies reach.
SOURCE_LINK = (
    "a symbolic link, which the test bundle holds none of: where one leads once the bundle is unpacked on "
    "Windows is not something pack.py can check"
)

# The lines of build.sh's records that are not a browser's or a test binary's
# checksum: the head build_record_head in common.sh writes, and the folder a
# Windows build's native tests record gives its toolchain.
RECORD_HEAD = ("inputs", "variant", "target_os", "source", "dependency", "toolchain")

# The app bundle a macOS build makes, named after the unbranded product, and
# its executable, which only loads the framework inside it.
MAC_BUNDLE = "Chromium.app"
MAC_EXECUTABLE = f"{MAC_BUNDLE}/Contents/MacOS/Chromium"
# ANGLE can compile the shaders on demand, and the precompiled cache
# has no established redistribution terms.
MAC_SHADER_CACHE = re.compile(
    r"Chromium\.app/Contents/Frameworks/Chromium Framework\.framework/"
    r"Versions/[0-9]+(?:\.[0-9]+){3}/Resources/gpu_shader_cache\.bin"
)
# The folder Chromium's chrome/installer/mac:copies writes beside the bundle:
# the scripts and entitlements files that sign it.
MAC_PACKAGING = "Chromium Packaging"
# The app's Info.plist, which Chromium's signing writes again, in its own
# format, with the same keys and values for an unbranded build
# (chrome/installer/mac/signing/modification.py's _modify_plists).
MAC_INFO_PLIST = f"{MAC_BUNDLE}/Contents/Info.plist"

# The checkout's own llvm-strip, the one Chromium's build strips with.
LLVM_STRIP = "third_party/llvm-build/Release+Asserts/bin/llvm-strip"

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


@dataclass(frozen=True)
class Link:
    """One symbolic link of the archive, and its target, relative to the
    folder that holds it."""

    target: str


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
    them with what its description leaves out, LEFT_OUT_ON_WINDOWS: the
    path of each in OUT, which is its path in the archive, and its File.
    Such a file that OUT lacks, a name of those sections that matches
    nothing in OUT or the dependencies and that neither NOT_MADE_ON_WINDOWS
    nor LEFT_OUT_ON_WINDOWS names, or a missing chrome.exe, chrome.dll or
    English locale, is an error."""
    step = archive_step(out, record.written)
    try:
        made = made_of(generated_lines(out / step.chrome_runtime_deps, record.written))
    except FileNotFoundError:
        raise PackError(f"{out} has no {step.chrome_runtime_deps}: build chrome with build.sh") from None
    release_list = configparser.ConfigParser(interpolation=None)
    release_list.read_string(at_source(src, record, RELEASE_LIST), source=RELEASE_LIST)
    # Names the archive goes without whether or not the build made them, by
    # pattern: the list's parser gives its names in lower case.
    not_made = {name.lower() for name in NOT_MADE_ON_WINDOWS} | {name.lower() for name in record.system.left_out}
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
    for name in taken_of_list(listed, made, record.system.left_out):
        path = out / name
        if not path.is_file():
            raise PackError(f"{out} has no {name}, which this build makes and Chromium's installer list names")
        files[name] = File(path, EXECUTABLE if name.endswith((".exe", ".dll")) else REGULAR)
    # An ASan build's chrome loads LLVM's ASan runtime, which chrome's runtime
    # dependencies name and Chromium's installer list does not; no other
    # build's dependencies name it.
    if ASAN_RUNTIME in made:
        path = out / ASAN_RUNTIME
        if not path.is_file():
            raise PackError(f"{out} has no {ASAN_RUNTIME}, which chrome's runtime dependencies name")
        files[ASAN_RUNTIME] = File(path, EXECUTABLE)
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


def pseudo_locale_folder(name):
    """Whether NAME, a folder of a macOS bundle, is the .lproj folder of a
    pseudo-locale or of a gendered form of one, which the bundle names with
    _ for -, as en_XA.lproj and en_XA_FEMININE.lproj, as
    build/config/locales.gni's locales_as_apple_outputs names a locale's."""
    return any(
        name == f"{locale.replace('-', '_')}{form}.lproj" for locale in PSEUDO_LOCALES for form in GENDERED_FORMS
    )


def below(folder):
    """The paths of everything below FOLDER but its folders, symbolic links
    to folders among them, links not followed: an error if a folder cannot
    be read, rather than a folder left out."""

    def refuse(error):
        raise error

    for parent, folders, names in os.walk(folder, onerror=refuse):
        for name in folders:
            if os.path.islink(os.path.join(parent, name)):
                yield Path(parent, name)
        for name in names:
            yield Path(parent, name)


def holds_anything(folder):
    """Whether FOLDER holds a file or a link at any depth, links not
    followed, as below() finds them: what the archive needs to hold the
    folder at all, since it holds a folder only as the one an entry is in.
    An error if a folder cannot be read, as below() refuses one."""
    return next(below(folder), None) is not None


def mac_files(src, out, record):
    """The files and symbolic links of the app bundle the macOS build in OUT,
    whose record is RECORD, made, and of its packaging folder beside it,
    each as folder_files() takes a folder's. The bundle and the folder are
    their own list, so SRC is not read. Refused: a bundle without its
    executable."""
    files = {**folder_files(out, MAC_BUNDLE), **folder_files(out, MAC_PACKAGING)}
    if not isinstance(files.get(MAC_EXECUTABLE), File):
        raise PackError(f"{out} has no {MAC_EXECUTABLE}: build chrome with build.sh")
    return files


def folder_files(out, folder):
    """The files and symbolic links of FOLDER, a folder of OUT a macOS build
    made: everything in it build.sh's checksum covers, by its path in OUT,
    which is its path in the archive; a Mach-O file to be stripped, and each
    file EXECUTABLE where the build gave it any execute bit and REGULAR
    otherwise. Refused: a name the checksum would write escaped, anything
    but a file, a folder or a link, a link that is absolute, is not written
    in its shortest form, leaves FOLDER by its text or by where the system
    resolves it, names nothing in it or a folder that holds nothing, and a
    pseudo-locale's folder."""
    top = out / folder
    if not top.is_dir():
        raise PackError(f"{out} has no {folder}: build chrome with build.sh")
    # A link's target as the system resolves it, through any other link,
    # against the folder's own resolved path.
    resolved_folder = Path(os.path.realpath(top))
    files = {}
    for path in below(top):
        name = path.relative_to(out).as_posix()
        # sha256sum escapes such a name, which the checksum then holds as
        # no path of the folder.
        if "\n" in name or "\\" in name:
            raise PackError(f"{name!r} is a name build.sh's checksum of {folder} writes escaped")
        locale = next((part for part in PurePosixPath(name).parts if pseudo_locale_folder(part)), None)
        if locale is not None:
            raise PackError(
                f"{name} is in {locale}, a pseudo-locale's folder, which Chrome does not ship: "
                "build with enable_pseudolocales = false, as browser/args/common.gn sets it"
            )
        if path.is_symlink():
            target = os.readlink(path)
            inside = posixpath.normpath(posixpath.join(posixpath.dirname(name), target))
            resolved = Path(os.path.realpath(path))
            if (posixpath.isabs(target) or not inside.startswith(f"{folder}/")
                    or not resolved.is_relative_to(resolved_folder)):
                raise PackError(f"{name} links to {target}, outside {folder}")
            # A target in its shortest form passes only through the folders
            # above its link and down through what it names, all of which the
            # archive holds; one that enters a folder only to leave it again
            # passes through a folder the archive need not hold.
            if target != posixpath.normpath(target):
                raise PackError(
                    f"{name} links to {target}, which is not written in its shortest form, "
                    f"{posixpath.normpath(target)}, so a folder it passes through may not be in the archive"
                )
            if not path.exists():
                raise PackError(f"{name} links to {target}, which is nothing in {folder}")
            if MAC_SHADER_CACHE.fullmatch(f"{folder}/{resolved.relative_to(resolved_folder).as_posix()}"):
                raise PackError(f"{name} links to the omitted ANGLE Metal shader cache")
            if resolved.is_dir() and not holds_anything(resolved):
                raise PackError(
                    f"{name} links to {target}, a folder that holds nothing, which the archive cannot hold, "
                    "so the link would lead nowhere once unpacked"
                )
            files[name] = Link(target)
        elif path.is_file():
            built = os.stat(path).st_mode
            files[name] = File(path, EXECUTABLE if built & 0o111 else REGULAR, has_local_symbols_in(path, name) is not None)
        else:
            raise PackError(f"{name} is neither a file, a folder nor a link")
    return files


def bundle_checksum(bundle, hashes, links):
    """build.sh's checksum of the bundle at BUNDLE, a path in the archive,
    from HASHES, the SHA-256 of each copied file by its path in the archive,
    and LINKS, the target of each link by its path there, as common.sh's
    directory_sha256 writes it: the SHA-256 of sha256sum's line for each
    file, then a line for each link, with its target, each by its path from
    BUNDLE as ./PATH, in byte order. Modes and folders are none of it."""
    prefix = f"{bundle}/"

    def relative(entries):
        return sorted((f"./{name[len(prefix):]}".encode(), value) for name, value in entries.items() if name.startswith(prefix))

    files = "\n".join(f"{sha256}  {name.decode()}" for name, sha256 in relative(hashes))
    linked = "\n".join(f"link {name.decode()} -> {target}" for name, target in relative(links))
    return hashlib.sha256(f"{files}\n{linked}\n".encode()).hexdigest()


def installer_files(installer, out, made, left_out_by_path):
    """What the installer installs in Chrome's folder for the build in OUT,
    as its InstallerConfig lists it for an unbranded build, without the
    setuid sandbox and what LEFT_OUT names, as taken_of_list takes it with
    MADE, the files this build makes, and LEFT_OUT_BY_PATH, what the Linux
    description leaves out by its path in OUT: the archive path of each
    file, and its File. An optional artifact the build lacks is left out; a
    required one it lacks, or a required folder that holds nothing this
    build makes, is an error. The installer lists locale packs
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
    taken = taken_of_list(listed, made, left_out_by_path)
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


def build_files(installer, out, made, left_out_by_path):
    """The files the archive takes from the Linux build in OUT, by their
    paths in it: the installer's, as installer_files takes them with MADE
    and LEFT_OUT_BY_PATH, then libffmpeg.so."""
    files = installer_files(installer, out, made, left_out_by_path)
    ffmpeg = out / "libffmpeg.so"
    if not ffmpeg.is_file():
        raise PackError(f"{out} has no libffmpeg.so, which a component build of FFmpeg needs beside chrome")
    if "libffmpeg.so" not in made:
        raise PackError("libffmpeg.so, which a component build of FFmpeg needs beside chrome, is not a file this build makes")
    files["libffmpeg.so"] = File(ffmpeg, EXECUTABLE, strip=True)
    return files


def linux_files(src, out, record):
    """The files the archive takes from the Linux build in OUT, whose record
    is RECORD, by their paths in it: its Linux installer's, as SRC's history
    holds it at the build's source, with libffmpeg.so."""
    return build_files(installer_of(src, record), out, runtime_deps(src, out), record.system.left_out)


def taken_from_build(src, out, record):
    """List OUT's build files and links for verification against RECORD.

    The system's list gives their paths in the build. archive_payload
    selects the entries that ship.
    """
    files = record.system.taken(src, out, record)
    refuse_microsoft_files(files)
    refuse_profiles(files)
    return files


def archive_payload(files):
    """Select the files and links that ship from the build list."""
    return {name: entry for name, entry in files.items() if not MAC_SHADER_CACHE.fullmatch(name)}


def named_as_profile(name):
    """Whether NAME, a path in an archive, is named as a profile for
    profile-guided optimization, in any case."""
    return PurePosixPath(name).name.lower().endswith(PROFILE_SUFFIXES)


def refuse_profiles(names):
    """Refuses NAMES, paths in an archive, if any is named as a profile:
    before anything is copied or listed, as check() refuses an archive
    holding one once it is written."""
    profiles = sorted(name for name in names if named_as_profile(name))
    if profiles:
        raise PackError(f"the build's list takes profiles for profile-guided optimization: {profiles}")


def refuse_microsoft_files(names):
    """Refuses NAMES, paths in an archive, if any is a file MICROSOFT_FILES
    names, in any case and in any folder: before anything is copied or
    listed, as check() refuses an archive holding one once it is written."""
    microsoft = sorted(name for name in names if PurePosixPath(name).name.lower() in MICROSOFT_FILES)
    if microsoft:
        raise PackError(f"the build's list takes files of Microsoft's toolchain: {microsoft}")


def license_file(path):
    """A license artifact must be a nonempty file of its own."""
    if not path.is_file() or path.is_symlink() or path.stat().st_size == 0:
        raise PackError(f"{path} is missing, empty or not a regular file")
    return File(path, REGULAR)


def license_outputs(out):
    """The build-generated license files by their names in the archive."""
    return {name: license_file(out / path) for name, path in LICENSE_OUTPUTS.items()}


def license_digest(text):
    """Hashes the full license text as an HTML reader shows it."""
    return hashlib.sha256(text.replace("\r\n", "\n").replace("\r", "\n").strip().encode()).hexdigest()


def credit_digests(credits):
    """The license texts of Chromium's generated credits, by title."""
    if "<!-- Generated by licenses.py; do not edit. -->" not in credits:
        raise PackError(f"{NOTICES} is not Chromium's generated credits page")
    entries = {}
    for product in credits.split('<div class="product">')[1:]:
        title = re.search(r'<span class="title">([^<]+)</span>', product)
        license_text = re.search(r'<pre>(.*?)</pre>', product, re.S)
        if title and license_text:
            entries.setdefault(html.unescape(title[1]), set()).add(license_digest(html.unescape(license_text[1])))
    return entries


def spdx_digests(document):
    """Resolves the packages' license texts against the extracted licenses."""
    packages = document.get("packages") if isinstance(document, dict) else None
    licenses = document.get("hasExtractedLicensingInfos") if isinstance(document, dict) else None
    creation = document.get("creationInfo") if isinstance(document, dict) else None
    if not (
        isinstance(document, dict) and document.get("spdxVersion") == "SPDX-2.2"
        and document.get("SPDXID") == "SPDXRef-DOCUMENT" and document.get("dataLicense") == "CC0-1.0"
        and isinstance(document.get("name"), str) and isinstance(document.get("documentNamespace"), str)
        and isinstance(creation, dict) and isinstance(creation.get("creators"), list) and creation["creators"]
        and isinstance(creation.get("created"), str) and re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ", creation["created"])
        and isinstance(packages, list) and packages and isinstance(licenses, list)
    ):
        raise PackError(f"{SPDX} is not an SPDX 2.2 bill of materials")
    entries = {}
    license_texts = {}
    for entry in licenses:
        if not (
            isinstance(entry, dict) and isinstance(entry.get("licenseId"), str)
            and isinstance(entry.get("extractedText"), str) and entry["licenseId"] not in license_texts
        ):
            raise PackError(f"{SPDX} has a malformed or repeated extracted license")
        license_texts[entry["licenseId"]] = license_digest(entry["extractedText"])
    package_fields = ("SPDXID", "name", "downloadLocation", "licenseConcluded", "licenseDeclared", "copyrightText")
    for package in packages:
        if not (
            isinstance(package, dict) and all(isinstance(package.get(field), str) for field in package_fields)
            and isinstance(package.get("filesAnalyzed"), bool)
        ):
            raise PackError(f"{SPDX} has a package missing required fields")
        license_id = package["licenseConcluded"]
        if license_id.startswith("LicenseRef-") and license_id not in license_texts:
            raise PackError(f"{SPDX} gives {package['name']} an unmatched license reference {license_id}")
        if license_id in license_texts:
            entries.setdefault(package["name"], set()).add(license_texts[license_id])
    return entries


def check_license_files(tree, repo):
    """Checks the license files and the required full texts against their pinned digests."""
    for name in sorted(LICENSE_FILES):
        license_file(tree / name)
    try:
        checksums = json.loads((repo / CREDITS_CHECKSUMS).read_text(encoding="utf-8"))
        credits = credit_digests((tree / NOTICES).read_text(encoding="utf-8"))
        spdx = spdx_digests(json.loads((tree / SPDX).read_text(encoding="utf-8")))
    except ValueError as error:
        raise PackError(f"the browser's license files cannot be read: {error}") from None
    if not isinstance(checksums, dict) or not checksums:
        raise PackError("the required credits have no pinned checksums")
    for name, expected in checksums.items():
        if expected["credits"] not in credits.get(name, ()):
            raise PackError(f"{NOTICES} lacks the required license text for {name}")
        if not set(expected["spdx"]).issubset(spdx.get(name, ())):
            raise PackError(f"{SPDX} lacks the required license text for {name}")


def plan(src, repo, out, record):
    """Plan the files and links used to verify the build and make the archive.

    Include the complete built app, the shipped fonts, the Persona library
    and the license files. archive_payload selects what ships.
    """
    files = taken_from_build(src, out, record)
    if record.system.fonts:
        files.update(font_files(out))
    files.update(persona_files(repo))
    files.update(license_outputs(out))
    files.update({name: license_file(repo / path) for name, path in LICENSE_SOURCES.items()})
    return files


class Stripping(NamedTuple):
    """How a system's binaries are stripped: COMMAND, given the checkout's
    src, the command that writes its last argument, stripped, to the file
    its -o names; READER, has_symbol_table or has_local_symbols, which gives
    False for a stripped binary; and STRIPPED, what such a binary is, for the
    refusal of one the command left as it was."""

    command: Callable
    reader: Callable
    stripped: str


class Identifying(NamedTuple):
    """A line of build.sh's record that identifies the browser: LINE, its
    name, gives the SHA-256 of PATH, by its path in the archive: of the file
    there, or, with BUNDLE, of the folder there as build.sh's checksum of a
    folder gives it, from its files and links."""

    line: str
    path: str
    bundle: bool = False

    def checksum(self, hashes, links):
        """The SHA-256 the line would give of what the list took of PATH,
        from HASHES, the SHA-256 of each copied file, and LINKS, the target
        of each link, each by its path in the archive; None where the list
        took nothing of it, so that a bundle it lost is not taken for an
        empty one."""
        if not self.bundle:
            return hashes.get(self.path)
        if not any(name.startswith(f"{self.path}/") for name in hashes):
            return None
        return bundle_checksum(self.path, hashes, links)


LICENSE_IDENTITIES = (Identifying("notices", NOTICES), Identifying("spdx", SPDX))


@dataclass(frozen=True)
class System:
    """How a build for one target system is packed. EXECUTABLE is its
    browser's executable, by its path in the archive; IDENTITY the lines of
    build.sh's record that identify the browser, each an Identifying; GRAPH
    the files gn gen wrote that must be no newer than the record; and INPUTS
    what browser-inputs.sh is given after the variant, for the build's
    inputs. TAKEN is its list: given the checkout's src, the output directory and
    the record, the files and links the archive takes from the build, by
    their paths in it; LEFT_OUT what its list names that the archive leaves
    out, by its path in the output directory, with why. FONTS is
    whether the fonts Sessions present go with them, and STRIPPING how the
    binaries the list marks are stripped, None where it marks none."""

    executable: str
    identity: tuple
    graph: tuple
    inputs: tuple
    taken: Callable
    left_out: dict
    fonts: bool
    stripping: Optional[Stripping]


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
    the inputs it names, the revision of src it compiled, the description of
    the system it was built for, the SHA-256 of each of the lines that
    identify its browser, by the line's name, and its text and file, by
    which it is told from a record written since."""

    inputs: str
    source: str
    system: System
    checksums: dict
    text: bytes
    file: FileIdentity

    @property
    def written(self):
        """When build.sh wrote it, in nanoseconds: once the build had ended,
        after every file it built."""
        return self.file.modified


def record_fields(path, variant, remedy):
    """The record build.sh wrote at PATH, whose lines are each a name and a
    value, naming its inputs and the revision of src it compiled once each:
    its text, its file's status as it was read, and the values of each
    line's name, in order, of a build of VARIANT, or of any variant when
    VARIANT is None. REMEDY says what makes a record that is missing or
    names neither."""
    try:
        with open(path, "rb") as file:
            stat = os.fstat(file.fileno())
            text = file.read()
    except FileNotFoundError:
        raise PackError(f"{path.parent} has no {path.name}: {remedy}") from None
    fields = {}
    for line in text.decode(errors="replace").splitlines():
        name, _, value = line.partition(" ")
        fields.setdefault(name, []).append(value)
    inputs, sources, variants = (fields.get(name, []) for name in ("inputs", "source", "variant"))
    if not (len(inputs) == 1 and re.fullmatch(r"[0-9a-f]{16}", inputs[0])):
        raise PackError(f"{path} names no inputs: {remedy}")
    if not (len(sources) == 1 and REVISION.fullmatch(sources[0])):
        raise PackError(f"{path} names no source revision: {remedy}")
    if variant is not None and variants != [variant]:
        raise PackError(f"{path} is of a {' '.join(variants) or 'unnamed'} build, not a {variant} one")
    return text, stat, fields


def read_record(out, variant):
    """build.sh's record of the last build of chrome in OUT, as
    record_fields() reads it, naming each line its system identifies the
    browser by once: a build of VARIANT, or of any variant when VARIANT is
    None, but a macOS build of a release alone."""
    path = out / "XRIO_CHROME_BUILD.txt"
    text, stat, fields = record_fields(path, variant, "build chrome with build.sh")
    systems = fields.get("target_os", [])
    # build.sh names the target system only for a Windows build, which it
    # makes on Linux; a build for the system it runs on is a macOS one if
    # its record names the app bundle.
    if systems == ["win"]:
        system = WINDOWS
    elif systems:
        raise PackError(f"{path} names the target system {' '.join(systems)}, which pack.py does not pack")
    else:
        system = MACOS if "chrome_app" in fields else LINUX
    variants = fields.get("variant", [])
    if system is MACOS and variants != ["release"]:
        raise PackError(
            f"{path} is of a {' '.join(variants) or 'unnamed'} build for macOS, and pack.py packs a release one "
            "alone, the variant build.sh makes the packaging folder for"
        )
    checksums = {}
    for identifying in (*system.identity, *LICENSE_IDENTITIES):
        values = fields.get(identifying.line, [])
        if not (len(values) == 1 and SHA256.fullmatch(values[0])):
            raise PackError(f"{path} names no {identifying.path}: build chrome with build.sh")
        checksums[identifying.line] = values[0]
    return Record(fields["inputs"][0], fields["source"][0], system, checksums, text, file_identity(stat))


# The settings build.sh writes for gn, which `gn desc` evaluates the build
# files with, and the file gn gen writes from them, without which `gn desc`
# takes OUT for no build directory. A Windows build's list also reads
# toolchain.ninja, where gn gen writes the installer's archive step. A
# macOS build's list reads none: its bundle is its list.
GRAPH = ("args.gn", "build.ninja")
WINDOWS_GRAPH = GRAPH + ("toolchain.ninja",)


def check_graph(out, written, system):
    """Refuses OUT unless its settings are the ones of the build for SYSTEM,
    a description, whose record was written at WRITTEN: no file of the
    system's graph newer than the record. Settings written again since, by
    `build.sh --gen-only` or by hand, may have gn name files that build did
    not make, which an earlier build left there."""
    for name in system.graph:
        try:
            generated = os.stat(out / name).st_mtime_ns
        except FileNotFoundError:
            raise PackError(f"{out} has no {name}: build chrome with build.sh") from None
        if generated > written:
            raise PackError(f"{out / name} is newer than the build's record: build again, and pack or stage the build once it has ended")


def inputs_of(repo, variant, system):
    """The hash of what a build of REPO's VARIANT for SYSTEM, a description,
    is made from."""
    result = subprocess.run(
        ["bash", str(repo / "infra/ci-runner/browser-inputs.sh"), str(repo), variant, *system.inputs],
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


def has_symbol_table(read, name):
    """Whether the ELF file NAME, whose bytes READ(offset, length) gives, has a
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
            raise PackError(f"{name} is an ELF file whose header is cut short")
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
            raise PackError(f"{name} is an ELF file whose section header table is cut short")
        shnum, = struct.unpack_from(order + ("Q" if wide else "I"), first, 0x20 if wide else 0x14)
        if shnum > MOST_SECTIONS:
            raise PackError(f"{name} is an ELF file that counts {shnum} sections, more than {MOST_SECTIONS}")
        table = first + read(shoff + shentsize, shentsize * (shnum - 1)) if shnum else b""
    else:
        table = read(shoff, shentsize * shnum)
    if len(table) < shentsize * shnum:
        raise PackError(f"{name} is an ELF file whose section header table is cut short")
    return any(struct.unpack_from(order + "I", table, index * shentsize + 4)[0] == SHT_SYMTAB for index in range(shnum))


# A thin 64-bit little-endian Mach-O file's magic, as an arm64 Mac's
# binaries start, and the load commands that give its symbol table and how
# that table is split: its local symbols, then its defined and undefined
# external ones.
MH_MAGIC_64 = b"\xcf\xfa\xed\xfe"
MH_EXECUTE = 0x2
LC_SYMTAB = 0x2
LC_DYSYMTAB = 0xB
NLIST_64 = struct.Struct("<IBBHQ")
N_PEXT = 0x10
N_SECT = 0xE
REFERENCED_DYNAMICALLY = 0x10
EXECUTABLE_HEADER_SYMBOL = b"__mh_execute_header\0"
# The magic of the Mach-O files no arm64 build makes: 32-bit, big-endian, and
# universal ones, which hold one such file for each architecture.
OTHER_MACH_O = (b"\xce\xfa\xed\xfe", b"\xfe\xed\xfa\xce", b"\xfe\xed\xfa\xcf")
UNIVERSAL = (b"\xca\xfe\xba\xbe", b"\xca\xfe\xba\xbf")
# More bytes of load commands than any binary of Chromium's has by far.
MOST_COMMAND_BYTES = 1 << 24


def load_commands(read, name):
    """The load commands of the Mach-O file NAME, whose bytes READ(offset,
    length) gives, as its header and the bytes of its commands, and each
    command's kind and offset among those bytes. None for a file that is not
    Mach-O; refused for one of a form no arm64 build makes, or whose load
    commands are cut short or run past their size."""
    header = read(0, 32)
    magic = header[:4]
    if magic in OTHER_MACH_O or magic in UNIVERSAL:
        raise PackError(f"{name} is a Mach-O file that is 32-bit, big-endian or universal, which no arm64 build makes")
    if magic != MH_MAGIC_64:
        return None
    if len(header) < 32:
        raise PackError(f"{name} is a Mach-O file whose header is cut short")
    count, size = struct.unpack_from("<II", header, 16)
    if size > MOST_COMMAND_BYTES:
        raise PackError(f"{name} is a Mach-O file that gives {size} bytes of load commands, more than {MOST_COMMAND_BYTES}")
    commands = read(32, size)
    if len(commands) < size:
        raise PackError(f"{name} is a Mach-O file whose load commands are cut short")
    offset, kinds = 0, []
    for _ in range(count):
        if offset + 8 > size:
            raise PackError(f"{name} is a Mach-O file whose load commands run past their size")
        command, length = struct.unpack_from("<II", commands, offset)
        if length < 8 or offset + length > size:
            raise PackError(f"{name} is a Mach-O file whose load commands run past their size")
        kinds.append((command, offset, length))
        offset += length
    return header, commands, kinds


def is_executable_header_symbol(read, commands_end, table, index):
    """Whether the local entry at INDEX in LC_SYMTAB's TABLE is the linker
    header entry that LLVM strip retains as a former private external."""
    symbols_at, symbols, strings_at, strings_size = table
    if not (commands_end <= symbols_at and index < symbols and strings_at >= symbols_at + NLIST_64.size * symbols):
        return False
    entry = read(symbols_at + NLIST_64.size * index, NLIST_64.size)
    if len(entry) != NLIST_64.size:
        return False
    string_index, kind, section, description, _ = NLIST_64.unpack(entry)
    length = len(EXECUTABLE_HEADER_SYMBOL)
    return (
        kind == (N_PEXT | N_SECT) and section != 0 and description == REFERENCED_DYNAMICALLY
        and 0 < string_index <= strings_size - length
        and read(strings_at + string_index, length) == EXECUTABLE_HEADER_SYMBOL
    )


def has_local_symbols(read, name):
    """Whether the Mach-O file NAME, whose bytes READ(offset, length) gives,
    has local symbols other than the executable header LLVM strip retains.
    Without LC_DYSYMTAB, use the symbol count from LC_SYMTAB. None for other
    file types. Malformed load commands are refused by load_commands()."""
    found = load_commands(read, name)
    if found is None:
        return None
    header, commands, kinds = found
    symbols, table, local, local_start = None, None, None, None
    for command, offset, length in kinds:
        if command == LC_SYMTAB and length >= 16:
            symbols, = struct.unpack_from("<I", commands, offset + 12)
            table = struct.unpack_from("<4I", commands, offset + 8) if length >= 24 else None
        elif command == LC_DYSYMTAB and length >= 16:
            start, local = struct.unpack_from("<II", commands, offset + 8)
            local_start = start if length >= 80 else None
    if local is None:
        return bool(symbols)
    filetype, = struct.unpack_from("<I", header, 12)
    if local == 1 and filetype == MH_EXECUTE and table is not None and local_start is not None:
        return not is_executable_header_symbol(read, len(header) + len(commands), table, local_start)
    return local > 0


LC_SEGMENT_64 = 0x19
LC_CODE_SIGNATURE = 0x1D


class Signature(NamedTuple):
    """Where a Mach-O file's code signature is, as its LC_CODE_SIGNATURE
    gives it: from START, for LENGTH bytes; HEAD, the bytes of its header and
    load commands; and FIELDS, the offset and length in HEAD of each field
    signing it again may change: that command's length of the signature, and
    the virtual and file sizes of its __LINKEDIT segment, which holds the
    signature."""

    start: int
    length: int
    head: bytes
    fields: tuple


def signature_of(path, name):
    """The Signature of the Mach-O file at PATH, NAME in the app, which its linker signs, as
    every arm64 build's is: refused if it has not one LC_CODE_SIGNATURE and
    one __LINKEDIT segment, or the signature is not in the segment's bytes,
    after the load commands, nor where the file ends."""
    with open(path, "rb") as file:
        def read(offset, length):
            file.seek(offset)
            return file.read(length)

        found = load_commands(read, name)
        size = os.fstat(file.fileno()).st_size
    if found is None:
        raise PackError(f"{name} is not a Mach-O file")
    header, commands, kinds = found
    signatures = [offset for command, offset, length in kinds if command == LC_CODE_SIGNATURE and length >= 16]
    segments = [
        offset for command, offset, length in kinds
        if command == LC_SEGMENT_64 and length >= 72 and commands[offset + 8 : offset + 24].rstrip(b"\0") == b"__LINKEDIT"
    ]
    if len(signatures) != 1 or len(segments) != 1:
        raise PackError(f"{name} has {len(signatures)} code signatures and {len(segments)} __LINKEDIT segments, not one of each")
    start, length = struct.unpack_from("<II", commands, signatures[0] + 8)
    segment_start, segment_length = struct.unpack_from("<QQ", commands, segments[0] + 40)
    if not (32 + len(commands) <= segment_start <= start and start + length == segment_start + segment_length == size):
        raise PackError(f"{name}'s code signature is not at the end of its __LINKEDIT segment and of the file")
    head = header + commands
    fields = ((32 + signatures[0] + 12, 4), (32 + segments[0] + 32, 8), (32 + segments[0] + 48, 8))
    return Signature(start, length, head, fields)


def same_but_signature(built, signed, name):
    """Whether the Mach-O file at SIGNED, NAME in the app, is the one at
    BUILT, signed again: the same bytes up to where its code signature
    starts, at the same place, but for the fields Signature names. The
    signature itself, which holds the hashes of those bytes, is codesign's
    to verify, on a Mac."""
    before, after = signature_of(built, name), signature_of(signed, name)
    if before.start != after.start or len(before.head) != len(after.head):
        return False
    heads = []
    for found in (before, after):
        head = bytearray(found.head)
        for offset, length in found.fields:
            head[offset : offset + length] = bytes(length)
        heads.append(head)
    if heads[0] != heads[1]:
        return False
    with open(built, "rb") as first, open(signed, "rb") as second:
        for file in (first, second):
            file.seek(len(before.head))
        left = before.start - len(before.head)
        while left > 0:
            block = min(left, 1 << 20)
            if first.read(block) != second.read(block):
                return False
            left -= block
    return True


# A PE file's optional header's magic, PE32's and PE32+'s, with where its
# data directories start in it; the certificate table, where an Authenticode
# signature is, is the fifth of them, each eight bytes. The header's
# CheckSum is at the same place in both.
PE_DIRECTORIES = {0x10B: 96, 0x20B: 112}
CERTIFICATE_TABLE = 4
PE_CHECKSUM = 64


class CertificateEntry(NamedTuple):
    """Where a PE file's header keeps what an Authenticode signature changes
    in it, by offset in the file: its CheckSum, at CHECKSUM, and its
    certificate table's entry, at ENTRY, which gives the table's OFFSET and
    SIZE, both 0 in a file no one signed."""

    checksum: int
    entry: int
    offset: int
    size: int


def certificate_entry(read):
    """The CertificateEntry of the PE file whose bytes READ(offset, length)
    gives. None for a file that is not PE, and False for one whose header is
    cut short, of no kind Windows runs, or gives no certificate table: what
    Windows would not load as signed."""
    dos = read(0, 64)
    if len(dos) < 64 or dos[:2] != b"MZ":
        return None
    at, = struct.unpack_from("<I", dos, 0x3C)
    head = read(at, 24 + 2)
    if len(head) < 26 or head[:4] != b"PE\0\0":
        return None
    directories = PE_DIRECTORIES.get(struct.unpack_from("<H", head, 24)[0])
    if directories is None:
        return False
    optional = read(at + 24, directories + 8 * (CERTIFICATE_TABLE + 1))
    if len(optional) < directories + 8 * (CERTIFICATE_TABLE + 1):
        return False
    count, = struct.unpack_from("<I", optional, directories - 4)
    if count <= CERTIFICATE_TABLE:
        return False
    entry = directories + 8 * CERTIFICATE_TABLE
    offset, size = struct.unpack_from("<II", optional, entry)
    return CertificateEntry(at + 24 + PE_CHECKSUM, at + 24 + entry, offset, size)


def has_signature(read, name):
    """Whether the PE file NAME, whose bytes READ(offset, length) gives, is
    signed: whether its header gives it a certificate table, where Windows
    reads an Authenticode signature from. None for a file that is not PE,
    and False for one whose header is cut short or of no kind Windows runs:
    what Windows would not load as signed. A build of Xrio Browser signs
    none of its binaries, and every binary of Microsoft's that Chromium's
    build copies into a Windows output is signed, so a signed binary in an
    output directory is one the build copied from another."""
    entry = certificate_entry(read)
    return entry and entry.offset != 0 and entry.size != 0


class Refusing(NamedTuple):
    """What check() refuses of an archive's files: those READER, a reader of
    a file's bytes as has_symbol_table is, gives True of, which its refusal
    calls WHAT."""

    reader: Callable
    what: str


# An archive's binaries are stripped; a test bundle's are a Windows build's,
# whose symbols are in files it leaves out, and none of them is signed.
ARCHIVE_REFUSALS = (
    Refusing(has_symbol_table, "binaries with a symbol table"),
    Refusing(has_local_symbols, "Mach-O files with local symbols"),
)
TESTS_REFUSALS = (Refusing(has_signature, "signed binaries, which no build of Xrio Browser makes"),)


def read_with(reader, path, name):
    """What READER, a reader of a file's bytes as has_symbol_table is, gives
    of the file at PATH, which a refusal names as NAME."""
    with open(path, "rb") as file:
        def read(offset, length):
            file.seek(offset)
            return file.read(length)

        return reader(read, name)


def read_bytes_with(reader, data, name):
    """What READER, a reader of a file's bytes as has_symbol_table is, gives
    of DATA, a file's bytes, which a refusal names as NAME."""
    return reader(lambda offset, length: data[offset : offset + length], name)


def has_local_symbols_in(path, name):
    """has_local_symbols of the file at PATH, which a refusal names as NAME."""
    return read_with(has_local_symbols, path, name)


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


def host_strip(src):
    """The host's strip, as Chromium's Linux installer strips, which needs
    nothing of the checkout SRC."""
    return ["strip"]


def llvm_strip(src):
    """SRC's own llvm-strip, of local and debugging symbols, as Chromium's
    official macOS build strips every binary it links (its
    build/config/apple:strip_all)."""
    return [str(src / LLVM_STRIP), "-x", "-S"]


def strip_in_place(path, name, stripping, src, scratch):
    """Strips PATH, the copy of NAME, as STRIPPING says, with the checkout
    whose src is SRC, writing the stripped file in a folder of its own in
    SCRATCH, outside the copies, where it can take the place of no other
    copy, and under PATH's own name, since llvm-strip signs a Mach-O file
    the linker signed again by the name of the file it writes: refused if it
    is not a stripped binary once it has run."""
    folder = Path(tempfile.mkdtemp(dir=scratch))
    stripped = folder / path.name
    result = subprocess.run([*stripping.command(src), "-o", str(stripped), str(path)], capture_output=True, text=True)
    if result.returncode != 0:
        raise PackError(f"strip failed for {name}: {result.stderr.strip()}")
    os.replace(stripped, path)
    folder.rmdir()
    if read_with(stripping.reader, path, name) is not False:
        raise PackError(f"{name} is no {stripping.stripped} once stripped")


LINUX = System(
    executable="chrome",
    identity=(Identifying("chrome", "chrome"),),
    graph=GRAPH,
    inputs=(),
    taken=linux_files,
    left_out=LEFT_OUT_ON_LINUX,
    fonts=True,
    stripping=Stripping(host_strip, has_symbol_table, "ELF file without a symbol table"),
)

# A Windows build's binaries are taken as built: the build writes their
# symbols, where it writes any, into .pdb files its list does not name. A
# Session on Windows presents the machine's own fonts.
WINDOWS = System(
    executable="chrome.exe",
    identity=(Identifying("chrome", "chrome.exe"), Identifying("chrome_dll", "chrome.dll")),
    graph=WINDOWS_GRAPH,
    inputs=("win",),
    taken=windows_files,
    left_out=LEFT_OUT_ON_WINDOWS,
    fonts=False,
    stripping=None,
)

# Verify the complete macOS bundle and the packaging folder its release
# uses to sign it. archive_payload selects the files to include. The build records
# no target system, and its inputs are hashed as a Linux build's,
# browser-inputs.sh knowing no other. A macOS build applies no Persona, so a
# Session on a Mac presents the Mac's fonts.
MACOS = System(
    executable=MAC_EXECUTABLE,
    identity=(
        Identifying("chrome_app", MAC_BUNDLE, bundle=True),
        Identifying("chrome_packaging", MAC_PACKAGING, bundle=True),
    ),
    graph=(),
    inputs=(),
    taken=mac_files,
    left_out={},
    fonts=False,
    stripping=Stripping(llvm_strip, has_local_symbols, "Mach-O file without local symbols"),
)


def copy_and_check(files, tree, src, repo, out, record, version):
    """Copies the files of FILES into TREE, by their archive paths, and
    checks the copies: those of OUT were built no later than its record,
    which is still as it was read; the browser is the one the record
    identifies, a bundle by the files and links of FILES in it; fonts,
    where the system ships them, are those sources.txt lists, with their
    checksums; and every Persona library entry is for VERSION, in one
    Persona schema. Then strips the binaries the list marks, with the
    checkout whose src is SRC. Gives the length of the browser's executable
    as it was copied, before it was stripped, and that schema."""
    copied = {
        name: copy_hashed(entry.source, tree / name, record.written if entry.source.is_relative_to(out) else None)
        for name, entry in files.items()
        if isinstance(entry, File)
    }
    if read_record(out, variant=None) != record:
        raise PackError(f"{out}'s build record changed while it was packed: pack once no build runs there")
    hashes = {name: copy.sha256 for name, copy in copied.items()}
    links = {name: entry.target for name, entry in files.items() if isinstance(entry, Link)}
    for identifying in (*record.system.identity, *LICENSE_IDENTITIES):
        checksum = identifying.checksum(hashes, links)
        if checksum is None:
            raise PackError(
                f"the build's list takes no {identifying.path}, which build.sh's record identifies the browser by"
            )
        if checksum != record.checksums[identifying.line]:
            raise PackError(f"{identifying.path} is not the one build.sh recorded: build chrome with build.sh")
    if record.system.fonts:
        check_fonts(repo, hashes)
    check_license_files(tree, repo)
    schema = library_schema(tree, files, version)
    for name, entry in sorted(files.items()):
        if isinstance(entry, File) and entry.strip:
            strip_in_place(tree / name, name, record.system.stripping, src, tree.parent)
    return copied[record.system.executable].length, schema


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


def payload_identifier(inputs, tree, modes, links):
    """The identifier of a build of INPUTS that ships TREE's files, whose
    modes MODES gives by name, and the symbolic links LINKS gives the
    targets of: a hash of the inputs, then of each file's path, mode and
    bytes and each link's path and target, in sorted order. A build without
    links has the identifier it had before archives held any."""
    digest = hashlib.sha256(f"inputs {inputs}\n".encode())
    for name in sorted({*modes, *links}):
        if name in links:
            # Neither a path nor a target holds a NUL, so none is taken for
            # another.
            digest.update(f"link {name}\0{links[name]}\n".encode())
            continue
        file = hashlib.sha256()
        with open(tree / name, "rb") as content:
            for block in iter(lambda: content.read(1 << 20), b""):
                file.update(block)
        digest.update(f"{modes[name]:o} {file.hexdigest()} {name}\n".encode())
    return digest.hexdigest()[:16]


def tar_entry(name, kind, mode, size=0, target=""):
    """A tar entry for NAME, of TARGET for a link, that holds nothing of the
    machine that packed it: no owner, no date."""
    info = tarfile.TarInfo(name)
    info.type = kind
    info.mode = mode
    info.size = size
    info.linkname = target
    info.mtime = 0
    info.uid = info.gid = 0
    info.uname = info.gname = ""
    return info


# A symbolic link's mode in the archive, as Linux gives every link: what
# counts is its target's own.
LINK = 0o777


def write(archive, tree, modes, links):
    """Writes the archive of TREE's files, whose modes MODES gives by name,
    and of the symbolic links LINKS gives the targets of: each folder
    before what it holds, every entry in sorted order."""
    names = sorted({*modes, *links})
    folders = sorted({str(parent) for name in names for parent in PurePosixPath(name).parents if str(parent) != "."})
    with lzma.open(archive, "xb", format=lzma.FORMAT_XZ, check=lzma.CHECK_CRC64, preset=PRESET) as compressed:
        with tarfile.open(fileobj=compressed, mode="w", format=tarfile.PAX_FORMAT) as tar:
            for folder in folders:
                tar.addfile(tar_entry(folder, tarfile.DIRTYPE, FOLDER))
            for name in names:
                if name in links:
                    tar.addfile(tar_entry(name, tarfile.SYMTYPE, LINK, target=links[name]))
                    continue
                with open(tree / name, "rb") as content:
                    size = os.fstat(content.fileno()).st_size
                    tar.addfile(tar_entry(name, tarfile.REGTYPE, modes[name], size), content)


# How much of each of the archive's files check() keeps as it reads it, so
# that both binary readers read a header from it, not again from the file's
# start: an ELF header is 64 bytes, a Mach-O header 32.
HEAD = 64


def check(archive, expected, links=None, refusing=ARCHIVE_REFUSALS):
    """Refuses ARCHIVE unless it holds no file MICROSOFT_FILES names and no
    file named as a profile or that begins as one, its files are EXPECTED's
    paths and its symbolic links those LINKS gives the targets of, no more
    and no fewer, it holds nothing but files, folders and links, and none of
    its files is one a reader of REFUSING gives True of, by default an ELF
    file with a symbol table or a Mach-O file with local symbols other
    than the sole executable header entry. Gives the archive's file sizes
    by path."""
    links = links or {}
    sizes, found, profiles = {}, {}, []
    refused = {refusal: [] for refusal in refusing}
    with tarfile.open(archive, "r:xz") as tar:
        for member in tar:
            if member.isdir():
                continue
            if member.issym():
                found[member.name] = member.linkname
                continue
            if not member.isfile():
                raise PackError(f"{archive} holds {member.name}, which is neither a file, a folder nor a link")
            sizes[member.name] = member.size
            content = tar.extractfile(member)
            head = content.read(HEAD)
            position = len(head)
            if named_as_profile(member.name) or head.startswith(PROFILE_HEADS):
                profiles.append(member.name)

            def read(offset, length):
                # The head as kept; past it, forward only, as the archive is
                # read once from its start, skipping a block at a time;
                # behind what was read, the bytes are read again from the
                # member's start.
                nonlocal position
                if offset + length <= len(head):
                    return head[offset : offset + length]
                if offset < len(head):
                    return head[offset:] + read(len(head), offset + length - len(head))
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

            for refusal, names in refused.items():
                if refusal.reader(read, member.name):
                    names.append(member.name)
    microsoft = sorted(name for name in sizes if PurePosixPath(name).name.lower() in MICROSOFT_FILES)
    if microsoft:
        raise PackError(f"{archive} holds files of Microsoft's toolchain: {microsoft}")
    if profiles:
        raise PackError(f"{archive} holds profiles for profile-guided optimization: {profiles}")
    extra, missing = sorted(set(sizes) - set(expected)), sorted(set(expected) - set(sizes))
    if extra or missing:
        raise PackError(f"{archive} holds files the list does not name, {extra}, or misses ones it names, {missing}")
    other = sorted(name for name in {*found, *links} if found.get(name) != links.get(name))
    if other:
        raise PackError(f"{archive} holds links other than the list's, or misses ones it names: {other}")
    for refusal, names in refused.items():
        if names:
            raise PackError(f"{archive} holds {refusal.what}: {names}")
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


def release_inventory(src, repo, out, record, files, *, report=False):
    """Checks the build evidence against the reviewed findings for its platform."""
    from dataclasses import asdict
    from license_inventory import InventoryError, check_inventory, inventory

    if record.system is MACOS:
        check_graph(out, record.written, LINUX)
    platform, system = {
        LINUX.executable: ("linux-x64", "linux"),
        MACOS.executable: ("darwin-arm64", "mac"),
        WINDOWS.executable: ("win-x64", "win"),
    }[record.system.executable]
    paths = {
        name: entry.source.relative_to(out).as_posix()
        for name, entry in files.items()
        if isinstance(entry, File) and entry.source.is_relative_to(out) and name not in LICENSE_OUTPUTS
    }
    try:
        findings, declarations = inventory(src, out, system, record.text, paths)
        if report:
            print(json.dumps({"platform": platform, "findings": [asdict(item) for item in findings],
                              "declarations": [asdict(item) for item in declarations]}, indent=2))
        else:
            check_inventory(repo, platform, findings, declarations)
    except InventoryError as error:
        raise PackError(str(error)) from None


def pack(src, repo, out, archive, variant="release", *, require_inventory=False):
    """Packs the build of VARIANT in OUT into ARCHIVE: the archive's
    identifier, the sizes of its files by their paths in it, the path of the
    browser's executable in it, and its size as it was built."""
    if archive.exists():
        raise PackError(f"{archive} exists already")
    version = browser_version(repo)
    record = read_record(out, variant)
    inputs = inputs_of(repo, variant, record.system)
    if record.inputs != inputs:
        raise PackError(f"{out} holds a build of the inputs {record.inputs}, not {repo}'s {inputs}: build again")
    check_graph(out, record.written, record.system)
    files = plan(src, repo, out, record)
    payload = archive_payload(files)
    if require_inventory or (record.system is WINDOWS and variant == "release") or (out / "xrio-source-manifest.json").exists():
        release_inventory(src, repo, out, record, payload)
    # Beside the archive, which may be large, and gone however packing ends.
    with tempfile.TemporaryDirectory(prefix=".packing-", dir=archive.parent) as scratch:
        tree = Path(scratch) / "tree"
        built, persona_schema = copy_and_check(files, tree, src, repo, out, record, version)
        modes = {name: entry.mode for name, entry in payload.items() if isinstance(entry, File)}
        links = {name: entry.target for name, entry in payload.items() if isinstance(entry, Link)}
        build = payload_identifier(inputs, tree, modes, links)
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
        write(partial, tree, modes, links)
        sizes = check(partial, modes, links)
        publish(partial, archive)
    return build, sizes, record.system.executable, built


@dataclass(frozen=True)
class TestsRecord:
    """build.sh's record of the native test binaries it built last in an
    output directory: the inputs it names, the revision of src it compiled,
    the folder it set Microsoft's toolchain up from, the SHA-256 of each
    binary, by its name, and its text and file, by which it is told from a
    record written since."""

    inputs: str
    source: str
    toolchain: Path
    binaries: dict
    text: bytes
    file: FileIdentity

    @property
    def written(self):
        """When build.sh wrote it, in nanoseconds: after every binary."""
        return self.file.modified


def read_tests_record(out, variant):
    """build.sh's record of the native test binaries of a Windows build in
    OUT, as record_fields() reads it, naming the toolchain's folder once, by
    its absolute path, and each binary once with its SHA-256: of a build of
    VARIANT, or of any variant when VARIANT is None."""
    path = out / TESTS_RECORD
    text, stat, fields = record_fields(path, variant, "build the native tests with build.sh")
    if fields.get("target_os") != ["win"]:
        raise PackError(
            f"{path} is not of a Windows build: pack.py --tests packs a Windows build's tests alone, "
            "and a build for another system runs them where it is"
        )
    toolchain = fields.get("toolchain", [])
    if not (len(toolchain) == 1 and PurePosixPath(toolchain[0]).is_absolute()):
        raise PackError(
            f"{path} names no folder the build set Microsoft's toolchain up from: build the native tests again "
            "with build.sh"
        )
    binaries = {}
    for name, values in fields.items():
        if name in RECORD_HEAD:
            continue
        if not (len(values) == 1 and SHA256.fullmatch(values[0])):
            raise PackError(f"{path} gives {name} no single SHA-256")
        binaries[name] = values[0]
    if not binaries:
        raise PackError(f"{path} names no test binary: build the native tests with build.sh")
    return TestsRecord(
        fields["inputs"][0], fields["source"][0], Path(toolchain[0]), binaries, text, file_identity(stat)
    )


@dataclass(frozen=True)
class Blob:
    """One file of the test bundle read from the source's history: its
    object's name there, and its mode."""

    object: str
    mode: int


def bundle_folder(src, out):
    """OUT's path in SRC, the path in the test bundle of what the binaries'
    dependencies name in OUT: two folders deep, as Chromium's test binaries
    on Windows find the source tree two folders above themselves
    (base/base_paths_win.cc, DIR_SRC_TEST_DATA_ROOT)."""
    try:
        folder = PurePosixPath(out.relative_to(src).as_posix())
    except ValueError:
        raise PackError(f"{out} is not inside {src}") from None
    if len(folder.parts) != 2 or ".." in folder.parts:
        raise PackError(f"{out} is not two folders below {src}, where a test binary finds the source tree")
    return str(folder)


def tests_dependencies(out, folder, record):
    """What the runtime dependencies of each binary RECORD names name, by
    their paths in the test bundle, where FOLDER is OUT's: those of OUT and
    those of the source tree, a folder's with a trailing /, each set sorted.
    The binaries themselves are among those of OUT. Refused: a binary
    without its dependencies, a dependencies file newer than the record, and
    a path outside the source tree."""
    made, source = {f"{folder}/{binary}.exe" for binary in record.binaries}, set()
    for binary in sorted(record.binaries):
        try:
            lines = generated_lines(out / f"{binary}.runtime_deps", record.written)
        except FileNotFoundError:
            raise PackError(f"{out} has no {binary}.runtime_deps: build the native tests with build.sh") from None
        for line in lines:
            entry = line.strip()
            if not entry:
                continue
            path = posixpath.normpath(posixpath.join(folder, entry))
            if posixpath.isabs(entry) or path == ".." or path.startswith("../"):
                raise PackError(f"{binary}'s runtime dependencies name {entry}, outside the source tree")
            if path == folder:
                raise PackError(f"{binary}'s runtime dependencies name the whole of {out}")
            named = f"{path}/" if entry.endswith("/") else path
            (made if path.startswith(f"{folder}/") else source).add(named)
    return sorted(made), sorted(source)


def left_out_of_tests(name):
    """Why the test bundle leaves out NAME, a path in an output directory,
    or None where it takes it."""
    if PurePosixPath(name).name.lower() in MICROSOFT_FILES:
        return "Microsoft's toolchain's, which no bundle holds"
    return next((why for ending, why in LEFT_OUT_OF_TESTS.items() if name.lower().endswith(ending)), None)


def made_tests_files(out, folder, named):
    """The files of OUT, whose path in the bundle is FOLDER, that NAMED, paths
    in the bundle, a folder's with a trailing /, names, a folder's every file
    below it, less what left_out_of_tests() leaves out, whether or not OUT
    holds it: each File by its path in the bundle, a binary or a library
    EXECUTABLE, and why each file left out is, by its path in OUT. Refused:
    a named file OUT lacks, a file named as a folder or a folder as a file,
    and a symbolic link below OUT anywhere in a named folder, or on a named
    path but that of a file left out as named, which is not read: a build
    writes a link in no folder a test binary needs, and one could lead
    outside OUT."""
    files, left = {}, {}
    for name in named:
        relative = name[len(folder) + 1 :].rstrip("/")
        why = left_out_of_tests(relative)
        if why is not None and not name.endswith("/"):
            left[relative] = why
            continue
        path = out
        for part in PurePosixPath(relative).parts:
            path = path / part
            if path.is_symlink():
                raise PackError(f"{path} is a symbolic link, which the test bundle does not take from a build")
        if name.endswith("/") != path.is_dir() or not (path.is_dir() or path.is_file()):
            if not path.exists():
                raise PackError(f"{out} has no {relative}, which a test binary's runtime dependencies name")
            kind = "a folder" if path.is_dir() else "a file" if path.is_file() else "neither a file nor a folder"
            raise PackError(f"a test binary's runtime dependencies name {name[len(folder) + 1 :]}, which {out} holds as {kind}")
        for file in below(path) if path.is_dir() else [path]:
            if file.is_symlink():
                raise PackError(f"{file} is a symbolic link, which the test bundle does not take from a build")
            inside = file.relative_to(out).as_posix()
            why = left_out_of_tests(inside)
            if why is not None:
                left[inside] = why
                continue
            files[f"{folder}/{inside}"] = File(file, EXECUTABLE if inside.endswith((".exe", ".dll")) else REGULAR)
    return files, left


def git_in(src, *arguments, given=None):
    """What git ARGUMENTS prints in SRC, as bytes, given GIVEN on its input,
    with every path an argument names taken literally."""
    try:
        result = subprocess.run(
            ["git", "--literal-pathspecs", "-C", str(src), *arguments], input=given, capture_output=True
        )
    except FileNotFoundError:
        raise PackError("git is not on PATH") from None
    if result.returncode != 0:
        raise PackError(f"git {arguments[0]} in {src} failed: {result.stderr.decode(errors='replace').strip()}")
    return result.stdout


def source_tests_files(src, record, named):
    """The files of the source tree that NAMED, paths in it, a folder's with
    a trailing /, names, everything below a folder, as SRC's history holds
    them at the revision RECORD names as the build's source: each a Blob,
    EXECUTABLE where history gives it an execute bit, by its path; and why
    each path the bundle goes without is, by its path, each symbolic link
    among them. Refused: a path the history does not hold and a repository
    of its own that it holds where NAMED reaches, unless
    NOT_IN_SOURCE_HISTORY names it, and a file named as a folder or a folder
    as a file."""
    if not named:
        return {}, {}
    paths = [name.rstrip("/") for name in named]
    listed = git_in(src, "ls-tree", "-r", "-z", "--full-tree", record.source, "--", *paths)
    entries = {}
    for line in listed.split(b"\0"):
        if line:
            fields, _, path = os.fsdecode(line).partition("\t")
            mode, kind, name = fields.split(" ")
            entries[path] = (mode, kind, name)
    files, left = {}, {}
    for named_path in named:
        path = named_path.rstrip("/")
        below_it = {name: entry for name, entry in entries.items() if name == path or name.startswith(f"{path}/")}
        if not below_it:
            if path in NOT_IN_SOURCE_HISTORY:
                left[path] = NOT_IN_SOURCE_HISTORY[path]
                continue
            raise PackError(
                f"{src}'s history at {record.source} holds no {named_path}, which a test binary's runtime dependencies "
                "name: name it, with why, among what the bundle goes without"
            )
        exact = below_it.get(path)
        if exact is not None and exact[0] == "120000":
            left[path] = SOURCE_LINK
            continue
        if exact is not None and exact[1] == "blob" and named_path.endswith("/"):
            raise PackError(f"a test binary's runtime dependencies name {named_path}, which history holds as a file")
        if exact is None and not named_path.endswith("/"):
            raise PackError(f"a test binary's runtime dependencies name {named_path}, which history holds as a folder")
        for name, (mode, kind, object_name) in below_it.items():
            if kind == "commit":
                if name not in NOT_IN_SOURCE_HISTORY:
                    raise PackError(
                        f"{name}, which a test binary's runtime dependencies name or reach through {named_path}, is a "
                        "repository of its own, which pack.py reads no test data from: name it, with why, among what "
                        "the bundle goes without"
                    )
                left[name] = NOT_IN_SOURCE_HISTORY[name]
                continue
            if mode == "120000":
                left[name] = SOURCE_LINK
            elif mode in ("100644", "100755"):
                files[name] = Blob(object_name, EXECUTABLE if mode == "100755" else REGULAR)
            else:
                raise PackError(f"{name} has the mode {mode} in {src}'s history, which is neither a file's nor a link's")
    return files, left


def blobs(src, names):
    """The bytes of each of the objects NAMES names in SRC's repository, by
    its name, read in one git."""
    given = "".join(f"{name}\n" for name in names).encode()
    batch = git_in(src, "cat-file", "--batch", given=given)
    found, at = {}, 0
    for name in names:
        end = batch.index(b"\n", at)
        header = batch[at:end].decode().split(" ")
        if len(header) != 3 or header[0] != name or header[1] != "blob":
            raise PackError(f"{src}'s repository holds no blob {name}")
        size = int(header[2])
        found[name] = batch[end + 1 : end + 1 + size]
        at = end + 2 + size
    return found


def tests_plan(src, out, record):
    """Every file of the test bundle of the Windows build in OUT but its own
    file, by its path in it: the binaries RECORD names and what their
    runtime dependencies name, as tests_dependencies() reads them, of OUT as
    made_tests_files() takes them, of the source tree as
    source_tests_files() reads them; the path of OUT in it; and why each
    path the dependencies name or reach is left out, by its path in OUT or in
    the source tree."""
    folder = bundle_folder(src, out)
    made, source = tests_dependencies(out, folder, record)
    made_files, left = made_tests_files(out, folder, made)
    source_files, gone_without = source_tests_files(src, record, source)
    files = {**made_files, **source_files}
    left.update(gone_without)
    for binary in record.binaries:
        if f"{folder}/{binary}.exe" not in files:
            raise PackError(f"{binary}.exe is not a file the test bundle takes")
    refuse_microsoft_files(files)
    return files, folder, left


def file_sha256(path):
    """The SHA-256 of the file at PATH."""
    digest = hashlib.sha256()
    with open(path, "rb") as content:
        for block in iter(lambda: content.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


class Toolchain:
    """The files below FOLDER, the folder Microsoft's toolchain is kept in,
    by their sizes, so that a file is compared with them by its bytes and
    only those of its size are read, each once. An empty file holds nothing
    of the toolchain's, so none is compared."""

    def __init__(self, folder):
        self.folder = folder
        self.sizes = {}
        self.hashed = {}
        for path in below(folder):
            if not path.is_symlink() and path.is_file():
                size = path.stat().st_size
                if size:
                    self.sizes.setdefault(size, []).append(path)

    def holds(self, path):
        """Whether a file below the folder holds the same bytes as the file
        at PATH, whatever either's name."""
        return self.holds_sized(path.stat().st_size, lambda: file_sha256(path))

    def holds_bytes(self, data):
        """Whether a file below the folder holds DATA, whatever its name."""
        return self.holds_sized(len(data), lambda: hashlib.sha256(data).hexdigest())

    def holds_sized(self, size, digest):
        """Whether a file below the folder holds bytes of SIZE whose SHA-256
        is DIGEST(), which is called only when a file there has that size."""
        candidates = self.sizes.get(size)
        if not candidates:
            return False
        sha256 = digest()
        for candidate in candidates:
            if candidate not in self.hashed:
                self.hashed[candidate] = file_sha256(candidate)
            if self.hashed[candidate] == sha256:
                return True
        return False


def toolchain_of(folder, out):
    """FOLDER, the folder the record of the Windows build in OUT gives, as
    the Toolchain that build copied Microsoft's files from. Refused: an OUT
    whose own folder, where a Windows build copies them, holds none of the
    files MICROSOFT_FILES names, and a FOLDER that lacks the bytes of any
    one it holds, as one that is no longer that toolchain does: a comparison
    with it would find nothing."""
    copied = sorted(path for path in out.iterdir() if path.name.lower() in MICROSOFT_FILES and path.is_file())
    if not copied:
        raise PackError(
            f"{out} holds none of the files Chromium's build copies from Microsoft's toolchain into a Windows output, "
            "so the toolchain it was built with cannot be checked"
        )
    toolchain = Toolchain(folder)
    lacking = [path.name for path in copied if not toolchain.holds(path)]
    if lacking:
        raise PackError(
            f"{folder} does not hold the bytes of {lacking}, which the build in {out} copied from Microsoft's "
            "toolchain: it is no longer the toolchain that build was set up from, so build again"
        )
    return toolchain


def history_blobs(src, files):
    """Each Blob of FILES, of SRC's history, by its path in the bundle, with
    the object's bytes, read 256 objects at a time, so that no more than one
    batch's bytes are held at once."""
    named = {name: entry for name, entry in files.items() if isinstance(entry, Blob)}
    names = sorted(named)
    for start in range(0, len(names), 256):
        batch = names[start : start + 256]
        read = blobs(src, sorted({named[name].object for name in batch}))
        for name in batch:
            yield name, read[named[name].object]


def refuse_taken(signed, copies, toolchain):
    """Refuses a test bundle that would take SIGNED, the names of signed
    binaries, or COPIES, those of files that hold the bytes of a file of
    TOOLCHAIN."""
    if signed:
        raise PackError(
            f"the test bundle would take signed binaries, which no build of Xrio Browser makes, so the build copied "
            f"them from another, as it copies Microsoft's toolchain files: {sorted(signed)}"
        )
    if copies:
        raise PackError(
            f"the test bundle would take files that hold the same bytes as files of {toolchain.folder}: {sorted(copies)}"
        )


def check_sources(files, src, toolchain):
    """Refuses FILES, each read where copy_tests() copies it from, before
    anything is copied, as refuse_taken() refuses them: so that a signed
    binary, or a file that holds the bytes of a file of TOOLCHAIN, is never
    copied beside the bundle, where whatever copies that folder could take
    it along. copy_tests() checks the copies again, which are what is
    packed."""
    signed, copies = [], []
    for name, entry in files.items():
        if isinstance(entry, File):
            if read_with(has_signature, entry.source, name):
                signed.append(name)
            if toolchain.holds(entry.source):
                copies.append(name)
    for name, data in history_blobs(src, files):
        if read_bytes_with(has_signature, data, name):
            signed.append(name)
        if toolchain.holds_bytes(data):
            copies.append(name)
    refuse_taken(signed, copies, toolchain)


def copy_tests(files, tree, src, out, record, folder, toolchain):
    """Copies the files of FILES into TREE, by their paths in the bundle, and
    checks the copies: those of OUT were built no later than RECORD, which is
    still as it was read; those of history are its objects, by their names;
    none is a signed binary, nor holds the bytes of a file of TOOLCHAIN, the
    Toolchain the build copied Microsoft's files from; and each binary
    RECORD names is the one it identifies, in FOLDER."""
    hashes = {
        name: copy_hashed(entry.source, tree / name, record.written).sha256
        for name, entry in files.items()
        if isinstance(entry, File)
    }
    for name, data in history_blobs(src, files):
        path = tree / name
        path.parent.mkdir(parents=True, exist_ok=True)
        with open(path, "xb") as written:
            written.write(data)
    if read_tests_record(out, variant=None) != record:
        raise PackError(f"{out}'s native tests record changed while it was packed: pack once no build runs there")
    refuse_taken(
        [name for name in files if read_with(has_signature, tree / name, name)],
        [name for name in files if toolchain.holds(tree / name)],
        toolchain,
    )
    for binary, sha256 in sorted(record.binaries.items()):
        if hashes.get(f"{folder}/{binary}.exe") != sha256:
            raise PackError(f"{binary}.exe is not the one build.sh recorded: build the native tests with build.sh")


def pack_tests(src, repo, out, bundle, variant="release"):
    """Packs the native test binaries of the Windows build of VARIANT in OUT,
    with what they need to run, into BUNDLE: the sizes of the bundle's files
    by their paths in it, and why each path its dependencies named or
    reached is left out, by its path in OUT or in the source tree. No file
    of the bundle holds the bytes of a file of the folder the build's record
    gives as the one it set Microsoft's toolchain up from, which must still
    be that toolchain."""
    if bundle.exists():
        raise PackError(f"{bundle} exists already")
    version = browser_version(repo)
    record = read_tests_record(out, variant)
    inputs = inputs_of(repo, variant, WINDOWS)
    if record.inputs != inputs:
        raise PackError(f"{out} holds native tests of the inputs {record.inputs}, not {repo}'s {inputs}: build again")
    copied_from = toolchain_of(record.toolchain, out)
    files, folder, left = tests_plan(src, out, record)
    check_sources(files, src, copied_from)
    with tempfile.TemporaryDirectory(prefix=".packing-", dir=bundle.parent) as scratch:
        tree = Path(scratch) / "tree"
        copy_tests(files, tree, src, out, record, folder, copied_from)
        modes = {name: entry.mode for name, entry in files.items()}
        tests_file = {
            "version": version,
            "variant": variant,
            "inputs": inputs,
            "binaries": {binary: f"{folder}/{binary}.exe" for binary in sorted(record.binaries)},
        }
        (tree / TESTS_FILE).write_text(json.dumps(tests_file, indent=2) + "\n")
        modes[TESTS_FILE] = REGULAR
        partial = Path(scratch) / "bundle.tar.xz"
        write(partial, tree, modes, {})
        sizes = check(partial, modes, {}, TESTS_REFUSALS)
        publish(partial, bundle)
    return sizes, left


class Tree(NamedTuple):
    """An archive as unpacked() unpacks it: the FOLDER its files are written
    in, and the MODES of its files and the TARGETS of its symbolic links, each
    by its path in the archive."""

    folder: Path
    modes: dict
    targets: dict


def unpacked(archive, folder):
    """Unpacks ARCHIVE, a tar file, compressed or not, into FOLDER, which it
    makes: its Tree, each file's mode EXECUTABLE where the archive gives it
    any execute bit and REGULAR otherwise. It makes no link on disk, so that
    nothing is written through one. Refused: an entry other than a file, a
    folder or a link, a name that is not a relative path in its shortest
    form, a name given twice, a folder's too, and an entry below a file or a
    link, or a file or a link where a folder is."""
    modes, targets, given, folders = {}, {}, set(), set()
    folder.mkdir()
    with tarfile.open(archive) as tar:
        for member in tar:
            name = member.name
            if name in ("", ".") or name != posixpath.normpath(name) or posixpath.isabs(name) or ".." in name.split("/"):
                raise PackError(f"{archive} holds {name!r}, which is not a relative path in its shortest form")
            if name in given:
                raise PackError(f"{archive} holds {name} twice")
            given.add(name)
            parents = {str(parent) for parent in PurePosixPath(name).parents} - {"."}
            if parents & ({*modes} | {*targets}):
                raise PackError(f"{archive} holds {name} below a file or a link")
            if member.isdir():
                folders |= parents | {name}
                continue
            if name in folders:
                raise PackError(f"{archive} holds {name} as a folder and as a file or a link")
            folders |= parents
            if member.issym():
                targets[name] = member.linkname
            elif member.isfile():
                path = folder / name
                path.parent.mkdir(parents=True, exist_ok=True)
                with tar.extractfile(member) as content, open(path, "xb") as written:
                    shutil.copyfileobj(content, written)
                modes[name] = EXECUTABLE if member.mode & 0o111 else REGULAR
            else:
                raise PackError(f"{archive} holds {name}, which is neither a file, a folder nor a link")
    return Tree(folder, modes, targets)


def made_by_signing(name, built):
    """Whether NAME, a path in the signed app, is a file signing adds to the
    app whose files BUILT names: the seal of an app the build holds,
    <app>/Contents/_CodeSignature/CodeResources, or the notarization ticket
    stapled to one, <app>/Contents/CodeResources, where the build holds the
    app's Contents/Info.plist; or the seal of a framework version the build
    holds a file in, <framework>/Versions/<version>/_CodeSignature/CodeResources."""
    path = PurePosixPath(name)
    if path.name != "CodeResources":
        return False
    sealed = path.parent.name == "_CodeSignature"
    folder = path.parent.parent if sealed else path.parent
    if folder.name == "Contents" and folder.parent.suffix == ".app":
        return f"{folder}/Info.plist" in built
    framework_version = sealed and folder.parent.name == "Versions" and folder.parent.parent.suffix == ".framework"
    return framework_version and any(other.startswith(f"{folder}/") for other in built)


def same_plist(built, signed):
    """Whether the plist files at BUILT and SIGNED hold the same keys and
    values, each of the same type, in any format: as plistlib writes each
    again in its binary format, with its keys sorted, which writes a true
    and a 1 differently, though Python's == takes them for equal, and keeps
    a date's fraction of a second, which its XML format drops. An unreadable
    one is not."""
    try:
        with open(built, "rb") as before, open(signed, "rb") as after:
            return plistlib.dumps(plistlib.load(before), fmt=plistlib.FMT_BINARY) == plistlib.dumps(
                plistlib.load(after), fmt=plistlib.FMT_BINARY
            )
    except (plistlib.InvalidFileException, ValueError, TypeError, OverflowError, ExpatError):
        return False


def same_as_built(built, signed, name):
    """Whether the file at SIGNED, NAME in the signed app, is the one at
    BUILT as signing leaves it: a Mach-O file signed again, as
    same_but_signature() reads it; the app's Info.plist, which Chromium's
    signing writes again, as same_plist() reads it; any other file the same,
    byte for byte."""
    if has_local_symbols_in(built, name) is not None:
        return same_but_signature(built, signed, name)
    if name == MAC_INFO_PLIST:
        return same_plist(built, signed)
    return filecmp.cmp(built, signed, shallow=False)


def check_signed_app(built, signed):
    """Refuses SIGNED, the Tree of the signed app, unless it is the app of
    BUILT, the Tree of the unsigned archive, signed: the same links, files
    and modes, each file as same_as_built() reads it, and no file more than
    those made_by_signing() names. Gives those."""
    prefix = f"{MAC_BUNDLE}/"
    outside = sorted(name for name in {*signed.modes, *signed.targets} if not name.startswith(prefix))
    if outside:
        raise PackError(f"the signed app holds what is not in {MAC_BUNDLE}: {outside}")
    app = {name: mode for name, mode in built.modes.items() if name.startswith(prefix)}
    targets = {name: target for name, target in built.targets.items() if name.startswith(prefix)}
    problems = []
    other = sorted(name for name in {*signed.targets, *targets} if signed.targets.get(name) != targets.get(name))
    if other:
        problems.append(f"its links differ from the build's: {other}")
    missing = sorted(set(app) - set(signed.modes))
    if missing:
        problems.append(f"it lacks {missing}")
    added = sorted(set(signed.modes) - set(app))
    unsigned_added = [name for name in added if not made_by_signing(name, app)]
    if unsigned_added:
        problems.append(f"it holds {unsigned_added}, which signing does not add")
    for name in sorted(set(app) & set(signed.modes)):
        if signed.modes[name] != app[name]:
            problems.append(f"{name} has the mode {signed.modes[name]:o}, not {app[name]:o} as built")
            continue
        try:
            if not same_as_built(built.folder / name, signed.folder / name, name):
                problems.append(f"{name} differs from the build's")
        except PackError as error:
            problems.append(str(error))
    if problems:
        raise PackError(f"the signed app is not the build's, signed: {'; '.join(problems)}")
    return added


def pack_signed(unsigned, signed, archive, repo=REPOSITORY):
    """Packs into ARCHIVE the macOS build whose archive pack() wrote as
    UNSIGNED, with its app as signed in SIGNED, a tar file of that app
    alone, once check_signed_app() has checked it: the signed app, the
    unsigned archive's Persona library and license files, and a build file that gives the
    same version, variant, inputs and Persona schema, and the identifier of
    what this archive ships. The packaging folder stays out. Gives the
    archive's identifier, and the sizes of its files by their paths in it."""
    if archive.exists():
        raise PackError(f"{archive} exists already")
    with tempfile.TemporaryDirectory(prefix=".packing-", dir=archive.parent) as scratch:
        built = unpacked(unsigned, Path(scratch) / "built")
        for name in (*built.modes, *built.targets):
            if MAC_SHADER_CACHE.fullmatch(name):
                raise PackError(f"{unsigned} holds the omitted ANGLE Metal shader cache: {name}")
        folders = {MAC_BUNDLE, MAC_PACKAGING, PERSONAS}
        known = {BUILD_FILE, *LICENSE_FILES}
        unknown = sorted(name for name in {*built.modes, *built.targets}
                         if name not in known and name.split("/")[0] not in folders)
        if MAC_EXECUTABLE not in built.modes or BUILD_FILE not in built.modes or unknown:
            raise PackError(f"{unsigned} is no archive of a macOS build that pack.py wrote: it holds {unknown}")
        try:
            with open(built.folder / BUILD_FILE) as file:
                said = json.load(file)
        except ValueError:
            said = None
        if not (isinstance(said, dict) and all(isinstance(said.get(key), str) for key in ("version", "variant", "inputs"))
                and type(said.get("personaSchema")) is int):
            raise PackError(f"{unsigned}'s {BUILD_FILE} gives no version, variant, inputs and Persona schema")
        check_license_files(built.folder, repo)
        tree = unpacked(signed, Path(scratch) / "tree")
        for name in check_signed_app(built, tree):
            tree.modes[name] = REGULAR
        for name in sorted(name for name in built.modes if name in LICENSE_FILES or name.startswith(f"{PERSONAS}/")):
            copy_hashed(built.folder / name, tree.folder / name)
            tree.modes[name] = built.modes[name]
        build = payload_identifier(said["inputs"], tree.folder, tree.modes, tree.targets)
        build_file = {
            "version": said["version"],
            "build": build,
            "variant": said["variant"],
            "inputs": said["inputs"],
            "personaSchema": said["personaSchema"],
        }
        (tree.folder / BUILD_FILE).write_text(json.dumps(build_file, indent=2) + "\n")
        tree.modes[BUILD_FILE] = REGULAR
        partial = Path(scratch) / "archive.tar.xz"
        write(partial, tree.folder, tree.modes, tree.targets)
        sizes = check(partial, tree.modes, tree.targets)
        publish(partial, archive)
    return build, sizes


def object_identifier(dotted):
    """The DER content octets of the object identifier DOTTED."""
    first, second, *rest = (int(arc) for arc in dotted.split("."))
    encoded = bytearray()
    for arc in (40 * first + second, *rest):
        octets = [arc & 0x7F]
        arc >>= 7
        while arc:
            octets.append(0x80 | arc & 0x7F)
            arc >>= 7
        encoded += bytes(reversed(octets))
    return bytes(encoded)


# An Authenticode signature as Microsoft's signtool writes one, with
# /fd sha256 and an RFC 3161 time stamp: a WIN_CERTIFICATE of revision 2.0
# holding a PKCS #7 SignedData, appended as the file's certificate table
# after the zero bytes that bring the file to a multiple of eight. Its
# content, an SpcIndirectDataContent, gives the SHA-256 of the file but for
# the CheckSum, the table's entry and the table itself; its one signer signs
# the content with RSA, and its time stamp, an RFC 3161 token, is of that
# signature.
WIN_CERTIFICATE = struct.Struct("<IHH")
WIN_CERT_REVISION_2_0 = 0x0200
WIN_CERT_TYPE_PKCS_SIGNED_DATA = 0x0002
SEQUENCE, SET, INTEGER, BIT_STRING, OCTET_STRING, NULL, OBJECT = 0x30, 0x31, 0x02, 0x03, 0x04, 0x05, 0x06
FIRST, SECOND = 0xA0, 0xA1
SIGNED_DATA = object_identifier("1.2.840.113549.1.7.2")
SPC_INDIRECT_DATA = object_identifier("1.3.6.1.4.1.311.2.1.4")
SPC_PE_IMAGE_DATA = object_identifier("1.3.6.1.4.1.311.2.1.15")
SHA256_ALGORITHM = object_identifier("2.16.840.1.101.3.4.2.1")
RSA_ENCRYPTION = object_identifier("1.2.840.113549.1.1.1")
SHA256_WITH_RSA = object_identifier("1.2.840.113549.1.1.11")
CONTENT_TYPE = object_identifier("1.2.840.113549.1.9.3")
MESSAGE_DIGEST = object_identifier("1.2.840.113549.1.9.4")
RFC3161_TIME_STAMP = object_identifier("1.3.6.1.4.1.311.3.3.1")
TST_INFO = object_identifier("1.2.840.113549.1.9.16.1.4")
# The DER of a SHA-256 DigestInfo up to its hash, which an RSA signature of
# PKCS #1 v1.5 holds.
SHA256_DIGEST_INFO = bytes.fromhex("3031300d060960864801650304020105000420")


class Der(NamedTuple):
    """A DER element: its TAG, its content octets VALUE, and the element
    WHOLE, its tag and length included."""

    tag: int
    value: bytes
    whole: bytes


def der_element(data, at):
    """The DER element at AT in DATA, and where it ends. Refused: one cut
    short, of BER's indefinite length or a length longer than it needs,
    neither of which DER writes; and one of a tag number past 30, which DER
    writes in a form of more octets that no part of an Authenticode
    signature uses, so this reader takes none."""
    if len(data) - at < 2:
        raise PackError("its signature holds an element cut short")
    if data[at] & 0x1F == 0x1F:
        raise PackError("its signature holds a tag number past 30, which this reader does not take")
    length, head = data[at + 1], 2
    if length & 0x80:
        count = length & 0x7F
        given = data[at + 2 : at + 2 + count]
        if 1 <= count <= 4 and len(given) < count:
            raise PackError("its signature holds an element cut short")
        if not 1 <= count <= 4 or given[0] == 0 or (count == 1 and given[0] < 0x80):
            raise PackError("its signature holds a length DER does not write")
        length, head = int.from_bytes(given, "big"), 2 + count
    end = at + head + length
    if end > len(data):
        raise PackError("its signature holds an element cut short")
    return Der(data[at], data[at + head : end], data[at:end]), end


def der_fields(element, tag, what, count=None):
    """The elements ELEMENT holds, which must be of TAG and hold COUNT of
    them where it is given, and WHAT names in a refusal."""
    if element.tag != tag:
        raise PackError(f"its signature's {what} is not where Authenticode puts it")
    fields, at = [], 0
    while at < len(element.value):
        field, at = der_element(element.value, at)
        fields.append(field)
    if count is not None and len(fields) != count:
        raise PackError(f"its signature's {what} holds {len(fields)} elements, not {count}")
    return fields


def der_only(element, tag, what):
    """The one element that ELEMENT, of TAG, holds."""
    return der_fields(element, tag, what, 1)[0]


def der_integer(element, what):
    """The positive integer ELEMENT is."""
    if element.tag != INTEGER or not element.value or element.value[0] & 0x80:
        raise PackError(f"its signature's {what} is no positive integer")
    return int.from_bytes(element.value, "big")


def require_algorithm(element, identifiers, what):
    """Refuses ELEMENT unless it is an AlgorithmIdentifier of one of
    IDENTIFIERS, with no parameters or a NULL."""
    fields = der_fields(element, SEQUENCE, what)
    parameters = [(field.tag, field.value) for field in fields[1:]]
    named = fields and fields[0].tag == OBJECT and fields[0].value in identifiers
    if not named or parameters not in ([], [(NULL, b"")]):
        raise PackError(f"its signature's {what} is not {' or '.join(map(algorithm_name, identifiers))}")


def algorithm_name(identifier):
    """What a refusal calls the algorithm IDENTIFIER names."""
    return {SHA256_ALGORITHM: "SHA-256", RSA_ENCRYPTION: "RSA", SHA256_WITH_RSA: "RSA with SHA-256"}[identifier]


class Thumbprints(NamedTuple):
    """A certificate's SHA-1 and SHA-256 thumbprints, in lowercase
    hexadecimal: the hashes of the whole certificate as Windows gives them."""

    sha1: str
    sha256: str


def read_certificate_record(path):
    """The Thumbprints that the record at PATH, in the form of
    infra/release/windows/certificate.txt, gives: its lines but those that
    start with # and blank ones are key=value, none given twice, among them
    a sha1 and a sha256 of the right length in hexadecimal."""
    fields = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line or line.startswith("#"):
            continue
        key, given, value = line.partition("=")
        if not given or key in fields:
            raise PackError(f"{path} holds a line other than a key=value given once: {line}")
        fields[key] = value
    sha1, sha256 = fields.get("sha1", ""), fields.get("sha256", "")
    if not re.fullmatch(r"[0-9A-Fa-f]{40}", sha1) or not re.fullmatch(r"[0-9A-Fa-f]{64}", sha256):
        raise PackError(f"{path} gives no SHA-1 and SHA-256 thumbprint of a certificate")
    return Thumbprints(sha1.lower(), sha256.lower())


def rsa_signs(modulus, exponent, signature, digest):
    """Whether SIGNATURE is the RSA signature of PKCS #1 v1.5 that the key
    of MODULUS and EXPONENT makes of the SHA-256 DIGEST. It reads nothing
    secret, so its time says nothing an attacker could use."""
    size = (modulus.bit_length() + 7) // 8
    if len(signature) != size or int.from_bytes(signature, "big") >= modulus:
        return False
    encoded = pow(int.from_bytes(signature, "big"), exponent, modulus).to_bytes(size, "big")
    info = SHA256_DIGEST_INFO + digest
    return encoded == b"\0\1" + b"\xff" * (size - 3 - len(info)) + b"\0" + info


def signer_certificate(certificates, issuer_and_serial):
    """Of CERTIFICATES, the certificates set of a SignedData, the one that
    ISSUER_AND_SERIAL, a SignerInfo's, names, by its issuer's DER and its
    serial number: its whole DER, and its RSA key's modulus and exponent."""
    issuer, serial = der_fields(issuer_and_serial, SEQUENCE, "signer's issuer and serial number", 2)
    named = []
    for certificate in certificates:
        tbs = der_fields(certificate, SEQUENCE, "certificate", 3)[0]
        fields = der_fields(tbs, SEQUENCE, "certificate's body")
        if fields and fields[0].tag == FIRST:
            fields = fields[1:]
        if len(fields) >= 6 and (fields[0].whole, fields[2].whole) == (serial.whole, issuer.whole):
            named.append((certificate, fields[5]))
    if len(named) != 1:
        raise PackError(f"its signature holds {len(named)} certificates of its signer, not one")
    certificate, key_info = named[0]
    algorithm, key = der_fields(key_info, SEQUENCE, "signer's public key", 2)
    require_algorithm(algorithm, (RSA_ENCRYPTION,), "signer's key algorithm")
    if key.tag != BIT_STRING or key.value[:1] != b"\0":
        raise PackError("its signature's signer's public key is no RSA key")
    modulus, exponent = der_fields(der_element(key.value, 1)[0], SEQUENCE, "signer's RSA key", 2)
    return certificate.whole, der_integer(modulus, "signer's modulus"), der_integer(exponent, "signer's exponent")


def attributes_of(element, what):
    """The values of each attribute of ELEMENT, a set of PKCS #9
    attributes, by its type: refused if one is given twice."""
    attributes = {}
    for attribute in der_fields(element, element.tag, what):
        kind, values = der_fields(attribute, SEQUENCE, f"{what}' attribute", 2)
        if kind.tag != OBJECT or kind.value in attributes:
            raise PackError(f"its signature's {what} give an attribute twice, or one of no type")
        attributes[kind.value] = der_fields(values, SET, f"{what}' attribute values")
    return attributes


def time_stamp_imprint(token):
    """The hash that TOKEN, an RFC 3161 time stamp token, dates: the
    messageImprint of its TSTInfo, which must be a SHA-256."""
    kind, content = der_fields(token, SEQUENCE, "time stamp", 2)
    if kind.tag != OBJECT or kind.value != SIGNED_DATA:
        raise PackError("its signature's time stamp is no SignedData")
    fields = der_fields(der_only(content, FIRST, "time stamp"), SEQUENCE, "time stamp's SignedData")
    if len(fields) < 4:
        raise PackError("its signature's time stamp's SignedData is cut short")
    encapsulated, info = der_fields(fields[2], SEQUENCE, "time stamp's content", 2)
    if encapsulated.tag != OBJECT or encapsulated.value != TST_INFO:
        raise PackError("its signature's time stamp holds no TSTInfo")
    octets = der_only(info, FIRST, "time stamp's content")
    if octets.tag != OCTET_STRING:
        raise PackError("its signature's time stamp's TSTInfo is not where RFC 3161 puts it")
    tst, end = der_element(octets.value, 0)
    if end != len(octets.value):
        raise PackError("its signature's time stamp's TSTInfo is followed by more")
    fields = der_fields(tst, SEQUENCE, "TSTInfo")
    if len(fields) < 3:
        raise PackError("its signature's TSTInfo is cut short")
    algorithm, hashed = der_fields(fields[2], SEQUENCE, "time stamp's imprint", 2)
    require_algorithm(algorithm, (SHA256_ALGORITHM,), "time stamp's imprint algorithm")
    if hashed.tag != OCTET_STRING:
        raise PackError("its signature's time stamp's imprint holds no hash")
    return hashed.value


def check_authenticode(table, digest, thumbprints):
    """Refuses TABLE, a PE file's certificate table, unless it holds one
    Authenticode signature, of the file whose SHA-256 as Authenticode hashes
    it is DIGEST, by the certificate of THUMBPRINTS, which a valid RSA
    signature of SHA-256 shows made it, and dated by a time stamp of that
    signature. The time stamp server's own signature, and the certificate's
    chain, are Windows' to check, as the release's signing job does with
    signtool: this check holds the signer to one certificate, whatever chain
    it has."""
    if len(table) < WIN_CERTIFICATE.size:
        raise PackError("its certificate table is cut short")
    length, revision, kind = WIN_CERTIFICATE.unpack_from(table)
    if (revision, kind) != (WIN_CERT_REVISION_2_0, WIN_CERT_TYPE_PKCS_SIGNED_DATA):
        raise PackError("its certificate table holds no Authenticode signature of revision 2.0")
    if not WIN_CERTIFICATE.size < length <= len(table) or (length + 7) // 8 * 8 != len(table):
        raise PackError("its certificate table holds other than one signature")
    content_info, end = der_element(table, WIN_CERTIFICATE.size)
    if end > length or any(table[end:]):
        raise PackError("its certificate table holds more than its signature")
    kind, signed_data = der_fields(content_info, SEQUENCE, "content", 2)
    if kind.tag != OBJECT or kind.value != SIGNED_DATA:
        raise PackError("its signature is no SignedData")
    fields = der_fields(der_only(signed_data, FIRST, "SignedData"), SEQUENCE, "SignedData")
    if len(fields) < 4 or any(field.tag != FIRST for field in fields[3:-1]):
        raise PackError(
            "its signature's SignedData holds other than its digest algorithms, content, certificates and signer"
        )
    _, algorithms, content, *certificates, signers = fields
    require_algorithm(der_only(algorithms, SET, "digest algorithms"), (SHA256_ALGORITHM,), "digest algorithm")
    kind, indirect = der_fields(content, SEQUENCE, "content", 2)
    if kind.tag != OBJECT or kind.value != SPC_INDIRECT_DATA:
        raise PackError("its signature's content is no SpcIndirectDataContent")
    indirect = der_only(indirect, FIRST, "content")
    data, message = der_fields(indirect, SEQUENCE, "SpcIndirectDataContent", 2)
    image = der_fields(data, SEQUENCE, "signed data")
    if not image or image[0].tag != OBJECT or image[0].value != SPC_PE_IMAGE_DATA:
        raise PackError("its signature is of no PE file's image")
    algorithm, hashed = der_fields(message, SEQUENCE, "message digest", 2)
    require_algorithm(algorithm, (SHA256_ALGORITHM,), "file's digest algorithm")
    if hashed.tag != OCTET_STRING or hashed.value != digest:
        raise PackError("its signature is of other bytes than the file's")
    certificates = [certificate for held in certificates for certificate in der_fields(held, FIRST, "certificates")]
    signer = der_only(signers, SET, "signers")
    fields = der_fields(signer, SEQUENCE, "signer")
    if len(fields) not in (6, 7) or fields[3].tag != FIRST or (len(fields) == 7 and fields[6].tag != SECOND):
        raise PackError("its signature's signer holds other than Authenticode's fields, signed attributes among them")
    _, issuer_and_serial, digest_algorithm, signed, signature_algorithm, signature, *unsigned = fields
    certificate, modulus, exponent = signer_certificate(certificates, issuer_and_serial)
    signer_thumbprints = Thumbprints(hashlib.sha1(certificate).hexdigest(), hashlib.sha256(certificate).hexdigest())
    if signer_thumbprints.sha1 != thumbprints.sha1:
        raise PackError(f"it is signed by the certificate {signer_thumbprints.sha1}, not {thumbprints.sha1}")
    if signer_thumbprints.sha256 != thumbprints.sha256:
        raise PackError(f"its signer's certificate {signer_thumbprints.sha1} has the SHA-256 thumbprint "
                        f"{signer_thumbprints.sha256}, not {thumbprints.sha256}")
    require_algorithm(digest_algorithm, (SHA256_ALGORITHM,), "signer's digest algorithm")
    require_algorithm(signature_algorithm, (RSA_ENCRYPTION, SHA256_WITH_RSA), "signature algorithm")
    attributes = attributes_of(signed, "signed attributes")
    content_type = [(value.tag, value.value) for value in attributes.get(CONTENT_TYPE, [])]
    message_digest = [(value.tag, value.value) for value in attributes.get(MESSAGE_DIGEST, [])]
    content_digest = hashlib.sha256(indirect.value).digest()
    if content_type != [(OBJECT, SPC_INDIRECT_DATA)] or message_digest != [(OCTET_STRING, content_digest)]:
        raise PackError("its signature's signed attributes are not of its content")
    if signature.tag != OCTET_STRING:
        raise PackError("its signature's signer holds no signature")
    # The signer signs its attributes as a SET, though they are written as
    # [0] in place of the SET's tag.
    if not rsa_signs(modulus, exponent, signature.value, hashlib.sha256(bytes([SET]) + signed.whole[1:]).digest()):
        raise PackError("its signature is not one its signer's key made")
    stamps = attributes_of(unsigned[0], "unsigned attributes") if unsigned else {}
    if list(stamps) != [RFC3161_TIME_STAMP] or len(stamps[RFC3161_TIME_STAMP]) != 1:
        raise PackError("its signature has other than one RFC 3161 time stamp and nothing else unsigned")
    if time_stamp_imprint(stamps[RFC3161_TIME_STAMP][0]) != hashlib.sha256(signature.value).digest():
        raise PackError("its signature's time stamp is of another signature")


def certificate_entry_of(path):
    """The CertificateEntry of the file at PATH, as certificate_entry()
    gives it."""
    with open(path, "rb") as file:
        def read(offset, length):
            file.seek(offset)
            return file.read(length)

        return certificate_entry(read)


def read_span(file, start, end):
    """The bytes of FILE from START to END, a block at a time."""
    file.seek(start)
    left = end - start
    while left > 0:
        block = file.read(min(left, 1 << 20))
        if not block:
            raise PackError(f"{file.name} ends before {end}")
        yield block
        left -= len(block)


def check_signed_pe(built, signed, name, thumbprints):
    """Refuses SIGNED, the PE file NAME as the release signed it, unless it
    is BUILT, the file as built, unsigned, with an Authenticode signature by
    the certificate of THUMBPRINTS added as signtool adds one: the same bytes
    but for the header's CheckSum and its certificate table's entry, then
    fewer than eight zero bytes, to a multiple of eight, then the table, to
    the file's end, holding what check_authenticode() reads."""
    before, after = certificate_entry_of(built), certificate_entry_of(signed)
    if not before or before.offset or before.size:
        raise PackError(f"{name} as built is not an unsigned PE file Windows runs")
    if not after or (after.checksum, after.entry) != (before.checksum, before.entry):
        raise PackError(f"{name} as signed is not the build's PE file")
    if (after.offset, after.size) == (0, 0):
        raise PackError(f"{name} is not signed")
    size, total = built.stat().st_size, signed.stat().st_size
    if after.offset != (size + 7) // 8 * 8 or after.size == 0 or after.offset + after.size != total:
        raise PackError(f"{name}'s certificate table is not where signing appends one to the file as built")
    with open(built, "rb") as first, open(signed, "rb") as second:
        head = after.entry + 8
        heads = [bytearray(b"".join(read_span(file, 0, head))) for file in (first, second)]
        for kept in heads:
            kept[after.checksum : after.checksum + 4] = bytes(4)
            kept[after.entry : after.entry + 8] = bytes(8)
        same = heads[0] == heads[1] and all(
            left == right for left, right in zip(read_span(first, head, size), read_span(second, head, size))
        )
        if not same or any(b"".join(read_span(second, size, after.offset))):
            raise PackError(f"{name} as signed differs from the build's but for what signing changes")
        digest = hashlib.sha256()
        for start, end in ((0, after.checksum), (after.checksum + 4, after.entry), (after.entry + 8, after.offset)):
            for block in read_span(second, start, end):
                digest.update(block)
        table = b"".join(read_span(second, after.offset, total))
    try:
        check_authenticode(table, digest.digest(), thumbprints)
    except PackError as error:
        raise PackError(f"{name}: {error}") from None


def signed_windows_files(signed, folder):
    """Unpacks SIGNED, a tar file of a folder of files as Windows' tar
    writes one from inside it, ./ before each name, as the release's job
    windows gives the files it signed, into FOLDER, which it makes. Gives
    their names. Refused: anything but that folder and files in it, each
    named once."""
    folder.mkdir()
    names = []
    with tarfile.open(signed) as tar:
        for member in tar:
            if member.name == "." and member.isdir():
                continue
            name = member.name.removeprefix("./")
            named = member.name == f"./{name}" and re.fullmatch(r"[A-Za-z0-9_.-]+", name) and name not in (".", "..")
            if not member.isfile() or not named:
                raise PackError(f"{signed} holds {member.name!r}, which is no file of the folder of signed files")
            if name in names:
                raise PackError(f"{signed} holds {name} twice")
            names.append(name)
            with tar.extractfile(member) as content, open(folder / name, "xb") as written:
                shutil.copyfileobj(content, written)
    return names


def check_same_but(unsigned, archive, changed):
    """Refuses ARCHIVE unless it holds UNSIGNED's entries in UNSIGNED's
    order, each with the same name, type, mode, owner, date and link
    target, and, but those CHANGED names, the same bytes."""
    header = ("type", "mode", "uid", "gid", "uname", "gname", "mtime", "linkname")
    with tarfile.open(unsigned, "r:xz") as before, tarfile.open(archive, "r:xz") as after:
        for old, new in itertools.zip_longest(before, after):
            if old is None or new is None or old.name != new.name:
                raise PackError(f"{archive} does not hold {unsigned}'s entries in its order")
            if any(getattr(old, field) != getattr(new, field) for field in header):
                raise PackError(f"{archive} holds {old.name} with another header than {unsigned}'s")
            if old.name in changed or not old.isfile():
                continue
            if old.size != new.size:
                raise PackError(f"{archive} holds {old.name} with other bytes than {unsigned}'s")
            with before.extractfile(old) as first, after.extractfile(new) as second:
                while block := first.read(1 << 20):
                    if second.read(len(block)) != block:
                        raise PackError(f"{archive} holds {old.name} with other bytes than {unsigned}'s")


def pack_signed_windows(unsigned, signed, archive, certificate):
    """Packs into ARCHIVE the Windows build whose archive pack() wrote as
    UNSIGNED, with its PE files as signed in SIGNED, a tar file of them as
    the release's job windows gives it, once check_signed_pe() has checked
    each against the one as built and its signer against the certificate
    the record at CERTIFICATE gives the thumbprints of. SIGNED must hold
    exactly UNSIGNED's PE files, found by their header. Every other file of
    UNSIGNED goes in as it is, and its xrio-build.json with the identifier
    of what this archive ships in place of the unsigned one's; then
    check_same_but() reads the two archives entry by entry, so that an
    archive differing in anything else is never published. Gives the
    archive's identifier, and the sizes of its files by their paths in it."""
    if archive.exists():
        raise PackError(f"{archive} exists already")
    thumbprints = read_certificate_record(certificate)
    with tempfile.TemporaryDirectory(prefix=".packing-", dir=archive.parent) as scratch:
        built = unpacked(unsigned, Path(scratch) / "built")
        if WINDOWS.executable not in built.modes or BUILD_FILE not in built.modes or built.targets:
            raise PackError(f"{unsigned} is no archive of a Windows build that pack.py wrote")
        text = (built.folder / BUILD_FILE).read_text()
        try:
            said = json.loads(text)
        except ValueError:
            said = None
        shipped = {name: mode for name, mode in built.modes.items() if name != BUILD_FILE}
        if not (isinstance(said, dict) and isinstance(said.get("inputs"), str) and isinstance(said.get("build"), str)
                and text == json.dumps(said, indent=2) + "\n"
                and payload_identifier(said["inputs"], built.folder, shipped, {}) == said["build"]):
            raise PackError(f"{unsigned}'s {BUILD_FILE} does not identify its files as pack.py writes it")
        portable = sorted(name for name in shipped if read_with(has_signature, built.folder / name, name) is not None)
        names = signed_windows_files(signed, Path(scratch) / "signed")
        if sorted(names) != portable:
            raise PackError(f"{signed} holds {sorted(names)}, not the archive's PE files, {portable}")
        problems = []
        for name in portable:
            try:
                check_signed_pe(built.folder / name, Path(scratch) / "signed" / name, name, thumbprints)
            except PackError as error:
                problems.append(str(error))
        if problems:
            raise PackError(f"the signed files are not the build's, signed by {thumbprints.sha1}: {'; '.join(problems)}")
        for name in portable:
            os.replace(Path(scratch) / "signed" / name, built.folder / name)
        build = payload_identifier(said["inputs"], built.folder, shipped, {})
        (built.folder / BUILD_FILE).write_text(json.dumps(dict(said, build=build), indent=2) + "\n")
        partial = Path(scratch) / "archive.tar.xz"
        write(partial, built.folder, built.modes, built.targets)
        sizes = check(partial, built.modes, built.targets)
        check_same_but(unsigned, partial, {*portable, BUILD_FILE})
        publish(partial, archive)
    return build, sizes


def build_paths(src, out):
    """The paths in OUT of the files and links the archive takes from the
    build itself, sorted, for a Linux or Windows build of any variant and a
    macOS release build: what --list prints. A link's is its path in the
    archive, as a macOS build's every path is."""
    record = read_record(out, variant=None)
    check_graph(out, record.written, record.system)
    files = archive_payload(taken_from_build(src, out, record))
    files.update(license_outputs(out))
    return sorted(
        name if isinstance(entry, Link) else entry.source.relative_to(out).as_posix() for name, entry in files.items()
    )


def main(arguments):
    if arguments[:1] == ["--signed"]:
        parser = argparse.ArgumentParser(
            prog="pack.py --signed",
            description="Pack a macOS build's archive again with its app as signed, or a Windows build's with its PE files.",
        )
        parser.add_argument(
            "--certificate", type=Path, help="for a Windows build, the record of the certificate its files must be signed by"
        )
        parser.add_argument("unsigned", type=Path, help="the archive pack.py wrote of the build")
        parser.add_argument("signed", type=Path, help="a tar file of the signed app alone, or of the signed PE files")
        parser.add_argument("archive", type=Path, help="the .tar.xz to write")
        options = parser.parse_args(arguments[1:])
        try:
            if options.certificate is None:
                build, sizes = pack_signed(options.unsigned, options.signed, options.archive)
            else:
                build, sizes = pack_signed_windows(options.unsigned, options.signed, options.archive, options.certificate)
        except (PackError, OSError, tarfile.TarError) as error:
            print(f"pack.py: {error}", file=sys.stderr)
            return 1
        print(f"archive {options.archive}: build {build}, {options.archive.stat().st_size} bytes")
        print(f"unpacked: {sum(sizes.values())} bytes in {len(sizes)} files")
        return 0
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
    if arguments[:1] == ["--tests"]:
        parser = argparse.ArgumentParser(
            prog="pack.py --tests",
            description="Pack a Windows build's native test binaries, with what they need to run.",
        )
        parser.add_argument(
            "--variant", choices=("release", "dcheck", "asan"), default="release", help="the browser/args file the build was made with"
        )
        parser.add_argument("src", type=Path, help="the src directory of the Chromium checkout, with git on PATH")
        parser.add_argument("repo", type=Path, help="the copy of this repository the build was made from")
        parser.add_argument("out", type=Path, help="the build's output directory, two folders below src")
        parser.add_argument("bundle", type=Path, help="the .tar.xz to write")
        options = parser.parse_args(arguments[1:])
        try:
            sizes, left = pack_tests(
                options.src.resolve(), options.repo.resolve(), options.out.resolve(), options.bundle, options.variant
            )
        except (PackError, OSError) as error:
            print(f"pack.py: {error}", file=sys.stderr)
            return 1
        print(f"bundle {options.bundle}: {options.bundle.stat().st_size} bytes")
        print(f"unpacked: {sum(sizes.values())} bytes in {len(sizes)} files")
        for why in sorted(set(left.values())):
            names = sorted(name for name, reason in left.items() if reason == why)
            print(f"left out, {why}: {', '.join(names)}")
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
    parser = argparse.ArgumentParser(
        description="Pack a Linux, Windows or macOS build of Xrio Browser.",
        epilog="The macOS archive omits the precompiled ANGLE Metal shader cache.",
    )
    inventory_mode = parser.add_mutually_exclusive_group()
    inventory_mode.add_argument("--require-inventory", action="store_true", help="require the release license check")
    inventory_mode.add_argument("--inventory-only", action="store_true", help="print the findings without packing")
    parser.add_argument(
        "--variant",
        choices=("release", "dcheck", "asan"),
        default="release",
        help="the browser/args file the build was made with",
    )
    parser.add_argument("src", type=Path, help="the src directory of the Chromium checkout, with gn on PATH for a Linux build")
    parser.add_argument("repo", type=Path, help="the copy of this repository the build was made from")
    parser.add_argument("out", type=Path, help="the build's output directory")
    parser.add_argument("archive", type=Path, nargs="?", help="the .tar.xz to write")
    options = parser.parse_args(arguments)
    if options.inventory_only == (options.archive is not None):
        parser.error("name an archive to write, or use --inventory-only")
    out = options.out.resolve()
    src, repo = options.src.resolve(), options.repo.resolve()
    try:
        if options.inventory_only:
            record = read_record(out, options.variant)
            check_graph(out, record.written, record.system)
            payload = archive_payload(plan(src, repo, out, record))
            release_inventory(src, repo, out, record, payload, report=True)
            return 0
        build, sizes, executable, built = pack(src, repo, out, options.archive, options.variant,
                                               require_inventory=options.require_inventory)
    except (PackError, OSError) as error:
        print(f"pack.py: {error}", file=sys.stderr)
        return 1
    print(f"archive {options.archive}: build {build}, {options.archive.stat().st_size} bytes")
    print(f"unpacked: {sum(sizes.values())} bytes in {len(sizes)} files")
    print(f"{executable}: {built} bytes as built, {sizes[executable]} in the archive")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
