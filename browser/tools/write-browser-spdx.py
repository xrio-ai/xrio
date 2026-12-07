# SPDX-License-Identifier: AGPL-3.0-only
"""Build the browser's SPDX document with the same scan as its credits."""

from datetime import datetime, timezone
from hashlib import sha1, sha256
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory


def add_fonts(document, out):
    """Records the fonts and their notice files installed beside Linux chrome."""
    root = out / "xrio_fonts"
    package_id = "SPDXRef-Xrio-Archive-Fonts"
    files = []
    for path in sorted(root.rglob("*")):
        if not path.is_file():
            continue
        contents = path.read_bytes()
        files.append({
            "SPDXID": f"SPDXRef-Xrio-Font-File-{len(files)}",
            "fileName": f"./{path.relative_to(out).as_posix()}",
            "checksums": [
                {"algorithm": "SHA1", "checksumValue": sha1(contents).hexdigest()},
                {"algorithm": "SHA256", "checksumValue": sha256(contents).hexdigest()},
            ],
            "licenseConcluded": "NOASSERTION",
            "licenseInfoInFiles": ["NOASSERTION"],
            "copyrightText": "NOASSERTION",
        })
    if not files:
        sys.exit("the Linux build has no bundled fonts for the SPDX document")
    verification = sha1("".join(sorted(file["checksums"][0]["checksumValue"] for file in files)).encode()).hexdigest()
    document["packages"].append({
        "SPDXID": package_id, "name": "Xrio Browser bundled fonts",
        "downloadLocation": "NOASSERTION", "filesAnalyzed": True,
        "packageVerificationCode": {"packageVerificationCodeValue": verification},
        "licenseConcluded": "NOASSERTION", "licenseDeclared": "NOASSERTION",
        "licenseInfoFromFiles": ["NOASSERTION"], "copyrightText": "NOASSERTION",
    })
    document["files"] = files
    product = next(package["SPDXID"] for package in document["packages"] if package["name"] == "Xrio Browser")
    document["relationships"].extend([
        {"spdxElementId": product, "relationshipType": "CONTAINS", "relatedSpdxElement": package_id},
        *({"spdxElementId": package_id, "relationshipType": "CONTAINS", "relatedSpdxElement": file["SPDXID"]}
          for file in files),
    ])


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
        if system == "linux":
            add_fonts(document, out)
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
