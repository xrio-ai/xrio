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
# The database's download, as a release list names it: the gzip file.
DOWNLOAD = gzip.compress(DATABASE, mtime=0)
DOWNLOAD_SUM = hashlib.sha256(DOWNLOAD).hexdigest()

PACKAGE_JSON = "opt/xrio/lib/node_modules/xrio-dev/package.json"
PIN = "opt/xrio/lib/node_modules/xrio-dev/pinned-build.json"
DATABASE_PATH = "opt/xrio/dbip-city-lite.mmdb"


def labels(version=VERSION, **changes):
    values = {
        "org.opencontainers.image.revision": COMMIT,
        "org.opencontainers.image.source": "https://github.com/xrio-dev/xrio",
        "org.opencontainers.image.licenses": "AGPL-3.0-only",
        "com.xrio.source.ghcr": f"ghcr.io/xrio-dev/xrio:{version}-source",
        "com.xrio.source.docker-hub": f"docker.io/xriodev/xrio:{version}-source",
        "com.xrio.source.release": f"https://github.com/xrio-dev/xrio/releases/download/v{version}/xrio-image-{version}-source.tar.xz",
        "com.xrio.package.sha256": PACKAGE_SUM,
        "com.xrio.browser-archive.sha256": BROWSER_SUM,
        "com.xrio.location-database.sha256": DATABASE_SUM,
        "com.xrio.location-database-download.sha256": DOWNLOAD_SUM,
    }
    values.update(changes)
    return {key: value for key, value in values.items() if value is not None}


def pin(**changes):
    values = {
        "version": "146.0.7680.153",
        "downloads": {"linux-x64": {"build": "38b61130221b22b7", "sha256": BROWSER_SUM}},
        "locationDatabase": {"sha256": DOWNLOAD_SUM, "size": len(DOWNLOAD), "buildEpoch": 1764720000},
    }
    values.update(changes)
    return {key: value for key, value in values.items() if value is not None}


def package(version=VERSION, name="xrio-dev"):
    return json.dumps({"name": name, "version": version}).encode()


def layer(files, compress=False):
    """A layer's tar: `files` maps each path to its bytes, to ("link",
    target) for a symbolic link, or to ("folder",) for a folder, in order."""
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w") as tar:
        for path, content in files.items():
            info = tarfile.TarInfo(path)
            if content == ("folder",):
                info.type = tarfile.DIRTYPE
                tar.addfile(info)
            elif isinstance(content, tuple):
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


def config_of(config_labels=None, os="linux", architecture="amd64"):
    """The image's configuration, as its bytes."""
    labels_given = labels() if config_labels is None else config_labels
    return json.dumps({"os": os, "architecture": architecture, "config": {"Labels": labels_given}}).encode()


def archive(folder, layers=None, config_labels=None, os="linux", architecture="amd64", images=1):
    """Writes a docker save archive to `folder` and returns its path."""
    layers = release_layers() if layers is None else layers
    members = {"config.json": config_of(config_labels, os, architecture)}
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
        self.assertEqual(lines[1], f"config sha256:{hashlib.sha256(config_of()).hexdigest()}")
        self.assertIn(f"location database download {DOWNLOAD_SUM}, as the package pins it", lines)
        # The pin's length is the download's, not the unpacked file's, and is not held to it.
        self.assertNotEqual(len(DOWNLOAD), len(DATABASE))
        self.assertIn(f"location database {DATABASE_SUM}, {len(DATABASE)} bytes, unpacked from it", lines)

    def test_refuses_missing_or_different_corresponding_source_labels(self):
        for label in (
            "org.opencontainers.image.source",
            "org.opencontainers.image.licenses",
            "com.xrio.source.ghcr",
            "com.xrio.source.docker-hub",
            "com.xrio.source.release",
        ):
            for value in (None, "somewhere-else"):
                with self.subTest(label=label, value=value):
                    path = archive(self.folder.name, config_labels=labels(**{label: value}))
                    self.refused(path, label)

    def test_refuses_missing_corresponding_source_bundle(self):
        path = archive(self.folder.name)
        bundle = Path(self.folder.name) / "xrio-image-source.tar.xz"
        result = subprocess.run(
            [sys.executable, "-B", str(TOOL), "--source", str(bundle), str(path), COMMIT, VERSION],
            capture_output=True, text=True,
        )
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn("source", result.stderr)

    def test_refuses_empty_source_arguments(self):
        path = archive(self.folder.name)
        for flag in ("--source", "--write-source"):
            with self.subTest(flag=flag):
                result = subprocess.run(
                    [sys.executable, "-B", str(TOOL), flag, "", str(path), COMMIT, VERSION],
                    capture_output=True, text=True,
                )
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertIn("source path is empty", result.stderr)

    def test_refuses_a_node_executable_other_than_the_source_pin(self):
        path = archive(self.folder.name, layers=[
            *release_layers(),
            layer({
                "usr/local/bin/node": b"another executable",
                "var/lib/dpkg/status": (
                    b"Package: base\nStatus: install ok installed\nArchitecture: amd64\nVersion: 1\n"
                ),
            }),
        ])
        bundle = Path(self.folder.name) / "source.tar.xz"
        bundle.write_bytes(b"fixture")
        result = subprocess.run(
            [sys.executable, "-B", str(TOOL), "--source", str(bundle), str(path), COMMIT, VERSION],
            capture_output=True, text=True,
        )
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn("Node.js executable", result.stderr)

    def test_release_list_requires_the_same_build(self):
        path = archive(self.folder.name)
        release_list = Path(self.folder.name) / "release-list.json"
        first = pin(security=True, issuedAt=123)
        release_list.write_text(json.dumps({"builds": [first]}), encoding="utf-8")
        result = subprocess.run(
            [sys.executable, "-B", str(TOOL), "--release-list", str(release_list), str(path), COMMIT, VERSION],
            capture_output=True,
            text=True,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        for field, replacement in (("sha256", "a" * 64), ("build", "1" * 16)):
            with self.subTest(field=field):
                other = pin()
                other["downloads"]["linux-x64"][field] = replacement
                release_list.write_text(json.dumps({"builds": [other, first]}), encoding="utf-8")
                with self.assertRaisesRegex(check_archive.Refused, "pins a different build"):
                    check_archive.check(path, COMMIT, VERSION, release_list=release_list)
        other = pin()
        other["locationDatabase"]["sha256"] = "b" * 64
        release_list.write_text(json.dumps({"builds": [other]}), encoding="utf-8")
        with self.assertRaisesRegex(check_archive.Refused, "pins a different build"):
            check_archive.check(path, COMMIT, VERSION, release_list=release_list)

    def test_release_list_refuses_a_null_first_build(self):
        path = archive(self.folder.name)
        release_list = Path(self.folder.name) / "release-list.json"
        release_list.write_text(json.dumps({"builds": [None, pin()]}), encoding="utf-8")
        result = subprocess.run(
            [sys.executable, "-B", str(TOOL), "--release-list", str(release_list), str(path), COMMIT, VERSION],
            capture_output=True,
            text=True,
        )
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn("the release list has no valid first build", result.stderr)

    def test_refuses_a_replacement_image_for_the_same_release(self):
        original = archive(self.folder.name)
        digest = Path(self.folder.name) / "xrio-image.sha256"
        digest.write_text(hashlib.sha256(original.read_bytes()).hexdigest() + "\n", encoding="ascii")
        command = [sys.executable, "-B", str(TOOL), "--sha256-file", str(digest), str(original), COMMIT, VERSION]
        result = subprocess.run(command, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        new_sum = hashlib.sha256(b"another browser archive").hexdigest()
        new_pin = pin(downloads={"linux-x64": {"build": "2" * 16, "sha256": new_sum}})
        replacement = archive(
            self.folder.name,
            layers=[layer({PACKAGE_JSON: package(), PIN: json.dumps(new_pin).encode(), DATABASE_PATH: DATABASE})],
            config_labels=labels(**{"com.xrio.browser-archive.sha256": new_sum}),
        )
        self.assertEqual(replacement, original)
        check_archive.check(replacement, COMMIT, VERSION)
        result = subprocess.run(command, capture_output=True, text=True)
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn("does not match the SHA-256 recorded in the package release", result.stderr)

    def test_refuses_another_commit_or_none(self):
        self.refused(archive(self.folder.name), f"not {'f' * 40}", commit="f" * 40)
        self.refused(
            archive(self.folder.name, config_labels=labels(**{"org.opencontainers.image.revision": None})),
            "built from no commit it names",
        )

    def test_refuses_a_commit_not_given_whole(self):
        self.refused(archive(self.folder.name), "is not a commit's full name", commit=COMMIT[:12])

    def test_refuses_a_label_without_a_sum(self):
        for label in (
            "com.xrio.package.sha256",
            "com.xrio.browser-archive.sha256",
            "com.xrio.location-database.sha256",
            "com.xrio.location-database-download.sha256",
        ):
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
        for downloads, reason in (
            ({"linux-x64": {"build": "38b61130221b22b7", "sha256": other}}, f"pins the browser archive {other} for linux-x64"),
            ({"linux-x64": {"build": "38b61130221b22b7"}}, "pins the browser archive none for linux-x64"),
            ({"darwin-arm64": {"build": "38b61130221b22b7", "sha256": BROWSER_SUM}}, "names no build of its download for linux-x64"),
        ):
            with self.subTest(reason=reason):
                layers = release_layers()
                layers[1] = layer({PACKAGE_JSON: package(), PIN: json.dumps(pin(downloads=downloads)).encode()})
                self.refused(archive(self.folder.name, layers), reason)

    def test_refuses_a_pin_of_another_database_download_or_none(self):
        other = hashlib.sha256(b"another database").hexdigest()
        # The unpacked file's sum is not the download's, which the pin names.
        for database, named in (
            ({"sha256": other, "size": 1, "buildEpoch": 1}, other),
            ({"sha256": DATABASE_SUM, "size": len(DATABASE), "buildEpoch": 1}, DATABASE_SUM),
            (None, "none"),
        ):
            with self.subTest(named=named):
                layers = release_layers()
                layers[1] = layer({PACKAGE_JSON: package(), PIN: json.dumps(pin(locationDatabase=database)).encode()})
                self.refused(archive(self.folder.name, layers), f"pins the location database download {named}")

    def test_refuses_a_pin_that_does_not_name_the_build(self):
        build = {"build": "38b61130221b22b7", "sha256": BROWSER_SUM}
        for given, reason in (
            (pin(version=None), "names no version"),
            (pin(version=""), "names no version"),
            (pin(version=146), "names no version"),
            (pin(downloads={"linux-x64": {"sha256": BROWSER_SUM}}), "names no build of its download for linux-x64"),
            (pin(downloads={"linux-x64": {**build, "build": ""}}), "names no build of its download for linux-x64"),
            ([pin()], "is not an object"),
        ):
            with self.subTest(given=given):
                layers = release_layers()
                layers[1] = layer({PACKAGE_JSON: package(), PIN: json.dumps(given).encode()})
                self.refused(archive(self.folder.name, layers), reason)

    def test_refuses_a_database_whose_bytes_are_not_the_ones_the_labels_name(self):
        layers = release_layers()
        layers[2] = layer({DATABASE_PATH: DATABASE[:-1] + b"!"})
        self.refused(archive(self.folder.name, layers), "the image's location database has the SHA-256")

    def test_nightly_image_matches_the_nightly_pin(self):
        version = "0.1.1-next.20261208"
        nightly_pin = pin(channel="next")
        layers = release_layers()
        layers[1] = layer({PACKAGE_JSON: package(version=version), PIN: json.dumps(nightly_pin).encode()})
        path = archive(self.folder.name, layers, config_labels=labels(version=version))
        release_list = Path(self.folder.name) / "release-list.json"
        release_list.write_text(json.dumps({"builds": [nightly_pin]}), encoding="utf-8")
        check_archive.check(path, COMMIT, version, release_list=release_list)
        release_list.write_text(json.dumps({"builds": [pin()]}), encoding="utf-8")
        with self.assertRaisesRegex(check_archive.Refused, "pins a different build"):
            check_archive.check(path, COMMIT, version, release_list=release_list)
        layers[1] = layer({PACKAGE_JSON: package(version=version), PIN: json.dumps(pin()).encode()})
        path = archive(self.folder.name, layers, config_labels=labels(version=version))
        self.refused(path, "requires a nightly browser pin", version=version)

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

    def test_a_later_layer_that_puts_no_folder_above_a_file_removes_it(self):
        package_folder = "opt/xrio/lib/node_modules/xrio-dev"
        # A link in place of the package's folder hides what lower layers hold in it.
        layers = release_layers() + [layer({package_folder: ("link", "/tmp/elsewhere")})]
        self.refused(archive(self.folder.name, layers), "holds no /" + PACKAGE_JSON)
        # And so does a file in place of a folder higher up.
        layers = release_layers() + [layer({"opt/xrio/lib": b"a file"})]
        self.refused(archive(self.folder.name, layers), "holds no /" + PACKAGE_JSON)
        # A file a later layer puts under that link is refused, not read.
        layers = release_layers() + [
            layer({package_folder: ("link", "/tmp/elsewhere")}),
            layer({PACKAGE_JSON: package(), PIN: json.dumps(pin()).encode()}),
        ]
        self.refused(archive(self.folder.name, layers), f"/{package_folder}, above /{PACKAGE_JSON}, is not a folder")
        # A folder put back with its files passes.
        layers = release_layers() + [
            layer({package_folder: ("link", "/tmp/elsewhere")}),
            layer({package_folder: ("folder",), PACKAGE_JSON: package(), PIN: json.dumps(pin()).encode()}),
        ]
        check_archive.check(str(archive(self.folder.name, layers)), COMMIT, VERSION)
        # A whiteout of the link leaves a later layer's files readable.
        layers = release_layers() + [
            layer({package_folder: ("link", "/tmp/elsewhere")}),
            layer({"opt/xrio/lib/node_modules/.wh.xrio-dev": b"", PACKAGE_JSON: package(), PIN: json.dumps(pin()).encode()}),
        ]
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
