#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Exercise the native owner in a dedicated unprivileged Linux container."""

import argparse
import fcntl
import json
import os
from pathlib import Path
import select
import signal
import time

from FixtureOwner import assert_no_children, own_children, require


def read_frame(descriptor, pending, deadline):
    while b"\n" not in pending:
        remaining = deadline - time.monotonic()
        require(remaining > 0, "Owner report deadline expired")
        require(select.select([descriptor], [], [], remaining)[0], "Owner report deadline expired")
        block = os.read(descriptor, 4096)
        require(block, "Owner report closed before completion")
        pending += block
        require(len(pending) <= 16384, "Owner report exceeded its bound")
    frame, pending = pending.split(b"\n", 1)
    value = json.loads(frame)
    require(isinstance(value, dict), "Owner report must be an object")
    return value, pending


def execute(owner, writer, case, root):
    marker = root / "writer"
    pipes = [os.pipe() for _ in range(4)]
    commands, events, control, reports = pipes
    child = os.fork()
    if child == 0:
        inputs = [fcntl.fcntl(descriptor, fcntl.F_DUPFD_CLOEXEC, 20)
                  for descriptor in (commands[0], events[1], control[0], reports[1])]
        for destination, source in zip((3, 4, 5, 6), inputs):
            os.dup2(source, destination, inheritable=True)
        os.closerange(7, 65536)
        arguments = [owner, writer, str(marker)] + ([] if case == "normal" else ["hold"])
        os.execve(owner, arguments, {"PATH": "/usr/bin:/bin", "LANG": "C"})
    descriptor = os.pidfd_open(child)
    for pipe in (commands, events, control):
        os.close(pipe[0] if pipe != events else pipe[1])
    if case != "backpressure":
        os.close(reports[1])
    report_open = True
    control_open = True
    pending = b""
    observed = []
    result = None
    try:
        event, pending = read_frame(reports[0], pending, time.monotonic() + 5)
        observed.append(event)
        require(event.get("event") == "ready", "Owner failed to launch the external fixture")
        require(select.select([events[0]], [], [], 5)[0], "Writer flush acknowledgement deadline expired")
        require(os.read(events[0], 1) == b"R", "The writer root did not acknowledge its flushed write")
        require(marker.exists() and marker.stat().st_size > 0, "Acknowledged writer data is missing")
        if case == "report-loss":
            os.close(reports[0])
            report_open = False
        elif case == "backpressure":
            fcntl.fcntl(reports[1], fcntl.F_SETFL, os.O_NONBLOCK)
            filled = 0
            while True:
                try:
                    filled += os.write(reports[1], b"x" * 4096)
                except BlockingIOError:
                    break
            require(filled > 0, "Report backpressure control did not fill the pipe")
            os.close(reports[1])
        elif case == "owner-kill":
            signal.pidfd_send_signal(descriptor, signal.SIGKILL)
        # EOF is a real lost-controller signal. The writer's root also exits
        # only after its child has acknowledged an actual flush.
        if case != "normal":
            os.close(control[1])
            control_open = False
        if case in ("normal", "control-loss"):
            deadline = time.monotonic() + 10
            while True:
                event, pending = read_frame(reports[0], pending, deadline)
                observed.append(event)
                require(event.get("event") != "error", "Owner reported a fault")
                if event.get("event") == "writersStopped":
                    require(event.get("faulted") is False and event.get("browserStatus") == (0 if case == "normal" else signal.SIGTERM),
                            "The writer root did not stop successfully")
                    break
        require(select.select([descriptor], [], [], 10)[0], "Owner did not terminate")
        reaped, status = os.waitpid(child, 0)
        require(reaped == child, "Wrong owner status")
        marker.unlink()
        # A recreated file is an executed negative, not a delay-based barrier.
        time.sleep(0.1)
        recreated = marker.exists()
        if case == "owner-kill":
            require(os.WIFSIGNALED(status) and recreated,
                    "The deliberately killed owner did not expose its surviving writer")
        else:
            require(os.WIFEXITED(status) and os.WEXITSTATUS(status) == 0 and not recreated,
                    "The owner acknowledged completion while a writer could recreate data")
            assert_no_children()
        result = {"case": case, "reports": observed, "ownerStatus": status,
                  "recreatedAfterOwnerExit": recreated, "directoryRemoved": False}
    finally:
        if control_open:
            os.close(control[1])
        for pipe in (commands, events):
            os.close(pipe[1] if pipe != events else pipe[0])
        if report_open:
            os.close(reports[0])
        os.close(descriptor)
    print(json.dumps(result), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--owner", required=True)
    parser.add_argument("--writer", required=True)
    parser.add_argument("--case", required=True, choices=["normal", "control-loss", "report-loss", "backpressure", "owner-kill"])
    arguments = parser.parse_args()
    with own_children() as root:
        execute(str(Path(arguments.owner).resolve(strict=True)), str(Path(arguments.writer).resolve(strict=True)), arguments.case, root)
