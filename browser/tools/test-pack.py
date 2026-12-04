# SPDX-License-Identifier: AGPL-3.0-only
"""Check pack.py on a stand-in build: an output directory with what
Chromium's installer installs and more, a stand-in for the installer's
module with the same interface, and a copy of this repository's files the
packing reads. Its binaries are a system ELF file given a symbol table, so
that stripping can be seen."""

import importlib.util
import io
import json
import os
import subprocess
import tarfile
import tempfile
import unittest
from pathlib import Path

TOOL = Path(__file__).resolve().parent / "pack.py"
_spec = importlib.util.spec_from_file_location("pack", TOOL)
pack = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(pack)

VERSION = "156.0.8078.80"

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
    shell = Path("/bin/sh").resolve()
    subprocess.run(["objcopy", "--add-symbol", "xrio_test=.text:0", str(shell), str(path)], check=True)
    path.chmod(0o775)


def has_symbol_table(path):
    with open(path, "rb") as file:
        def read(offset, length):
            file.seek(offset)
            return file.read(length)

        return pack.has_symbol_table(read)


class Fixture:
    """An output directory, a repository copy and an installer module in a
    temporary folder."""

    def __init__(self, root):
        self.root = root
        self.out = root / "out"
        self.repo = root / "repo"
        self.installer = root / "installer.py"
        self.installer.write_text(INSTALLER)
        for name in ("chrome", "chrome_crashpad_handler", "libffmpeg.so", "libvulkan.so.1",
                     "chrome_sandbox", "chrome_management_service", "libVkICD_mock_icd.so", "content_unittests"):
            self.write(self.out / name, b"")
            unstripped_elf(self.out / name)
        for name, data in {
            "resources.pak": b"resources", "icudtl.dat": b"icu", "locales/en-US.pak": b"en",
            "locales/fr.pak": b"fr", "locales/en-US.pak.info": b"not a pak", "args.gn": b"is_debug = false",
            "vk_swiftshader_icd.json": b"{}", "default_apps/external_extensions.json": b"{}",
            "obj/chrome/chrome.ninja": b"rule", "gen/version.h": b"#define VERSION",
        }.items():
            self.write(self.out / name, data)
        for name, data in FONTS.items():
            self.write(self.out / "xrio_fonts" / name, data)
        self.write(self.repo / "browser/chromium_version.txt", f"{VERSION}\n".encode())
        self.write_sources(FONTS)
        for name in ("desktop-a.json", "laptop-b.json"):
            self.write_persona(name, VERSION)

    @staticmethod
    def write(path, data):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)

    def write_sources(self, fonts):
        lines = ["# The fonts", ""] + [
            f"{name} {pack.hashlib.sha256(data).hexdigest()} https://example.com/{name}" for name, data in fonts.items()
        ]
        self.write(self.repo / "browser/fonts/sources.txt", ("\n".join(lines) + "\n").encode())

    def write_persona(self, name, version):
        entry = {"device": {"browserVersion": version}, "weight": 1}
        self.write(self.repo / "packages/engine/personas" / name, json.dumps(entry).encode())

    def pack(self, name="browser.tar.xz", build="d0c665270ea878d1"):
        archive = self.root / name
        pack.pack(self.installer, self.repo, self.out, archive, build)
        return archive


EXPECTED = {
    "chrome", "chrome_crashpad_handler", "libvulkan.so.1", "vk_swiftshader_icd.json", "resources.pak",
    "icudtl.dat", "default_apps/external_extensions.json", "locales/en-US.pak", "locales/fr.pak",
    "libffmpeg.so", "xrio_fonts/Anton-Regular.ttf", "xrio_fonts/ubuntu2404/usr/share/fonts/truetype/a.ttf",
    "personas/desktop-a.json", "personas/laptop-b.json", "xrio-build.json",
}
BINARIES = {"chrome", "chrome_crashpad_handler", "libvulkan.so.1", "libffmpeg.so"}


def files_of(archive):
    with tarfile.open(archive, "r:xz") as tar:
        return {member.name: member for member in tar if member.isfile()}


class PackTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.fixture = Fixture(Path(self.folder.name))

    def test_holds_the_installers_files_and_xrios_own_and_nothing_else(self):
        archive = self.fixture.pack()
        self.assertEqual(set(files_of(archive)), EXPECTED)

    def test_strips_every_binary(self):
        self.assertTrue(has_symbol_table(self.fixture.out / "chrome"))
        archive = self.fixture.pack()
        unpacked = Path(self.folder.name) / "unpacked"
        with tarfile.open(archive, "r:xz") as tar:
            tar.extractall(unpacked)
        for name in BINARIES:
            with self.subTest(name=name):
                self.assertIs(has_symbol_table(unpacked / name), False)
                self.assertLess((unpacked / name).stat().st_size, (self.fixture.out / name).stat().st_size)

    def test_gives_the_installers_modes_and_no_owner_or_date(self):
        files = files_of(self.fixture.pack())
        for name, member in files.items():
            with self.subTest(name=name):
                self.assertEqual(member.mode, 0o755 if name in BINARIES else 0o644)
                self.assertEqual((member.uid, member.gid, member.uname, member.gname, member.mtime), (0, 0, "", "", 0))

    def test_names_the_build_and_its_version(self):
        archive = self.fixture.pack(build="0123456789abcdef")
        with tarfile.open(archive, "r:xz") as tar:
            said = json.load(tar.extractfile("xrio-build.json"))
        self.assertEqual(said, {"version": VERSION, "build": "0123456789abcdef"})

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

    def test_another_build_gives_another_archive(self):
        first = self.fixture.pack("first.tar.xz", build="1111111111111111")
        second = self.fixture.pack("second.tar.xz", build="2222222222222222")
        self.assertNotEqual(first.read_bytes(), second.read_bytes())

    def test_a_missing_optional_artifact_is_left_out(self):
        (self.fixture.out / "libvulkan.so.1").unlink()
        self.assertEqual(set(files_of(self.fixture.pack())), EXPECTED - {"libvulkan.so.1"})

    def test_refuses_a_build_without_a_required_artifact(self):
        (self.fixture.out / "icudtl.dat").unlink()
        with self.assertRaisesRegex(pack.PackError, "icudtl.dat, which Chromium's installer requires"):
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

    def test_leaves_nothing_behind_when_it_fails(self):
        (self.fixture.out / "icudtl.dat").unlink()
        before = set(Path(self.folder.name).iterdir())
        with self.assertRaises(pack.PackError):
            self.fixture.pack()
        self.assertEqual(set(Path(self.folder.name).iterdir()), before)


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


if __name__ == "__main__":
    unittest.main()
