# SPDX-License-Identifier: AGPL-3.0-only
"""Check source archives that accompany a saved image."""

import base64
import gzip
import hashlib
import io
import json
import lzma
import random
import subprocess
import sys
import tarfile
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from image_source import browser_source, check_bundle, pins
from ubuntu_source import SourceError

NODE = b"the pinned Node source bytes"
UBUNTU = b"the exact Ubuntu source bytes"
IDENTITY = {"configSha256": "a" * 64, "version": "0.1.0", "browser": {"sha256": "b" * 64, "pin": None, "download": None}}
INSTALLED = [["binary", "amd64", "1.1+bin", "upstream", "1.1"]]
# One signed source index and its public key. No signing secret is needed
# to exercise the same gpgv and digest checks as a saved image.
KEYRING = base64.b64decode(
    "mDMEaxeiKRYJKwYBBAHaRw8BAQdAm+Wzfb2Ik5fDRyA9715P6f0t1dDD2ts8G4wN6zUG9q20KEltYWdlIFNvdXJj"
    "ZXMgVGVzdCA8Zml4dHVyZUBleGFtcGxlLm9yZz6IkAQTFgoAOBYhBJs3MK5X1OWvjwE2PWeKgPSmk17pBQJrF6Ip"
    "AhsDBQsJCAcCBhUKCQgLAgQWAgMBAh4BAheAAAoJEGeKgPSmk17pjoYBAOf8/fV49wQVAdxjAxtdgG6xnG1DrxoH"
    "5o5w0ffqO3fHAQDKy+xE4VNklzATjJho8Vc9HqDDbbHxkQjzN12w3f1QCQ=="
)
SIGNED_RELEASE = base64.b64decode(
    "LS0tLS1CRUdJTiBQR1AgU0lHTkVEIE1FU1NBR0UtLS0tLQpIYXNoOiBTSEE1MTIKClN1aXRlOiBub2JsZQpTSEEy"
    "NTY6CiA2NWYwOWJiNmFhYTViODEwODZkMWMxOWVhYTU5Zjk4ZjA3NjdjNmE0ZDI0MDZjZmVkYTFmNjg1MGY4YTg2"
    "Y2ZhIDI3MiBtYWluL3NvdXJjZS9Tb3VyY2VzLnh6Ci0tLS0tQkVHSU4gUEdQIFNJR05BVFVSRS0tLS0tCgppSFVF"
    "QVJZS0FCMFdJUVNiTnpDdVY5VGxyNDhCTmoxbmlvRDBwcE5lNlFVQ2F4ZWlLUUFLQ1JCbmlvRDBwcE5lCjZmMW9B"
    "UUNlTkpHdHUvVEdKb3czek1kc0lzVE9uRXZCTUxnZzFQOC9oeUx4Y3l1TDdBRUFzWWVBNVdXY3lydUIKOWxSTXll"
    "REdxcUZqM1dnSjhRNUVjRFNsc0dJOGtRQT0KPWVReXgKLS0tLS1FTkQgUEdQIFNJR05BVFVSRS0tLS0tCg=="
)
SOURCE_INDEX = base64.b64decode(
    "/Td6WFoAAATm1rRGAgAhARYAAAB0L+Wj4AEAAM1dACgYSGbb2jCF/hbxb9Hl9JX72bdcVn+Dbvf3fDP1zBbOi8uY"
    "50U37zXmBlj8zFU+ILJvh2fKe9wr/eoLbQ0XxL92uOPL33NiThS+BXpuYwl+y2lGDnBMDzA6Q8xvuG/iFvynWS52"
    "+CDmnyieWWec+JOo5olCMhojRRaLHsKpG//fvAu4HuJquCYjJPyJ2QGXH+dAPQsdjYvZvqL1l2FegxJRv41xq8O6"
    "ve/WpR8T7SJYONgPWjk/1MO7GpSXWvLaZ8gZBfh+5hq4SpZNn+4AAAAAU9lGv0PMLxwAAekBgQIAABeyH5mxxGf7"
    "AgAAAAAEWVo="
)


def digest(data):
    return [hashlib.sha256(data).hexdigest(), len(data)]


class CheckBundle(unittest.TestCase):
    def test_nightly_image_sources_use_the_same_date(self):
        version = "146.0.7680.153"
        root = "https://github.com/xrio-dev/xrio/releases"
        archive = f"xrio-browser-{version}-linux-x64.tar.xz"
        identity = {**IDENTITY, "version": "0.1.1-next.20261208", "browser": {"pin": {"version": version}}}
        browser = identity["browser"]
        browser["download"] = f"{root}/download/browser-{version}-next.20261208/{archive}"
        self.assertEqual(browser_source(identity)["release"], f"{root}/tag/browser-{version}-next.20261208")
        for suffix in ("", "-next.20261207"):
            browser["download"] = f"{root}/download/browser-{version}{suffix}/{archive}"
            with self.assertRaisesRegex(SourceError, "no exact release locator"):
                browser_source(identity)

    def setUp(self):
        scratch = TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.work = Path(scratch.name)
        self.dockerfile = self.work / "Dockerfile"
        self.dockerfile.write_text(
            "ARG NODE_VERSION=26.13.1\n"
            f"ARG NODE_SOURCE_SHA256={digest(NODE)[0]}\n"
            f"ARG NODE_BINARY_SHA256={'c' * 64}\n"
            f"ARG UBUNTU_ARCHIVE_KEYRING_SHA256={digest(KEYRING)[0]}\n"
            "ARG UBUNTU_SNAPSHOT=20261203T000000Z\n"
            "ARG UBUNTU_BASE_SOURCE_SNAPSHOT=20261123T000000Z\n",
            encoding="utf-8",
        )

    def bundle(self, *, missing=None, changed=None, image=None, rewritten=False):
        source = b"substituted source and checksums" if rewritten else UBUNTU
        description = (
            "Source: upstream\nVersion: 1.1\nChecksums-Sha256:\n"
            f" {digest(source)[0]} {len(source)} upstream_1.1.tar.xz\n"
        ).encode()
        files = {"upstream_1.1.dsc": description, "upstream_1.1.tar.xz": source}
        manifest = {
            "format": 1,
            "image": image or IDENTITY,
            "browserSource": None,
            "installed": INSTALLED,
            "ubuntu": [{
                "name": "upstream", "version": "1.1", "snapshot": "20261123T000000Z",
                "suite": "noble", "component": "main",
                "directory": "pool/main/u/upstream",
                "files": {name: digest(contents) for name, contents in files.items()},
            }],
            "node": {
                "path": "node/node-v26.13.1.tar.xz",
                "url": "https://nodejs.org/dist/v26.13.1/node-v26.13.1.tar.xz",
                "sha256": digest(NODE)[0],
                "executableSha256": "c" * 64,
                "size": len(NODE),
            },
        }
        members = {
            "manifest.json": json.dumps(manifest).encode(),
            "ubuntu-indexes/20261123T000000Z/noble/InRelease": SIGNED_RELEASE,
            "ubuntu-indexes/20261123T000000Z/noble/main/Sources.xz": SOURCE_INDEX,
            **{f"ubuntu/upstream/1.1/{name}": contents for name, contents in files.items()},
            "node/node-v26.13.1.tar.xz": NODE,
        }
        path = self.work / "source.tar.xz"
        with tarfile.open(path, "w:xz") as archive:
            for name, contents in members.items():
                if name == missing:
                    continue
                if name == changed:
                    contents = b"x" * len(contents)
                member = tarfile.TarInfo(name)
                member.size = len(contents)
                archive.addfile(member, io.BytesIO(contents))
        return path

    def test_checks_every_source_against_the_saved_image(self):
        check_bundle(self.bundle(), IDENTITY, INSTALLED, self.dockerfile, KEYRING)

    def test_rejects_missing_or_substituted_source_members(self):
        for name in ("ubuntu/upstream/1.1/upstream_1.1.tar.xz", "node/node-v26.13.1.tar.xz"):
            with self.subTest(name=name):
                with self.assertRaisesRegex(SourceError, "missing"):
                    check_bundle(self.bundle(missing=name), IDENTITY, INSTALLED, self.dockerfile, KEYRING)
                with self.assertRaisesRegex(SourceError, "differs"):
                    check_bundle(self.bundle(changed=name), IDENTITY, INSTALLED, self.dockerfile, KEYRING)

    def test_rejects_a_bundle_from_another_image(self):
        other = {**IDENTITY, "configSha256": "c" * 64}
        with self.assertRaisesRegex(SourceError, "different image"):
            check_bundle(self.bundle(image=other), IDENTITY, INSTALLED, self.dockerfile, KEYRING)

    def test_rejects_a_bundle_for_a_different_installed_source(self):
        with self.assertRaisesRegex(SourceError, "installed packages"):
            check_bundle(self.bundle(), IDENTITY, [["other", "amd64", "1.1", "other", "1.1"]], self.dockerfile, KEYRING)

    def test_rejects_changed_source_with_matching_dsc_and_manifest(self):
        with self.assertRaisesRegex(SourceError, "differs from the signed Ubuntu index"):
            check_bundle(self.bundle(rewritten=True), IDENTITY, INSTALLED, self.dockerfile, KEYRING)

    def test_rejects_modified_snapshot_signatures_and_index_bytes(self):
        release = "ubuntu-indexes/20261123T000000Z/noble/InRelease"
        index = "ubuntu-indexes/20261123T000000Z/noble/main/Sources.xz"
        for member, reason in [(release, "index signature failed"), (index, "differs from the signed Ubuntu index")]:
            with self.subTest(member=member), self.assertRaisesRegex(SourceError, reason):
                check_bundle(self.bundle(changed=member), IDENTITY, INSTALLED, self.dockerfile, KEYRING)

    def test_dockerfile_pins_round_trip_in_any_order_and_refuse_duplicates(self):
        generator = random.Random(1928)
        for _ in range(64):
            version = ".".join(str(generator.randrange(100)) for _ in range(3))
            checksum = f"{generator.getrandbits(256):064x}"
            fields = self.dockerfile.read_text().splitlines()
            fields = [line for line in fields if not line.startswith(("ARG NODE_VERSION", "ARG NODE_SOURCE_SHA256"))]
            fields.extend((f"ARG NODE_VERSION={version}", f"ARG NODE_SOURCE_SHA256={checksum}"))
            generator.shuffle(fields)
            text = "\n".join(fields) + "\n"
            self.dockerfile.write_text(text)
            snapshots, node, _ = pins(self.dockerfile)
            self.assertEqual(snapshots, ["20261203T000000Z", "20261123T000000Z"])
            self.assertEqual(node["sha256"], checksum)
            self.assertEqual(node["path"], f"node/node-v{version}.tar.xz")
            self.dockerfile.write_text(text + f"ARG NODE_VERSION={version}\n")
            with self.assertRaisesRegex(SourceError, "does not pin NODE_VERSION once"):
                pins(self.dockerfile)

    def test_requires_the_tar_end_blocks_and_the_xz_footer(self):
        path = self.bundle()
        compressed = path.read_bytes()
        tar = lzma.decompress(compressed)
        with tarfile.open(fileobj=io.BytesIO(tar)) as archive:
            final = archive.getmembers()[-1]
        end = final.offset_data + final.size + (-final.size % tarfile.BLOCKSIZE)
        for name, contents in {
            "missing xz footer": compressed[:-12],
            "invalid data after xz": compressed + b"extra",
            "missing tar blocks": lzma.compress(tar[:end]),
            "damaged first end block": lzma.compress(tar[:end] + b"x" + tar[end + 1:]),
            "nonzero padding": lzma.compress(tar + b"extra"),
        }.items():
            with self.subTest(name=name):
                path.write_bytes(contents)
                with self.assertRaises(SourceError):
                    check_bundle(path, IDENTITY, INSTALLED, self.dockerfile, KEYRING)

    def test_oci_wrapper_contains_the_same_source_and_names_its_digest(self):
        bundle = self.bundle()
        layout = self.work / "oci"
        wrapper = Path(__file__).with_name("wrap-source.py")
        run = subprocess.run(
            [sys.executable, "-B", str(wrapper), str(bundle), str(layout)], capture_output=True, text=True
        )
        self.assertEqual(run.returncode, 0, run.stderr)
        index = json.loads((layout / "index.json").read_bytes())
        (descriptor,) = index["manifests"]
        self.assertEqual(descriptor["annotations"]["org.opencontainers.image.ref.name"], "source")

        def blob(entry):
            checksum = entry["digest"].removeprefix("sha256:")
            path = layout / "blobs" / "sha256" / checksum
            self.assertEqual(digest(path.read_bytes()), [checksum, entry["size"]])
            return path

        self.assertEqual(run.stdout.strip(), descriptor["digest"])
        manifest = json.loads(blob(descriptor).read_bytes())
        config = json.loads(blob(manifest["config"]).read_bytes())
        layer = blob(manifest["layers"][0])
        with tarfile.open(layer, "r:gz") as archive:
            self.assertEqual(archive.getnames(), ["xrio-image-source.tar.xz"])
            self.assertEqual(archive.extractfile("xrio-image-source.tar.xz").read(), bundle.read_bytes())
        self.assertEqual(config["rootfs"]["diff_ids"], ["sha256:" + digest(gzip.decompress(layer.read_bytes()))[0]])


if __name__ == "__main__":
    unittest.main()
