# SPDX-License-Identifier: AGPL-3.0-only

from hashlib import sha256
import io
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest


TOOLS = Path(__file__).resolve().parent


class SourceArchiveTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.archive = self.root / "source.tar.xz"

    def check(self, extra_name, extra_content, tools=TOOLS):
        with tarfile.open(self.archive, "w:xz") as archive:
            for name, content in (("src/BUILD.gn", b'group("chrome") {}\n'), (extra_name, extra_content)):
                member = tarfile.TarInfo(name)
                member.size = len(content)
                archive.addfile(member, io.BytesIO(content))
        return subprocess.run(
            [sys.executable, "-B", str(tools / "source-archive.py"), "check", str(self.archive)],
            text=True,
            capture_output=True,
        )

    def test_accepts_an_unrelated_profile_fixture_tracked_by_chromium(self):
        result = self.check("src/android_webview/tools/captured_sites_tests/test/data/us.profile", b'{"profile": []}')
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_refuses_unrar_and_profiles_by_name(self):
        for name, diagnosis in (
            ("src/third_party/unrar/src/unrar.cpp", "UnRAR"),
            ("src/v8/tools/builtins-pgo/profiles/x64.profile", "optimization profile"),
            ("src/chrome/build/pgo_profiles/new-platform.profdata", "optimization profile"),
        ):
            with self.subTest(name=name):
                result = self.check(name, b"placeholder")
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(diagnosis, result.stderr)
                self.assertIn(name, result.stderr)

    def test_refuses_the_bytes_of_a_pinned_profile_under_another_name(self):
        tools = self.root / "browser" / "tools"
        tools.mkdir(parents=True)
        shutil.copyfile(TOOLS / "source-archive.py", tools / "source-archive.py")
        profile = b"example pinned profile content"
        (tools.parent / "optimization_profiles.txt").write_text(
            f"version 100.0.0.0\nv8 x64.profile {len(profile)} {sha256(profile).hexdigest()}\n",
            encoding="utf-8",
        )
        result = self.check("src/third_party/dependency/data.bin", profile, tools)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("optimization profile", result.stderr)
        other = self.check("src/third_party/dependency/data.bin", profile.upper(), tools)
        self.assertEqual(other.returncode, 0, other.stderr)


if __name__ == "__main__":
    unittest.main()
