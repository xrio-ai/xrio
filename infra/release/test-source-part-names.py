# SPDX-License-Identifier: AGPL-3.0-only
"""Exercise numeric source part names through the release scripts' parser."""

from pathlib import Path
import random
import subprocess
from tempfile import TemporaryDirectory
import unittest


NAMES = str(Path(__file__).with_name("release-names.sh"))
VERSION = "156.0.8078.80"
PREFIX = f"xrio-browser-{VERSION}.source.tar.xz.part"


def parse(folder):
    """Run the real parser against the generated directory."""
    return subprocess.run(
        ["bash", "-c", 'source "$1"; release_source_parts "$2" "$3"', "bash", NAMES, folder, VERSION],
        capture_output=True, text=True,
    )


class SourcePartNamesTest(unittest.TestCase):
    def test_parts_assemble_numerically_and_cannot_skip_or_rename_an_index(self):
        generator = random.Random(156)
        for count in (1, 9, 10, 11, *(generator.randint(2, 31) for _ in range(12))):
            with self.subTest(count=count), TemporaryDirectory() as scratch:
                folder = Path(scratch)
                names = [f"{PREFIX}{index}" for index in range(1, count + 1)]
                for name in generator.sample(names, len(names)):
                    (folder / name).write_text(name)
                accepted = parse(scratch)
                self.assertEqual((accepted.returncode, accepted.stdout.splitlines()), (0, names), accepted.stderr)

                missing = generator.choice(names)
                renamed = folder / f"{PREFIX}{count + 1}"
                (folder / missing).rename(renamed)
                self.assertNotEqual(parse(scratch).returncode, 0)

                for suffix in (f"0{generator.randint(1, count)}", "+1", "0", "one"):
                    noncanonical = f"{PREFIX}{suffix}"
                    renamed.rename(folder / noncanonical)
                    renamed = folder / noncanonical
                    self.assertNotEqual(parse(scratch).returncode, 0)
                    allowed = subprocess.run(
                        ["bash", "-c", 'source "$1"; allowed_name "$2"', "bash", NAMES, noncanonical],
                    )
                    self.assertNotEqual(allowed.returncode, 0)


if __name__ == "__main__":
    unittest.main()
