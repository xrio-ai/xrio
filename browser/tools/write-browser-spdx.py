# SPDX-License-Identifier: AGPL-3.0-only
"""Build the browser's SPDX document with the same scan as its credits."""

from datetime import datetime, timezone
from hashlib import sha256
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory


def write(src, out, system, variant, inputs):
    """Writes the SPDX document to OUT, once Chromium's license scan completes."""
    setting = subprocess.check_output(
        ["gn", "args", str(out), "--list=extra_third_party_notice_dirs", "--short"],
        cwd=src, text=True,
    ).strip()
    prefix = "extra_third_party_notice_dirs = "
    if not setting.startswith(prefix):
        sys.exit("gn did not give extra_third_party_notice_dirs for the SPDX scan")
    with TemporaryDirectory(prefix=".browser-spdx-", dir=out) as scratch:
        scanned = Path(scratch) / "chromium.spdx.json"
        subprocess.run([
            sys.executable, "-B", "tools/licenses/licenses.py", "license_file",
            f"--target-os={system}", f"--extra-third-party-dirs={setting[len(prefix):]}",
            "--format=spdx", "--spdx-doc-name", "Xrio Browser", str(scanned),
        ], cwd=src, check=True)
        document = json.loads(scanned.read_text(encoding="utf-8"))

        # Chromium's writer supplies the packages and their license texts.
        # Fill the required fields for an SPDX 2.2 package with no file analysis.
        document["creationInfo"]["created"] = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        for package in document["packages"]:
            package.update(downloadLocation="NOASSERTION", filesAnalyzed=False,
                           licenseDeclared="NOASSERTION", copyrightText="NOASSERTION")
        for license_info in document["hasExtractedLicensingInfos"]:
            # Chromium's links point into upstream main, which does not hold
            # Xrio's entries or licenses from the installed toolchains.
            license_info.pop("crossRefs", None)
        del document["documentNamespace"]
        identity = sha256(json.dumps(document, sort_keys=True).encode()).hexdigest()
        document["documentNamespace"] = (
            f"https://github.com/xrio-dev/xrio/spdx/{system}/{variant}/{inputs}/{identity}"
        )
        scanned.write_text(json.dumps(document, indent=2) + "\n", encoding="utf-8")
        scanned.replace(out / "xrio-browser.spdx.json")


if __name__ == "__main__":
    source, output, target_system, build_variant, build_inputs = sys.argv[1:]
    write(Path(source).resolve(), Path(output).resolve(), target_system, build_variant, build_inputs)
