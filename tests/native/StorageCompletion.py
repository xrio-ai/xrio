#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Admit completed owned runs through real native owner and storage commands."""

import argparse
from contextlib import contextmanager
import errno
import fcntl
import json
import random
import os
from pathlib import Path
import select
import signal
import stat
import subprocess
import time

from BrowserOwner import read_frame
from FixtureOwner import assert_no_children, own_children, require
from StorageOwnership import command, ROOT_ID, RUN_ID


CASES = ("normal", "nonzero-browser", "signaled-browser", "not-started", "active-owner", "owner-kill",
         "missing-receipt", "partial-receipt", "wrong-receipt", "unsafe-receipt", "receipt-symlink",
         "receipt-hardlink", "receipt-pipe", "pending-record", "pending-symlink", "empty-lease",
         "changed-lease", "inherited-lease-lock", "status-corpus", "record-corpus")


MOUNT_CASES = ("prepare-record-mount", "mounted-root-record", "mounted-run-record", "mounted-owner-lease", "mounted-completion-receipt")


def check_completed(owner, root, expected, browser_status=None, inherited=()):
    result = subprocess.run(
        [owner, "--storage-root", "check-completed-run", ROOT_ID, str(root), RUN_ID],
        stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=5, pass_fds=inherited)
    require(result.returncode == (2 if expected == "retained" else 0),
            "Wrong completion command status: " + result.stderr + result.stdout)
    require(len(result.stdout) <= 256, "Completion report exceeded its bound")
    report = json.loads(result.stdout)
    keys = {"event", "outcome", "errno"} | ({"browserStatus"} if expected == "completed" else set())
    require(set(report) == keys and report["event"] == "storageOwnership" and report["outcome"] == expected
            and type(report["errno"]) is int and (report["errno"] > 0 if expected == "retained" else report["errno"] == 0),
            "Wrong completion report: " + result.stdout)
    if expected == "completed":
        require(type(report["browserStatus"]) is int and report["browserStatus"] == browser_status,
                "Wrong persisted browser status")
    return report


@contextmanager
def receipt_owner(owner, run, browser_arguments):
    """Hand real private pipes and independently opened lease/directory to the owner."""
    commands, events, control, reports = [os.pipe() for _ in range(4)]
    lease = os.open(run / "owner", os.O_RDWR | os.O_NOFOLLOW)
    directory = os.open(run, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    child = os.fork()
    if child == 0:
        try:
            sources = [fcntl.fcntl(descriptor, fcntl.F_DUPFD_CLOEXEC, 32)
                       for descriptor in (commands[0], events[1], control[0], reports[1], lease, directory)]
            for destination, source in zip((3, 4, 5, 6, 7, 8), sources):
                os.dup2(source, destination, inheritable=True)
            os.closerange(9, 65536)
            os.execve(owner, [owner, "--completion-receipt", RUN_ID, *browser_arguments],
                      {"PATH": "/usr/bin:/bin", "LANG": "C"})
        except BaseException:
            os._exit(126)
    identity = os.pidfd_open(child)
    for descriptor in (commands[0], events[1], control[0], reports[1], lease, directory):
        os.close(descriptor)
    try:
        ready, pending = read_frame(reports[0], b"", time.monotonic() + 5)
        require(ready.get("event") == "ready", "Receipt owner failed before browser birth")
        yield {"child": child, "identity": identity, "report": reports[0], "pending": pending,
               "events": events[0], "control": control[1]}
    finally:
        for descriptor in (commands[1], events[0], control[1], reports[0], identity):
            os.close(descriptor)


def complete(process, status):
    deadline = time.monotonic() + 10
    pending = process["pending"]
    while True:
        frame, pending = read_frame(process["report"], pending, deadline)
        if frame.get("event") == "writersStopped":
            require(frame == {"event": "writersStopped", "browserStatus": status, "faulted": False},
                    "Native owner did not confirm writer completion")
            break
    require(select.select([process["identity"]], [], [], max(0, deadline - time.monotonic()))[0],
            "Native receipt owner did not exit")
    child, outcome = os.waitpid(process["child"], 0)
    require(child == process["child"] and os.WIFEXITED(outcome) and os.WEXITSTATUS(outcome) == 0,
            "Native receipt owner failed after completion")


def execute(owner, writer, home, case):
    root = home / "storage"
    command(owner, root, "initialize", "initialized")
    command(owner, root, "create-run", "created", run_id=RUN_ID)
    run = root / RUN_ID
    if case == "not-started":
        check_completed(owner, root, "retained")
    else:
        browser = ["/usr/bin/false"] if case == "nonzero-browser" else ["/usr/bin/true"]
        status = 256 if case == "nonzero-browser" else 0
        if case == "signaled-browser":
            browser = ["/bin/sh", "-c", "kill -TERM $$"]
            status = signal.SIGTERM
        if case in ("active-owner", "owner-kill"):
            browser = [writer, str(run / "writer"), "hold"]
        with receipt_owner(owner, run, browser) as process:
            if case in ("active-owner", "owner-kill"):
                require(select.select([process["events"]], [], [], 5)[0]
                        and os.read(process["events"], 1) == b"R", "Writer did not acknowledge its flush")
                if case == "active-owner":
                    # Even a plausible record cannot replace an inactive lease.
                    receipt = run / "writers-stopped"
                    receipt.write_text(f"XRIO_WRITERS_STOPPED 1 {RUN_ID} 0\n")
                    receipt.chmod(0o600)
                    report = check_completed(owner, root, "retained")
                    require(report["errno"] in (errno.EAGAIN, errno.EWOULDBLOCK), "Active owner did not fail at its independent lock")
                else:
                    signal.pidfd_send_signal(process["identity"], signal.SIGKILL)
                    require(select.select([process["identity"]], [], [], 5)[0], "Killed owner did not exit")
                    child, outcome = os.waitpid(process["child"], 0)
                    require(child == process["child"] and os.WIFSIGNALED(outcome)
                            and os.WTERMSIG(outcome) == signal.SIGKILL, "Wrong killed-owner status")
                    require(not (run / "writers-stopped").exists(), "Killed owner fabricated completion")
                    (run / "writer").unlink()
                    deadline = time.monotonic() + 3
                    while not (run / "writer").exists() and time.monotonic() < deadline:
                        time.sleep(0.01)
                    require((run / "writer").exists(), "Negative control lost its surviving writer")
                    check_completed(owner, root, "retained")
            else:
                complete(process, status)
                receipt = run / "writers-stopped"
                original = receipt.read_bytes()
                additional = []
                if case == "missing-receipt":
                    receipt.unlink()
                elif case == "partial-receipt":
                    receipt.write_bytes(original[:-1])
                elif case == "wrong-receipt":
                    receipt.write_bytes(original.replace(RUN_ID.encode(), b"f" * 32))
                elif case == "unsafe-receipt":
                    receipt.chmod(0o644)
                elif case == "receipt-symlink":
                    receipt.rename(home / "foreign-receipt")
                    receipt.symlink_to(home / "foreign-receipt")
                elif case == "receipt-hardlink":
                    os.link(receipt, home / "foreign-receipt")
                elif case == "receipt-pipe":
                    receipt.unlink()
                    os.mkfifo(receipt, 0o600)
                elif case == "pending-record":
                    (run / "writers-stopped.pending").write_bytes(b"")
                elif case == "pending-symlink":
                    (run / "writers-stopped.pending").symlink_to(home / "missing")
                elif case in ("empty-lease", "changed-lease"):
                    (run / "owner").write_bytes(b"" if case == "empty-lease" else b"unrelated")
                elif case == "inherited-lease-lock":
                    lease = os.open(run / "owner", os.O_RDWR | os.O_NOFOLLOW)
                    additional.append(lease)
                    fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
                try:
                    if case == "status-corpus":
                        status_corpus(owner, root, receipt)
                    elif case == "record-corpus":
                        record_corpus(owner, root, receipt, original)
                    else:
                        expected = "completed" if case in ("normal", "nonzero-browser", "signaled-browser") else "retained"
                        before = {path: path.read_bytes() for path in run.iterdir()
                                  if path.is_file() and not path.is_symlink()}
                        check_completed(owner, root, expected, status, tuple(additional))
                        require(all(path.read_bytes() == value for path, value in before.items()),
                                "Completion admission changed the owner's records")
                        if (home / "foreign-receipt").exists():
                            require((home / "foreign-receipt").read_bytes() == original,
                                    "Completion admission changed the foreign receipt")
                finally:
                    for descriptor in additional:
                        os.close(descriptor)
    require((run / "profile").is_dir(), "Completion admission removed the profile")
    print(json.dumps({"case": case, "completed": case in ("normal", "nonzero-browser", "signaled-browser"),
                      "storageRemoved": False}), flush=True)


def status_corpus(owner, root, receipt):
    """Generate the documented Linux terminal status language independently."""
    generator = random.Random(45)
    valid = sorted({0, 256, 65280} | {generator.randrange(256) * 256 for _ in range(32)}
                   | set(range(1, 65)) | {128 + number for number in range(1, 65)})
    terminal = set(range(0, 65536, 256)) | set(range(1, 65)) | set(range(129, 193))
    invalid = {str(value) for value in (65, 127, 128, 193, 255, 257, 32767, 65535, 65536)}
    invalid |= {str(value) for value in (generator.randrange(65536) for _ in range(64)) if value not in terminal}
    invalid |= {"", "00", "01", "-1", "+0", " 0", "0 ", "0x0", "1.0", "999999999999999999", "0\n0", "０"}
    for value in valid:
        receipt.write_text(f"XRIO_WRITERS_STOPPED 1 {RUN_ID} {value}\n")
        check_completed(owner, root, "completed", value)
    for value in sorted(invalid):
        receipt.write_text(f"XRIO_WRITERS_STOPPED 1 {RUN_ID} {value}\n")
        check_completed(owner, root, "retained")
    print(json.dumps({"case": "generated-statuses", "valid": len(valid), "invalid": len(invalid)}), flush=True)


def record_corpus(owner, root, receipt, original):
    generator = random.Random(46)
    # Mutate only the fixed header, run identity and final newline. Statuses have
    # their separate language corpus because some changed status bytes are valid.
    positions = list(range(len(original) - 2)) + [len(original) - 1]
    for _ in range(64):
        changed = bytearray(original)
        position = generator.choice(positions)
        changed[position] ^= generator.randrange(1, 256)
        receipt.write_bytes(changed)
        check_completed(owner, root, "retained")
    receipt.write_bytes(original)
    check_completed(owner, root, "completed", 0)
    print(json.dumps({"case": "generated-receipts", "invalid": 64}), flush=True)


def mounted_completion(owner, home, case):
    require(home.is_absolute() and home.is_dir() and home.stat().st_uid == os.getuid()
            and stat.S_IMODE(home.stat().st_mode) == 0o700, "Mount control needs a private daemon-mounted home")
    root = home / "storage"
    run = root / RUN_ID
    if case == "prepare-record-mount":
        require(not list(home.iterdir()), "Mount control refuses an existing fixture")
        command(owner, root, "initialize", "initialized")
        command(owner, root, "create-run", "created", run_id=RUN_ID)
        with receipt_owner(owner, run, ["/usr/bin/true"]) as process:
            complete(process, 0)
        (run / "profile/unrelated").write_bytes(b"keep")
        check_completed(owner, root, "completed", 0)
    else:
        record = {"mounted-root-record": root / "root", "mounted-run-record": run / "identity",
                  "mounted-owner-lease": run / "owner", "mounted-completion-receipt": run / "writers-stopped"}[case]
        escaped = str(record).replace("\\", "\\134").replace(" ", "\\040").replace("\t", "\\011").replace("\n", "\\012")
        require(any(line.split()[4] == escaped for line in Path("/proc/self/mountinfo").read_text().splitlines()),
                "The tested completion record is not a real mount point")
        preserved = {path: path.read_bytes() for path in
                     (root / "root", run / "identity", run / "owner", run / "writers-stopped", run / "profile/unrelated")}
        report = check_completed(owner, root, "retained")
        require(report["errno"] == errno.EXDEV, "Completion mount did not fail at mount-crossing admission")
        require(all(path.read_bytes() == value for path, value in preserved.items()),
                "Rejected completion admission changed fixture data")
    print(json.dumps({"case": case, "storageRemoved": False}), flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--owner", required=True)
    parser.add_argument("--writer", required=True)
    parser.add_argument("--case", choices=CASES + MOUNT_CASES + ("suite",), default="normal")
    parser.add_argument("--mounted-home", type=Path)
    arguments = parser.parse_args()
    for case in CASES if arguments.case == "suite" else (arguments.case,):
        with own_children() as home:
            owner = str(Path(arguments.owner).resolve(strict=True))
            writer = str(Path(arguments.writer).resolve(strict=True))
            if case in MOUNT_CASES:
                require(arguments.mounted_home is not None, "Mount control needs --mounted-home")
                mounted_completion(owner, arguments.mounted_home, case)
            else:
                execute(owner, writer, home, case)
        assert_no_children()


if __name__ == "__main__":
    main()
