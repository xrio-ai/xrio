# SPDX-License-Identifier: AGPL-3.0-only
"""Check pack.py on a stand-in build: an output directory with what
Chromium's installer installs and more, a stand-in for the installer's
module with the same interface, and a copy of this repository's files the
packing reads, with build.sh's record of the build. Its binaries are a
system ELF file given a symbol table, so that stripping can be seen. The
readers of ELF section headers and of browser/fonts/sources.txt are also
checked on generated input."""

import contextlib
import errno
import hashlib
import importlib.util
import io
import json
import os
import random
import shutil
import struct
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import unittest
from pathlib import Path

TOOL = Path(__file__).resolve().parent / "pack.py"
_spec = importlib.util.spec_from_file_location("pack", TOOL)
pack = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(pack)

REPOSITORY = TOOL.parents[2]
VERSION = (REPOSITORY / "browser/chromium_version.txt").read_text().strip()

# A stand-in for Chromium's Linux installer module, with its interface.
INSTALLER = TOOL.parent / "fixtures/installer.py"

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


class Fixture:
    """An output directory with build.sh's record of its chrome, a copy of
    this repository's browser/ and of what else packing reads, and a
    checkout's src with its installer module, in a temporary folder; and in
    the folder `tools`, for a test to put on PATH, a stand-in for gn, which
    names the files of RUNTIME_DEPS as `gn desc` names chrome's runtime
    dependencies."""

    def __init__(self, root):
        self.root = root
        self.src = root / "src"
        self.out = root / "src/out/Release"
        self.repo = root / "repo"
        self.installer = self.src / "chrome/installer/linux/common/installer.py"
        self.write(self.installer, INSTALLER.read_bytes())
        self.deps = root / "runtime_deps.txt"
        self.write_deps(RUNTIME_DEPS)
        tools = root / "gn-tools"
        self.write(
            tools / "gn",
            (
                "#!/bin/sh\n"
                '[ "$*" = "desc out/Release //chrome:chrome runtime_deps" ] && [ "$PWD" = '
                f"'{self.src}' ] || {{ echo \"unexpected: $*\" >&2; exit 1; }}\n"
                f"exec cat '{self.deps}'\n"
            ).encode(),
        )
        (tools / "gn").chmod(0o755)
        self.tools = tools
        shutil.copytree(REPOSITORY / "browser", self.repo / "browser")
        self.write(self.repo / "infra/ci-runner/browser-inputs.sh", (REPOSITORY / "infra/ci-runner/browser-inputs.sh").read_bytes())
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
        for name in ("desktop-a.json", "laptop-b.json"):
            self.write_persona(name, VERSION)
        self.record()

    def write_deps(self, lines):
        self.write(self.deps, ("\n".join(lines) + "\n").encode())

    @staticmethod
    def write(path, data):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)

    def inputs(self, variant="release"):
        """The repository copy's inputs hash for VARIANT, as the CI stages
        builds by it."""
        return subprocess.run(
            ["bash", str(self.repo / "infra/ci-runner/browser-inputs.sh"), str(self.repo), variant],
            check=True, capture_output=True, text=True,
        ).stdout.strip()

    def record(self, variant="release"):
        """Writes build.sh's record of the chrome in the output directory, of
        the repository copy's inputs as they now are."""
        text = (
            f"inputs {self.inputs(variant)}\nvariant {variant}\nsource {'0' * 40}\n"
            f"chrome {sha256((self.out / 'chrome').read_bytes())}\n"
        )
        self.write(self.out / "XRIO_CHROME_BUILD.txt", text.encode())

    def write_sources(self, fonts):
        lines = ["# The fonts", ""] + [f"{name} {sha256(data)} https://example.com/{name}" for name, data in fonts.items()]
        self.write(self.repo / "browser/fonts/sources.txt", ("\n".join(lines) + "\n").encode())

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
EXPECTED = (INSTALLED - set(pack.LEFT_OUT)) | OWN
# What the archive takes from the build itself, by the paths in the output
# directory that `pack.py --list` prints.
BUILT = {
    "chrome", "chrome_crashpad_handler", "lib/libc++.so", "libvulkan.so.1", "vk_swiftshader_icd.json",
    "resources.pak", "icudtl.dat", "default_apps/external_extensions.json", "default_apps/libhelper.so",
    "locales/en-US.pak", "locales/fr.pak", "libffmpeg.so",
}
BINARIES = {"chrome", "chrome_crashpad_handler", "lib/libc++.so", "libvulkan.so.1", "libffmpeg.so"}


def files_of(archive):
    with tarfile.open(archive, "r:xz") as tar:
        return {member.name: member for member in tar if member.isfile()}


class PackTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.root = Path(self.folder.name)
        self.fixture = Fixture(self.root)
        self.on_path(self.fixture.tools)

    def on_path(self, path):
        """Puts PATH first on PATH until the test ends."""
        before = os.environ["PATH"]
        os.environ["PATH"] = f"{path}:{before}"
        self.addCleanup(os.environ.__setitem__, "PATH", before)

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
            {name.split("/")[0] + ("/" if "/" in name else "") for name in OWN},
            set(pack.XRIO_OWN),
        )
        self.assertEqual(set(files_of(self.fixture.pack())), EXPECTED)

    def test_leaves_out_the_setuid_sandbox_the_build_has(self):
        self.assertTrue((self.fixture.out / "chrome_sandbox").exists())
        self.assertNotIn("chrome-sandbox", files_of(self.fixture.pack()))

    def test_strips_every_binary(self):
        self.assertTrue(pack.has_symbol_table_in(self.fixture.out / "chrome"))
        archive = self.fixture.pack()
        unpacked = self.root / "unpacked"
        with tarfile.open(archive, "r:xz") as tar:
            tar.extractall(unpacked)
        for name in BINARIES:
            with self.subTest(name=name):
                self.assertIs(pack.has_symbol_table_in(unpacked / name), False)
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

    def test_packs_a_folder_with_files_an_earlier_build_left_as_one_without(self):
        first = self.fixture.pack("first.tar.xz")
        # Each as old as the build, so that only gn tells them from its own:
        # an optional artifact, a locale pack the installer lists by what
        # the folder holds, a file in a folder artifact and one no list names.
        unstripped_elf(self.fixture.out / "libqt6_shim.so")
        for name in ("locales/xx-XL.pak", "default_apps/old.json", "PrivacySandboxAttestationsPreloaded/manifest.json"):
            Fixture.write(self.fixture.out / name, b"left by an earlier build")
        for name in ("libqt6_shim.so", "locales/xx-XL.pak", "default_apps/old.json",
                     "PrivacySandboxAttestationsPreloaded/manifest.json"):
            os.utime(self.fixture.out / name, (1_000_000_000, 1_000_000_000))
        second = self.fixture.pack("second.tar.xz")
        self.assertEqual(first.read_bytes(), second.read_bytes())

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
        self.assertEqual(self.list_paths(), (sorted(BUILT), 0, ""))
        # Whatever the build's variant, which a stage for CI may be of.
        self.fixture.record(variant="dcheck")
        self.assertEqual(self.list_paths(), (sorted(BUILT), 0, ""))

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
        self.assertEqual(self.list_paths(), (sorted(BUILT), 0, ""))

    def test_refuses_a_required_artifact_this_build_does_not_make(self):
        self.fixture.write_deps([line for line in RUNTIME_DEPS if line != "icudtl.dat"])
        with self.assertRaisesRegex(pack.PackError, "icudtl.dat, which Chromium's installer requires, is not a file this build makes"):
            self.fixture.pack()

    def test_refuses_a_libffmpeg_this_build_does_not_make(self):
        self.fixture.write_deps([line for line in RUNTIME_DEPS if line != "./libffmpeg.so"])
        with self.assertRaisesRegex(pack.PackError, "libffmpeg.so, which a component build of FFmpeg needs beside chrome, is not a file this build makes"):
            self.fixture.pack()

    def test_refuses_an_english_locale_this_build_does_not_make(self):
        self.fixture.write_deps([line for line in RUNTIME_DEPS if line != "locales/en-US.pak"])
        with self.assertRaisesRegex(pack.PackError, "locales/en-US.pak, which Chromium's installer requires, is not a file this build makes"):
            self.fixture.pack()

    def test_refuses_a_required_folder_that_holds_nothing_this_build_makes(self):
        installer = self.fixture.installer.read_text()
        self.fixture.installer.write_text(installer.replace("ArtifactType.DIRECTORY, is_optional=True", "ArtifactType.DIRECTORY"))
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
        pipe = self.fixture.out / "resources.pak"
        pipe.unlink()
        os.mkfifo(pipe)
        os.utime(pipe, (1_000_000_000, 1_000_000_000))

        def rebuild():
            # Opened once the packing opens it to read, for 60 seconds at
            # most, so that a packing that never reads it leaves no thread.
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
                record.write_text(record.read_text().replace(f"source {'0' * 40}", f"source {'1' * 40}"))
            finally:
                os.close(end)

        builder = threading.Thread(target=rebuild)
        builder.start()
        self.addCleanup(builder.join, 70)
        before = set(self.root.iterdir())
        with self.assertRaisesRegex(pack.PackError, "build record changed while it was packed"):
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

    def test_refuses_a_link(self):
        archive = self.root / "a.tar.xz"
        with tarfile.open(archive, "w:xz") as tar:
            info = tarfile.TarInfo("chrome")
            info.type = tarfile.SYMTYPE
            info.linkname = "/usr/bin/chrome"
            tar.addfile(info)
        with self.assertRaisesRegex(pack.PackError, "neither a file nor a folder"):
            pack.check(archive, ["chrome"])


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
                    self.assertIs(pack.has_symbol_table_in(path), symbol_table)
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
                with self.subTest(case=cases):
                    with self.assertRaisesRegex(pack.PackError, "cut short|more than"):
                        pack.has_symbol_table_in(path)
                    archive = archive_of(Path(folder) / f"elf-{cases}.tar.xz", {"binary": data})
                    with self.assertRaisesRegex(pack.PackError, "cut short|more than"):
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
                self.assertIsNone(pack.has_symbol_table_in(path))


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
