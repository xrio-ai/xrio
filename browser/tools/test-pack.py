# SPDX-License-Identifier: AGPL-3.0-only
"""Check pack.py on a stand-in build of each system, each with a fixture of
its own: an output directory with what the system's list takes and more, a
checkout with a stand-in for that list where it has one, and a copy of this
repository's files the packing reads, with build.sh's record of the build. A
Linux build's binaries are a system ELF file given a symbol table, and a
macOS build's generated Mach-O files with local symbols, which a stand-in
for the checkout's llvm-strip removes, so that stripping can be seen. The
readers of ELF section headers, of Mach-O load commands and of
browser/fonts/sources.txt are also checked on generated input."""

import contextlib
import datetime
import errno
import hashlib
import html
import importlib.util
import io
import json
import math
import os
import plistlib
import random
import re
import shutil
import struct
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import unittest
from unittest import mock
from pathlib import Path, PurePosixPath

from fixtures import licenses

TOOL = Path(__file__).resolve().parent / "pack.py"
_spec = importlib.util.spec_from_file_location("pack", TOOL)
pack = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(pack)

REPOSITORY = TOOL.parents[2]
VERSION = (REPOSITORY / "browser/chromium_version.txt").read_text().strip()

# A stand-in for Chromium's Linux installer module, with its interface.
INSTALLER = TOOL.parent / "fixtures/installer.py"

ARCHIVE_LICENSES = {"LICENSE", "NOTICE", "THIRD_PARTY_NOTICES.html", "xrio-browser.spdx.json"}
BUILT_LICENSES = {"gen/components/resources/about_credits.html", "xrio-browser.spdx.json"}

FONTS = {"Anton-Regular.ttf": b"anton", "ubuntu2404/usr/share/fonts/truetype/a.ttf": b"set font"}


def unstripped_elf(path):
    """A small system ELF file, given a symbol table."""
    path.parent.mkdir(parents=True, exist_ok=True)
    shell = Path("/bin/sh").resolve()
    subprocess.run(["objcopy", "--add-symbol", "xrio_test=.text:0", str(shell), str(path)], check=True)
    path.chmod(0o775)


def stripped_elf(path):
    """A small system ELF file without a symbol table."""
    unstripped_elf(path)
    subprocess.run(["strip", str(path)], check=True)


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def symbol_table_in(path):
    """pack.py's has_symbol_table of the file at PATH, named by its path."""
    return pack.read_with(pack.has_symbol_table, path, str(path))


def local_symbols_in(path):
    """pack.py's has_local_symbols of the file at PATH, named by its path."""
    return pack.has_local_symbols_in(path, str(path))


class Fixture:
    """What every system's stand-in build shares, in a temporary folder: a
    checkout's src, a Git repository whose last commit the record names as
    the build's source, a copy of this repository's browser/ and of what
    else packing reads, with its Persona library, and in the folder `tools`,
    for a test to put on PATH, a gn that fails, since only a Linux build's
    packing runs one. Each system's fixture writes its checkout's files, its
    output directory OUT and build.sh's record of it, in build()."""

    def __init__(self, root, out):
        self.root = root
        self.src = root / "src"
        self.out = self.src / out
        self.repo = root / "repo"
        self.src.mkdir()
        self.git("init", "-q")
        shutil.copytree(REPOSITORY / "browser", self.repo / "browser")
        self.write(self.repo / "infra/ci-runner/browser-inputs.sh", (REPOSITORY / "infra/ci-runner/browser-inputs.sh").read_bytes())
        for name in ("desktop-a.json", "laptop-b.json"):
            self.write_persona(name, VERSION)
        self.tools = root / "gn-tools"
        self.write(self.tools / "gn", b"#!/bin/sh\necho 'gn runs for this build' >&2\nexit 1\n")
        (self.tools / "gn").chmod(0o755)
        licenses.write_checksums(self.repo / "browser/required-credits.json")
        self.license_outputs()
        self.build()

    def license_outputs(self):
        """The output of Chromium's credits action and the build's license scan."""
        licenses.write_credits(self.out)
        licenses.write_spdx(self.out / "xrio-browser.spdx.json", complete=True)

    def license_record(self):
        """The lines of the build's record that identify its license outputs."""
        outputs = {"notices": "gen/components/resources/about_credits.html", "spdx": "xrio-browser.spdx.json"}
        return "".join(f"{key} {sha256((self.out / path).read_bytes())}\n" for key, path in outputs.items())

    def build(self):
        """Writes the checkout's files, the output directory and the record."""
        raise NotImplementedError

    def inputs(self, variant="release"):
        """The repository copy's inputs hash for a build of VARIANT for the
        fixture's system."""
        raise NotImplementedError

    def record(self, variant="release"):
        """Writes build.sh's record of the browser in the output directory,
        of the repository copy's inputs as they now are."""
        raise NotImplementedError

    def browser_inputs(self, variant, *system):
        """What browser-inputs.sh prints for the repository copy's VARIANT,
        given SYSTEM after it."""
        return subprocess.run(
            ["bash", str(self.repo / "infra/ci-runner/browser-inputs.sh"), str(self.repo), variant, *system],
            check=True, capture_output=True, text=True,
        ).stdout.strip()

    def record_head(self, variant):
        """The lines every record of the fixture's build starts with."""
        return f"inputs {self.inputs(variant)}\nvariant {variant}\n"

    def git(self, *arguments):
        """What git ARGUMENTS prints in src, with none of the user's or the
        system's settings."""
        environment = dict(os.environ, GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1")
        return subprocess.run(
            ["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", *arguments],
            cwd=self.src, env=environment, check=True, capture_output=True, text=True,
        ).stdout.strip()

    def commit(self, record=True):
        """Commits src's chrome/ as it now is, then writes the record again,
        as a build of that commit would; with RECORD false, it writes none,
        as a checkout moved on since its build leaves the record."""
        self.git("add", "-A", "--", "chrome")
        self.git("commit", "-q", "--allow-empty", "-m", "A checkout's commit")
        if record:
            self.record()

    def source(self):
        """src's last commit, which a build made now compiles."""
        return self.git("rev-parse", "HEAD")

    @staticmethod
    def write(path, data):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)

    def rebuilt(self, name, data):
        """Writes NAME in the output directory, then the record, as a build
        that made it would."""
        self.write(self.out / name, data)
        self.record()

    def write_persona(self, name, version, weight=1, schema=1):
        entry = {"device": {"schemaVersion": schema, "browserVersion": version}, "weight": weight}
        self.write(self.repo / "packages/engine/personas" / name, json.dumps(entry).encode())

    def pack(self, name="browser.tar.xz", variant="release"):
        archive = self.root / name
        pack.pack(self.src, self.repo, self.out, archive, variant)
        return archive

    def said(self, archive):
        """What the archive's build file says."""
        with tarfile.open(archive, "r:xz") as tar:
            return json.load(tar.extractfile("xrio-build.json"))

    def write_capture(self, platform, files, targets, tools=None, inputs=None, *, dependencies=None):
        """Record the source paths and answer Siso's graph and dependency queries."""
        record = self.out / "XRIO_CHROME_BUILD.txt"
        capture = {
            "target": platform,
            "chromeBuild": sha256(record.read_bytes()),
            "args": (self.out / "args.gn").read_text(),
            "files": {name: sha256((self.src / name).read_bytes()) for name in files},
            "repositories": {".": self.source()},
            "trees": {".": self.git("rev-parse", "HEAD^{tree}")},
            "fetched": {},
            "tools": tools or {},
        }
        self.write(self.out / "xrio-source-manifest.json", json.dumps(capture).encode())
        siso = self.src / "third_party/siso/cipd/siso"
        inputs = inputs or {}
        rules = dict(targets) if isinstance(targets, dict) else dict.fromkeys(targets, "target")
        if "dxcompiler.dll" in rules:
            rules["dxcompiler.dll"] = "solink"
        listing = "".join(f"{name}: {rule}\n" for name, rule in sorted(rules.items()))
        graph = "\n".join(json.dumps({"output": name, "rule": rules.get(name, "action"), "inputs": inputs.get(name, [])})
                          for name in sorted(rules.keys() | inputs.keys()))
        dependency_log = "\n".join(json.dumps({"target": name, "deps": contents})
                                   for name, contents in (dependencies or {}).items())
        script = f"""#!{sys.executable}
import sys

if sys.argv[2] == "targets":
    print({listing!r}, end="")
elif sys.argv[2] == "inputs":
    inputs = {inputs!r}
    for target in sys.argv[5:]:
        pending = list(inputs.get(target, []))
        seen = set()
        while pending:
            path = pending.pop()
            if path not in seen:
                print(path)
                seen.add(path)
                pending.extend(inputs.get(path, []))
elif sys.argv[2] == "graph":
    print({graph!r})
elif sys.argv[2] == "deps":
    print({dependency_log!r}, end="")
else:
    sys.exit(1)
"""
        self.write(siso, script.encode())
        siso.chmod(0o755)


class LinuxFixture(Fixture):
    """A Linux build: an output directory with what Chromium's installer
    installs and more, and its fonts, the stand-in installer module
    committed in the checkout, and a gn in `tools` that names the files of
    RUNTIME_DEPS as `gn desc` names chrome's runtime dependencies."""

    def __init__(self, root):
        super().__init__(root, "out/Release")

    def build(self):
        self.installer = self.src / "chrome/installer/linux/common/installer.py"
        self.write(self.installer, INSTALLER.read_bytes())
        self.commit(record=False)
        self.deps = self.root / "runtime_deps.txt"
        self.write_deps(RUNTIME_DEPS)
        self.write(
            self.tools / "gn",
            (
                "#!/bin/sh\n"
                '[ "$*" = "desc out/Release //chrome:chrome runtime_deps" ] && [ "$PWD" = '
                f"'{self.src}' ] || {{ echo \"unexpected: $*\" >&2; exit 1; }}\n"
                f"exec cat '{self.deps}'\n"
            ).encode(),
        )
        for name in ("chrome", "chrome_crashpad_handler", "libffmpeg.so", "libvulkan.so.1", "lib/libc++.so",
                     "chrome_sandbox", "chrome_management_service", "libVkICD_mock_icd.so", "content_unittests"):
            unstripped_elf(self.out / name)
        stripped_elf(self.out / "default_apps/libhelper.so")
        for name, data in {
            "resources.pak": b"resources", "icudtl.dat": b"icu", "locales/en-US.pak": b"en",
            "locales/fr.pak": b"fr", "locales/en-US.pak.info": b"not a pak", "args.gn": b"is_debug = false",
            "build.ninja": b"rule gn",
            "vk_swiftshader_icd.json": b"{}", "default_apps/external_extensions.json": b"{}",
            "obj/chrome/chrome.ninja": b"rule", "gen/version.h": b"#define VERSION",
        }.items():
            self.write(self.out / name, data)
        for name, data in FONTS.items():
            self.write(self.out / "xrio_fonts" / name, data)
        self.write_sources(FONTS)
        self.record()

    def write_deps(self, lines):
        self.write(self.deps, ("\n".join(lines) + "\n").encode())

    def inputs(self, variant="release"):
        return self.browser_inputs(variant)

    def record(self, variant="release"):
        text = self.record_head(variant) + (
            f"source {self.source()}\nchrome {sha256((self.out / 'chrome').read_bytes())}\n"
        )
        self.write(self.out / "XRIO_CHROME_BUILD.txt", (text + self.license_record()).encode())

    def write_sources(self, fonts):
        lines = ["# The fonts", ""] + [f"{name} {sha256(data)} https://example.com/{name}" for name, data in fonts.items()]
        self.write(self.repo / "browser/fonts/sources.txt", ("\n".join(lines) + "\n").encode())


# What gn names as chrome's runtime dependencies in the fixture's output
# directory, as it does: executables with ./, the source tree's files with
# ../../, and files of other targets chrome loads, the Vulkan test library
# among them.
RUNTIME_DEPS = [
    "./chrome", "./chrome_crashpad_handler", "./libffmpeg.so", "./libvulkan.so.1", "./lib/libc++.so",
    "./libVkICD_mock_icd.so", "resources.pak", "icudtl.dat", "locales/en-US.pak", "locales/fr.pak",
    "vk_swiftshader_icd.json", "default_apps/external_extensions.json", "default_apps/libhelper.so",
    "gen/version.h", "../../third_party/test_fonts/font.ttf", "../../chrome/VERSION",
]

# What the stand-in installer installs in Chrome's folder from the fixture's
# output directory, with no setuid sandbox, by the names it installs them
# under: the build directory's other files, the Vulkan test library, the
# unit test binary, args.gn and the like, are none of it.
INSTALLED = {
    "chrome", "chrome_crashpad_handler", "chrome-management-service", "lib/libc++.so", "libvulkan.so.1",
    "vk_swiftshader_icd.json", "resources.pak", "icudtl.dat", "default_apps/external_extensions.json",
    "default_apps/libhelper.so", "locales/en-US.pak", "locales/fr.pak",
}
# Xrio's own, as pack.XRIO_OWN names them.
OWN = {
    "libffmpeg.so", "xrio_fonts/Anton-Regular.ttf", "xrio_fonts/ubuntu2404/usr/share/fonts/truetype/a.ttf",
    "personas/desktop-a.json", "personas/laptop-b.json", "xrio-build.json",
}
EXPECTED = (INSTALLED - set(pack.LEFT_OUT)) | OWN | ARCHIVE_LICENSES
# What the archive takes from the build itself, by the paths in the output
# directory that `pack.py --list` prints.
BUILT = {
    "chrome", "chrome_crashpad_handler", "lib/libc++.so", "libvulkan.so.1", "vk_swiftshader_icd.json",
    "resources.pak", "icudtl.dat", "default_apps/external_extensions.json", "default_apps/libhelper.so",
    "locales/en-US.pak", "locales/fr.pak", "libffmpeg.so",
}
BINARIES = {"chrome", "chrome_crashpad_handler", "lib/libc++.so", "libvulkan.so.1", "libffmpeg.so"}

# The packs of Chromium's two pseudo-locales and their gendered forms, which
# a Linux output directory holds from a build made before they were turned
# off, written out here so that no change to pack.py's own list can make the
# test pass.
PSEUDO_LOCALE_PACKS = [
    "locales/ar-XB.pak", "locales/ar-XB_FEMININE.pak", "locales/ar-XB_MASCULINE.pak", "locales/ar-XB_NEUTER.pak",
    "locales/en-XA.pak", "locales/en-XA_FEMININE.pak", "locales/en-XA_MASCULINE.pak", "locales/en-XA_NEUTER.pak",
]


def refusal_of(names):
    """How pack.py refuses NAMES, files an installer's list names that
    chrome's runtime dependencies do not."""
    return (
        "the installer's list names files that chrome's runtime dependencies do not, so this build did not make "
        f"them: {sorted(names)}"
    )


def act_once_opened(pipe, action):
    """A started thread that opens the named pipe PIPE to write once a
    reader opens it, waiting 60 seconds at most, so that a test whose reader
    never opens it leaves no thread, then runs ACTION with the pipe's write
    end and closes that end, which the reader reads as the file's end."""

    def act():
        deadline = time.monotonic() + 60
        while True:
            try:
                end = os.open(pipe, os.O_WRONLY | os.O_NONBLOCK)
                break
            except OSError as error:
                if error.errno != errno.ENXIO or time.monotonic() > deadline:
                    return
                time.sleep(0.01)
        try:
            action(end)
        finally:
            os.close(end)

    actor = threading.Thread(target=act)
    actor.start()
    return actor


def write_once_opened(pipe, text, pause):
    """A started thread that writes TEXT whole through the named pipe PIPE
    once a reader opens it, as act_once_opened waits for one, and PAUSE
    seconds more before it writes, so that whatever the reader does on
    opening comes first."""

    def write(end):
        try:
            os.set_blocking(end, True)
            time.sleep(pause)
            data = text.encode()
            while data:
                data = data[os.write(end, data) :]
        except BrokenPipeError:
            # The reader closed its end: it takes no more.
            pass

    return act_once_opened(pipe, write)


def first_on_path(test, path):
    """Puts PATH first on PATH until TEST ends."""
    before = os.environ["PATH"]
    os.environ["PATH"] = f"{path}:{before}"
    test.addCleanup(os.environ.__setitem__, "PATH", before)


def copy_and_check_without(fixture, scratch, dropped):
    """copy_and_check of FIXTURE's build into a tree in SCRATCH, as pack()
    calls it, with every file and link of the plan whose archive path
    DROPPED gives True for left out, as a list that lost them would."""
    record = pack.read_record(fixture.out, "release")
    files = pack.plan(fixture.src, fixture.repo, fixture.out, record)
    kept = {name: entry for name, entry in files.items() if not dropped(name)}
    pack.copy_and_check(kept, scratch / "tree", fixture.src, fixture.repo, fixture.out, record,
                        pack.browser_version(fixture.repo))


def files_of(archive):
    with tarfile.open(archive, "r:xz") as tar:
        return {member.name: member for member in tar if member.isfile()}


def links_of(archive):
    with tarfile.open(archive, "r:xz") as tar:
        return {member.name: member.linkname for member in tar if member.issym()}


class LicenseEvidenceTest(unittest.TestCase):
    def test_reads_spdx_headers_with_varied_comment_syntax_and_spacing(self):
        from license_inventory import header_terms, leading_comment

        generator = random.Random(71)
        for expression in ("MIT", "CDDL-1.0", "MIT OR EPL-2.0"):
            for opening, close, declaration in (
                ("//", "", ""), (";", "", ""), ("/*", " */", ""),
                ("<!--", " -->", '<?xml version="1.0" encoding="UTF-8"?>\n'),
            ):
                for _ in range(5):
                    indent = " " * generator.randrange(8)
                    header = f"{declaration}{indent}{opening}{indent}SPDX-License-Identifier: {expression}{close}\nsource"
                    with self.subTest(header=header):
                        self.assertEqual(header_terms(leading_comment(header.encode())), [expression])


class PackTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.root = Path(self.folder.name)
        self.fixture = LinuxFixture(self.root)
        self.on_path(self.fixture.tools)

    def on_path(self, path):
        """Puts PATH first on PATH until the test ends."""
        first_on_path(self, path)

    def strip_first(self, *commands):
        """Puts first on PATH a stand-in for strip, which runs once every file
        is copied and checked: it runs the shell COMMANDS, then strips as
        strip does."""
        real = shutil.which("strip")
        tools = self.root / "tools"
        tools.mkdir()
        (tools / "strip").write_text("#!/bin/sh\n" + "".join(f"{command}\n" for command in commands) + f"exec '{real}' \"$@\"\n")
        (tools / "strip").chmod(0o755)
        self.on_path(tools)

    def list_paths(self):
        """What `pack.py --list` prints of the fixture's build, its status,
        and what it prints as its error."""
        printed, error = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(printed), contextlib.redirect_stderr(error):
            status = pack.main(["--list", str(self.fixture.src), str(self.fixture.out)])
        return printed.getvalue().splitlines(), status, error.getvalue()

    def test_the_list_is_the_installers_without_what_it_leaves_out_with_xrios_own(self):
        self.assertEqual(set(pack.LEFT_OUT), {"chrome-management-service"})
        self.assertEqual(
            {name.split("/")[0] + ("/" if "/" in name else "") for name in OWN | ARCHIVE_LICENSES},
            set(pack.XRIO_OWN),
        )
        self.assertEqual(set(files_of(self.fixture.pack())), EXPECTED)

    def test_carries_the_license_notice_and_the_builds_two_license_outputs(self):
        with tarfile.open(self.fixture.pack(), "r:xz") as archive:
            for name, source in {
                "LICENSE": self.fixture.repo / "browser/xrio/notices/xrio-browser/LICENSE",
                "NOTICE": self.fixture.repo / "browser/NOTICE",
                "THIRD_PARTY_NOTICES.html": self.fixture.out / "gen/components/resources/about_credits.html",
                "xrio-browser.spdx.json": self.fixture.out / "xrio-browser.spdx.json",
            }.items():
                with self.subTest(name=name):
                    self.assertEqual(archive.extractfile(name).read(), source.read_bytes())

    def capture_license_inputs(self, files, *, targets=BUILT, inputs=None, dependencies=None):
        """Write a source capture and the Siso target listing for this build."""
        for name, contents in files.items():
            self.fixture.write(self.fixture.src / name, contents)
        self.fixture.git("add", "--", *files)
        self.fixture.commit()
        self.fixture.write_capture("linux", files, targets, inputs=inputs, dependencies=dependencies)
        reviewed = {"platform": "linux-x64", "findings": []}
        path = self.fixture.repo / "browser/license-inventory/linux-x64.json"
        if not path.exists():
            self.fixture.write(path, json.dumps(reviewed).encode())

    def test_release_pack_refuses_an_unreviewed_incompatible_header(self):
        header = "embedded/permission.h"
        self.capture_license_inputs({header: b"// SPDX-License-Identifier: CDDL-1.0\nint value;\n"})
        with self.assertRaisesRegex(pack.PackError, f"(?s)linux-x64.*CDDL-1.0.*{header}"):
            self.fixture.pack()
        self.assertFalse((self.root / "browser.tar.xz").exists())

    def test_release_pack_resolves_alternatives_and_keeps_cumulative_terms(self):
        path = "third_party/example/source.h"
        for expression, accepted in (
            ("MPL-1.1 OR LGPL-2.1-or-later", True),
            ("MIT AND (MPL-1.1 OR LGPL-2.1-or-later)", True),
            ("MIT AND (MS-PL OR EPL-2.0)", False),
            ("MIT, CDDL-1.1", False),
        ):
            with self.subTest(expression=expression):
                self.capture_license_inputs({path: f"// SPDX-License-Identifier: {expression}\n".encode()})
                if accepted:
                    self.assertTrue(self.fixture.pack().is_file())
                    (self.root / "browser.tar.xz").unlink()
                else:
                    with self.assertRaisesRegex(pack.PackError, re.escape(expression)):
                        self.fixture.pack()

    def test_release_pack_checks_license_text_changes_after_review(self):
        path = "third_party/example"
        terms = b"License terms supplied by the fixture.\n"
        sources = {
            f"{path}/input.bin": b"asset",
            f"{path}/README.chromium": b"Name: Example\nLicense: CDDL-1.0\nLicense File: LICENSE\nShipped: yes\n",
            f"{path}/LICENSE": terms,
        }
        self.capture_license_inputs(sources)
        inventory = self.fixture.repo / "browser/license-inventory/linux-x64.json"
        inventory.write_text(json.dumps({"platform": "linux-x64", "findings": [{
            "component": f"{path}: Example", "license": "CDDL-1.0", "evidence": sha256(b"CDDL-1.0\0" + terms),
            "proposal": "permission", "status": "pending-counsel", "counselEntry": "example-cddl",
        }]}))
        self.assertTrue(self.fixture.pack().is_file())
        self.capture_license_inputs(sources | {f"{path}/LICENSE": terms + b"New restriction.\n"})
        with self.assertRaisesRegex(pack.PackError, "unreviewed license findings"):
            self.fixture.pack("changed.tar.xz")

    def test_release_pack_cannot_hide_a_license_by_editing_the_checkout(self):
        header = "embedded/permission.h"
        self.capture_license_inputs({header: b"// SPDX-License-Identifier: CDDL-1.0\nint value;\n"})
        self.fixture.write(self.fixture.src / header, b"// SPDX-License-Identifier: MIT\nint value;\n")
        with self.assertRaisesRegex(pack.PackError, "CDDL-1.0"):
            self.fixture.pack()

    def test_release_pack_checks_assembly_terms(self):
        self.capture_license_inputs({"embedded/instructions.asm": b"; SPDX-License-Identifier: CDDL-1.0\n"})
        with self.assertRaisesRegex(pack.PackError, "CDDL-1.0.*instructions.asm"):
            self.fixture.pack()

    def test_release_pack_checks_an_inline_license_change_under_the_same_name(self):
        name = "embedded/legacy.h"
        opening = "/* Common Public License.\n" + "* Example background.\n" * 500
        original = opening + "*/"
        self.capture_license_inputs({name: original.encode()})
        inventory = self.fixture.repo / "browser/license-inventory/linux-x64.json"
        inventory.write_text(json.dumps({"platform": "linux-x64", "findings": [{
            "component": name, "license": "CPL", "evidence": sha256(original.encode()), "proposal": "remove",
        }]}))
        self.assertTrue(self.fixture.pack().is_file())
        self.capture_license_inputs({name: (opening + "Separate consent is required. */").encode()})
        with self.assertRaisesRegex(pack.PackError, "CPL.*embedded/legacy.h"):
            self.fixture.pack("changed.tar.xz")

    def test_release_inventory_keeps_every_component_across_metadata_line_endings(self):
        root = "third_party/examples"
        first = "Name: First\nLicense: CDDL-1.0\nShipped: yes\n"
        divider = "-------------------- DEPENDENCY DIVIDER --------------------"
        second = first.replace("First", "Second")
        for ending, padding in (("\n", ""), ("\r\n", ""), ("\r", ""), ("\r\n", " \t")):
            with self.subTest(ending=ending, padding=padding):
                metadata = (first + divider + padding + "\n" + second).replace("\n", ending).encode()
                self.capture_license_inputs({f"{root}/README.chromium": metadata, f"{root}/file.bin": b"data"})
                output = io.StringIO()
                with contextlib.redirect_stdout(output):
                    self.assertEqual(pack.main(["--inventory-only", str(self.fixture.src),
                                               str(self.fixture.repo), str(self.fixture.out)]), 0)
                findings = json.loads(output.getvalue())["findings"]
                self.assertEqual({item["component"] for item in findings}, {f"{root}: First", f"{root}: Second"})

    def test_release_pack_checks_shipped_no_header_from_compiler_dependencies(self):
        linked = "third_party/linked"
        generator = "third_party/generator"
        header = f"{linked}/license header.h"
        host_source = f"{generator}/host.cc"
        files = {
            f"{linked}/README.chromium": b"Name: Header library\nLicense: CDDL-1.0\nShipped: no\n",
            header: b"int included;\n",
            f"{generator}/README.chromium": b"Name: Generator\nLicense: EPL-2.0\nShipped: no\n",
            host_source: b"// SPDX-License-Identifier: EPL-2.0\n",
        }
        targets = dict.fromkeys(BUILT, "target") | {"chrome": "link", "tools/schema": "link"}
        graph = {"chrome": ["obj/browser.o", "gen/schema.h"], "gen/schema.h": ["tools/schema"],
                 "tools/schema": [f"../../{host_source}"], "obj/browser.o": []}
        self.capture_license_inputs(files, targets=targets, inputs=graph)
        self.assertTrue(self.fixture.pack("host-only.tar.xz").is_file())
        self.capture_license_inputs(files, targets=targets, inputs=graph,
                                    dependencies={"obj/browser.o": [f"../../{header}"]})
        with self.assertRaisesRegex(pack.PackError, r"CDDL-1\.0.*license header\.h") as refused:
            self.fixture.pack()
        self.assertNotIn("EPL-2.0", str(refused.exception))

    def test_release_pack_excludes_the_node_version_action_but_checks_the_same_payload_input(self):
        root = "third_party/node"
        name = f"{root}/check_version.js"
        files = {
            f"{root}/README.chromium": b"Name: Node JS\nLicense: CDDL-1.0\nShipped: no\n",
            name: b"// SPDX-License-Identifier: CDDL-1.0\n",
        }
        for prefix in ("", "clang_x64/"):
            with self.subTest(prefix=prefix):
                action = f"{prefix}gen/third_party/node/check_version_result.txt"
                graph = {"resources.pak": [action], action: [f"../../{name}"]}
                self.capture_license_inputs(files, inputs=graph)
                archive = self.fixture.pack(f"build-action-{len(prefix)}.tar.xz")
                self.assertTrue(archive.is_file())
                self.capture_license_inputs(files, inputs=graph | {"resources.pak": [action, f"../../{name}"]})
                with self.assertRaisesRegex(pack.PackError, r"CDDL-1\.0.*check_version\.js"):
                    self.fixture.pack()

    def test_release_pack_classifies_the_node_modules_pin_when_its_bytes_are_packed(self):
        root = "third_party/node"
        pin = f"{root}/node_modules.tar.gz.sha1"
        contents = b"node module checksum fixture\n"
        files = {
            f"{root}/README.chromium": b"Name: Node JS\nLicense: CDDL-1.0\nShipped: no\n",
            pin: contents,
        }
        graph = {"resources.pak": [f"../../{pin}"]}
        self.capture_license_inputs(files, inputs=graph)
        self.assertTrue(self.fixture.pack("tool-pin.tar.xz").is_file())
        self.fixture.rebuilt("resources.pak", contents)
        self.capture_license_inputs(files, inputs=graph)
        with self.assertRaisesRegex(pack.PackError, r"CDDL-1\.0.*node_modules\.tar\.gz\.sha1"):
            self.fixture.pack()

    def test_release_pack_checks_named_license_for_a_packed_copy_marked_shipped_no(self):
        root = "third_party/asset"
        asset = f"{root}/resources.pak"
        license = f"{root}/LICENSE"
        terms = b"Permission terms.\n"
        self.fixture.rebuilt("resources.pak", b"copied resource")
        sources = {
            asset: b"copied resource", license: terms,
            f"{root}/README.chromium": b"Name: Asset\nLicense: CDDL-1.0\nLicense File: LICENSE\nShipped: no\n",
        }
        self.capture_license_inputs(sources)
        (self.fixture.repo / "browser/license-inventory/linux-x64.json").write_text(json.dumps({
            "platform": "linux-x64", "findings": [{
                "component": f"{root}: Asset", "license": "CDDL-1.0", "evidence": sha256(b"CDDL-1.0\0" + terms),
                "proposal": "remove",
            }],
        }))
        self.assertTrue(self.fixture.pack("reviewed.tar.xz").is_file())
        self.capture_license_inputs(sources | {license: terms + b"New restriction.\n"})
        with self.assertRaisesRegex(pack.PackError, "unreviewed license findings"):
            self.fixture.pack()
        (self.fixture.src / license).unlink()
        self.fixture.git("add", "-u", "--", license)
        self.capture_license_inputs({name: data for name, data in sources.items() if name != license})
        with self.assertRaisesRegex(pack.PackError, f"no captured source for {license}"):
            self.fixture.pack()

    def test_release_pack_reads_checkout_relative_license_files_and_refuses_escape(self):
        root = "third_party/example"
        for name, accepted in (("/terms/LICENSE", True), ("//terms/LICENSE", True), ("/../terms/LICENSE", False)):
            with self.subTest(name=name):
                self.capture_license_inputs({
                    f"{root}/asset.cc": b"int input;\n",
                    f"{root}/README.chromium": f"Name: Example\nLicense: CDDL-1.0\nLicense File: {name}\n".encode(),
                    "terms/LICENSE": b"License text.\n",
                })
                (self.fixture.repo / "browser/license-inventory/linux-x64.json").write_text(json.dumps({
                    "platform": "linux-x64", "findings": [{
                        "component": f"{root}: Example", "license": "CDDL-1.0",
                        "evidence": sha256(b"CDDL-1.0\0License text.\n"), "proposal": "remove",
                    }],
                }))
                if accepted:
                    self.assertTrue(self.fixture.pack(f"reviewed-{len(name)}.tar.xz").is_file())
                else:
                    with self.assertRaisesRegex(pack.PackError, "license file is outside the captured checkout"):
                        self.fixture.pack()

    def test_release_pack_checks_grit_includes_and_javascript_modules(self):
        sources = {"resources/strings.grdp": b'<?xml version="1.0"?>\n<!-- SPDX-License-Identifier: CDDL-1.0 -->\n',
                   "resources/module.mjs": b"// SPDX-License-Identifier: EPL-2.0\n"}
        self.capture_license_inputs(sources, inputs={"resources.pak": ["gen/compiled.pak"],
                                    "gen/compiled.pak": [f"../../{name}" for name in sources]})
        with self.assertRaisesRegex(pack.PackError, "CDDL-1.0.*strings.grdp") as refused:
            self.fixture.pack()
        self.assertRegex(str(refused.exception), "EPL-2.0.*module.mjs")

    def test_release_pack_keeps_package_terms_with_a_compatible_wrapper_header(self):
        root = "third_party/example"
        self.capture_license_inputs({
            f"{root}/README.chromium": b"Name: Example\nLicense: CDDL-1.0\nShipped: yes\n",
            f"{root}/wrapper.h": b"// SPDX-License-Identifier: BSD-3-Clause\n",
        })
        with self.assertRaisesRegex(pack.PackError, "CDDL-1.0.*wrapper.h"):
            self.fixture.pack()

    def test_release_pack_keeps_unrelated_terms_in_mozilla_metadata(self):
        root = "url/third_party/mozilla"
        self.capture_license_inputs({
            f"{root}/README.chromium": b"Name: url_parse\nLicense: BSD-3-Clause, MPL-1.1\nShipped: yes\n"
            b"-------------------- DEPENDENCY DIVIDER --------------------\n"
            b"Name: Other\nLicense: CDDL-1.0\nShipped: yes\n",
            f"{root}/wrapper.h": b"// SPDX-License-Identifier: BSD-3-Clause\n",
        })
        with self.assertRaisesRegex(pack.PackError, "CDDL-1.0.*wrapper.h"):
            self.fixture.pack()

    def test_release_pack_reads_hunspell_tri_license_from_its_upstream_copy(self):
        # Chromium keeps the upstream files under src/, beside its own metadata.
        root = "third_party/hunspell"
        self.capture_license_inputs({
            f"{root}/README.chromium": b"Name: hunspell\nLicense: MPL-1.1\nLicense File: src/COPYING.MPL\nShipped: yes\n",
            f"{root}/src/COPYING.MPL": b"Mozilla Public License Version 1.1\n",
            f"{root}/src/README.md": b"Hunspell is a spell checker licensed under LGPL/GPL/MPL tri-license.\n",
            f"{root}/src/license.hunspell": (
                b"/* The contents of this file are subject to the Mozilla Public License Version 1.1.\n"
                b" * Alternatively, the contents of this file may be used under the terms of\n"
                b" * either the GNU General Public License Version 2 or later (the \"GPL\"), or\n"
                b" * the GNU Lesser General Public License Version 2.1 or later (the \"LGPL\").\n */\n"
            ),
            f"{root}/src/hunspell/affentry.cxx": b"int affix;\n",
        })
        self.assertTrue(self.fixture.pack().is_file())

    def test_release_pack_reads_mpl_secondary_license_restriction_with_spdx(self):
        self.capture_license_inputs({
            "embedded/parser.h": b"// SPDX-License-Identifier: MPL-2.0\n// Incompatible With Secondary Licenses\n",
        })
        with self.assertRaisesRegex(pack.PackError, "MPL-2.0-no-copyleft-exception"):
            self.fixture.pack()

    def test_release_pack_requires_the_license_file_named_by_a_finding(self):
        root = "third_party/example"
        self.capture_license_inputs({
            f"{root}/README.chromium": b"Name: Example\nLicense: CDDL-1.0\nLicense File: LICENSE\nShipped: yes\n",
            f"{root}/embedded.h": b"int value;\n",
        })
        with self.assertRaisesRegex(pack.PackError, "no captured source for third_party/example/LICENSE"):
            self.fixture.pack()

    def test_release_pack_checks_ubuntu_font_terms_in_the_archive(self):
        fonts = FONTS | {
            "ubuntu2404/usr/share/fonts/truetype/ubuntu/Ubuntu.ttf": b"font under UFL",
            "ubuntu2404/usr/share/doc/fonts-ubuntu/copyright": b"Ubuntu Font Licence 1.0",
        }
        for name, data in fonts.items():
            self.fixture.write(self.fixture.out / "xrio_fonts" / name, data)
        self.fixture.write_sources(fonts)
        self.capture_license_inputs({"chrome/input.cc": b"int value;\n"})
        with self.assertRaisesRegex(pack.PackError, "UFL-1.0.*fonts-ubuntu/copyright"):
            self.fixture.pack()

    def test_release_pack_does_not_report_a_host_only_generator(self):
        root = "third_party/fixture-generator"
        self.capture_license_inputs({
            f"{root}/README.chromium": b"Name: Generator\nLicense: CDDL-1.0\nShipped: no\n",
            f"{root}/generator.cc": b"// SPDX-License-Identifier: CDDL-1.0\n",
        })
        self.assertTrue(self.fixture.pack().is_file())

    def test_release_pack_refuses_an_inventory_whose_findings_are_not_a_list(self):
        self.capture_license_inputs({"chrome/input.cc": b"int value;\n"})
        reviewed = self.fixture.repo / "browser/license-inventory/linux-x64.json"
        reviewed.write_text('{"platform":"linux-x64","findings":{}}')
        with self.assertRaisesRegex(pack.PackError, "wrong reviewed inventory"):
            self.fixture.pack()

    def test_release_pack_checks_an_installed_asset_without_a_build_target(self):
        asset = "default_apps/external_extensions.json"
        self.capture_license_inputs({"chrome/input.cc": b"int value;\n"}, targets=BUILT - {asset})
        with self.assertRaisesRegex(pack.PackError, f"No build target for packed asset: {asset}"):
            self.fixture.pack()

    def test_release_pack_refuses_missing_empty_or_cross_platform_evidence(self):
        manifest = self.fixture.out / "xrio-source-manifest.json"
        archive = self.root / "browser.tar.xz"
        arguments = list(map(str, (self.fixture.src, self.fixture.repo, self.fixture.out, archive)))
        error = io.StringIO()
        with contextlib.redirect_stderr(error):
            self.assertEqual(pack.main(["--require-inventory", *arguments]), 1)
        self.assertIn(manifest.name, error.getvalue())
        for override in ({"files": {}}, {"target": "win"}, {"chromeBuild": "0" * 64}):
            with self.subTest(override=override):
                self.capture_license_inputs({"chrome/input.cc": b"int value;\n"})
                manifest.write_text(json.dumps(json.loads(manifest.read_text()) | override))
                with self.assertRaisesRegex(pack.PackError, "mismatched source capture"):
                    self.fixture.pack()

    def test_refuses_a_build_without_either_license_output(self):
        for source in ("gen/components/resources/about_credits.html", "xrio-browser.spdx.json"):
            with self.subTest(source=source):
                artifact = self.fixture.out / source
                artifact.unlink(missing_ok=True)
                with self.assertRaisesRegex(pack.PackError, f"{re.escape(source)}.*missing"):
                    self.fixture.pack()
                self.fixture.license_outputs()

    def test_refuses_empty_license_outputs(self):
        for source in sorted(BUILT_LICENSES):
            with self.subTest(source=source):
                (self.fixture.out / source).write_bytes(b"")
                self.fixture.record()
                with self.assertRaisesRegex(pack.PackError, f"{re.escape(source)}.*empty"):
                    self.fixture.pack()
                self.fixture.license_outputs()
                self.fixture.record()

    def test_refuses_a_license_output_changed_since_the_build(self):
        for source in sorted(BUILT_LICENSES):
            with self.subTest(source=source):
                artifact = self.fixture.out / source
                timestamp = artifact.stat().st_mtime_ns
                artifact.write_bytes(artifact.read_bytes() + b" ")
                os.utime(artifact, ns=(timestamp, timestamp))
                with self.assertRaisesRegex(pack.PackError, "is not the one build.sh recorded"):
                    self.fixture.pack()
                self.fixture.license_outputs()
                self.fixture.record()

    def test_refuses_notices_lacking_each_supplement_even_with_a_build_record(self):
        credits = self.fixture.out / "gen/components/resources/about_credits.html"
        page = credits.read_text()
        for product in page.splitlines()[1:]:
            with self.subTest(product=product):
                credits.write_text(page.replace(product + "\n", ""))
                self.fixture.record()
                with self.assertRaisesRegex(pack.PackError, "lacks the required license text"):
                    self.fixture.pack()

    def test_refuses_a_spdx_document_with_no_license_text(self):
        spdx = self.fixture.out / "xrio-browser.spdx.json"
        document = json.loads(spdx.read_text())
        document["hasExtractedLicensingInfos"] = []
        spdx.write_text(json.dumps(document))
        self.fixture.record()
        with self.assertRaisesRegex(pack.PackError, "xrio-browser.spdx.json gives Xrio Browser an unmatched license reference"):
            self.fixture.pack()

    def test_refuses_changed_required_license_texts_even_when_recorded(self):
        alterations = {
            "2-dim fixture": "You may distribute this ORIGINAL package",
            "Copyright terms fixture.": "",
            "Patent terms fixture.": "",
            "LGPL terms fixture.": "",
            "esbuild runtime terms fixture.": "",
            "tslib runtime terms fixture.": "",
        }
        for source in sorted(BUILT_LICENSES):
            for original, replacement in alterations.items():
                with self.subTest(source=source, original=original):
                    artifact = self.fixture.out / source
                    artifact.write_text(artifact.read_text().replace(original, replacement))
                    self.fixture.record()
                    with self.assertRaisesRegex(pack.PackError, "lacks the required license text"):
                        self.fixture.pack()
                    self.fixture.license_outputs()

    def test_refuses_an_spdx_document_missing_required_fields_even_when_recorded(self):
        spdx = self.fixture.out / "xrio-browser.spdx.json"
        original = spdx.read_text()
        for field in ("dataLicense", "creationInfo", "created", "copyrightText"):
            with self.subTest(field=field):
                document = json.loads(original)
                owner = document["creationInfo"] if field == "created" else (
                    document["packages"][0] if field == "copyrightText" else document
                )
                owner.pop(field)
                spdx.write_text(json.dumps(document))
                self.fixture.record()
                with self.assertRaisesRegex(pack.PackError, r"SPDX 2.2 bill of materials|package missing required fields"):
                    self.fixture.pack()

    def test_leaves_out_the_setuid_sandbox_the_build_has(self):
        self.assertTrue((self.fixture.out / "chrome_sandbox").exists())
        self.assertNotIn("chrome-sandbox", files_of(self.fixture.pack()))

    def test_strips_every_binary(self):
        self.assertTrue(symbol_table_in(self.fixture.out / "chrome"))
        archive = self.fixture.pack()
        unpacked = self.root / "unpacked"
        with tarfile.open(archive, "r:xz") as tar:
            tar.extractall(unpacked)
        for name in BINARIES:
            with self.subTest(name=name):
                self.assertIs(symbol_table_in(unpacked / name), False)
                self.assertLess((unpacked / name).stat().st_size, (self.fixture.out / name).stat().st_size)

    def test_gives_the_installers_modes_and_no_owner_or_date(self):
        files = files_of(self.fixture.pack())
        executable = BINARIES | {"default_apps/libhelper.so"}
        for name, member in files.items():
            with self.subTest(name=name):
                self.assertEqual(member.mode, 0o755 if name in executable else 0o644)
                self.assertEqual((member.uid, member.gid, member.uname, member.gname, member.mtime), (0, 0, "", "", 0))

    def test_names_the_version_the_variant_the_recorded_inputs_and_an_identifier_of_what_it_ships(self):
        archive = self.fixture.pack()
        unpacked = self.root / "unpacked"
        with tarfile.open(archive, "r:xz") as tar:
            tar.extractall(unpacked)
            modes = {member.name: member.mode for member in tar if member.isfile() and member.name != "xrio-build.json"}
        said = self.fixture.said(archive)
        self.assertEqual(set(said), {"version", "build", "variant", "inputs", "personaSchema"})
        self.assertEqual((said["version"], said["variant"], said["inputs"]), (VERSION, "release", self.fixture.inputs()))
        self.assertEqual(said["personaSchema"], 1)
        lines = f"inputs {said['inputs']}\n" + "".join(
            f"{modes[name]:o} {sha256((unpacked / name).read_bytes())} {name}\n" for name in sorted(modes)
        )
        self.assertEqual(said["build"], sha256(lines.encode())[:16])

    def test_a_library_changed_for_one_build_gives_another_identifier(self):
        first = self.fixture.said(self.fixture.pack("first.tar.xz"))
        self.fixture.write_persona("laptop-b.json", VERSION, weight=2)
        second = self.fixture.said(self.fixture.pack("second.tar.xz"))
        self.assertEqual((first["version"], first["inputs"]), (second["version"], second["inputs"]))
        self.assertNotEqual(first["build"], second["build"])

    def test_carries_the_persona_library_as_it_is(self):
        archive = self.fixture.pack()
        with tarfile.open(archive, "r:xz") as tar:
            packed = tar.extractfile("personas/laptop-b.json").read()
        self.assertEqual(packed, (self.fixture.repo / "packages/engine/personas/laptop-b.json").read_bytes())

    def test_two_packings_of_one_build_are_the_same_byte_for_byte(self):
        first = self.fixture.pack("first.tar.xz")
        # Newer dates and another order of creation change nothing.
        os.utime(self.fixture.out / "resources.pak", (1_000_000_000, 1_000_000_000))
        (self.fixture.out / "locales/fr.pak").unlink()
        self.fixture.rebuilt("locales/fr.pak", b"fr")
        second = self.fixture.pack("second.tar.xz")
        self.assertEqual(first.read_bytes(), second.read_bytes())

    def test_a_build_of_other_inputs_gives_another_archive(self):
        first = self.fixture.pack("first.tar.xz")
        with open(self.fixture.repo / "browser/args/release.gn", "a") as args:
            args.write("# rebuilt\n")
        self.fixture.record()
        second = self.fixture.pack("second.tar.xz")
        self.assertNotEqual(first.read_bytes(), second.read_bytes())
        self.assertEqual(self.fixture.said(second)["inputs"], self.fixture.inputs())
        self.assertNotEqual(self.fixture.said(first)["inputs"], self.fixture.said(second)["inputs"])
        # The same files, built from other inputs, are another build.
        self.assertNotEqual(self.fixture.said(first)["build"], self.fixture.said(second)["build"])

    def test_refuses_a_chrome_other_than_the_recorded_one(self):
        unstripped_elf(self.fixture.out / "chrome.new")
        with open(self.fixture.out / "chrome.new", "ab") as chrome:
            chrome.write(b"another build")
        # As old as the record, so that only its checksum tells it apart.
        os.utime(self.fixture.out / "chrome.new", (1_000_000_000, 1_000_000_000))
        os.replace(self.fixture.out / "chrome.new", self.fixture.out / "chrome")
        with self.assertRaisesRegex(pack.PackError, "chrome is not the one build.sh recorded"):
            self.fixture.pack()

    def test_refuses_a_list_that_lost_chrome_as_missing_it_not_as_another_build(self):
        with self.assertRaisesRegex(
            pack.PackError, "^the build's list takes no chrome, which build.sh's record identifies the browser by$"
        ):
            copy_and_check_without(self.fixture, self.root, lambda name: name == "chrome")

    def test_refuses_a_build_of_other_inputs_than_the_repositorys(self):
        # A version moved on in the repository, with the output directory
        # still holding the build of the version before.
        *rest, patch = VERSION.split(".")
        moved = ".".join([*rest, str(int(patch) + 1)])
        (self.fixture.repo / "browser/chromium_version.txt").write_text(f"{moved}\n")
        self.fixture.write_persona("desktop-a.json", moved)
        self.fixture.write_persona("laptop-b.json", moved)
        with self.assertRaisesRegex(pack.PackError, "holds a build of the inputs .*: build again"):
            self.fixture.pack()

    def test_refuses_a_build_without_its_record(self):
        (self.fixture.out / "XRIO_CHROME_BUILD.txt").unlink()
        with self.assertRaisesRegex(pack.PackError, "has no XRIO_CHROME_BUILD.txt"):
            self.fixture.pack()

    def test_refuses_a_dcheck_build(self):
        self.fixture.record(variant="dcheck")
        with self.assertRaisesRegex(pack.PackError, "is of a dcheck build, not a release one"):
            self.fixture.pack()

    def test_packs_a_dcheck_build_as_one_when_told(self):
        self.fixture.record(variant="dcheck")
        archive = self.fixture.pack(variant="dcheck")
        self.assertEqual(set(files_of(archive)), EXPECTED)
        said = self.fixture.said(archive)
        self.assertEqual((said["variant"], said["inputs"]), ("dcheck", self.fixture.inputs("dcheck")))

    def test_refuses_a_release_build_as_a_dcheck_one(self):
        with self.assertRaisesRegex(pack.PackError, "is of a release build, not a dcheck one"):
            self.fixture.pack(variant="dcheck")

    def test_refuses_an_asan_build(self):
        self.fixture.record(variant="asan")
        with self.assertRaisesRegex(pack.PackError, "is of a asan build, not a release one"):
            self.fixture.pack()

    def test_packs_an_asan_build_as_one_when_told(self):
        self.fixture.record(variant="asan")
        archive = self.fixture.pack(variant="asan")
        self.assertEqual(set(files_of(archive)), EXPECTED)
        said = self.fixture.said(archive)
        self.assertEqual((said["variant"], said["inputs"]), ("asan", self.fixture.inputs("asan")))

    def test_a_missing_optional_artifact_is_left_out(self):
        (self.fixture.out / "libvulkan.so.1").unlink()
        self.assertEqual(set(files_of(self.fixture.pack())), EXPECTED - {"libvulkan.so.1"})

    def test_refuses_a_build_without_a_required_artifact(self):
        (self.fixture.out / "icudtl.dat").unlink()
        with self.assertRaisesRegex(pack.PackError, "icudtl.dat, which Chromium's installer requires"):
            self.fixture.pack()

    def test_refuses_a_build_without_the_english_locale(self):
        (self.fixture.out / "locales/en-US.pak").unlink()
        with self.assertRaisesRegex(pack.PackError, "locales/en-US.pak, which Chromium's installer requires"):
            self.fixture.pack()

    def test_refuses_a_build_without_libffmpeg(self):
        (self.fixture.out / "libffmpeg.so").unlink()
        with self.assertRaisesRegex(pack.PackError, "no libffmpeg.so"):
            self.fixture.pack()

    def test_refuses_a_font_that_differs_from_its_checksum(self):
        self.fixture.rebuilt("xrio_fonts/Anton-Regular.ttf", b"changed")
        with self.assertRaisesRegex(pack.PackError, "Anton-Regular.ttf differs from its checksum"):
            self.fixture.pack()

    def test_refuses_fonts_the_sources_do_not_list(self):
        self.fixture.rebuilt("xrio_fonts/Extra.ttf", b"extra")
        with self.assertRaisesRegex(pack.PackError, r"not listed \['Extra.ttf'\]"):
            self.fixture.pack()

    def test_refuses_a_persona_library_for_another_version(self):
        self.fixture.write_persona("laptop-b.json", "156.0.8078.79")
        with self.assertRaisesRegex(pack.PackError, "laptop-b.json is for browser version 156.0.8078.79"):
            self.fixture.pack()

    def test_names_the_library_s_persona_schema_and_refuses_one_in_two_or_none(self):
        self.fixture.write_persona("laptop-b.json", VERSION, schema=2)
        self.fixture.write_persona("desktop-a.json", VERSION, schema=2)
        self.assertEqual(self.fixture.said(self.fixture.pack())["personaSchema"], 2)
        self.fixture.write_persona("desktop-a.json", VERSION, schema=1)
        with self.assertRaisesRegex(pack.PackError, r"more than one Persona schema: \[1, 2\]"):
            self.fixture.pack("two.tar.xz")
        self.fixture.write_persona("desktop-a.json", VERSION, schema="1")
        with self.assertRaisesRegex(pack.PackError, "desktop-a.json gives no Persona schema version"):
            self.fixture.pack("none.tar.xz")

    def test_writes_the_library_an_archive_carries_with_no_build_and_its_checks(self):
        shutil.rmtree(self.fixture.out)
        self.fixture.write_persona("desktop-a.json", VERSION, schema=2)
        self.fixture.write_persona("laptop-b.json", VERSION, schema=2)
        folder = self.root / "library"
        self.assertEqual(pack.write_library(self.fixture.repo, folder), 2)
        packed = sorted(path.relative_to(folder).as_posix() for path in folder.rglob("*") if path.is_file())
        self.assertEqual(packed, ["personas/desktop-a.json", "personas/laptop-b.json", "xrio-build.json"])
        for name in ("desktop-a.json", "laptop-b.json"):
            self.assertEqual((folder / "personas" / name).read_bytes(), (self.fixture.repo / "packages/engine/personas" / name).read_bytes())
        self.assertEqual(json.loads((folder / "xrio-build.json").read_text()), {"version": VERSION, "personaSchema": 2})
        with self.assertRaises(FileExistsError):
            pack.write_library(self.fixture.repo, folder)
        self.fixture.write_persona("laptop-b.json", "156.0.8078.79", schema=2)
        with self.assertRaisesRegex(pack.PackError, "laptop-b.json is for browser version 156.0.8078.79"):
            pack.write_library(self.fixture.repo, self.root / "other")

    def test_never_writes_over_an_archive(self):
        archive = self.fixture.pack()
        with self.assertRaisesRegex(pack.PackError, "exists already"):
            self.fixture.pack()
        self.assertTrue(archive.exists())

    def test_publishes_nowhere_a_file_appeared_meanwhile(self):
        partial, archive = self.root / "partial", self.root / "archive"
        partial.write_bytes(b"this packing's")
        archive.write_bytes(b"another packing's, published meanwhile")
        with self.assertRaisesRegex(pack.PackError, "exists already"):
            pack.publish(partial, archive)
        self.assertEqual(archive.read_bytes(), b"another packing's, published meanwhile")

    def test_leaves_nothing_behind_when_it_fails_before_writing(self):
        (self.fixture.out / "icudtl.dat").unlink()
        before = set(self.root.iterdir())
        with self.assertRaises(pack.PackError):
            self.fixture.pack()
        self.assertEqual(set(self.root.iterdir()), before)

    def test_leaves_nothing_behind_when_its_archive_is_refused(self):
        # A library inside a folder the installer copies whole is not
        # stripped, so the check of the written archive refuses it.
        (self.fixture.out / "default_apps/libhelper.so").unlink()
        unstripped_elf(self.fixture.out / "default_apps/libhelper.so")
        self.fixture.record()
        before = set(self.root.iterdir())
        with self.assertRaisesRegex(pack.PackError, r"symbol table: \['default_apps/libhelper.so'\]"):
            self.fixture.pack()
        self.assertEqual(set(self.root.iterdir()), before)

    def left_by_an_earlier_build(self, *names):
        """Writes NAMES in the output directory, each as old as the build, so
        that only gn tells them from its own."""
        for name in names:
            Fixture.write(self.fixture.out / name, b"left by an earlier build")
            os.utime(self.fixture.out / name, (1_000_000_000, 1_000_000_000))

    def test_refuses_by_name_a_listed_file_the_runtime_dependencies_do_not_name(self):
        # An optional artifact, a locale pack the installer lists by what the
        # folder holds, and a file in a folder artifact, as an earlier build
        # leaves them, or as a later Chromium's would be whose dependencies
        # stop naming a file the installer still lists.
        unnamed = ["default_apps/old.json", "libqt6_shim.so", "locales/xx-XL.pak"]
        self.left_by_an_earlier_build(*unnamed)
        # Refused before any file is copied, so not even the scratch folder
        # beside the archive is made; and --list prints none of them.
        before = set(self.root.iterdir())
        with self.assertRaises(pack.PackError) as refused:
            self.fixture.pack()
        self.assertIn(refusal_of(unnamed), str(refused.exception))
        self.assertEqual(set(self.root.iterdir()), before)
        paths, status, error = self.list_paths()
        self.assertEqual((paths, status), ([], 1))
        self.assertIn(refusal_of(unnamed), error)

    def test_leaves_out_a_pseudo_locales_leftover_by_name_and_packs_on(self):
        self.assertEqual(set(pack.LEFT_OUT_ON_LINUX), set(PSEUDO_LOCALE_PACKS))
        first = self.fixture.pack("first.tar.xz")
        # Packs an earlier build made with pseudo-locales on, and a file no
        # list names, which stays out as it always has.
        self.left_by_an_earlier_build(*PSEUDO_LOCALE_PACKS, "PrivacySandboxAttestationsPreloaded/manifest.json")
        second = self.fixture.pack("second.tar.xz")
        self.assertEqual(first.read_bytes(), second.read_bytes())
        # By their names alone: the function both lists pass refuses them
        # without those names.
        self.assertEqual(pack.taken_of_list(PSEUDO_LOCALE_PACKS, set(), pack.LEFT_OUT_ON_LINUX), [])
        with self.assertRaises(pack.PackError) as refused:
            pack.taken_of_list(PSEUDO_LOCALE_PACKS, set(), {})
        self.assertIn(refusal_of(PSEUDO_LOCALE_PACKS), str(refused.exception))

    def test_refuses_a_pseudo_locales_pack_this_build_makes(self):
        for name in ("locales/en-XA.pak", "locales/ar-XB_FEMININE.pak"):
            with self.subTest(name):
                self.fixture.write_deps(RUNTIME_DEPS + [name])
                self.fixture.rebuilt(name, b"pseudo")
                try:
                    with self.assertRaisesRegex(pack.PackError, f"{name} is a pseudo-locale's pack, which Chrome does not ship"):
                        self.fixture.pack()
                    paths, status, error = self.list_paths()
                    self.assertEqual((paths, status), ([], 1))
                    self.assertIn(f"{name} is a pseudo-locale's pack", error)
                finally:
                    (self.fixture.out / name).unlink()
                    self.fixture.write_deps(RUNTIME_DEPS)

    def test_lists_what_it_takes_from_the_build_by_its_paths_there(self):
        self.assertEqual(self.list_paths(), (sorted(BUILT | BUILT_LICENSES), 0, ""))
        # Whatever the build's variant, which a stage for CI may be of.
        self.fixture.record(variant="dcheck")
        self.assertEqual(self.list_paths(), (sorted(BUILT | BUILT_LICENSES), 0, ""))

    def test_reads_the_installer_as_the_build_compiled_it_though_the_checkout_moved_since(self):
        # A commit after the build whose installer no longer lists
        # icudtl.dat, which the build made.
        installer = self.fixture.installer.read_text()
        moved = installer.replace(
            '            Artifact("icudtl.dat", "icudtl.dat", ArtifactType.RESOURCE, StandardPermissions.REGULAR),\n', ""
        )
        self.assertNotEqual(moved, installer)
        self.fixture.installer.write_text(moved)
        self.fixture.commit(record=False)
        self.assertEqual(self.list_paths(), (sorted(BUILT | BUILT_LICENSES), 0, ""))
        self.assertEqual(set(files_of(self.fixture.pack())), EXPECTED)

    def test_refuses_a_record_naming_no_source_revision_or_one_the_checkout_lacks(self):
        record = self.fixture.out / "XRIO_CHROME_BUILD.txt"
        text = record.read_text()
        source = self.fixture.source()
        for changed, refusal in (
            (text.replace(f"source {source}\n", ""), "names no source revision"),
            (text.replace(f"source {source}", "source abc"), "names no source revision"),
            (text.replace(f"source {source}", f"source {'1' * 40}"),
             f"has no chrome/installer/linux/common/installer.py at {'1' * 40}, the revision the build's record names"),
        ):
            with self.subTest(refusal=refusal):
                record.write_text(changed)
                with self.assertRaisesRegex(pack.PackError, refusal):
                    self.fixture.pack()
                paths, status, error = self.list_paths()
                self.assertEqual((paths, status), ([], 1))
                self.assertIn(refusal, error)

    def test_lists_nothing_of_a_build_without_its_record(self):
        (self.fixture.out / "XRIO_CHROME_BUILD.txt").unlink()
        paths, status, error = self.list_paths()
        self.assertEqual((paths, status), ([], 1))
        self.assertIn("has no XRIO_CHROME_BUILD.txt", error)

    def test_writes_nothing_in_the_checkout_whatever_python_is_told(self):
        # As a plain `python3` without -B would write the installer's
        # compiled copy beside it.
        writes_bytecode = sys.dont_write_bytecode
        sys.dont_write_bytecode = False
        self.addCleanup(setattr, sys, "dont_write_bytecode", writes_bytecode)
        self.assertEqual(self.list_paths()[1], 0)
        self.fixture.pack()
        self.assertEqual(list(self.fixture.installer.parent.iterdir()), [self.fixture.installer])
        self.assertIs(sys.dont_write_bytecode, False)

    def test_lists_nothing_of_a_folder_with_its_settings_written_after_its_build(self):
        os.utime(self.fixture.out / "args.gn", (4_000_000_000, 4_000_000_000))
        paths, status, error = self.list_paths()
        self.assertEqual((paths, status), ([], 1))
        self.assertIn("args.gn is newer than the build's record", error)

    def test_lists_a_folder_with_files_an_earlier_build_left_as_one_without(self):
        Fixture.write(self.fixture.out / "PrivacySandboxAttestationsPreloaded/manifest.json", b"left")
        Fixture.write(self.fixture.out / "locales/en-XA.pak", b"left by an earlier build")
        self.assertEqual(self.list_paths(), (sorted(BUILT | BUILT_LICENSES), 0, ""))

    def test_refuses_a_required_artifact_or_the_english_locale_this_build_does_not_make(self):
        for name in ("icudtl.dat", "locales/en-US.pak"):
            with self.subTest(name=name):
                self.fixture.write_deps([line for line in RUNTIME_DEPS if line != name])
                with self.assertRaises(pack.PackError) as refused:
                    self.fixture.pack()
                self.assertIn(refusal_of([name]), str(refused.exception))

    def test_refuses_a_libffmpeg_this_build_does_not_make(self):
        self.fixture.write_deps([line for line in RUNTIME_DEPS if line != "./libffmpeg.so"])
        with self.assertRaisesRegex(pack.PackError, "libffmpeg.so, which a component build of FFmpeg needs beside chrome, is not a file this build makes"):
            self.fixture.pack()

    def test_refuses_a_required_folder_that_holds_nothing_this_build_makes(self):
        installer = self.fixture.installer.read_text()
        self.fixture.installer.write_text(installer.replace("ArtifactType.DIRECTORY, is_optional=True", "ArtifactType.DIRECTORY"))
        self.fixture.commit()
        for name in ("default_apps/external_extensions.json", "default_apps/libhelper.so"):
            (self.fixture.out / name).unlink()
        self.fixture.write_deps([line for line in RUNTIME_DEPS if not line.startswith("default_apps/")])
        with self.assertRaisesRegex(pack.PackError, "default_apps, which Chromium's installer requires, holds nothing this build makes"):
            self.fixture.pack()

    def test_refuses_a_graph_generated_again_after_its_build(self):
        # As `build.sh --gen-only` leaves a folder whose build made no
        # pseudo-locale packs, run with them on: the graph now names a pack
        # an earlier build left, and the record is still the build's.
        Fixture.write(self.fixture.out / "locales/en-XA.pak", b"left by an earlier build")
        os.utime(self.fixture.out / "locales/en-XA.pak", (1_000_000_000, 1_000_000_000))
        self.fixture.write_deps(RUNTIME_DEPS + ["locales/en-XA.pak"])
        for name in ("args.gn", "build.ninja"):
            with self.subTest(name):
                graph = self.fixture.out / name
                generated = graph.stat().st_mtime_ns
                os.utime(graph, ns=(4_000_000_000 * 10**9, 4_000_000_000 * 10**9))
                try:
                    with self.assertRaisesRegex(pack.PackError, f"{name} is newer than the build's record"):
                        self.fixture.pack(f"{name}.tar.xz")
                finally:
                    os.utime(graph, ns=(generated, generated))

    def test_refuses_a_folder_gn_has_not_generated(self):
        for name in ("args.gn", "build.ninja"):
            with self.subTest(name):
                graph = self.fixture.out / name
                data = graph.read_bytes()
                graph.unlink()
                try:
                    with self.assertRaisesRegex(pack.PackError, f"has no {name}"):
                        self.fixture.pack(f"{name}.tar.xz")
                finally:
                    Fixture.write(graph, data)
                    self.fixture.record()

    def test_refuses_when_gn_cannot_name_chromes_runtime_dependencies(self):
        (self.root / "gn-tools/gn").write_text("#!/bin/sh\necho 'ERROR at //chrome/BUILD.gn' >&2\nexit 1\n")
        with self.assertRaisesRegex(pack.PackError, "gn desc of chrome's runtime dependencies failed"):
            self.fixture.pack()

    def test_refuses_a_file_built_after_its_record(self):
        os.utime(self.fixture.out / "resources.pak", (4_000_000_000, 4_000_000_000))
        before = set(self.root.iterdir())
        with self.assertRaisesRegex(pack.PackError, "resources.pak is newer than the build's record"):
            self.fixture.pack()
        self.assertEqual(set(self.root.iterdir()), before)

    def test_refuses_a_build_whose_record_changes_while_it_packs(self):
        # resources.pak is a pipe, which this test's thread opens as the
        # packing reads it, then writes a new record, as a build started in
        # the directory would, before it gives the pipe's end.
        record = self.fixture.out / "XRIO_CHROME_BUILD.txt"
        source = self.fixture.source()
        pipe = self.fixture.out / "resources.pak"
        pipe.unlink()
        os.mkfifo(pipe)
        os.utime(pipe, (1_000_000_000, 1_000_000_000))
        builder = act_once_opened(
            pipe, lambda _: record.write_text(record.read_text().replace(f"source {source}", f"source {'1' * 40}"))
        )
        self.addCleanup(builder.join, 70)
        before = set(self.root.iterdir())
        with self.assertRaisesRegex(pack.PackError, "build record changed while it was packed"):
            self.fixture.pack()
        self.assertEqual(set(self.root.iterdir()), before)

    def test_refuses_a_file_a_build_replaces_while_it_is_packed(self):
        # resources.pak is a pipe, which this test's thread opens as the
        # packing reads it, then replaces with a file of the same time, as a
        # build started in the directory would write it again, before it
        # gives the pipe's end. The record stays as it was, so that only the
        # file's own check can refuse it.
        pipe = self.fixture.out / "resources.pak"
        pipe.unlink()
        os.mkfifo(pipe)
        os.utime(pipe, (1_000_000_000, 1_000_000_000))
        rebuilt = self.fixture.out / "resources.pak.new"

        def rebuild(_):
            rebuilt.write_bytes(b"resources built again")
            os.utime(rebuilt, (1_000_000_000, 1_000_000_000))
            os.replace(rebuilt, pipe)

        builder = act_once_opened(pipe, rebuild)
        self.addCleanup(builder.join, 70)
        before = set(self.root.iterdir())
        with self.assertRaisesRegex(pack.PackError, "resources.pak changed while it was packed: pack once no build runs"):
            self.fixture.pack()
        self.assertEqual(set(self.root.iterdir()), before)

    def test_refuses_a_file_whose_time_alone_moves_while_it_is_packed(self):
        # resources.pak is a pipe, which this test's thread opens as the
        # packing reads it, then gives a later time no newer than the
        # record, as a build that wrote it again in place would, before it
        # gives the pipe's end. It first writes more than the pipe holds,
        # which returns only once the packing reads, so that the time moves
        # after the packing took the file's identity. Its device, inode and
        # size stay, so that only the time in that identity can refuse it.
        pipe = self.fixture.out / "resources.pak"
        pipe.unlink()
        os.mkfifo(pipe)
        os.utime(pipe, (1_000_000_000, 1_000_000_000))

        def rewrite(end):
            os.set_blocking(end, True)
            data = bytes(1 << 20)
            while data:
                data = data[os.write(end, data) :]
            os.utime(pipe, (1_000_000_001, 1_000_000_001))

        builder = act_once_opened(pipe, rewrite)
        self.addCleanup(builder.join, 70)
        before = set(self.root.iterdir())
        with self.assertRaisesRegex(pack.PackError, "resources.pak changed while it was packed: pack once no build runs"):
            self.fixture.pack()
        self.assertEqual(set(self.root.iterdir()), before)

    def test_archives_the_bytes_it_checked_whatever_changes_after(self):
        # Strip's stand-in changes a font and a library entry where packing
        # took them.
        font = self.fixture.out / "xrio_fonts/Anton-Regular.ttf"
        entry = self.fixture.repo / "packages/engine/personas/laptop-b.json"
        original = font.read_bytes(), entry.read_bytes()
        self.strip_first(
            f"printf changed > '{font}'",
            f"printf '{{\"device\": {{\"schemaVersion\": 1, \"browserVersion\": \"1.0.0.0\"}}}}' > '{entry}'",
        )
        archive = self.fixture.pack()
        self.assertNotEqual((font.read_bytes(), entry.read_bytes()), original)
        with tarfile.open(archive, "r:xz") as tar:
            packed = tuple(tar.extractfile(name).read() for name in ("xrio_fonts/Anton-Regular.ttf", "personas/laptop-b.json"))
        self.assertEqual(packed, original)

    def test_reports_chrome_as_it_was_built_whatever_replaces_it_after(self):
        # Strip's stand-in makes chrome longer where packing took it.
        chrome = self.fixture.out / "chrome"
        built = chrome.stat().st_size
        self.strip_first(f"printf 'a later build' >> '{chrome}'")
        printed = io.StringIO()
        archive = self.root / "browser.tar.xz"
        with contextlib.redirect_stdout(printed):
            status = pack.main([str(self.fixture.src), str(self.fixture.repo), str(self.fixture.out), str(archive)])
        self.assertEqual(status, 0)
        self.assertGreater(chrome.stat().st_size, built)
        self.assertIn(f"chrome: {built} bytes as built, ", printed.getvalue())


# The ten files Chromium's build copies into a Windows output from
# Microsoft's toolchain, written out here so that no change to pack.py's own
# list can make the test pass.
MICROSOFT_TEN = (
    "d3dcompiler_47.dll", "dbgcore.dll", "dbghelp.dll", "symsrv.dll", "msdia140.dll", "msvcp140.dll",
    "msvcp140_atomic_wait.dll", "vccorlib140.dll", "vcruntime140.dll", "vcruntime140_1.dll",
)

# The names of Chromium's Windows installer list that no Windows build of
# Xrio Browser makes, written out here so that no change to pack.py's own
# table can make the test pass.
NOT_MADE_ON_WINDOWS = (
    "chrome_child.dll", "chrome_renderer.dll", "libLiteRtWebGpuAccelerator.dll", "optimization_guide_internal.dll",
)

# A stand-in for Chromium's Windows installer list, in its form: names in the
# output directory, written with backslashes and in any case, each with
# where the installer puts it, in sections the archive step takes or not.
RELEASE_LIST = """\
[GENERAL]
# Comments, as the list has them.
chrome.exe: %(ChromeDir)s\\
chrome_proxy.exe: %(ChromeDir)s\\
*.*.*.*.manifest: %(VersionDir)s\\
chrome.dll: %(VersionDir)s\\
chrome_100_percent.pak: %(VersionDir)s\\
chrome_child.dll: %(VersionDir)s\\
chrome_elf.dll: %(VersionDir)s\\
d3dcompiler_47.dll: %(VersionDir)s\\
icudtl.dat: %(VersionDir)s\\
libEGL.dll: %(VersionDir)s\\
libGLESv2.dll: %(VersionDir)s\\
resources.pak: %(VersionDir)s\\
v8_context_snapshot.bin: %(VersionDir)s\\
Extensions\\*.*: %(VersionDir)s\\Extensions\\
locales\\*.pak: %(VersionDir)s\\Locales
Logo.png: %(VersionDir)s\\VisualElements\\
SmallLogo.png: %(VersionDir)s\\VisualElements\\
MEIPreload\\manifest.json: %(VersionDir)s\\MEIPreload\\

[HIDPI]
chrome_200_percent.pak: %(VersionDir)s\\

[FFMPEG]
ffmpeg.dll: %(VersionDir)s\\

[TOUCH]

[GOOGLE_CHROME]
elevation_service.exe: %(VersionDir)s\\

[SNAPSHOTBLOB]
snapshot_blob.bin: %(VersionDir)s\\

[DXC]
dxcompiler.dll: %(VersionDir)s\\
"""

# The options gn gen gives Chromium's installer archive step in a Windows
# build of Xrio Browser's settings, as its toolchain.ninja writes them.
ARCHIVE_OPTIONS = (
    "--distribution=_chromium --enable_hidpi=1 --component_ffmpeg_build=1 --use_static_angle=True "
    "--fast_archive_compression --include_dxc=1"
)

# What the stand-in Windows build makes, with what gn names among chrome's
# runtime dependencies, and what an archive holds of it: the list's files in
# the sections the step takes, less what the packer leaves out, the shader
# compiler. snapshot_blob.bin, which the step does not take with the context
# snapshot, is not in it; nor are the libraries of ANGLE linked in, the
# debugger's files, or the symbols.
WINDOWS_MADE = {
    "chrome.exe", "chrome.dll", "chrome_elf.dll", "chrome_proxy.exe", f"{VERSION}.manifest", "resources.pak",
    "chrome_100_percent.pak", "chrome_200_percent.pak", "icudtl.dat", "v8_context_snapshot.bin", "snapshot_blob.bin",
    "ffmpeg.dll", "dxcompiler.dll", "libEGL.dll", "libGLESv2.dll", "locales/en-US.pak", "locales/fr.pak",
    "MEIPreload/manifest.json", "elevation_service.exe", "chrome.exe.pdb", "d3dcompiler_47.dll", "dbghelp.dll",
    "dbgcore.dll", "msdia140.dll",
}
# The Start tile's two images, which a Windows build writes and the list
# names, but chrome's runtime dependencies do not: the packer leaves them out
# by name.
START_TILE = ("Logo.png", "SmallLogo.png")
WINDOWS_EXPECTED = {
    "chrome.exe", "chrome.dll", "chrome_elf.dll", "chrome_proxy.exe", f"{VERSION}.manifest", "resources.pak",
    "chrome_100_percent.pak", "chrome_200_percent.pak", "icudtl.dat", "v8_context_snapshot.bin", "ffmpeg.dll",
    "dxcompiler.dll", "locales/en-US.pak", "locales/fr.pak", "MEIPreload/manifest.json",
    "personas/desktop-a.json", "personas/laptop-b.json", "xrio-build.json",
}


class WindowsFixture(Fixture):
    """A Windows build's output directory, as build.sh --target-os win leaves
    it: what WINDOWS_MADE names, Microsoft's ten files that gn gen copies,
    toolchain.ninja with the installer's archive step and the runtime
    dependencies it names, and build.sh's record; with the stand-in
    installer list committed in the checkout."""

    def __init__(self, root, out="out/xrio-win-release"):
        super().__init__(root, out)

    def build(self):
        self.write(self.src / "chrome/installer/mini_installer/chrome.release", RELEASE_LIST.encode())
        self.dxc = "third_party/dawn/third_party/directx-shader-compiler"
        self.dxc_source = f"{self.dxc}/src/compiler.cpp"
        terms = b"the fixture compiler license text\n"
        self.write(self.src / self.dxc_source, b"int compiler;\n")
        self.write(self.src / self.dxc / "LICENSE", terms)
        self.write(self.src / self.dxc / "README.chromium",
                   b"Name: DirectX Shader Compiler\nLicense: MIT\nLicense File: LICENSE\nShipped: yes\n")
        self.git("add", "--", self.dxc)
        self.commit(record=False)
        declaration = {"component": "DirectX Shader Compiler", "license": "MIT",
                       "evidence": sha256(b"MIT\0" + terms), "path": "dxcompiler.dll"}
        reviewed = {"platform": "win-x64", "findings": [], "declarations": [declaration]}
        self.write(self.repo / "browser/license-inventory/win-x64.json", json.dumps(reviewed).encode())
        for name in WINDOWS_MADE | set(MICROSOFT_TEN) | set(START_TILE):
            self.write(self.out / name, f"MZ {name}".encode())
        for name, data in {"args.gn": b'target_os = "win"\nis_component_build = true\n', "build.ninja": b"rule gn"}.items():
            self.write(self.out / name, data)
        self.write_step(ARCHIVE_OPTIONS)
        self.write_windows_deps(WINDOWS_MADE)

    def write_step(self, options, times=1):
        """Writes toolchain.ninja with the installer's archive step, given
        OPTIONS, TIMES times, among other steps, then the record, as gn gen
        and the build after it would."""
        step = (
            "rule __chrome_installer_mini_installer_mini_installer_archive__rule\n"
            "  command = ../../third_party/cpython3/host/bin/python3 ../../chrome/tools/build/win/create_installer_archive.py"
            " --build_dir . --input_file ../../chrome/installer/mini_installer/chrome.release --target_arch=x64"
            f" --output_dir . --chrome_runtime_deps gen/chrome_component.runtime_deps {options}"
            " --depfile gen/chrome/installer/mini_installer/archive.d\n"
            "  description = ACTION //chrome/installer/mini_installer:mini_installer_archive\n"
        )
        other = (
            "rule __chrome_updater_win_installer_installer_archive__rule\n"
            "  command = ../../third_party/cpython3/host/bin/python3 ../../chrome/updater/win/installer/create_installer_archive.py"
            " --build_dir . --output_name=updater\n"
        )
        self.write(self.out / "toolchain.ninja", (other + step * times + "build chrome.7z: phony\n").encode())
        self.record()

    def write_windows_deps(self, names):
        """Writes the runtime dependencies gn gen writes for chrome, naming
        NAMES as gn does, and files of the source tree, then the record."""
        lines = [f"./{name}" if name.endswith((".exe", ".dll", ".pdb")) else name for name in sorted(names)]
        lines += ["../../chrome/VERSION", "gen/third_party/devtools-frontend/src/front_end/Tests.js"]
        self.write(self.out / "gen/chrome_component.runtime_deps", ("\n".join(lines) + "\n").encode())
        self.record()

    def write_list(self, extra):
        """Commits the stand-in installer list with the lines EXTRA added to
        its first section, then writes the record, as a build of it would."""
        Fixture.write(
            self.src / "chrome/installer/mini_installer/chrome.release",
            RELEASE_LIST.replace("[HIDPI]", "".join(f"{line}\n" for line in extra) + "\n[HIDPI]").encode(),
        )
        self.commit()

    def inputs(self, variant="release"):
        return self.browser_inputs(variant, "win")

    def record(self, variant="release"):
        text = self.record_head(variant) + (
            f"target_os win\nsource {self.source()}\n"
            f"chrome {sha256((self.out / 'chrome.exe').read_bytes())}\n"
            f"chrome_dll {sha256((self.out / 'chrome.dll').read_bytes())}\n"
        )
        self.write(self.out / "XRIO_CHROME_BUILD.txt", (text + self.license_record()).encode())
        self.write_capture("win", [self.dxc_source], self.targets(), inputs={"dxcompiler.dll": [f"../../{self.dxc_source}"]})

    def targets(self):
        """Output paths in the stand-in's Ninja graph."""
        return {path.relative_to(self.out).as_posix() for path in self.out.rglob("*") if path.is_file()}


class WindowsPackTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.root = Path(self.folder.name)
        self.fixture = WindowsFixture(self.root)
        first_on_path(self, self.fixture.tools)

    def list_paths(self):
        """What `pack.py --list` prints of the fixture's build, its status,
        and what it prints as its error."""
        printed, error = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(printed), contextlib.redirect_stderr(error):
            status = pack.main(["--list", str(self.fixture.src), str(self.fixture.out)])
        return printed.getvalue().splitlines(), status, error.getvalue()

    def test_the_list_is_chromiums_installer_list_less_what_the_packer_names_with_the_library_and_build_file(self):
        self.assertEqual(set(pack.LEFT_OUT_ON_WINDOWS), {"d3dcompiler_47.dll", "Logo.png", "SmallLogo.png"})
        self.assertEqual(set(files_of(self.fixture.pack())), WINDOWS_EXPECTED | ARCHIVE_LICENSES)

    def test_packs_an_asan_build_with_llvms_asan_runtime(self):
        self.fixture.write(self.fixture.out / pack.ASAN_RUNTIME, b"the runtime")
        self.fixture.write_windows_deps(WINDOWS_MADE | {pack.ASAN_RUNTIME})
        self.fixture.record(variant="asan")
        archive = self.fixture.pack(variant="asan")
        self.assertEqual(set(files_of(archive)), WINDOWS_EXPECTED | ARCHIVE_LICENSES | {pack.ASAN_RUNTIME})
        self.assertEqual(self.fixture.said(archive)["variant"], "asan")

    def test_refuses_an_asan_build_whose_runtime_its_dependencies_name_but_it_lacks(self):
        self.fixture.write_windows_deps(WINDOWS_MADE | {pack.ASAN_RUNTIME})
        self.fixture.record(variant="asan")
        with self.assertRaisesRegex(pack.PackError, f"has no {pack.ASAN_RUNTIME}, which chrome's runtime dependencies name"):
            self.fixture.pack(variant="asan")

    def test_release_pack_requires_the_windows_capture(self):
        (self.fixture.out / "xrio-source-manifest.json").unlink()
        with self.assertRaisesRegex(pack.PackError, "xrio-source-manifest.json"):
            self.fixture.pack()

    def test_release_pack_checks_a_copied_sdk_asset_even_with_a_ninja_target(self):
        asset = "dxil.dll"
        self.fixture.rebuilt(asset, b"MZ SDK copy")
        self.fixture.write_list([f"{asset}: %(VersionDir)s\\"])
        self.fixture.write_windows_deps(WINDOWS_MADE | {asset})
        tools = {"Windows toolchain": {"files": {f"SDK/bin/{asset}": sha256(b"MZ SDK copy")}}}
        for contents in (b"MZ SDK copy", b"MZ transformed SDK bytes"):
            with self.subTest(contents=contents):
                self.fixture.rebuilt(asset, contents)
                self.fixture.write_capture("win", [self.fixture.dxc_source], self.fixture.targets(), tools, {
                    asset: ["../../SDK/bin/dxil.dll"], "dxcompiler.dll": [f"../../{self.fixture.dxc_source}"],
                })
                with self.assertRaisesRegex(pack.PackError, r"Copied toolchain asset.*SDK/bin/dxil.dll"):
                    self.fixture.pack()

    def test_release_pack_ignores_sdk_dlls_beyond_a_linked_executable(self):
        asset = "Windows Kits/10/Redist/D3D/x64/d3dcompiler_47.dll"
        linked = "initialexe/chrome.exe"
        sdk_copy = "d3dcompiler_47.dll"
        rules = dict.fromkeys(self.fixture.targets(), "target") | {linked: "link", sdk_copy: "copy"}
        tools = {"Windows toolchain": {"files": {asset: sha256(b"MZ SDK copy")}}}
        graph = {
            "chrome.exe": [linked], linked: [sdk_copy], sdk_copy: [f"../../SDK/{asset}"],
            "dxcompiler.dll": [f"../../{self.fixture.dxc_source}"],
        }
        self.fixture.write_capture("win", [self.fixture.dxc_source], rules, tools, graph)
        self.assertEqual(set(files_of(self.fixture.pack())), WINDOWS_EXPECTED | ARCHIVE_LICENSES)

    def test_release_pack_checks_the_packed_bytes_of_an_sdk_dll(self):
        asset = "Windows Kits/10/Redist/D3D/x64/d3dcompiler_47.dll"
        name = "sdk_copy.dll"
        contents = b"MZ SDK copy"
        self.fixture.rebuilt(name, contents)
        self.fixture.write_list([f"{name}: %(VersionDir)s\\"])
        self.fixture.write_windows_deps(WINDOWS_MADE | {name})
        rules = dict.fromkeys(self.fixture.targets(), "target") | {name: "solink"}
        tools = {"Windows toolchain": {"files": {asset: sha256(contents)}}}
        self.fixture.write_capture("win", [self.fixture.dxc_source], rules, tools, {
            "dxcompiler.dll": [f"../../{self.fixture.dxc_source}"],
        })
        with self.assertRaisesRegex(pack.PackError, r"Copied toolchain asset.*d3dcompiler_47\.dll"):
            self.fixture.pack()

    def test_release_pack_requires_a_matching_dxc_link_and_reviewed_declaration(self):
        reviewed = self.fixture.repo / "browser/license-inventory/win-x64.json"
        inventory = json.loads(reviewed.read_text())
        inventory["declarations"] = []
        reviewed.write_text(json.dumps(inventory))
        with self.assertRaisesRegex(pack.PackError, "packed component license declarations changed"):
            self.fixture.pack()
        self.fixture.write_capture("win", [self.fixture.dxc_source], self.fixture.targets(),
                                   inputs={"dxcompiler.dll": ["../../unrelated/implementation.cpp"]})
        with self.assertRaisesRegex(pack.PackError, "no captured DirectX Shader Compiler source"):
            self.fixture.pack()

    def extract_windows_source_tools(self):
        """Extract the tools and Git-backed inputs of the original Windows build."""
        files = self.fixture.repo / "browser/source-archive-files.txt"
        files.write_text("".join(f"{name}\n" for name in files.read_text().splitlines()
                                 if (self.fixture.repo / name).is_file()))
        manifest_path = self.fixture.out / "xrio-source-manifest.json"
        manifest = json.loads(manifest_path.read_text())
        manifest["copied"] = {}
        manifest["buildTools"] = {
            path.relative_to(self.fixture.repo).as_posix(): {
                "sha256": sha256(path.read_bytes()),
                "mode": 0o755 if path.stat().st_mode & 0o111 else 0o644,
            }
            for path in self.fixture.repo.rglob("*") if path.is_file() and not {"license-inventory", "__pycache__"}.intersection(path.parts)
        }
        manifest_path.write_text(json.dumps(manifest))
        source = self.root / "source.tar.xz"
        result = subprocess.run([
            sys.executable, "-B", str(TOOL.with_name("source-archive.py")), "pack", str(source),
            str(self.fixture.src), "--build", str(self.fixture.out), "--build-tools", str(self.fixture.repo),
        ], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        extracted = self.root / "source"
        with tarfile.open(source, "r:xz") as archive:
            self.assertIn(b"--target-os win --source-manifest", archive.extractfile("REBUILDING.md").read())
            archive.extractall(extracted)
        return extracted

    def test_packs_the_windows_fixture_with_the_extracted_corresponding_source_tools(self):
        extracted = self.extract_windows_source_tools()
        rebuilt = self.root / "rebuilt.tar.xz"
        result = subprocess.run([
            sys.executable, "-B", str(extracted / "browser/tools/pack.py"), str(self.fixture.src),
            str(extracted), str(self.fixture.out), str(rebuilt),
        ], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(set(files_of(rebuilt)), WINDOWS_EXPECTED | ARCHIVE_LICENSES)

    def test_rebuilt_windows_archive_records_only_the_explicit_builder_profile(self):
        extracted = self.extract_windows_source_tools()
        src = self.fixture.src
        out = src / "out/rebuilt"
        shutil.copytree(self.fixture.out, out, ignore=shutil.ignore_patterns("xrio-source-manifest.json"))
        profile = "out/pgoinstr/profile.profdata"
        args = out / "args.gn"
        args.write_text(args.read_text() + f'chrome_pgo_phase = 2\npgo_data_path = "//{profile}"\n')
        self.fixture.write(src / profile, b"the builder's trained profile")
        release_args = extracted / "browser/args/release.gn"
        release_args.write_text(release_args.read_text() +
                                f'\npgo_data_path = "//{profile}"\nv8_enable_builtins_optimization = false\n')
        inputs = self.fixture.repo / "infra/ci-runner/browser-inputs.sh"
        identity = subprocess.check_output(["bash", str(inputs), str(extracted), "release", "win"], text=True)
        record = out / "XRIO_CHROME_BUILD.txt"
        record.write_text(re.sub(r"(?m)^inputs .*$", "inputs " + identity.strip(), record.read_text()))
        for name in ("build/ciopfs", "build/toolchain/win/rc/linux64/rc"):
            self.fixture.write(src / name, b"fixture tool")
            self.fixture.write(src / (name + ".sha1"), b"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee\n")
        toolchain = self.root / "windows-sdk"
        (toolchain / "VC/Tools/MSVC/14.51").mkdir(parents=True)
        (toolchain / "Include/10.0.28000.0").mkdir(parents=True)
        self.fixture.write(src / "build/win_toolchain.json", json.dumps({
            "path": str(toolchain), "win_sdk": str(toolchain), "version": "2022",
        }).encode())
        siso = src / "third_party/siso/cipd/siso"
        graph_queries = siso.read_text()
        siso.write_text(graph_queries.replace("else:\n    sys.exit(1)", f"""
elif sys.argv[2] == "commands":
    print("clang -fprofile-use=../../{profile}")
elif sys.argv[1:3] == ["fs", "export"]:
    print('{{"entries":[]}}')
elif sys.argv[1] == "version":
    print("siso fixture")
else:
    sys.exit(1)
""").replace('for target in sys.argv[5:]:', 'for target in sys.argv[5:]:\n        if target == "chrome": target = "dxcompiler.dll"'))
        self.fixture.write(out / "build.ninja.d", b"build.ninja.stamp: ../../chrome/installer/mini_installer/chrome.release\n")
        self.fixture.write(out / ".siso_filegroups", b'{"filegroups":{}}')
        source_tool = [sys.executable, "-B", str(extracted / "browser/tools/source-archive.py")]
        prepared = subprocess.run([*source_tool, "prepare", str(src), str(out)], capture_output=True, text=True)
        self.assertEqual(prepared.returncode, 0, prepared.stderr)
        result = subprocess.run([*source_tool, "record", str(src), str(out), str(record), "win", "chrome"],
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        manifest = json.loads((out / "xrio-source-manifest.json").read_text())
        self.assertEqual(manifest["builderProfiles"], {profile: sha256((src / profile).read_bytes())})
        self.assertNotIn(profile, manifest["files"])
        self.assertEqual(manifest["profiles"], {})
        rebuilt = self.root / "rebuilt.tar.xz"
        result = subprocess.run([sys.executable, "-B", str(extracted / "browser/tools/pack.py"), str(src),
                                 str(extracted), str(out), str(rebuilt)], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(set(files_of(rebuilt)), WINDOWS_EXPECTED | ARCHIVE_LICENSES)

    def test_leaves_out_the_start_tiles_images_by_name_though_the_build_writes_them(self):
        packed = set(files_of(self.fixture.pack()))
        named = pack.made_of((self.fixture.out / "gen/chrome_component.runtime_deps").read_text().splitlines())
        for name in START_TILE:
            with self.subTest(name=name):
                self.assertTrue((self.fixture.out / name).is_file())
                self.assertNotIn(name, named)
                self.assertNotIn(name, packed)
        # By their names alone: the function both lists pass refuses them
        # without those names.
        self.assertEqual(pack.taken_of_list(START_TILE, set(), pack.LEFT_OUT_ON_WINDOWS), [])
        left_out = {name: why for name, why in pack.LEFT_OUT_ON_WINDOWS.items() if name not in START_TILE}
        with self.assertRaises(pack.PackError) as refused:
            pack.taken_of_list(START_TILE, set(), left_out)
        self.assertIn(refusal_of(START_TILE), str(refused.exception))

    def test_packs_the_same_files_without_the_start_tiles_images_it_leaves_out(self):
        # A build that wrote neither image, nor named it: the archive goes
        # without both either way.
        for name in START_TILE:
            (self.fixture.out / name).unlink()
        self.assertEqual(set(files_of(self.fixture.pack())), WINDOWS_EXPECTED | ARCHIVE_LICENSES)
        printed, status, _ = self.list_paths()
        self.assertEqual(status, 0)
        self.assertEqual(printed, sorted((WINDOWS_EXPECTED - {"personas/desktop-a.json", "personas/laptop-b.json", "xrio-build.json"}) | BUILT_LICENSES))

    def test_refuses_by_name_a_listed_name_that_matches_nothing_unless_named_as_made_by_no_windows_build(self):
        self.assertEqual(set(pack.NOT_MADE_ON_WINDOWS), set(NOT_MADE_ON_WINDOWS))
        # chrome_child.dll, which the stand-in list names in GENERAL as
        # Chromium's does, and the wildcard Extensions\*.*, match nothing, and
        # refuse nothing: the fixture packs.
        named = pack.made_of((self.fixture.out / "gen/chrome_component.runtime_deps").read_text().splitlines())
        self.assertFalse((self.fixture.out / "chrome_child.dll").exists())
        self.assertNotIn("chrome_child.dll", named)
        self.assertFalse((self.fixture.out / "Extensions").exists())
        self.fixture.pack("as-built.tar.xz")
        # A name of GENERAL, of a section the build's settings take, and one
        # no build of the stand-in makes that the packer does not name, each
        # in neither the folder nor the dependencies.
        for name in ("icudtl.dat", "ffmpeg.dll"):
            (self.fixture.out / name).unlink()
        self.fixture.write_windows_deps(WINDOWS_MADE - {"icudtl.dat", "ffmpeg.dll"})
        self.fixture.write_list(["chrome_wer.dll: %(VersionDir)s\\"])
        refusal = (
            "names files that are neither in {} nor named by chrome's runtime dependencies: "
            "['chrome_wer.dll in GENERAL', 'ffmpeg.dll in FFMPEG', 'icudtl.dat in GENERAL']"
        ).format(self.fixture.out)
        with self.assertRaises(pack.PackError) as refused:
            self.fixture.pack()
        self.assertIn(refusal, str(refused.exception))
        printed, status, error = self.list_paths()
        self.assertEqual((printed, status), ([], 1))
        self.assertIn(refusal, error)

    def test_a_packed_windows_archive_holds_none_of_microsofts_ten_files(self):
        self.assertEqual(set(pack.MICROSOFT_FILES), set(MICROSOFT_TEN))
        packed = {PurePosixPath(name).name.lower() for name in files_of(self.fixture.pack())}
        for name in MICROSOFT_TEN:
            with self.subTest(name=name):
                self.assertTrue((self.fixture.out / name).exists())
                self.assertNotIn(name, packed)

    def test_refuses_an_archive_that_would_hold_any_of_microsofts_ten_files_by_name(self):
        # The nine the list does not name, named in it as a list could name
        # them, and the shader compiler in a folder the list takes whole,
        # where no departure leaves it out: the refusal names each.
        named = [name for name in MICROSOFT_TEN if name != "d3dcompiler_47.dll"]
        Fixture.write(self.fixture.out / "Extensions/d3dcompiler_47.dll", b"MZ copied")
        self.fixture.write_list([f"{name}: %(VersionDir)s\\" for name in named])
        self.fixture.write_windows_deps(WINDOWS_MADE | set(MICROSOFT_TEN) | {"Extensions/d3dcompiler_47.dll"})
        expected = f"the build's list takes files of Microsoft's toolchain: {sorted(named + ['Extensions/d3dcompiler_47.dll'])}"
        # Refused before any file is copied, so not even the scratch folder
        # beside the archive is made; and --list prints none of them.
        before = set(self.root.iterdir())
        with self.assertRaises(pack.PackError) as refused:
            self.fixture.pack()
        self.assertEqual(str(refused.exception), expected)
        self.assertEqual(set(self.root.iterdir()), before)
        printed, status, error = self.list_paths()
        self.assertEqual((printed, status, error), ([], 1, f"pack.py: {expected}\n"))

    def test_refuses_one_of_microsofts_files_by_its_name_in_any_case(self):
        (self.fixture.out / "dbghelp.dll").unlink()
        Fixture.write(self.fixture.out / "DbgHelp.dll", b"MZ copied")
        self.fixture.write_list(["dbghelp.dll: %(VersionDir)s\\"])
        self.fixture.write_windows_deps(WINDOWS_MADE - {"dbghelp.dll"} | {"DbgHelp.dll"})
        with self.assertRaisesRegex(pack.PackError, r"takes files of Microsoft's toolchain: \['DbgHelp.dll'\]"):
            self.fixture.pack()

    def test_takes_the_sections_the_archive_step_is_given(self):
        self.fixture.write_step(ARCHIVE_OPTIONS.replace(" --use_static_angle=True", "") + " --include_snapshotblob=1")
        files = set(files_of(self.fixture.pack("other-options.tar.xz")))
        self.assertEqual(files - WINDOWS_EXPECTED - ARCHIVE_LICENSES, {"libEGL.dll", "libGLESv2.dll", "snapshot_blob.bin"})
        self.fixture.write_step(ARCHIVE_OPTIONS.replace(" --enable_hidpi=1", "").replace(" --include_dxc=1", ""))
        files = set(files_of(self.fixture.pack("fewer-sections.tar.xz")))
        self.assertEqual(WINDOWS_EXPECTED - files, {"chrome_200_percent.pak", "dxcompiler.dll"})

    def test_refuses_by_name_a_listed_file_the_runtime_dependencies_do_not_name(self):
        # One the list names alone, and one a wildcard of it matches, as an
        # earlier build leaves them, or as a later Chromium's would be whose
        # dependencies stop naming a file the list still names.
        unnamed = ["ffmpeg.dll", "locales/fr.pak"]
        self.fixture.write_windows_deps(WINDOWS_MADE - set(unnamed))
        # Refused before any file is copied, so not even the scratch folder
        # beside the archive is made; and --list prints none of them.
        before = set(self.root.iterdir())
        with self.assertRaises(pack.PackError) as refused:
            self.fixture.pack()
        self.assertIn(refusal_of(unnamed), str(refused.exception))
        self.assertEqual(set(self.root.iterdir()), before)
        printed, status, error = self.list_paths()
        self.assertEqual((printed, status), ([], 1))
        self.assertIn(refusal_of(unnamed), error)

    def test_names_the_inputs_of_a_windows_build_and_gives_binaries_their_mode(self):
        archive = self.fixture.pack()
        said = self.fixture.said(archive)
        self.assertEqual((said["variant"], said["inputs"]), ("release", self.fixture.inputs()))
        self.assertNotEqual(said["inputs"], self.fixture.browser_inputs("release"))
        for name, member in files_of(archive).items():
            with self.subTest(name=name):
                self.assertEqual(member.mode, 0o755 if name.endswith((".exe", ".dll")) else 0o644)

    def test_refuses_a_chrome_exe_or_chrome_dll_other_than_the_recorded_one(self):
        for name in ("chrome.exe", "chrome.dll"):
            with self.subTest(name=name):
                self.fixture.record()
                Fixture.write(self.fixture.out / name, b"MZ another build")
                os.utime(self.fixture.out / name, (1_000_000_000, 1_000_000_000))
                with self.assertRaisesRegex(pack.PackError, f"{name} is not the one build.sh recorded"):
                    self.fixture.pack(f"{name}.tar.xz")

    def test_refuses_a_record_without_chrome_dll_or_of_another_system(self):
        record = self.fixture.out / "XRIO_CHROME_BUILD.txt"
        text = record.read_text()
        for changed, refusal in (
            ("\n".join(line for line in text.splitlines() if not line.startswith("chrome_dll ")) + "\n", "names no chrome.dll"),
            (text.replace("target_os win", "target_os mac"), "names the target system mac"),
        ):
            with self.subTest(refusal=refusal):
                record.write_text(changed)
                with self.assertRaisesRegex(pack.PackError, refusal):
                    self.fixture.pack()

    def test_refuses_a_file_the_list_and_the_runtime_dependencies_name_that_the_folder_lacks(self):
        # One the list names alone, and one a wildcard of it matches.
        for name in ("ffmpeg.dll", "locales/fr.pak"):
            with self.subTest(name=name):
                data = (self.fixture.out / name).read_bytes()
                (self.fixture.out / name).unlink()
                try:
                    with self.assertRaisesRegex(pack.PackError, f"has no {name}, which this build makes"):
                        self.fixture.pack()
                    printed, status, error = self.list_paths()
                    self.assertEqual((printed, status), ([], 1))
                    self.assertIn(f"has no {name}, which this build makes", error)
                finally:
                    Fixture.write(self.fixture.out / name, data)
                    os.utime(self.fixture.out / name, (1_000_000_000, 1_000_000_000))

    def test_refuses_a_build_without_chrome_dll_or_the_english_locale(self):
        # chrome.dll, a name of the list, is refused as one that matches
        # nothing; the English locale, which a wildcard of it matches, as
        # required.
        for name, refusal in (
            ("chrome.dll", "nor named by chrome's runtime dependencies: \\['chrome.dll in GENERAL'\\]"),
            ("locales/en-US.pak", "locales/en-US.pak, which Chromium's installer list names, is not a file this build makes"),
        ):
            with self.subTest(name=name):
                # The record still names chrome.dll's checksum, as one written
                # before the file went would.
                self.fixture.write_windows_deps(WINDOWS_MADE - {name})
                path = self.fixture.out / name
                data = path.read_bytes()
                path.unlink()
                try:
                    with self.assertRaisesRegex(pack.PackError, refusal):
                        self.fixture.pack()
                finally:
                    Fixture.write(path, data)
                    os.utime(path, (1_000_000_000, 1_000_000_000))

    def test_refuses_a_graph_or_runtime_dependencies_generated_again_after_its_build(self):
        for name in ("toolchain.ninja", "gen/chrome_component.runtime_deps"):
            with self.subTest(name=name):
                graph = self.fixture.out / name
                generated = graph.stat().st_mtime_ns
                os.utime(graph, ns=(4_000_000_000 * 10**9, 4_000_000_000 * 10**9))
                try:
                    with self.assertRaisesRegex(pack.PackError, f"{name} is newer than the build's record"):
                        self.fixture.pack()
                finally:
                    os.utime(graph, ns=(generated, generated))

    def test_refuses_a_generated_file_written_again_while_it_is_read(self):
        # Each file gn gen writes that the packer reads is a pipe, as old as
        # the record when the packer opens it, through which this test's
        # thread writes, half a second after the open, the file with one
        # file fewer to pack, as gn gen writing it again would: so the time
        # read from the file opened once it is read is the write's, and the
        # time read before the read is not.
        for name, line in (("toolchain.ninja", " --include_dxc=1"), ("gen/chrome_component.runtime_deps", "./ffmpeg.dll\n")):
            with self.subTest(name=name):
                generated = self.fixture.out / name
                written = generated.read_text()
                self.assertIn(line, written)
                generated.unlink()
                os.mkfifo(generated)
                try:
                    for listing in (True, False):
                        with self.subTest(listing=listing):
                            os.utime(generated, (1_000_000_000, 1_000_000_000))
                            writer = write_once_opened(generated, written.replace(line, ""), pause=0.5)
                            refusal = f"{name} is newer than the build's record: build again, and pack once it has ended"
                            try:
                                if listing:
                                    printed, status, error = self.list_paths()
                                    self.assertEqual((printed, status), ([], 1))
                                    self.assertIn(refusal, error)
                                else:
                                    with self.assertRaisesRegex(pack.PackError, refusal):
                                        self.fixture.pack()
                            finally:
                                writer.join(70)
                finally:
                    generated.unlink()
                    Fixture.write(generated, written.encode())
                    os.utime(generated, (1_000_000_000, 1_000_000_000))

    def test_refuses_a_toolchain_ninja_that_runs_the_archive_step_other_than_once(self):
        for times in (0, 2):
            with self.subTest(times=times):
                self.fixture.write_step(ARCHIVE_OPTIONS, times)
                self.fixture.record()
                with self.assertRaisesRegex(pack.PackError, f"runs Chromium's installer archive step {times} times, not once"):
                    self.fixture.pack()

    def test_reads_the_installer_list_as_the_build_compiled_it_though_the_checkout_moved_since(self):
        # A commit after the build whose list no longer names ffmpeg.dll,
        # which the build's runtime dependencies still name.
        release = self.fixture.src / "chrome/installer/mini_installer/chrome.release"
        moved = RELEASE_LIST.replace("ffmpeg.dll: %(VersionDir)s\\\n", "")
        self.assertNotEqual(moved, RELEASE_LIST)
        Fixture.write(release, moved.encode())
        self.fixture.commit(record=False)
        printed, status, error = self.list_paths()
        self.assertEqual((status, error), (0, ""))
        self.assertIn("ffmpeg.dll", printed)
        self.assertEqual(set(files_of(self.fixture.pack())), WINDOWS_EXPECTED | ARCHIVE_LICENSES)

    def test_lists_what_it_takes_from_a_windows_build_by_its_paths_there(self):
        printed, status, _ = self.list_paths()
        self.assertEqual(status, 0)
        self.assertEqual(printed, sorted((WINDOWS_EXPECTED - {"personas/desktop-a.json", "personas/laptop-b.json", "xrio-build.json"}) | BUILT_LICENSES))

    def test_reports_chrome_exe_as_it_was_built(self):
        printed = io.StringIO()
        archive = self.root / "browser.tar.xz"
        with contextlib.redirect_stdout(printed):
            status = pack.main([str(self.fixture.src), str(self.fixture.repo), str(self.fixture.out), str(archive)])
        self.assertEqual(status, 0)
        built = (self.fixture.out / "chrome.exe").stat().st_size
        self.assertIn(f"chrome.exe: {built} bytes as built, {built} in the archive", printed.getvalue())


# What a stand-in Windows build makes for its native tests, by its path in
# the output directory, and how its runtime dependencies name it: two
# binaries, their symbols, resources, two folders and three of Microsoft's
# files, one of them in a case of its own.
TESTS_MADE = {
    "content_unittests.exe": "./content_unittests.exe",
    "content_unittests.exe.pdb": "./content_unittests.exe.pdb",
    "other_unittests.exe": "./other_unittests.exe",
    "content_shell.pak": "content_shell.pak",
    "vk_swiftshader_icd.json": "vk_swiftshader_icd.json",
    "gen/data/a.js": "gen/data/",
    "gen/data/deep/b.js": "gen/data/",
    "gen/data/deep/b.js.pdb": "gen/data/",
    "test_fonts/Ahem.ttf": "test_fonts/",
    "DbgHelp.dll": "./DbgHelp.dll",
    "d3dcompiler_47.dll": "d3dcompiler_47.dll",
    "msdia140.dll": "./msdia140.dll",
}
# What the stand-in checkout's history holds of the source tree, with modes:
# a link to a file and one to a folder, both inside a folder the binaries
# name, as content/test/data's file chooser cases have them, which the bundle
# goes without.
TESTS_SOURCE = {
    "content/test/data/page.html": ("100644", b"<p>page</p>"),
    "content/test/data/run.py": ("100755", b"#!/usr/bin/env python3\n"),
    "content/test/data/file_chooser/linked_text_file.txt": ("100644", b"linked"),
    "content/test/data/file_chooser/linked_dir/inside.txt": ("100644", b"inside"),
    "content/test/data/file_chooser/dir_with_symlink/symlink": ("120000", b"../linked_text_file.txt"),
    "content/test/data/file_chooser/dir_with_dir_symlink/symlink": ("120000", b"../linked_dir/"),
    "testing/test_env.py": ("100644", b"# test env\n"),
}
# Google's internal plugin tests, which the history holds as a repository of
# their own below a folder the binaries name.
PLUGIN = "content/test/data/plugin"
# The source tree's paths the binaries name: a folder, a file, the tests'
# locations, which a hook of Chromium's DEPS writes and history does not hold,
# and three of LLVM's, which an ASan build's tests name and DEPS downloads.
LLVM_DEPS = [
    "third_party/llvm-build/Release+Asserts/bin/llvm-symbolizer",
    "third_party/llvm-build/Release+Asserts/bin/llvm-symbolizer.exe",
    "third_party/llvm-build/Release+Asserts/lib/clang/24/lib/windows/clang_rt.asan_dynamic-x86_64.dll",
]
TESTS_SOURCE_DEPS = ["../../content/test/data/", "../../testing/test_env.py", "../../testing/location_tags.json",
                     *(f"../../{name}" for name in LLVM_DEPS)]
TESTS_FOLDER = "out/xrio-win-release"
# What the bundle holds: the binaries and what their dependencies name, less
# the symbols and Microsoft's files, with the source tree's files, its links
# and the plugin tests not among them, and its own file.
TESTS_EXPECTED = {
    *(f"{TESTS_FOLDER}/{name}" for name in (
        "content_unittests.exe", "other_unittests.exe", "content_shell.pak", "vk_swiftshader_icd.json",
        "gen/data/a.js", "gen/data/deep/b.js", "test_fonts/Ahem.ttf",
    )),
    *(name for name, (mode, _) in TESTS_SOURCE.items() if mode != "120000"),
    "xrio-tests.json",
}
TESTS_LEFT_OUT = {
    "content_unittests.exe.pdb": "symbols", "gen/data/deep/b.js.pdb": "symbols",
    "DbgHelp.dll": "Microsoft's", "d3dcompiler_47.dll": "Microsoft's", "msdia140.dll": "Microsoft's",
    PLUGIN: "source", "testing/location_tags.json": "source", **{name: "source" for name in LLVM_DEPS},
    **{name: "link" for name, (mode, _) in TESTS_SOURCE.items() if mode == "120000"},
}


class WindowsTestsFixture(WindowsFixture):
    """A Windows build's output directory with its native tests, as build.sh
    --target-os win leaves it: what TESTS_MADE names, the runtime
    dependencies gn gen writes for each binary, naming those and the source
    tree's files, and build.sh's record of the binaries; with TESTS_SOURCE
    committed in the checkout, and its plugin tests as a repository of their
    own, which no checkout holds."""

    def build(self):
        super().build()
        for name, (mode, data) in TESTS_SOURCE.items():
            object_name = self.git_given(data, "hash-object", "-w", "--stdin")
            self.git("update-index", "--add", "--cacheinfo", f"{mode},{object_name},{name}")
        self.git("update-index", "--add", "--cacheinfo", f"160000,{'1' * 40},{PLUGIN}")
        self.git("commit", "-q", "-m", "The source tree's test data")
        for name in TESTS_MADE:
            self.write(self.out / name, f"MZ {name}".encode())
        self.write(self.out / "unnamed.dll", b"MZ a file no dependency names")
        # The folder Microsoft's toolchain is kept in: every file of
        # Microsoft's the build copied into the output directory, under the
        # toolchain's own folders, a text file of the debugger's, and an
        # empty file.
        self.toolchain = self.root / "toolchain"
        for path in self.out.iterdir():
            if path.name.lower() in MICROSOFT_TEN:
                self.write(self.toolchain / "vc/redist/x64" / path.name, path.read_bytes())
        self.write(self.toolchain / "windows kits/10/debuggers/x64/triage/pooltag.txt", b"pool tags of the debugger")
        self.write(self.toolchain / "empty.txt", b"")
        self.write_tests_deps()

    def git_given(self, given, *arguments):
        """What git ARGUMENTS prints in src, given GIVEN on its input."""
        environment = dict(os.environ, GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1")
        return subprocess.run(["git", *arguments], cwd=self.src, env=environment, input=given, check=True,
                              capture_output=True).stdout.decode().strip()

    def write_tests_deps(self, content=None, other=None):
        """Writes each binary's runtime dependencies as gn gen does, those
        given or the fixture's own, then the records."""
        if content is None:
            content = sorted(set(TESTS_MADE.values()) - {"./other_unittests.exe"}) + TESTS_SOURCE_DEPS
        if other is None:
            other = ["./other_unittests.exe", "content_shell.pak", "../../testing/test_env.py"]
        for binary, lines in (("content_unittests", content), ("other_unittests", other)):
            self.write(self.out / f"{binary}.runtime_deps", ("\n".join(lines) + "\n").encode())
        self.record()

    def record(self, variant="release"):
        super().record(variant)
        if not (self.out / "content_unittests.exe").exists():
            return
        head = f"target_os win\nsource {self.source()}\ntoolchain {self.toolchain}\n"
        text = self.record_head(variant) + head + "".join(
            f"{binary} {sha256((self.out / f'{binary}.exe').read_bytes())}\n"
            for binary in ("content_unittests", "other_unittests")
        )
        self.write(self.out / "XRIO_NATIVE_TESTS_BUILD.txt", text.encode())

    def pack_tests(self, name="tests.tar.xz", variant="release"):
        bundle = self.root / name
        sizes, left = pack.pack_tests(self.src, self.repo, self.out, bundle, variant)
        return bundle, sizes, left


def portable_executable(signed, wide=True, directories=16):
    """A small PE file, PE32+ when WIDE and PE32 otherwise, whose header gives
    DIRECTORIES data directories, with a certificate table when SIGNED, as
    an Authenticode signature gives one."""
    at = 64
    dos = b"MZ" + bytes(0x3C - 2) + struct.pack("<I", at)
    start = 112 if wide else 96
    optional = bytearray(start + 8 * directories)
    struct.pack_into("<H", optional, 0, 0x20B if wide else 0x10B)
    struct.pack_into("<I", optional, start - 4, directories)
    if signed and directories > 4:
        struct.pack_into("<II", optional, start + 8 * 4, 1024, 512)
    return dos + b"PE\0\0" + bytes(20) + bytes(optional) + bytes(512)


class WindowsTestsPackTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.root = Path(self.folder.name)
        self.fixture = WindowsTestsFixture(self.root)
        first_on_path(self, self.fixture.tools)

    def refused(self, pattern):
        """Asserts that packing the tests is refused, PATTERN its reason,
        before anything is written beside the bundle."""
        before = set(self.root.iterdir())
        with self.assertRaisesRegex(pack.PackError, pattern):
            self.fixture.pack_tests()
        self.assertEqual(set(self.root.iterdir()), before)

    def test_holds_the_binaries_and_what_they_need_less_symbols_and_microsofts_files_laid_out_as_the_checkout(self):
        bundle, sizes, left = self.fixture.pack_tests()
        self.assertEqual(set(files_of(bundle)), TESTS_EXPECTED)
        self.assertEqual(set(sizes), TESTS_EXPECTED)
        self.assertEqual(links_of(bundle), {})
        self.assertEqual(set(left), set(TESTS_LEFT_OUT))
        for name, kind in TESTS_LEFT_OUT.items():
            with self.subTest(name=name):
                if kind == "source":
                    self.assertEqual(left[name], pack.NOT_IN_SOURCE_HISTORY[name])
                elif kind == "link":
                    self.assertEqual(left[name], pack.SOURCE_LINK)
                else:
                    self.assertIn("symbols" if kind == "symbols" else "Microsoft's toolchain", left[name])
        packed = {PurePosixPath(name).name.lower() for name in files_of(bundle)}
        self.assertFalse(packed & set(MICROSOFT_TEN))

    def test_gives_each_file_its_content_and_mode_and_says_what_it_holds(self):
        bundle, _, _ = self.fixture.pack_tests()
        with tarfile.open(bundle, "r:xz") as tar:
            for name, member in ((m.name, m) for m in tar if m.isfile()):
                with self.subTest(name=name):
                    data = tar.extractfile(member).read()
                    if name in TESTS_SOURCE:
                        mode, expected = TESTS_SOURCE[name]
                        self.assertEqual((data, member.mode), (expected, 0o755 if mode == "100755" else 0o644))
                    elif name == "xrio-tests.json":
                        self.assertEqual(json.loads(data), {
                            "version": VERSION, "variant": "release", "inputs": self.fixture.inputs(),
                            "binaries": {"content_unittests": f"{TESTS_FOLDER}/content_unittests.exe",
                                         "other_unittests": f"{TESTS_FOLDER}/other_unittests.exe"},
                        })
                    else:
                        built = name[len(TESTS_FOLDER) + 1 :]
                        self.assertEqual(data, (self.fixture.out / built).read_bytes())
                        self.assertEqual(member.mode, 0o755 if built.endswith((".exe", ".dll")) else 0o644)
                    self.assertEqual((member.uid, member.gid, member.mtime), (0, 0, 0))

    def test_holds_nothing_of_the_toolchains_path(self):
        # The record gives the folder the build set the toolchain up from,
        # a path of the machine that builds, which no file of the bundle,
        # xrio-tests.json among them, names.
        bundle, _, _ = self.fixture.pack_tests()
        path = str(self.fixture.toolchain).encode()
        self.assertIn(path, (self.fixture.out / "XRIO_NATIVE_TESTS_BUILD.txt").read_bytes())
        with tarfile.open(bundle, "r:xz") as tar:
            held = {member.name: tar.extractfile(member).read() for member in tar if member.isfile()}
        self.assertIn("xrio-tests.json", held)
        self.assertEqual([name for name, data in held.items() if path in data], [])

    def test_two_packings_of_one_build_are_the_same_byte_for_byte(self):
        first, _, _ = self.fixture.pack_tests("first.tar.xz")
        second, _, _ = self.fixture.pack_tests("second.tar.xz")
        self.assertEqual(first.read_bytes(), second.read_bytes())

    def test_reads_the_source_tree_as_the_build_compiled_it_though_the_checkout_moved_since(self):
        # The working tree changed and a file added, then a commit after the
        # build that changes and removes files: the bundle is the build's.
        Fixture.write(self.fixture.src / "content/test/data/page.html", b"changed in the working tree")
        Fixture.write(self.fixture.src / "content/test/data/untracked.html", b"never committed")
        source = self.fixture.source()
        self.fixture.git("rm", "-q", "--cached", "testing/test_env.py")
        self.fixture.git("commit", "-q", "-m", "A later commit")
        self.assertNotEqual(self.fixture.source(), source)
        bundle, _, _ = self.fixture.pack_tests()
        self.assertEqual(set(files_of(bundle)), TESTS_EXPECTED)
        with tarfile.open(bundle, "r:xz") as tar:
            self.assertEqual(tar.extractfile("content/test/data/page.html").read(), b"<p>page</p>")

    def test_refuses_a_build_for_another_system_or_variant_or_of_other_inputs(self):
        record = self.fixture.out / "XRIO_NATIVE_TESTS_BUILD.txt"
        text = record.read_text()
        toolchain = f"toolchain {self.fixture.toolchain}\n"
        self.assertIn(toolchain, text)
        for changed, refusal in (
            (text.replace("target_os win\n", ""), "is not of a Windows build: pack.py --tests packs a Windows build's tests alone"),
            (text.replace("variant release", "variant dcheck"), "is of a dcheck build, not a release one"),
            (text.replace(f"inputs {self.fixture.inputs()}", "inputs 0123456789abcdef"), "holds native tests of the inputs 0123456789abcdef"),
            ("\n".join(line for line in text.splitlines() if "_unittests " not in line) + "\n", "names no test binary"),
            # Built before build.sh gave the toolchain's folder, or giving it
            # as no path the build could have set it up from, or twice.
            (text.replace(toolchain, ""), "names no folder the build set Microsoft's toolchain up from: build"),
            (text.replace(toolchain, "toolchain toolchain\n"), "names no folder the build set Microsoft's toolchain up from"),
            (text.replace(toolchain, f"{toolchain}toolchain /\n"), "names no folder the build set Microsoft's toolchain up from"),
        ):
            with self.subTest(refusal=refusal):
                record.write_text(changed)
                self.refused(refusal)
        record.unlink()
        self.refused("has no XRIO_NATIVE_TESTS_BUILD.txt: build the native tests with build.sh")

    def test_refuses_a_binary_other_than_the_recorded_one(self):
        Fixture.write(self.fixture.out / "other_unittests.exe", b"MZ another build")
        os.utime(self.fixture.out / "other_unittests.exe", (1_000_000_000, 1_000_000_000))
        with self.assertRaisesRegex(pack.PackError, "other_unittests.exe is not the one build.sh recorded"):
            self.fixture.pack_tests()

    def test_refuses_a_file_or_dependencies_written_after_the_record(self):
        for name in ("gen/data/deep/b.js", "other_unittests.runtime_deps"):
            with self.subTest(name=name):
                path = self.fixture.out / name
                written = path.stat().st_mtime_ns
                os.utime(path, ns=(4_000_000_000 * 10**9, 4_000_000_000 * 10**9))
                try:
                    with self.assertRaisesRegex(pack.PackError, f"{name} is newer than the build's record"):
                        self.fixture.pack_tests()
                finally:
                    os.utime(path, ns=(written, written))

    def test_refuses_what_the_dependencies_name_that_is_missing_or_outside_the_source_tree(self):
        content = sorted(set(TESTS_MADE.values()) - {"./other_unittests.exe"}) + TESTS_SOURCE_DEPS
        for extra, refusal in (
            ("missing.pak", "has no missing.pak, which a test binary's runtime dependencies name"),
            ("../../content/test/missing.html", "holds no content/test/missing.html"),
            ("../../testing/test_env.py/", "name testing/test_env.py/, which history holds as a file"),
            ("../../content/test/data", "name content/test/data, which history holds as a folder"),
            ("../../../outside.txt", "name ../../../outside.txt, outside the source tree"),
            (".", "name the whole of"),
        ):
            with self.subTest(extra=extra):
                self.fixture.write_tests_deps(content + [extra])
                self.refused(refusal)
        self.fixture.write_tests_deps()
        os.remove(self.fixture.out / "other_unittests.runtime_deps")
        self.fixture.record()
        self.refused("has no other_unittests.runtime_deps")

    def test_refuses_a_repository_of_its_own_in_a_named_folder_unless_named_as_gone_without(self):
        self.assertIn(PLUGIN, pack.NOT_IN_SOURCE_HISTORY)
        self.fixture.git("update-index", "--add", "--cacheinfo", f"160000,{'2' * 40},content/test/data/other")
        self.fixture.git("commit", "-q", "-m", "Another repository of its own")
        self.fixture.record()
        self.refused("content/test/data/other, which a test binary's runtime dependencies name or reach through content/test/data/, is a repository of its own")

    def commit_links(self, links):
        """Commits LINKS, each a path of the source tree and its target, as
        links, then writes the record, as a build of that commit would."""
        for name, target in links.items():
            object_name = self.fixture.git_given(target.encode(), "hash-object", "-w", "--stdin")
            self.fixture.git("update-index", "--add", "--cacheinfo", f"120000,{object_name},{name}")
        self.fixture.git("commit", "-q", "-m", "Links")
        self.fixture.record()

    def test_goes_without_every_link_of_history_wherever_it_leads_and_says_so(self):
        # Links in a named folder to a file the bundle holds, to a link, to
        # nothing, above the source tree and to an absolute path; and one the
        # dependencies name themselves, to a folder.
        data = "content/test/data"
        links = {
            f"{data}/to_page": "page.html", f"{data}/to_link": "to_page", f"{data}/to_nothing": "missing.html",
            f"{data}/up": "../../../..", f"{data}/absolute": "/page.html", "testing/data_link": "../content/test/data/",
        }
        self.commit_links(links)
        content = sorted(set(TESTS_MADE.values()) - {"./other_unittests.exe"}) + TESTS_SOURCE_DEPS
        # Named as gn names a folder's dependency, with a trailing slash.
        self.fixture.write_tests_deps(content + ["../../testing/data_link/"])
        bundle, sizes, left = self.fixture.pack_tests()
        self.assertEqual(links_of(bundle), {})
        self.assertEqual(set(files_of(bundle)), TESTS_EXPECTED)
        self.assertEqual(set(sizes), TESTS_EXPECTED)
        self.assertEqual(set(left), set(TESTS_LEFT_OUT) | set(links))
        for name in links:
            with self.subTest(name=name):
                self.assertEqual(left[name], pack.SOURCE_LINK)

    def test_refuses_any_link_of_the_build(self):
        (self.fixture.out / "gen/data/link").symlink_to("a.js")
        self.fixture.record()
        self.refused("gen/data/link is a symbolic link, which the test bundle does not take from a build")
        # Named itself, rather than found in a named folder.
        (self.fixture.out / "gen/data/link").unlink()
        (self.fixture.out / "linked.pak").symlink_to("content_shell.pak")
        self.fixture.write_tests_deps(other=["./other_unittests.exe", "linked.pak"])
        self.refused("linked.pak is a symbolic link, which the test bundle does not take from a build")

    def test_refuses_a_path_below_a_link_in_the_output_directory(self):
        # A named file whose folder is a link to a folder outside OUT.
        elsewhere = self.root / "elsewhere"
        Fixture.write(elsewhere / "x.js", b"not the build's")
        (self.fixture.out / "gen/outside").symlink_to(elsewhere)
        self.fixture.write_tests_deps(other=["./other_unittests.exe", "gen/outside/x.js"])
        self.refused("gen/outside is a symbolic link, which the test bundle does not take from a build")

    def test_refuses_a_file_of_the_output_directory_named_as_a_folder_or_a_folder_as_a_file(self):
        for named, refusal in (
            ("content_shell.pak/", "name content_shell.pak/, which .* holds as a file"),
            ("gen/data", "name gen/data, which .* holds as a folder"),
        ):
            with self.subTest(named=named):
                self.fixture.write_tests_deps(other=["./other_unittests.exe", named])
                self.refused(refusal)

    def test_leaves_out_symbols_and_microsofts_files_the_output_directory_lacks(self):
        for name in ("content_unittests.exe.pdb", "msdia140.dll"):
            (self.fixture.out / name).unlink()
        self.fixture.record()
        bundle, _, left = self.fixture.pack_tests()
        self.assertEqual(set(files_of(bundle)), TESTS_EXPECTED)
        self.assertEqual(set(left), set(TESTS_LEFT_OUT))

    def test_refuses_a_signed_binary_whatever_its_name_or_place(self):
        # The debugger's engine, as Chromium's build can copy it from the
        # Windows SDK into an output's cdb/ folder, and one in the source tree.
        Fixture.write(self.fixture.out / "cdb/dbgeng.dll", portable_executable(signed=True))
        self.fixture.write_tests_deps(other=["./other_unittests.exe", "cdb/"])
        self.refused(re.escape(
            "would take signed binaries, which no build of Xrio Browser makes, so the build copied them from "
            f"another, as it copies Microsoft's toolchain files: ['{TESTS_FOLDER}/cdb/dbgeng.dll']"
        ))
        Fixture.write(self.fixture.out / "cdb/dbgeng.dll", portable_executable(signed=False))
        self.fixture.record()
        self.assertIn(f"{TESTS_FOLDER}/cdb/dbgeng.dll", files_of(self.fixture.pack_tests()[0]))
        object_name = self.fixture.git_given(portable_executable(signed=True), "hash-object", "-w", "--stdin")
        self.fixture.git("update-index", "--add", "--cacheinfo", f"100644,{object_name},content/test/data/signed.bin")
        self.fixture.git("commit", "-q", "-m", "A signed binary")
        self.fixture.record()
        with self.assertRaisesRegex(pack.PackError, re.escape("['content/test/data/signed.bin']")):
            self.fixture.pack_tests("signed.tar.xz")

    def test_the_written_bundle_is_refused_for_a_signed_binary_and_not_for_symbols(self):
        # check() as a test bundle is checked, of a bundle with a signed
        # binary and an ELF file with a symbol table, as test data may hold.
        tree = self.root / "tree"
        Fixture.write(tree / "signed.dll", portable_executable(signed=True))
        unstripped_elf(tree / "data/symbols.so")
        modes = {"signed.dll": pack.EXECUTABLE, "data/symbols.so": pack.REGULAR}
        bundle = self.root / "written.tar.xz"
        pack.write(bundle, tree, modes, {})
        with self.assertRaisesRegex(pack.PackError, re.escape("holds signed binaries, which no build of Xrio Browser makes: ['signed.dll']")):
            pack.check(bundle, modes, {}, pack.TESTS_REFUSALS)
        (tree / "signed.dll").write_bytes(portable_executable(signed=False))
        bundle.unlink()
        pack.write(bundle, tree, modes, {})
        self.assertEqual(set(pack.check(bundle, modes, {}, pack.TESTS_REFUSALS)), set(modes))
        with self.assertRaisesRegex(pack.PackError, "holds binaries with a symbol table"):
            pack.check(bundle, modes, {})
        # A profile a build is optimized with, which no archive of ours holds,
        # by its name or by how it begins, whichever refusals it is checked by.
        for name, data in (("data/chrome.profdata", b"any"), ("data/x64.txt", b"block_count,1\n")):
            with self.subTest(profile=name):
                profiled = self.root / f"profiled-{len(name)}.tar.xz"
                Fixture.write(tree / name, data)
                pack.write(profiled, tree, {**modes, name: pack.REGULAR}, {})
                (tree / name).unlink()
                with self.assertRaisesRegex(pack.PackError, re.escape(f"holds profiles for profile-guided optimization: ['{name}']")):
                    pack.check(profiled, {**modes, name: pack.REGULAR}, {}, pack.TESTS_REFUSALS)
        # A link, which a test bundle names none of.
        linked = self.root / "linked.tar.xz"
        pack.write(linked, tree, modes, {"data/link": "symbols.so"})
        with self.assertRaisesRegex(pack.PackError, re.escape("holds links other than the list's, or misses ones it names: ['data/link']")):
            pack.check(linked, modes, {}, pack.TESTS_REFUSALS)

    def test_refuses_a_file_that_holds_a_toolchain_files_bytes_whatever_its_name_signed_or_not(self):
        # The runtime under another name in a named folder of OUT, and the
        # debugger's text file in the source tree; empty files on both sides
        # are not compared.
        Fixture.write(self.fixture.out / "gen/data/renamed.dll", b"MZ msvcp140.dll")
        self.fixture.record()
        self.refused(re.escape(
            f"would take files that hold the same bytes as files of {self.fixture.toolchain}: "
            f"['{TESTS_FOLDER}/gen/data/renamed.dll']"
        ))
        (self.fixture.out / "gen/data/renamed.dll").unlink()
        Fixture.write(self.fixture.out / "gen/data/empty.js", b"")
        object_name = self.fixture.git_given(b"pool tags of the debugger", "hash-object", "-w", "--stdin")
        self.fixture.git("update-index", "--add", "--cacheinfo", f"100644,{object_name},content/test/data/pooltag.txt")
        self.fixture.git("commit", "-q", "-m", "A copy of the debugger's file")
        self.fixture.record()
        with self.assertRaisesRegex(pack.PackError, re.escape("['content/test/data/pooltag.txt']")):
            self.fixture.pack_tests()
        self.fixture.git("rm", "-q", "--cached", "content/test/data/pooltag.txt")
        self.fixture.git("commit", "-q", "-m", "No copy")
        self.fixture.record()
        self.assertIn(f"{TESTS_FOLDER}/gen/data/empty.js", files_of(self.fixture.pack_tests()[0]))

    def test_refuses_a_record_whose_toolchain_folder_is_no_longer_the_one_the_build_copied_from(self):
        # The record gives a folder beside the toolchain's that holds a helper
        # of its own; one that holds every file of Microsoft's the build
        # copied but one; and one that holds an empty file alone.
        wrong = self.root / "bin"
        Fixture.write(wrong / "helper.exe", b"MZ a helper of another tool")
        most = self.root / "most"
        for path in self.fixture.out.iterdir():
            if path.name.lower() in MICROSOFT_TEN and path.name != "vcruntime140.dll":
                Fixture.write(most / path.name, path.read_bytes())
        empty = self.root / "empty"
        Fixture.write(empty / "only-empty.txt", b"")
        for folder, lacking in ((wrong, "'d3dcompiler_47.dll'"), (most, "['vcruntime140.dll']"), (empty, "'dbghelp.dll'")):
            with self.subTest(folder=folder.name):
                self.fixture.toolchain = folder
                self.fixture.record()
                self.refused(
                    f"{re.escape(str(folder))} does not hold the bytes of .*{re.escape(lacking)}.*, which the build in "
                    f"{re.escape(str(self.fixture.out))} copied from Microsoft's toolchain: it is no longer the toolchain"
                )

    def test_refuses_an_output_directory_that_holds_none_of_microsofts_files(self):
        for path in self.fixture.out.iterdir():
            if path.name.lower() in MICROSOFT_TEN:
                path.unlink()
        self.fixture.record()
        self.refused(f"{re.escape(str(self.fixture.out))} holds none of the files Chromium's build copies from Microsoft's toolchain")

    def test_refuses_a_signed_binary_or_a_toolchain_copy_before_anything_is_copied(self):
        # What lies beside the bundle at the moment each refusal is made,
        # before any scratch folder is cleaned up: whatever copies that
        # folder then, as a sync of a checkout the bundle is written in,
        # would take it along. A signed binary of OUT, and a copy of a
        # toolchain file in history.
        seen = []
        made = pack.PackError.__init__

        def noting(error, *arguments):
            seen.append(sorted(path.relative_to(self.root).as_posix() for path in self.root.glob(".packing-*/**/*")))
            made(error, *arguments)

        Fixture.write(self.fixture.out / "cdb/dbgeng.dll", portable_executable(signed=True))
        self.fixture.write_tests_deps(other=["./other_unittests.exe", "cdb/"])
        with mock.patch.object(pack.PackError, "__init__", noting):
            self.refused(re.escape(f"would take signed binaries, which no build of Xrio Browser makes, so the build "
                                   f"copied them from another, as it copies Microsoft's toolchain files: "
                                   f"['{TESTS_FOLDER}/cdb/dbgeng.dll']"))
        self.assertEqual(seen, [[]])
        self.fixture.write_tests_deps()
        object_name = self.fixture.git_given(b"pool tags of the debugger", "hash-object", "-w", "--stdin")
        self.fixture.git("update-index", "--add", "--cacheinfo", f"100644,{object_name},content/test/data/pooltag.txt")
        self.fixture.git("commit", "-q", "-m", "A copy of the debugger's file")
        self.fixture.record()
        with mock.patch.object(pack.PackError, "__init__", noting):
            self.refused(re.escape(f"would take files that hold the same bytes as files of {self.fixture.toolchain}: "
                                   "['content/test/data/pooltag.txt']"))
        self.assertEqual(seen, [[], []])

    def test_reads_a_pe_files_signature_as_its_header_gives_it(self):
        for data, expected in (
            (portable_executable(signed=True), True),
            (portable_executable(signed=True, wide=False), True),
            (portable_executable(signed=False), False),
            (portable_executable(signed=True, directories=4), False),
            (portable_executable(signed=True)[:200], False),
            (b"MZ" + bytes(62), None),
            (b"\x7fELF", None),
            (b"", None),
        ):
            with self.subTest(head=data[:8], length=len(data)):
                self.assertIs(pack.has_signature(lambda offset, length: data[offset : offset + length], "file"), expected)

    def test_refuses_a_record_line_without_a_checksum(self):
        record = self.fixture.out / "XRIO_NATIVE_TESTS_BUILD.txt"
        record.write_text(record.read_text() + "third_unittests\n")
        self.refused("gives third_unittests no single SHA-256")

    def test_refuses_an_object_the_repository_lacks(self):
        with self.assertRaisesRegex(pack.PackError, f"holds no blob {'3' * 40}"):
            pack.blobs(self.fixture.src, ["3" * 40])

    def test_refuses_a_record_that_changes_while_it_packs(self):
        # git, each time the packing reads history's objects, adds a line to
        # the record first, as a build started in the directory would.
        record = self.fixture.out / "XRIO_NATIVE_TESTS_BUILD.txt"
        git = shutil.which("git")
        tools = self.root / "rebuilding"
        Fixture.write(tools / "git", (
            "#!/bin/sh\n"
            f"case \" $* \" in *\" cat-file --batch \"*) echo 'dependency x 1' >>'{record}' ;; esac\n"
            f"exec '{git}' \"$@\"\n"
        ).encode())
        (tools / "git").chmod(0o755)
        first_on_path(self, tools)
        self.refused("native tests record changed while it was packed")
        self.assertIn("dependency x 1", record.read_text())

    def test_reads_any_objects_a_batch_gives_back_whatever_they_hold(self):
        # Generated contents: empty ones, ones that read as a batch's header
        # or hold its newlines, and one object under two names.
        generator = random.Random(1760)
        for round_ in range(20):
            with self.subTest(round=round_):
                contents = [b"", b"0" * 40 + b" blob 3\nabc\n", b"\n\n", b"\n\n"] + [
                    bytes(generator.randrange(256) for _ in range(generator.randrange(0, 300))) for _ in range(8)
                ]
                names = [self.fixture.git_given(data, "hash-object", "-w", "--stdin") for data in contents]
                read = pack.blobs(self.fixture.src, sorted(set(names)))
                self.assertEqual({name: read[name] for name in names}, dict(zip(names, contents)))

    def test_lists_any_paths_history_holds_whatever_their_names(self):
        # Generated names: spaces, tabs, other scripts, and either file mode,
        # committed in a folder the binaries name, then read back.
        generator = random.Random(1760)
        alphabet = "ab c\td-é字.ü_"
        written = {}
        for _ in range(30):
            leaf = "".join(generator.choice(alphabet) for _ in range(generator.randrange(1, 12))).strip(" .")
            name = f"content/test/data/generated/{leaf}"
            if not leaf or name in written:
                continue
            mode = generator.choice(("100644", "100755"))
            object_name = self.fixture.git_given(name.encode(), "hash-object", "-w", "--stdin")
            self.fixture.git("update-index", "--add", "--cacheinfo", f"{mode},{object_name},{name}")
            written[name] = pack.Blob(object_name, pack.EXECUTABLE if mode == "100755" else pack.REGULAR)
        self.fixture.git("commit", "-q", "-m", "Generated names")
        record = pack.TestsRecord("0" * 16, self.fixture.source(), self.fixture.toolchain, {}, b"", None)
        files, left = pack.source_tests_files(self.fixture.src, record, ["content/test/data/generated/"])
        self.assertEqual((files, left), (written, {}))

    def test_refuses_an_output_directory_not_two_folders_below_src_or_outside_it(self):
        root = self.root / "deeper"
        root.mkdir()
        deeper = WindowsTestsFixture(root, "out/win/xrio-win-release")
        with self.assertRaisesRegex(pack.PackError, "is not two folders below"):
            deeper.pack_tests()
        with self.assertRaisesRegex(pack.PackError, "is not inside"):
            pack.bundle_folder(self.fixture.src, self.root / "elsewhere/out")

    def test_refuses_microsofts_files_however_the_source_tree_holds_them(self):
        object_name = self.fixture.git_given(b"MZ copied", "hash-object", "-w", "--stdin")
        self.fixture.git("update-index", "--add", "--cacheinfo", f"100644,{object_name},content/test/data/msvcp140.dll")
        self.fixture.git("commit", "-q", "-m", "A copy")
        self.fixture.record()
        self.refused(re.escape("the build's list takes files of Microsoft's toolchain: ['content/test/data/msvcp140.dll']"))

    def test_never_writes_over_a_bundle(self):
        bundle = self.root / "tests.tar.xz"
        bundle.write_bytes(b"kept")
        with self.assertRaisesRegex(pack.PackError, "exists already"):
            self.fixture.pack_tests()
        self.assertEqual(bundle.read_bytes(), b"kept")

    def test_reports_the_bundle_and_what_it_left_out(self):
        printed, error = io.StringIO(), io.StringIO()
        bundle = self.root / "tests.tar.xz"
        with contextlib.redirect_stdout(printed), contextlib.redirect_stderr(error):
            status = pack.main(["--tests", str(self.fixture.src), str(self.fixture.repo), str(self.fixture.out),
                                str(bundle)])
        self.assertEqual((status, error.getvalue()), (0, ""))
        lines = printed.getvalue().splitlines()
        self.assertEqual(lines[0], f"bundle {bundle}: {bundle.stat().st_size} bytes")
        self.assertTrue(lines[1].startswith("unpacked: ") and lines[1].endswith(f" in {len(TESTS_EXPECTED)} files"))
        self.assertIn(f"left out, {pack.LEFT_OUT_OF_TESTS['.pdb']}: content_unittests.exe.pdb, gen/data/deep/b.js.pdb", lines)
        self.assertIn("left out, Microsoft's toolchain's, which no bundle holds: DbgHelp.dll, d3dcompiler_47.dll, msdia140.dll", lines)
        for name, why in pack.NOT_IN_SOURCE_HISTORY.items():
            self.assertIn(f"left out, {why}: {name}", lines)
        # The toolchain's folder is the record's, never the caller's.
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            pack.main(["--tests", "--toolchain", str(self.root), str(self.fixture.src), str(self.fixture.repo),
                       str(self.fixture.out), str(self.root / "named.tar.xz")])


def mach_o(local, filetype=2, signature=b"linker signature"):
    """A thin 64-bit Mach-O file, as an arm64 build makes, of FILETYPE, 2 for
    an executable and 6 for a library: its header, an LC_SYMTAB and an
    LC_DYSYMTAB command that count LOCAL local symbols, three defined and
    two undefined external ones, a __LINKEDIT segment and an
    LC_CODE_SIGNATURE command; then 16 bytes for each symbol, as its symbol
    table, which stripping its local symbols shortens, and SIGNATURE, as
    the code signature its linker gives it, where the segment and the file
    end."""
    symbols = local + 5
    table = 16 * symbols
    commands = struct.pack("<6I", 0x2, 24, LINKED_HEAD, symbols, 0, 0)
    commands += struct.pack("<20I", 0xB, 80, 0, local, local, 3, local + 3, 2, *([0] * 12))
    linked = table + len(signature)
    commands += struct.pack("<II16s4Q4I", 0x19, 72, b"__LINKEDIT", 0x100000, linked, LINKED_HEAD, linked, 1, 1, 0, 0)
    commands += struct.pack("<4I", 0x1D, 16, LINKED_HEAD + table, len(signature))
    header = struct.pack("<4s7I", b"\xcf\xfa\xed\xfe", 0x0100000C, 0, filetype, 4, len(commands), 0, 0)
    return header + commands + bytes(table) + signature


# Where mach_o()'s commands end and its symbol table starts, and where the
# fields of its commands are that stripping and signing change: the symbol
# counts, the __LINKEDIT segment's virtual and file sizes, and the code
# signature's place and length.
LINKED_HEAD = 32 + 24 + 80 + 72 + 16
SYMBOLS_AT, LOCAL_AT = 32 + 12, 32 + 24 + 12
VIRTUAL_SIZE_AT, FILE_SIZE_AT = 32 + 104 + 32, 32 + 104 + 48
SIGNATURE_AT = 32 + 104 + 72 + 8


def mach_o_with_header_symbol(symbol=b"__mh_execute_header", kind=0x1E, filetype=2, local=1, *,
                              symbol_padding=0, string_padding=0, string_index=2):
    """The Mach-O layout with the private executable header that LLD emits."""
    data = bytearray(mach_o(local, filetype))
    signature_offset, = struct.unpack_from("<I", data, SIGNATURE_AT)
    symbols = data[LINKED_HEAD:signature_offset]
    struct.pack_into("<IBBHQ", symbols, 0, string_index, kind, 1, 0x10, 0x100000000)
    strings = bytes(string_index) + symbol + b"\0"
    symbols_at = LINKED_HEAD + symbol_padding
    strings_at = signature_offset + symbol_padding + string_padding
    struct.pack_into("<I", data, 32 + 8, symbols_at)
    struct.pack_into("<II", data, 32 + 16, strings_at, len(strings))
    struct.pack_into("<I", data, SIGNATURE_AT, strings_at + len(strings))
    added = symbol_padding + string_padding + len(strings)
    for at in (VIRTUAL_SIZE_AT, FILE_SIZE_AT):
        struct.pack_into("<Q", data, at, struct.unpack_from("<Q", data, at)[0] + added)
    return bytes(data[:LINKED_HEAD] + bytes(symbol_padding) + symbols + bytes(string_padding) + strings
                 + data[signature_offset:])


def signed_again(data, signature):
    """DATA, a Mach-O file as mach_o() writes it, signed again as codesign
    signs one: its code signature replaced by SIGNATURE, at the same place,
    and the lengths that give it, and its segment's sizes, changed with
    it."""
    data = bytearray(data)
    start, length = struct.unpack_from("<II", data, SIGNATURE_AT)
    del data[start:]
    data += signature
    struct.pack_into("<I", data, SIGNATURE_AT + 4, len(signature))
    for at in (VIRTUAL_SIZE_AT, FILE_SIZE_AT):
        struct.pack_into("<Q", data, at, struct.unpack_from("<Q", data, at)[0] - length + len(signature))
    return bytes(data)


# A stand-in for the checkout's llvm-strip, run as `llvm-strip -x -S -o OUT
# IN`, which writes IN to OUT as llvm-strip writes a linked Mach-O file, its
# local symbols removed from its LC_DYSYMTAB's count and its symbol table,
# and its code signature moved up with what follows the table. Any other
# arguments, or an IN that is not such a file, fail it.
LLVM_STRIP = f"""\
import struct, sys
if sys.argv[1:4] != ["-x", "-S", "-o"] or len(sys.argv) != 6:
    sys.exit(f"unexpected: {{sys.argv[1:]}}")
data = bytearray(open(sys.argv[5], "rb").read())
if data[:4] != b"\\xcf\\xfa\\xed\\xfe":
    sys.exit(f"{{sys.argv[5]}} is not a Mach-O file")
local, = struct.unpack_from("<I", data, {LOCAL_AT})
cut = 16 * local
struct.pack_into("<I", data, {LOCAL_AT}, 0)
struct.pack_into("<I", data, {SYMBOLS_AT}, struct.unpack_from("<I", data, {SYMBOLS_AT})[0] - local)
for at in ({VIRTUAL_SIZE_AT}, {FILE_SIZE_AT}):
    struct.pack_into("<Q", data, at, struct.unpack_from("<Q", data, at)[0] - cut)
struct.pack_into("<I", data, {SIGNATURE_AT}, struct.unpack_from("<I", data, {SIGNATURE_AT})[0] - cut)
del data[{LINKED_HEAD} : {LINKED_HEAD} + cut]
open(sys.argv[4], "wb").write(bytes(data))
"""

FRAMEWORK = "Chromium.app/Contents/Frameworks/Chromium Framework.framework"
VERSIONED = f"{FRAMEWORK}/Versions/{VERSION}"
HELPER = f"{VERSIONED}/Helpers/Chromium Helper (Renderer).app"
PACKAGING = "Chromium Packaging"
# The app's Info.plist as the build writes it, which signing writes again.
INFO = {
    "CFBundleIdentifier": "org.chromium.Chromium", "CFBundleShortVersionString": VERSION, "CFBundleSignature": "Cr24",
    "NSHighResolutionCapable": True,
}
# What the stand-in macOS build's bundle and its packaging folder hold:
# Mach-O files, which are stripped, a script, which keeps its mode as built,
# and resources.
MAC_BINARIES = {
    "Chromium.app/Contents/MacOS/Chromium": mach_o(40),
    f"{VERSIONED}/Chromium Framework": mach_o(900, filetype=6),
    f"{VERSIONED}/Libraries/libffmpeg.dylib": mach_o(70, filetype=6),
    f"{HELPER}/Contents/MacOS/Chromium Helper (Renderer)": mach_o(30),
    f"{PACKAGING}/dmg_tool": mach_o(20),
}
MAC_RESOURCES = {
    "Chromium.app/Contents/Info.plist": plistlib.dumps(INFO),
    "Chromium.app/Contents/PkgInfo": b"APPL????",
    f"{VERSIONED}/Resources/en.lproj/locale.pak": b"en",
    f"{VERSIONED}/Resources/en_GB.lproj/locale.pak": b"en-GB",
    f"{VERSIONED}/Resources/en_GB_FEMININE.lproj/locale.pak": b"en-GB feminine",
    f"{HELPER}/Contents/Info.plist": b"<plist/>",
    f"{PACKAGING}/app-entitlements.plist": b"<plist/>",
    f"{PACKAGING}/signing/pipeline.py": b"# Chromium's signing pipeline",
}
MAC_SCRIPT = f"{VERSIONED}/Resources/install.sh"
# The framework's links, as the build makes them, each to its target.
MAC_LINKS = {
    f"{FRAMEWORK}/Versions/Current": VERSION,
    f"{FRAMEWORK}/Chromium Framework": "Versions/Current/Chromium Framework",
    f"{FRAMEWORK}/Helpers": "Versions/Current/Helpers",
    f"{FRAMEWORK}/Libraries": "Versions/Current/Libraries",
    f"{FRAMEWORK}/Resources": "Versions/Current/Resources",
}
MAC_FILES = set(MAC_BINARIES) | set(MAC_RESOURCES) | {MAC_SCRIPT}
MAC_EXPECTED = MAC_FILES | {"personas/desktop-a.json", "personas/laptop-b.json", "xrio-build.json"} | ARCHIVE_LICENSES


class MacFixture(Fixture):
    """A macOS build's output directory, as build.sh leaves it on a Mac:
    Chromium.app and its packaging folder, with what MAC_FILES and MAC_LINKS
    name, beside what a build makes outside them, the framework as linked,
    a helper, the fonts and gn's files; build.sh's record, whose checksums
    of the bundle and the folder common.sh's own directory_sha256 writes;
    and the stand-in llvm-strip where the checkout's is."""

    def __init__(self, root):
        super().__init__(root, "out/xrio-release")

    def build(self):
        major, minor, build, patch = VERSION.split(".")
        self.write(self.src / "chrome/VERSION", f"MAJOR={major}\nMINOR={minor}\nBUILD={build}\nPATCH={patch}\n".encode())
        self.commit(record=False)
        strip = self.src / pack.LLVM_STRIP
        self.write(strip, f"#!{sys.executable}\n{LLVM_STRIP}".encode())
        strip.chmod(0o755)
        for name, data in MAC_BINARIES.items():
            self.write(self.out / name, data)
            (self.out / name).chmod(0o755)
        for name, data in MAC_RESOURCES.items():
            self.write(self.out / name, data)
        self.write(self.out / MAC_SCRIPT, b"#!/bin/sh\n")
        (self.out / MAC_SCRIPT).chmod(0o755)
        for name, target in MAC_LINKS.items():
            (self.out / name).symlink_to(target)
        for name, data in {
            "Chromium Framework.framework/Versions/A/Chromium Framework": mach_o(900, filetype=6),
            "Chromium Helper.app/Contents/MacOS/Chromium Helper": mach_o(30),
            "xrio_fonts/Anton-Regular.ttf": b"anton", "args.gn": b"is_debug = false", "build.ninja": b"rule gn",
        }.items():
            self.write(self.out / name, data)
        self.record()

    def inputs(self, variant="release"):
        return self.browser_inputs(variant)

    def folder_sha256(self, folder):
        """The checksum of the output directory's FOLDER that common.sh's
        directory_sha256 gives."""
        return subprocess.run(
            ["bash", "-c", 'source "$1" && directory_sha256 "$2"', "record",
             str(self.repo / "browser/tools/common.sh"), str(self.out / folder)],
            check=True, capture_output=True, text=True,
        ).stdout.strip()

    def record(self, variant="release"):
        text = self.record_head(variant) + (
            f"source {self.source()}\nchrome_app {self.folder_sha256('Chromium.app')}\n"
            f"chrome_packaging {self.folder_sha256(PACKAGING)}\n"
        )
        self.write(self.out / "XRIO_CHROME_BUILD.txt", (text + self.license_record()).encode())

    def relink(self, name, target):
        """Points the link NAME of the output directory at TARGET, then
        writes the record, as a build that made it would."""
        (self.out / name).unlink()
        (self.out / name).symlink_to(target)
        self.record()


class MacPackTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.root = Path(self.folder.name)
        self.fixture = MacFixture(self.root)
        first_on_path(self, self.fixture.tools)

    def list_paths(self):
        """What `pack.py --list` prints of the fixture's build, its status,
        and what it prints as its error."""
        printed, error = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(printed), contextlib.redirect_stderr(error):
            status = pack.main(["--list", str(self.fixture.src), str(self.fixture.out)])
        return printed.getvalue().splitlines(), status, error.getvalue()

    def unpacked(self, archive):
        """The folder ARCHIVE is unpacked into."""
        folder = self.root / "unpacked"
        with tarfile.open(archive, "r:xz") as tar:
            tar.extractall(folder)
        return folder

    def test_the_list_is_the_whole_bundle_with_its_links_and_the_library_and_build_file(self):
        archive = self.fixture.pack()
        self.assertEqual(set(files_of(archive)), MAC_EXPECTED)
        self.assertEqual(links_of(archive), MAC_LINKS)
        self.assertEqual(pack.MACOS.left_out, {})

    def test_release_pack_omits_the_framework_shader_cache(self):
        from source_inputs import ANGLE_METAL_CACHE

        name = f"{VERSIONED}/Resources/gpu_shader_cache.bin"
        cache = b"precompiled shader cache"
        self.fixture.rebuilt(name, cache)
        self.fixture.write_capture("mac", ["chrome/VERSION"], MAC_FILES | {name})
        capture_path = self.fixture.out / "xrio-source-manifest.json"
        capture = json.loads(capture_path.read_text())
        capture["fetched"] = {ANGLE_METAL_CACHE: {"sha256": sha256(cache)}}
        capture_path.write_text(json.dumps(capture))

        archive = self.fixture.pack()
        self.assertEqual(set(files_of(archive)), MAC_EXPECTED)
        self.assertEqual(links_of(archive), MAC_LINKS)
        paths, status, error = self.list_paths()
        self.assertEqual(status, 0, error)
        self.assertNotIn(name, paths)
        self.assertEqual((self.fixture.out / name).read_bytes(), cache)

    def test_release_pack_still_checks_the_recorded_shader_cache(self):
        name = f"{VERSIONED}/Resources/gpu_shader_cache.bin"
        self.fixture.rebuilt(name, b"precompiled shader cache")
        changed = self.fixture.out / name
        changed.write_bytes(b"different shader cache")
        os.utime(changed, (1_000_000_000, 1_000_000_000))
        with self.assertRaisesRegex(pack.PackError, "Chromium.app is not the one build.sh recorded"):
            self.fixture.pack()

    def test_release_pack_refuses_a_link_to_the_omitted_shader_cache(self):
        resource = f"{VERSIONED}/Resources"
        cache = "gpu_shader_cache.bin"
        self.fixture.rebuilt(f"{resource}/{cache}", b"precompiled shader cache")
        (self.fixture.out / f"{resource}/cache-link").symlink_to(cache)
        self.fixture.record()
        with self.assertRaisesRegex(pack.PackError, "links to the omitted ANGLE Metal shader cache"):
            self.fixture.pack()

    def test_release_inventory_refuses_a_renamed_shader_cache(self):
        from source_inputs import ANGLE_METAL_CACHE

        renamed = f"{VERSIONED}/Resources/other_cache.bin"
        cache = b"precompiled shader cache"
        self.fixture.rebuilt(renamed, cache)
        self.fixture.write_capture("mac", ["chrome/VERSION"], MAC_FILES | {renamed},
                                   inputs={renamed: ["generated/cache.bin"], "generated/cache.bin": [f"../../{ANGLE_METAL_CACHE}"]})
        with self.assertRaisesRegex(pack.PackError, "packed shader cache has no captured input"):
            self.fixture.pack()
        capture_path = self.fixture.out / "xrio-source-manifest.json"
        capture = json.loads(capture_path.read_text())
        capture["fetched"] = {ANGLE_METAL_CACHE: {"sha256": sha256(cache)}}
        capture_path.write_text(json.dumps(capture))
        with self.assertRaisesRegex(pack.PackError, "Precompiled shader cache"):
            self.fixture.pack()

    def test_release_pack_refuses_a_changed_sdk_definition(self):
        sdk_path = "usr/include/mach/exc.defs"
        alias = f"sdk/xcode_links/MacOSX26.5.sdk/{sdk_path}"
        generated = "gen/third_party/crashpad/crashpad/util/mach/excServer.c"
        original = b"// SPDX-License-Identifier: APSL-2.0\n"
        self.fixture.write(self.fixture.out / alias, b"// SPDX-License-Identifier: MIT\n")
        self.fixture.write(self.fixture.out / generated, b"int generated;\n")
        executable = next(iter(sorted(MAC_BINARIES)))
        self.fixture.write_capture("mac", ["chrome/VERSION"], MAC_FILES | {generated},
                                   {"macOS SDK": {"files": {sdk_path: sha256(original)}}},
                                   inputs={executable: ["obj/crashpad.o"], "obj/crashpad.o": [generated],
                                           generated: [alias]})
        with self.assertRaisesRegex(pack.PackError, "SDK license input differs from the build capture"):
            self.fixture.pack()

    def test_unpacks_into_the_bundle_the_build_made_less_its_symbols(self):
        unpacked = self.unpacked(self.fixture.pack())
        framework = unpacked / FRAMEWORK
        self.assertEqual((framework / "Resources/en.lproj/locale.pak").read_bytes(), b"en")
        self.assertEqual((framework / "Chromium Framework").resolve(), (unpacked / VERSIONED / "Chromium Framework").resolve())

    def test_strips_every_mach_o_file_of_its_local_symbols_and_nothing_else(self):
        unpacked = self.unpacked(self.fixture.pack())
        for name, built in MAC_BINARIES.items():
            with self.subTest(name=name):
                self.assertIs(local_symbols_in(self.fixture.out / name), True)
                self.assertIs(local_symbols_in(unpacked / name), False)
                self.assertLess((unpacked / name).stat().st_size, len(built))
        for name, data in {**MAC_RESOURCES, MAC_SCRIPT: b"#!/bin/sh\n"}.items():
            with self.subTest(name=name):
                self.assertEqual((unpacked / name).read_bytes(), data)

    def test_gives_each_file_0755_where_it_was_built_executable_and_0644_otherwise_and_no_owner_or_date(self):
        archive = self.fixture.pack()
        for name, member in files_of(archive).items():
            with self.subTest(name=name):
                self.assertEqual(member.mode, 0o755 if name in set(MAC_BINARIES) | {MAC_SCRIPT} else 0o644)
                self.assertEqual((member.uid, member.gid, member.uname, member.gname, member.mtime), (0, 0, "", "", 0))

    def test_names_the_inputs_a_build_for_the_host_has_and_an_identifier_of_its_files_and_links(self):
        archive = self.fixture.pack()
        said = self.fixture.said(archive)
        self.assertEqual((said["variant"], said["inputs"]), ("release", self.fixture.browser_inputs("release")))
        unpacked = self.unpacked(archive)
        entries = {name: f"{0o755 if name in set(MAC_BINARIES) | {MAC_SCRIPT} else 0o644:o} "
                         f"{sha256((unpacked / name).read_bytes())} {name}\n"
                   for name in MAC_EXPECTED - {"xrio-build.json"}}
        entries.update({name: f"link {name}\0{target}\n" for name, target in MAC_LINKS.items()})
        lines = f"inputs {said['inputs']}\n" + "".join(entries[name] for name in sorted(entries))
        self.assertEqual(said["build"], sha256(lines.encode())[:16])

    def test_reports_the_bundles_executable_as_it_was_built(self):
        printed = io.StringIO()
        archive = self.root / "browser.tar.xz"
        with contextlib.redirect_stdout(printed):
            status = pack.main([str(self.fixture.src), str(self.fixture.repo), str(self.fixture.out), str(archive)])
        self.assertEqual(status, 0)
        built = len(MAC_BINARIES["Chromium.app/Contents/MacOS/Chromium"])
        self.assertIn(f"Chromium.app/Contents/MacOS/Chromium: {built} bytes as built, ", printed.getvalue())

    def test_lists_the_bundles_files_and_links_by_their_paths_there(self):
        self.assertEqual(self.list_paths(), (sorted(MAC_FILES | set(MAC_LINKS) | BUILT_LICENSES), 0, ""))

    def test_refuses_a_bundle_other_than_the_recorded_one_by_a_file_or_a_links_target(self):
        # Each change is as old as the record, and leaves every link inside
        # the bundle, so that only the bundle's checksum tells it apart.
        changed = self.fixture.out / VERSIONED / "Resources/en.lproj/locale.pak"
        changed.write_bytes(b"another build")
        os.utime(changed, (1_000_000_000, 1_000_000_000))
        with self.assertRaisesRegex(pack.PackError, "Chromium.app is not the one build.sh recorded"):
            self.fixture.pack("file.tar.xz")
        changed.write_bytes(b"en")
        os.utime(changed, (1_000_000_000, 1_000_000_000))
        self.fixture.pack("as-built.tar.xz")
        resources = self.fixture.out / f"{FRAMEWORK}/Resources"
        resources.unlink()
        resources.symlink_to(f"Versions/{VERSION}/Resources")
        with self.assertRaisesRegex(pack.PackError, "Chromium.app is not the one build.sh recorded"):
            self.fixture.pack("link.tar.xz")

    def test_refuses_a_list_that_lost_a_bundle_as_missing_it_not_as_another_build(self):
        for bundle in ("Chromium.app", "Chromium Packaging"):
            with self.subTest(bundle=bundle), self.assertRaisesRegex(
                pack.PackError, f"^the build's list takes no {bundle}, which build.sh's record identifies the browser by$"
            ):
                scratch = Path(tempfile.mkdtemp(dir=self.root))
                copy_and_check_without(self.fixture, scratch, lambda name: name.startswith(f"{bundle}/"))

    def test_refuses_a_name_the_bundles_checksum_writes_escaped(self):
        for name in ("a\\b", "a\nb"):
            path = self.fixture.out / VERSIONED / "Resources" / name
            path.write_bytes(b"x")
            with self.subTest(name=name), self.assertRaisesRegex(
                pack.PackError, f"^{re.escape(repr(f'{VERSIONED}/Resources/{name}'))} is a name build.sh's checksum"
            ):
                self.fixture.pack()
            path.unlink()

    def test_refuses_a_malformed_mach_o_file_in_the_bundle_by_its_path_there(self):
        (self.fixture.out / VERSIONED / "Resources/cut").write_bytes(mach_o(1)[:20])
        with self.assertRaisesRegex(
            pack.PackError, f"^{re.escape(VERSIONED)}/Resources/cut is a Mach-O file whose header is cut short$"
        ):
            self.fixture.pack()

    def test_refuses_anything_in_the_bundle_but_a_file_a_folder_or_a_link(self):
        os.mkfifo(self.fixture.out / VERSIONED / "Resources/pipe")
        with self.assertRaisesRegex(
            pack.PackError, f"^{re.escape(VERSIONED)}/Resources/pipe is neither a file, a folder nor a link$"
        ):
            self.fixture.pack()

    def test_refuses_a_link_that_is_absolute_leaves_the_bundle_or_names_nothing_in_it(self):
        resources = f"{FRAMEWORK}/Resources"
        for target, refusal in (
            (str(self.fixture.out / VERSIONED / "Resources"), "outside Chromium.app"),
            ("../../../../../Chromium Helper.app", "outside Chromium.app"),
            ("../../../..", "outside Chromium.app"),
            ("Versions/Current/Nothing", "which is nothing in Chromium.app"),
        ):
            with self.subTest(target=target):
                self.fixture.relink(resources, target)
                with self.assertRaisesRegex(pack.PackError, f"{resources} links to {target}, {refusal}"):
                    self.fixture.pack()
                paths, status, error = self.list_paths()
                self.assertEqual((paths, status), ([], 1))
                self.assertIn(refusal, error)

    def test_refuses_a_link_that_leaves_the_bundle_through_another_link(self):
        # Shallow leads two folders up, inside the bundle. Escape's text,
        # read without following Shallow, stays inside the bundle, but the
        # system follows Shallow first and resolves it beyond the bundle.
        framework = self.fixture.out / FRAMEWORK
        (framework / "Shallow").symlink_to("../..")
        (framework / "Escape").symlink_to("Shallow/../../..")
        self.fixture.record()
        self.assertTrue((framework / "Escape").exists())
        with self.assertRaisesRegex(
            pack.PackError, re.escape(f"{FRAMEWORK}/Escape links to Shallow/../../.., outside Chromium.app")
        ):
            self.fixture.pack()

    def test_refuses_a_link_to_a_folder_that_holds_nothing(self):
        # A folder that holds only an empty one: the archive holds a folder
        # only as the one an entry is in, so the link would lead nowhere.
        (self.fixture.out / "Chromium.app/Contents/Empty/Nested").mkdir(parents=True)
        (self.fixture.out / "Chromium.app/Contents/ToEmpty").symlink_to("Empty")
        self.fixture.record()
        with self.assertRaisesRegex(
            pack.PackError, "Chromium.app/Contents/ToEmpty links to Empty, a folder that holds nothing"
        ):
            self.fixture.pack()

    def test_refuses_a_link_whose_target_enters_a_folder_only_to_leave_it(self):
        # Scratch, empty, is no folder the archive holds, so once unpacked
        # the target would not resolve, though it does in the build.
        resources = f"{FRAMEWORK}/Resources"
        (self.fixture.out / FRAMEWORK / "Scratch").mkdir()
        target = "Scratch/../Versions/Current/Resources"
        self.fixture.relink(resources, target)
        self.assertTrue((self.fixture.out / resources).exists())
        with self.assertRaisesRegex(
            pack.PackError,
            re.escape(f"{resources} links to {target}, which is not written in its shortest form, "
                      "Versions/Current/Resources"),
        ):
            self.fixture.pack()

    def test_strips_each_mach_o_file_into_a_file_of_its_own_name(self):
        # llvm-strip signs a Mach-O file the linker signed again by the name
        # of the file it writes, so that name must be the file's own.
        strip = self.fixture.src / pack.LLVM_STRIP
        real = strip.with_name("llvm-strip.real")
        strip.rename(real)
        log = self.root / "strip.log"
        strip.write_text(
            f"#!/bin/sh\nprintf '%s\\t%s\\n' \"$(basename \"$4\")\" \"$(basename \"$5\")\" >> '{log}'\n"
            f"exec '{real}' \"$@\"\n"
        )
        strip.chmod(0o755)
        self.fixture.pack()
        written = [line.split("\t") for line in log.read_text().splitlines()]
        self.assertEqual(len(written), len(MAC_BINARIES))
        for output, given in written:
            self.assertEqual(output, given)

    def test_names_a_file_strip_left_unreadable_by_its_path_in_the_archive(self):
        # A strip that succeeds and writes a Mach-O header cut short, so that
        # the reading after it refuses the copy, which lies in a scratch
        # folder, by the name it has in the archive.
        strip = self.fixture.src / pack.LLVM_STRIP
        strip.write_text("#!/bin/sh\nprintf '\\317\\372\\355\\376' > \"$4\"\n")
        strip.chmod(0o755)
        # Stripped in the order of their paths, so the packaging folder's first.
        with self.assertRaisesRegex(pack.PackError, f"^{PACKAGING}/dmg_tool is a Mach-O file whose header is cut short$"):
            self.fixture.pack()

    def test_keeps_a_file_named_as_a_binarys_stripped_copy_as_it_was_built(self):
        name = "Chromium.app/Contents/MacOS/Chromium.stripped"
        self.fixture.rebuilt(name, b"left beside the browser by a strip by hand")
        unpacked = self.unpacked(self.fixture.pack())
        self.assertEqual((unpacked / name).read_bytes(), b"left beside the browser by a strip by hand")
        self.assertIs(local_symbols_in(unpacked / "Chromium.app/Contents/MacOS/Chromium"), False)

    def test_refuses_a_pseudo_locales_folder(self):
        for folder in ("en_XA.lproj", "ar_XB_FEMININE.lproj"):
            with self.subTest(folder=folder):
                name = f"{VERSIONED}/Resources/{folder}/locale.pak"
                self.fixture.rebuilt(name, b"pseudo")
                try:
                    with self.assertRaisesRegex(pack.PackError, f"is in {folder}, a pseudo-locale's folder"):
                        self.fixture.pack()
                finally:
                    shutil.rmtree(self.fixture.out / VERSIONED / "Resources" / folder)
                    self.fixture.record()

    def test_refuses_a_list_that_takes_a_file_named_as_a_profile_before_copying_anything(self):
        for name in (f"{VERSIONED}/Resources/chrome-mac-arm.profdata", f"{VERSIONED}/Resources/X64.Profile"):
            with self.subTest(name=name):
                self.fixture.rebuilt(name, b"named as a profile")
                try:
                    before = set(self.root.iterdir())
                    expected = f"the build's list takes profiles for profile-guided optimization: {[name]}"
                    with self.assertRaisesRegex(pack.PackError, re.escape(expected)):
                        self.fixture.pack()
                    self.assertEqual(set(self.root.iterdir()), before)
                    paths, status, error = self.list_paths()
                    self.assertEqual((paths, status), ([], 1))
                    self.assertIn(expected, error)
                finally:
                    (self.fixture.out / name).unlink()
                    self.fixture.record()

    def test_refuses_and_removes_an_archive_that_holds_a_file_that_begins_as_a_profile(self):
        # Chromium's, an indexed LLVM profile, by its magic number, and V8's
        # by each kind of line it holds.
        heads = (b"\xfflprofi\x81", b"block,", b"block_count,", b"block_hint,", b"builtin_count,", b"builtin_hash,")
        name = f"{VERSIONED}/Resources/data.bin"
        for head in heads:
            with self.subTest(head=head):
                self.fixture.rebuilt(name, head + b"Builtin,1,2,3\n")
                try:
                    before = set(self.root.iterdir())
                    expected = f"holds profiles for profile-guided optimization: {[name]}"
                    with self.assertRaisesRegex(pack.PackError, re.escape(expected)):
                        self.fixture.pack()
                    self.assertEqual(set(self.root.iterdir()), before)
                finally:
                    (self.fixture.out / name).unlink()
                    self.fixture.record()

    def test_refuses_a_build_without_its_bundle_or_its_executable(self):
        executable = self.fixture.out / "Chromium.app/Contents/MacOS/Chromium"
        executable.unlink()
        self.fixture.record()
        with self.assertRaisesRegex(pack.PackError, "has no Chromium.app/Contents/MacOS/Chromium"):
            self.fixture.pack()
        shutil.rmtree(self.fixture.out / "Chromium.app")
        with self.assertRaisesRegex(pack.PackError, "has no Chromium.app: build chrome with build.sh"):
            self.fixture.pack()

    def test_refuses_a_record_naming_no_bundle_or_its_bundle_twice(self):
        record = self.fixture.out / "XRIO_CHROME_BUILD.txt"
        text = record.read_text()
        line = next(line for line in text.splitlines() if line.startswith("chrome_app "))
        record.write_text(text + line + "\n")
        with self.assertRaisesRegex(pack.PackError, "names no Chromium.app"):
            self.fixture.pack()
        # Without it, the record is a Linux build's, and names no chrome.
        record.write_text(text.replace(f"{line}\n", ""))
        with self.assertRaisesRegex(pack.PackError, "names no chrome: build chrome with build.sh"):
            self.fixture.pack()

    def test_refuses_a_file_built_after_its_record(self):
        os.utime(self.fixture.out / MAC_SCRIPT, (4_000_000_000, 4_000_000_000))
        with self.assertRaisesRegex(pack.PackError, "install.sh is newer than the build's record"):
            self.fixture.pack()

    def test_refuses_a_mach_o_file_its_strip_leaves_with_local_symbols(self):
        strip = self.fixture.src / pack.LLVM_STRIP
        strip.write_text('#!/bin/sh\ncp "$5" "$4"\n')
        before = set(self.root.iterdir())
        with self.assertRaisesRegex(pack.PackError, "is no Mach-O file without local symbols once stripped"):
            self.fixture.pack()
        self.assertEqual(set(self.root.iterdir()), before)

    def test_packs_a_helper_whose_strip_retains_the_linker_defined_executable_header(self):
        name = f"{HELPER}/Contents/MacOS/Chromium Helper (Renderer)"
        stripped = self.root / "stripped-helper"
        stripped.write_bytes(mach_o_with_header_symbol())
        strip = self.fixture.src / pack.LLVM_STRIP
        original = strip.with_name("llvm-strip.original")
        strip.rename(original)
        strip.write_text(
            f'#!/bin/sh\nif [ "${{5##*/}}" = "Chromium Helper (Renderer)" ]; then\n'
            f'  exec cp "{stripped}" "$4"\nfi\nexec "{original}" "$@"\n'
        )
        strip.chmod(0o755)

        unpacked = self.unpacked(self.fixture.pack())
        self.assertEqual((unpacked / name).read_bytes(), stripped.read_bytes())

    def test_takes_the_packaging_folder_beside_the_bundle_as_recorded(self):
        unpacked = self.unpacked(self.fixture.pack())
        self.assertEqual((unpacked / PACKAGING / "signing/pipeline.py").read_bytes(), b"# Chromium's signing pipeline")
        self.assertIs(local_symbols_in(unpacked / PACKAGING / "dmg_tool"), False)
        # As old as the record, so that only the folder's checksum tells it
        # apart.
        changed = self.fixture.out / PACKAGING / "app-entitlements.plist"
        changed.write_bytes(b"<plist>another</plist>")
        os.utime(changed, (1_000_000_000, 1_000_000_000))
        with self.assertRaisesRegex(pack.PackError, "Chromium Packaging is not the one build.sh recorded"):
            self.fixture.pack("other.tar.xz")

    def test_refuses_a_build_without_its_packaging_folder_or_a_record_that_names_none(self):
        record = self.fixture.out / "XRIO_CHROME_BUILD.txt"
        text = record.read_text()
        record.write_text("".join(line for line in text.splitlines(True) if not line.startswith("chrome_packaging ")))
        with self.assertRaisesRegex(pack.PackError, "names no Chromium Packaging: build chrome with build.sh"):
            self.fixture.pack()
        record.write_text(text)
        shutil.rmtree(self.fixture.out / PACKAGING)
        with self.assertRaisesRegex(pack.PackError, "has no Chromium Packaging: build chrome with build.sh"):
            self.fixture.pack()
        paths, status, error = self.list_paths()
        self.assertEqual((paths, status), ([], 1))
        self.assertIn("has no Chromium Packaging", error)

    def test_refuses_a_build_of_another_variant_than_release(self):
        # build.sh makes the packaging folder for a release build alone, so
        # a DCHECK build's record names none.
        record = self.fixture.out / "XRIO_CHROME_BUILD.txt"
        self.fixture.record(variant="dcheck")
        record.write_text("".join(line for line in record.read_text().splitlines(True)
                                  if not line.startswith("chrome_packaging ")))
        shutil.rmtree(self.fixture.out / PACKAGING)
        refusal = "is of a dcheck build for macOS, and pack.py packs a release one alone"
        with self.assertRaisesRegex(pack.PackError, refusal):
            self.fixture.pack(variant="dcheck")
        paths, status, error = self.list_paths()
        self.assertEqual((paths, status), ([], 1))
        self.assertIn(refusal, error)

    def test_runs_no_gn_and_reads_none_of_its_files(self):
        # The fixture's gn fails; and gn's files written after the build
        # change nothing of a bundle the record identifies.
        for name in ("args.gn", "build.ninja"):
            os.utime(self.fixture.out / name, (4_000_000_000, 4_000_000_000))
        self.assertEqual(set(files_of(self.fixture.pack())), MAC_EXPECTED)


# What signing adds to the stand-in app: the app's, the helper's and the
# framework version's seals, and the tickets stapled to the app and the
# helper.
SEALS = {
    "Chromium.app/Contents/_CodeSignature/CodeResources": b"the app's seal",
    f"{VERSIONED}/_CodeSignature/CodeResources": b"the framework's seal",
    f"{HELPER}/Contents/_CodeSignature/CodeResources": b"the helper's seal",
    "Chromium.app/Contents/CodeResources": b"the app's ticket",
    f"{HELPER}/Contents/CodeResources": b"the helper's ticket",
}
APP_FILES = {name for name in MAC_FILES if name.startswith("Chromium.app/")}
SIGNATURE = b"codesign's signature, longer than the linker's"


class SignedApp:
    """The stand-in macOS build's archive, and its app as a release signs it:
    each Mach-O file signed again, the Info.plist written again in another
    format, and the seals and tickets signing adds."""

    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.root = Path(self.folder.name)
        self.fixture = MacFixture(self.root)
        first_on_path(self, self.fixture.tools)
        self.unsigned = self.fixture.pack("unsigned.tar.xz")
        self.app = self.root / "signed-app"
        self.sign()

    def sign(self):
        """Writes the app of the unsigned archive into self.app as a release
        signs it."""
        with tarfile.open(self.unsigned, "r:xz") as tar:
            tar.extractall(self.app, members=[member for member in tar if member.name.startswith("Chromium.app")])
        for name in MAC_BINARIES.keys() & APP_FILES:
            (self.app / name).write_bytes(signed_again((self.app / name).read_bytes(), SIGNATURE))
        (self.app / pack.MAC_INFO_PLIST).write_bytes(plistlib.dumps(INFO, fmt=plistlib.FMT_BINARY))
        for name, data in SEALS.items():
            Fixture.write(self.app / name, data)

    def signed_tar(self):
        """A tar file of the signed app alone, as the release's job macos
        gives it."""
        path = self.root / "signed.tar"
        path.unlink(missing_ok=True)
        with tarfile.open(path, "w") as tar:
            tar.add(self.app / "Chromium.app", arcname="Chromium.app")
        return path


class MacSignedTest(SignedApp, unittest.TestCase):
    """pack.py --signed, on SignedApp's archive and app."""

    def pack_signed(self, name="signed.tar.xz"):
        archive = self.root / name
        return archive, pack.pack_signed(self.unsigned, self.signed_tar(), archive, self.fixture.repo)

    def test_refuses_a_signed_repack_of_an_older_archive_with_the_shader_cache(self):
        name = f"{VERSIONED}/Resources/gpu_shader_cache.bin"
        cache = b"precompiled shader cache"
        previous = pack.unpacked(self.unsigned, self.root / "previous")
        self.fixture.write(previous.folder / name, cache)
        previous.modes[name] = pack.REGULAR
        self.unsigned = self.root / "previous.tar.xz"
        pack.write(self.unsigned, previous.folder, previous.modes, previous.targets)
        self.fixture.write(self.app / name, cache)
        with self.assertRaisesRegex(pack.PackError, "holds the omitted ANGLE Metal shader cache"):
            self.pack_signed()

    def test_holds_the_signed_app_with_the_library_and_a_build_file_and_not_the_packaging_folder(self):
        archive, _ = self.pack_signed()
        library = {"personas/desktop-a.json", "personas/laptop-b.json", "xrio-build.json"}
        self.assertEqual(set(files_of(archive)), APP_FILES | set(SEALS) | library | ARCHIVE_LICENSES)
        self.assertEqual(links_of(archive), MAC_LINKS)
        with tarfile.open(archive, "r:xz") as tar:
            with tarfile.open(self.unsigned, "r:xz") as unsigned:
                for name in sorted(ARCHIVE_LICENSES):
                    with self.subTest(name=name):
                        self.assertEqual(tar.extractfile(name).read(), unsigned.extractfile(name).read())
            for name in sorted(APP_FILES | set(SEALS)):
                with self.subTest(name=name):
                    self.assertEqual(tar.extractfile(name).read(), (self.app / name).read_bytes())

    def test_names_a_mach_o_file_cut_short_by_its_path_in_the_app(self):
        name = "Chromium.app/Contents/MacOS/Chromium"
        refusal = f"{re.escape(name)} is a Mach-O file whose header is cut short$"
        # The signed app's copy, read through the whole comparison.
        signed = self.app / name
        whole = signed.read_bytes()
        signed.write_bytes(whole[:20])
        with self.assertRaisesRegex(pack.PackError, f"^the signed app is not the build's, signed: {refusal}"):
            self.pack_signed()
        signed.write_bytes(whole)
        # The build's copy, which no archive pack.py writes can hold, since
        # packing refuses it, read by the comparison of that one file.
        built = self.root / "built-cut-short"
        built.write_bytes(mach_o(1)[:20])
        with self.assertRaisesRegex(pack.PackError, f"^{refusal}"):
            pack.same_as_built(built, signed, name)

    def test_gives_the_unsigned_builds_version_variant_inputs_and_schema_and_an_identifier_of_its_own(self):
        archive, (build, _) = self.pack_signed()
        said, built = self.fixture.said(archive), self.fixture.said(self.unsigned)
        self.assertEqual(list(said), list(built))
        for key in ("version", "variant", "inputs", "personaSchema"):
            self.assertEqual(said[key], built[key])
        executable = {name for name in MAC_BINARIES if name in APP_FILES} | {MAC_SCRIPT}
        with tarfile.open(archive, "r:xz") as tar:
            entries = {name: f"{0o755 if name in executable else 0o644:o} {sha256(tar.extractfile(member).read())} {name}\n"
                       for name, member in files_of(archive).items() if name != "xrio-build.json"}
            for name, member in entries.items():
                self.assertEqual(tar.getmember(name).mode, 0o755 if name in executable else 0o644)
        entries.update({name: f"link {name}\0{target}\n" for name, target in MAC_LINKS.items()})
        lines = f"inputs {said['inputs']}\n" + "".join(entries[name] for name in sorted(entries))
        self.assertEqual((said["build"], build), (sha256(lines.encode())[:16], sha256(lines.encode())[:16]))
        self.assertNotEqual(said["build"], built["build"])

    def test_two_packings_of_one_signed_app_give_the_same_archive(self):
        first, _ = self.pack_signed("first.tar.xz")
        second, _ = self.pack_signed("second.tar.xz")
        self.assertEqual(first.read_bytes(), second.read_bytes())

    def test_refuses_an_app_that_is_not_the_builds_app_signed(self):
        executable = "Chromium.app/Contents/MacOS/Chromium"
        locale = f"{VERSIONED}/Resources/en.lproj/locale.pak"

        def change_at(name, at):
            data = bytearray((self.app / name).read_bytes())
            data[at] ^= 1
            (self.app / name).write_bytes(bytes(data))

        def move_signature(app):
            # One byte more before the signature, which then starts later,
            # with the segment that holds it one byte longer.
            data = bytearray((app / executable).read_bytes())
            start, _ = struct.unpack_from("<II", data, SIGNATURE_AT)
            data[start:start] = b"\0"
            struct.pack_into("<I", data, SIGNATURE_AT, start + 1)
            for at in (VIRTUAL_SIZE_AT, FILE_SIZE_AT):
                struct.pack_into("<Q", data, at, struct.unpack_from("<Q", data, at)[0] + 1)
            (app / executable).write_bytes(bytes(data))

        def relink(app):
            (app / FRAMEWORK / "Resources").unlink()
            (app / FRAMEWORK / "Resources").symlink_to(f"Versions/{VERSION}/Resources")

        for change, refusal in (
            (lambda app: change_at(executable, LINKED_HEAD), f"{executable} differs from the build's"),
            (lambda app: change_at(executable, 12), f"{executable} differs from the build's"),
            (move_signature, f"{executable} differs from the build's"),
            (lambda app: (app / locale).write_bytes(b"another"), f"{locale} differs from the build's"),
            (lambda app: (app / pack.MAC_INFO_PLIST).write_bytes(plistlib.dumps({**INFO, "CFBundleSignature": "????"})),
             "Chromium.app/Contents/Info.plist differs from the build's"),
            (lambda app: (app / pack.MAC_INFO_PLIST).write_bytes(b"<plist"),
             "Chromium.app/Contents/Info.plist differs from the build's"),
            # A plist's true and 1 are other types, though Python's == takes
            # them for equal.
            (lambda app: (app / pack.MAC_INFO_PLIST).write_bytes(plistlib.dumps({**INFO, "NSHighResolutionCapable": 1})),
             "Chromium.app/Contents/Info.plist differs from the build's"),
            (lambda app: Fixture.write(app / VERSIONED / "Resources/added.pak", b"added"),
             re.escape(f"it holds ['{VERSIONED}/Resources/added.pak'], which signing does not add")),
            (lambda app: Fixture.write(app / VERSIONED / "Resources/_CodeSignature/CodeResources", b"seal"),
             "which signing does not add"),
            (lambda app: Fixture.write(app / VERSIONED / "Resources/CodeResources", b"ticket"), "which signing does not add"),
            # Where a seal or a ticket would go, of an app or a framework
            # version the build does not hold.
            (lambda app: Fixture.write(app / VERSIONED / "Resources/Other.app/Contents/CodeResources", b"ticket"),
             "which signing does not add"),
            (lambda app: Fixture.write(app / VERSIONED / "Resources/Other.app/Contents/_CodeSignature/CodeResources", b"seal"),
             "which signing does not add"),
            (lambda app: Fixture.write(app / FRAMEWORK / "Versions/B/_CodeSignature/CodeResources", b"seal"),
             "which signing does not add"),
            (lambda app: Fixture.write(app / VERSIONED / "Helpers/Other.xpc/Contents/_CodeSignature/CodeResources", b"seal"),
             "which signing does not add"),
            (lambda app: (app / locale).unlink(), re.escape(f"it lacks ['{locale}']")),
            (relink, re.escape(f"its links differ from the build's: ['{FRAMEWORK}/Resources']")),
            (lambda app: (app / MAC_SCRIPT).chmod(0o644), f"{MAC_SCRIPT} has the mode 644, not 755 as built"),
            (lambda app: (app / f"{VERSIONED}/Resources/en_GB.lproj/locale.pak").chmod(0o755), "has the mode 755, not 644"),
        ):
            with self.subTest(refusal=refusal):
                shutil.rmtree(self.app)
                self.sign()
                change(self.app)
                tar = self.signed_tar()
                # So that a case that packs, wrongly, leaves the next its own.
                (self.root / "signed.tar.xz").unlink(missing_ok=True)
                before = set(self.root.iterdir())
                with self.assertRaisesRegex(pack.PackError, f"the signed app is not the build's, signed: .*{refusal}"):
                    pack.pack_signed(self.unsigned, tar, self.root / "signed.tar.xz", self.fixture.repo)
                self.assertEqual(set(self.root.iterdir()), before)

    def test_refuses_a_tar_file_that_holds_more_than_the_app_or_what_it_cannot_unpack_safely(self):
        def entry(name, kind=tarfile.REGTYPE, data=b"", target=""):
            info = tarfile.TarInfo(name)
            info.type, info.size, info.linkname = kind, len(data), target
            return info, io.BytesIO(data)

        outside = self.root / "outside"
        for entries, refusal in (
            ([entry("Chromium Packaging/signing/pipeline.py", data=b"x")], "holds what is not in Chromium.app"),
            ([entry("../escape", data=b"x")], "'../escape', which is not a relative path in its shortest form"),
            ([entry("/escape", data=b"x")], "which is not a relative path in its shortest form"),
            ([entry("Chromium.app/./x", data=b"x")], "which is not a relative path in its shortest form"),
            ([entry("Chromium.app/Out", tarfile.SYMTYPE, target=str(outside)), entry("Chromium.app/Out/x", data=b"x")],
             "holds Chromium.app/Out/x below a file or a link"),
            ([entry("Chromium.app/x", data=b"x"), entry("Chromium.app/x", data=b"y")], "holds Chromium.app/x twice"),
            ([entry("Chromium.app/Contents", tarfile.DIRTYPE), entry("Chromium.app/Contents", tarfile.DIRTYPE)],
             "holds Chromium.app/Contents twice"),
            ([entry("Chromium.app/x", tarfile.DIRTYPE), entry("Chromium.app/x", data=b"x")], "holds Chromium.app/x twice"),
            # A folder below a link, listed before the link.
            ([entry("Chromium.app/x/y", tarfile.DIRTYPE), entry("Chromium.app/x", tarfile.SYMTYPE, target="z")],
             "holds Chromium.app/x as a folder and as a file or a link"),
            ([entry("Chromium.app/x/y", data=b"x"), entry("Chromium.app/x", tarfile.SYMTYPE, target="z")],
             "holds Chromium.app/x as a folder and as a file or a link"),
            ([entry("Chromium.app/x", data=b"x"), entry("Chromium.app/y", tarfile.LNKTYPE, target="Chromium.app/x")],
             "holds Chromium.app/y, which is neither a file, a folder nor a link"),
        ):
            with self.subTest(refusal=refusal):
                tar = self.root / "made.tar"
                (self.root / "signed.tar.xz").unlink(missing_ok=True)
                with tarfile.open(tar, "w") as made:
                    for info, data in entries:
                        made.addfile(info, data)
                before = set(self.root.iterdir())
                with self.assertRaisesRegex(pack.PackError, re.escape(refusal)):
                    pack.pack_signed(self.unsigned, tar, self.root / "signed.tar.xz", self.fixture.repo)
                self.assertEqual(set(self.root.iterdir()), before)
                self.assertFalse(outside.exists())

    def test_refuses_an_unsigned_archive_that_pack_py_did_not_write_of_a_macos_build(self):
        for files, refusal in (
            ({"chrome": b"x", "xrio-build.json": b"{}"}, "is no archive of a macOS build that pack.py wrote"),
            ({"Chromium.app/Contents/MacOS/Chromium": b"x", "xrio-build.json": b"{}", "extra": b"x"},
             re.escape("is no archive of a macOS build that pack.py wrote: it holds ['extra']")),
            ({"Chromium.app/Contents/MacOS/Chromium": b"x", "xrio-build.json": b'{"version": "1"}'},
             "xrio-build.json gives no version, variant, inputs and Persona schema"),
            ({"Chromium.app/Contents/MacOS/Chromium": b"x", "xrio-build.json": b"not JSON"},
             "xrio-build.json gives no version, variant, inputs and Persona schema"),
        ):
            with self.subTest(refusal=refusal):
                self.unsigned = archive_of(self.root / "other.tar.xz", files)
                with self.assertRaisesRegex(pack.PackError, refusal):
                    self.pack_signed()
                self.unsigned.unlink()

    def test_refuses_to_write_over_a_file(self):
        archive = self.root / "signed.tar.xz"
        archive.write_bytes(b"there")
        with self.assertRaisesRegex(pack.PackError, "exists already"):
            pack.pack_signed(self.unsigned, self.signed_tar(), archive, self.fixture.repo)
        self.assertEqual(archive.read_bytes(), b"there")

    def test_says_what_it_wrote_and_why_it_refused(self):
        archive = self.root / "signed.tar.xz"
        command = [sys.executable, "-I", str(self.fixture.repo / "browser/tools/pack.py"),
                   "--signed", str(self.unsigned), str(self.signed_tar()), str(archive)]
        packed = subprocess.run(command, capture_output=True, text=True)
        existing = subprocess.run(command, capture_output=True, text=True)
        self.assertEqual((packed.returncode, existing.returncode), (0, 1))
        self.assertIn(f"archive {archive}: build {self.fixture.said(archive)['build']}, ", packed.stdout)
        self.assertEqual(existing.stderr, f"pack.py: {archive} exists already\n")


PLACE = REPOSITORY / "infra/release/place-signed.sh"
MAC_ARCHIVE = f"xrio-browser-{VERSION}-darwin-arm64.tar.xz"
LINUX_ARCHIVE = f"xrio-browser-{VERSION}-linux-x64.tar.xz"


class PlaceSignedMacTest(SignedApp, unittest.TestCase):
    """infra/release/place-signed.sh, as the release's list job runs it,
    with this pack.py, on SignedApp's archive and app, in a release folder
    as release-files.sh writes it."""

    def setUp(self):
        super().setUp()
        release_tools = self.fixture.repo / "infra/release"
        release_tools.mkdir(parents=True)
        for script in ("release-names.sh", "place-signed.sh"):
            shutil.copy(PLACE.parent / script, release_tools / script)
        self.place_signed = release_tools / PLACE.name
        self.release = self.root / "release"
        self.release.mkdir()
        shutil.copy(self.unsigned, self.release / MAC_ARCHIVE)
        (self.release / LINUX_ARCHIVE).write_bytes(b"linux")
        (self.release / "dbip-city-lite-2026-12.mmdb.gz").write_bytes(b"database")
        self.write_sums(LINUX_ARCHIVE, MAC_ARCHIVE)

    def write_sums(self, *names):
        with open(self.release / "SHA256SUMS", "w") as sums:
            subprocess.run(["sha256sum", "--binary", "--", *names], cwd=self.release, stdout=sums, check=True)

    def place(self, tar, name=MAC_ARCHIVE):
        return subprocess.run(["bash", str(self.place_signed), str(self.release), name, str(tar)], capture_output=True, text=True)

    def files(self):
        """Every file of the release folder, by name, and what else the
        folder beside it holds."""
        held = {path.name: path.read_bytes() for path in self.release.iterdir()}
        return held, sorted(path.name for path in self.root.iterdir())

    def test_puts_the_signed_archive_in_place_and_writes_its_sums_again_in_their_order(self):
        compliance = {
            f"{MAC_ARCHIVE.removesuffix('.tar.xz')}.notices.html": b"notices",
            f"{MAC_ARCHIVE.removesuffix('.tar.xz')}.spdx.json": b"SPDX document",
            f"xrio-browser-{VERSION}.source.tar.xz.part1": b"source part",
        }
        for name, contents in compliance.items():
            (self.release / name).write_bytes(contents)
        self.write_sums(LINUX_ARCHIVE, MAC_ARCHIVE, *compliance)
        tar = self.signed_tar()
        expected = self.root / "expected.tar.xz"
        pack.pack_signed(self.unsigned, tar, expected, self.fixture.repo)
        _, beside = self.files()
        placed = self.place(tar)
        self.assertEqual(placed.returncode, 0, placed.stderr)
        self.assertEqual((self.release / MAC_ARCHIVE).read_bytes(), expected.read_bytes())
        self.assertEqual((self.release / LINUX_ARCHIVE).read_bytes(), b"linux")
        sums = [line.split(" *") for line in (self.release / "SHA256SUMS").read_text().splitlines()]
        self.assertEqual(sums, [
            [sha256(b"linux"), LINUX_ARCHIVE],
            [sha256(expected.read_bytes()), MAC_ARCHIVE],
            *([sha256(contents), name] for name, contents in compliance.items()),
        ])
        for name, contents in compliance.items():
            self.assertEqual((self.release / name).read_bytes(), contents)
        self.assertEqual(self.files()[1], beside)

    def test_changes_nothing_when_pack_py_refuses_the_signed_app(self):
        Fixture.write(self.app / VERSIONED / "Resources/added.pak", b"added")
        tar = self.signed_tar()
        before = self.files()
        placed = self.place(tar)
        self.assertNotEqual(placed.returncode, 0)
        self.assertIn("which signing does not add", placed.stderr)
        self.assertEqual(self.files(), before)

    def test_refuses_a_name_an_archive_or_sums_it_cannot_place_and_changes_nothing(self):
        def rewrite(text):
            (self.release / "SHA256SUMS").write_text(text)

        sums = (self.release / "SHA256SUMS").read_text()
        for name, change, refusal in (
            (LINUX_ARCHIVE, None, "is not a macOS or Windows archive's name"),
            (f"../release/{MAC_ARCHIVE}", None, "is not a macOS or Windows archive's name"),
            (f"{MAC_ARCHIVE}.part", None, "is not a macOS or Windows archive's name"),
            (f"xrio-browser-{VERSION}-darwin-x64.tar.xz", None, "holds no archive"),
            (MAC_ARCHIVE, lambda: self.write_sums(LINUX_ARCHIVE), f"SHA256SUMS does not name {MAC_ARCHIVE}"),
            (MAC_ARCHIVE, lambda: rewrite(sums + "not a sum\n"), "a line sha256sum --binary does not write: not a sum"),
            (MAC_ARCHIVE, lambda: (self.release / LINUX_ARCHIVE).write_bytes(b"another"),
             "SHA256SUMS does not check against its archives"),
        ):
            with self.subTest(refusal=refusal, name=name):
                (self.release / LINUX_ARCHIVE).write_bytes(b"linux")
                rewrite(sums)
                if change:
                    change()
                tar = self.signed_tar()
                before = self.files()
                placed = self.place(tar, name)
                self.assertNotEqual(placed.returncode, 0)
                self.assertIn(refusal, placed.stderr)
                self.assertEqual(self.files(), before)


def der(tag, *parts):
    """The DER element of TAG whose content is PARTS, written one after
    another."""
    value = b"".join(parts)
    if len(value) < 0x80:
        return bytes([tag, len(value)]) + value
    octets = len(value).to_bytes((len(value).bit_length() + 7) // 8, "big")
    return bytes([tag, 0x80 | len(octets)]) + octets + value


def der_integer(number):
    return der(0x02, number.to_bytes(number.bit_length() // 8 + 1, "big"))


def der_oid(dotted):
    return der(0x06, pack.object_identifier(dotted))


def der_algorithm(dotted):
    return der(0x30, der_oid(dotted), der(0x05))


SHA256_OID = "2.16.840.1.101.3.4.2.1"
SHA256_WITH_RSA_OID = "1.2.840.113549.1.1.11"
SPC_INDIRECT_DATA_OID = "1.3.6.1.4.1.311.2.1.4"
# The DER of a SHA-256 DigestInfo up to its hash, as RFC 8017 gives it.
DIGEST_INFO = bytes.fromhex("3031300d060960864801650304020105000420")
SMALL_PRIMES = (3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37, 41, 43, 47)


def probable_prime(generator, bits):
    """A prime of BITS bits drawn from GENERATOR, by Miller and Rabin's test."""
    while True:
        candidate = generator.getrandbits(bits) | 1 << (bits - 1) | 1
        if any(candidate % small == 0 for small in SMALL_PRIMES):
            continue
        odd, twos = candidate - 1, 0
        while odd % 2 == 0:
            odd, twos = odd // 2, twos + 1
        for _ in range(24):
            power = pow(generator.randrange(2, candidate - 1), odd, candidate)
            if power in (1, candidate - 1):
                continue
            for _ in range(twos - 1):
                power = pow(power, 2, candidate)
                if power == candidate - 1:
                    break
            else:
                break
        else:
            return candidate


class TestKey:
    """An RSA key of 1024 bits for a test alone, the same for the same
    SEED, which signs as PKCS #1 v1.5 with SHA-256 does."""

    def __init__(self, seed):
        generator = random.Random(seed)
        self.exponent = 65537
        while True:
            first, second = probable_prime(generator, 512), probable_prime(generator, 512)
            totient = (first - 1) * (second - 1)
            if first != second and math.gcd(self.exponent, totient) == 1:
                break
        self.modulus = first * second
        self.private = pow(self.exponent, -1, totient)

    def sign(self, data):
        size = (self.modulus.bit_length() + 7) // 8
        info = DIGEST_INFO + hashlib.sha256(data).digest()
        encoded = b"\0\1" + b"\xff" * (size - 3 - len(info)) + b"\0" + info
        return pow(int.from_bytes(encoded, "big"), self.private, self.modulus).to_bytes(size, "big")


class TestCertificate:
    """A self-signed code-signing certificate for a test alone, named NAME,
    of the key of SEED, with its record in certificate.txt's form."""

    def __init__(self, name, seed, serial):
        self.key = TestKey(seed)
        self.serial = serial
        self.name = der(0x30, der(0x31, der(0x30, der_oid("2.5.4.3"), der(0x0C, name.encode()))))
        rsa = der(0x30, der_integer(self.key.modulus), der_integer(self.key.exponent))
        public = der(0x30, der_algorithm("1.2.840.113549.1.1.1"), der(0x03, b"\0" + rsa))
        validity = der(0x30, der(0x17, b"261201000000Z"), der(0x17, b"271201000000Z"))
        body = der(0x30, der(0xA0, der_integer(2)), der_integer(serial), der_algorithm(SHA256_WITH_RSA_OID),
                   self.name, validity, self.name, public)
        self.der = der(0x30, body, der_algorithm(SHA256_WITH_RSA_OID), der(0x03, b"\0" + self.key.sign(body)))

    def record(self, path):
        """Writes the certificate's record to PATH, as
        new-test-certificate.ps1 writes one, with Windows' line ends."""
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes("".join(f"{line}\r\n" for line in (
            f"sha1={hashlib.sha1(self.der).hexdigest().upper()}",
            f"sha256={hashlib.sha256(self.der).hexdigest().upper()}",
            "subject=CN=Xrio signing test", "issuer=CN=Xrio signing test", "timestamp=http://time.certum.pl",
        )).encode())
        return path


# The test's certificates: the one a record names, another, and the
# signing key of a third party who puts the first one's certificate in
# their signature.
SIGNER = TestCertificate("Xrio signing test", 1836, 41)
OTHER = TestCertificate("Xrio signing test, another", 1837, 42)


def attribute(dotted, *values):
    return der(0x30, der_oid(dotted), der(0x31, *values))


def time_stamp(imprint):
    """An RFC 3161 token that dates IMPRINT, as the time stamp server
    answers, its own signature left out, which no check here reads."""
    info = der(0x30, der_integer(1), der_oid("1.2.3.4"), der(0x30, der_algorithm(SHA256_OID), der(0x04, imprint)),
               der_integer(7), der(0x18, b"20261222000000Z"))
    content = der(0x30, der_oid("1.2.840.113549.1.9.16.1.4"), der(0xA0, der(0x04, info)))
    signed = der(0x30, der_integer(3), der(0x31, der_algorithm(SHA256_OID)), content, der(0x31))
    return der(0x30, der_oid("1.2.840.113549.1.7.2"), der(0xA0, signed))


def authenticode_signed(data, signer=SIGNER, *, key=None, of=None, stamped=True, stamp_of=None, unsigned=b"",
                        padding=None, after=b"", algorithms=None, parts=None):
    """DATA, a PE file, signed as signtool signs one with /fd sha256 and an
    RFC 3161 time stamp, by SIGNER's certificate, with its KEY in place of
    the certificate's, for the bytes OF in place of DATA's where given, with
    the time stamp of the signature STAMP_OF where given, or none unless
    STAMPED, with the attributes UNSIGNED beside it, with PADDING in place
    of the zero bytes before the table, AFTER at the table's end, and
    ALGORITHMS as the SignedData's digest algorithms where given. PARTS, a
    dict where given, gets the DER of what the signer signs and is checked
    by: the content, the signed attributes and the signature."""
    padded = data + (padding if padding is not None else bytes(-len(data) % 8))
    entry = pack.certificate_entry(lambda offset, length: data[offset : offset + length])
    hashed = of if of is not None else padded
    digest = hashlib.sha256(hashed[: entry.checksum] + hashed[entry.checksum + 4 : entry.entry] + hashed[entry.entry + 8 :])
    image = der(0x30, der_oid("1.3.6.1.4.1.311.2.1.15"), der(0x30, der(0x03, b"\0"), der(0xA0, der(0xA2, der(0x80)))))
    indirect = image + der(0x30, der_algorithm(SHA256_OID), der(0x04, digest.digest()))
    attributes = sorted((
        attribute("1.2.840.113549.1.9.3", der_oid(SPC_INDIRECT_DATA_OID)),
        attribute("1.2.840.113549.1.9.4", der(0x04, hashlib.sha256(indirect).digest())),
        attribute("1.3.6.1.4.1.311.2.1.12", der(0x30)),
    ))
    signature = (key or signer.key).sign(der(0x31, *attributes))
    if parts is not None:
        parts.update(indirect=der(0x30, indirect), attributes=der(0xA0, *attributes), signature=der(0x04, signature))
    stamps = attribute("1.3.6.1.4.1.311.3.3.1", time_stamp(hashlib.sha256(stamp_of or signature).digest())) if stamped else b""
    fields = [der_integer(1), der(0x30, signer.name, der_integer(signer.serial)), der_algorithm(SHA256_OID),
              der(0xA0, *attributes), der_algorithm("1.2.840.113549.1.1.1"), der(0x04, signature)]
    if stamps or unsigned:
        fields.append(der(0xA1, stamps, unsigned))
    signed_data = der(0x30, der_integer(1), algorithms if algorithms is not None else der(0x31, der_algorithm(SHA256_OID)),
                      der(0x30, der_oid(SPC_INDIRECT_DATA_OID), der(0xA0, der(0x30, indirect))),
                      der(0xA0, signer.der, OTHER.der if signer is not OTHER else SIGNER.der), der(0x31, der(0x30, *fields)))
    content = der(0x30, der_oid("1.2.840.113549.1.7.2"), der(0xA0, signed_data)) + after
    table = struct.pack("<IHH", 8 + len(content), 0x0200, 0x0002) + content
    table += bytes(-len(table) % 8)
    file = bytearray(padded + table)
    struct.pack_into("<I", file, entry.checksum, 0x5EED)
    struct.pack_into("<II", file, entry.entry, len(padded), len(table))
    return bytes(file)


# The release's certificate record, and its thumbprints as its own lines
# give them, read here apart from pack.py's reader, so that the tests hold
# whichever certificate the record names, a renewed one too.
RELEASE_RECORD = REPOSITORY / "infra/release/windows/certificate.txt"
RELEASE_THUMBPRINTS = tuple(
    next(line.split("=", 1)[1].lower() for line in RELEASE_RECORD.read_text().splitlines() if line.startswith(f"{key}="))
    for key in ("sha1", "sha256")
)


class AuthenticodeTest(unittest.TestCase):
    """The parts of the Authenticode reader that the signed packing's tests
    below do not reach through its interface."""

    def test_encodes_object_identifiers_as_der_does(self):
        self.assertEqual(pack.object_identifier("2.16.840.1.101.3.4.2.1").hex(), "608648016503040201")
        self.assertEqual(pack.object_identifier("1.3.6.1.4.1.311.2.1.4").hex(), "2b0601040182370201" "04")

    def test_refuses_lengths_der_does_not_write(self):
        for data, refusal in (
            (b"\x30\x80\x00\x00", "a length DER does not write"),
            (b"\x30\x81\x05abcde", "a length DER does not write"),
            (b"\x30\x82\x00\x05abcde", "a length DER does not write"),
            (b"\x30\x05abc", "an element cut short"),
            (b"\x30\x82\x01", "an element cut short"),
            (b"\x30\x81", "an element cut short"),
            (b"\x1f\x01\x00", "a tag number past 30, which this reader does not take"),
        ):
            with self.subTest(data=data), self.assertRaisesRegex(pack.PackError, re.escape(refusal)):
                pack.der_element(data, 0)

    def test_reads_a_certificate_record_as_certificate_txt_gives_one(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "certificate.txt"
            path.write_text(
                "# A certificate's record.\nsha1=0123456789ABCDEF0123456789ABCDEF01234567\n"
                f"sha256={'89ABCDEF' * 8}\nsubject=CN=Someone\ntimestamp=http://time.example\n"
            )
            self.assertEqual(pack.read_certificate_record(path),
                             pack.Thumbprints("0123456789abcdef0123456789abcdef01234567", "89abcdef" * 8))
            self.assertEqual(pack.read_certificate_record(RELEASE_RECORD), pack.Thumbprints(*RELEASE_THUMBPRINTS))
            for text, refusal in (
                ("# a comment\n", "gives no SHA-1 and SHA-256 thumbprint"),
                ("sha1=0123456789ABCDEF0123456789ABCDEF01234567\nsha256=88\n", "gives no SHA-1 and SHA-256 thumbprint"),
                ("sha1=a\nsha1=b\n", "a key=value given once: sha1=b"),
                ("thumbprint\n", "a key=value given once: thumbprint"),
            ):
                with self.subTest(text=text):
                    path.write_text(text)
                    with self.assertRaisesRegex(pack.PackError, re.escape(refusal)):
                        pack.read_certificate_record(path)


def certificate_table(signed):
    """The certificate table of SIGNED, a PE file, and the SHA-256 of the
    file as Authenticode hashes it."""
    entry = pack.certificate_entry(lambda offset, length: signed[offset : offset + length])
    hashed = signed[: entry.checksum] + signed[entry.checksum + 4 : entry.entry] + signed[entry.entry + 8 : entry.offset]
    return signed[entry.offset :], hashlib.sha256(hashed).digest()


def der_tree(generator, depth):
    """A DER element drawn from GENERATOR: a constructed one of up to four
    others while DEPTH lasts, or a primitive one of up to 300 octets, so
    that lengths of one, two and three octets are each drawn."""
    if depth and generator.random() < 0.5:
        return der(generator.choice((0x30, 0x31, 0xA0, 0xA1)), *(der_tree(generator, depth - 1) for _ in range(generator.randrange(5))))
    return der(generator.choice((0x02, 0x04, 0x06, 0x80)), generator.randbytes(generator.choice((0, 1, 127, 128, 255, 256, 300))))


def read_tree(element):
    """ELEMENT, read by pack.py's reader, as nested tuples of its tag and
    its content: its fields where it is constructed."""
    if element.tag & 0x20:
        return element.tag, [read_tree(field) for field in pack.der_fields(element, element.tag, "tree")]
    return element.tag, element.value


def written_tree(data):
    """DATA, an element der_tree() wrote, as read_tree() gives one, read
    from the encoding itself."""
    tag, length, at = data[0], data[1], 2
    if length & 0x80:
        count = length & 0x7F
        length, at = int.from_bytes(data[2 : 2 + count], "big"), 2 + count
    value = data[at : at + length]
    if not tag & 0x20:
        return tag, value
    fields, offset = [], 0
    while offset < len(value):
        field = written_tree(value[offset:])
        fields.append(field)
        offset += element_size(value[offset:])
    return tag, fields


def element_size(data):
    """The size of the DER element at the start of DATA, header included."""
    length, at = data[1], 2
    if length & 0x80:
        count = length & 0x7F
        length, at = int.from_bytes(data[2 : 2 + count], "big"), 2 + count
    return at + length


class AuthenticodePropertyTest(unittest.TestCase):
    """The DER and Authenticode readers on generated input: every element
    der_tree() writes is read back as written, and every change to a
    signature is refused, or passes only outside what the signer signs and
    is checked by, and never fails with anything but a PackError."""

    def test_reads_back_every_generated_element_as_it_was_written(self):
        generator = random.Random(2836)
        for _ in range(300):
            data = der_tree(generator, 3)
            element, end = pack.der_element(data, 0)
            self.assertEqual((end, element.whole), (len(data), data))
            self.assertEqual(read_tree(element), written_tree(data))
            with self.assertRaises(pack.PackError):
                pack.der_element(data[: generator.randrange(len(data))], 0)

    def test_refuses_every_change_to_what_the_signer_signs_and_fails_with_a_pack_error_alone(self):
        parts = {}
        table, digest = certificate_table(authenticode_signed(portable_executable(False) + b"stand-in", parts=parts))
        thumbprints = pack.Thumbprints(hashlib.sha1(SIGNER.der).hexdigest(), hashlib.sha256(SIGNER.der).hexdigest())
        pack.check_authenticode(table, digest, thumbprints)
        held = [(table.find(part), table.find(part) + len(part)) for part in (*parts.values(), SIGNER.der)]
        self.assertTrue(all(start > 0 for start, _ in held))
        generator = random.Random(1836)
        for case in range(600):
            at = generator.randrange(len(table))
            changed = {
                "flip": lambda: table[:at] + bytes([table[at] ^ 1 << generator.randrange(8)]) + table[at + 1 :],
                "cut": lambda: table[:at],
                "insert": lambda: table[:at] + bytes([generator.randrange(256)]) + table[at:],
                "delete": lambda: table[:at] + table[at + 1 :],
            }
            kind = generator.choice(sorted(changed))
            mutated = changed[kind]()
            with self.subTest(case=case, kind=kind, at=at):
                try:
                    pack.check_authenticode(mutated, digest, thumbprints)
                except pack.PackError:
                    continue
                self.assertNotIn(kind, ("cut", "insert", "delete"))
                self.assertFalse(any(start <= at < end for start, end in held), "a change to what the signer signs passed")

    def test_refuses_an_empty_digest_algorithm_with_a_pack_error(self):
        table, digest = certificate_table(authenticode_signed(portable_executable(False), algorithms=der(0x31, der(0x30))))
        thumbprints = pack.Thumbprints(hashlib.sha1(SIGNER.der).hexdigest(), hashlib.sha256(SIGNER.der).hexdigest())
        with self.assertRaisesRegex(pack.PackError, "its signature's digest algorithm is not SHA-256"):
            pack.check_authenticode(table, digest, thumbprints)


# The files the release signs, which the stand-in archive holds as PE files,
# each of another length, some of them not a multiple of eight.
SIGNED_FILES = [
    line for line in (REPOSITORY / "infra/release/windows/signed-files.txt").read_text().splitlines()
    if line and not line.startswith("#")
]
WINDOWS_OTHER_FILES = {
    "locales/en-US.pak": b"locale", "resources.pak": b"resources", "LICENSE": b"license", "NOTICE": b"notice",
    "THIRD_PARTY_NOTICES.html": b"notices", "xrio-browser.spdx.json": b"{}", "personas/desktop-a.json": b"{}",
}


class SignedWindows:
    """A Windows build's archive as pack() writes one, its PE files
    stand-ins of each listed name, and those files as the release's job
    windows gives them, signed by SIGNER's certificate, whose record is
    self.record."""

    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.root = Path(self.folder.name)
        self.built = {name: portable_executable(False) + name.encode() * (index + 1) for index, name in enumerate(SIGNED_FILES)}
        tree = self.root / "tree"
        modes = {}
        for name, data in {**self.built, **WINDOWS_OTHER_FILES}.items():
            Fixture.write(tree / name, data)
            modes[name] = pack.EXECUTABLE if name in self.built else pack.REGULAR
        build = pack.payload_identifier("0123456789abcdef", tree, modes, {})
        said = {"version": VERSION, "build": build, "variant": "release", "inputs": "0123456789abcdef", "personaSchema": 1}
        (tree / pack.BUILD_FILE).write_text(json.dumps(said, indent=2) + "\n")
        modes[pack.BUILD_FILE] = pack.REGULAR
        self.unsigned = self.root / "unsigned.tar.xz"
        pack.write(self.unsigned, tree, modes, {})
        self.record = SIGNER.record(self.root / "certificate.txt")
        self.signed = {name: authenticode_signed(data) for name, data in self.built.items()}

    def signed_tar(self, files=None):
        """A tar file of FILES, by default self.signed, as Windows' tar writes
        the folder that holds them, from inside it."""
        folder = self.root / "files"
        shutil.rmtree(folder, ignore_errors=True)
        for name, data in (self.signed if files is None else files).items():
            Fixture.write(folder / name, data)
        path = self.root / "signed.tar"
        path.unlink(missing_ok=True)
        with tarfile.open(path, "w") as tar:
            tar.add(folder, arcname=".")
        return path


class WindowsSignedTest(SignedWindows, unittest.TestCase):
    """pack.py --signed with a certificate's record, on SignedWindows'
    archive and files."""

    def pack_signed(self, files=None, record=None, name="signed.tar.xz"):
        archive = self.root / name
        return archive, pack.pack_signed_windows(self.unsigned, self.signed_tar(files), archive, record or self.record)

    def refused(self, refusal, files=None, record=None):
        """Asserts that the packing of FILES, signed by the certificate of
        RECORD, is refused with REFUSAL and leaves nothing behind."""
        tar = self.signed_tar(files)
        before = set(self.root.iterdir())
        with self.assertRaisesRegex(pack.PackError, refusal):
            pack.pack_signed_windows(self.unsigned, tar, self.root / "signed.tar.xz", record or self.record)
        self.assertEqual(set(self.root.iterdir()), before)

    def with_file(self, name, data):
        return {**self.signed, name: data}

    def test_holds_the_unsigned_archive_byte_for_byte_but_the_signed_files_and_the_build_identifier(self):
        archive, (build, sizes) = self.pack_signed()
        with tarfile.open(self.unsigned, "r:xz") as before, tarfile.open(archive, "r:xz") as after:
            old, new = before.getmembers(), after.getmembers()
            self.assertEqual([member.name for member in old], [member.name for member in new])
            for first, second in zip(old, new):
                self.assertEqual((first.mode, first.type, first.mtime, first.uid, first.uname),
                                 (second.mode, second.type, second.mtime, second.uid, second.uname))
                if not first.isfile():
                    continue
                data = after.extractfile(second).read()
                if first.name in self.signed:
                    self.assertEqual(data, self.signed[first.name])
                elif first.name == pack.BUILD_FILE:
                    said = json.loads(before.extractfile(first).read())
                    self.assertEqual(json.loads(data), {**said, "build": build})
                    self.assertNotEqual(build, said["build"])
                else:
                    self.assertEqual(data, before.extractfile(first).read())
        tree = pack.unpacked(archive, self.root / "unpacked")
        shipped = {name: mode for name, mode in tree.modes.items() if name != pack.BUILD_FILE}
        self.assertEqual(pack.payload_identifier("0123456789abcdef", tree.folder, shipped, {}), build)
        self.assertEqual(set(sizes), set(tree.modes))
        again, _ = self.pack_signed(name="again.tar.xz")
        self.assertEqual(again.read_bytes(), archive.read_bytes())

    def test_refuses_files_that_are_unsigned_or_signed_by_another_certificate(self):
        self.refused("chrome.dll is not signed", self.with_file("chrome.dll", self.built["chrome.dll"]))
        other = hashlib.sha1(OTHER.der).hexdigest()
        self.refused(f"chrome.exe: it is signed by the certificate {other}, not {hashlib.sha1(SIGNER.der).hexdigest()}",
                     self.with_file("chrome.exe", authenticode_signed(self.built["chrome.exe"], OTHER)))

    def test_names_the_thumbprint_that_differs_when_only_the_sha256_does(self):
        record = self.root / "typo.txt"
        record.write_text(self.record.read_text().replace(f"sha256={hashlib.sha256(SIGNER.der).hexdigest().upper()}",
                                                          f"sha256={'0' * 64}"))
        self.refused(f"chrome.exe: its signer's certificate {hashlib.sha1(SIGNER.der).hexdigest()} has the SHA-256 "
                     f"thumbprint {hashlib.sha256(SIGNER.der).hexdigest()}, not {'0' * 64}", record=record)

    def test_refuses_a_file_signed_by_another_key_with_the_certificate_in_its_signature(self):
        forged = authenticode_signed(self.built["chrome.exe"], key=OTHER.key)
        self.refused("chrome.exe: its signature is not one its signer's key made", self.with_file("chrome.exe", forged))

    def test_refuses_a_file_whose_signature_is_of_other_bytes(self):
        other = bytearray(self.built["chrome.exe"])
        other[200] ^= 1
        self.refused("chrome.exe: its signature is of other bytes than the file's",
                     self.with_file("chrome.exe", authenticode_signed(self.built["chrome.exe"], of=bytes(other))))

    def test_refuses_a_file_changed_beyond_what_signing_changes(self):
        signed = self.signed["chrome.exe"]
        for changed, why in (
            (signed[:100] + bytes([signed[100] ^ 1]) + signed[101:], "a byte of the build's"),
            (signed[:60] + b"\x80\0\0\0" + signed[64:], "where its header starts"),
        ):
            with self.subTest(why=why):
                self.refused("chrome.exe as signed (differs from the build's|is not the build's PE file)",
                             self.with_file("chrome.exe", changed))
        name = next(name for name, data in self.built.items() if len(data) % 8)
        self.refused(f"{name} as signed differs from the build's",
                     self.with_file(name, authenticode_signed(self.built[name], padding=b"\1" * (-len(self.built[name]) % 8))))
        self.refused(f"{name}'s certificate table is not where signing appends one",
                     self.with_file(name, authenticode_signed(self.built[name], padding=bytes(8 - len(self.built[name]) % 8 + 8))))

    def test_refuses_a_signature_with_more_than_signing_writes_or_without_its_time_stamp(self):
        data = self.built["chrome.exe"]
        nested = attribute("1.3.6.1.4.1.311.2.4.1", der(0x30))
        for signed, refusal in (
            (authenticode_signed(data, stamped=False), "its signature has other than one RFC 3161 time stamp and nothing else unsigned"),
            (authenticode_signed(data, unsigned=nested), "its signature has other than one RFC 3161 time stamp and nothing else unsigned"),
            (authenticode_signed(data, stamp_of=b"another signature"), "its signature's time stamp is of another signature"),
            (authenticode_signed(data, after=b"\1"), "its certificate table holds more than its signature"),
        ):
            with self.subTest(refusal=refusal):
                self.refused(f"chrome.exe: {re.escape(refusal)}", self.with_file("chrome.exe", signed))

    def test_names_each_refused_file_once(self):
        files = {**self.signed, "chrome.dll": self.built["chrome.dll"], "chrome.exe": self.built["chrome.exe"]}
        tar = self.signed_tar(files)
        with self.assertRaises(pack.PackError) as refusal:
            pack.pack_signed_windows(self.unsigned, tar, self.root / "signed.tar.xz", self.record)
        message = str(refusal.exception)
        self.assertTrue(message.startswith(f"the signed files are not the build's, signed by {hashlib.sha1(SIGNER.der).hexdigest()}: "))
        self.assertEqual((message.count("chrome.dll is not signed"), message.count("chrome.exe is not signed")), (1, 1))

    def test_refuses_a_tar_file_of_other_files_than_the_archives_pe_files(self):
        extra = {**self.signed, "extra.dll": self.signed["chrome.dll"]}
        missing = {name: data for name, data in self.signed.items() if name != "ffmpeg.dll"}
        for files in (extra, missing):
            with self.subTest(files=sorted(files)):
                self.refused("not the archive's PE files", files)

    def test_refuses_a_tar_file_not_as_the_job_windows_writes_it(self):
        def entry(name, kind=tarfile.REGTYPE, data=b"", target=""):
            info = tarfile.TarInfo(name)
            info.type, info.size, info.linkname = kind, len(data), target
            return info, io.BytesIO(data)

        for entries, refusal in (
            ([entry("chrome.exe", data=b"x")], "holds 'chrome.exe', which is no file of the folder"),
            ([entry("./sub/chrome.exe", data=b"x")], "holds './sub/chrome.exe', which is no file of the folder"),
            ([entry("./chrome.exe", tarfile.SYMTYPE, target="chrome.dll")], "holds './chrome.exe', which is no file"),
            ([entry("./..", tarfile.DIRTYPE)], r"holds '\./\.\.', which is no file"),
            ([entry("./chrome.exe", data=b"x"), entry("./chrome.exe", data=b"x")], "holds chrome.exe twice"),
        ):
            with self.subTest(refusal=refusal):
                tar = self.root / "made.tar"
                with tarfile.open(tar, "w") as made:
                    for info, data in entries:
                        made.addfile(info, data)
                with self.assertRaisesRegex(pack.PackError, refusal):
                    pack.pack_signed_windows(self.unsigned, tar, self.root / "signed.tar.xz", self.record)
                self.assertFalse((self.root / "signed.tar.xz").exists())

    def test_refuses_an_unsigned_archive_that_pack_py_did_not_write_of_a_windows_build(self):
        def other_bytes(tree):
            (tree.folder / "resources.pak").write_bytes(b"other")

        def build_file_on_one_line(tree):
            said = json.loads((tree.folder / pack.BUILD_FILE).read_text())
            (tree.folder / pack.BUILD_FILE).write_text(json.dumps(said) + "\n")

        def without_chrome_exe(tree):
            tree.modes.pop("chrome.exe")

        original = self.unsigned
        for change, refusal in (
            (other_bytes, "xrio-build.json does not identify its files as pack.py writes it"),
            (build_file_on_one_line, "xrio-build.json does not identify its files as pack.py writes it"),
            (without_chrome_exe, "is no archive of a Windows build that pack.py wrote"),
        ):
            with self.subTest(refusal=refusal):
                tree = pack.unpacked(original, self.root / "changed")
                change(tree)
                self.unsigned = self.root / "changed.tar.xz"
                pack.write(self.unsigned, tree.folder, tree.modes, tree.targets)
                shutil.rmtree(tree.folder)
                self.refused(refusal)
                self.unsigned.unlink()

    def test_says_what_it_wrote_and_why_it_refused(self):
        archive = self.root / "signed.tar.xz"
        command = [sys.executable, "-I", str(TOOL), "--signed", "--certificate", str(self.record),
                   str(self.unsigned), str(self.signed_tar()), str(archive)]
        packed = subprocess.run(command, capture_output=True, text=True)
        self.assertEqual(packed.returncode, 0, packed.stderr)
        build = json.loads(tarfile.open(archive, "r:xz").extractfile(pack.BUILD_FILE).read())["build"]
        self.assertIn(f"archive {archive}: build {build}, ", packed.stdout)
        archive.unlink()
        command[5] = str(RELEASE_RECORD)
        refused = subprocess.run(command, capture_output=True, text=True)
        self.assertEqual(refused.returncode, 1)
        self.assertIn(f"it is signed by the certificate {hashlib.sha1(SIGNER.der).hexdigest()}, "
                      f"not {RELEASE_THUMBPRINTS[0]}", refused.stderr)
        self.assertFalse(archive.exists())


class CheckSameButTest(unittest.TestCase):
    """check_same_but(), which reads a signed archive against its unsigned
    one entry by entry."""

    def test_refuses_an_archive_that_differs_but_in_the_names_given(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            files = {"a.dll": b"a", "b.pak": b"b", "c/d.pak": b"d"}

            def written(name, changed=None, modes=None):
                tree = root / name
                for path, data in {**files, **(changed or {})}.items():
                    Fixture.write(tree / path, data)
                archive = root / f"{name}.tar.xz"
                pack.write(archive, tree, {path: pack.REGULAR for path in {**files, **(changed or {})}} | (modes or {}), {})
                return archive

            unsigned = written("unsigned")
            pack.check_same_but(unsigned, written("signed", {"a.dll": b"signed a"}), {"a.dll"})
            for archive, refusal in (
                (written("bytes", {"b.pak": b"c"}), "holds b.pak with other bytes"),
                (written("size", {"b.pak": b"bb"}), "holds b.pak with other bytes"),
                (written("mode", modes={"b.pak": pack.EXECUTABLE}), "holds b.pak with another header"),
                (written("more", {"e.pak": b"e"}), "does not hold .*'s entries in its order"),
            ):
                with self.subTest(refusal=refusal), self.assertRaisesRegex(pack.PackError, refusal):
                    pack.check_same_but(unsigned, archive, {"a.dll"})


WINDOWS_ARCHIVE = f"xrio-browser-{VERSION}-win32-x64.tar.xz"


class PlaceSignedWindowsTest(SignedWindows, unittest.TestCase):
    """infra/release/place-signed.sh, as the release's list job runs it, on
    SignedWindows' archive and files, in a release folder as
    release-files.sh writes it, with the certificate's record beside the
    script as the repository has the release's."""

    def setUp(self):
        super().setUp()
        repo = self.root / "repo"
        for name in ("browser/tools/pack.py", "infra/release/release-names.sh", "infra/release/place-signed.sh"):
            (repo / name).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy(REPOSITORY / name, repo / name)
        self.place_signed = repo / "infra/release/place-signed.sh"
        self.certificate = repo / "infra/release/windows/certificate.txt"
        self.certificate.parent.mkdir()
        self.release = self.root / "release"
        self.release.mkdir()
        shutil.copy(self.unsigned, self.release / WINDOWS_ARCHIVE)
        (self.release / LINUX_ARCHIVE).write_bytes(b"linux")
        with open(self.release / "SHA256SUMS", "w") as sums:
            subprocess.run(["sha256sum", "--binary", "--", LINUX_ARCHIVE, WINDOWS_ARCHIVE], cwd=self.release, stdout=sums, check=True)

    def place(self, tar):
        return subprocess.run(["bash", str(self.place_signed), str(self.release), WINDOWS_ARCHIVE, str(tar)],
                              capture_output=True, text=True)

    def files(self):
        return {path.name: path.read_bytes() for path in self.release.iterdir()}, sorted(path.name for path in self.root.iterdir())

    def test_puts_the_archive_signed_by_the_certificate_beside_it_in_place(self):
        shutil.copy(self.record, self.certificate)
        expected = self.root / "expected.tar.xz"
        tar = self.signed_tar()
        pack.pack_signed_windows(self.unsigned, tar, expected, self.record)
        placed = self.place(tar)
        self.assertEqual(placed.returncode, 0, placed.stderr)
        self.assertEqual((self.release / WINDOWS_ARCHIVE).read_bytes(), expected.read_bytes())
        sums = [line.split(" *") for line in (self.release / "SHA256SUMS").read_text().splitlines()]
        self.assertEqual(sums, [[sha256(b"linux"), LINUX_ARCHIVE], [sha256(expected.read_bytes()), WINDOWS_ARCHIVE]])

    def test_refuses_files_signed_by_a_test_certificate_by_the_releases_own_record_and_changes_nothing(self):
        shutil.copy(RELEASE_RECORD, self.certificate)
        for files, refusal in (
            (None, f"it is signed by the certificate {hashlib.sha1(SIGNER.der).hexdigest()}, not {RELEASE_THUMBPRINTS[0]}"),
            ({name: authenticode_signed(data, OTHER) for name, data in self.built.items()},
             f"it is signed by the certificate {hashlib.sha1(OTHER.der).hexdigest()}, not {RELEASE_THUMBPRINTS[0]}"),
            (self.built, "chrome.exe is not signed"),
        ):
            with self.subTest(refusal=refusal):
                tar = self.signed_tar(files)
                before = self.files()
                placed = self.place(tar)
                self.assertNotEqual(placed.returncode, 0)
                self.assertIn(refusal, placed.stderr)
                self.assertEqual(self.files(), before)


class LicenseParsingTest(unittest.TestCase):
    def test_collects_escaped_texts_under_repeated_titles_in_any_order(self):
        generator = random.Random(137)
        alphabet = "abc<>&\"'123é"
        for _ in range(100):
            name, first, second = ("".join(generator.choices(alphabet, k=24)) for _ in range(3))
            products = [
                f'<div class="product"><span class="title">{html.escape(name)}</span>'
                f"<pre>{html.escape(text)}</pre></div>" for text in (first, second, first)
            ]
            generator.shuffle(products)
            credits = "<!-- Generated by licenses.py; do not edit. -->" + "".join(products)
            self.assertEqual(pack.credit_digests(credits), {name: {sha256(first.encode()), sha256(second.encode())}})

    def test_resolves_repeated_package_titles_by_license_id_and_refuses_unmatched_ids(self):
        generator = random.Random(277)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "fixture.spdx.json"
            licenses.write_spdx(path, complete=True)
            original = path.read_text()
        for _ in range(100):
            document = json.loads(original)
            packages, texts = document["packages"], document["hasExtractedLicensingInfos"]
            first, second = generator.sample(range(len(packages)), 2)
            packages[second]["name"] = packages[first]["name"]
            name = packages[first]["name"]
            expected = {
                sha256(text["extractedText"].encode()) for package, text in zip(packages, texts)
                if package["name"] == name
            }
            generator.shuffle(texts)
            self.assertEqual(pack.spdx_digests(document)[name], expected)
            del texts[next(i for i, entry in enumerate(texts) if entry["licenseId"] == packages[second]["licenseConcluded"])]
            with self.assertRaisesRegex(pack.PackError, "unmatched license reference"):
                pack.spdx_digests(document)


class SamePlistTest(unittest.TestCase):
    """same_plist() of two plists, by their keys, values and types, in
    either format."""

    def test_holds_types_and_a_dates_fraction_of_a_second_and_passes_another_format(self):
        moment = datetime.datetime(2026, 12, 5, 18, 0, 0, 250000)
        with tempfile.TemporaryDirectory() as folder:
            before, after = Path(folder) / "before.plist", Path(folder) / "after.plist"
            for built, signed, same in (
                ({"a": True, "b": moment}, {"a": True, "b": moment}, True),
                ({"a": True, "b": moment.replace(microsecond=0)}, {"a": True, "b": moment.replace(microsecond=0)}, True),
                ({"a": True}, {"a": 1}, False),
                ({"a": 1}, {"a": 1.0}, False),
                ({"b": moment}, {"b": moment.replace(microsecond=500000)}, False),
            ):
                for form in (plistlib.FMT_XML, plistlib.FMT_BINARY):
                    with self.subTest(built=built, signed=signed, form=form):
                        before.write_bytes(plistlib.dumps(built, fmt=plistlib.FMT_BINARY))
                        after.write_bytes(plistlib.dumps(signed, fmt=form))
                        # XML keeps whole seconds alone, so a date with a
                        # fraction written as XML is another date.
                        fraction = form == plistlib.FMT_XML and any(
                            isinstance(value, datetime.datetime) and value.microsecond for value in signed.values()
                        )
                        self.assertIs(pack.same_plist(before, after), same and not fraction)


class SignatureTest(unittest.TestCase):
    """same_but_signature() of a Mach-O file and the same file signed again,
    or changed anywhere else."""

    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.root = Path(self.folder.name)
        self.built = self.root / "built"
        self.built.write_bytes(mach_o(3))

    def same(self, data):
        (self.root / "signed").write_bytes(data)
        return pack.same_but_signature(self.built, self.root / "signed", "a file")

    def test_passes_the_file_signed_again_with_a_signature_of_any_length(self):
        for signature in (b"", b"s", SIGNATURE, bytes(4096)):
            with self.subTest(length=len(signature)):
                self.assertIs(self.same(signed_again(self.built.read_bytes(), signature)), True)

    def test_refuses_a_change_to_any_byte_before_the_signature_but_its_lengths(self):
        signed = signed_again(self.built.read_bytes(), SIGNATURE)
        lengths = {*range(SIGNATURE_AT + 4, SIGNATURE_AT + 8), *range(VIRTUAL_SIZE_AT, VIRTUAL_SIZE_AT + 8),
                   *range(FILE_SIZE_AT, FILE_SIZE_AT + 8)}
        start, _ = struct.unpack_from("<II", signed, SIGNATURE_AT)
        for at in range(start):
            if at in lengths:
                continue
            with self.subTest(at=at):
                changed = bytearray(signed)
                changed[at] ^= 0x01
                # A change to a command's kind or length may leave no
                # signature to find, which refuses the file too.
                try:
                    same = self.same(bytes(changed))
                except pack.PackError:
                    same = False
                self.assertIs(same, False)

    def test_refuses_a_file_without_one_code_signature_at_its_end(self):
        unsigned = mach_o(3)[:LINKED_HEAD]
        header = bytearray(unsigned[:32])
        struct.pack_into("<II", header, 16, 3, 24 + 80 + 72)
        for data, refusal in (
            (bytes(header) + unsigned[32 : LINKED_HEAD - 16] + bytes(16 * 8), "has 0 code signatures"),
            (mach_o(3) + b"after", "a file's code signature is not at the end of its __LINKEDIT segment and of the file"),
        ):
            with self.subTest(refusal=refusal):
                self.built.write_bytes(data)
                with self.assertRaisesRegex(pack.PackError, refusal):
                    self.same(mach_o(3))


class BundleChecksumTest(unittest.TestCase):
    """pack.py's checksum of a bundle, from what it copied, and common.sh's
    directory_sha256 of the same folder."""

    def test_is_build_shs_of_a_folder_with_links_and_without(self):
        with tempfile.TemporaryDirectory() as folder:
            bundle = Path(folder) / "Chromium.app"
            files = {"Contents/MacOS/Chromium": b"x", "Contents/Info.plist": b"<plist/>", "a b (c)/d.pak": b"d"}
            for name, data in files.items():
                Fixture.write(bundle / name, data)
            hashes = {f"Chromium.app/{name}": sha256(data) for name, data in files.items()}
            for links in ({}, {"Current": "Contents", "a b (c)/e": "d.pak"}):
                with self.subTest(links=links):
                    for name, target in links.items():
                        (bundle / name).symlink_to(target)
                    recorded = subprocess.run(
                        ["bash", "-c", 'source "$1" && directory_sha256 "$2"', "checksum",
                         str(REPOSITORY / "browser/tools/common.sh"), str(bundle)],
                        check=True, capture_output=True, text=True,
                    ).stdout.strip()
                    linked = {f"Chromium.app/{name}": target for name, target in links.items()}
                    self.assertEqual(pack.bundle_checksum("Chromium.app", hashes, linked), recorded)


def archive_of(path, files):
    """An archive holding FILES, data by name."""
    with tarfile.open(path, "w:xz") as tar:
        for name, data in files.items():
            info = tarfile.TarInfo(name)
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
    return path


class CheckTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.root = Path(self.folder.name)
        unstripped_elf(self.root / "unstripped")
        subprocess.run(["strip", "-o", str(self.root / "stripped"), str(self.root / "unstripped")], check=True)

    def test_passes_an_archive_of_the_list_with_stripped_binaries(self):
        archive = archive_of(self.root / "a.tar.xz", {"chrome": (self.root / "stripped").read_bytes(), "a.pak": b"a"})
        self.assertEqual(set(pack.check(archive, ["chrome", "a.pak"])), {"chrome", "a.pak"})

    def test_refuses_a_file_the_list_does_not_name(self):
        archive = archive_of(self.root / "a.tar.xz", {"a.pak": b"a", "libVkICD_mock_icd.so": b"test"})
        with self.assertRaisesRegex(pack.PackError, r"does not name, \['libVkICD_mock_icd.so'\]"):
            pack.check(archive, ["a.pak"])

    def test_refuses_an_archive_missing_a_file_the_list_names(self):
        archive = archive_of(self.root / "a.tar.xz", {"a.pak": b"a"})
        with self.assertRaisesRegex(pack.PackError, r"misses ones it names, \['icudtl.dat'\]"):
            pack.check(archive, ["a.pak", "icudtl.dat"])

    def test_refuses_an_unstripped_binary(self):
        archive = archive_of(self.root / "a.tar.xz", {"chrome": (self.root / "unstripped").read_bytes()})
        with self.assertRaisesRegex(pack.PackError, r"binaries with a symbol table: \['chrome'\]"):
            pack.check(archive, ["chrome"])

    def test_refuses_an_archive_holding_a_file_of_microsofts_toolchain_by_its_name(self):
        archive = archive_of(self.root / "a.tar.xz", {"a.pak": b"a", "Extensions/DbgHelp.dll": b"MZ copied"})
        with self.assertRaisesRegex(pack.PackError, r"holds files of Microsoft's toolchain: \['Extensions/DbgHelp.dll'\]"):
            pack.check(archive, ["a.pak", "Extensions/DbgHelp.dll"])

    def test_refuses_an_archive_holding_a_file_named_as_a_profile_whatever_it_begins_with(self):
        for name in ("pgo/chrome-linux.profdata", "X64.Profile"):
            with self.subTest(name=name):
                archive = archive_of(self.root / f"{len(name)}.tar.xz", {"a.pak": b"a", name: b"not a profile's head"})
                with self.assertRaisesRegex(pack.PackError, re.escape(f"holds profiles for profile-guided optimization: {[name]}")):
                    pack.check(archive, ["a.pak", name])

    def test_refuses_a_link_the_list_does_not_name_or_one_to_another_target(self):
        for links in ({}, {"chrome": "chrome.real"}):
            archive = self.root / f"a{len(links)}.tar.xz"
            with tarfile.open(archive, "w:xz") as tar:
                info = tarfile.TarInfo("chrome")
                info.type = tarfile.SYMTYPE
                info.linkname = "/usr/bin/chrome"
                tar.addfile(info)
            with self.subTest(links=links), self.assertRaisesRegex(pack.PackError, r"links other than the list's, or misses ones it names: \['chrome'\]"):
                pack.check(archive, [], links)

    def test_passes_a_link_the_list_names_and_refuses_an_archive_missing_one(self):
        archive = self.root / "a.tar.xz"
        with tarfile.open(archive, "w:xz") as tar:
            info = tarfile.TarInfo("Current")
            info.type = tarfile.SYMTYPE
            info.linkname = "156.0.8078.80"
            tar.addfile(info)
        self.assertEqual(pack.check(archive, [], {"Current": "156.0.8078.80"}), {})
        with self.assertRaisesRegex(pack.PackError, r"misses ones it names: \['Resources'\]"):
            pack.check(archive, [], {"Current": "156.0.8078.80", "Resources": "Current/Resources"})

    def test_refuses_anything_but_a_file_a_folder_or_a_link(self):
        archive = self.root / "a.tar.xz"
        with tarfile.open(archive, "w:xz") as tar:
            info = tarfile.TarInfo("chrome")
            info.type = tarfile.LNKTYPE
            info.linkname = "a.pak"
            tar.addfile(info)
        with self.assertRaisesRegex(pack.PackError, "neither a file, a folder nor a link"):
            pack.check(archive, ["chrome"])

    def test_refuses_a_mach_o_file_with_local_symbols_and_passes_one_without(self):
        archive = archive_of(self.root / "a.tar.xz", {"Chromium": mach_o(10), "libffmpeg.dylib": mach_o(0, filetype=6)})
        with self.assertRaisesRegex(pack.PackError, r"Mach-O files with local symbols: \['Chromium'\]"):
            pack.check(archive, ["Chromium", "libffmpeg.dylib"])
        archive = archive_of(self.root / "b.tar.xz", {"libffmpeg.dylib": mach_o(0, filetype=6)})
        self.assertEqual(set(pack.check(archive, ["libffmpeg.dylib"])), {"libffmpeg.dylib"})


def generated_elf(chance):
    """An ELF file of a class and byte order CHANCE picks, with a section
    header table of zero or more sections, a symbol table among them or
    not, its count in the header or, past what the header holds, in the
    first section; or with no table at all. Its bytes, and whether it has a
    symbol table."""
    wide = chance.random() < 0.5
    order = chance.choice("<>")
    entry_size = 64 if wide else 40
    header = bytearray(64 if wide else 52)
    header[:6] = b"\x7fELF" + bytes([2 if wide else 1, 1 if order == "<" else 2])
    if chance.random() < 0.15:
        return bytes(header) + bytes(chance.randrange(0, 200)), False
    count = chance.randrange(0, 12)
    types = [chance.choice([0, 1, 3, 4, 6, 8, 11, 0x6FFFFFF6]) for _ in range(count)]
    symbol_table = count > 0 and chance.random() < 0.5
    if symbol_table:
        types[chance.randrange(count)] = 2
    extended = count > 0 and chance.random() < 0.2
    gap = bytes(chance.randrange(0, 300))
    table_offset = len(header) + len(gap)
    table = bytearray()
    for index, kind in enumerate(types):
        section = bytearray(entry_size)
        struct.pack_into(order + "I", section, 4, kind)
        if extended and index == 0:
            struct.pack_into(order + ("Q" if wide else "I"), section, 0x20 if wide else 0x14, count)
        table += section
    if wide:
        struct.pack_into(order + "Q", header, 0x28, table_offset if count else 0)
        struct.pack_into(order + "HH", header, 0x3A, entry_size, 0 if extended else count)
    else:
        struct.pack_into(order + "I", header, 0x20, table_offset if count else 0)
        struct.pack_into(order + "HH", header, 0x2E, entry_size, 0 if extended else count)
    return bytes(header) + gap + bytes(table), symbol_table


class MatchesTest(unittest.TestCase):
    """The installer list's names matched as its archive step globs them."""

    def test_matches_in_any_case_within_one_folder_and_no_dotted_name_but_by_a_dotted_pattern(self):
        for pattern, name, matched in (
            ("locales/*.pak", "locales/fr.pak", True),
            ("meipreload/manifest.json", "MEIPreload/manifest.json", True),
            ("*.*.*.*.manifest", "156.0.8078.80.manifest", True),
            ("*.*.*.*.manifest", "gen/1.2.3.4.manifest", False),
            ("extensions/*.*", "Extensions/a/b.crx", False),
            ("locales/*.pak", "locales/.hidden.pak", False),
            ("locales/.*.pak", "locales/.hidden.pak", True),
        ):
            with self.subTest(pattern=pattern, name=name):
                self.assertIs(pack.matches(pattern, name), matched)


class SymbolTableTest(unittest.TestCase):
    """Both readers of an ELF file's section headers, a file's and the
    archive's, on generated files."""

    def test_both_readers_find_a_symbol_table_exactly_where_one_is(self):
        chance = random.Random(1756)
        with tempfile.TemporaryDirectory() as folder:
            for case in range(200):
                data, symbol_table = generated_elf(chance)
                path = Path(folder) / f"elf-{case}"
                path.write_bytes(data)
                with self.subTest(case=case):
                    self.assertIs(symbol_table_in(path), symbol_table)
                    if case % 4:
                        continue
                    archive = archive_of(Path(folder) / f"elf-{case}.tar.xz", {"binary": data})
                    if symbol_table:
                        with self.assertRaisesRegex(pack.PackError, "symbol table"):
                            pack.check(archive, ["binary"])
                    else:
                        self.assertEqual(pack.check(archive, ["binary"]), {"binary": len(data)})

    def test_both_readers_refuse_a_section_table_cut_short_or_counted_past_any_binarys(self):
        chance = random.Random(2026)
        cases = 0
        with tempfile.TemporaryDirectory() as folder:
            while cases < 40:
                data, _ = generated_elf(chance)
                wide = data[4] == 2
                order = "<" if data[5] == 1 else ">"
                offset, = struct.unpack_from(order + ("Q" if wide else "I"), data, 0x28 if wide else 0x20)
                if offset == 0:
                    continue
                cases += 1
                if cases % 2:
                    # Cut inside its section header table.
                    data = data[: chance.randrange(offset, len(data))]
                else:
                    # Its count in the first section, past any binary's.
                    data = bytearray(data)
                    struct.pack_into(order + "HH", data, 0x3A if wide else 0x2E, 64 if wide else 40, 0)
                    struct.pack_into(order + ("Q" if wide else "I"), data, offset + (0x20 if wide else 0x14), 1 << 40 if wide else 1 << 30)
                    data = bytes(data)
                path = Path(folder) / f"elf-{cases}"
                path.write_bytes(data)
                refusal = r" is an ELF file (whose section header table is cut short|that counts \d+ sections, more than \d+)$"
                with self.subTest(case=cases):
                    with self.assertRaisesRegex(pack.PackError, f"^{re.escape(str(path))}{refusal}"):
                        symbol_table_in(path)
                    archive = archive_of(Path(folder) / f"elf-{cases}.tar.xz", {"binary": data})
                    with self.assertRaisesRegex(pack.PackError, f"^binary{refusal}"):
                        pack.check(archive, ["binary"])

    def test_both_readers_refuse_a_64_bit_header_cut_short(self):
        data = b"\x7fELF\x02\x01" + bytes(54)
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "binary"
            path.write_bytes(data)
            with self.assertRaisesRegex(pack.PackError, f"^{re.escape(str(path))} is an ELF file whose header is cut short$"):
                symbol_table_in(path)
            archive = archive_of(Path(folder) / "binary.tar.xz", {"binary": data})
            with self.assertRaisesRegex(pack.PackError, "^binary is an ELF file whose header is cut short$"):
                pack.check(archive, ["binary"])

    def test_a_file_that_is_not_elf_is_none(self):
        chance = random.Random(56)
        with tempfile.TemporaryDirectory() as folder:
            for case in range(50):
                data = bytes(chance.randrange(256) for _ in range(chance.randrange(0, 100)))
                if data[:4] == b"\x7fELF":
                    continue
                path = Path(folder) / "file"
                path.write_bytes(data)
                self.assertIsNone(symbol_table_in(path))


def generated_mach_o(chance):
    """A thin 64-bit Mach-O file CHANCE writes: load commands of kinds an
    arm64 build's have, an LC_SYMTAB among them or not, an LC_DYSYMTAB
    among them or not, each counting symbols or none, and any bytes after
    them. Its bytes, and whether it has local symbols: as LC_DYSYMTAB counts
    them, and without one, whether LC_SYMTAB counts any symbol."""
    commands, symbols, local = b"", None, None
    for _ in range(chance.randrange(0, 8)):
        kind = chance.random()
        if kind < 0.25 and symbols is None:
            symbols = chance.choice([0, 0, chance.randrange(1, 1 << 20)])
            commands += struct.pack("<6I", 0x2, 24, 0, symbols, 0, 0)
        elif kind < 0.5 and local is None:
            local = chance.choice([0, 0, chance.randrange(1, 1 << 20)])
            commands += struct.pack("<20I", 0xB, 80, 0, local, *([0] * 16))
        else:
            # A segment, a UUID or a code signature's command, of their sizes.
            command, size = chance.choice([(0x19, 72), (0x1B, 24), (0x1D, 16), (0x32, 32)])
            commands += struct.pack("<II", command, size) + bytes(size - 8)
    number, offset = 0, 0
    while offset < len(commands):
        number += 1
        offset += struct.unpack_from("<I", commands, offset + 4)[0]
    header = struct.pack("<4s7I", b"\xcf\xfa\xed\xfe", 0x0100000C, 0, chance.choice([2, 6]), number, len(commands), 0, 0)
    expected = local > 0 if local is not None else bool(symbols)
    return header + commands + bytes(chance.randrange(0, 300)), expected


def generated_signed_mach_o(chance):
    """A thin 64-bit Mach-O file CHANCE writes, as a linker signs one: its
    load commands in any order, an LC_SYMTAB, an LC_DYSYMTAB, a __LINKEDIT
    segment and an LC_CODE_SIGNATURE among them, with other segments and a
    UUID's command or not; then any bytes of code, then __LINKEDIT's bytes,
    which end in a code signature of any length. Its bytes, where the
    signature starts, and the offsets and lengths of the fields signing it
    again changes: the signature's length and __LINKEDIT's two sizes."""
    kinds = ["symtab", "dysymtab", "linkedit", "signature"]
    kinds += chance.choices(["segment", "uuid"], k=chance.randrange(0, 5))
    chance.shuffle(kinds)
    sizes = {"symtab": 24, "dysymtab": 80, "linkedit": 72, "signature": 16, "segment": 72, "uuid": 24}
    head = 32 + sum(sizes[kind] for kind in kinds)
    code = bytes(chance.getrandbits(8) for _ in range(chance.randrange(0, 600)))
    linked = bytes(chance.getrandbits(8) for _ in range(chance.randrange(0, 300)))
    signature = bytes(chance.getrandbits(8) for _ in range(chance.randrange(0, 300)))
    linked_at = head + len(code)
    start = linked_at + len(linked)
    commands, fields = b"", []
    for kind in kinds:
        at = 32 + len(commands)
        if kind == "symtab":
            commands += struct.pack("<6I", 0x2, 24, linked_at, 0, 0, 0)
        elif kind == "dysymtab":
            commands += struct.pack("<20I", 0xB, 80, *([0] * 18))
        elif kind == "linkedit":
            length = len(linked) + len(signature)
            commands += struct.pack("<II16s4Q4I", 0x19, 72, b"__LINKEDIT", 0x100000, length, linked_at, length, 1, 1, 0, 0)
            fields += [(at + 32, 8), (at + 48, 8)]
        elif kind == "signature":
            commands += struct.pack("<4I", 0x1D, 16, start, len(signature))
            fields.append((at + 12, 4))
        elif kind == "segment":
            name = chance.choice([b"__TEXT", b"__DATA", b"__DATA_CONST", b"__PAGEZERO"])
            offset = chance.randrange(0, linked_at + 1)
            commands += struct.pack("<II16s4Q4I", 0x19, 72, name, 0, 0x4000, offset, linked_at - offset, 5, 5, 0, 0)
        else:
            commands += struct.pack("<II", 0x1B, 24) + bytes(chance.getrandbits(8) for _ in range(16))
    header = struct.pack("<4s7I", b"\xcf\xfa\xed\xfe", 0x0100000C, 0, chance.choice([2, 6]), len(kinds), len(commands), 0, 0)
    return header + commands + code + linked + signature, start, fields


def signed_again_at(data, start, fields, signature):
    """DATA, as generated_signed_mach_o() writes it, its code signature,
    which starts at START, replaced by SIGNATURE, at the same place, with
    the length FIELDS gives it, and __LINKEDIT's sizes, changed with it."""
    data = bytearray(data)
    grown = len(signature) - (len(data) - start)
    for at, length in fields:
        form = "<I" if length == 4 else "<Q"
        value = len(signature) if length == 4 else struct.unpack_from(form, data, at)[0] + grown
        struct.pack_into(form, data, at, value)
    return bytes(data[:start]) + signature


class GeneratedSignatureTest(unittest.TestCase):
    """same_but_signature() on generated Mach-O files of many layouts."""

    def test_passes_each_signed_again_and_refuses_eight_sampled_changes_before_its_signature(self):
        chance = random.Random(1836)
        with tempfile.TemporaryDirectory() as folder:
            built, signed = Path(folder) / "built", Path(folder) / "signed"
            for number in range(150):
                data, start, fields = generated_signed_mach_o(chance)
                built.write_bytes(data)
                signature = bytes(chance.getrandbits(8) for _ in range(chance.randrange(0, 400)))
                again = signed_again_at(data, start, fields, signature)
                with self.subTest(number=number):
                    signed.write_bytes(again)
                    self.assertIs(pack.same_but_signature(built, signed, "a file"), True)
                    free = {at + step for at, length in fields for step in range(length)}
                    for at in chance.sample([at for at in range(start) if at not in free], 8):
                        changed = bytearray(again)
                        changed[at] ^= 1 << chance.randrange(8)
                        signed.write_bytes(bytes(changed))
                        # A change to a command's kind or length may leave no
                        # signature to find, which refuses the file too.
                        try:
                            same = pack.same_but_signature(built, signed, "a file")
                        except pack.PackError:
                            same = False
                        self.assertIs(same, False, f"a change at byte {at} passed")


class LocalSymbolsTest(unittest.TestCase):
    """Both readers of a Mach-O file's load commands, a file's and the
    archive's, on generated files."""

    def test_both_readers_check_the_header_entry_across_symbol_and_string_table_layouts(self):
        chance = random.Random(712)
        name = b"__mh_execute_header"
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "binary"
            for case in range(50):
                padding = {
                    "symbol_padding": 8 * chance.randrange(128),
                    "string_padding": 8 * chance.randrange(128),
                    "string_index": chance.randrange(1, 128),
                }
                changed = bytearray(name)
                changed[chance.randrange(len(name))] ^= 1
                for symbol, refused in ((name, False), (bytes(changed), True)):
                    with self.subTest(case=case, symbol=symbol):
                        data = mach_o_with_header_symbol(symbol, **padding)
                        path.write_bytes(data)
                        self.assertIs(local_symbols_in(path), refused)
                        archive = archive_of(Path(folder) / "binary.tar.xz", {"binary": data})
                        if refused:
                            with self.assertRaisesRegex(pack.PackError, "Mach-O files with local symbols"):
                                pack.check(archive, ["binary"])
                        else:
                            self.assertEqual(pack.check(archive, ["binary"]), {"binary": len(data)})

    def test_refuses_other_local_symbols_and_incomplete_header_entries(self):
        header = mach_o_with_header_symbol()
        string_offset, = struct.unpack_from("<I", header, 32 + 16)
        for name, data in (
            ("another local", mach_o_with_header_symbol(b"_another_local")),
            ("a longer name", mach_o_with_header_symbol(b"__mh_execute_header_suffix")),
            ("ordinary local", mach_o_with_header_symbol(kind=0xE)),
            ("a debug entry", mach_o_with_header_symbol(kind=0x3E)),
            ("a dylib", mach_o_with_header_symbol(filetype=6)),
            ("additional local", mach_o_with_header_symbol(local=2)),
            ("truncated entry", header[:LINKED_HEAD + 15]),
            ("truncated name", header[:string_offset + 2 + len(b"__mh_execute_header")]),
        ):
            with self.subTest(name=name), tempfile.TemporaryDirectory() as folder:
                path = Path(folder) / "binary"
                path.write_bytes(data)
                self.assertIs(local_symbols_in(path), True)
                archive = archive_of(Path(folder) / "binary.tar.xz", {"binary": data})
                with self.assertRaisesRegex(pack.PackError, "Mach-O files with local symbols"):
                    pack.check(archive, ["binary"])

    def test_both_readers_find_local_symbols_exactly_where_there_are_some(self):
        chance = random.Random(1754)
        with tempfile.TemporaryDirectory() as folder:
            for case in range(200):
                data, local = generated_mach_o(chance)
                path = Path(folder) / f"mach-o-{case}"
                path.write_bytes(data)
                with self.subTest(case=case):
                    self.assertIs(local_symbols_in(path), local)
                    if case % 4:
                        continue
                    archive = archive_of(Path(folder) / f"mach-o-{case}.tar.xz", {"binary": data})
                    if local:
                        with self.assertRaisesRegex(pack.PackError, "local symbols"):
                            pack.check(archive, ["binary"])
                    else:
                        self.assertEqual(pack.check(archive, ["binary"]), {"binary": len(data)})

    def test_both_readers_refuse_load_commands_cut_short_or_past_their_size(self):
        chance = random.Random(2412)
        cases = 0
        with tempfile.TemporaryDirectory() as folder:
            while cases < 40:
                data, _ = generated_mach_o(chance)
                size, = struct.unpack_from("<I", data, 20)
                if size == 0:
                    continue
                cases += 1
                if cases % 2:
                    # Cut inside its load commands.
                    data = data[: chance.randrange(32, 32 + size)]
                else:
                    # A command whose size runs past the commands' own.
                    data = bytearray(data)
                    struct.pack_into("<I", data, 32 + 4, size + 8)
                    data = bytes(data)
                path = Path(folder) / f"mach-o-{cases}"
                path.write_bytes(data)
                refusal = " is a Mach-O file whose load commands (are cut short|run past their size)$"
                with self.subTest(case=cases):
                    with self.assertRaisesRegex(pack.PackError, f"^{re.escape(str(path))}{refusal}"):
                        local_symbols_in(path)
                    archive = archive_of(Path(folder) / f"mach-o-{cases}.tar.xz", {"binary": data})
                    with self.assertRaisesRegex(pack.PackError, f"^binary{refusal}"):
                        pack.check(archive, ["binary"])

    def test_both_readers_refuse_a_header_cut_short_or_load_commands_past_any_binarys(self):
        whole = mach_o(1)
        past = bytearray(whole)
        struct.pack_into("<I", past, 20, pack.MOST_COMMAND_BYTES + 1)
        # One command more than mach_o() writes, so that the count runs past
        # the commands' size before a command's own header.
        counted = bytearray(whole)
        struct.pack_into("<I", counted, 16, 5)
        with tempfile.TemporaryDirectory() as folder:
            for data, refusal in (
                (whole[:20], " is a Mach-O file whose header is cut short$"),
                (bytes(counted), " is a Mach-O file whose load commands run past their size$"),
                (bytes(past), f" is a Mach-O file that gives {pack.MOST_COMMAND_BYTES + 1} bytes of load commands, "
                              f"more than {pack.MOST_COMMAND_BYTES}$"),
            ):
                path = Path(folder) / "binary"
                path.write_bytes(data)
                with self.subTest(refusal=refusal):
                    with self.assertRaisesRegex(pack.PackError, f"^{re.escape(str(path))}{refusal}"):
                        local_symbols_in(path)
                    archive = archive_of(Path(folder) / "binary.tar.xz", {"binary": data})
                    with self.assertRaisesRegex(pack.PackError, f"^binary{refusal}"):
                        pack.check(archive, ["binary"])

    def test_refuses_a_mach_o_file_no_arm64_build_makes(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "file"
            for data in (b"\xce\xfa\xed\xfe" + bytes(28), b"\xfe\xed\xfa\xcf" + bytes(28),
                         b"\xca\xfe\xba\xbe\x00\x00\x00\x02" + bytes(24),
                         # The same magic with a count as large as a Java class file's version.
                         b"\xca\xfe\xba\xbe\x00\x00\x00\x41" + bytes(24)):
                with self.subTest(data=data[:8]):
                    path.write_bytes(data)
                    with self.assertRaisesRegex(
                        pack.PackError, f"^{re.escape(str(path))} is a Mach-O file that is 32-bit, big-endian or universal"
                    ):
                        local_symbols_in(path)

    def test_a_file_that_is_not_mach_o_is_none(self):
        chance = random.Random(57)
        with tempfile.TemporaryDirectory() as folder:
            for case in range(50):
                data = bytes(chance.randrange(256) for _ in range(chance.randrange(0, 100)))
                if data[:4] in (b"\xcf\xfa\xed\xfe", *pack.OTHER_MACH_O, *pack.UNIVERSAL):
                    continue
                path = Path(folder) / "file"
                path.write_bytes(data)
                self.assertIsNone(local_symbols_in(path))


def generated_sources(chance):
    """Lines of a sources.txt CHANCE writes: comments, blank lines and fonts,
    each a path, its checksum, maybe a URL, with any spacing. The lines, and
    the fonts they list."""
    lines, fonts = [], {}
    for index in range(chance.randrange(0, 30)):
        kind = chance.random()
        space = " " * chance.randrange(1, 4) if chance.random() < 0.3 else " "
        if kind < 0.2:
            lines.append(f"#{space}a comment {index}\n")
        elif kind < 0.3:
            lines.append(chance.choice(["\n", "   \n", "\t\n"]))
        else:
            name = f"set{index % 3}/font-{index}.ttf" if chance.random() < 0.5 else f"Font-{index}.ttf"
            checksum = "".join(chance.choice("0123456789abcdef") for _ in range(64))
            url = f"{space}https://example.com/{index}" if chance.random() < 0.7 else ""
            lines.append(f"{name}{space}{checksum}{url}\n")
            fonts[name] = checksum
    return lines, fonts


class SourcesTest(unittest.TestCase):
    def test_reads_the_fonts_generated_lines_list(self):
        chance = random.Random(1933)
        for case in range(200):
            lines, fonts = generated_sources(chance)
            with self.subTest(case=case):
                self.assertEqual(pack.read_sources(lines), fonts)

    def test_refuses_a_font_without_its_checksum(self):
        chance = random.Random(4)
        for case in range(50):
            lines, _ = generated_sources(chance)
            bad = chance.choice(["Font.ttf\n", "Font.ttf https://example.com/font\n", f"Font.ttf {'A' * 64}\n"])
            lines.insert(chance.randrange(len(lines) + 1), bad)
            with self.subTest(case=case), self.assertRaisesRegex(pack.PackError, "gives no SHA-256"):
                pack.read_sources(lines)

    def test_refuses_a_font_listed_twice(self):
        line = f"Font.ttf {'a' * 64}\n"
        with self.assertRaisesRegex(pack.PackError, "lists Font.ttf twice"):
            pack.read_sources([line, "# again\n", line])


if __name__ == "__main__":
    unittest.main()
