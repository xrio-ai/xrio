#!/usr/bin/python3
# SPDX-License-Identifier: AGPL-3.0-only
"""An OS protocol fault source, with no native writer or ownership authority."""

import json
import os
from pathlib import Path
import signal
import sys

root = Path(sys.argv[4])
mode = root.name
if mode == "cancel":
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
root.mkdir(mode=0o700)
(root / "started").write_text(json.dumps({
    "arguments": sys.argv[1:],
    "privateValue": os.environ.get("XRIO_STORAGE_TEST_PRIVATE"),
    "pid": os.getpid(),
}))
report = {"event": "storageOwnership", "outcome": "initialized", "errno": 0}
if mode in ("timeout", "cancel"):
    signal.pause()
elif mode == "malformed":
    sys.stdout.write("bad report\n")
elif mode == "oversized":
    sys.stdout.write(" " * 40000)
elif mode == "stderr-overflow":
    sys.stderr.write("x" * 40000)
    sys.stdout.write(json.dumps(report) + "\n")
elif mode == "lost-report":
    pass
elif mode == "retained":
    sys.stdout.write(json.dumps({**report, "outcome": "retained", "errno": 13}) + "\n")
    sys.exit(2)
elif mode == "wrong-exit":
    sys.stdout.write(json.dumps(report) + "\n")
    sys.exit(7)
else:
    sys.stdout.write(json.dumps(report) + "\n")
