# SPDX-License-Identifier: AGPL-3.0-only
"""Takes from a Windows release archive the files its release signs.

Usage: take-windows-files.py <archive> <list> <folder>

It reads every member of ARCHIVE, a .tar.xz as browser/tools/pack.py packs
a Windows build, and finds its PE files by their header, as Windows does,
never by their name. It refuses the archive unless those files are exactly
the ones LIST names, infra/release/windows/signed-files.txt, by their path
in the archive, both ways: so that a PE file added to the build is neither
signed unseen nor shipped unsigned, and a listed one the build no longer
makes is not looked for in vain on the signing runner. It also refuses one
of them that is signed already, whose header gives it a certificate table
as pack.py's has_signature reads one, since no build of Xrio Browser signs
its binaries; any link, which would give a file a second name, or a name
the archive holds twice; and an archive whose xz stream does not end whole,
read to its end after its last member.

It copies the files into FOLDER/files, under their names, and writes
FOLDER/manifest.txt, a line "<SHA-256>  <name>" for each, in byte order of
the names, as sha256sum writes them and sign-files.ps1 reads them. FOLDER
must not exist; on any refusal it is removed, so that nothing is left to
hand on.
"""

from hashlib import sha256
import lzma
from pathlib import Path
import re
import shutil
import sys
import tarfile

# Release workflows run this script in isolated mode. Read the packer's PE
# reader from the same checkout.
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "browser/tools"))
from pack import has_signature, read_with

# A name signed-files.txt may give: an executable or library at the archive's
# top, as Signing.psm1's Read-SignedFiles takes one.
LISTED_NAME = re.compile(r"[A-Za-z0-9_.-]+\.(?:exe|dll)", re.IGNORECASE)


class Refused(Exception):
    """Why the archive or the list is refused."""


def read_list(path):
    """The names the list at PATH gives, in its order: its lines but blank
    ones and those starting with #, each an executable's or a library's name
    at the archive's top, none given twice in any letter case."""
    names = [line for line in path.read_text(encoding="utf-8").splitlines() if line and not line.startswith("#")]
    if not names:
        raise Refused(f"{path}: lists no file")
    for name in names:
        if not LISTED_NAME.fullmatch(name):
            raise Refused(f"{path}: {name} is not the name of an executable or library at the archive's top")
    if len({name.casefold() for name in names}) != len(names):
        raise Refused(f"{path}: a name is given twice")
    return names


def take(archive, listed, files):
    """Copies the PE files of ARCHIVE into the folder FILES, which exists and
    is empty: their SHA-256s by name, once each is held to LISTED."""
    taken = {}
    seen = set()
    candidate = files.parent / "candidate"
    with lzma.open(archive) as stream, tarfile.open(fileobj=stream, mode="r|") as tar:
        for member in tar:
            if member.name in seen:
                raise Refused(f"{archive.name} holds {member.name} twice")
            seen.add(member.name)
            if member.issym() or member.islnk():
                raise Refused(f"{archive.name} holds {member.name}, a link, which a Windows archive does not")
            if not member.isfile():
                continue
            with tar.extractfile(member) as source:
                if source.read(2) != b"MZ":
                    continue
                digest = sha256(b"MZ")
                with candidate.open("xb") as copy:
                    copy.write(b"MZ")
                    while block := source.read(1 << 20):
                        digest.update(block)
                        copy.write(block)
            signed = read_with(has_signature, candidate, member.name)
            if signed is None:
                candidate.unlink()
                continue
            if member.name not in listed:
                raise Refused(f"{archive.name} holds the PE file {member.name}, which the list of signed files does not name")
            if signed:
                raise Refused(f"{archive.name} holds {member.name} signed already")
            candidate.rename(files / member.name)
            taken[member.name] = digest.hexdigest()
        # tar stops at its end-of-archive blocks; the xz stream's own end,
        # with its check, is read here, so that a stream cut short is refused.
        while stream.read(1 << 20):
            pass
    missing = [name for name in listed if name not in taken]
    if missing:
        raise Refused(f"{archive.name} holds no PE file {', '.join(missing)}, which the list of signed files names")
    return taken


def main(arguments):
    if len(arguments) != 3:
        sys.exit("usage: take-windows-files.py <archive> <list> <folder>")
    archive, listed, folder = (Path(argument) for argument in arguments)
    try:
        names = read_list(listed)
    except Refused as refusal:
        sys.exit(str(refusal))
    try:
        folder.mkdir()
    except FileExistsError:
        sys.exit(f"{folder} exists already")
    try:
        files = folder / "files"
        files.mkdir()
        taken = take(archive, set(names), files)
        lines = [f"{taken[name]}  {name}\n" for name in sorted(taken, key=lambda name: name.encode())]
        (folder / "manifest.txt").write_text("".join(lines), encoding="utf-8", newline="\n")
    except (Refused, tarfile.TarError, lzma.LZMAError, EOFError, OSError) as refusal:
        shutil.rmtree(folder)
        sys.exit(str(refusal))
    print(f"Took {len(taken)} PE files of {archive.name}, each named in the list of signed files and none signed.")


if __name__ == "__main__":
    main(sys.argv[1:])
