# SPDX-License-Identifier: AGPL-3.0-only
"""Makes the Windows archives that test-verify-archive.ps1 gives
verify-archive.ps1, each from stand-ins as make-stand-ins.ps1 makes them and
sign-files.ps1 signs them, with a SHA256SUMS of them all as the release's is
written, `sha256sum --binary`'s lines.

Usage: make-verify-archives.py <unsigned> <signed> <other> <record> <out>

UNSIGNED, SIGNED, OTHER and RECORD are test-signed-archive.py's: the
stand-ins, those signed with the certificate of RECORD, and those signed
with another. OUT, a folder made here, gets:
- signed.tar.xz, the stand-ins packed and their signed files put in place by
  pack.py's pack_signed_windows(), as the release's list job does with
  RECORD, so that it is an archive as the draft holds one;
- other.tar.xz and unsigned.tar.xz, the same build with OTHER's files and
  with the files unsigned;
- changed.tar.xz, the signed build with one byte of chrome.exe's first
  section changed after its signing;
- missing.tar.xz, the signed build without chrome_elf.dll;
- renamed.tar.xz, the signed build with one more PE file, named as no PE
  file is, resources.bin, so that it is found by its header alone;
- nested.tar.xz, the signed build with one more PE file in a folder,
  swiftshader/extra.dll;
- cut.tar.xz, signed.tar.xz's first half;
- SHA256SUMS, a line for each.
"""

import hashlib
import importlib.util
from pathlib import Path
import shutil
import sys
import tempfile

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("test_signed_archive", HERE / "test-signed-archive.py")
signed_archive = importlib.util.module_from_spec(spec)
spec.loader.exec_module(signed_archive)
pack = signed_archive.pack


def build_archive(files, archive, scratch, changes=None):
    """Writes ARCHIVE as pack.py writes a Windows build's, of the files in the
    folder FILES, with test-signed-archive.py's few files of another kind,
    once CHANGES, a function given the tree, has changed it."""
    tree = Path(tempfile.mkdtemp(dir=scratch))
    shutil.copytree(files, tree, dirs_exist_ok=True)
    if changes:
        changes(tree)
    modes = {path.relative_to(tree).as_posix(): pack.EXECUTABLE for path in tree.rglob("*") if path.is_file()}
    for name, data in signed_archive.OTHER_FILES.items():
        (tree / name).parent.mkdir(parents=True, exist_ok=True)
        (tree / name).write_bytes(data)
        modes[name] = pack.REGULAR
    pack.write(archive, tree, modes, {})


def flip_byte(name):
    """A change that flips the byte at 0x200 of the file NAME: where a small
    program's first section starts, which its signature's hash covers, and
    not its header's checksum or its signature, which the hash leaves out."""
    def change(tree):
        path = tree / name
        data = bytearray(path.read_bytes())
        data[0x200] ^= 0xFF
        path.write_bytes(bytes(data))
    return change


def main(arguments):
    if len(arguments) != 5:
        sys.exit("usage: make-verify-archives.py <unsigned> <signed> <other> <record> <out>")
    unsigned, signed, other, record, out = (Path(argument) for argument in arguments)
    out.mkdir()
    with tempfile.TemporaryDirectory() as folder:
        scratch = Path(folder)
        built = signed_archive.unsigned_archive(unsigned, scratch)
        tar = signed_archive.windows_tar(signed, scratch / "signed.tar")
        pack.pack_signed_windows(built, tar, out / "signed.tar.xz", record)
        build_archive(other, out / "other.tar.xz", scratch)
        build_archive(unsigned, out / "unsigned.tar.xz", scratch)
        build_archive(signed, out / "changed.tar.xz", scratch, flip_byte("chrome.exe"))
        build_archive(signed, out / "missing.tar.xz", scratch, lambda tree: (tree / "chrome_elf.dll").unlink())
        build_archive(signed, out / "renamed.tar.xz", scratch,
                      lambda tree: shutil.copyfile(tree / "chrome.dll", tree / "resources.bin"))

        def nest(tree):
            (tree / "swiftshader").mkdir()
            shutil.copyfile(tree / "chrome.dll", tree / "swiftshader/extra.dll")
        build_archive(signed, out / "nested.tar.xz", scratch, nest)
    whole = (out / "signed.tar.xz").read_bytes()
    (out / "cut.tar.xz").write_bytes(whole[:len(whole) // 2])
    names = sorted(path.name for path in out.iterdir())
    lines = [f"{hashlib.sha256((out / name).read_bytes()).hexdigest()} *{name}\n" for name in names]
    (out / "SHA256SUMS").write_text("".join(lines))
    print(f"Made {len(names)} archives in {out}")


if __name__ == "__main__":
    main(sys.argv[1:])
