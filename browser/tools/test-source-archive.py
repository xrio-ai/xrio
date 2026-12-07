# SPDX-License-Identifier: AGPL-3.0-only

from hashlib import sha256
import io
import json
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
        for script in ("source-archive.py", "source_inputs.py"):
            shutil.copyfile(TOOLS / script, tools / script)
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

    def build_fixture(self):
        src = self.root / "chromium" / "src"
        out = src / "out" / "release"
        out.mkdir(parents=True)
        for name, content in {
            "DEPS": "# fixture dependencies\n",
            "compile.py": "print('building')\n",
            "script data.js": "export const data = 1;\n",
            "input.cc": "int main() {}\n",
            "input.h": "#pragma once\n",
            "BUILD.gn": "group(\"chrome\") {}\n",
            "third_party/unrar/src/library.cpp": "// excluded from the build\n",
        }.items():
            path = src / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content, encoding="utf-8")
        subprocess.run(["git", "init", "-q", str(src)], check=True)
        subprocess.run(["git", "-C", str(src), "add", "."], check=True)
        subprocess.run(
            ["git", "-C", str(src), "-c", "user.email=test@example.invalid", "-c", "user.name=Fixture",
             "commit", "-qm", "Sources"],
            check=True,
        )
        revision = subprocess.check_output(["git", "-C", str(src), "rev-parse", "HEAD"], text=True).strip()
        (out / "build.ninja.d").write_text("build.ninja.stamp: ../../BUILD.gn\n", encoding="utf-8")
        (out / "args.gn").write_text("is_official_build = true\n", encoding="utf-8")
        (out / ".siso_filegroups").write_text('{"filegroups": {}}\n', encoding="utf-8")
        record = out / "XRIO_CHROME_BUILD.txt"
        record.write_text(f"variant release\nsource {revision}\nchrome {'a' * 64}\n", encoding="utf-8")
        siso = src / "third_party" / "siso" / "cipd" / "siso"
        siso.parent.mkdir(parents=True)
        siso.write_text(
            "#!/bin/sh\n"
            "case \"$1 $2\" in\n"
            "  'version -online=false') echo 'siso v1.6.3';;\n"
            "  'query inputs') printf '%s\\n' chrome ../../input.cc;;\n"
            "  'query deps') echo '{\"target\":\"chrome\",\"deps\":[\"../../input.h\"]}';;\n"
            "  'query commands') echo '../../compile.py ../../input.cc --data=\"../../script data.js\"';;\n"
            "  *) exit 1;;\n"
            "esac\n",
            encoding="utf-8",
        )
        siso.chmod(0o755)
        return src, out, record, revision

    def run_source_tool(self, *arguments):
        return subprocess.run(
            [sys.executable, "-B", str(TOOLS / "source-archive.py"), *map(str, arguments)],
            capture_output=True,
            text=True,
        )

    def test_records_command_and_dependency_inputs_against_the_chrome_build(self):
        src, out, record, revision = self.build_fixture()
        result = self.run_source_tool("record", src, out, record, "linux")
        self.assertEqual(result.returncode, 0, result.stderr)
        data = json.loads((out / "xrio-source-manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(data["chromeBuild"], sha256(record.read_bytes()).hexdigest())
        self.assertEqual(data["repositories"]["."], revision)
        self.assertEqual(data["files"]["compile.py"], sha256(b"print('building')\n").hexdigest())
        self.assertEqual(data["files"]["input.h"], sha256(b"#pragma once\n").hexdigest())
        self.assertIn("script data.js", data["files"])

    def test_refuses_an_unclassified_hook_input(self):
        src, out, record, _ = self.build_fixture()
        (src / "hook-output.dat").write_bytes(b"generated by a hook")
        (out / ".siso_filegroups").write_text(
            '{"filegroups": {"fixture": ["hook-output.dat"]}}\n', encoding="utf-8"
        )
        result = self.run_source_tool("record", src, out, record, "linux")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("unclassified build inputs:\nhook-output.dat", result.stderr)
        self.assertFalse((out / "xrio-source-manifest.json").exists())

    def test_packs_the_built_sources_and_checks_them_against_the_manifest(self):
        src, out, record, _ = self.build_fixture()
        revision_file = src / "build/util/LASTCHANGE"
        revision_file.parent.mkdir(parents=True)
        revision_file.write_text("LASTCHANGE=the recorded revision\n", encoding="utf-8")
        (out / "build.ninja.d").write_text(
            "build.ninja.stamp: ../../BUILD.gn ../../build/util/LASTCHANGE\n", encoding="utf-8"
        )
        captured = self.run_source_tool("record", src, out, record, "linux")
        self.assertEqual(captured.returncode, 0, captured.stderr)

        # Git supplies the tracked bytes. The sidecar supplies the generated
        # bytes regardless of later changes in the checkout.
        (src / "input.cc").write_text("edited after building\n", encoding="utf-8")
        revision_file.unlink()
        packed = self.run_source_tool("pack", self.archive, src, "--build", out)
        self.assertEqual(packed.returncode, 0, packed.stderr)
        with tarfile.open(self.archive, "r:xz") as archive:
            self.assertEqual(archive.extractfile("src/input.cc").read(), b"int main() {}\n")
            self.assertEqual(
                archive.extractfile("platforms/linux/src/build/util/LASTCHANGE").read(),
                b"LASTCHANGE=the recorded revision\n",
            )
            self.assertNotIn("src/third_party/unrar/src/library.cpp", archive.getnames())
            self.assertIn("browser/patches/series", archive.getnames())
            guide = archive.extractfile("REBUILDING.md").read()
            self.assertIn(b"chrome_pgo_phase = 0", guide)
            self.assertIn(b"generate_profile.py", guide)

    def test_refuses_to_publish_when_the_tracked_bytes_differ_from_the_build(self):
        src, out, record, _ = self.build_fixture()
        (src / "input.cc").write_text("edited before building\n", encoding="utf-8")
        captured = self.run_source_tool("record", src, out, record, "linux")
        self.assertEqual(captured.returncode, 0, captured.stderr)
        packed = self.run_source_tool("pack", self.archive, src, "--build", out)
        self.assertNotEqual(packed.returncode, 0)
        self.assertIn("archive input differs from the build: src/input.cc", packed.stderr)
        self.assertFalse(self.archive.exists())


if __name__ == "__main__":
    unittest.main()
