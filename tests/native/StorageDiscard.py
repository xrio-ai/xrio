#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Discard positively admitted unstarted Runs without fabricating browser status."""

import argparse
import ctypes
import errno
import fcntl
import json
import os
from pathlib import Path
import random
import resource
import shutil
import signal
import subprocess
import time

from BrowserOwnerReceipt import fill_private_tmpfs
from FixtureOwner import assert_no_children, deny_directory_sync, own_children, require
from StorageAcknowledgment import snapshot
from StorageCompletion import complete
from StorageOwnerLaunch import acknowledge, allocate, owned_owner, rejected
from StorageOwnership import ROOT_ID, RUN_ID, command
from StorageRetirement import interrupt_removal, retire

NEGATIVES = ("used-lease", "existing-completion", "pending-completion", "locked-empty-lease",
             "unsafe-parent", "unsafe-root", "unsafe-run", "unsafe-profile", "missing-profile",
             "unmarked-run", "copied-run", "lease-symlink", "lease-hardlink", "lease-pipe",
             "unsafe-lease", "profile-symlink", "retired-entry", "retired-pending", "wrong-root-id", "locked-parent", "locked-root")
PROOF_NEGATIVES = ("wrong-proof-tag", "wrong-proof-root", "wrong-proof-run", "bad-device", "bad-inode",
                   "fabricated-status", "extra-bytes", "missing-newline", "unsafe-proof", "proof-hardlink", "proof-symlink", "proof-pipe")
PARTIAL_NEGATIVES = ("partial-used-lease", "partial-completion", "copied-partial-run", "partial-pending", "partial-unsafe-profile")
CASES = ("normal", "data-symlinks", "launch-after-discard", "partial-removal", "interruption", "completed-writer", "active-writer",
         "owner-kill", "ack-sync-denied", "discard-report-loss", "ack-report-loss", "unknown-absence",
         "malformed-pending", "launch-handoff") + NEGATIVES + PROOF_NEGATIVES + PARTIAL_NEGATIVES


def record_discard(home, root_id=ROOT_ID):
    """Persist the test caller's admitted status-free result outside native payload."""
    contents = f"XRIO_TEST_DISCARDED 1 {root_id} {RUN_ID}\n".encode()
    name = home / ("discard-observed-" + RUN_ID)
    if name.exists():
        require(name.read_bytes() == contents, "Fixture discard record changed identity")
    else:
        descriptor = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_CLOEXEC | os.O_NOFOLLOW, 0o600)
        try:
            require(os.write(descriptor, contents) == len(contents), "Fixture discard recording was incomplete")
            os.fsync(descriptor)
        finally: os.close(descriptor)
        directory = os.open(home, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        try: os.fsync(directory)
        finally: os.close(directory)


def discard(owner, root, expected="discarded", action="discard-run", limit=None, deny_sync=False, root_id=ROOT_ID):
    def prepare():
        if limit is not None:
            resource.setrlimit(resource.RLIMIT_FSIZE, (limit, limit))
        if deny_sync:
            deny_directory_sync()
    result = subprocess.run([owner, "--storage-root", action, root_id, str(root), RUN_ID],
                            stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=5, preexec_fn=prepare)
    require(result.returncode == (2 if expected == "retained" else 0), "Wrong discard exit: " + result.stdout + result.stderr)
    report = json.loads(result.stdout)
    require(len(result.stdout) <= 256 and set(report) == {"event", "outcome", "errno"}
            and report["event"] == "storageOwnership" and report["outcome"] == expected
            and type(report["errno"]) is int and (report["errno"] > 0 if expected == "retained" else report["errno"] == 0),
            "Discard report fabricated status or contradicted native result")
    if expected == "discarded": record_discard(root.parent, root_id)
    return report


def acknowledge_discard(owner, root, expected="discard-acknowledged", **options):
    return discard(owner, root, expected, action="acknowledge-discard", **options)


def no_change(owner, root, home, **options):
    before = snapshot(home)
    discard(owner, root, "retained", **options)
    require(snapshot(home) == before, "Rejected discard mutated authority or unrelated data")


def lost_report(owner, root, action):
    reader, writer = os.pipe()
    os.close(reader)
    try:
        result = subprocess.run([owner, "--storage-root", action, ROOT_ID, str(root), RUN_ID],
                                stdin=subprocess.DEVNULL, stdout=writer, stderr=subprocess.PIPE, timeout=5)
        require(result.returncode == 2, "Actual lost report did not return uncertainty")
    finally:
        os.close(writer)


def negative(owner, root, run, home, case):
    lock = None
    try:
        if case == "used-lease": (run / "owner").write_text("XRIO_BROWSER_OWNER 1 " + RUN_ID + "\n")
        elif case in ("existing-completion", "pending-completion"):
            (run / ("writers-stopped" + (".pending" if case == "pending-completion" else ""))).write_bytes(b"uncertain writers")
        elif case.startswith("unsafe-"):
            {"unsafe-parent": home, "unsafe-root": root, "unsafe-run": run, "unsafe-profile": run / "profile", "unsafe-lease": run / "owner"}[case].chmod(0o644 if case == "unsafe-lease" else 0o755)
        elif case == "missing-profile": shutil.rmtree(run / "profile")
        elif case == "unmarked-run": (run / "identity").unlink()
        elif case == "copied-run":
            run.rename(home / "original")
            shutil.copytree(home / "original", run)
        elif case == "lease-symlink":
            (run / "owner").rename(home / "foreign-owner")
            (run / "owner").symlink_to(home / "foreign-owner")
        elif case == "lease-hardlink": os.link(run / "owner", home / "foreign-owner")
        elif case == "lease-pipe":
            (run / "owner").unlink()
            os.mkfifo(run / "owner", 0o600)
        elif case == "profile-symlink":
            (run / "profile").rename(home / "foreign-profile")
            (run / "profile").symlink_to(home / "foreign-profile", target_is_directory=True)
        elif case in ("retired-entry", "retired-pending"):
            (root / ("retired-" + RUN_ID + (".pending" if case.endswith("pending") else ""))).write_bytes(b"wrong authority family")
        elif case in ("locked-parent", "locked-root", "locked-empty-lease"):
            lock = os.open(home if case == "locked-parent" else root / "root" if case == "locked-root" else run / "owner", os.O_RDONLY | os.O_NOFOLLOW)
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        no_change(owner, root, home, root_id="f" * 32 if case == "wrong-root-id" else ROOT_ID)
    finally:
        if lock is not None: os.close(lock)


def proof_negative(owner, root, run, home, case):
    discard(owner, root)
    proof = root / ("discarded-" + RUN_ID)
    if case in ("wrong-proof-tag", "wrong-proof-root", "wrong-proof-run", "bad-device", "bad-inode", "fabricated-status", "extra-bytes", "missing-newline"):
        fields = proof.read_text().split()
        if case == "wrong-proof-tag": fields[0] = "XRIO_STORAGE_RETIRED"
        elif case == "wrong-proof-root": fields[2] = "f" * 32
        elif case == "wrong-proof-run": fields[3] = "f" * 32
        elif case == "bad-device": fields[4] = "00"
        elif case == "bad-inode": fields[5] = "18446744073709551616"
        elif case == "fabricated-status": fields.append("0")
        proof.write_text(" ".join(fields) + ("" if case == "missing-newline" else "\n") + ("extra" if case == "extra-bytes" else ""))
    elif case == "unsafe-proof": proof.chmod(0o644)
    elif case == "proof-hardlink": os.link(proof, home / "foreign-proof")
    elif case == "proof-symlink":
        proof.rename(home / "foreign-proof")
        proof.symlink_to(home / "foreign-proof")
    elif case == "proof-pipe":
        proof.unlink()
        os.mkfifo(proof, 0o600)
    before = snapshot(home)
    discard(owner, root, "retained")
    acknowledge_discard(owner, root, "retained")
    require(snapshot(home) == before, "Malformed discard proof changed retained authority")


class Registers(ctypes.Structure):
    _fields_ = [(name, ctypes.c_ulonglong) for name in (
        "r15", "r14", "r13", "r12", "rbp", "rbx", "r11", "r10", "r9", "r8", "rax", "rcx", "rdx", "rsi", "rdi",
        "orig_rax", "rip", "cs", "eflags", "rsp", "ss", "fs_base", "gs_base", "ds", "es", "fs", "gs")]


def trace(request, child, data=0):
    library = ctypes.CDLL(None, use_errno=True)
    library.ptrace.restype = ctypes.c_long
    result = library.ptrace(ctypes.c_ulong(request), ctypes.c_ulong(child), ctypes.c_void_p(0), data)
    require(result != -1, "Exact-child trace operation failed: " + str(ctypes.get_errno()))


def prepare_trace():
    trace(0, 0)
    os.kill(os.getpid(), signal.SIGSTOP)


def paused_handoff(owner, root, child):
    require(os.uname().machine == "x86_64", "Handoff trace requires the pinned Linux x86_64 fixture")
    observed, status = os.waitpid(child, 0)
    require(observed == child and os.WIFSTOPPED(status), "Trace child never stopped before exec")
    trace(0x4200, child, ctypes.c_void_p(0x100001))  # TRACESYSGOOD and EXITKILL
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        trace(24, child)  # PTRACE_SYSCALL, continuing only this exact child
        while time.monotonic() < deadline:
            observed, status = os.waitpid(child, os.WNOHANG | 0x40000000)
            if observed == child: break
            time.sleep(0.001)
        require(observed == child and os.WIFSTOPPED(status), "Native launch exited before the handoff control")
        if os.WSTOPSIG(status) != signal.SIGTRAP | 0x80: continue
        registers = Registers()
        trace(12, child, ctypes.byref(registers))
        if registers.orig_rax == 73 and registers.rdi == 7 and registers.rax == (1 << 64) - errno.ENOSYS:
            intercepted = Path(f"/proc/{child}/fd/7").stat()
            lease = (root / RUN_ID / "owner").stat()
            if (intercepted.st_dev, intercepted.st_ino) != (lease.st_dev, lease.st_ino):
                continue
            require((root / RUN_ID / "owner").read_bytes() == b"", "Lease was already marked before paused admission")
            before = snapshot(root.parent)
            require(discard(owner, root, "retained")["errno"] in (errno.EWOULDBLOCK, errno.EAGAIN),
                    "Paused launch did not retain common Root lock authority")
            require(snapshot(root.parent) == before, "Discard raced the captured launch capabilities")
            trace(17, child)  # PTRACE_DETACH resumes the intercepted flock
            print(json.dumps({"case": "launch-handoff-paused", "emptyLease": True, "discardRetained": True}), flush=True)
            return
    require(False, "Native lease handoff was not observed before the trace deadline")


def execute(owner, writer, home, case):
    root, run, preserved = allocate(owner, home)
    (run / "profile/data").write_bytes(b"unstarted allocation")
    proof = root / ("discarded-" + RUN_ID)
    if case == "leaked-child":
        leaked = subprocess.Popen(["/usr/bin/sleep", "30"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                  stderr=subprocess.DEVNULL)
        require(leaked.poll() is None, "Leak control did not start an owned live child")
        print("LEAK_CONTROL_READY", flush=True)
    elif case in NEGATIVES: negative(owner, root, run, home, case)
    elif case in PROOF_NEGATIVES: proof_negative(owner, root, run, home, case)
    elif case in PARTIAL_NEGATIVES:
        blocked = run / "profile/blocked"
        blocked.mkdir(mode=0o700)
        (blocked / "data").write_bytes(b"keep partial payload")
        blocked.chmod(0o500)
        try:
            discard(owner, root, "retained")
            require(proof.is_file() and run.is_dir(), "Partial rejection lacked published real authority")
        finally: blocked.chmod(0o700)
        if case == "partial-used-lease":
            (run / "owner").write_text("XRIO_BROWSER_OWNER 1 " + RUN_ID + "\n")
            (run / "owner").chmod(0o600)
        elif case == "partial-completion":
            (run / "writers-stopped").write_text("XRIO_WRITERS_STOPPED 1 " + RUN_ID + " 0\n")
            (run / "writers-stopped").chmod(0o600)
        elif case == "copied-partial-run":
            run.rename(home / "original-partial")
            shutil.copytree(home / "original-partial", run)
        elif case == "partial-pending":
            (root / ("discarded-" + RUN_ID + ".pending")).write_bytes(b"unknown pending authority")
        else: (run / "profile").chmod(0o755)
        no_change(owner, root, home)
    elif case in ("active-writer", "owner-kill", "completed-writer", "launch-handoff"):
        traced = case == "launch-handoff"
        with owned_owner(owner, root, ["/usr/bin/true"] if case in ("completed-writer", "launch-handoff") else [writer, str(run / "writer"), "hold"],
                         prepare_child=prepare_trace if traced else None,
                         before_ready=(lambda child: paused_handoff(owner, root, child)) if traced else None) as process:
            if case in ("active-writer", "owner-kill"):
                acknowledge(process)
                if case == "owner-kill":
                    signal.pidfd_send_signal(process["identity"], signal.SIGKILL)
                    child, status = os.waitpid(process["child"], 0)
                    require(child == process["child"] and os.WIFSIGNALED(status), "Owner did not actually die")
                    (run / "writer").unlink()
                    deadline = time.monotonic() + 3
                    while not (run / "writer").exists() and time.monotonic() < deadline: time.sleep(0.01)
                    require((run / "writer").exists(), "Uncertain owner lost its actual surviving writer")
                before = {path: path.read_bytes() for path in (run / "owner", run / "identity", run / "profile/data")}
                discard(owner, root, "retained")
                require(all(path.read_bytes() == value for path, value in before.items()) and not proof.exists(),
                        "Active or uncertain writer was discarded")
                if case == "active-writer":
                    os.write(process["control"], b"S")
                    complete(process, signal.SIGTERM)
            else: complete(process, 0)
        if case in ("completed-writer", "launch-handoff"):
            no_change(owner, root, home)
            retire(owner, root, "removed")
            before = snapshot(home)
            acknowledge_discard(owner, root, "retained")
            require(snapshot(home) == before, "Discard acknowledgment consumed completed-writer proof")
    elif case in ("partial-removal", "interruption"):
        blocked = run / "profile/nested"
        blocked.mkdir(mode=0o700)
        (blocked / "data").write_bytes(b"retain readable partial payload")
        if case == "interruption": interrupt_removal(owner, root, run, "discard-run", "discarded-")
        else:
            blocked.chmod(0o500)
            try:
                require(discard(owner, root, "retained")["errno"] == errno.EACCES and proof.is_file()
                        and (blocked / "data").read_bytes() == b"retain readable partial payload", "No real partial discard was retained")
                before = snapshot(home)
                acknowledge_discard(owner, root, "retained")
                require(snapshot(home) == before, "Partial discard was acknowledged early")
            finally: blocked.chmod(0o700)
        discard(owner, root)
        acknowledge_discard(owner, root)
        require(not run.exists() and not proof.exists(), "Fresh-helper partial discard did not resolve")
    elif case.startswith("write-cut:"):
        metadata = run.stat()
        expected = f"XRIO_STORAGE_DISCARDED 1 {ROOT_ID} {RUN_ID} {metadata.st_dev} {metadata.st_ino}\n".encode()
        limit = len(expected) * int(case.split(":")[1]) // 128
        require(discard(owner, root, "retained", limit=limit)["errno"] == errno.EFBIG
                and (root / ("discarded-" + RUN_ID + ".pending")).read_bytes() == expected[:limit],
                "Partial discard publication did not preserve its exact actual write cut")
        require(run.is_dir() and (run / "profile/data").read_bytes() == b"unstarted allocation" and not proof.exists(),
                "Failed discard publication unlinked payload")
        discard(owner, root)
        acknowledge_discard(owner, root)
    elif case == "disk-full":
        fill_private_tmpfs(home)
        try:
            require(discard(owner, root, "retained")["errno"] == errno.ENOSPC and run.is_dir() and not proof.exists()
                    and (run / "profile/data").read_bytes() == b"unstarted allocation",
                    "Full private filesystem authorized payload removal")
        finally: (home / "filler").unlink()
        discard(owner, root)
        acknowledge_discard(owner, root)
    elif case == "malformed-pending":
        pending = root / ("discarded-" + RUN_ID + ".pending")
        pending.write_bytes(b"untrusted prefix")
        pending.chmod(0o600)
        no_change(owner, root, home)
    elif case == "unknown-absence":
        no_change(owner, root, home, root_id="f" * 32)
        command(owner, root, "discard-run", "retained", run_id="f" * 32)
        before = snapshot(home)
        command(owner, root, "acknowledge-discard", "discard-acknowledged", run_id="f" * 32)
        require(snapshot(home) == before, "Status-free unknown absence changed another Run")
    else:
        if case == "data-symlinks":
            foreign = home / "foreign"
            foreign.mkdir(mode=0o700)
            (foreign / "data").write_bytes(b"preserve foreign payload")
            preserved[foreign / "data"] = b"preserve foreign payload"
            (run / "profile/link").symlink_to(foreign / "data")
            (run / "profile/directory-link").symlink_to(foreign, target_is_directory=True)
        if case == "discard-report-loss": lost_report(owner, root, "discard-run")
        else: discard(owner, root)
        require(not run.exists() and proof.is_file() and len(proof.read_text().split()) == 6
                and proof.read_text().startswith("XRIO_STORAGE_DISCARDED 1 " + ROOT_ID + " " + RUN_ID + " "),
                "Unstarted discard lost its exact status-free recovery proof")
        if case == "launch-after-discard": rejected(owner, root, "normal")
        before = snapshot(home)
        retire(owner, root, "retained")
        command(owner, root, "acknowledge-run", "retained", run_id=RUN_ID)
        command(owner, root, "create-run", "retained", run_id=RUN_ID)
        require(snapshot(home) == before, "Another proof family or allocation consumed discard authority")
        discard(owner, root)
        if case == "ack-sync-denied":
            require(acknowledge_discard(owner, root, "retained", deny_sync=True)["errno"] == errno.EPERM and not proof.exists(),
                    "Denied synchronization falsely acknowledged discarded proof")
            require(acknowledge_discard(owner, root, "retained", deny_sync=True)["errno"] == errno.EPERM,
                    "Absent discard retry skipped root synchronization")
        elif case == "ack-report-loss": lost_report(owner, root, "acknowledge-discard")
        acknowledge_discard(owner, root)
        acknowledge_discard(owner, root)
        require(not proof.exists(), "Discard acknowledgment left its proof")
    require(all(path.read_bytes() == value for path, value in preserved.items()
                if not path.is_relative_to(run)), "Discard changed adjacent data")
    print(json.dumps({"case": case, "browserStatusReported": False}), flush=True)



MOUNT_CASES = ("prepare-record-mount", "mounted-root-record", "mounted-discard-record", "mounted-discard-pending", "mounted-browser-data")


def mounted(owner, home, case):
    root = home / "storage"
    if case == "prepare-record-mount":
        root, run, _ = allocate(owner, home)
        nested = run / "profile/nested"
        nested.mkdir(mode=0o700)
        (nested / "data").write_bytes(b"preserve mounted payload")
        nested.chmod(0o500)
        try:
            require(discard(owner, root, "retained")["errno"] == errno.EACCES, "Partial mounted proof was not really published")
        finally: nested.chmod(0o700)
        pending_home = home / "pending"
        pending_home.mkdir(mode=0o700)
        pending_root, _, _ = allocate(owner, pending_home)
        require(discard(owner, pending_root, "retained", limit=0)["errno"] == errno.EFBIG,
                "Pending mounted proof was not really interrupted")
    else:
        pending_root = home / "pending/storage"
        target = {"mounted-root-record": root / "root", "mounted-discard-record": root / ("discarded-" + RUN_ID),
                  "mounted-discard-pending": pending_root / ("discarded-" + RUN_ID + ".pending"),
                  "mounted-browser-data": root / RUN_ID / "profile/nested/data"}[case]
        require(any(line.split()[4] == str(target) for line in Path("/proc/self/mountinfo").read_text().splitlines()),
                "The control has no real bind mount")
        before = snapshot(home)
        directory = pending_root if case == "mounted-discard-pending" else root
        require(discard(owner, directory, "retained")["errno"] == errno.EXDEV,
                "Mounted discard authority or payload crossed its physical boundary")
        after = snapshot(home)
        if case == "mounted-browser-data":
            for path, value in before.items():
                if not path.startswith("storage/" + RUN_ID + "/") or path == "storage/" + RUN_ID + "/profile/nested/data":
                    require(after.get(path) == value, "Mount refusal changed protected or unrelated bytes")
        else: require(after == before, "Mounted discard authority rejection changed storage")
    print(json.dumps({"case": case, "mountBoundary": True, "browserStatusReported": False}), flush=True)

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--owner", required=True)
    parser.add_argument("--writer", required=True)
    parser.add_argument("--case", choices=CASES + MOUNT_CASES + ("disk-full", "leaked-child", "suite",), default="normal")
    parser.add_argument("--mounted-home", type=Path)
    arguments = parser.parse_args()
    if arguments.case in MOUNT_CASES:
        require(arguments.mounted_home is not None, "Mount controls need the dedicated contained fixture")
        with own_children(prefix="xsd-"):
            mounted(str(Path(arguments.owner).resolve(strict=True)), arguments.mounted_home, arguments.case)
            assert_no_children()
        return
    generator = random.Random(47)
    cuts = sorted({0, 1, 2, 127} | {generator.randrange(101) for _ in range(12)})
    cases = CASES + tuple("write-cut:" + str(value) for value in cuts) if arguments.case == "suite" else (arguments.case,)
    for case in cases:
        with own_children(prefix="xsd-") as home:
            execute(str(Path(arguments.owner).resolve(strict=True)), str(Path(arguments.writer).resolve(strict=True)), home, case)
            # Owner loss deliberately retains a live writer. Healthy controls
            # must observe ECHILD before containment can hide a leaked child.
            if case != "owner-kill": assert_no_children()
        assert_no_children()


if __name__ == "__main__":
    main()
