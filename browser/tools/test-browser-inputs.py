# SPDX-License-Identifier: AGPL-3.0-only
"""Check browser input identities and record failures through their shell interfaces."""

import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


REPO = Path(__file__).resolve().parents[2]


class BrowserInputsTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.browser = self.root / "browser"
        inputs = {
            "chromium_version.txt": "154.0.8037.97\n",
            "args/common.gn": "is_debug = false\n",
            "args/release.gn": "dcheck_always_on = false\n",
            "args/dcheck.gn": "dcheck_always_on = true\n",
            "unit_tests.txt": "content_unittests Fixture.*\n",
            "fonts/sources.txt": "# No fixture fonts\n",
            "patches/series": "# Fixture patches\nfirst.patch\nlast.patch\n",
            "patches/first.patch": "first patch\n",
            "patches/last.patch": "last patch\n",
            "xrio/nested/source file.cc": "int fixture;\n",
        }
        for name, contents in inputs.items():
            file = self.browser / name
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text(contents)
        (self.browser / "tools").mkdir()
        shutil.copy(REPO / "browser/tools/common.sh", self.browser / "tools")
        subprocess.run(["git", "init", "-q", str(self.root)], check=True)
        subprocess.run(["git", "-C", str(self.root), "add", "browser"], check=True)
        subprocess.run(["git", "-C", str(self.root), "-c", "user.name=Fixture",
                        "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false",
                        "commit", "-qm", "Browser input fixture"], check=True)
        for binary in ("chrome", "content_unittests", "xrio_persona_validator_fixture"):
            executable = self.root / binary
            executable.write_text("#!/bin/sh\nexit 0\n")
            executable.chmod(0o755)

    def hash(self, variant="release", **kwargs):
        return subprocess.run(
            ["bash", str(REPO / "infra/ci-runner/browser-inputs.sh"), str(self.root), variant],
            capture_output=True, text=True, check=False, **kwargs)

    def assert_refused(self, result):
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertEqual(result.stdout, "")

    def test_complete_input_hashes_keep_their_bytes(self):
        # Recorded from the complete fixture before inventory validation.
        for variant, expected in (("release", "6289c7d0ff8d2974\n"), ("dcheck", "6f63bcfca2310819\n")):
            with self.subTest(variant=variant):
                result = self.hash(variant)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout, expected)

    def test_missing_native_directory_emits_no_identity(self):
        shutil.rmtree(self.browser / "xrio")
        for variant in ("release", "dcheck"):
            with self.subTest(variant=variant):
                self.assert_refused(self.hash(variant))

    def test_symlinked_native_directory_emits_no_identity(self):
        native = self.browser / "xrio"
        native.rename(self.root / "native")
        native.symlink_to(self.root / "native", target_is_directory=True)
        self.assert_refused(self.hash())

    def test_patch_series_read_errors_emit_no_identity(self):
        series = self.browser / "patches/series"
        series.unlink()
        series.mkdir()
        self.assert_refused(self.hash())

    def test_partial_patch_series_read_emits_no_identity(self):
        tools = self.root / "bin"
        tools.mkdir()
        failure = tools / "cat"
        failure.write_text("#!/bin/sh\nprintf 'first.patch\\n'\nexit 1\n")
        failure.chmod(0o755)
        self.assert_refused(self.hash(env={**os.environ, "PATH": f"{tools}:{os.environ['PATH']}"}))

    def test_unreadable_native_directory_emits_no_identity(self):
        if os.geteuid() == 0:
            self.skipTest("root can read directories without read permission")
        native = self.browser / "xrio/nested"
        native.chmod(0)
        try:
            self.assert_refused(self.hash())
        finally:
            native.chmod(0o755)

    def test_partial_inventory_and_sort_errors_emit_no_identity(self):
        tools = self.root / "bin"
        tools.mkdir()
        for command in ("find", "sort"):
            with self.subTest(command=command):
                failure = tools / command
                destination = ' >"$3"' if command == "sort" else ""
                failure.write_text("#!/bin/sh\nprintf 'xrio/nested/source file.cc\\0'" + destination + "\nexit 1\n")
                failure.chmod(0o755)
                self.assert_refused(self.hash(env={**os.environ, "PATH": f"{tools}:{os.environ['PATH']}"}))
                failure.unlink()

    def test_patch_series_last_line_counts_without_newline(self):
        before = self.hash()
        self.assertEqual(before.returncode, 0, before.stderr)
        series = self.browser / "patches/series"
        series.write_text(series.read_text().rstrip("\n"))
        after = self.hash()
        self.assertEqual(after.returncode, 0, after.stderr)
        self.assertEqual(after.stdout, before.stdout)

    def test_missing_patch_on_unterminated_last_line_emits_no_identity(self):
        (self.browser / "patches/series").write_text("first.patch\nlast.patch")
        (self.browser / "patches/last.patch").unlink()
        self.assert_refused(self.hash())

    def test_record_writers_propagate_hash_failure_without_errexit(self):
        for writer in ("browser_native_tests_record", "chrome_build_record", "persona_validator_build_record"):
            with self.subTest(writer=writer):
                version = self.browser / "chromium_version.txt"
                version.write_text("154.0.8037.97\n")
                command = ["bash", "-c", 'source "$1"; "$2" "$3" "$3" release',
                           "fixture", str(self.browser / "tools/common.sh"), writer, str(self.root)]
                complete = subprocess.run(command, capture_output=True, text=True, check=False)
                self.assertEqual(complete.returncode, 0, complete.stderr)
                self.assertTrue(complete.stdout.startswith("inputs 6289c7d0ff8d2974\nvariant release\n"))
                version.unlink()
                result = subprocess.run(command, capture_output=True, text=True, check=False)
                self.assert_refused(result)


if __name__ == "__main__":
    unittest.main()
