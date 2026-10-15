# SPDX-License-Identifier: AGPL-3.0-only
"""Exercise the membership check with real Git repositories and TypeScript."""

from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


CHECK = Path(__file__).with_name("check-typescript-projects.py")


class TypeScriptProjectsTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        subprocess.run(["git", "init", "-q", str(self.root)], check=True)
        self.write("tsconfig.json", '{"files": [], "references": [{"path": "project"}]}')
        self.write("project/tsconfig.json", '{"files": [], "references": [{"path": "tsconfig.src.json"}]}')
        self.write("project/tsconfig.src.json", '{"include": ["src/**/*.ts"]}')
        self.write("project/src/index.ts", "export {}\n")
        self.track()

    def write(self, name, content):
        target = self.root / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content)

    def track(self):
        subprocess.run(["git", "add", "."], cwd=self.root, check=True)

    def check(self):
        return subprocess.run(
            [sys.executable, str(CHECK)], cwd=self.root, capture_output=True, text=True
        )

    def test_rejects_tracked_files_outside_every_project(self):
        files = [f"stray files/uncovered.{extension}" for extension in ("ts", "tsx", "mts", "cts")]
        for name in files:
            self.write(name, "export {}\n")
        self.track()
        result = self.check()
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        reported = {line.strip() for line in result.stderr.splitlines()[1:]}
        self.assertEqual(reported, set(files))

    def test_accepts_referenced_and_imported_files(self):
        self.write("shared/value.ts", "export const value = 1\n")
        self.write("project/src/index.ts", 'export { value } from "../../shared/value"\n')
        self.track()
        result = self.check()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_ignores_untracked_files(self):
        self.write("untracked.ts", "export {}\n")
        result = self.check()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)


if __name__ == "__main__":
    unittest.main()
