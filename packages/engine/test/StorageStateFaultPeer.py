#!/usr/bin/python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Forward real native commands and fault reports or native launch arguments."""

from pathlib import Path
import errno
import json
import os
import signal
import subprocess
import sys
import time

launch = sys.argv[1] == "--owned-run"
parent = Path(sys.argv[3] if launch else sys.argv[4]).parent
owner = (parent / "native-owner").read_text().strip()
mode = (parent / "acknowledgment-fault").read_text().strip()
if launch:
    if mode == "launch-held":
        descriptor = os.open(parent / "observed-launch", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        os.close(descriptor)
        while os.read(5, 1):
            pass
        sys.exit(2)
    if mode == "launch-active":
        report_read, report_write = os.pipe()
        event_read, event_write = os.pipe()
        control_read, control_write = os.pipe()
        child = os.fork()
        if child == 0:
            os.dup2(event_write, 4)
            os.dup2(control_read, 5)
            os.dup2(report_write, 6)
            for descriptor in (report_read, report_write, event_read, event_write, control_read, control_write):
                os.close(descriptor)
            writer = str(Path(owner).parent / "xrio_browser_owner_fixture")
            marker = str(Path(sys.argv[3]) / sys.argv[4] / "profile" / "marker")
            os.execv(owner, [owner, *sys.argv[1:5], writer, marker, "hold"])
        for descriptor in (3, 4, 5, report_write, event_write, control_read):
            os.close(descriptor)
        try:
            with os.fdopen(report_read, "rb") as reports:
                for frame in reports:
                    if json.loads(frame).get("event") == "ready":
                        # The real detached writer flushes before handoff loss.
                        assert os.read(event_read, 1) == b"R"
                        os.write(6, frame[:-2] + b"\n")
                        deadline = time.monotonic() + 5
                        while not (parent / "release-native").exists() and time.monotonic() < deadline:
                            time.sleep(0.01)
                        os.close(control_write)
                        control_write = -1
                    else:
                        try:
                            os.write(6, frame)
                        except BrokenPipeError:
                            pass
        finally:
            os.close(event_read)
            if control_write != -1:
                os.close(control_write)
        waited, status = os.waitpid(child, 0)
        assert waited == child
        descriptor = os.open(parent / "observed-native-exit.pending", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(descriptor, "w") as observed:
            observed.write(str(os.waitstatus_to_exitcode(status)))
        os.rename(parent / "observed-native-exit.pending", parent / "observed-native-exit")
        sys.exit(os.waitstatus_to_exitcode(status))
    if mode.startswith("launch-started"):
        report_read, report_write = os.pipe()
        child = os.fork()
        if child == 0:
            os.dup2(report_write, 6)
            os.close(report_read)
            os.close(report_write)
            os.execv(owner, [owner, *sys.argv[1:]])
        os.close(report_write)
        # Only the native child keeps these endpoints, so caller retirement
        # still reaches its real control pipe as EOF.
        for descriptor in (3, 4, 5):
            os.close(descriptor)
        with os.fdopen(report_read, "rb") as reports:
            for frame in reports:
                if json.loads(frame).get("event") == "ready":
                    frame = frame[:-2] + b"\n"
                try:
                    os.write(6, frame)
                except BrokenPipeError:
                    pass
        waited, status = os.waitpid(child, 0)
        assert waited == child
        descriptor = os.open(parent / "observed-native-exit.pending", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(descriptor, "w") as observed:
            observed.write(str(os.waitstatus_to_exitcode(status)))
        os.rename(parent / "observed-native-exit.pending", parent / "observed-native-exit")
        sys.exit(os.waitstatus_to_exitcode(status))
    # The actual owner refuses a missing executable before admitting a writer.
    arguments = sys.argv[1:5] if mode.startswith("launch-refused") else sys.argv[1:]
    os.execv(owner, [owner, *arguments])
if sys.argv[2] == "remove-run" and mode.startswith("launch-started"):
    deadline = time.monotonic() + 5
    while not (parent / "observed-native-exit").exists():
        if time.monotonic() >= deadline:
            sys.exit(2)
        time.sleep(0.01)
if sys.argv[2] in ("acknowledge-run", "acknowledge-discard") and mode in (
    "before", "created-before", "launch-refused-before", "launch-started-before"
):
    print('{"event":"storageOwnership","outcome":"retained","errno":5}')
    sys.exit(2)
result = subprocess.run([owner, *sys.argv[1:]], capture_output=True, check=False)
if sys.argv[2] == "create-run" and mode.startswith(("created", "launch-")) and result.returncode == 0:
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
    if mode.startswith("created"):
        sys.exit(2)
if sys.argv[2] == "discard-run" and mode in ("discarded", "created-discarded", "launch-refused-discarded") and result.returncode == 0:
    sys.exit(2)
if sys.argv[2] in ("acknowledge-run", "acknowledge-discard") and mode in (
    "after", "created-after", "launch-refused-after", "launch-started-after"
) and result.returncode == 0:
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
