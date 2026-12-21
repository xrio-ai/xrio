# SPDX-License-Identifier: AGPL-3.0-only
"""Checks take-windows-files.py, run as the release workflow runs it, on
archives written here: it takes exactly the listed PE files, found by their
header, and refuses every archive whose PE files are not the list, or are
signed, or that holds a link or a name twice, leaving nothing behind."""

from hashlib import sha256
import os
from pathlib import Path
import random
import shutil
import subprocess
import sys
import tarfile
from tempfile import TemporaryDirectory
import unittest

sys.path.insert(0, str(Path(__file__).with_name("fixtures")))
from windows_archive import listed, pe, write_archive

SCRIPT = Path(__file__).with_name("take-windows-files.py")
SIGNED_FILES = Path(__file__).with_name("windows") / "signed-files.txt"
NAMES = ["chrome.dll", "chrome.exe", "chrome_elf.dll", "ffmpeg.dll", "notification_helper.exe", "vulkan-1.dll"]


class TakeWindowsFilesTest(unittest.TestCase):
    def setUp(self):
        self.scratch = TemporaryDirectory()
        self.addCleanup(self.scratch.cleanup)
        self.root = Path(self.scratch.name)
        self.archive = self.root / "xrio-browser-1.2.3.4-win32-x64.tar.xz"
        self.listed = self.root / "signed-files.txt"
        self.folder = self.root / "taken"
        self.write_list(NAMES)

    def write_list(self, names):
        self.listed.write_text("# A comment, then a blank line.\n\n" + "".join(f"{name}\n" for name in names))

    def write_archive(self, members):
        write_archive(self.archive, members)

    def run_script(self, archive=None, listed=None):
        return subprocess.run(
            [sys.executable, "-I", str(SCRIPT), str(archive or self.archive), str(listed or self.listed), str(self.folder)],
            check=False, capture_output=True, text=True)

    def assert_refused(self, reason):
        ran = self.run_script()
        self.assertNotEqual(ran.returncode, 0, ran.stdout)
        self.assertIn(reason, ran.stderr)
        self.assertFalse(self.folder.exists(), "a refusal leaves the folder")

    def listed_members(self, signed=()):
        return [(name, pe(name.encode() * 3, signed=name in signed)) for name in NAMES]

    def test_takes_the_listed_pe_files_and_writes_their_manifest(self):
        members = self.listed_members() + [
            ("locales/en-US.pak", b"a locale"),
            ("README.dll", b"MZ, but no PE header"),
            ("xrio-build.json", b"{}"),
            ("empty", b""),
        ]
        self.write_archive(list(reversed(members)))
        ran = self.run_script()
        self.assertEqual(ran.returncode, 0, ran.stderr)
        self.assertEqual(sorted(path.name for path in self.folder.iterdir()), ["files", "manifest.txt"])
        expected = dict(self.listed_members())
        self.assertEqual(sorted(path.name for path in (self.folder / "files").iterdir()), sorted(expected))
        for name, data in expected.items():
            self.assertEqual((self.folder / "files" / name).read_bytes(), data)
        manifest = (self.folder / "manifest.txt").read_bytes()
        lines = [f"{sha256(expected[name]).hexdigest()}  {name}\n" for name in sorted(expected, key=str.encode)]
        self.assertEqual(manifest, "".join(lines).encode())

    def test_reads_a_pe32_file_as_pe_too(self):
        members = self.listed_members()
        members[0] = (NAMES[0], pe(signed=True, magic=0x10B))
        self.write_archive(members)
        self.assert_refused(f"holds {NAMES[0]} signed already")

    def test_reads_the_list_the_release_signs(self):
        names = listed(SIGNED_FILES)
        self.assertEqual(len(names), 12)
        self.write_archive([(name, pe()) for name in names])
        ran = self.run_script(listed=SIGNED_FILES)
        self.assertEqual(ran.returncode, 0, ran.stderr)
        self.assertEqual(len((self.folder / "manifest.txt").read_text().splitlines()), 12)

    def test_refuses_a_pe_file_the_list_does_not_name(self):
        for name in ("extra.dll", "swiftshader/libEGL.dll", "resources.pak", "./chrome.exe"):
            with self.subTest(name=name):
                self.write_archive(self.listed_members() + [(name, pe())])
                self.assert_refused(f"holds the PE file {name}, which the list of signed files does not name")

    def test_refuses_an_archive_without_a_listed_pe_file(self):
        for kept in (b"MZ, but no PE header", b"not a binary", None):
            with self.subTest(kept=kept):
                members = self.listed_members()[1:]
                if kept is not None:
                    members.append((NAMES[0], kept))
                self.write_archive(members)
                self.assert_refused(f"holds no PE file {NAMES[0]}, which the list of signed files names")

    def test_refuses_a_signed_file(self):
        self.write_archive(self.listed_members(signed={"ffmpeg.dll"}))
        self.assert_refused("holds ffmpeg.dll signed already")

    def test_refuses_links_and_a_name_twice(self):
        cases = [
            (self.listed_members() + [("extra.dll", tarfile.SYMTYPE, "chrome.dll")], "extra.dll, a link"),
            (self.listed_members() + [("other", tarfile.LNKTYPE, "chrome.dll")], "other, a link"),
            ([("chrome.exe", tarfile.SYMTYPE, "x")] + self.listed_members()[:1], "chrome.exe, a link"),
            (self.listed_members() + [("chrome.exe", pe(b"again"))], "holds chrome.exe twice"),
            (self.listed_members() + [("notes.txt", b"a"), ("notes.txt", b"b")], "holds notes.txt twice"),
        ]
        for members, reason in cases:
            with self.subTest(reason=reason):
                self.write_archive(members)
                self.assert_refused(reason)

    def test_refuses_an_archive_cut_short(self):
        self.write_archive(self.listed_members())
        data = self.archive.read_bytes()
        # Within its members, and within the xz stream's own end, after tar's last block.
        for kept in (len(data) // 2, len(data) - 12, len(data) - 1):
            with self.subTest(kept=kept):
                self.archive.write_bytes(data[:kept])
                ran = self.run_script()
                self.assertNotEqual(ran.returncode, 0)
                self.assertFalse(self.folder.exists())

    def test_refuses_a_folder_that_exists_and_leaves_it(self):
        self.write_archive(self.listed_members())
        self.folder.mkdir()
        (self.folder / "kept").write_text("kept")
        ran = self.run_script()
        self.assertNotEqual(ran.returncode, 0)
        self.assertIn("exists already", ran.stderr)
        self.assertEqual((self.folder / "kept").read_text(), "kept")

    def test_refuses_a_list_it_cannot_read(self):
        self.write_archive(self.listed_members())
        cases = [
            ([], "lists no file"),
            (["chrome.exe", "Chrome.EXE"], "a name is given twice"),
            (["sub/chrome.exe"], "sub/chrome.exe is not the name"),
            (["chrome.pak"], "chrome.pak is not the name"),
            (["chrome exe.dll"], "chrome exe.dll is not the name"),
        ]
        for names, reason in cases:
            with self.subTest(names=names):
                self.write_list(names)
                self.assert_refused(reason)

    def test_generated_archives_pass_exactly_when_their_pe_files_are_the_list_unsigned(self):
        seed = int(os.environ.get("XRIO_TEST_SEED", random.randrange(1 << 32)))
        print(f"seed {seed}", file=sys.stderr)
        generator = random.Random(seed)
        universe = NAMES + ["extra.dll", "tool.exe", "locales/en-US.pak", "resources.pak", "sub/library.dll"]
        for trial in range(40):
            with self.subTest(trial=trial, seed=seed):
                # A name no list may give is a PE file less often, so that about one trial in five passes.
                pe_names = {name for name in universe
                            if generator.random() < (0.5 if name.endswith((".exe", ".dll")) and "/" not in name else 0.15)}
                # Every draw below walks names in a fixed order, so that a seed gives the same archives again.
                listable = [name for name in NAMES + ["extra.dll", "tool.exe"] if generator.random() < 0.5]
                # Either names drawn apart from the PE files, or the PE files' own names that a list may give.
                listable_pe = {name for name in pe_names if "/" not in name and name.endswith((".exe", ".dll"))}
                listed = set(listable) if generator.random() < 0.5 else listable_pe
                listed = listed or {"chrome.exe"}
                signed = {name for name in sorted(pe_names) if generator.random() < 0.1}
                members = [(name, pe(generator.randbytes(generator.randint(0, 300)), signed=name in signed))
                           for name in sorted(pe_names)]
                members += [(name, b"MZ" + generator.randbytes(generator.randint(0, 60)))
                            for name in universe if name not in pe_names and generator.random() < 0.5]
                generator.shuffle(members)
                self.write_archive(members)
                self.write_list(sorted(listed))
                ran = self.run_script()
                if pe_names == listed and not signed:
                    self.assertEqual(ran.returncode, 0, ran.stderr)
                    manifest = (self.folder / "manifest.txt").read_text().splitlines()
                    self.assertEqual([line.split("  ")[1] for line in manifest], sorted(listed, key=str.encode))
                    for line in manifest:
                        digest, name = line.split("  ")
                        self.assertEqual(sha256((self.folder / "files" / name).read_bytes()).hexdigest(), digest)
                    shutil.rmtree(self.folder)
                else:
                    self.assertNotEqual(ran.returncode, 0, f"{sorted(pe_names)} {sorted(listed)} {sorted(signed)}")
                    self.assertFalse(self.folder.exists())


if __name__ == "__main__":
    unittest.main()
