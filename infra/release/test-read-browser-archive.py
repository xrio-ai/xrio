# SPDX-License-Identifier: AGPL-3.0-only
"""Checks the release archive reader across generated tar members."""

from hashlib import sha256
import io
import json
from pathlib import Path
import random
import subprocess
import sys
import tarfile
from tempfile import TemporaryDirectory
import unittest


READER = Path(__file__).with_name("read-browser-archive.py")
LICENSES = ("LICENSE", "NOTICE", "THIRD_PARTY_NOTICES.html", "xrio-browser.spdx.json")


class ReadArchiveTest(unittest.TestCase):
    def run_reader(self, archive, members):
        """Writes members in the supplied order before running the real reader."""
        with tarfile.open(archive, "w:xz", preset=0) as tar:
            for name, kind, contents in members:
                info = tarfile.TarInfo(name)
                info.type = kind
                if kind == tarfile.REGTYPE:
                    info.size = len(contents)
                    tar.addfile(info, io.BytesIO(contents))
                else:
                    info.linkname = "chrome"
                    tar.addfile(info)
        return subprocess.run([sys.executable, "-I", str(READER), str(archive)],
                              check=False, capture_output=True, text=True)

    def test_generated_archives_resolve_by_name_and_reject_ambiguous_members(self):
        generator = random.Random(24097)
        with TemporaryDirectory() as scratch:
            archive = Path(scratch) / "browser.tar.xz"
            for trial in range(18):
                version = f"156.0.8078.{trial}"
                inputs = generator.randbytes(8).hex()
                artifacts = {name: generator.randbytes(generator.randint(1, 12_000)) for name in LICENSES}
                artifacts["xrio-build.json"] = json.dumps({"version": version, "inputs": inputs}).encode()
                artifacts["chrome"] = b"unrelated data"
                members = [(name, tarfile.REGTYPE, data) for name, data in artifacts.items()]
                generator.shuffle(members)
                result = self.run_reader(archive, members)
                expected = [version, inputs, *(sha256(artifacts[name]).hexdigest() for name in LICENSES[2:])]
                self.assertEqual((result.returncode, result.stdout.splitlines()), (0, expected), result.stderr)

                name = LICENSES[trial % len(LICENSES)]
                duplicate = members + [(name, tarfile.REGTYPE, artifacts[name])]
                generator.shuffle(duplicate)
                result = self.run_reader(archive, duplicate)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(f"holds {name} twice", result.stderr)

                kind = (tarfile.SYMTYPE, tarfile.LNKTYPE, tarfile.DIRTYPE)[trial % 3]
                nonregular = [(path, kind if path == name else original, data) for path, original, data in members]
                result = self.run_reader(archive, nonregular)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(f"does not hold a nonempty {name} file", result.stderr)


    def test_generated_framework_paths_refuse_the_shader_cache(self):
        generator = random.Random(32294)
        with TemporaryDirectory() as scratch:
            archive = Path(scratch) / "browser.tar.xz"
            artifacts = [(name, tarfile.REGTYPE, b"license") for name in LICENSES]
            for _ in range(12):
                version = ".".join(str(generator.randrange(10_000)) for _ in range(4))
                identity = json.dumps({"version": version, "inputs": generator.randbytes(8).hex()}).encode()
                common = [*artifacts, ("xrio-build.json", tarfile.REGTYPE, identity)]
                framework = [
                    "Chromium.app", "Contents", "Frameworks", "Chromium Framework.framework",
                    "Versions", version,
                ]
                cache = "gpu_shader_cache.bin"
                path = [*framework, "Resources", cache]
                equivalent = ["/".join(path), "./" + "/".join(path)]
                equivalent.append("".join(
                    part + generator.choice(("/", "//", "/./")) for part in path[:-1]
                ) + cache)
                for name in equivalent:
                    with self.subTest(name=name):
                        result = self.run_reader(archive, [*common, (name, tarfile.REGTYPE, b"cache")])
                        self.assertNotEqual(result.returncode, 0)
                        self.assertIn("holds the omitted ANGLE Metal shader cache", result.stderr)
                other = [
                    "/".join([*framework, "Resources", f"{cache}.txt"]),
                    "/".join([*framework, "Resources", "other", cache]),
                ]
                result = self.run_reader(archive, [
                    *common, *((name, tarfile.REGTYPE, b"resource") for name in other),
                ])
                self.assertEqual(result.returncode, 0, result.stderr)


if __name__ == "__main__":
    unittest.main()
