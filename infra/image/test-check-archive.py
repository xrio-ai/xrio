# SPDX-License-Identifier: AGPL-3.0-only
"""Check check-archive.py on archives made here, in the form `docker save`
writes: manifest.json, the image's configuration and its layers, each a tar
of its own, plain or compressed with gzip. A release's image passes; each
case breaks one thing it checks, and is refused for that reason."""

import gzip
import hashlib
import importlib.util
import io
import json
import subprocess
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path

TOOL = Path(__file__).resolve().parent / "check-archive.py"
_spec = importlib.util.spec_from_file_location("check_archive", TOOL)
check_archive = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(check_archive)

COMMIT = "0123456789abcdef0123456789abcdef01234567"
VERSION = "0.1.0"
BROWSER_SUM = hashlib.sha256(b"the browser archive").hexdigest()
PACKAGE_SUM = hashlib.sha256(b"the packed package").hexdigest()
DATABASE = b"the location database " * 1000
DATABASE_SUM = hashlib.sha256(DATABASE).hexdigest()

PACKAGE_JSON = "opt/xrio/lib/node_modules/xrio-dev/package.json"
PIN = "opt/xrio/lib/node_modules/xrio-dev/pinned-build.json"
DATABASE_PATH = "opt/xrio/dbip-city-lite.mmdb"


def labels(**changes):
    values = {
        "org.opencontainers.image.revision": COMMIT,
        "com.xrio.package.sha256": PACKAGE_SUM,
        "com.xrio.browser-archive.sha256": BROWSER_SUM,
        "com.xrio.location-database.sha256": DATABASE_SUM,
    }
    values.update(changes)
    return {key: value for key, value in values.items() if value is not None}


def pin(**changes):
    values = {
        "version": "146.0.7680.153",
        "downloads": {"linux-x64": {"build": "38b61130221b22b7", "sha256": BROWSER_SUM}},
        "locationDatabase": {"sha256": DATABASE_SUM, "size": len(DATABASE), "buildEpoch": 1764720000},
    }
    values.update(changes)
    return {key: value for key, value in values.items() if value is not None}


def package(version=VERSION, name="xrio-dev"):
    return json.dumps({"name": name, "version": version}).encode()


def layer(files, compress=False):
    """A layer's tar: `files` maps each path to its bytes, or to ("link",
    target) for a symbolic link, in order."""
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w") as tar:
        for path, content in files.items():
            info = tarfile.TarInfo(path)
            if isinstance(content, tuple):
                info.type, info.linkname = tarfile.SYMTYPE, content[1]
                tar.addfile(info)
            else:
                info.size = len(content)
                tar.addfile(info, io.BytesIO(content))
    data = buffer.getvalue()
    return gzip.compress(data) if compress else data


def release_layers():
    return [
        layer({"etc/os-release": b"Ubuntu"}),
        layer({PACKAGE_JSON: package(), PIN: json.dumps(pin()).encode()}, compress=True),
        layer({DATABASE_PATH: DATABASE}),
    ]


def archive(folder, layers=None, config_labels=None, os="linux", architecture="amd64", images=1):
    """Writes a docker save archive to `folder` and returns its path."""
    layers = release_layers() if layers is None else layers
    config = {"os": os, "architecture": architecture, "config": {"Labels": labels() if config_labels is None else config_labels}}
    members = {"config.json": json.dumps(config).encode()}
    for index, data in enumerate(layers):
        members[f"blobs/sha256/layer{index}"] = data
    entry = {"Config": "config.json", "Layers": [f"blobs/sha256/layer{index}" for index in range(len(layers))]}
    members["manifest.json"] = json.dumps([entry] * images).encode()
    path = Path(folder) / "image.tar"
    path.write_bytes(layer(members))
    return path


class CheckArchive(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)

    def refused(self, path, reason, commit=COMMIT, version=VERSION):
        with self.assertRaises(check_archive.Refused) as raised:
            check_archive.check(str(path), commit, version)
        self.assertIn(reason, str(raised.exception))

    def test_passes_a_release_image_and_prints_its_sum(self):
        path = archive(self.folder.name)
        ran = subprocess.run([sys.executable, "-B", str(TOOL), str(path), COMMIT, VERSION], capture_output=True, text=True)
        self.assertEqual(ran.returncode, 0, ran.stderr)
        lines = ran.stdout.splitlines()
        self.assertEqual(lines[0], f"{hashlib.sha256(path.read_bytes()).hexdigest()}  the archive")
        self.assertIn(f"location database {DATABASE_SUM}, {len(DATABASE)} bytes, as the package pins it", lines)

    def test_refuses_another_commit_or_none(self):
        self.refused(archive(self.folder.name), f"not {'f' * 40}", commit="f" * 40)
        self.refused(
            archive(self.folder.name, config_labels=labels(**{"org.opencontainers.image.revision": None})),
            "built from no commit it names",
        )

    def test_refuses_a_commit_not_given_whole(self):
        self.refused(archive(self.folder.name), "is not a commit's full name", commit=COMMIT[:12])

    def test_refuses_a_label_without_a_sum(self):
        for label in ("com.xrio.package.sha256", "com.xrio.browser-archive.sha256", "com.xrio.location-database.sha256"):
            for value in (None, "", BROWSER_SUM.upper()):
                with self.subTest(label=label, value=value):
                    self.refused(archive(self.folder.name, config_labels=labels(**{label: value})), f"label {label} names no SHA-256")

    def test_refuses_another_version_or_package(self):
        self.refused(archive(self.folder.name), "not xrio-dev 0.2.0", version="0.2.0")
        layers = release_layers()
        layers[1] = layer({PACKAGE_JSON: package(name="xrio-sdk"), PIN: json.dumps(pin()).encode()})
        self.refused(archive(self.folder.name, layers), "is xrio-sdk 0.1.0, not xrio-dev 0.1.0")

    def test_refuses_an_image_that_is_not_one_for_linux_amd64(self):
        self.refused(archive(self.folder.name, architecture="arm64"), "is for linux/arm64, not linux/amd64")
        self.refused(archive(self.folder.name, images=2), "does not hold exactly one image")

    def test_refuses_a_package_that_pins_nothing(self):
        layers = release_layers()
        layers[1] = layer({PACKAGE_JSON: package()})
        self.refused(archive(self.folder.name, layers), "pins no build of Xrio Browser")

    def test_refuses_a_pin_of_another_browser_archive(self):
        other = hashlib.sha256(b"another archive").hexdigest()
        for downloads, named in (
            ({"linux-x64": {"build": "38b61130221b22b7", "sha256": other}}, other),
            ({"darwin-arm64": {"build": "38b61130221b22b7", "sha256": BROWSER_SUM}}, "none"),
        ):
            with self.subTest(named=named):
                layers = release_layers()
                layers[1] = layer({PACKAGE_JSON: package(), PIN: json.dumps(pin(downloads=downloads)).encode()})
                self.refused(archive(self.folder.name, layers), f"pins the browser archive {named} for linux-x64")

    def test_refuses_a_pin_of_another_database_or_none(self):
        other = hashlib.sha256(b"another database").hexdigest()
        for database, named in (({"sha256": other, "size": 1, "buildEpoch": 1}, other), (None, "none")):
            with self.subTest(named=named):
                layers = release_layers()
                layers[1] = layer({PACKAGE_JSON: package(), PIN: json.dumps(pin(locationDatabase=database)).encode()})
                self.refused(archive(self.folder.name, layers), f"pins the location database {named}")

    def test_refuses_a_database_whose_bytes_or_length_are_not_the_pins(self):
        layers = release_layers()
        layers[2] = layer({DATABASE_PATH: DATABASE[:-1] + b"!"})
        self.refused(archive(self.folder.name, layers), "the image's location database has the SHA-256")
        layers = release_layers()
        layers[1] = layer(
            {PACKAGE_JSON: package(), PIN: json.dumps(pin(locationDatabase={"sha256": DATABASE_SUM, "size": 1, "buildEpoch": 1})).encode()}
        )
        self.refused(archive(self.folder.name, layers), f"built from {DATABASE_SUM}, which the pin names with 1 bytes")

    def test_unpinned_passes_an_image_whose_package_pins_nothing(self):
        layers = release_layers()
        layers[1] = layer({PACKAGE_JSON: package()})
        path = archive(self.folder.name, layers)
        ran = subprocess.run([sys.executable, "-B", str(TOOL), "--unpinned", str(path), COMMIT, VERSION], capture_output=True, text=True)
        self.assertEqual(ran.returncode, 0, ran.stderr)
        self.assertIn("Xrio Browser not pinned", ran.stdout)
        # Its database is still the one the labels name.
        layers[2] = layer({DATABASE_PATH: b"another database"})
        with self.assertRaises(check_archive.Refused) as raised:
            check_archive.check(str(archive(self.folder.name, layers)), COMMIT, VERSION, unpinned=True)
        self.assertIn(f"and the image was built from {DATABASE_SUM}", str(raised.exception))
        # Its commit and version are still checked.
        with self.assertRaises(check_archive.Refused):
            check_archive.check(str(path), "f" * 40, VERSION, unpinned=True)
        with self.assertRaises(check_archive.Refused):
            check_archive.check(str(path), COMMIT, "0.2.0", unpinned=True)

    def test_unpinned_still_checks_a_pin_the_package_holds(self):
        other = hashlib.sha256(b"another archive").hexdigest()
        layers = release_layers()
        layers[1] = layer(
            {PACKAGE_JSON: package(), PIN: json.dumps(pin(downloads={"linux-x64": {"build": "38b61130221b22b7", "sha256": other}})).encode()}
        )
        with self.assertRaises(check_archive.Refused) as raised:
            check_archive.check(str(archive(self.folder.name, layers)), COMMIT, VERSION, unpinned=True)
        self.assertIn(f"pins the browser archive {other}", str(raised.exception))

    def test_reads_files_as_a_container_sees_them(self):
        # A later layer's copy replaces an earlier one's.
        layers = release_layers() + [layer({DATABASE_PATH: b"replaced"})]
        self.refused(archive(self.folder.name, layers), "the image's location database has the SHA-256")
        # A whiteout removes the file, and an opaque folder everything in it.
        for whiteout in ("opt/xrio/lib/node_modules/xrio-dev/.wh.pinned-build.json", "opt/xrio/lib/.wh..wh..opq"):
            with self.subTest(whiteout=whiteout):
                layers = release_layers() + [layer({whiteout: b""})]
                reason = "pins no build" if whiteout.endswith("json") else "holds no /" + PACKAGE_JSON
                self.refused(archive(self.folder.name, layers), reason)
        # A layer's whiteout removes only what the layers below hold, even when it comes after its own files.
        layers = release_layers()
        layers[2] = layer({DATABASE_PATH: DATABASE, "opt/xrio/.wh..wh..opq": b""})
        layers.append(layer({PACKAGE_JSON: package(), PIN: json.dumps(pin()).encode()}))
        check_archive.check(str(archive(self.folder.name, layers)), COMMIT, VERSION)

    def test_refuses_a_link_where_a_file_is_read(self):
        layers = release_layers()
        layers[1] = layer({PACKAGE_JSON: package(), PIN: ("link", "/tmp/pin.json")})
        self.refused(archive(self.folder.name, layers), f"/{PIN} is not a regular file")

    def test_refuses_what_is_not_an_archive_saying_so(self):
        path = Path(self.folder.name) / "image.tar"
        path.write_bytes(b"not a tar")
        ran = subprocess.run([sys.executable, "-B", str(TOOL), str(path), COMMIT, VERSION], capture_output=True, text=True)
        self.assertEqual(ran.returncode, 1)
        self.assertIn("is refused", ran.stderr)
        ran = subprocess.run([sys.executable, "-B", str(TOOL), str(path)], capture_output=True, text=True)
        self.assertEqual(ran.returncode, 2)


if __name__ == "__main__":
    unittest.main()
