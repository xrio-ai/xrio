#!/usr/bin/python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Forward real native commands and lose creation or acknowledgment reports."""

from pathlib import Path
import errno
import os
import subprocess
import sys

parent = Path(sys.argv[4]).parent
owner = (parent / "native-owner").read_text().strip()
mode = (parent / "acknowledgment-fault").read_text().strip()
if sys.argv[2] in ("acknowledge-run", "acknowledge-discard") and mode == "before":
    print('{"event":"storageOwnership","outcome":"retained","errno":5}')
    sys.exit(2)
result = subprocess.run([owner, *sys.argv[1:]], capture_output=True, check=False)
if ((sys.argv[2] == "create-run" and mode == "created") or
        (sys.argv[2] == "discard-run" and mode == "discarded")) and result.returncode == 0:
    sys.exit(2)
if sys.argv[2] in ("acknowledge-run", "acknowledge-discard") and mode == "after" and result.returncode == 0:
    sys.exit(2)
if sys.argv[2] == "remove-run" and mode == "space" and result.returncode == 0:
    filesystem = os.statvfs(parent)
    if not Path("/.dockerenv").exists() or filesystem.f_blocks * filesystem.f_frsize > 128 * 1024 * 1024:
        sys.exit(2)
    descriptor = os.open(parent / "state-full", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        block = bytes(1024 * 1024)
        for _ in range(129):
            try:
                os.write(descriptor, block)
            except OSError as error:
                if error.errno != errno.ENOSPC:
                    raise
                break
        else:
            sys.exit(2)
    finally:
        os.close(descriptor)
sys.stdout.buffer.write(result.stdout)
sys.exit(result.returncode)
