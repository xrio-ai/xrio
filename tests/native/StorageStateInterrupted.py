#!/usr/bin/python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Kill the exact migrating caller after an identified SQLite page write."""

import ctypes
import errno
import json
import os
from pathlib import Path
import signal
import sys
import time

from FixtureOwner import require
from StorageDiscard import Registers, prepare_trace, trace


def interrupted_migration(directory, executable):
    require(os.uname().machine == "x86_64", "Migration interruption requires Linux x86_64")
    database = (directory / "storage-state.sqlite").stat()
    source = Path(__file__).resolve().parents[2] / "packages/engine/test/StorageStateProcess.ts"
    child = os.fork()
    if child == 0:
        descriptor = os.open("/dev/null", os.O_RDWR)
        for stream in (0, 1, 2):
            os.dup2(descriptor, stream)
        os.close(descriptor)
        prepare_trace()
        os.execve(executable, [executable, str(source), str(directory), "migrate"], {})
    pidfd = os.pidfd_open(child, 0)
    reaped = False
    identified = False
    try:
        observed, status = os.waitpid(child, 0)
        require(observed == child and os.WIFSTOPPED(status), "Migration caller did not stop before exec")
        trace(0x4200, child, ctypes.c_void_p(0x100001))  # TRACESYSGOOD and EXITKILL
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            trace(24, child)
            observed, status = os.waitpid(child, 0x40000000)
            require(observed == child and os.WIFSTOPPED(status), "Migration exited before the identified page write")
            if os.WSTOPSIG(status) != signal.SIGTRAP | 0x80:
                continue
            registers = Registers()
            trace(12, child, ctypes.byref(registers))
            if registers.orig_rax != 18 or registers.rdx != 4096:
                continue
            if registers.rax == (1 << 64) - errno.ENOSYS:
                intercepted = Path(f"/proc/{child}/fd/{registers.rdi}").stat()
                identified = (intercepted.st_dev, intercepted.st_ino) == (database.st_dev, database.st_ino)
            elif identified and registers.rax == 4096:
                signal.pidfd_send_signal(pidfd, signal.SIGKILL)
                observed, status = os.waitpid(child, 0)
                require(observed == child and os.WIFSIGNALED(status)
                        and os.WTERMSIG(status) == signal.SIGKILL, "The exact migrating caller was not killed")
                reaped = True
                print(json.dumps({"signal": "SIGKILL", "identifiedDatabasePageWritten": True}), flush=True)
                return
        require(False, "No identified database page write occurred before the migration deadline")
    finally:
        if not reaped:
            try:
                signal.pidfd_send_signal(pidfd, signal.SIGKILL)
            except ProcessLookupError:
                pass
            try:
                os.waitpid(child, 0)
            except ChildProcessError:
                pass
        os.close(pidfd)


if __name__ == "__main__":
    interrupted_migration(Path(sys.argv[1]).resolve(strict=True), sys.argv[2])
