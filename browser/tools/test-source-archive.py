# SPDX-License-Identifier: AGPL-3.0-only

from base64 import b64decode, urlsafe_b64encode
from hashlib import sha256
import io
import json
import lzma
import os
from pathlib import Path
from random import Random
import shlex
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
from zipfile import ZipFile

from source_inputs import SourceArchiveError, angle_metal_dependency, cloud_storage_pin, explicit_paths


TOOLS = Path(__file__).resolve().parent
DEVTOOLS = "third_party/devtools-frontend/src"
NODE_MODULES = f"{DEVTOOLS}/node_modules"


def node_modules_deps(digest, size=1):
    """DevTools' DEPS entry for its npm packages, as Chromium 159 pins them."""
    return (
        "use_relative_paths = True\n"
        "deps = {'node_modules': {'dep_type': 'gcs', 'bucket': 'chromium-nodejs', 'condition': 'non_git_source',\n"
        f"  'objects': [{{'object_name': 'devtools-frontend/{digest}', 'sha256sum': '{digest}',\n"
        f"    'size_bytes': {size}, 'generation': 1, 'output_file': 'node_modules.tar.gz'}}]}}}}\n"
    )


def commit_all(repository, message):
    subprocess.run(["git", "-C", str(repository), "add", "."], check=True)
    subprocess.run(["git", "-C", str(repository), "-c", "user.email=test@example.invalid", "-c", "user.name=Fixture",
                    "commit", "-qm", message], check=True)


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

    def test_checks_the_dxc_profile_format_fixtures_at_their_recorded_paths(self):
        data = TOOLS.parents[1] / "tests/fixtures/dxc-profile-formats/fixtures.json"
        fixtures = json.loads(data.read_text(encoding="utf-8"))
        root = "src/third_party/dawn/third_party/directx-shader-compiler/src"
        for path in (
            "test/tools/llvm-profdata/Inputs/compat.profdata.v1",
            "tools/clang/test/Profile/Inputs/c-general.profdata.v1",
        ):
            name = f"{root}/{path}"
            contents = b64decode(fixtures[path], validate=True)
            with self.subTest(name=name):
                result = self.check(name, contents)
                self.assertEqual(result.returncode, 0, result.stderr)

            sibling = f"{root}/test/tools/llvm-cov/Inputs/{Path(path).name}"
            fixture_error = "DXC fixture differs from its recorded SHA-256"
            for archive_path, payload, diagnosis in (
                (name, bytes([contents[0] ^ 1]) + contents[1:], fixture_error),
                (name, contents[:-1] + bytes([contents[-1] ^ 1]), fixture_error),
                (sibling, contents, "archive holds an optimization profile"),
            ):
                with self.subTest(name=archive_path, changed_header=payload[0] != contents[0]):
                    result = self.check(archive_path, payload)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn(f"{diagnosis}: {archive_path}", result.stderr)

    def test_refuses_the_downloaded_mac_angle_shader_cache(self):
        result = self.check("src/ui/gl/resources/angle-metal/gpu_shader_cache.bin", b"precompiled shader")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("archive holds the downloaded macOS ANGLE shader cache", result.stderr)

    def test_refuses_an_archive_with_only_empty_files(self):
        with tarfile.open(self.archive, "w:xz") as archive:
            archive.addfile(tarfile.TarInfo("src/BUILD.gn"), io.BytesIO())
        result = self.run_source_tool("check", self.archive)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("no nonempty source file", result.stderr)

    def test_refuses_a_truncated_xz_stream(self):
        self.assertEqual(self.check("src/input.cc", b"int main() {}\n").returncode, 0)
        self.archive.write_bytes(self.archive.read_bytes()[:-12])
        result = self.run_source_tool("check", self.archive)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("end-of-stream", result.stderr)

    def test_refuses_a_corrupt_xz_trailer(self):
        self.assertEqual(self.check("src/input.cc", b"int main() {}\n").returncode, 0)
        with self.archive.open("ab") as file:
            file.write(b"after the intact stream")
        result = self.run_source_tool("check", self.archive)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("end-of-stream", result.stderr)

    def test_refuses_missing_tar_end_blocks_and_trailing_tar_members(self):
        self.assertEqual(self.check("src/input.cc", b"int main() {}\n").returncode, 0)
        payload = lzma.decompress(self.archive.read_bytes())[:2048]
        hidden = io.BytesIO()
        with tarfile.open(fileobj=hidden, mode="w") as archive:
            archive.addfile(tarfile.TarInfo("src/third_party/unrar/hidden.cc"), io.BytesIO())
        for trailer in (b"", bytes(1024) + b"bad tar padding", bytes(1024) + hidden.getvalue()):
            with self.subTest(trailer=trailer[:16], size=len(trailer)):
                self.archive.write_bytes(lzma.compress(payload + trailer))
                result = self.run_source_tool("check", self.archive)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("tar end", result.stderr)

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

    def test_refuses_a_renamed_profile_with_an_unrecognized_digest(self):
        result = self.check("src/third_party/dependency/data.bin", b"\xfflprofi\x81" + b"not the current pin")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("optimization profile", result.stderr)

    def test_resolves_equivalent_shell_path_spellings(self):
        random = Random(183)
        for _ in range(50):
            prefix = random.choice(("./", "../", "./../", "../../", "./../../"))
            path = f"{prefix}generated/input {random.randrange(123456)} file.js"
            cut = random.randrange(len(path))
            adjacent = shlex.quote(path[:cut]) + '"' + path[cut:] + '"'
            for spelling in (shlex.quote(path), f'"{path}"', path.replace(" ", "\\ "), adjacent):
                self.assertEqual(list(explicit_paths(f"tool --data={spelling}")), [path])
        self.assertEqual(list(explicit_paths('tool --data=../../some/"real input.js"')), ["../../some/real input.js"])

    def test_refuses_a_changed_build_tool_executable_mode(self):
        src, out, record, _ = self.build_fixture()
        captured = self.capture(src, out, record)
        self.assertEqual(captured.returncode, 0, captured.stderr)
        packed = self.run_source_tool("pack", self.archive, src, "--build", out)
        self.assertEqual(packed.returncode, 0, packed.stderr)
        changed = self.root / "changed-mode.tar.xz"
        with tarfile.open(self.archive, "r:xz") as original, tarfile.open(changed, "w:xz") as altered:
            for member in original:
                if member.name == "browser/tools/fetch-fonts.sh":
                    member.mode = 0o644
                altered.addfile(member, original.extractfile(member) if member.isfile() else None)
        result = self.run_source_tool("check", changed, "--src", src, "--build", out)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("executable mode differs from the build: browser/tools/fetch-fonts.sh", result.stderr)

    def test_refuses_the_bytes_of_a_pinned_profile_under_another_name(self):
        tools = self.root / "browser" / "tools"
        tools.mkdir(parents=True)
        for script in ("pack.py", "source-archive.py", "source_inputs.py"):
            shutil.copyfile(TOOLS / script, tools / script)
        profile = b"example pinned profile content"
        (tools.parent / "optimization_profiles.txt").write_text(
            f"version 100.0.0.0\nv8 x64.profile {len(profile)} {sha256(profile).hexdigest()}\n",
            encoding="utf-8",
        )
        for name in (
            "src/third_party/dependency/data.bin",
            "src/third_party/dawn/third_party/directx-shader-compiler/src/test/tools/llvm-profdata/Inputs/compat.profdata.v1",
        ):
            with self.subTest(name=name):
                result = self.check(name, profile, tools)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(f"archive holds an optimization profile: {name}", result.stderr)
        other = self.check("src/third_party/dependency/data.bin", profile.upper(), tools)
        self.assertEqual(other.returncode, 0, other.stderr)

    def build_fixture(self, *, checkout_crlf=False):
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
        if checkout_crlf:
            subprocess.run(["git", "-C", str(src), "config", "core.autocrlf", "false"], check=True)
            (src / ".gitattributes").write_bytes(b"*.h text=auto eol=crlf\n")
            (src / "uncompiled.h").write_bytes(b"// unused\n")
        subprocess.run(["git", "-C", str(src), "add", "."], check=True)
        subprocess.run(
            ["git", "-C", str(src), "-c", "user.email=test@example.invalid", "-c", "user.name=Fixture",
             "commit", "-qm", "Sources"],
            check=True,
        )
        if checkout_crlf:
            for name in ("input.h", "uncompiled.h"):
                (src / name).unlink()
            subprocess.run(["git", "-C", str(src), "checkout", "--", "input.h", "uncompiled.h"], check=True)
        revision = subprocess.check_output(["git", "-C", str(src), "rev-parse", "HEAD"], text=True).strip()
        (out / "build.ninja.d").write_text("build.ninja.stamp: ../../BUILD.gn\n", encoding="utf-8")
        (out / "args.gn").write_text("is_official_build = true\n", encoding="utf-8")
        (out / ".siso_filegroups").write_text('{"filegroups": {}}\n', encoding="utf-8")
        self.write_siso_digest(src / "input.h", out)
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
            "  'fs export') cat \"$4/siso-export.json\";;\n"
            "  *) exit 1;;\n"
            "esac\n",
            encoding="utf-8",
        )
        siso.chmod(0o755)
        return src, out, record, revision

    def write_siso_digest(self, path, out):
        (out / "siso-export.json").write_text(json.dumps({"entries": [{
            "name": str(path),
            "digest": {"hash": sha256(path.read_bytes()).hexdigest()},
        }]}), encoding="utf-8")

    def run_source_tool(self, *arguments, environment=None):
        return subprocess.run(
            [sys.executable, "-B", str(TOOLS / "source-archive.py"), *map(str, arguments)],
            capture_output=True,
            text=True,
            env=environment,
        )

    def capture(self, src, out, record, system="linux", environment=None):
        prepared = self.run_source_tool("prepare", src, out, environment=environment)
        self.assertEqual(prepared.returncode, 0, prepared.stderr)
        return self.run_source_tool("record", src, out, record, system, environment=environment)

    def test_records_command_and_dependency_inputs_against_the_chrome_build(self):
        src, out, record, revision = self.build_fixture()
        result = self.capture(src, out, record)
        self.assertEqual(result.returncode, 0, result.stderr)
        data = json.loads((out / "xrio-source-manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(data["chromeBuild"], sha256(record.read_bytes()).hexdigest())
        self.assertEqual(data["repositories"]["."], revision)
        self.assertEqual(data["files"]["compile.py"], sha256(b"print('building')\n").hexdigest())
        self.assertEqual(data["files"]["input.h"], sha256(b"#pragma once\n").hexdigest())
        self.assertEqual(data["matchedSisoDigests"], 1)
        self.assertIn("script data.js", data["files"])

    def test_refuses_an_unclassified_hook_input(self):
        src, out, record, _ = self.build_fixture()
        (src / "hook-output.dat").write_bytes(b"generated by a hook")
        (out / ".siso_filegroups").write_text(
            '{"filegroups": {"fixture": ["hook-output.dat"]}}\n', encoding="utf-8"
        )
        result = self.capture(src, out, record)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("unclassified build inputs:\nhook-output.dat", result.stderr)
        self.assertFalse((out / "xrio-source-manifest.json").exists())

    def test_records_nonempty_filegroups_when_siso_serializes_an_empty_group_as_null(self):
        src, out, record, _ = self.build_fixture()
        (out / ".siso_filegroups").write_text(
            '{"filegroups": {"third_party/rust-toolchain:toolchain": null, "fixture": ["input.cc"]}}\n',
            encoding="utf-8",
        )
        result = self.capture(src, out, record)
        self.assertEqual(result.returncode, 0, result.stderr)
        manifest = json.loads((out / "xrio-source-manifest.json").read_text(encoding="utf-8"))
        self.assertIn("input.cc", manifest["files"])

    def test_ignores_a_dangling_toolchain_alias_only_in_a_filegroup(self):
        src, out, record, _ = self.build_fixture()
        alias = "third_party/llvm-build/Release+Asserts/lib/clang/lib/other-platform"
        (src / alias).parent.mkdir(parents=True)
        (src / alias).symlink_to("other-platform-library")
        (out / ".siso_filegroups").write_text(json.dumps({"filegroups": {"libraries": [alias, "DEPS"]}}))

        recorded = self.capture(src, out, record)
        self.assertEqual(recorded.returncode, 0, recorded.stderr)
        manifest = json.loads((out / "xrio-source-manifest.json").read_text())
        self.assertIn("DEPS", manifest["files"])

        # The path is still an error once the graph declares it as a build input.
        (out / "build.ninja.d").write_text(f"build.ninja.stamp: ../../BUILD.gn ../../{alias}\n")
        refused = self.capture(src, out, record)
        self.assertNotEqual(refused.returncode, 0)
        self.assertIn("other-platform-library", refused.stderr)

    def mac_build_fixture(self):
        src, out, record, _ = self.build_fixture()
        developer = self.root / "xcode" / "Contents" / "Developer"
        sdk = developer / "SDK"
        sdk.mkdir(parents=True)
        definition = sdk / "usr/include/mach/exc.defs"
        definition.parent.mkdir(parents=True)
        definition.write_text("// SDK interface\n", encoding="utf-8")
        sdk_link = out / "sdk/xcode_links/MacOSX26.5.sdk"
        sdk_link.parent.mkdir(parents=True)
        sdk_link.symlink_to(sdk)
        commands = self.root / "host-bin"
        commands.mkdir()
        for name, script in {
            "xcode-select": f"printf '%s\\n' {shlex.quote(str(developer))}",
            "xcrun": f"case $3 in --show-sdk-path) echo {shlex.quote(str(sdk))};; *) echo 26.5;; esac",
            "xcodebuild": "echo 'Xcode 26.5'",
            "sw_vers": "case $1 in -productVersion) echo 27.2.1;; -buildVersion) echo 26B131;; *) exit 1;; esac",
        }.items():
            tool = commands / name
            tool.write_text(f"#!/bin/sh\n{script}\n", encoding="utf-8")
            tool.chmod(0o755)
        dsymutil = "tools/clang/dsymutil/bin/dsymutil"
        cache = "ui/gl/resources/angle-metal/gpu_shader_cache.bin"
        for name, data in {dsymutil: b"#!/bin/sh\necho 'LLVM version 23'\n", cache: b"precompiled shader"}.items():
            (src / name).parent.mkdir(parents=True)
            (src / name).write_bytes(data)
        (src / dsymutil).chmod(0o755)
        pin = "S0FPOVKrgaiqyuR20SSHiPorLgYez29bfwEdKBobUMMC"
        package = self.root / "pinned.cipd"
        with ZipFile(package, "w") as archive:
            archive.writestr("gpu_shader_cache.bin", b"precompiled shader")
        cipd = commands / "cipd"
        cipd.write_text(
            "#!/bin/sh\n"
            "[ \"$#\" = 6 ] && [ \"$1\" = pkg-fetch ] &&\n"
            "[ \"$2\" = chromium/gpu/angle-metal-shader-libraries ] &&\n"
            f"[ \"$3\" = -version ] && [ \"$4\" = {pin} ] && [ \"$5\" = -out ] || exit 1\n"
            f"cp {shlex.quote(str(package))} \"$6\"\n",
            encoding="utf-8",
        )
        cipd.chmod(0o755)
        (src / "DEPS").write_text(
            f"deps = {{'src/ui/gl/resources/angle-metal': {{'packages': ["
            f"{{'package': 'chromium/gpu/angle-metal-shader-libraries', 'version': '{pin}'}}]}}}}\n",
            encoding="utf-8",
        )
        (out / "build.ninja.d").write_text(
            f"build.ninja.stamp: ../../BUILD.gn /bin/cp ../../{dsymutil} ../../{cache} "
            "sdk/xcode_links/MacOSX26.5.sdk/usr/include/mach/exc.defs\n"
        )
        environment = {**os.environ, "PATH": f"{commands}:{os.environ['PATH']}", "DEVELOPER_DIR": str(developer)}
        return src, out, record, cache, pin, package, environment

    def test_records_the_mac_toolchain_and_pinned_angle_shader_cache_without_copying_them(self):
        src, out, record, cache, pin, _, environment = self.mac_build_fixture()
        recorded = self.capture(src, out, record, "mac", environment)
        self.assertEqual(recorded.returncode, 0, recorded.stderr)
        manifest = json.loads((out / "xrio-source-manifest.json").read_text())
        self.assertEqual(manifest["tools"]["macOS cp"]["version"], {"macOS": "27.2.1", "build": "26B131"})
        cp = Path("/bin/cp").resolve()
        self.assertEqual(manifest["tools"]["macOS cp"]["files"][cp.name], sha256(cp.read_bytes()).hexdigest())
        self.assertEqual(manifest["tools"]["dsymutil"]["version"], "LLVM version 23")
        self.assertEqual(manifest["tools"]["macOS SDK"]["files"]["usr/include/mach/exc.defs"],
                         sha256(b"// SDK interface\n").hexdigest())
        self.assertEqual(manifest["fetched"][cache], {
            "package": "chromium/gpu/angle-metal-shader-libraries",
            "pin": pin,
            "sha256": sha256(b"precompiled shader").hexdigest(),
        })
        self.assertNotIn(cache, manifest["files"])

    def test_refuses_a_stale_installed_shader_even_when_siso_used_it(self):
        src, out, record, cache, _, _, environment = self.mac_build_fixture()
        shader = src / cache
        shader.write_bytes(b"shader from an earlier instance")
        (out / "siso-export.json").write_text(json.dumps({"entries": [{
            "name": str(shader),
            "digest": {"hash": sha256(shader.read_bytes()).hexdigest()},
        }]}), encoding="utf-8")
        recorded = self.capture(src, out, record, "mac", environment)
        self.assertNotEqual(recorded.returncode, 0)
        self.assertIn("macOS ANGLE shader cache differs from the pinned CIPD instance", recorded.stderr)
        self.assertFalse((out / "xrio-source-manifest.json").exists())

    def test_refuses_a_failed_shader_package_fetch(self):
        src, out, record, _, _, package, environment = self.mac_build_fixture()
        package.unlink()
        recorded = self.capture(src, out, record, "mac", environment)
        self.assertNotEqual(recorded.returncode, 0)
        self.assertIn("could not fetch the pinned macOS ANGLE shader package", recorded.stderr)
        self.assertFalse((out / "xrio-source-manifest.json").exists())

    def test_refuses_a_shader_package_without_the_cache(self):
        src, out, record, _, _, package, environment = self.mac_build_fixture()
        with ZipFile(package, "w") as archive:
            archive.writestr("other.bin", b"another member")
        recorded = self.capture(src, out, record, "mac", environment)
        self.assertNotEqual(recorded.returncode, 0)
        self.assertIn("pinned CIPD instance does not contain gpu_shader_cache.bin", recorded.stderr)
        self.assertFalse((out / "xrio-source-manifest.json").exists())

    def test_selects_only_an_immutable_shader_pin_across_deps_layouts(self):
        random = Random(720)
        deps = self.root / "DEPS"
        name = "chromium/gpu/angle-metal-shader-libraries"
        digest = sha256(b"precompiled shader").hexdigest()
        for _ in range(32):
            hash_bytes = random.randbytes(32)
            pin = random.choice((hash_bytes[:20].hex(), urlsafe_b64encode(hash_bytes + b"\x02").decode()))
            indent = random.choice((" ", "   ", "\t"))
            separator = random.choice((" ", f"\n{indent}", f"  # deps entry\n{indent}"))
            unrelated = random.randrange(100000)
            delimiter = random.choice(("'", '"'))
            quoted_name = f"{delimiter}{name}{delimiter}"
            for version in (pin, None, "latest", f"build-{unrelated}", "a" * 44, f"git_revision:{pin}"):
                selected = [f"'package': {quoted_name}"]
                if version is not None:
                    selected.append(f"'version': {version!r}")
                random.shuffle(selected)
                packages = [
                    "{" + ("," + separator).join(selected) + "}",
                    f"{{'package': 'other/gpu/{unrelated}', 'version': {pin!r}}}",
                ]
                random.shuffle(packages)
                entries = [
                    "'src/ui/gl/resources/angle-metal': {'packages': [" + ("," + separator).join(packages) + "]}",
                    f"'src/elsewhere/{unrelated}': {{'packages': [{{'package': {name!r}, 'version': 'latest'}}]}}",
                    "'src/unrelated': Var('some_revision')",
                ]
                random.shuffle(entries)
                layout = "deps = {" + separator + ("," + separator).join(entries) + "}\n"
                deps.write_text(layout, encoding="utf-8")
                with self.subTest(version=version, deps=layout):
                    if version == pin:
                        self.assertEqual(angle_metal_dependency(self.root, digest), {
                            "package": name, "pin": pin, "sha256": digest,
                        })
                    else:
                        with self.assertRaisesRegex(SourceArchiveError, "DEPS does not pin"):
                            angle_metal_dependency(self.root, digest)

    def test_captures_the_minibranch_file_a_sync_writes_as_a_copied_input(self):
        # gclient's minibranch hook writes build/util/MINIBRANCH at each sync,
        # untracked, as its lastchange hooks write LASTCHANGE, and a Windows
        # build reads it into its version resources.
        src, out, record, _ = self.build_fixture()
        minibranch = src / "build/util/MINIBRANCH"
        minibranch.parent.mkdir(parents=True)
        minibranch.write_text("MINIBRANCH_BASE_VERSION=\n", encoding="utf-8")
        (out / "build.ninja.d").write_text(
            "build.ninja.stamp: ../../BUILD.gn ../../build/util/MINIBRANCH\n", encoding="utf-8"
        )
        captured = self.capture(src, out, record)
        self.assertEqual(captured.returncode, 0, captured.stderr)
        minibranch.unlink()
        packed = self.run_source_tool("pack", self.archive, src, "--build", out)
        self.assertEqual(packed.returncode, 0, packed.stderr)
        with tarfile.open(self.archive, "r:xz") as archive:
            self.assertEqual(
                archive.extractfile("platforms/linux/src/build/util/MINIBRANCH").read(),
                b"MINIBRANCH_BASE_VERSION=\n",
            )

    def test_packs_the_built_sources_and_checks_them_against_the_manifest(self):
        src, out, record, _ = self.build_fixture()
        revision_file = src / "build/util/LASTCHANGE"
        revision_file.parent.mkdir(parents=True)
        revision_file.write_text("LASTCHANGE=the recorded revision\n", encoding="utf-8")
        (out / "build.ninja.d").write_text(
            "build.ninja.stamp: ../../BUILD.gn ../../build/util/LASTCHANGE\n", encoding="utf-8"
        )
        captured = self.capture(src, out, record)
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
            self.assertIn("browser/fonts/debian-13-gnome.fonts.conf", archive.getnames())
            self.assertIn("infra/ci-runner/browser-inputs.sh", archive.getnames())
            guide = archive.extractfile("REBUILDING.md").read()
            self.assertIn(b"chrome_pgo_phase = 0", guide)
            self.assertIn(b"autoninja -C out/pgoinstr chrome chromedriver", guide)
            self.assertIn(
                b"-            cmd += ['--enable-field-trial-config=benchmarking']\n"
                b"+            cmd += ['--viewport=headless']\n"
                b"             cmd += ['--'] + browser_args",
                guide,
            )
            self.assertIn(b"`unset DISPLAY WAYLAND_DISPLAY`", guide)
            self.assertIn(b"vpython3 tools/pgo/generate_profile.py", guide)
            self.assertIn(b"Restore the saved `tools/pgo/generate_profile.py` before the final build.", guide)
            shortened = self.root / "shortened.tar.xz"
            with tarfile.open(shortened, "w:xz") as incomplete:
                for member in archive:
                    if member.name != "src/DEPS":
                        incomplete.addfile(member, archive.extractfile(member) if member.isfile() else None)
        checked = self.run_source_tool("check", shortened, "--src", src, "--build", out)
        self.assertNotEqual(checked.returncode, 0)
        self.assertIn("src/DEPS", checked.stderr)

    def test_refuses_to_publish_when_the_tracked_bytes_differ_from_the_build(self):
        src, out, record, _ = self.build_fixture()
        (src / "input.cc").write_text("edited before building\n", encoding="utf-8")
        captured = self.capture(src, out, record)
        self.assertEqual(captured.returncode, 0, captured.stderr)
        packed = self.run_source_tool("pack", self.archive, src, "--build", out)
        self.assertNotEqual(packed.returncode, 0)
        self.assertIn("archive input differs from the build: src/input.cc", packed.stderr)
        self.assertFalse(self.archive.exists())

    def test_packs_the_git_checkout_bytes_of_a_compiled_crlf_header(self):
        src, out, record, _ = self.build_fixture(checkout_crlf=True)
        self.assertEqual((src / "input.h").read_bytes(), b"#pragma once\r\n")
        captured = self.capture(src, out, record)
        self.assertEqual(captured.returncode, 0, captured.stderr)

        # The recorded tree still supplies the header after a checkout edit.
        (src / ".gitattributes").write_bytes(b"*.h -text\n")
        (src / "input.h").write_bytes(b"// edited after building\n")
        packed = self.run_source_tool("pack", self.archive, src, "--build", out)
        self.assertEqual(packed.returncode, 0, packed.stderr)
        with tarfile.open(self.archive, "r:xz") as archive:
            self.assertEqual(archive.extractfile("src/input.h").read(), b"#pragma once\r\n")
            self.assertEqual(archive.extractfile("src/uncompiled.h").read(), b"// unused\n")
        checked = self.run_source_tool("check", self.archive, "--src", src, "--build", out)
        self.assertEqual(checked.returncode, 0, checked.stderr)

    def test_refuses_a_build_that_read_a_changed_crlf_header(self):
        src, out, record, _ = self.build_fixture(checkout_crlf=True)
        header = src / "input.h"
        header.write_bytes(b"// edited before building\r\n")
        self.write_siso_digest(header, out)
        captured = self.capture(src, out, record)
        self.assertEqual(captured.returncode, 0, captured.stderr)
        packed = self.run_source_tool("pack", self.archive, src, "--build", out)
        self.assertNotEqual(packed.returncode, 0)
        self.assertIn("archive input differs from the build: src/input.h", packed.stderr)
        self.assertFalse(self.archive.exists())

    def test_packs_a_capture_from_an_older_build_tools_checkout(self):
        src, out, record, _ = self.build_fixture(checkout_crlf=True)
        previous = self.root / "previous-tools"
        for path in ("browser", "infra/ci-runner", "packages/engine/personas"):
            shutil.copytree(TOOLS.parents[1] / path, previous / path, ignore=shutil.ignore_patterns("__pycache__"))
        name = "browser/tools/source-archive.py"
        script = previous / name
        original = script.read_bytes()
        old_bytes = original + b"\n# Earlier version used for the build.\n"
        script.write_bytes(old_bytes)
        for arguments in (("prepare", src, out), ("record", src, out, record, "linux")):
            subprocess.run([sys.executable, "-B", str(script), *map(str, arguments)], check=True)

        packed = self.run_source_tool("pack", self.archive, src, "--build", out, "--build-tools", previous)
        self.assertEqual(packed.returncode, 0, packed.stderr)
        with tarfile.open(self.archive, "r:xz") as archive:
            self.assertEqual(archive.extractfile(name).read(), old_bytes)
            self.assertEqual(archive.extractfile("src/input.h").read(), b"#pragma once\r\n")

        script.write_bytes(original)
        invalid = self.root / "wrong-tools.tar.xz"
        refused = self.run_source_tool("pack", invalid, src, "--build", out, "--build-tools", previous)
        self.assertNotEqual(refused.returncode, 0)
        self.assertIn(f"archive input differs from the build: {name}", refused.stderr)
        self.assertFalse(invalid.exists())

    def node_modules_fixture(self, pinned=None):
        """Lay out DevTools' npm packages as gclient leaves a Cloud Storage dependency."""
        src, out, record, _ = self.build_fixture()
        root = src / NODE_MODULES
        for name, content, mode in (
            ("lib/index.js", b"export const value = 1;\n", 0o644),
            ("lib/cli.js", b"#!/usr/bin/env node\n", 0o755),
            ("lib/unread.md", b"Read by no build step.\n", 0o644),
        ):
            (root / name).parent.mkdir(parents=True, exist_ok=True)
            (root / name).write_bytes(content)
            (root / name).chmod(mode)
        (root / ".bin").mkdir()
        (root / ".bin/cli").symlink_to("../lib/cli.js")
        package = self.root / "node_modules.tar.gz"
        with tarfile.open(package, "w:gz") as archive:
            for name in ("lib", "lib/index.js", "lib/cli.js", "lib/unread.md", ".bin", ".bin/cli"):
                archive.add(root / name, arcname=name, recursive=False)
            listed = archive.getnames()
        digest = sha256(package.read_bytes()).hexdigest()
        shutil.copy(package, root / "node_modules.tar.gz")
        (root / f".devtools-frontend_{digest}_content_names").write_text(json.dumps(listed), encoding="utf-8")
        (root / f".devtools-frontend_{digest}_hash").write_text(digest, encoding="utf-8")
        # DevTools is a repository of its own, which does not track the download.
        devtools = src / DEVTOOLS
        deps = devtools / "DEPS"
        deps.write_text(node_modules_deps(pinned or digest, package.stat().st_size), encoding="utf-8")
        (devtools / ".gitignore").write_text("/node_modules\n", encoding="utf-8")
        subprocess.run(["git", "init", "-q", str(devtools)], check=True)
        commit_all(devtools, "DevTools")
        deps.write_text(node_modules_deps(digest, package.stat().st_size), encoding="utf-8")
        (out / ".siso_filegroups").write_text(
            json.dumps({"filegroups": {"devtools": [f"{NODE_MODULES}/lib/index.js", f"{NODE_MODULES}/.bin/cli"]}}),
            encoding="utf-8",
        )
        return src, out, record, root

    def test_packs_downloaded_devtools_packages_whole_from_their_pinned_object(self):
        src, out, record, _ = self.node_modules_fixture()
        captured = self.capture(src, out, record)
        self.assertEqual(captured.returncode, 0, captured.stderr)
        manifest = json.loads((out / "xrio-source-manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(manifest["files"][f"{NODE_MODULES}/lib/index.js"],
                         sha256(b"export const value = 1;\n").hexdigest())
        self.assertEqual(manifest["downloads"][NODE_MODULES]["links"], {f"{NODE_MODULES}/.bin/cli": "../lib/cli.js"})

        # The capture keeps the object, so packing needs nothing of the download a later sync replaces.
        shutil.rmtree(src / NODE_MODULES)
        packed = self.run_source_tool("pack", self.archive, src, "--build", out)
        self.assertEqual(packed.returncode, 0, packed.stderr)
        with tarfile.open(self.archive, "r:xz") as archive:
            prefix = f"src/{NODE_MODULES}"
            self.assertEqual(archive.extractfile(f"{prefix}/lib/unread.md").read(), b"Read by no build step.\n")
            self.assertEqual(archive.getmember(f"{prefix}/lib/cli.js").mode, 0o755)
            self.assertEqual(archive.getmember(f"{prefix}/lib/index.js").mode, 0o644)
            self.assertEqual(archive.getmember(f"{prefix}/.bin/cli").linkname, "../lib/cli.js")
            self.assertFalse([name for name in archive.getnames() if name.startswith(f"{prefix}/node_modules.tar.gz")
                              or name.startswith(f"{prefix}/.devtools-frontend_")])
            shortened = self.root / "shortened.tar.xz"
            with tarfile.open(shortened, "w:xz") as incomplete:
                for member in archive:
                    if member.name != f"{prefix}/.bin/cli":
                        incomplete.addfile(member, archive.extractfile(member) if member.isfile() else None)
        checked = self.run_source_tool("check", self.archive, "--src", src, "--build", out)
        self.assertEqual(checked.returncode, 0, checked.stderr)
        refused = self.run_source_tool("check", shortened, "--src", src, "--build", out)
        self.assertNotEqual(refused.returncode, 0)
        self.assertIn(f"archive is missing source files:\n{prefix}/.bin/cli", refused.stderr)

    def test_refuses_downloaded_devtools_packages_that_differ_from_their_pin(self):
        def unlisted_input(src, out, root):
            (root / "lib/extra.js").write_bytes(b"installed by hand\n")
            (out / ".siso_filegroups").write_text(
                json.dumps({"filegroups": {"devtools": [f"{NODE_MODULES}/lib/extra.js"]}}), encoding="utf-8"
            )

        def edited_file(src, out, root):
            (root / "lib/unread.md").write_bytes(b"Edited after the download.\n")

        def short_list(src, out, root):
            marker = next(root.glob(".devtools-frontend_*_content_names"))
            marker.write_text(json.dumps(json.loads(marker.read_text(encoding="utf-8"))[:-1]), encoding="utf-8")

        def unchanged(src, out, root):
            pass

        for change, pinned, message in (
            (unlisted_input, None, f"{NODE_MODULES} holds a file its object does not list: {NODE_MODULES}/lib/extra.js"),
            (edited_file, None, f"downloaded file differs from its object: {NODE_MODULES}/lib/unread.md"),
            # The checkout's DEPS names this download, but the recorded tree pins another object.
            (unchanged, "0" * 64, f"{NODE_MODULES}/node_modules.tar.gz differs from the object {DEVTOOLS}/DEPS pins"),
            (short_list, None, "_content_names does not list the object's contents"),
        ):
            with self.subTest(change=change.__name__, pinned=pinned):
                shutil.rmtree(self.root / "chromium", ignore_errors=True)
                src, out, record, root = self.node_modules_fixture(pinned)
                change(src, out, root)
                recorded = self.capture(src, out, record)
                self.assertNotEqual(recorded.returncode, 0)
                self.assertIn(message, recorded.stderr)
                self.assertFalse((out / "xrio-source-manifest.json").exists())

    def test_reads_only_one_unambiguous_cloud_storage_pin_across_deps_layouts(self):
        random = Random(159)
        for _ in range(32):
            digest = random.randbytes(32).hex()
            pinned = {"object_name": f"devtools-frontend/{digest}", "sha256sum": digest,
                      "size_bytes": random.randrange(1, 1 << 30), "generation": random.randrange(1 << 50),
                      "output_file": "node_modules.tar.gz"}
            other = {**pinned, "sha256sum": random.randbytes(32).hex()}
            layouts = {
                "pinned": ("gcs", [pinned], True),
                "two objects": ("gcs", [pinned, other], False),
                "no object": ("gcs", [], False),
                "not gcs": ("cipd", [pinned], False),
                "short digest": ("gcs", [{**pinned, "sha256sum": digest[:40]}], False),
                "uppercase digest": ("gcs", [{**pinned, "sha256sum": digest.upper()}], False),
                "no output": ("gcs", [{key: value for key, value in pinned.items() if key != "output_file"}], False),
                "output in a folder": ("gcs", [{**pinned, "output_file": "../node_modules.tar.gz"}], False),
                "no object name": ("gcs", [{**pinned, "object_name": ""}], False),
            }
            for layout, (kind, objects, accepted) in layouts.items():
                fields = [f"'dep_type': {kind!r}", "'bucket': 'chromium-nodejs'", f"'objects': {objects!r}",
                          "'condition': 'non_git_source'"]
                random.shuffle(fields)
                separator = random.choice((" ", "\n  ", "  # entry\n    "))
                entries = [
                    "'node_modules': {" + ("," + separator).join(fields) + "}",
                    f"'third_party/esbuild': {{'dep_type': 'gcs', 'objects': [{other!r}]}}",
                    "'unrelated': Var('some_revision')",
                    f"'node_modules_extra': {{'dep_type': 'gcs', 'objects': [{pinned!r}]}}",
                ]
                random.shuffle(entries)
                text = "vars = {'some_revision': 'abc'}\ndeps = {" + separator + ("," + separator).join(entries) + "}\n"
                with self.subTest(layout=layout, deps=text):
                    if accepted:
                        self.assertEqual(cloud_storage_pin(text, "node_modules"), {
                            "bucket": "chromium-nodejs", "object": pinned["object_name"],
                            "sha256": digest, "archive": "node_modules.tar.gz",
                        })
                    else:
                        with self.assertRaisesRegex(SourceArchiveError, "does not pin one Cloud Storage object"):
                            cloud_storage_pin(text, "node_modules")
        twice = "deps = {'node_modules': {'dep_type': 'gcs', 'objects': []}}\ndeps = {'node_modules': {'dep_type': 'gcs'}}\n"
        with self.assertRaisesRegex(SourceArchiveError, "does not pin one Cloud Storage object"):
            cloud_storage_pin(twice, "node_modules")

    def test_refuses_a_generated_input_changed_after_compilation(self):
        src, out, record, _ = self.build_fixture()
        path = src / "build/util/LASTCHANGE"
        path.parent.mkdir(parents=True)
        path.write_bytes(b"first build revision\n")
        (out / "build.ninja.d").write_text(
            "build.ninja.stamp: ../../BUILD.gn ../../build/util/LASTCHANGE\n", encoding="utf-8"
        )
        prepared = self.run_source_tool("prepare", src, out)
        self.assertEqual(prepared.returncode, 0, prepared.stderr)
        path.write_bytes(b"a later revision\n")
        result = self.run_source_tool("record", src, out, record, "linux")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("source input changed since the build started: build/util/LASTCHANGE", result.stderr)

    def test_refuses_gn_arguments_changed_after_generation(self):
        src, out, record, _ = self.build_fixture()
        prepared = self.run_source_tool("prepare", src, out)
        self.assertEqual(prepared.returncode, 0, prepared.stderr)
        (out / "args.gn").write_text("is_official_build = false\n", encoding="utf-8")
        result = self.run_source_tool("record", src, out, record, "linux")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("GN arguments changed since before generation", result.stderr)

    def test_refuses_a_tracked_input_changed_after_siso_digested_it(self):
        src, out, record, _ = self.build_fixture()
        (src / "input.h").write_bytes(b"// different input\n")
        result = self.capture(src, out, record)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("source input differs from Siso's build digest: input.h", result.stderr)

    def test_refuses_a_patched_dependency_revision_changed_after_the_binary(self):
        src, out, record, _ = self.build_fixture()
        dependency = src / "third_party/angle"
        dependency.mkdir(parents=True)
        subprocess.run(["git", "init", "-q", str(dependency)], check=True)
        (dependency / "api.h").write_bytes(b"// captured dependency\n")
        subprocess.run(["git", "-C", str(dependency), "add", "api.h"], check=True)
        subprocess.run(
            ["git", "-C", str(dependency), "-c", "user.email=test@example.invalid", "-c", "user.name=Fixture",
             "commit", "-qm", "Dependency"],
            check=True,
        )
        (out / "build.ninja.d").write_text(
            "build.ninja.stamp: ../../BUILD.gn ../../third_party/angle/api.h\n", encoding="utf-8"
        )
        with record.open("a", encoding="utf-8") as build:
            build.write(f"dependency third_party/angle {'b' * 40}\n")
        result = self.capture(src, out, record)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("another source revision for third_party/angle", result.stderr)

    def write_windows_toolchain(self, src):
        """Writes the tools a Windows cross build reads in SRC, its mount tool
        and resource compiler, and the toolchain build/win_toolchain.json
        names, outside it; returns the toolchain's folder."""
        for name in ("build/ciopfs", "build/toolchain/win/rc/linux64/rc"):
            tool = src / name
            tool.parent.mkdir(parents=True, exist_ok=True)
            tool.write_bytes(b"tool fixture")
            tool.with_suffix(".sha1").write_text("e" * 40 + "\n", encoding="utf-8")
        toolchain = self.root / "windows-toolchain" / "1234567890"
        sdk = toolchain / "win_sdk"
        (toolchain / "VC/Tools/MSVC/14.51").mkdir(parents=True)
        (sdk / "Include/10.0.28000.0").mkdir(parents=True)
        (src / "build/win_toolchain.json").write_text(
            json.dumps({"path": str(toolchain), "win_sdk": str(sdk), "version": "2022"}), encoding="utf-8"
        )
        return toolchain

    def test_records_the_windows_mount_tool_and_sdk_without_copying_them(self):
        src, out, record, _ = self.build_fixture()
        toolchain = self.write_windows_toolchain(src)
        result = self.capture(src, out, record, "win")
        self.assertEqual(result.returncode, 0, result.stderr)
        manifest = (out / "xrio-source-manifest.json").read_text(encoding="utf-8")
        tools = json.loads(manifest)["tools"]
        self.assertEqual(tools["ciopfs"]["version"]["pinnedSha1"], "e" * 40)
        self.assertEqual(tools["ciopfs"]["files"]["build/ciopfs"], sha256(b"tool fixture").hexdigest())
        self.assertEqual(tools["Windows toolchain"]["version"]["Windows SDK"], ["10.0.28000.0"])
        self.assertNotIn(str(toolchain), manifest)
        self.assertFalse((out / "xrio-source-files/build/ciopfs").exists())

    def test_stages_a_windows_build_beside_a_linux_one_in_one_release_archive(self):
        """infra/release/stage-source.sh packs a Linux build's and a Windows
        build's captures of one checkout into one archive, which holds each
        build's record under its platform and checks against both, as
        release-files.sh checks a release with a Windows archive."""
        src, linux, linux_record, revision = self.build_fixture()
        windows = src / "out" / "win"
        windows.mkdir()
        for name in ("build.ninja.d", ".siso_filegroups"):
            shutil.copyfile(linux / name, windows / name)
        (windows / "args.gn").write_text('is_official_build = true\ntarget_os = "win"\n', encoding="utf-8")
        self.write_siso_digest(src / "input.h", windows)
        # As build.sh records a Windows build: its target system after the
        # variant, and chrome.dll beside chrome.exe.
        windows_record = windows / "XRIO_CHROME_BUILD.txt"
        windows_record.write_text(
            f"variant release\ntarget_os win\nsource {revision}\nchrome {'b' * 64}\nchrome_dll {'c' * 64}\n",
            encoding="utf-8",
        )
        toolchain = self.write_windows_toolchain(src)
        for out, record, system in ((linux, linux_record, "linux"), (windows, windows_record, "win")):
            captured = self.capture(src, out, record, system)
            self.assertEqual(captured.returncode, 0, captured.stderr)
        folder = self.root / "release"
        folder.mkdir()
        staged = subprocess.run(
            ["bash", str(TOOLS.parents[1] / "infra/release/stage-source.sh"), str(folder), str(TOOLS.parents[1]),
             str(src), str(linux), str(windows)],
            capture_output=True, text=True,
        )
        self.assertEqual(staged.returncode, 0, staged.stderr)
        version = (TOOLS.parent / "chromium_version.txt").read_text(encoding="utf-8").strip()
        prefix = f"xrio-browser-{version}.source"
        parts = sorted(folder.glob(f"{prefix}.tar.xz.part*"))
        self.assertEqual([part.name for part in parts], [f"{prefix}.tar.xz.part1"])
        archive = self.root / "staged.tar.xz"
        archive.write_bytes(b"".join(part.read_bytes() for part in parts))
        self.assertEqual((folder / f"{prefix}.sha256").read_text(encoding="utf-8"),
                         sha256(archive.read_bytes()).hexdigest() + "\n")
        with tarfile.open(archive, "r:xz") as source:
            names = set(source.getnames())
            for system, record in (("linux", linux_record), ("win", windows_record)):
                self.assertEqual(source.extractfile(f"platforms/{system}/XRIO_CHROME_BUILD.txt").read(),
                                 record.read_bytes())
            self.assertIn("browser/license-inventory/win-x64.json", names)
            # The fixture toolchain's absolute path is in no member's name and
            # in no regular member's contents.
            self.assertFalse(any(str(toolchain) in name for name in names))
            for member in source:
                if member.isfile():
                    self.assertNotIn(str(toolchain).encode(), source.extractfile(member).read(), member.name)
        records = [argument for system, record in (("linux", linux_record), ("win", windows_record))
                   for argument in ("--record", system, sha256(record.read_bytes()).hexdigest())]
        checked = self.run_source_tool("check", archive, *records)
        self.assertEqual(checked.returncode, 0, checked.stderr)
        # A Windows record other than the staged build's is refused.
        other = self.run_source_tool("check", archive, *records[:3], "--record", "win", "0" * 64)
        self.assertNotEqual(other.returncode, 0)
        self.assertIn("platforms/win/XRIO_CHROME_BUILD.txt", other.stderr)

    def test_extracted_font_tool_can_use_the_local_sources_and_ignored_files_stay_out(self):
        src, out, record, _ = self.build_fixture()
        repo = self.root / "tools-checkout"
        for path in ("browser", "infra/ci-runner", "packages/engine/personas"):
            shutil.copytree(TOOLS.parents[1] / path, repo / path, ignore=shutil.ignore_patterns("__pycache__"))
        (repo / "browser/xrio/ignored.py").write_text("# must not enter the archive\n", encoding="utf-8")
        patch = repo / "browser/patches/fixture.patch"
        patch.write_bytes(b"new patch in the series\n")
        with (patch.parent / "series").open("a", encoding="utf-8") as series:
            series.write("fixture.patch\n")
        font_list = repo / "browser/fonts/sources.txt"
        font_list.write_text(
            "".join(line + "\n" for line in font_list.read_text(encoding="utf-8").splitlines()
                    if not line.startswith("#") and " file:" in line),
            encoding="utf-8",
        )
        script = repo / "browser/tools/source-archive.py"
        for arguments in (("prepare", src, out), ("record", src, out, record, "linux"),
                          ("pack", self.archive, src, "--build", out)):
            subprocess.run([sys.executable, "-B", str(script), *map(str, arguments)], check=True)
        extracted = self.root / "extracted"
        with tarfile.open(self.archive, "r:xz") as archive:
            self.assertNotIn("browser/xrio/ignored.py", archive.getnames())
            self.assertEqual(archive.extractfile("browser/patches/fixture.patch").read(), b"new patch in the series\n")
            # This fixture's archives consist only of known regular files.
            for member in archive.getmembers():
                if member.name.startswith("browser/fonts/") or member.name in (
                    "browser/tools/fetch-fonts.sh", "browser/tools/common.sh", "browser/tools/linux-font-set.py"
                ):
                    archive.extract(member, path=extracted)
        # The real fetcher copies the local font configurations and verifies
        # their hashes. There are no remote URLs in this fixture's list.
        output = self.root / "font-output"
        output.mkdir()
        subprocess.run(
            ["bash", str(extracted / "browser/tools/fetch-fonts.sh"), str(output)],
            env={**os.environ, "XRIO_FONT_CACHE": str(self.root / "empty-font-cache")},
            check=True,
        )
        self.assertTrue(list((output / "xrio_fonts").rglob("fonts.conf")))


if __name__ == "__main__":
    unittest.main()
