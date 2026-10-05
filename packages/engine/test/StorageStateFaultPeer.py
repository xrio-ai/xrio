#!/usr/bin/python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Forward real native commands and lose creation or acknowledgment reports."""

from pathlib import Path
import errno
import json
import os
import signal
import subprocess
import sys

parent = Path(sys.argv[4]).parent
owner = (parent / "native-owner").read_text().strip()
mode = (parent / "acknowledgment-fault").read_text().strip()
if sys.argv[2] in ("acknowledge-run", "acknowledge-discard") and mode in ("before", "created-before"):
    print('{"event":"storageOwnership","outcome":"retained","errno":5}')
    sys.exit(2)
result = subprocess.run([owner, *sys.argv[1:]], capture_output=True, check=False)
if sys.argv[2] == "create-run" and mode.startswith("created") and result.returncode == 0:
    run = Path(sys.argv[4]) / sys.argv[5]
    if mode == "created-partial":
        (run / "identity").unlink()
        (run / "profile" / "payload").write_text("protected incomplete construction")
    if mode == "created-denied":
        (run / "profile" / "payload").write_text("protected pending discard")
        (run / "profile").chmod(0o500)
    descriptor = os.open(parent / "observed-creation.pending", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "w") as observed:
        json.dump({"rootId": sys.argv[3], "rootPath": sys.argv[4], "runId": sys.argv[5]}, observed)
    os.rename(parent / "observed-creation.pending", parent / "observed-creation")
    if mode == "created-held":
        while True:
            signal.pause()
    sys.exit(2)
if sys.argv[2] == "discard-run" and mode in ("discarded", "created-discarded") and result.returncode == 0:
    sys.exit(2)
if sys.argv[2] in ("acknowledge-run", "acknowledge-discard") and mode in ("after", "created-after") and result.returncode == 0:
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
