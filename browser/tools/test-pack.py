# SPDX-License-Identifier: AGPL-3.0-only
"""Check pack.py on a stand-in build: an output directory with what
Chromium's installer installs and more, a stand-in for the installer's
module with the same interface, and a copy of this repository's files the
packing reads, with build.sh's record of the build. Its binaries are a
system ELF file given a symbol table, so that stripping can be seen. The
readers of ELF section headers and of browser/fonts/sources.txt are also
checked on generated input."""

import hashlib
import importlib.util
import io
import json
import os
import random
import shutil
import struct
import subprocess
import tarfile
import tempfile
import unittest
from pathlib import Path

TOOL = Path(__file__).resolve().parent / "pack.py"
_spec = importlib.util.spec_from_file_location("pack", TOOL)
pack = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(pack)

REPOSITORY = TOOL.parents[2]
VERSION = (REPOSITORY / "browser/chromium_version.txt").read_text().strip()

# The part of Chromium's chrome/installer/linux/common/installer.py that
# pack.py calls, with its names, types and rules: required and optional
# artifacts, stripped copies named NAME.stripped, a directory artifact, the
# locales found in the output directory and the setuid sandbox it adds unless
# told not to.
INSTALLER = '''
import dataclasses
import pathlib


class StandardPermissions:
    EXECUTABLE = 0o755
    REGULAR = 0o644
    SANDBOX = 0o4755


class ArtifactType:
    BINARY = "binary"
    DIRECTORY = "directory"
    RESOURCE = "resource"


@dataclasses.dataclass
class Artifact:
    src: str | pathlib.Path
    dst: str | pathlib.Path
    artifact_type: str
    mode: int = StandardPermissions.REGULAR
    strip: bool = False
    is_optional: bool = False


@dataclasses.dataclass
class InstallerConfig:
    output_dir: pathlib.Path
    staging_dir: pathlib.Path
    channel: str
    branding: str
    arch: str
    target_os: str
    is_official_build: bool
    shlib_perms: int
    info_vars: dict = dataclasses.field(default_factory=dict)
    include_setuid_sandbox: bool = True

    def get_binary_artifacts(self):
        progname = self.info_vars["PROGNAME"]
        artifacts = [
            Artifact(f"{progname}.stripped", progname, ArtifactType.BINARY, StandardPermissions.EXECUTABLE),
            Artifact("chrome_crashpad_handler.stripped", "chrome_crashpad_handler", ArtifactType.BINARY,
                     StandardPermissions.EXECUTABLE),
            Artifact("chrome_management_service.stripped", "chrome-management-service", ArtifactType.BINARY,
                     StandardPermissions.EXECUTABLE),
            Artifact("lib/libc++.so", "lib/libc++.so", ArtifactType.BINARY, self.shlib_perms, strip=True,
                     is_optional=True),
            Artifact("libvulkan.so.1.stripped", "libvulkan.so.1", ArtifactType.BINARY, self.shlib_perms,
                     is_optional=True),
            Artifact("libqt6_shim.so.stripped", "libqt6_shim.so", ArtifactType.BINARY, self.shlib_perms,
                     is_optional=True),
            Artifact("vk_swiftshader_icd.json", "vk_swiftshader_icd.json", ArtifactType.BINARY,
                     StandardPermissions.REGULAR, is_optional=True),
        ]
        if self.include_setuid_sandbox:
            artifacts.append(Artifact(f"{progname}_sandbox.stripped", "chrome-sandbox", ArtifactType.BINARY,
                                      StandardPermissions.SANDBOX))
        return artifacts

    def get_resource_artifacts(self):
        artifacts = [
            Artifact("resources.pak", "resources.pak", ArtifactType.RESOURCE, StandardPermissions.REGULAR),
            Artifact("icudtl.dat", "icudtl.dat", ArtifactType.RESOURCE, StandardPermissions.REGULAR),
            Artifact("default_apps", "default_apps", ArtifactType.DIRECTORY, is_optional=True),
        ]
        for pak in (self.output_dir / "locales").glob("*.pak"):
            artifacts.append(Artifact(pak.relative_to(self.output_dir), pathlib.Path("locales") / pak.name,
                                      ArtifactType.RESOURCE, StandardPermissions.REGULAR))
        return artifacts

    def get_icon_artifacts(self):
        raise AssertionError("pack.py packs no icon")
'''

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
    this repository's browser/ and of what else packing reads, and an
    installer module, in a temporary folder."""

    def __init__(self, root):
        self.root = root
        self.out = root / "out"
        self.repo = root / "repo"
        self.installer = root / "installer.py"
        self.installer.write_text(INSTALLER)
        shutil.copytree(REPOSITORY / "browser", self.repo / "browser")
        self.write(self.repo / "infra/ci-runner/browser-inputs.sh", (REPOSITORY / "infra/ci-runner/browser-inputs.sh").read_bytes())
        for name in ("chrome", "chrome_crashpad_handler", "libffmpeg.so", "libvulkan.so.1", "lib/libc++.so",
                     "chrome_sandbox", "chrome_management_service", "libVkICD_mock_icd.so", "content_unittests"):
            unstripped_elf(self.out / name)
        stripped_elf(self.out / "default_apps/libhelper.so")
        for name, data in {
            "resources.pak": b"resources", "icudtl.dat": b"icu", "locales/en-US.pak": b"en",
            "locales/fr.pak": b"fr", "locales/en-US.pak.info": b"not a pak", "args.gn": b"is_debug = false",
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

    @staticmethod
    def write(path, data):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)

    def inputs(self):
        """The repository copy's inputs hash, as the CI stages builds by it."""
        return subprocess.run(
            ["bash", str(self.repo / "infra/ci-runner/browser-inputs.sh"), str(self.repo), "release"],
            check=True, capture_output=True, text=True,
        ).stdout.strip()

    def record(self, variant="release"):
        """Writes build.sh's record of the chrome in the output directory, of
        the repository copy's inputs as they now are."""
        text = (
            f"inputs {self.inputs()}\nvariant {variant}\nsource {'0' * 40}\n"
            f"chrome {sha256((self.out / 'chrome').read_bytes())}\n"
        )
        self.write(self.out / "XRIO_CHROME_BUILD.txt", text.encode())

    def write_sources(self, fonts):
        lines = ["# The fonts", ""] + [f"{name} {sha256(data)} https://example.com/{name}" for name, data in fonts.items()]
        self.write(self.repo / "browser/fonts/sources.txt", ("\n".join(lines) + "\n").encode())

    def write_persona(self, name, version):
        entry = {"device": {"browserVersion": version}, "weight": 1}
        self.write(self.repo / "packages/engine/personas" / name, json.dumps(entry).encode())

    def pack(self, name="browser.tar.xz"):
        archive = self.root / name
        pack.pack(self.installer, self.repo, self.out, archive)
        return archive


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

    def test_names_the_build_by_its_recorded_inputs(self):
        archive = self.fixture.pack()
        with tarfile.open(archive, "r:xz") as tar:
            said = json.load(tar.extractfile("xrio-build.json"))
        self.assertEqual(said, {"version": VERSION, "build": self.fixture.inputs()})

    def test_carries_the_persona_library_as_it_is(self):
        archive = self.fixture.pack()
        with tarfile.open(archive, "r:xz") as tar:
            packed = tar.extractfile("personas/laptop-b.json").read()
        self.assertEqual(packed, (self.fixture.repo / "packages/engine/personas/laptop-b.json").read_bytes())

    def test_two_packings_of_one_build_are_the_same_byte_for_byte(self):
        first = self.fixture.pack("first.tar.xz")
        # Newer dates and another order of creation change nothing.
        os.utime(self.fixture.out / "resources.pak", (2_000_000_000, 2_000_000_000))
        (self.fixture.out / "locales/fr.pak").unlink()
        Fixture.write(self.fixture.out / "locales/fr.pak", b"fr")
        second = self.fixture.pack("second.tar.xz")
        self.assertEqual(first.read_bytes(), second.read_bytes())

    def test_a_build_of_other_inputs_gives_another_archive(self):
        first = self.fixture.pack("first.tar.xz")
        with open(self.fixture.repo / "browser/args/release.gn", "a") as args:
            args.write("# rebuilt\n")
        self.fixture.record()
        second = self.fixture.pack("second.tar.xz")
        self.assertNotEqual(first.read_bytes(), second.read_bytes())
        with tarfile.open(second, "r:xz") as tar:
            self.assertEqual(json.load(tar.extractfile("xrio-build.json"))["build"], self.fixture.inputs())

    def test_refuses_a_chrome_other_than_the_recorded_one(self):
        unstripped_elf(self.fixture.out / "chrome.new")
        with open(self.fixture.out / "chrome.new", "ab") as chrome:
            chrome.write(b"another build")
        os.replace(self.fixture.out / "chrome.new", self.fixture.out / "chrome")
        with self.assertRaisesRegex(pack.PackError, "chrome is not the one build.sh recorded"):
            self.fixture.pack()

    def test_refuses_a_build_of_other_inputs_than_the_repositorys(self):
        # A version moved on in the repository, with the output directory
        # still holding the build of the version before.
        (self.fixture.repo / "browser/chromium_version.txt").write_text("156.0.8078.81\n")
        self.fixture.write_persona("desktop-a.json", "156.0.8078.81")
        self.fixture.write_persona("laptop-b.json", "156.0.8078.81")
        with self.assertRaisesRegex(pack.PackError, "holds a build of the inputs .*: build again"):
            self.fixture.pack()

    def test_refuses_a_build_without_its_record(self):
        (self.fixture.out / "XRIO_CHROME_BUILD.txt").unlink()
        with self.assertRaisesRegex(pack.PackError, "has no XRIO_CHROME_BUILD.txt"):
            self.fixture.pack()

    def test_refuses_a_dcheck_build(self):
        self.fixture.record(variant="dcheck")
        with self.assertRaisesRegex(pack.PackError, "is of a dcheck build"):
            self.fixture.pack()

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
        Fixture.write(self.fixture.out / "xrio_fonts/Anton-Regular.ttf", b"changed")
        with self.assertRaisesRegex(pack.PackError, "Anton-Regular.ttf differs from its checksum"):
            self.fixture.pack()

    def test_refuses_fonts_the_sources_do_not_list(self):
        Fixture.write(self.fixture.out / "xrio_fonts/Extra.ttf", b"extra")
        with self.assertRaisesRegex(pack.PackError, r"not listed \['Extra.ttf'\]"):
            self.fixture.pack()

    def test_refuses_a_persona_library_for_another_version(self):
        self.fixture.write_persona("laptop-b.json", "156.0.8078.79")
        with self.assertRaisesRegex(pack.PackError, "laptop-b.json is for browser version 156.0.8078.79"):
            self.fixture.pack()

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
        before = set(self.root.iterdir())
        with self.assertRaisesRegex(pack.PackError, r"symbol table: \['default_apps/libhelper.so'\]"):
            self.fixture.pack()
        self.assertEqual(set(self.root.iterdir()), before)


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
