#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Verify handled controller termination contains a real detached writer."""

import argparse
import json
import os
from pathlib import Path
import select
import signal
import time

from FixtureOwner import assert_no_children, own_children, require


def child_control(writer, reports):
    with own_children() as root:
        events_r, events_w = os.pipe()
        child = os.fork()
        if child == 0:
            os.dup2(events_w, 4, inheritable=True)
            os.closerange(5, 65536)
            os.execve(writer, [writer, str(root / "writer"), "hold"], {"PATH": "/usr/bin:/bin", "LANG": "C"})
        os.close(events_w)
        try:
            require(select.select([events_r], [], [], 5)[0], "Writer did not acknowledge its flush")
            require(os.read(events_r, 1) == b"R", "Invalid writer acknowledgement")
            record = json.dumps({"root": str(root)}).encode()
            require(os.write(reports, record) == len(record), "Controller identity report failed")
            os.close(reports)
            while True:
                time.sleep(1)
        finally:
            os.close(events_r)


def execute(writer, stop):
    with own_children():
        reports_r, reports_w = os.pipe()
        child = os.fork()
        if child == 0:
            os.close(reports_r)
            try:
                child_control(writer, reports_w)
            except InterruptedError:
                os._exit(73)
            except BaseException:
                os._exit(1)
            os._exit(0)
        os.close(reports_w)
        descriptor = os.pidfd_open(child)
        try:
            require(select.select([reports_r], [], [], 5)[0], "Controller readiness deadline expired")
            root = Path(json.loads(os.read(reports_r, 4096))["root"])
            require(root.is_dir() and (root / "writer").stat().st_size > 0, "Acknowledged data is missing")
            signal.pidfd_send_signal(descriptor, stop)
            require(select.select([descriptor], [], [], 8)[0], "Controller did not finish bounded containment")
            process, status = os.waitpid(child, 0)
            require(process == child and os.WIFEXITED(status) and os.WEXITSTATUS(status) == 73,
                    "Controller did not handle the expected termination")
            assert_no_children()
            require(not root.exists(), "Controller files survived its successful containment")
        finally:
            os.close(descriptor)
            os.close(reports_r)
    print(json.dumps({"signal": stop, "ownedDescendantsStopped": True, "fixtureRemoved": True}), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--writer", required=True)
    arguments = parser.parse_args()
    writer = str(Path(arguments.writer).resolve(strict=True))
    for stop in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        execute(writer, stop)
