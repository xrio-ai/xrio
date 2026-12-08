# SPDX-License-Identifier: AGPL-3.0-only
"""Check source archives that accompany a saved image."""

import hashlib
import io
import json
import subprocess
import sys
import tarfile
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from image_source import check_bundle
from ubuntu_source import SourceError

NODE = b"the pinned Node source bytes"
UBUNTU = b"the exact Ubuntu source bytes"
IDENTITY = {"configSha256": "a" * 64, "version": "0.1.0", "browser": {"sha256": "b" * 64, "pin": None, "download": None}}
INSTALLED = [["binary", "amd64", "1.1+bin", "upstream", "1.1"]]


def digest(data):
    return [hashlib.sha256(data).hexdigest(), len(data)]


class CheckBundle(unittest.TestCase):
    def setUp(self):
        scratch = TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.work = Path(scratch.name)
        self.dockerfile = self.work / "Dockerfile"
        self.dockerfile.write_text(
            "ARG NODE_VERSION=26.13.1\n"
            f"ARG NODE_SOURCE_SHA256={digest(NODE)[0]}\n"
            "ARG UBUNTU_SNAPSHOT=20261203T000000Z\n"
            "ARG UBUNTU_BASE_SOURCE_SNAPSHOT=20261123T000000Z\n",
            encoding="utf-8",
        )

    def bundle(self, *, missing=None, changed=None, image=None):
        description = (
            "Source: upstream\nVersion: 1.1\nChecksums-Sha256:\n"
            f" {digest(UBUNTU)[0]} {len(UBUNTU)} upstream_1.1.tar.xz\n"
        ).encode()
        files = {"upstream_1.1.dsc": description, "upstream_1.1.tar.xz": UBUNTU}
        manifest = {
            "format": 1,
            "image": image or IDENTITY,
            "browserSource": None,
            "installed": INSTALLED,
            "ubuntu": [{
                "name": "upstream", "version": "1.1", "snapshot": "20261123T000000Z",
                "directory": "pool/main/u/upstream",
                "files": {name: digest(contents) for name, contents in files.items()},
            }],
            "node": {
                "path": "node/node-v26.13.1.tar.xz",
                "url": "https://nodejs.org/dist/v26.13.1/node-v26.13.1.tar.xz",
                "sha256": digest(NODE)[0],
                "size": len(NODE),
            },
        }
        members = {
            "manifest.json": json.dumps(manifest).encode(),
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
        check_bundle(self.bundle(), IDENTITY, INSTALLED, self.dockerfile)

    def test_rejects_missing_or_substituted_source_members(self):
        for name in ("ubuntu/upstream/1.1/upstream_1.1.tar.xz", "node/node-v26.13.1.tar.xz"):
            with self.subTest(name=name):
                with self.assertRaisesRegex(SourceError, "missing"):
                    check_bundle(self.bundle(missing=name), IDENTITY, INSTALLED, self.dockerfile)
                with self.assertRaisesRegex(SourceError, "differs"):
                    check_bundle(self.bundle(changed=name), IDENTITY, INSTALLED, self.dockerfile)

    def test_rejects_a_bundle_from_another_image(self):
        other = {**IDENTITY, "configSha256": "c" * 64}
        with self.assertRaisesRegex(SourceError, "different image"):
            check_bundle(self.bundle(image=other), IDENTITY, INSTALLED, self.dockerfile)

    def test_rejects_a_bundle_for_a_different_installed_source(self):
        with self.assertRaisesRegex(SourceError, "installed packages"):
            check_bundle(self.bundle(), IDENTITY, [["other", "amd64", "1.1", "other", "1.1"]], self.dockerfile)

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
        import gzip
        self.assertEqual(config["rootfs"]["diff_ids"], ["sha256:" + digest(gzip.decompress(layer.read_bytes()))[0]])


if __name__ == "__main__":
    unittest.main()
