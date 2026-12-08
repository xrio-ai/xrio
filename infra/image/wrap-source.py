# SPDX-License-Identifier: AGPL-3.0-only
"""Wrap a source bundle in a single-layer OCI image without a Docker daemon."""

import gzip
import hashlib
import json
import shutil
import sys
import tarfile
from pathlib import Path
from tempfile import TemporaryDirectory

from image_source import ARCHIVE
from ubuntu_source import CHUNK, digest_of

MEDIA = "application/vnd.oci.image"


def write_json(path, value):
    """Write an OCI index file."""
    path.write_text(json.dumps(value, separators=(",", ":"), sort_keys=True), encoding="utf-8")


def json_blob(blobs, media, value):
    """Store an OCI object under its content digest and return its descriptor."""
    data = json.dumps(value, separators=(",", ":"), sort_keys=True).encode()
    checksum = hashlib.sha256(data).hexdigest()
    (blobs / checksum).write_bytes(data)
    return {"mediaType": media, "digest": f"sha256:{checksum}", "size": len(data)}


def wrap(bundle, layout):
    """Write an OCI layout containing the exact release asset."""
    if not bundle.is_file() or not bundle.stat().st_size:
        raise ValueError("the source bundle is missing or empty")
    if layout.exists() or layout.is_symlink():
        raise ValueError(f"{layout} already exists")
    with TemporaryDirectory(prefix=".source-oci-", dir=layout.parent) as directory:
        work = Path(directory)
        staged = work / "layout"
        blobs = staged / "blobs" / "sha256"
        blobs.mkdir(parents=True)
        payload = work / "layer.tar"
        with tarfile.open(payload, "w") as layer, bundle.open("rb") as contents:
            info = tarfile.TarInfo(ARCHIVE)
            info.size = bundle.stat().st_size
            info.mode = 0o644
            layer.addfile(info, contents)
        compressed = work / "layer.tar.gz"
        with payload.open("rb") as layer:
            uncompressed, _ = digest_of(layer)
            layer.seek(0)
            with compressed.open("wb") as output, gzip.GzipFile(
                filename="", mode="wb", fileobj=output, compresslevel=1, mtime=0
            ) as encoded:
                shutil.copyfileobj(layer, encoded, CHUNK)
        with compressed.open("rb") as layer:
            checksum, size = digest_of(layer)
        compressed.rename(blobs / checksum)
        config = json_blob(blobs, f"{MEDIA}.config.v1+json", {
            "architecture": "amd64", "os": "linux",
            "rootfs": {"type": "layers", "diff_ids": [f"sha256:{uncompressed}"]},
        })
        manifest = json_blob(blobs, f"{MEDIA}.manifest.v1+json", {
            "schemaVersion": 2, "mediaType": f"{MEDIA}.manifest.v1+json",
            "config": config,
            "layers": [{"mediaType": f"{MEDIA}.layer.v1.tar+gzip", "digest": f"sha256:{checksum}", "size": size}],
        })
        write_json(staged / "oci-layout", {"imageLayoutVersion": "1.0.0"})
        write_json(staged / "index.json", {
            "schemaVersion": 2, "mediaType": f"{MEDIA}.index.v1+json",
            "manifests": [{**manifest, "annotations": {"org.opencontainers.image.ref.name": "source"}}],
        })
        staged.rename(layout)
    return manifest["digest"]


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit("usage: wrap-source.py <source archive> <OCI layout>")
    try:
        print(wrap(Path(sys.argv[1]), Path(sys.argv[2])))
    except (OSError, ValueError, tarfile.TarError) as error:
        sys.exit(f"wrap-source.py: {error}")
