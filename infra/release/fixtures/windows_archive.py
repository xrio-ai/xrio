# SPDX-License-Identifier: AGPL-3.0-only
"""PE files and Windows archives for the tests of take-windows-files.py and
of release.yml's step that runs it.

Run as a script, it writes ARCHIVE, an xz tar holding one unsigned PE file
under each name LIST gives, signed-files.txt's form:

    windows_archive.py <archive> <list>
"""

import io
from pathlib import Path
import struct
import sys
import tarfile


def pe(body=b"", signed=False, magic=0x20B):
    """A PE file's bytes: a DOS header naming the PE header at 0x40, a COFF
    header for x86-64 declaring a 240-byte optional header of MAGIC, PE32+'s
    by default, with 16 data directories, the fifth, the certificate table,
    given when SIGNED; then BODY."""
    dos = bytearray(64)
    dos[:2] = b"MZ"
    struct.pack_into("<I", dos, 0x3C, 0x40)
    coff = b"PE\0\0" + struct.pack("<HHIIIHH", 0x8664, 0, 0, 0, 0, 240, 0x22)
    optional = bytearray(240)
    struct.pack_into("<H", optional, 0, magic)
    directories = 112 if magic == 0x20B else 96
    struct.pack_into("<I", optional, directories - 4, 16)
    if signed:
        struct.pack_into("<II", optional, directories + 8 * 4, 0x400, 0x20)
    return bytes(dos) + coff + bytes(optional) + body


def write_archive(path, members):
    """Writes the xz tar PATH of MEMBERS, in their order: each (name, bytes)
    for a file, or (name, kind, target) for a link of tarfile's KIND."""
    with tarfile.open(path, "w:xz", preset=0) as tar:
        for member in members:
            info = tarfile.TarInfo(member[0])
            if len(member) == 2:
                info.size = len(member[1])
                tar.addfile(info, io.BytesIO(member[1]))
            else:
                info.type, info.linkname = member[1], member[2]
                tar.addfile(info)


def listed(path):
    """The names the list PATH gives, skipping blank lines and comments."""
    return [line for line in Path(path).read_text().splitlines() if line and not line.startswith("#")]


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit("usage: windows_archive.py <archive> <list>")
    write_archive(sys.argv[1], [(name, pe(name.encode())) for name in listed(sys.argv[2])])
