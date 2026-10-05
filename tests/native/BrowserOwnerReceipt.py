#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Observe private receipt admission, faults and real native writer completion."""

import argparse
import errno
import fcntl
import json
import os
from pathlib import Path
import random
import resource
import select
import signal
import stat
import time

from BrowserOwner import read_frame
from FixtureOwner import assert_no_children, own_children, require

RUN_ID = "0123456789abcdef0123456789abcdef"
REJECTIONS = ("invalid-run-id", "preflight-backpressure", "unsafe-directory", "unsafe-lease",
              "nonempty-lease", "symlink-lease", "hardlink-lease", "wrong-lease", "wrong-directory",
              "locked-lease", "inherited-lease-lock", "existing-receipt", "existing-pending", "readonly-lease", "append-lease",
              "pipe-lease", "missing-directory", "preflight-write-limit")
FAULTS = ("permission-change", "lease-replaced", "lease-changed", "lease-hardlinked",
          "pending-symlink", "receipt-race", "completion-write-limit", "disk-full")
CASES = ("normal", "restrictive-umask", "control-loss", "report-loss", "backpressure", "owner-kill") + REJECTIONS + FAULTS[:-1]


def fill_pipe(descriptor):
    flags = fcntl.fcntl(descriptor, fcntl.F_GETFL)
    fcntl.fcntl(descriptor, fcntl.F_SETFL, flags | os.O_NONBLOCK)
    total = 0
    try:
        while True:
            total += os.write(descriptor, b"x" * 4096)
    except BlockingIOError:
        require(total > 0, "Backpressure did not fill the private pipe")
    finally:
        fcntl.fcntl(descriptor, fcntl.F_SETFL, flags)


def fill_private_tmpfs(root):
    mounts = [line.split() for line in Path("/proc/mounts").read_text().splitlines()]
    require(any(entry[1:3] == ["/tmp", "tmpfs"] for entry in mounts), "Disk-full control requires a private /tmp tmpfs")
    filesystem = os.statvfs(root)
    require(root.is_relative_to(Path("/tmp")) and filesystem.f_blocks * filesystem.f_frsize <= 64 * 1024 * 1024,
            "Disk-full control refuses a filesystem larger than 64 MiB")
    descriptor = os.open(root / "filler", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    total = 0
    try:
        while total <= 64 * 1024 * 1024:
            try:
                total += os.write(descriptor, b"f" * (1024 * 1024))
            except OSError as error:
                require(error.errno == errno.ENOSPC, "Private filesystem did not reach ENOSPC")
                return
        require(False, "Private disk-full control exceeded its byte bound")
    finally:
        os.close(descriptor)


def execute(owner, writer, root, case, run_id=RUN_ID):
    run = root / "run"
    run.mkdir(mode=0o700)
    lease = os.open(run / "owner", os.O_CREAT | os.O_EXCL | os.O_RDWR, 0o600)
    directory = os.open(run, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    additional = []
    preserved = {}
    if case == "invalid-run-id" and run_id == RUN_ID:
        run_id = "invalid"
    if case == "unsafe-directory":
        run.chmod(0o755)
    elif case == "unsafe-lease":
        os.fchmod(lease, 0o644)
    elif case == "nonempty-lease":
        os.write(lease, b"unrelated")
        preserved[run / "owner"] = b"unrelated"
    elif case == "symlink-lease":
        (run / "owner").rename(run / "real-owner")
        (run / "owner").symlink_to("real-owner")
    elif case == "hardlink-lease":
        os.link(run / "owner", root / "other-link")
    elif case == "wrong-lease":
        additional.append(lease)
        lease = os.open(root / "other-lease", os.O_CREAT | os.O_EXCL | os.O_RDWR, 0o600)
        preserved[root / "other-lease"] = b""
    elif case == "wrong-directory":
        other = root / "other"
        other.mkdir(mode=0o700)
        (other / "owner").write_bytes(b"unrelated")
        preserved[other / "owner"] = b"unrelated"
        additional.append(directory)
        directory = os.open(other, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    elif case == "locked-lease":
        locked = os.open(run / "owner", os.O_RDWR | os.O_NOFOLLOW)
        fcntl.flock(locked, fcntl.LOCK_EX | fcntl.LOCK_NB)
        additional.append(locked)
    elif case == "inherited-lease-lock":
        # Model a concurrent caller holding the exact description handed off.
        # A helper must not piggyback on an inherited open-description lock.
        fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
        additional.append(os.dup(lease))
    elif case in ("existing-receipt", "existing-pending"):
        name = "writers-stopped" if case == "existing-receipt" else "writers-stopped.pending"
        (run / name).write_bytes(b"unrelated")
        preserved[run / name] = b"unrelated"
    elif case in ("readonly-lease", "append-lease"):
        additional.append(lease)
        lease = os.open(run / "owner", os.O_RDONLY if case == "readonly-lease" else os.O_RDWR | os.O_APPEND)
    elif case == "pipe-lease":
        additional.append(lease)
        lease, writing = os.pipe()
        additional.append(writing)
    commands, events, control, reports = [os.pipe() for _ in range(4)]
    retained_report = os.dup(reports[1]) if case == "backpressure" else None
    if retained_report is not None:
        additional.append(retained_report)
    if case == "preflight-backpressure":
        fill_pipe(reports[1])
    child = os.fork()
    if child == 0:
        try:
            sources = [fcntl.fcntl(descriptor, fcntl.F_DUPFD_CLOEXEC, 32)
                       for descriptor in (commands[0], events[1], control[0], reports[1], lease, directory)]
            for destination, source in zip((3, 4, 5, 6, 7, 8), sources):
                os.dup2(source, destination, inheritable=True)
            os.closerange(9, 65536)
            if case == "missing-directory":
                os.close(8)
            elif case == "restrictive-umask":
                os.umask(0o777)
            elif case in ("preflight-write-limit", "completion-write-limit"):
                limit = 0 if case == "preflight-write-limit" else len("XRIO_BROWSER_OWNER 1 " + run_id + "\n")
                resource.setrlimit(resource.RLIMIT_FSIZE, (limit, limit))
            token = "invalid" if case == "preflight-backpressure" else run_id
            browser_arguments = ["/usr/bin/true"] if case == "token-valid" else [writer, str(run / "writer")]
            if case not in ("normal", "restrictive-umask", "token-valid"):
                browser_arguments.append("hold")
            os.execve(owner, [owner, "--completion-receipt", token, *browser_arguments],
                      {"PATH": "/usr/bin:/bin", "LANG": "C"})
        except BaseException:
            # Never run the inherited outer fixture finalizer in a failed child.
            os._exit(126)
    identity = os.pidfd_open(child)
    for descriptor in (commands[0], events[1], control[0], reports[1], lease, directory):
        os.close(descriptor)
    try:
        if case in REJECTIONS:
            if case != "preflight-backpressure":
                frame, _ = read_frame(reports[0], b"", time.monotonic() + 5)
                require(frame.get("event") == "error" and frame.get("operation") == "beginCompletionReceipt",
                        "Receipt was not rejected before birth: " + json.dumps(frame))
            require(select.select([identity], [], [], 3)[0], "Preflight fault blocked on its report pipe")
            process, status = os.waitpid(child, 0)
            require(process == child and os.WIFEXITED(status) and os.WEXITSTATUS(status) == 2,
                    "Unsafe receipt did not fail before browser launch")
            assert_no_children()
            require(not (run / "writer").exists(), "Failed preflight launched a writer")
            if case != "existing-receipt":
                require(not (run / "writers-stopped").exists(), "Failed preflight published a receipt")
        else:
            deadline = time.monotonic() + 10
            ready, pending = read_frame(reports[0], b"", deadline)
            require(ready.get("event") == "ready", "Receipt owner did not launch: " + json.dumps(ready))
            if case != "token-valid":
                require(select.select([events[0]], [], [], 5)[0], "Writer acknowledgement expired")
                require(os.read(events[0], 1) == b"R", "Writer did not acknowledge its actual flush")
                require((run / "writer").stat().st_size > 0, "Acknowledged writer data is missing")
                probe = os.open(run / "owner", os.O_RDWR | os.O_NOFOLLOW)
                try:
                    try:
                        fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    except BlockingIOError:
                        pass
                    else:
                        require(False, "Active owner did not hold its private lease")
                finally:
                    os.close(probe)
            if case == "permission-change":
                run.chmod(0o500)
            elif case == "lease-replaced":
                (run / "owner").rename(run / "old-owner")
                (run / "owner").write_bytes(b"unrelated")
                preserved[run / "owner"] = b"unrelated"
            elif case == "lease-changed":
                (run / "owner").write_bytes(b"unrelated")
                preserved[run / "owner"] = b"unrelated"
            elif case == "lease-hardlinked":
                os.link(run / "owner", root / "other-link")
            elif case == "pending-symlink":
                (root / "unrelated").write_bytes(b"keep")
                preserved[root / "unrelated"] = b"keep"
                (run / "writers-stopped.pending").symlink_to(root / "unrelated")
            elif case == "receipt-race":
                (run / "writers-stopped").write_bytes(b"unrelated")
                preserved[run / "writers-stopped"] = b"unrelated"
            elif case == "disk-full":
                fill_private_tmpfs(root)
            if case == "report-loss":
                os.close(reports[0])
                reports = (None, reports[1])
            elif case == "backpressure":
                fill_pipe(retained_report)
                os.close(retained_report)
                additional.remove(retained_report)
            elif case == "owner-kill":
                signal.pidfd_send_signal(identity, signal.SIGKILL)
            if case not in ("normal", "restrictive-umask", "token-valid"):
                os.close(control[1])
                control = (control[0], None)
            frames = [ready]
            if case not in ("report-loss", "backpressure", "owner-kill"):
                while frames[-1].get("event") != "writersStopped":
                    frame, pending = read_frame(reports[0], pending, deadline)
                    frames.append(frame)
                expected_status = 0 if case in ("normal", "restrictive-umask", "token-valid") else signal.SIGTERM
                require(frames[-1] == {"event": "writersStopped", "browserStatus": expected_status, "faulted": case in FAULTS},
                        "Wrong writer completion outcome: " + json.dumps(frames))
                if case in FAULTS:
                    require(any(frame.get("event") == "error" and frame.get("operation") == "commitCompletionReceipt" for frame in frames),
                            "Missing observable receipt failure")
                    if case == "disk-full":
                        require(any(frame.get("errno") == errno.ENOSPC for frame in frames), "Missing actual ENOSPC outcome")
            require(select.select([identity], [], [], 5)[0], "Receipt owner did not terminate")
            process, status = os.waitpid(child, 0)
            require(process == child and status == (signal.SIGKILL if case == "owner-kill" else (2 << 8 if case in FAULTS else 0)),
                    "Wrong actual terminal owner status")
            if case == "owner-kill":
                require(not (run / "writers-stopped").exists(), "Owner loss forged a writer barrier")
                before = (run / "writer").stat().st_size
                deadline = time.monotonic() + 1
                while (run / "writer").stat().st_size == before and time.monotonic() < deadline:
                    time.sleep(0.01)
                require((run / "writer").stat().st_size > before, "Owner-loss negative has no actual surviving write")
                probe = os.open(run / "owner", os.O_RDWR | os.O_NOFOLLOW)
                fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
                os.close(probe)
            else:
                assert_no_children()
                if case in FAULTS:
                    if case != "receipt-race":
                        require(not (run / "writers-stopped").exists(), "Receipt failure published completion")
                else:
                    require((run / "owner").read_text() == "XRIO_BROWSER_OWNER 1 " + run_id + "\n", "Wrong durable ownership identity")
                    receipt = run / "writers-stopped"
                    expected_status = 0 if case in ("normal", "restrictive-umask", "token-valid") else signal.SIGTERM
                    require(receipt.read_text() == "XRIO_WRITERS_STOPPED 1 " + run_id + " " + str(expected_status) + "\n", "Wrong durable barrier receipt")
                    require(stat.S_IMODE(receipt.stat().st_mode) == 0o600 and receipt.stat().st_nlink == 1, "Unsafe receipt permissions or links")
                    require(not (run / "writers-stopped.pending").exists(), "Completed receipt left a partial record")
        for entry, contents in preserved.items():
            require(entry.read_bytes() == contents, "Receipt touched unrelated data")
        print(json.dumps({"case": case, "receipt": case not in REJECTIONS + FAULTS + ("owner-kill",),
                          "outerBarrier": "unproven" if case == "owner-kill" else "ECHILD", "storageRemoved": False}), flush=True)
    finally:
        run.chmod(0o700)
        for descriptor in (commands[1], events[0], control[1], reports[0], identity, *additional):
            if descriptor is not None:
                os.close(descriptor)


def token_corpus(owner, writer):
    generator = random.Random(42)
    valid = ["0" * 32, "f" * 32, RUN_ID] + [generator.randbytes(16).hex() for _ in range(16)]
    invalid = ["0" * length for length in (0, 1, 31, 33, 1024)]
    for position in range(32):
        token = generator.randbytes(16).hex()
        invalid.append(token[:position] + generator.choice("gZ/ .:\n\tΣ") + token[position + 1:])
    for token in valid + invalid:
        with own_children() as home:
            execute(owner, writer, home, "token-valid" if token in valid else "invalid-run-id", token)
    print(json.dumps({"case": "token-corpus", "seed": 42, "valid": len(valid), "invalid": len(invalid)}), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--owner", required=True)
    parser.add_argument("--writer", required=True)
    parser.add_argument("--case", default="normal", choices=(*CASES, "disk-full", "token-corpus", "suite"))
    arguments = parser.parse_args()
    owner = str(Path(arguments.owner).resolve(strict=True))
    writer = str(Path(arguments.writer).resolve(strict=True))
    cases = (*CASES, "token-corpus") if arguments.case == "suite" else (arguments.case,)
    for case in cases:
        if case == "token-corpus":
            token_corpus(owner, writer)
        else:
            with own_children() as home:
                execute(owner, writer, home, case)
