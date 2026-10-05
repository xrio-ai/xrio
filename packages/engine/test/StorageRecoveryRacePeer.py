#!/usr/bin/python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Delay real removal until a concurrent operation resolves the same obligation."""

from pathlib import Path
import os
import subprocess
import sys
import time

parent = Path(sys.argv[4]).parent
owner = (parent / "native-owner").read_text()
if sys.argv[2] == "remove-run":
    descriptor = os.open(parent / "removal-started", os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    os.close(descriptor)
    deadline = time.monotonic() + 10
    while not (parent / "removal-resume").exists():
        if time.monotonic() >= deadline:
            sys.exit(2)
        time.sleep(0.01)
result = subprocess.run([owner, *sys.argv[1:]], capture_output=True, check=False)
os.write(1, result.stdout)
sys.exit(result.returncode)
