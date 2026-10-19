# SPDX-License-Identifier: AGPL-3.0-only
"""Check linux-font-set.py on a set of two tiny packages, and its spec reader
on generated specs."""

import hashlib
import importlib.util
import io
import lzma
import random
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path

TOOL = Path(__file__).resolve().parent / "linux-font-set.py"
_spec = importlib.util.spec_from_file_location("linux_font_set", TOOL)
generator = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(generator)

DISTRIBUTION_FONTS_CONF = """<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">
<fontconfig>
\t<dir>/usr/share/fonts</dir>
\t<dir>/usr/local/share/fonts</dir>
\t<dir prefix="xdg">fonts</dir>
\t<!-- the following element will be removed in the future -->
\t<dir>~/.fonts</dir>
\t<include ignore_missing="yes">conf.d</include>
\t<cachedir>/var/cache/fontconfig</cachedir>
\t<cachedir prefix="xdg">fontconfig</cachedir>
\t<!-- the following element will be removed in the future -->
\t<cachedir>~/.fontconfig</cachedir>
</fontconfig>
"""

SET_FONTS_CONF = """<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">
<!--
\tSPDX-License-Identifier: HPND-sell-variant
\t/etc/fonts/fonts.conf from fonts-b 1:2.0-1, written by
\tbrowser/tools/linux-font-set.py less these lines, and the comments that
\tintroduced them, so that fontconfig reads no font directory but
\t/usr/share/fonts and writes no cache:
\t\t<dir>/usr/local/share/fonts</dir>
\t\t<dir prefix="xdg">fonts</dir>
\t\t<dir>~/.fonts</dir>
\t\t<cachedir>/var/cache/fontconfig</cachedir>
\t\t<cachedir prefix="xdg">fontconfig</cachedir>
\t\t<cachedir>~/.fontconfig</cachedir>
\tfontconfig's copyright notice and license, from the package's
\tusr/share/doc/fonts-b/copyright:

\tCopyright © 2026 A Fixture

\tPermission is granted. The GPL's text is in /usr/share/common-licenses/GPL-2'.
-->
<fontconfig>
\t<dir>/usr/share/fonts</dir>
\t<include ignore_missing="yes">conf.d</include>
</fontconfig>
"""


def write_deb(path, members, compression):
    """A Debian package whose data holds each member: a path and its bytes,
    or a path and the target of its symlink."""
    data = io.BytesIO()
    with tarfile.open(fileobj=data, mode="w") as tar:
        for name, content in members.items():
            info = tarfile.TarInfo("./" + name)
            if isinstance(content, str):
                info.type = tarfile.SYMTYPE
                info.linkname = content
                tar.addfile(info)
            else:
                info.size = len(content)
                tar.addfile(info, io.BytesIO(content))
    raw = data.getvalue()
    if compression == "zst":
        raw = subprocess.run(["zstd", "-q", "-c"], input=raw, check=True, capture_output=True).stdout
    else:
        raw = lzma.compress(raw, format=lzma.FORMAT_XZ)
    with tempfile.TemporaryDirectory() as parts:
        Path(parts, "debian-binary").write_text("2.0\n")
        Path(parts, f"data.tar.{compression}").write_bytes(raw)
        subprocess.run(["ar", "rc", str(path), "debian-binary", f"data.tar.{compression}"], cwd=parts, check=True)


def sha256(data):
    return hashlib.sha256(data).hexdigest()


class GeneratorTest(unittest.TestCase):
    def test_lists_a_set_whose_files_link_across_its_packages(self):
        a_font, b_font, c_font = b"font a\n", b"font b\n", b"font c\n"
        copyright_a = ("Packaged by a fixture.\n\nCopyright © 2026 A Fixture\n\n"
                       "Permission is granted. The GPL's text is in /usr/share/common-licenses/GPL-2'.\n").encode()
        conf_b, gpl = b"<fontconfig/>\n", b"GNU GENERAL PUBLIC LICENSE\n"
        # fonts-b compresses its data with zstd, as Ubuntu's packages do,
        # where zstd is installed, as on the build host.
        b_compression = "zst" if shutil.which("zstd") else "xz"
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            cache = root / "cache"
            # The generator keeps each download under its host.
            (cache / "launchpad.net").mkdir(parents=True)
            write_deb(cache / "launchpad.net" / "fonts-a_1.0_all.deb", {
                "usr/share/fonts/truetype/a/A.ttf": a_font,
                "usr/share/fonts/truetype/a/A.afm": b"metrics, not a font\n",
                "usr/share/fonts/truetype/a/B.ttf": "/usr/share/fonts-b/B.ttf",
                # A directory of fonts kept elsewhere, and one of no fonts.
                "usr/share/fonts/opentype/c": "../../javascript/c/otf",
                "usr/share/javascript/c/otf/C.otf": c_font,
                "usr/share/javascript/c/otf/C.woff": b"a web font, which the generator does not bundle\n",
                "usr/share/fonts/cmap/d": "../../poppler/d",
                "usr/share/doc/fonts-a/copyright": copyright_a,
            }, "xz")
            # Launchpad's file name leaves out the version's epoch.
            write_deb(cache / "launchpad.net" / "fonts-b_2.0-1_amd64.deb", {
                "usr/share/fonts-b/B.ttf": b_font,
                "usr/share/doc/fonts-b": "fonts-a",
                "etc/fonts/fonts.conf": DISTRIBUTION_FONTS_CONF.encode(),
                "etc/fonts/conf.avail/10-b.conf": conf_b,
                "usr/share/common-licenses/GPL-2": gpl,
                "usr/share/common-licenses/Apache-2.0": b"Apache License\n",
            }, b_compression)
            spec = root / "fixture.packages"
            text = ("# A fixture.\nset fixture\n\npackage fonts-a 1.0\n"
                    "package fonts-b 1:2.0-1 amd64  # with an epoch\n"
                    "conf 10-b.conf /etc/fonts/conf.avail/10-b.conf\n")
            # Without the license text fonts-a's copyright file points to.
            spec.write_text(text)
            result = subprocess.run([sys.executable, "-I", str(TOOL), str(spec), str(cache)],
                                    capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("fonts-a's copyright file points to /usr/share/common-licenses/GPL-2, "
                          "which the set does not list", result.stderr)
            # A license from upstream, which the cache already holds by its
            # SHA-256, so that the test needs no network.
            upstream_license = b"an upstream license\n"
            (cache / "upstream").mkdir()
            (cache / "upstream" / sha256(upstream_license)).write_bytes(upstream_license)
            upstream_url = "https://example.com/fonts/LICENSE"
            text += f"upstream usr/share/fonts/truetype/a/A-LICENSE {sha256(upstream_license)} {upstream_url}\n"
            spec.write_text(text + "license /usr/share/common-licenses/GPL-2\n")
            result = subprocess.run([sys.executable, "-I", str(TOOL), str(spec), str(cache)],
                                    capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual((root / "fixture.fonts.conf").read_text(), SET_FONTS_CONF)
            a = generator.LAUNCHPAD + "fonts-a_1.0_all.deb"
            b = generator.LAUNCHPAD + "fonts-b_2.0-1_amd64.deb"
            self.assertEqual(result.stdout.splitlines(), [
                f"fixture/etc/fonts/conf.d/10-b.conf {sha256(conf_b)} {b} ./etc/fonts/conf.avail/10-b.conf",
                f"fixture/etc/fonts/fonts.conf {sha256(SET_FONTS_CONF.encode())} file:fixture.fonts.conf",
                f"fixture/usr/share/common-licenses/GPL-2 {sha256(gpl)} {b} ./usr/share/common-licenses/GPL-2",
                f"fixture/usr/share/doc/fonts-a/copyright {sha256(copyright_a)} {a} ./usr/share/doc/fonts-a/copyright",
                f"fixture/usr/share/doc/fonts-b/copyright {sha256(copyright_a)} {a} ./usr/share/doc/fonts-a/copyright",
                f"fixture/usr/share/fonts/opentype/c/C.otf {sha256(c_font)} {a} ./usr/share/javascript/c/otf/C.otf",
                f"fixture/usr/share/fonts/truetype/a/A-LICENSE {sha256(upstream_license)} {upstream_url}",
                f"fixture/usr/share/fonts/truetype/a/A.ttf {sha256(a_font)} {a} ./usr/share/fonts/truetype/a/A.ttf",
                f"fixture/usr/share/fonts/truetype/a/B.ttf {sha256(b_font)} {b} ./usr/share/fonts-b/B.ttf",
            ])
            # A license text no copyright file points to.
            spec.write_text(text + "license /usr/share/common-licenses/GPL-2\n"
                            "license /usr/share/common-licenses/Apache-2.0\n")
            result = subprocess.run([sys.executable, "-I", str(TOOL), str(spec), str(cache)],
                                    capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("the set lists /usr/share/common-licenses/Apache-2.0, "
                          "which no package's copyright file points to", result.stderr)
            # A file from upstream goes where the set has no file of its own.
            for taken in ("usr/share/fonts/truetype/a/A.ttf", "etc/fonts/fonts.conf",
                          "usr/share/fonts/truetype/a/A-LICENSE"):
                spec.write_text(text + f"upstream {taken} {sha256(upstream_license)} {upstream_url}\n"
                                "license /usr/share/common-licenses/GPL-2\n")
                result = subprocess.run([sys.executable, "-I", str(TOOL), str(spec), str(cache)],
                                        capture_output=True, text=True)
                with self.subTest(path=taken):
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn(f"upstream {taken}: the set already has a file there", result.stderr)

    def test_refuses_and_removes_an_upstream_file_with_another_sha256(self):
        with tempfile.TemporaryDirectory() as directory:
            cache = Path(directory)
            listed = sha256(b"the bytes the set gives\n")
            (cache / "upstream").mkdir()
            (cache / "upstream" / listed).write_bytes(b"other bytes\n")
            with self.assertRaises(SystemExit) as raised:
                generator.fetch_upstream("https://example.com/LICENSE", listed, cache)
            self.assertIn("does not have the SHA-256 the set gives; its download is removed", str(raised.exception))
            self.assertFalse((cache / "upstream" / listed).exists())

    def test_refuses_a_fonts_conf_without_every_line_it_leaves_out(self):
        for line in generator.LEFT_OUT:
            text = DISTRIBUTION_FONTS_CONF.replace(f"\t{line}\n", "")
            with self.subTest(line=line), self.assertRaises(SystemExit):
                generator.set_fonts_conf(text, "fonts-b", "1:2.0-1", "\tCopyright © 2026 A Fixture")

    def test_refuses_a_notice_it_cannot_put_in_the_note(self):
        for text in ("No copyright line.\n", "Copyright © 2026 A Fixture\n-- a signature\n"):
            with self.subTest(text=text), self.assertRaises(SystemExit):
                generator.license_notice(text)


def published(archive, first_seen, name):
    return {"archive_name": archive, "first_seen": first_seen, "path": "/pool/main/f/fonts-c", "name": name}


class SnapshotTest(unittest.TestCase):
    """snapshot_file over answers shaped as snapshot.debian.org gives them."""

    # fonts-c's file for all architectures, published in Debian's ports
    # archive first, then in Debian's own and later its security archive,
    # and another file for amd64.
    BINFILES = {
        "result": [{"architecture": "all", "hash": "a" * 40}, {"architecture": "amd64", "hash": "b" * 40}],
        "fileinfo": {
            "a" * 40: [
                published("debian-security", "20260301T000000Z", "fonts-c_1:2.0-1_all.deb"),
                published("debian-ports", "20250101T000000Z", "fonts-c_2.0-1_all.deb"),
                published("debian", "20250218T084307Z", "fonts-c_2.0-1_all.deb"),
            ],
            "b" * 40: [published("debian", "20250219T000000Z", "fonts-c_2.0-1_amd64.deb")],
        },
    }

    def test_takes_the_file_where_debian_first_published_it(self):
        self.assertEqual(generator.snapshot_file(self.BINFILES, "fonts-c", "1:2.0-1", "all"), (
            "https://snapshot.debian.org/archive/debian/20250218T084307Z/pool/main/f/fonts-c/fonts-c_2.0-1_all.deb",
            "a" * 40,
        ))
        self.assertEqual(generator.snapshot_file(self.BINFILES, "fonts-c", "1:2.0-1", "amd64")[1], "b" * 40)

    def test_fetches_a_package_with_the_sha1_snapshot_gives(self):
        with tempfile.TemporaryDirectory() as directory:
            cache = Path(directory)
            (cache / "snapshot.debian.org").mkdir()
            deb = cache / "snapshot.debian.org" / "fonts-c_2.0-1_all.deb"
            deb.write_bytes(b"a package\n")
            binfiles = {"result": [{"architecture": "all", "hash": hashlib.sha1(b"a package\n").hexdigest()}],
                        "fileinfo": {hashlib.sha1(b"a package\n").hexdigest(): [
                            published("debian", "20250218T084307Z", "fonts-c_2.0-1_all.deb")]}}
            url, path = generator.fetch("debian", "fonts-c", "1:2.0-1", "all", directory, binfiles)
            self.assertEqual(url, "https://snapshot.debian.org/archive/debian/20250218T084307Z"
                                  "/pool/main/f/fonts-c/fonts-c_2.0-1_all.deb")
            self.assertEqual(path, deb)
            # A download that differs is refused and removed, so the next run downloads it again.
            deb.write_bytes(b"another package\n")
            with self.assertRaises(SystemExit):
                generator.fetch("debian", "fonts-c", "1:2.0-1", "all", directory, binfiles)
            self.assertFalse(deb.exists())

    def test_refuses_a_file_it_cannot_name(self):
        ports_only = {"result": [{"architecture": "all", "hash": "c" * 40}],
                      "fileinfo": {"c" * 40: [published("debian-ports", "20250101T000000Z", "fonts-c_2.0-1_all.deb")]}}
        twice = {"result": [{"architecture": "all", "hash": "a" * 40}, {"architecture": "all", "hash": "b" * 40}],
                 "fileinfo": self.BINFILES["fileinfo"]}
        for binfiles, architecture in ((self.BINFILES, "arm64"), (ports_only, "all"), (twice, "all")):
            with self.subTest(binfiles=binfiles, architecture=architecture), self.assertRaises(SystemExit):
                generator.snapshot_file(binfiles, "fonts-c", "1:2.0-1", architecture)


WORD = "abcdefghijklmnopqrstuvwxyz0123456789.+-:~_"


def word(rng):
    return "".join(rng.choice(WORD) for _ in range(rng.randint(1, 12)))


class SpecTest(unittest.TestCase):
    """read_spec over generated specs: it reads back every valid one, with
    comments and blank lines anywhere, and refuses any line it cannot read."""

    def read(self, text):
        with tempfile.NamedTemporaryFile("w", suffix=".packages") as spec:
            spec.write(text)
            spec.flush()
            return generator.read_spec(spec.name)

    def test_reads_back_every_valid_spec(self):
        rng = random.Random(376)
        for _ in range(300):
            name = word(rng)
            entries = [("set", name)]
            archive = "ubuntu"
            if rng.random() < 0.5:
                archive = rng.choice(generator.ARCHIVES)
                entries.append(("archive", archive))
            entries += [("package", (word(rng), word(rng), rng.choice(["all", word(rng)])))
                        for _ in range(rng.randint(1, 5))]
            entries += [("conf", (word(rng), "/" + word(rng))) for _ in range(rng.randint(0, 4))]
            entries += [("license", "/" + word(rng)) for _ in range(rng.randint(0, 3))]
            entries += [("upstream", (word(rng) + "/" + word(rng), hashlib.sha256(word(rng).encode()).hexdigest(),
                                      "https://" + word(rng))) for _ in range(rng.randint(0, 2))]
            # In any order, which the reader keeps for each kind.
            rng.shuffle(entries)
            text = []
            for kind, value in entries:
                if kind == "set":
                    line = f"set {value}"
                elif kind == "archive":
                    line = f"archive {value}"
                elif kind == "conf":
                    line = "conf {} {}".format(*value)
                elif kind == "license":
                    line = f"license {value}"
                elif kind == "upstream":
                    line = "upstream {} {} {}".format(*value)
                elif value[2] == "all" and rng.random() < 0.5:
                    line = "package {} {}".format(*value[:2])
                else:
                    line = "package {} {} {}".format(*value)
                if rng.random() < 0.3:
                    text.append(rng.choice(["", "# " + word(rng), "   "]))
                text.append(line + (f"  # {word(rng)}" if rng.random() < 0.3 else ""))
            packages = [value for kind, value in entries if kind == "package"]
            conf = [value for kind, value in entries if kind == "conf"]
            licenses = [value for kind, value in entries if kind == "license"]
            upstream = [value for kind, value in entries if kind == "upstream"]
            with self.subTest(text=text):
                self.assertEqual(self.read("\n".join(text) + "\n"),
                                 (name, archive, packages, conf, licenses, upstream))

    def test_refuses_every_line_it_cannot_read(self):
        rng = random.Random(620)
        valid = "set fixture\npackage fonts-a 1.0\n"
        for _ in range(300):
            keyword = rng.choice(["set", "archive", "package", "conf", "license", "upstream", word(rng)])
            counts = {"set": {1}, "package": {2, 3}, "conf": {2}, "license": {1}, "upstream": {3}}.get(keyword, set())
            count = rng.choice([n for n in range(5) if n not in counts])
            # An archive is refused with any word but an archive's name.
            words = [word(rng) for _ in range(count)]
            if keyword == "archive" and words in ([archive] for archive in generator.ARCHIVES):
                words.append(word(rng))
            line = " ".join([keyword] + words)
            with self.subTest(line=line), self.assertRaises(SystemExit):
                self.read(valid + line + "\n")

    def test_refuses_an_upstream_file_it_cannot_place_or_check(self):
        valid = "set fixture\npackage fonts-a 1.0\n"
        digest = "ab" * 32
        for line in (f"upstream /etc/LICENSE {digest} https://example.com/LICENSE",
                     f"upstream usr/../LICENSE {digest} https://example.com/LICENSE",
                     "upstream usr/LICENSE 0123 https://example.com/LICENSE",
                     f"upstream usr/LICENSE {digest.upper()} https://example.com/LICENSE",
                     f"upstream usr/LICENSE {digest} http://example.com/LICENSE"):
            with self.subTest(line=line), self.assertRaises(SystemExit):
                self.read(valid + line + "\n")

    def test_refuses_a_spec_without_a_set_or_a_package(self):
        for text in ("package fonts-a 1.0\n", "set fixture\n", "# nothing\n"):
            with self.subTest(text=text), self.assertRaises(SystemExit):
                self.read(text)


if __name__ == "__main__":
    unittest.main()
