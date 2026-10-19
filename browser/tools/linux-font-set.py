#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Lists a Linux font set's files for browser/fonts/sources.txt.

    python3 -I browser/tools/linux-font-set.py browser/fonts/<set>.packages CACHE_DIR

A font set is what a distribution's default installation gives fontconfig:
its font packages' fonts, and the fontconfig configuration its packages
enable in /etc/fonts/conf.d. The .packages file names the set, each package
with its version and, unless it is "all", its architecture, each conf.d
entry with the file it links to, and each license text the packages'
copyright files point to instead of quoting it. The set is installed under
xrio_fonts/<set>/ as the distribution lays it out, and the browser reads it
with that directory as fontconfig's sysroot, so that the configuration's
own paths, such as the fonts it rejects by file name, still hold:

    usr/share/fonts/...           each font file, a symlink as a copy
    etc/fonts/conf.d/<entry>      each enabled configuration file, as a copy
    usr/share/doc/<package>/copyright
                                  each package's license
    usr/share/common-licenses/... each license text a copyright file points
                                  to, which the set must list
    etc/fonts/fonts.conf          the distribution's, written beside the
                                  .packages file as <set>.fonts.conf

The set's fonts.conf is the distribution's less every font directory but
/usr/share/fonts and every cache directory, with the comments that
introduced them: the user's and the machine's own fonts are not a default
installation's, and fontconfig must not write caches beside the browser. A
note at its top names its package and the lines it leaves out, and gives
fontconfig's copyright notice and license from the package's copyright file.
This writes it, and prints a sources.txt line for every file, with
its SHA-256 and its package's URL on Launchpad and path in the package, or
file:<set>.fonts.conf. Downloads go to CACHE_DIR. Needs ar, zstd and network
access.
"""

import hashlib
import io
import posixpath
import re
import subprocess
import sys
import tarfile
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

# What fontconfig scans as fonts; it skips metrics and other files.
FONT_SUFFIXES = (".ttf", ".ttc", ".otf", ".otc", ".t1", ".pfb", ".pfa")
LAUNCHPAD = "https://launchpad.net/ubuntu/+archive/primary/+files/"


def fail(message):
    sys.exit(f"linux-font-set.py: {message}")


def read_spec(path):
    name, packages, conf, licenses = None, [], [], []
    for number, line in enumerate(Path(path).read_text().splitlines(), 1):
        words = line.split("#", 1)[0].split()
        if not words:
            continue
        match words:
            case ["set", set_name]:
                name = set_name
            case ["package", package, version]:
                packages.append((package, version, "all"))
            case ["package", package, version, architecture]:
                packages.append((package, version, architecture))
            case ["conf", entry, target]:
                conf.append((entry, target))
            case ["license", license_path]:
                licenses.append(license_path)
            case _:
                fail(f"{path}:{number}: cannot read '{line}'")
    if name is None or not packages:
        fail(f"{path} names no set or no package")
    return name, packages, conf, licenses


def package_url(package, version, architecture):
    # Launchpad's file names leave out a version's epoch.
    return f"{LAUNCHPAD}{package}_{version.split(':', 1)[-1]}_{architecture}.deb"


def download(url, cache):
    target = Path(cache) / url.rsplit("/", 1)[1]
    if not target.exists():
        part = target.with_suffix(".part")
        with urllib.request.urlopen(url, timeout=60) as response:
            part.write_bytes(response.read())
        part.rename(target)
    return target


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
                base = posixpath.dirname(prefix)
                target = member.linkname
                joined = target if target.startswith("/") else posixpath.join(base, target)
                rest = "/".join(parts[end:])
                normal = posixpath.normpath(posixpath.join("/", joined, rest))
                return resolve(trees, "." + normal, depth + 1)
            if end == len(parts) and member.isfile():
                return url, tree, member
    return None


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
    name, packages, conf, licenses = read_spec(sys.argv[1])
    trees, lines = {}, {}

    def add(installed, url, tree, member):
        data = tree.extractfile(member).read()
        lines[installed] = f"{name}/{installed} {hashlib.sha256(data).hexdigest()} {url} {member.name}"

    for package, version, architecture in packages:
        url = package_url(package, version, architecture)
        trees[package] = (url, package_tree(download(url, sys.argv[2])))
    every = list(trees.values())

    def found(path, what):
        target = resolve(every, path)
        if target is None:
            fail(f"{what}: no package of the set holds {path}")
        return target

    for package, (url, tree) in trees.items():
        for member in tree.getmembers():
            path = member.name
            if path.startswith("./usr/share/fonts/") and path.endswith(FONT_SUFFIXES):
                add(path.removeprefix("./"), *found(path, package))
        copyright_file = f"./usr/share/doc/{package}/copyright"
        target = found(copyright_file, package)
        add(copyright_file.removeprefix("./"), *target)
        # A license text the file points to, as Debian's copyright files do
        # for the GPL and Apache-2.0, must be in the set beside it.
        text = target[1].extractfile(target[2]).read().decode(errors="replace")
        for pointed in sorted(set(re.findall(r"/usr/share/common-licenses/[A-Za-z0-9.+-]*[A-Za-z0-9+]", text))):
            if pointed not in licenses:
                fail(f"{package}'s copyright file points to {pointed}, which the set does not list")

    for license_path in licenses:
        add(license_path.removeprefix("/"), *found("." + license_path, f"license {license_path}"))

    for entry, target in conf:
        add(f"etc/fonts/conf.d/{entry}", *found("." + target, f"conf.d/{entry}"))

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
