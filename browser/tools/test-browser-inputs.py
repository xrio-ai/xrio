# SPDX-License-Identifier: AGPL-3.0-only
"""Check browser input identities and record failures through their shell interfaces."""

import hashlib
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
            "NOTICE": "browser notice\n",
            "required-credits.json": "{}\n",
            "tools/write-browser-spdx.py": "SPDX generator fixture\n",
            "patches/series": "# Fixture patches\nfirst.patch\nlast.patch\n",
            "patches/first.patch": "first patch\n",
            "patches/last.patch": "last patch\n",
            "xrio/nested/source file.cc": "int fixture;\n",
        }
        for name, contents in inputs.items():
            file = self.browser / name
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text(contents)
        shutil.copy(REPO / "browser/tools/common.sh", self.browser / "tools")
        subprocess.run(["git", "init", "-q", str(self.root)], check=True)
        subprocess.run(["git", "-C", str(self.root), "add", "browser"], check=True)
        subprocess.run(["git", "-C", str(self.root), "-c", "user.name=Fixture",
                        "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false",
                        "commit", "-qm", "Browser input fixture"], check=True)
        subprocess.run(["python3", str(REPO / "browser/tools/fixtures/licenses.py"), str(self.root), "both"], check=True)
        for binary in ("chrome", "content_unittests", "xrio_persona_validator_fixture",
                       "Chromium.app/Contents/MacOS/Chromium"):
            executable = self.root / binary
            executable.parent.mkdir(parents=True, exist_ok=True)
            executable.write_text("#!/bin/sh\nexit 0\n")
            executable.chmod(0o755)
        packaging = self.root / "Chromium Packaging/signing"
        packaging.mkdir(parents=True)
        (packaging / "pipeline.py").write_text("# Signing fixture\n")

    def system(self, name):
        """An environment in which `uname -s` says the build runs on `name`."""
        tools = self.root / f"uname-{name}"
        tools.mkdir(exist_ok=True)
        uname = tools / "uname"
        uname.write_text(f'#!/bin/sh\n[ "$*" = -s ] && echo {name} && exit 0\nexec {shutil.which("uname")} "$@"\n')
        uname.chmod(0o755)
        return {**os.environ, "PATH": f"{tools}:{os.environ['PATH']}"}

    def hash(self, variant="release", *system, **kwargs):
        return subprocess.run(
            ["bash", str(REPO / "infra/ci-runner/browser-inputs.sh"), str(self.root), variant, *system],
            capture_output=True, text=True, check=False, **kwargs)

    def test_a_windows_builds_hash_adds_its_settings_alone(self):
        (self.browser / "args/win.gn").write_text('target_os = "win"\n')
        before, windows = self.hash().stdout, self.hash("release", "win").stdout
        self.assertRegex(windows, r"^[0-9a-f]{16}\n$")
        self.assertNotEqual(windows, before)
        (self.browser / "args/win.gn").write_text('target_os = "win"\ntarget_cpu = "x64"\n')
        self.assertEqual(self.hash().stdout, before)
        self.assertNotEqual(self.hash("release", "win").stdout, windows)

    def test_a_variant_optimized_with_a_profile_adds_the_list_of_profiles_alone(self):
        (self.browser / "optimization_profiles.txt").write_text("version 154.0.8037.97\n")
        release, dcheck = self.hash().stdout, self.hash("dcheck").stdout
        (self.browser / "args/release.gn").write_text("dcheck_always_on = false\nchrome_pgo_phase = 2\n")
        optimized = self.hash().stdout
        self.assertRegex(optimized, r"^[0-9a-f]{16}\n$")
        self.assertNotEqual(optimized, release)
        self.assertEqual(optimized, self.expected_hash())
        (self.browser / "optimization_profiles.txt").write_text("version 154.0.8037.98\n")
        self.assertNotEqual(self.hash().stdout, optimized)
        self.assertEqual(self.hash().stdout, self.expected_hash())
        self.assertEqual(self.hash("dcheck").stdout, dcheck)

    def test_a_profile_set_in_the_common_settings_adds_the_list_to_every_variant_that_keeps_it(self):
        (self.browser / "optimization_profiles.txt").write_text("version 154.0.8037.97\n")
        release = self.hash().stdout
        (self.browser / "args/common.gn").write_text("is_debug = false\nchrome_pgo_phase = 2\n")
        (self.browser / "args/dcheck.gn").write_text("dcheck_always_on = true\nchrome_pgo_phase = 0\n")
        self.assertNotEqual(self.hash().stdout, release)
        self.assertEqual(self.hash().stdout, self.expected_hash())
        self.assertEqual(self.hash("dcheck").stdout, self.expected_hash("dcheck"))
        (self.browser / "optimization_profiles.txt").write_text("version 154.0.8037.98\n")
        self.assertEqual(self.hash().stdout, self.expected_hash())
        self.assertEqual(self.hash("dcheck").stdout, self.expected_hash("dcheck"))

    def profiles_taken(self, *files):
        """What common.sh's profiles_taken prints for the args FILES, and its status."""
        result = subprocess.run(["bash", "-c", 'source "$1"; shift; profiles_taken "$@"', "_",
                                 str(self.browser / "tools/common.sh"), *files], capture_output=True, text=True)
        return result.stdout.split(), result.returncode

    def test_a_builders_own_profile_takes_neither_of_googles_whatever_its_path_holds(self):
        (self.browser / "args/release.gn").write_text(
            "chrome_pgo_phase = 2  # optimized\n"
            'pgo_data_path = "//out/build#88/profile.profdata"\n'
            "v8_enable_builtins_optimization = false\n")
        self.assertEqual(self.profiles_taken("common.gn", "release.gn"), ([], 0))
        (self.browser / "args/release.gn").write_text("chrome_pgo_phase = 2  # optimized\n")
        self.assertEqual(self.profiles_taken("common.gn", "release.gn"), (["chromium", "v8"], 0))

    def test_refuses_a_profile_setting_it_cannot_read_on_one_line(self):
        (self.browser / "args/release.gn").write_text("dcheck_always_on = false\nchrome_pgo_phase =\n  2\n")
        result = self.hash()
        self.assert_refused(result)
        self.assertIn("release.gn:2: write chrome_pgo_phase", result.stderr)

    def test_hashes_an_asan_build_by_its_own_settings_and_refuses_another_variant(self):
        (self.browser / "args/asan.gn").write_text("is_asan = true\n")
        (self.browser / "args/win.gn").write_text('target_os = "win"\n')
        asan = self.hash("asan", "win")
        self.assertEqual(asan.returncode, 0, asan.stderr)
        self.assertRegex(asan.stdout, r"^[0-9a-f]{16}\n$")
        self.assertNotEqual(asan.stdout, self.hash("release", "win").stdout)
        other = self.hash("tsan")
        self.assertEqual(other.returncode, 2)
        self.assertEqual(other.stdout, "")
        self.assertIn("CI stages release, dcheck and asan builds, not 'tsan'", other.stderr)

    def test_refuses_a_target_system_other_than_windows(self):
        result = self.hash("release", "mac")
        self.assertEqual(result.returncode, 2)
        self.assertEqual(result.stdout, "")
        self.assertIn("win or left out, not 'mac'", result.stderr)

    def assert_refused(self, result):
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertEqual(result.stdout, "")

    def test_complete_input_hashes_keep_their_bytes(self):
        # The complete fixture includes the notice and its SPDX generator.
        for variant, expected in (("release", "a81bc7b3b5d8481e\n"), ("dcheck", "df1d4952a48ab3ac\n")):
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

    def add_dependency(self, path, patches):
        """Gives the fixture a dependency's series, at browser/patches/<path>."""
        directory = self.browser / "patches" / path
        directory.mkdir(parents=True)
        (directory / "series").write_text("# Fixture dependency\n" + "".join(patch + "\n" for patch in patches))
        for patch in patches:
            (directory / patch).write_text(f"{path} {patch}\n")

    def expected_hash(self, variant="release"):
        """The identity, computed apart from the shell: every input's checksum
        and path, in the order the inputs apply."""
        files = ["chromium_version.txt", "args/common.gn", f"args/{variant}.gn", "unit_tests.txt", "fonts/sources.txt",
                 "NOTICE", "required-credits.json", "tools/write-browser-spdx.py"]
        settings = "".join((self.browser / "args" / name).read_text() for name in ("common.gn", f"{variant}.gn"))
        if "chrome_pgo_phase = 2\n" in settings.split("chrome_pgo_phase = 0\n")[-1]:
            files.append("optimization_profiles.txt")
        def series(directory):
            lines = (self.browser / directory / "series").read_text().splitlines()
            return [f"{directory}/{line}" for line in lines if line and not line.startswith("#")]
        files += series("patches")
        dependencies = sorted(str(series_file.parent.relative_to(self.browser / "patches"))
                              for series_file in (self.browser / "patches").glob("*/**/series"))
        for dependency in dependencies:
            files += series(f"patches/{dependency}")
        files += sorted((str(file.relative_to(self.browser)) for file in (self.browser / "xrio").rglob("*") if file.is_file()),
                        key=lambda name: name.encode())
        lines = "".join(hashlib.sha256((self.browser / file).read_bytes()).hexdigest() + f" {file}\n" for file in files)
        return hashlib.sha256(lines.encode()).hexdigest()[:16] + "\n"

    def test_reference_hash_matches_without_dependencies(self):
        self.assertEqual(self.hash().stdout, self.expected_hash())

    def test_dependency_patches_follow_src_patches_in_path_order(self):
        before = self.hash().stdout
        # Made out of order: the identity takes the dependencies sorted by path.
        self.add_dependency("third_party/zeta", ["z.patch"])
        self.add_dependency("third_party/alpha", ["second.patch", "first.patch"])
        result = self.hash()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotEqual(result.stdout, before)
        self.assertEqual(result.stdout, self.expected_hash())
        dcheck = self.hash("dcheck")
        self.assertEqual(dcheck.stdout, self.expected_hash("dcheck"))

    def test_dependency_patch_contents_and_order_change_the_identity(self):
        self.add_dependency("third_party/alpha", ["first.patch", "second.patch"])
        before = self.hash().stdout
        series = self.browser / "patches/third_party/alpha/series"
        series.write_text("second.patch\nfirst.patch\n")
        reordered = self.hash().stdout
        self.assertNotEqual(reordered, before)
        (self.browser / "patches/third_party/alpha/first.patch").write_text("changed\n")
        self.assertNotIn(self.hash().stdout, (before, reordered))

    def test_unreadable_dependency_series_emits_no_identity(self):
        if os.geteuid() == 0:
            self.skipTest("root can read files without read permission")
        self.add_dependency("third_party/alpha", ["first.patch"])
        series = self.browser / "patches/third_party/alpha/series"
        series.chmod(0)
        try:
            self.assert_refused(self.hash())
        finally:
            series.chmod(0o644)

    def test_missing_dependency_patch_emits_no_identity(self):
        self.add_dependency("third_party/alpha", ["first.patch"])
        (self.browser / "patches/third_party/alpha/first.patch").unlink()
        self.assert_refused(self.hash())

    def test_link_in_patches_emits_no_identity(self):
        self.add_dependency("third_party/alpha", ["first.patch"])
        (self.browser / "patches/third_party/linked").symlink_to("alpha", target_is_directory=True)
        self.assert_refused(self.hash())

    def test_dependency_path_outside_the_pattern_emits_no_identity(self):
        self.add_dependency("third_party/a b", ["first.patch"])
        self.assert_refused(self.hash())

    def test_records_name_each_patched_dependency_revision(self):
        dependency = self.root / "third_party/alpha"
        subprocess.run(["git", "init", "-q", str(dependency)], check=True)
        subprocess.run(["git", "-C", str(dependency), "-c", "user.name=Fixture",
                        "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false",
                        "commit", "-q", "--allow-empty", "-m", "Dependency fixture"], check=True)
        revision = subprocess.run(["git", "-C", str(dependency), "rev-parse", "HEAD"],
                                  capture_output=True, text=True, check=True).stdout.strip()
        source = subprocess.run(["git", "-C", str(self.root), "rev-parse", "HEAD"],
                                capture_output=True, text=True, check=True).stdout.strip()
        self.add_dependency("third_party/alpha", ["first.patch"])
        command = ["bash", "-c", 'source "$1"; chrome_build_record "$2" "$2" release',
                   "fixture", str(self.browser / "tools/common.sh"), str(self.root)]
        # On macOS the record names the app bundle instead of the executable.
        for system, identity in (("Linux", "chrome"), ("Darwin", "chrome_app")):
            with self.subTest(system=system):
                result = subprocess.run(command, capture_output=True, text=True, check=False,
                                        env=self.system(system))
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn(f"\nsource {source}\ndependency third_party/alpha {revision}\n", result.stdout)
                self.assertIn(f"\n{identity} ", result.stdout)

    def test_mac_record_names_the_packaging_folder_only_for_release(self):
        command = ["bash", "-c", 'source "$1"; chrome_build_record "$2" "$2" "${3:-release}"',
                   "fixture", str(self.browser / "tools/common.sh"), str(self.root)]
        environment = self.system("Darwin")
        result = subprocess.run(command, capture_output=True, text=True, check=False, env=environment)
        self.assertEqual(result.returncode, 0, result.stderr)
        names = [line.split(" ")[0] for line in result.stdout.splitlines()]
        self.assertEqual(names[-2:], ["chrome_app", "chrome_packaging"])
        # The release signs the app with the scripts and entitlements in that
        # folder, so a build without it has no record.
        shutil.rmtree(self.root / "Chromium Packaging")
        result = subprocess.run(command, capture_output=True, text=True, check=False, env=environment)
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("chrome_packaging", result.stdout)
        # Only a release build is signed, so build.sh makes the folder for
        # no other variant, whose record names the app alone.
        result = subprocess.run([*command, "dcheck"], capture_output=True, text=True, check=False, env=environment)
        self.assertEqual(result.returncode, 0, result.stderr)
        names = [line.split(" ")[0] for line in result.stdout.splitlines()]
        self.assertEqual(names[-1], "chrome_app")
        self.assertNotIn("chrome_packaging", names)

    def test_record_writers_propagate_hash_failure_without_errexit(self):
        writers = ("browser_native_tests_record", "chrome_build_record", "persona_validator_build_record")
        for system in ("Linux", "Darwin"):
            for writer in writers:
                with self.subTest(system=system, writer=writer):
                    version = self.browser / "chromium_version.txt"
                    version.write_text("154.0.8037.97\n")
                    command = ["bash", "-c", 'source "$1"; "$2" "$3" "$3" release',
                               "fixture", str(self.browser / "tools/common.sh"), writer, str(self.root)]
                    environment = self.system(system)
                    complete = subprocess.run(command, capture_output=True, text=True, check=False,
                                              env=environment)
                    self.assertEqual(complete.returncode, 0, complete.stderr)
                    self.assertTrue(complete.stdout.startswith("inputs a81bc7b3b5d8481e\nvariant release\n"))
                    version.unlink()
                    result = subprocess.run(command, capture_output=True, text=True, check=False,
                                            env=environment)
                    self.assert_refused(result)


if __name__ == "__main__":
    unittest.main()
