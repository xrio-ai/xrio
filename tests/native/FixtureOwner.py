#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Own a dedicated fixture ancestry and remove its files only after ECHILD."""

from contextlib import contextmanager
import ctypes
import errno
import os
from pathlib import Path
import select
import shutil
import signal
import tempfile
import time


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def deny_directory_sync():
    """Restrict a fresh command so directory durability cannot be acknowledged."""
    require(os.uname().machine == "x86_64", "The syscall filter requires Linux x86_64")
    class Instruction(ctypes.Structure):
        _fields_ = [("code", ctypes.c_ushort), ("yes", ctypes.c_ubyte), ("no", ctypes.c_ubyte), ("value", ctypes.c_uint)]
    class Program(ctypes.Structure):
        _fields_ = [("count", ctypes.c_ushort), ("instructions", ctypes.POINTER(Instruction))]
    instructions = (Instruction * 4)(Instruction(0x20, 0, 0, 0), Instruction(0x15, 0, 1, 74),
                                     Instruction(0x06, 0, 0, 0x00050000 | errno.EPERM),
                                     Instruction(0x06, 0, 0, 0x7fff0000))
    program = Program(4, instructions)
    library = ctypes.CDLL(None, use_errno=True)
    require(library.prctl(38, 1, 0, 0, 0) == 0 and library.prctl(22, 2, ctypes.byref(program), 0, 0) == 0,
            "Could not restrict fresh command synchronization")


def assert_no_children():
    """Require the sole outer waiter to observe the all-child barrier."""
    try:
        os.waitpid(-1, os.WNOHANG | 0x40000000)  # __WALL
    except ChildProcessError:
        return
    raise RuntimeError("A fixture descendant survived or remained unreaped")


def stop_owned_children():
    """Bound containment of this controller's children using captured pidfds."""
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        children = Path(f"/proc/self/task/{os.getpid()}/children").read_text().split()
        require(len(children) < 512, "Fixture exceeded its child bound")
        for child in children:
            descriptor = os.pidfd_open(int(child))
            try:
                if not select.select([descriptor], [], [], 0)[0]:
                    try:
                        signal.pidfd_send_signal(descriptor, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
            finally:
                os.close(descriptor)
        try:
            child, _ = os.waitpid(-1, os.WNOHANG | 0x40000000)
        except ChildProcessError:
            return
        if child == 0:
            time.sleep(0.01)
    raise RuntimeError("Owned fixture children did not stop; private files retained")


@contextmanager
def own_children(*, prefix="xrio-native-fixture-"):
    """Contain setup, faults and handled termination for one fixture process."""
    require(os.getuid() != 0, "The fixture must run without root privileges")
    assert_no_children()
    require(ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0) == 0,
            "Outer subreaper unavailable")
    stops = {signal.SIGTERM, signal.SIGINT, signal.SIGHUP}
    previous = {number: signal.getsignal(number) for number in stops | {signal.SIGCHLD}}
    previous_mask = signal.pthread_sigmask(signal.SIG_BLOCK, set())
    root = None

    def interrupt(number, frame):
        # A second handled stop must not interrupt the bounded containment.
        signal.pthread_sigmask(signal.SIG_BLOCK, stops)
        raise InterruptedError("Fixture interrupted by signal " + str(number))

    try:
        signal.signal(signal.SIGCHLD, signal.SIG_DFL)
        for number in stops:
            signal.signal(number, interrupt)
        # Chromium's Unix socket path includes its private temporary directory.
        # Tests with nested owned runs use a shorter fixture prefix.
        root = Path(tempfile.mkdtemp(prefix=prefix))
        yield root
    finally:
        signal.pthread_sigmask(signal.SIG_BLOCK, stops)
        try:
            stop_owned_children()
            if root is not None:
                shutil.rmtree(root)
        finally:
            for number, handler in previous.items():
                signal.signal(number, handler)
            signal.pthread_sigmask(signal.SIG_SETMASK, previous_mask)
