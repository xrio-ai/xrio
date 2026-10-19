#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Lists a Linux font set's files for browser/fonts/sources.txt.

    python3 -I browser/tools/linux-font-set.py browser/fonts/<set>.packages CACHE_DIR

A font set is what a distribution's default installation gives fontconfig:
its font packages' fonts, and the fontconfig configuration its packages
enable in /etc/fonts/conf.d. The .packages file names the set, the archive
its packages come from (ubuntu, the default, or debian), each package with
its version and, unless it is "all", its architecture, each conf.d entry
with the file it links to, each license text the packages' copyright files
point to instead of quoting it, and each file from upstream that no package
holds, such as a font's license its package's copyright file does not
repeat, with the path it goes to, its SHA-256 and its URL. The set is
installed under xrio_fonts/<set>/ as the distribution lays it out, and the
browser reads it with that directory as fontconfig's sysroot, so that the
configuration's own paths, such as the fonts it rejects by file name, still
hold:

    usr/share/fonts/...           each font file, a symlink as a copy, and
                                  each font file below a symlinked directory,
                                  as fontconfig finds it there
    etc/fonts/conf.d/<entry>      each enabled configuration file, as a copy
    usr/share/doc/<package>/copyright
                                  each package's license
    usr/share/common-licenses/... each license text a copyright file points
                                  to, which the set must list
    <path>                        each file from upstream, at its path
    etc/fonts/fonts.conf          the distribution's, written beside the
                                  .packages file as <set>.fonts.conf

The set's fonts.conf is the distribution's less every font directory but
/usr/share/fonts and every cache directory, with the comments that
introduced them: the user's and the machine's own fonts are not a default
installation's, and fontconfig must not write caches beside the browser. A
note at its top names its package and the lines it leaves out, and gives
fontconfig's copyright notice and license from the package's copyright file.
This writes it, and prints a sources.txt line for every file, with its
SHA-256 and its package's URL and path in the package, its upstream URL, or
file:<set>.fonts.conf. An Ubuntu package's URL is on Launchpad, and a Debian
package's on snapshot.debian.org, which keeps every file Debian published at
the address it first had there; a Debian package's download is checked
against the SHA-1 snapshot.debian.org gives, and removed if it differs, and
a file from upstream against the SHA-256 its line gives, the same way.
Downloads go to CACHE_DIR, under each one's host, and upstream files under
upstream/, by their SHA-256. Needs ar, zstd and network access.

A package's file under /usr/share/fonts is bundled by its suffix,
FONT_SUFFIXES. Any other file of a package there is not bundled: a bitmap
font, which the sets' rules reject, or a web font, which fontconfig would
find and which no set has yet. A license from upstream placed there is not
a font: fontconfig finds no face in it, so no Session's fonts change.
"""

import hashlib
import io
import json
import posixpath
import re
import subprocess
import sys
import tarfile
import urllib.parse
import urllib.request
from pathlib import Path

# The lines of the distribution's fonts.conf that the set's leaves out.
LEFT_OUT = (
    "<dir>/usr/local/share/fonts</dir>",
    '<dir prefix="xdg">fonts</dir>',
    "<dir>~/.fonts</dir>",
    "<cachedir>/var/cache/fontconfig</cachedir>",
    '<cachedir prefix="xdg">fontconfig</cachedir>',
    "<cachedir>~/.fontconfig</cachedir>",
)

# A comment of fontconfig's before a line it means to drop, which goes with
# the line.
FUTURE_REMOVAL = "<!-- the following element will be removed in the future -->"

# The set's fonts.conf's note, after its document type.
NOTE = """<!--
\tSPDX-License-Identifier: HPND-sell-variant
\t/etc/fonts/fonts.conf from {package} {version}, written by
\tbrowser/tools/linux-font-set.py less these lines, and the comments that
\tintroduced them, so that fontconfig reads no font directory but
\t/usr/share/fonts and writes no cache:
{lines}
\tfontconfig's copyright notice and license, from the package's
\tusr/share/doc/{package}/copyright:

{notice}
-->
"""

# The files the generator bundles as fonts.
FONT_SUFFIXES = (".ttf", ".ttc", ".otf", ".otc", ".t1", ".pfb", ".pfa")
LAUNCHPAD = "https://launchpad.net/ubuntu/+archive/primary/+files/"
SNAPSHOT = "https://snapshot.debian.org/"
# The archives a set's packages can come from, and Debian's archives on
# snapshot.debian.org that a Debian package may first have been published in.
ARCHIVES = ("ubuntu", "debian")
DEBIAN_ARCHIVES = ("debian", "debian-security")


def fail(message):
    sys.exit(f"linux-font-set.py: {message}")


def read_spec(path):
    name, archive, packages, conf, licenses, upstream = None, "ubuntu", [], [], [], []
    for number, line in enumerate(Path(path).read_text().splitlines(), 1):
        words = line.split("#", 1)[0].split()
        if not words:
            continue
        match words:
            case ["set", set_name]:
                name = set_name
            case ["archive", archive_name] if archive_name in ARCHIVES:
                archive = archive_name
            case ["package", package, version]:
                packages.append((package, version, "all"))
            case ["package", package, version, architecture]:
                packages.append((package, version, architecture))
            case ["conf", entry, target]:
                conf.append((entry, target))
            case ["license", license_path]:
                licenses.append(license_path)
            case ["upstream", installed, sha256, url] if (
                re.fullmatch(r"[0-9a-f]{64}", sha256) and url.startswith("https://")
                and not installed.startswith("/") and ".." not in installed.split("/")
            ):
                upstream.append((installed, sha256, url))
            case _:
                fail(f"{path}:{number}: cannot read '{line}'")
    if name is None or not packages:
        fail(f"{path} names no set or no package")
    return name, archive, packages, conf, licenses, upstream


def fetch_upstream(url, sha256, cache):
    """A file from upstream in CACHE_DIR, by its SHA-256, which it must have."""
    target = download(url, Path(cache) / "upstream" / sha256)
    return checked(target, "sha256", sha256, url, "the SHA-256 the set gives")


def package_url(package, version, architecture):
    # Launchpad's file names leave out a version's epoch.
    return f"{LAUNCHPAD}{package}_{version.split(':', 1)[-1]}_{architecture}.deb"


def debian_binfiles(package, version):
    """snapshot.debian.org's answer for a package's version: its files, each
    with every archive and day it was first published in."""
    quoted = "/".join(urllib.parse.quote(part, safe="") for part in (package, version))
    with urllib.request.urlopen(f"{SNAPSHOT}mr/binary/{quoted}/binfiles?fileinfo=1", timeout=60) as response:
        return json.load(response)


def snapshot_file(binfiles, package, version, architecture):
    """The URL and SHA-1 of a Debian package's file of an architecture, as
    first published in Debian's own archives, from debian_binfiles' answer."""
    hashes = [entry["hash"] for entry in binfiles["result"] if entry["architecture"] == architecture]
    if len(hashes) != 1:
        fail(f"snapshot.debian.org has {len(hashes)} files of {package} {version} for {architecture}")
    published = [entry for entry in binfiles["fileinfo"][hashes[0]] if entry["archive_name"] in DEBIAN_ARCHIVES]
    if not published:
        fail(f"snapshot.debian.org has {package} {version} in none of Debian's archives")
    first = min(published, key=lambda entry: (entry["first_seen"], entry["archive_name"]))
    return (f"{SNAPSHOT}archive/{first['archive_name']}/{first['first_seen']}{first['path']}/{first['name']}",
            hashes[0])


def download(url, target):
    """Downloads url to target, unless an earlier run did."""
    if not target.exists():
        target.parent.mkdir(parents=True, exist_ok=True)
        part = target.with_suffix(".part")
        with urllib.request.urlopen(url, timeout=60) as response:
            part.write_bytes(response.read())
        part.rename(target)
    return target


def package_download(url, cache):
    # By host: Ubuntu and Debian publish different files under one name.
    return download(url, Path(cache) / urllib.parse.urlsplit(url).netloc / url.rsplit("/", 1)[1])


def checked(path, algorithm, digest, url, which):
    """A download that must have the digest given, removed if it does not, so
    that the next run downloads it again rather than failing on it."""
    if hashlib.new(algorithm, path.read_bytes()).hexdigest() != digest:
        path.unlink()
        fail(f"{url} does not have {which}; its download is removed")
    return path


def package_tree(deb):
    """The package's data, as a tar archive held in memory."""
    members = subprocess.run(["ar", "t", deb], check=True, capture_output=True, text=True).stdout.split()
    data = next((m for m in members if m.startswith("data.tar")), None)
    if data is None:
        fail(f"{deb} has no data archive")
    raw = subprocess.run(["ar", "p", deb, data], check=True, capture_output=True).stdout
    if data.endswith(".zst"):
        raw = subprocess.run(["zstd", "-dc"], input=raw, check=True, capture_output=True).stdout
    return tarfile.open(fileobj=io.BytesIO(raw))


def link_target(link, member):
    """The absolute path a symlink in a package points to."""
    target = member.linkname
    joined = target if target.startswith("/") else posixpath.join(posixpath.dirname(link), target)
    return posixpath.normpath(posixpath.join("/", joined.removeprefix(".")))


def fetch(archive, package, version, architecture, cache, binfiles=None):
    """A package's URL and its download in CACHE_DIR. A Debian package's
    comes from snapshot.debian.org, whose answer binfiles gives (looked up
    when not given), and must have the SHA-1 it names."""
    if archive != "debian":
        url = package_url(package, version, architecture)
        return url, package_download(url, cache)
    if binfiles is None:
        binfiles = debian_binfiles(package, version)
    url, sha1 = snapshot_file(binfiles, package, version, architecture)
    return url, checked(package_download(url, cache), "sha1", sha1, url, "the SHA-1 snapshot.debian.org gives")


def resolve(trees, path, depth=0):
    """The package and regular file a path names, following symlinks, which
    may lead into another package of the set, or None."""
    if depth > 16:
        fail(f"a symlink loop at {path}")
    # A symlinked directory on the way, as Debian makes of a package's doc.
    parts = path.removeprefix("./").split("/")
    for end in range(1, len(parts) + 1):
        prefix = "./" + "/".join(parts[:end])
        for url, tree in trees:
            try:
                member = tree.getmember(prefix)
            except KeyError:
                continue
            if member.issym():
                rest = "/".join(parts[end:])
                normal = posixpath.normpath(posixpath.join(link_target(prefix, member), rest))
                return resolve(trees, "." + normal, depth + 1)
            if end == len(parts) and member.isfile():
                return url, tree, member
    return None


def fonts_below(trees, link, member):
    """The font files below a symlinked directory under /usr/share/fonts,
    where fontconfig finds them: each one's path below the link, and its
    path in its package."""
    prefix = "." + link_target(link, member) + "/"
    below = {}
    for _, tree in trees:
        for name in tree.getnames():
            if name.startswith(prefix) and name.endswith(FONT_SUFFIXES):
                below[link + "/" + name.removeprefix(prefix)] = name
    return sorted(below.items())


def license_notice(copyright_text):
    """fontconfig's notice in its package's copyright file, from its
    copyright line to the end, indented for the note."""
    lines = copyright_text.splitlines()
    start = next((i for i, line in enumerate(lines) if re.match(r"Copyright (©|\(c\)) ", line)), None)
    if start is None:
        fail("the copyright file of fonts.conf's package has no copyright line")
    notice = "\n".join(lines[start:]).strip()
    # An XML comment may not hold two hyphens in a row.
    if "--" in notice:
        fail("the copyright notice of fonts.conf's package cannot go in an XML comment")
    return "\n".join(f"\t{line}" if line else "" for line in notice.splitlines())


def set_fonts_conf(text, package, version, notice):
    """The set's fonts.conf, from the distribution's."""
    kept, left_out = [], 0
    for line in text.splitlines(keepends=True):
        if line.strip() in LEFT_OUT:
            left_out += 1
            if kept and kept[-1].strip() == FUTURE_REMOVAL:
                kept.pop()
            continue
        kept.append(line)
    if left_out != len(LEFT_OUT):
        fail(f"the distribution's fonts.conf has {left_out} of the {len(LEFT_OUT)} lines the set leaves out")
    doctype = next((i for i, line in enumerate(kept) if line.startswith("<!DOCTYPE")), None)
    if doctype is None:
        fail("the distribution's fonts.conf has no document type")
    lines = "".join(f"\t\t{line}\n" for line in LEFT_OUT)
    kept.insert(doctype + 1, NOTE.format(package=package, version=version, lines=lines.rstrip("\n"),
                                         notice=notice))
    return "".join(kept)


def main():
    if len(sys.argv) != 3:
        fail("usage: linux-font-set.py SET.packages CACHE_DIR")
    name, archive, packages, conf, licenses, upstream = read_spec(sys.argv[1])
    trees, lines = {}, {}

    def add(installed, url, tree, member):
        data = tree.extractfile(member).read()
        lines[installed] = f"{name}/{installed} {hashlib.sha256(data).hexdigest()} {url} {member.name}"

    for package, version, architecture in packages:
        url, deb = fetch(archive, package, version, architecture, sys.argv[2])
        trees[package] = (url, package_tree(deb))
    every = list(trees.values())

    def found(path, what):
        target = resolve(every, path)
        if target is None:
            fail(f"{what}: no package of the set holds {path}")
        return target

    pointed_to = set()
    for package, (url, tree) in trees.items():
        for member in tree.getmembers():
            path = member.name
            if path.startswith("./usr/share/fonts/") and path.endswith(FONT_SUFFIXES):
                add(path.removeprefix("./"), *found(path, package))
            elif path.startswith("./usr/share/fonts/") and member.issym():
                # A directory of fonts kept elsewhere, as Mint's fonts-mathjax
                # links one.
                for installed, inside in fonts_below(every, path, member):
                    add(installed.removeprefix("./"), *found(inside, package))
        copyright_file = f"./usr/share/doc/{package}/copyright"
        target = found(copyright_file, package)
        add(copyright_file.removeprefix("./"), *target)
        # A license text the file points to, as Debian's copyright files do
        # for the GPL and Apache-2.0, must be in the set beside it.
        text = target[1].extractfile(target[2]).read().decode(errors="replace")
        for pointed in sorted(set(re.findall(r"/usr/share/common-licenses/[A-Za-z0-9.+-]*[A-Za-z0-9+]", text))):
            if pointed not in licenses:
                fail(f"{package}'s copyright file points to {pointed}, which the set does not list")
            pointed_to.add(pointed)
    # The set lists no license text that no copyright file points to.
    for license_path in licenses:
        if license_path not in pointed_to:
            fail(f"the set lists {license_path}, which no package's copyright file points to")
        add(license_path.removeprefix("/"), *found("." + license_path, f"license {license_path}"))

    for entry, target in conf:
        add(f"etc/fonts/conf.d/{entry}", *found("." + target, f"conf.d/{entry}"))

    for installed, sha256, url in upstream:
        if installed in lines or installed == "etc/fonts/fonts.conf":
            fail(f"upstream {installed}: the set already has a file there")
        fetch_upstream(url, sha256, sys.argv[2])
        lines[installed] = f"{name}/{installed} {sha256} {url}"

    url, tree, member = found("./etc/fonts/fonts.conf", "fonts.conf")
    package, version = next((p, v) for p, v, _ in packages if trees[p][0] == url)
    _, copyright_tree, copyright_member = found(f"./usr/share/doc/{package}/copyright", package)
    notice = license_notice(copyright_tree.extractfile(copyright_member).read().decode())
    fonts_conf = set_fonts_conf(tree.extractfile(member).read().decode(), package, version, notice).encode()
    local = Path(sys.argv[1]).with_suffix(".fonts.conf")
    local.write_bytes(fonts_conf)
    lines["etc/fonts/fonts.conf"] = (
        f"{name}/etc/fonts/fonts.conf {hashlib.sha256(fonts_conf).hexdigest()} file:{local.name}"
    )

    for installed in sorted(lines):
        print(lines[installed])


if __name__ == "__main__":
    main()
