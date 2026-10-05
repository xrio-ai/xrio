#!/usr/bin/python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Exercise actual early child exit while rejecting raw parent PID signals."""

import json
import os
from pathlib import Path
import runpy
import sys

parent = os.getpid()
raw_signal = False


def audit_signal(event, arguments):
    global raw_signal
    if event == "os.kill" and os.getpid() == parent:
        raw_signal = True
        # A reaped PID is already reusable. Observe the unsafe attempt without
        # permitting this negative control to signal an unrelated process.
        raise RuntimeError("Rejected raw parent PID signal")


sys.addaudithook(audit_signal)
source = Path(__file__).resolve().with_name("StorageStateInterrupted.py")
sys.argv = [str(source), sys.argv[1], "/usr/bin/true"]
try:
    runpy.run_path(str(source), run_name="__main__")
except RuntimeError as error:
    print(json.dumps({"rawParentSignalObserved": raw_signal,
                      "expectedEarlyExit": str(error) == "Migration exited before the identified page write"}), flush=True)
else:
    raise RuntimeError("The early-exit control unexpectedly observed a migration page")
