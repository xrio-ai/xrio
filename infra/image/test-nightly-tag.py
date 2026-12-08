# SPDX-License-Identifier: AGPL-3.0-only
"""Check that package publishing and image promotion agree on nightly tags."""

import itertools
import random
import subprocess
from pathlib import Path

from nightly_tag import nightly_version


def candidates():
    dates = ["20000229", "19000229", "99991231", "09991231", "20261239", "20260010", "2026128"]
    bounds = ["0", "00", "1", "01", "9007199254740990", "9007199254740991", "9007199254740992", "99999999999999999"]
    for base, day in itertools.product(bounds, dates):
        yield f"v{base}.1.2-next.{day}"
    generator = random.Random(20261208)
    for index in range(120):
        version = [str(generator.randrange(100)) for _ in range(3)]
        if index % 3 == 0:
            version[index % len(version)] = generator.choice(bounds)
        year = generator.choice([1000, 1999, 2000, 2026, 2100, 2400])
        month = generator.randrange(14)
        day = generator.randrange(33)
        yield f"v{'.'.join(version)}-next.{year:04}{month:02}{day:02}"
    yield from ("v1.2.3-rc.1", "1.2.3-next.20261208", "v1.2.3-next.202612080", "v1.2.3-next.20261208-extra")


def main():
    tags = list(candidates())
    parser = Path(__file__).resolve().parents[1] / "release/package-tag.sh"
    # read_package_tag also accepts stable releases. Compare the nightly
    # branch of that same production parser.
    lines = subprocess.run(
        [
            "bash", "-e", "-c",
            """
            source "$1"
            while IFS= read -r tag; do
              if read_package_tag "$tag" && [[ -n $nightly_date ]]; then
                printf '%s %s %s\n' "$npm_version" "$python_version" "$nightly_date"
              else
                printf '%s\n' refused
              fi
            done
            """,
            "compare-package-tag", str(parser),
        ],
        input="\n".join(tags) + "\n",
        capture_output=True,
        text=True,
        check=True,
    ).stdout.splitlines()
    for tag, package in zip(tags, lines, strict=True):
        image = nightly_version(tag)
        if image is None:
            expected = "refused"
        else:
            date, parts = image
            base = ".".join(map(str, parts))
            day = date.strftime("%Y%m%d")
            expected = f"{base}-next.{day} {base}.dev{day} {day}"
        if package != expected:
            raise AssertionError(f"{tag}: package parser gave {package!r}, image parser gave {expected!r}")
    print(f"Both nightly tag parsers agree on {len(tags)} generated and boundary cases.")


if __name__ == "__main__":
    main()
