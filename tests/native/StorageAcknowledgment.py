#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Discard only admitted retirement proof after its Run is already absent."""

import argparse
import errno
import fcntl
import json
import os
from pathlib import Path
import shutil
import signal
import stat
import subprocess
import time

from FixtureOwner import assert_no_children, deny_directory_sync, own_children, require
from StorageCompletion import complete
from StorageOwnerLaunch import acknowledge as acknowledge_writer, allocate, owned_owner
from StorageOwnership import ROOT_ID, RUN_ID
from StorageRetirement import record_removal, retire

PROOF_CASES = ("malformed-proof", "wrong-proof-root", "wrong-proof-run", "bad-device", "bad-status", "extra-bytes",
               "proof-symlink", "proof-hardlink", "proof-pipe", "unsafe-proof", "pending-entry", "pending-symlink",
               "root-symlink", "copied-root", "unsafe-root", "unsafe-parent", "remaining-run", "remaining-run-symlink",
               "wrong-root-id", "malformed-run-id", "locked-parent", "locked-root")
CASES = ("normal", "sync-denied", "report-loss", "unstarted", "completed-run-present", "unknown-identity", "partial-run", "active-owner", "owner-kill") + PROOF_CASES
MOUNT_CASES = ("prepare-record-mount", "mounted-root-record", "mounted-retirement-record")


def snapshot(home):
    result = {}
    for path in home.rglob("*"):
        metadata = path.lstat()
        value = path.read_bytes() if stat.S_ISREG(metadata.st_mode) else str(path.readlink()) if path.is_symlink() else None
        result[str(path.relative_to(home))] = (metadata.st_mode, metadata.st_dev, metadata.st_ino, metadata.st_nlink, value)
    return result


def reject_proof(owner, root, home, proof, case):
    root_id, run_id = ROOT_ID, RUN_ID
    if case in ("malformed-proof", "wrong-proof-root", "wrong-proof-run", "bad-device", "bad-status", "extra-bytes"):
        fields = proof.read_text().split()
        if case == "malformed-proof": fields[0] = "UNKNOWN"
        elif case == "wrong-proof-root": fields[2] = "f" * 32
        elif case == "wrong-proof-run": fields[3] = "f" * 32
        elif case == "bad-device": fields[4] = "00"
        elif case == "bad-status": fields[6] = "257"
        proof.write_text(" ".join(fields) + "\n" + ("extra" if case == "extra-bytes" else ""))
    elif case == "proof-symlink":
        proof.rename(home / "foreign-proof")
        proof.symlink_to(home / "foreign-proof")
    elif case == "proof-hardlink":
        os.link(proof, home / "foreign-proof")
    elif case == "proof-pipe":
        proof.unlink()
        os.mkfifo(proof, 0o600)
    elif case == "unsafe-proof":
        proof.chmod(0o644)
    elif case in ("pending-entry", "pending-symlink"):
        pending = root / ("retired-" + RUN_ID + ".pending")
        if case == "pending-entry": pending.write_bytes(b"pending authority")
        else:
            (home / "foreign-pending").write_bytes(b"keep foreign data")
            pending.symlink_to(home / "foreign-pending")
    elif case in ("root-symlink", "copied-root"):
        root.rename(home / "original")
        if case == "root-symlink": root.symlink_to(home / "original", target_is_directory=True)
        else: shutil.copytree(home / "original", root)
    elif case in ("unsafe-root", "unsafe-parent"):
        (root if case == "unsafe-root" else home).chmod(0o755)
    elif case in ("remaining-run", "remaining-run-symlink"):
        if case == "remaining-run": (root / RUN_ID).mkdir(mode=0o700)
        else:
            (home / "foreign-run").mkdir(mode=0o700)
            (home / "foreign-run/data").write_bytes(b"keep foreign data")
            (root / RUN_ID).symlink_to(home / "foreign-run", target_is_directory=True)
    elif case == "wrong-root-id": root_id = "f" * 32
    elif case == "malformed-run-id": run_id = "UPPER"
    before = snapshot(home)
    lock = None
    try:
        if case in ("locked-parent", "locked-root"):
            lock = os.open(home if case == "locked-parent" else root / "root", os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        acknowledge(owner, root, "retained", root_id=root_id, run_id=run_id)
    finally:
        if lock is not None: os.close(lock)
    require(snapshot(home) == before, "Rejected acknowledgment changed authority or unrelated storage")
    print(json.dumps({"case": case, "proofAcknowledged": False}), flush=True)


def acknowledge(owner, root, expected, run_id=RUN_ID, root_id=ROOT_ID, deny_sync=False):
    result = subprocess.run([owner, "--storage-root", "acknowledge-run", root_id, str(root), run_id],
                            stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=5,
                            preexec_fn=deny_directory_sync if deny_sync else None)
    require(result.returncode == (0 if expected == "acknowledged" else 2),
            "Wrong acknowledgment status: " + result.stdout + result.stderr)
    require(len(result.stdout) <= 256, "Acknowledgment report exceeded its bound")
    report = json.loads(result.stdout)
    require(set(report) == {"event", "outcome", "errno"} and report["event"] == "storageOwnership"
            and report["outcome"] == expected and type(report["errno"]) is int
            and (report["errno"] == 0 if expected == "acknowledged" else report["errno"] > 0),
            "Wrong acknowledgment report: " + result.stdout)
    return report


def execute(owner, writer, home, case):
    root, run, preserved = allocate(owner, home)
    (run / "profile/data").write_bytes(b"completed browser data")
    if case in ("active-owner", "owner-kill"):
        require(writer is not None, "An actual writer executable is required")
        with owned_owner(owner, root, [writer, str(run / "writer"), "hold"]) as process:
            acknowledge_writer(process)
            preserved.update({run / "owner": (run / "owner").read_bytes(),
                              run / "identity": (run / "identity").read_bytes()})
            if case == "owner-kill":
                signal.pidfd_send_signal(process["identity"], signal.SIGKILL)
                child, status = os.waitpid(process["child"], 0)
                require(child == process["child"] and os.WIFSIGNALED(status)
                        and os.WTERMSIG(status) == signal.SIGKILL, "Owner did not reach actual killed state")
                (run / "writer").unlink()
                deadline = time.monotonic() + 3
                while not (run / "writer").exists() and time.monotonic() < deadline:
                    time.sleep(0.01)
                require((run / "writer").exists(), "Killed-owner negative lost its surviving writer")
            acknowledge(owner, root, "retained")
            require(run.is_dir() and not (root / ("retired-" + RUN_ID)).exists()
                    and not (run / "writers-stopped").exists()
                    and all(path.read_bytes() == value for path, value in preserved.items()),
                    "Active or uncertain writer acknowledgment changed owned storage")
            if case == "active-owner":
                os.write(process["control"], b"S")
                complete(process, signal.SIGTERM)
        print(json.dumps({"case": case, "proofAcknowledged": False}), flush=True)
        return
    if case == "unstarted":
        before = {path: path.read_bytes() for path in root.rglob("*") if path.is_file()}
        acknowledge(owner, root, "retained")
        require(all(path.read_bytes() == value for path, value in before.items())
                and not (root / ("retired-" + RUN_ID)).exists(), "Unstarted acknowledgment changed Run data")
        print(json.dumps({"case": case, "proofAcknowledged": False}), flush=True)
        return
    with owned_owner(owner, root, ["/usr/bin/true"]) as process:
        complete(process, 0)
    if case == "completed-run-present":
        before = {path: path.read_bytes() for path in root.rglob("*") if path.is_file()}
        acknowledge(owner, root, "retained")
        require(all(path.read_bytes() == value for path, value in before.items())
                and not (root / ("retired-" + RUN_ID)).exists(), "Completion alone allowed acknowledgment")
        print(json.dumps({"case": case, "proofAcknowledged": False}), flush=True)
        return
    if case == "partial-run":
        nested = run / "profile/nested"
        nested.mkdir(mode=0o700)
        (nested / "data").write_bytes(b"retain partially removed data")
        nested.chmod(0o500)
        try:
            retire(owner, root, "retained")
            require(run.is_dir() and (root / ("retired-" + RUN_ID)).is_file(), "No real partial removal was observed")
            before = snapshot(home)
            acknowledge(owner, root, "retained")
            require(snapshot(home) == before, "Partial Run acknowledgment changed remaining authority/data")
        finally:
            nested.chmod(0o700)
        print(json.dumps({"case": case, "proofAcknowledged": False}), flush=True)
        return
    retire(owner, root, "removed")
    proof = root / ("retired-" + RUN_ID)
    require(proof.is_file() and not run.exists(), "Acknowledgment has no real completed removal")
    record_removal(home, RUN_ID, 0)
    if case == "prepare-record-mount":
        print(json.dumps({"case": case, "proofAcknowledged": False}), flush=True)
        return
    if case in PROOF_CASES:
        reject_proof(owner, root, home, proof, case)
        return
    if case == "unknown-identity":
        before = snapshot(home)
        acknowledge(owner, root, "acknowledged", run_id="f" * 32)
        require(snapshot(home) == before, "Unknown absence consumed another Run's proof")
    if case == "sync-denied":
        require(acknowledge(owner, root, "retained", deny_sync=True)["errno"] == errno.EPERM,
                "A denied root synchronization acknowledged durability")
        require(not proof.exists(), "Real unlink did not precede its denied synchronization")
        require(acknowledge(owner, root, "retained", deny_sync=True)["errno"] == errno.EPERM,
                "An absent-proof retry skipped real synchronization")
    if case == "report-loss":
        reader, writer_pipe = os.pipe()
        os.close(reader)
        try:
            result = subprocess.run([owner, "--storage-root", "acknowledge-run", ROOT_ID, str(root), RUN_ID],
                                    stdin=subprocess.DEVNULL, stdout=writer_pipe, stderr=subprocess.PIPE, timeout=5)
            require(result.returncode == 2 and not proof.exists(),
                    "A real lost report did not consume proof and return uncertainty")
        finally:
            os.close(writer_pipe)
    acknowledge(owner, root, "acknowledged")
    require(not proof.exists() and not run.exists(), "Acknowledgment retained or recreated owned entries")
    acknowledge(owner, root, "acknowledged")
    # The second acknowledgment proves synchronized absence only. It does not
    # restore the consumed removal proof or manufacture a browser status.
    retire(owner, root, "retained")
    require(all(path.read_bytes() == value for path, value in preserved.items()),
            "Acknowledgment changed neighboring or unrelated storage")
    assert_no_children()
    print(json.dumps({"case": case, "proofAcknowledged": True, "outerBarrier": "ECHILD"}), flush=True)


def mounted(owner, writer, home, case):
    if case == "prepare-record-mount":
        execute(owner, writer, home, case)
        return
    root = home / "storage"
    target = root / ("root" if case == "mounted-root-record" else "retired-" + RUN_ID)
    require(any(line.split()[4] == str(target) for line in Path("/proc/self/mountinfo").read_text().splitlines()),
            "Acknowledgment authority control has no real mount")
    before = snapshot(home)
    require(acknowledge(owner, root, "retained")["errno"] == errno.EXDEV, "Mounted authority did not reject before unlink")
    require(snapshot(home) == before, "Mounted acknowledgment changed proof or unrelated data")
    print(json.dumps({"case": case, "proofAcknowledged": False, "mountBoundary": True}), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--owner", required=True)
    parser.add_argument("--writer")
    parser.add_argument("--case", choices=CASES + MOUNT_CASES + ("suite",), default="normal")
    parser.add_argument("--mounted-home", type=Path)
    arguments = parser.parse_args()
    if arguments.case in MOUNT_CASES:
        require(arguments.mounted_home is not None, "Mount controls require their contained fixture")
        with own_children():
            mounted(arguments.owner, arguments.writer, arguments.mounted_home, arguments.case)
        assert_no_children()
        raise SystemExit(0)
    for case in CASES if arguments.case == "suite" else (arguments.case,):
        with own_children() as home:
            execute(str(Path(arguments.owner).resolve(strict=True)), arguments.writer, home, case)
        assert_no_children()
