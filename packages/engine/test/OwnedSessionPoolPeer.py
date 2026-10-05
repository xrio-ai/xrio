#!/usr/bin/python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Observe actual owned launch arguments, then execute the real native owner."""

from pathlib import Path
import json
import os
import sys

launch = sys.argv[1] == "--owned-run"
parent = Path(sys.argv[3] if launch else sys.argv[4]).parent
owner = (parent / "native-owner").read_text().strip()
if launch:
    descriptor = os.open(parent / "observed-launch.pending", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "w") as observed:
        json.dump(sys.argv[1:], observed)
    os.rename(parent / "observed-launch.pending", parent / "observed-launch")
os.execv(owner, [owner, *sys.argv[1:]])
