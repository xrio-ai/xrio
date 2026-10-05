#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Launch a real native owner from admitted Run identity without inherited authority files."""

import argparse
import errno
from contextlib import contextmanager
import fcntl
import json
import os
import select
import subprocess
import shutil
import signal
from pathlib import Path
import time

from BrowserOwner import read_frame
from BrowserOwnerNode import parent_frame
from FixtureOwner import assert_no_children, own_children, require
from StorageCompletion import complete
from StorageOwnership import command, ROOT_ID, RUN_ID
from StorageRetirement import retire


POSITIVE_CASES = ("normal", "nonzero-browser", "signaled-browser", "foreign-inherited", "concurrent-runs", "active-reuse", "owner-kill", "node-parent-wait", "node-parent-kill")
NEGATIVE_CASES = ("empty-root-inherited", "wrong-root-id", "wrong-run-id", "malformed-root-id", "malformed-run-id", "dot-path",
                  "root-symlink", "run-symlink", "copied-root", "copied-run", "unsafe-parent", "unsafe-root", "unsafe-run",
                  "unsafe-profile", "missing-profile", "root-record-symlink", "run-record-symlink", "lease-symlink",
                  "lease-hardlink", "lease-pipe", "unsafe-lease", "unmarked-run", "retired-entry", "pending-retired-entry",
                  "existing-completion", "pending-completion", "used-lease", "locked-empty-lease")


@contextmanager
def owned_owner(owner, root, browser_arguments, case="normal", expected_ready=True, run_id=RUN_ID, prepare_child=None, before_ready=None):
    commands, events, control, reports = [os.pipe() for _ in range(4)]
    inherited = ()
    if case in ("empty-root-inherited", "foreign-inherited"):
        supplied = root / run_id if case == "empty-root-inherited" else root.parent / "foreign"
        inherited = (os.open(supplied / "owner", os.O_RDWR | os.O_NOFOLLOW),
                     os.open(supplied, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW))
    child = os.fork()
    if child == 0:
        try:
            sources = [fcntl.fcntl(descriptor, fcntl.F_DUPFD_CLOEXEC, 20)
                       for descriptor in (commands[0], events[1], control[0], reports[1], *inherited)]
            for destination, source in zip((3, 4, 5, 6, 7, 8), sources):
                os.dup2(source, destination, inheritable=True)
            # This interface supplies no lease or directory. Native admission
            # must open its own capabilities before browser birth.
            os.closerange(9 if inherited else 7, 65536)
            path = "" if case == "empty-root-inherited" else str(root) + "/../storage" if case == "dot-path" else str(root)
            root_id = "f" * 32 if case == "wrong-root-id" else "UPPER" if case == "malformed-root-id" else ROOT_ID
            identity = "f" * 32 if case == "wrong-run-id" else "UPPER" if case == "malformed-run-id" else run_id
            if prepare_child is not None:
                prepare_child()
            os.execve(owner, [owner, "--owned-run", root_id, path, identity, *browser_arguments],
                      {"PATH": "/usr/bin:/bin", "LANG": "C"})
        except BaseException:
            os._exit(126)
    identity = os.pidfd_open(child)
    for descriptor in (commands[0], events[1], control[0], reports[1], *inherited):
        os.close(descriptor)
    try:
        if before_ready is not None:
            before_ready(child)
        ready, pending = read_frame(reports[0], b"", time.monotonic() + 5)
        require(ready.get("event") == ("ready" if expected_ready else "error"),
                "Wrong owned Run birth outcome: " + json.dumps(ready))
        yield {"ready": ready, "child": child, "identity": identity, "report": reports[0], "pending": pending,
               "events": events[0], "control": control[1]}
    finally:
        for descriptor in (commands[1], events[0], control[1], reports[0], identity):
            os.close(descriptor)



MOUNT_CASES = ("prepare-record-mount", "mounted-root-record", "mounted-run-record", "mounted-owner-lease")


def rejected(owner, root, case):
    with owned_owner(owner, root, ["/usr/bin/true"], case, expected_ready=False) as process:
        report = process["ready"]
        require(set(report) == {"event", "operation", "errno"} and report["operation"] == "beginOwnedRun"
                and type(report["errno"]) is int and report["errno"] > 0, "Wrong owned-launch rejection")
        if case == "empty-root-inherited":
            require(report["errno"] == errno.EINVAL, "Invalid owned root fell back to inherited authority")
        require(select.select([process["identity"]], [], [], 5)[0], "Rejected helper did not exit")
        child, status = os.waitpid(process["child"], 0)
        require(child == process["child"] and os.WIFEXITED(status) and os.WEXITSTATUS(status) == 2,
                "Rejected owned launch did not exit before birth")
    return report


def reject_fixture(owner, root, run, home, case):
    locks = []
    try:
        if case in ("unsafe-parent", "unsafe-root", "unsafe-run", "unsafe-profile"):
            {"unsafe-parent": home, "unsafe-root": root, "unsafe-run": run, "unsafe-profile": run / "profile"}[case].chmod(0o755)
        elif case in ("root-symlink", "run-symlink", "copied-root", "copied-run"):
            original = root if case in ("root-symlink", "copied-root") else run
            original.rename(home / "original")
            if case.endswith("symlink"):
                original.symlink_to(home / "original", target_is_directory=True)
            else:
                shutil.copytree(home / "original", original)
        elif case == "missing-profile":
            (run / "profile").rmdir()
        elif case in ("root-record-symlink", "run-record-symlink", "lease-symlink"):
            entry = root / "root" if case == "root-record-symlink" else run / ("identity" if case == "run-record-symlink" else "owner")
            entry.rename(home / "foreign-record")
            entry.symlink_to(home / "foreign-record")
        elif case == "lease-hardlink":
            os.link(run / "owner", home / "foreign-record")
        elif case == "lease-pipe":
            (run / "owner").unlink()
            os.mkfifo(run / "owner", 0o600)
        elif case == "unsafe-lease":
            (run / "owner").chmod(0o644)
        elif case == "unmarked-run":
            (run / "identity").unlink()
        elif case in ("retired-entry", "pending-retired-entry"):
            (root / ("retired-" + RUN_ID + (".pending" if case == "pending-retired-entry" else ""))).write_bytes(b"retained proof")
        elif case == "existing-completion":
            with owned_owner(owner, root, ["/usr/bin/true"]) as process:
                complete(process, 0)
        elif case == "pending-completion":
            (run / "writers-stopped.pending").symlink_to(home / "missing")
        elif case == "used-lease":
            (run / "owner").write_text(f"XRIO_BROWSER_OWNER 1 {RUN_ID}\n")
        elif case == "locked-empty-lease":
            descriptor = os.open(run / "owner", os.O_RDWR | os.O_NOFOLLOW)
            locks.append(descriptor)
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        before = {path: path.read_bytes() for path in home.rglob("*") if path.is_file()}
        rejected(owner, root, case)
        assert_no_children()
        require(all(path.exists() and path.read_bytes() == value for path, value in before.items()),
                "Rejected owned launch changed retained or foreign bytes")
    finally:
        for descriptor in locks:
            os.close(descriptor)
    print(json.dumps({"case": case, "nativeAdmission": False, "storageRemoved": False}), flush=True)



def node_parent(owner, writer, root, run, mode):
    marker = run / "writer"
    parent = subprocess.Popen(["node", "packages/driver/test/OwnerParent.ts", owner, writer, str(marker), mode,
                               ROOT_ID, str(root), RUN_ID], stdout=subprocess.PIPE)
    identity = os.pidfd_open(parent.pid)
    helper_identity = None
    try:
        ready = parent_frame(parent.stdout)
        require(set(ready) == {"ownerPid", "browserPid"}
                and all(type(value) is int and 0 < value <= 2147483647 for value in ready.values()),
                "Node parent supplied invalid process identity")
        helper_identity = os.pidfd_open(ready["ownerPid"])
        require(marker.stat().st_size > 0, "Real Node-owned writer acknowledgement lost its bytes")
        if mode == "kill":
            signal.pidfd_send_signal(identity, signal.SIGKILL)
            require(parent.wait(timeout=5) == -signal.SIGKILL, "Node parent did not actually die")
            require(select.select([helper_identity], [], [], 10)[0], "Native owner did not retire after Node loss")
            child, status = os.waitpid(ready["ownerPid"], 0)
            require(child == ready["ownerPid"] and os.WIFEXITED(status) and os.WEXITSTATUS(status) == 0,
                    "Native owner failed after actual Node loss")
        else:
            require(parent_frame(parent.stdout) == {"browserPid": ready["browserPid"], "browserStatus": signal.SIGTERM},
                    "Node completion disagrees with the actual native barrier")
            require(parent.wait(timeout=5) == 0, "Node completion parent did not exit successfully")
        assert_no_children()
        require((run / "writers-stopped").read_text() == f"XRIO_WRITERS_STOPPED 1 {RUN_ID} {signal.SIGTERM}\n",
                "Actual Node control did not preserve matching durable completion")
    finally:
        if parent.poll() is None:
            signal.pidfd_send_signal(identity, signal.SIGKILL)
            parent.wait(timeout=5)
        if parent.stdout is not None:
            parent.stdout.close()
        if helper_identity is not None:
            os.close(helper_identity)
        os.close(identity)

def acknowledge(process):
    require(select.select([process["events"]], [], [], 5)[0] and os.read(process["events"], 1) == b"R",
            "Actual detached writer did not acknowledge its flush")


def allocate(owner, home):
    root = home / "storage"
    command(owner, root, "initialize", "initialized")
    command(owner, root, "create-run", "created", run_id=RUN_ID)
    command(owner, root, "create-run", "created", run_id="0" * 32)
    run = root / RUN_ID
    preserved = {root / "root": (root / "root").read_bytes(), root / "unrelated": b"keep root data",
                 root / ("0" * 32) / "profile/data": b"keep neighboring Run"}
    for path, contents in preserved.items():
        if not path.exists():
            path.write_bytes(contents)
    return root, run, preserved


def execute(owner, writer, home, case):
    root, run, preserved = allocate(owner, home)
    if case in NEGATIVE_CASES:
        reject_fixture(owner, root, run, home, case)
        return
    if case.startswith("node-parent-"):
        node_parent(owner, writer, root, run, case.removeprefix("node-parent-"))
        retire(owner, root, "removed", signal.SIGTERM)
        require(not run.exists() and all(path.read_bytes() == value for path, value in preserved.items()),
                "Real Node-owned removal changed unrelated data")
        print(json.dumps({"case": case, "nativeAdmission": True, "storageRemoved": True}), flush=True)
        return
    if case == "foreign-inherited":
        foreign = home / "foreign"
        foreign.mkdir(mode=0o700)
        (foreign / "owner").write_bytes(b"")
        (foreign / "owner").chmod(0o600)
        preserved[foreign / "owner"] = b""
    if case == "concurrent-runs":
        command(owner, root, "create-run", "created", run_id="f" * 32)
    status = 256 if case == "nonzero-browser" else signal.SIGTERM if case in ("signaled-browser", "concurrent-runs", "active-reuse") else 0
    browser = ["/usr/bin/false"] if case == "nonzero-browser" else ["/bin/sh", "-c", "kill -TERM $$"] if case == "signaled-browser" else [writer, str(run / "writer"), "hold"] if case in ("concurrent-runs", "active-reuse", "owner-kill") else ["/usr/bin/true"]
    with owned_owner(owner, root, browser, case) as process:
        if case in ("concurrent-runs", "active-reuse", "owner-kill"):
            acknowledge(process)
        if case == "active-reuse":
            before = {path: path.read_bytes() for path in (root / "root", run / "identity", run / "owner")}
            rejected(owner, root, "normal")
            require(all(path.read_bytes() == value for path, value in before.items()), "Active reuse changed authority")
            os.write(process["control"], b"S")
        elif case == "concurrent-runs":
            second = root / ("f" * 32)
            with owned_owner(owner, root, [writer, str(second / "writer"), "hold"], run_id="f" * 32) as other:
                acknowledge(other)
                os.write(other["control"], b"S")
                complete(other, signal.SIGTERM)
            os.write(process["control"], b"S")
        elif case == "owner-kill":
            signal.pidfd_send_signal(process["identity"], signal.SIGKILL)
            child, result = os.waitpid(process["child"], 0)
            require(child == process["child"] and os.WIFSIGNALED(result) and os.WTERMSIG(result) == signal.SIGKILL,
                    "Owned helper was not actually killed")
            (run / "writer").unlink()
            deadline = time.monotonic() + 3
            while not (run / "writer").exists() and time.monotonic() < deadline:
                time.sleep(0.01)
            require((run / "writer").exists() and not (run / "writers-stopped").exists(),
                    "Owner-loss negative lost its surviving writer")
            retire(owner, root, "retained")
            require(run.is_dir() and not (root / ("retired-" + RUN_ID)).exists()
                    and all(path.read_bytes() == value for path, value in preserved.items()),
                    "Owner-loss negative removed uncertain or foreign data")
            print(json.dumps({"case": case, "nativeAdmission": True, "storageRemoved": False}), flush=True)
            return
        complete(process, status)
    require((run / "owner").read_text() == f"XRIO_BROWSER_OWNER 1 {RUN_ID}\n"
            and (run / "writers-stopped").read_text() == f"XRIO_WRITERS_STOPPED 1 {RUN_ID} {status}\n",
            "Owned launch did not publish matching native authority")
    retire(owner, root, "removed", status)
    require(not run.exists() and all(path.read_bytes() == value for path, value in preserved.items()),
            "Owned launch did not retain an independently removable Run or foreign data")
    print(json.dumps({"case": case, "nativeAdmission": True, "storageRemoved": True}), flush=True)


def mounted(owner, home, case):
    root = home / "storage"
    if case == "prepare-record-mount":
        root, run, _ = allocate(owner, home)
        (run / "profile/data").write_bytes(b"keep unstarted browser data")
    else:
        target = root / "root" if case == "mounted-root-record" else root / RUN_ID / ("identity" if case == "mounted-run-record" else "owner")
        require(any(line.split()[4] == str(target) for line in Path("/proc/self/mountinfo").read_text().splitlines()),
                "Owned-launch authority control has no real mount")
        before = {path: path.read_bytes() for path in home.rglob("*") if path.is_file()}
        require(rejected(owner, root, case)["errno"] == errno.EXDEV, "Mounted authority did not reject before birth")
        require(all(path.read_bytes() == value for path, value in before.items()), "Mounted authority admission changed files")
    print(json.dumps({"case": case, "mountBoundary": True}), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--owner", required=True)
    parser.add_argument("--writer", required=True)
    parser.add_argument("--case", choices=POSITIVE_CASES + NEGATIVE_CASES + MOUNT_CASES + ("suite",), default="normal")
    parser.add_argument("--mounted-home", type=Path)
    arguments = parser.parse_args()
    if arguments.case in MOUNT_CASES:
        require(arguments.mounted_home is not None, "Mount controls require their contained fixture")
        with own_children():
            mounted(arguments.owner, arguments.mounted_home, arguments.case)
        assert_no_children()
        raise SystemExit(0)
    for case in POSITIVE_CASES + NEGATIVE_CASES if arguments.case == "suite" else (arguments.case,):
        with own_children() as home:
            execute(str(Path(arguments.owner).resolve(strict=True)), str(Path(arguments.writer).resolve(strict=True)), home, case)
        assert_no_children()
