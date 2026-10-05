#!/usr/bin/python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Run the actual SQLite caller with kernel-denied positioned 4,096-byte page writes."""

import ctypes
import errno
import os
from pathlib import Path
import subprocess
import sys


def deny_page_writes():
    if os.uname().machine != "x86_64":
        raise RuntimeError("The positioned-write filter requires Linux x86_64")
    class Instruction(ctypes.Structure):
        _fields_ = [("code", ctypes.c_ushort), ("yes", ctypes.c_ubyte), ("no", ctypes.c_ubyte), ("value", ctypes.c_uint)]
    class Program(ctypes.Structure):
        _fields_ = [("count", ctypes.c_ushort), ("instructions", ctypes.POINTER(Instruction))]
    # Native authority records use bounded short writes. Restrict page-sized
    # positioned writes so removal can finish before SQLite recording fails.
    instructions = (Instruction * 6)(Instruction(0x20, 0, 0, 0), Instruction(0x15, 0, 3, 18),
                                     Instruction(0x20, 0, 0, 32), Instruction(0x15, 0, 1, 4096),
                                     Instruction(0x06, 0, 0, 0x00050000 | errno.EIO),
                                     Instruction(0x06, 0, 0, 0x7fff0000))
    program = Program(6, instructions)
    library = ctypes.CDLL(None, use_errno=True)
    if library.prctl(38, 1, 0, 0, 0) != 0 or library.prctl(22, 2, ctypes.byref(program), 0, 0) != 0:
        raise RuntimeError("Could not deny positioned writes")


if __name__ == "__main__":
    source = Path(__file__).resolve().parents[2] / "packages/engine/test/StorageStateProcess.ts"
    result = subprocess.run([sys.argv[3], str(source), sys.argv[1], sys.argv[4] if len(sys.argv) > 4 else "retire", sys.argv[2]],
                            capture_output=True, check=False, preexec_fn=deny_page_writes)
    sys.stdout.buffer.write(result.stdout)
    sys.stderr.buffer.write(result.stderr)
    sys.exit(result.returncode)
