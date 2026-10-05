#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Remove only a completed owned run while retaining durable retirement proof."""

import argparse
import ctypes
import errno
import fcntl
import json
import os
from pathlib import Path
import resource
import random
import select
import signal
import shutil
import socket
import stat
import subprocess
import time

from BrowserOwnerReceipt import fill_private_tmpfs
from FixtureOwner import assert_no_children, own_children, require
from StorageCompletion import complete, receipt_owner
from StorageOwnership import command, ROOT_ID, RUN_ID


CASES = ("normal", "partial-removal", "pending-write-limit", "nonzero-browser", "data-symlinks", "data-hardlink", "data-nodes", "missing-metadata", "helper-interruption", "pending-short-write", "retirement-number-corpus", "retirement-record-corpus", "entry-limit", "depth-limit", "recovery-sync-denied")

PENDING_CASES = ("changed-pending", "oversized-pending", "unsafe-pending", "pending-symlink", "pending-hardlink", "pending-pipe")

OWNER_CASES = ("not-started", "active-owner", "owner-kill")
RETENTION_CASES = ("copied-retired-run", "locked-retired-lease", "changed-retired-lease", "unsafe-profile-recovery",
                   "unsafe-retirement", "retirement-symlink", "retirement-hardlink", "retirement-pipe",
                   "partial-retirement", "wrong-retirement-root", "wrong-retirement-run", "wrong-retirement-device",
                   "wrong-retirement-inode", "wrong-retirement-status", "pending-with-retirement")


def retire(owner, root, expected, browser_status=0, write_limit=None, deny_sync=False, run_id=RUN_ID):
    def prepare():
        if write_limit is not None:
            resource.setrlimit(resource.RLIMIT_FSIZE, (write_limit, write_limit))
        if deny_sync:
            # Restrict only this fresh remover. Its admitted, already published
            # proof must be synchronized before it can resume any unlink.
            require(os.uname().machine == "x86_64", "The syscall filter requires Linux x86_64")
            class Instruction(ctypes.Structure):
                _fields_ = [("code", ctypes.c_ushort), ("yes", ctypes.c_ubyte), ("no", ctypes.c_ubyte), ("value", ctypes.c_uint)]
            class Program(ctypes.Structure):
                _fields_ = [("count", ctypes.c_ushort), ("instructions", ctypes.POINTER(Instruction))]
            instructions = (Instruction * 4)(Instruction(0x20, 0, 0, 0), Instruction(0x15, 0, 1, 74),
                                             Instruction(0x06, 0, 0, 0x00050000 | errno.EPERM),
                                             Instruction(0x06, 0, 0, 0x7fff0000))
            program = Program(4, instructions)
            library = ctypes.CDLL(None, use_errno=True)
            require(library.prctl(38, 1, 0, 0, 0) == 0 and library.prctl(22, 2, ctypes.byref(program), 0, 0) == 0,
                    "Could not restrict fresh remover synchronization")
    result = subprocess.run([owner, "--storage-root", "remove-run", ROOT_ID, str(root), run_id],
                            stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=5, preexec_fn=prepare)
    require(result.returncode == (2 if expected == "retained" else 0),
            "Wrong retirement status: " + result.stdout + result.stderr)
    require(len(result.stdout) <= 256, "Retirement report exceeded its bound")
    report = json.loads(result.stdout)
    keys = {"event", "outcome", "errno"} | ({"browserStatus"} if expected == "removed" else set())
    require(set(report) == keys and report["event"] == "storageOwnership" and report["outcome"] == expected
            and type(report["errno"]) is int and (report["errno"] > 0 if expected == "retained" else report["errno"] == 0),
            "Wrong retirement report")
    if expected == "removed":
        require(type(report["browserStatus"]) is int and report["browserStatus"] == browser_status,
                "Retirement lost the persisted browser status")
    return report


def execute(owner, writer, home, case):
    root = home / "storage"
    command(owner, root, "initialize", "initialized")
    command(owner, root, "create-run", "created", run_id=RUN_ID)
    command(owner, root, "create-run", "created", run_id="f" * 32)
    run = root / RUN_ID
    metadata = run.stat()
    if case in OWNER_CASES:
        owner_retention(owner, writer, root, run, case)
        return
    status = 256 if case == "nonzero-browser" else 0
    browser = "/usr/bin/false" if case == "nonzero-browser" else "/usr/bin/true"
    with receipt_owner(owner, run, [browser]) as process:
        complete(process, status)
    (run / "profile/nested").mkdir(mode=0o700)
    (run / "profile/nested/data").write_bytes(b"browser data")
    (run / "temporary").mkdir(mode=0o700)
    (run / "temporary/data").write_bytes(b"temporary browser data")
    unrelated = {root / "unrelated": b"keep root data", root / ("f" * 32) / "profile/data": b"keep neighboring run"}
    for path, contents in unrelated.items():
        path.write_bytes(contents)
    if case in ("data-symlinks", "data-hardlink"):
        foreign = home / "foreign"
        foreign.mkdir(mode=0o700)
        unrelated[foreign / "data"] = b"keep foreign bytes"
        (foreign / "data").write_bytes(unrelated[foreign / "data"])
        if case == "data-symlinks":
            (run / "profile/foreign-file").symlink_to(foreign / "data")
            (run / "profile/foreign-directory").symlink_to(foreign, target_is_directory=True)
            (run / "profile/dangling").symlink_to(home / "missing")
        else:
            os.link(foreign / "data", run / "profile/hardlink")
    elif case == "data-nodes":
        os.mkfifo(run / "profile/pipe", 0o600)
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as endpoint:
            endpoint.bind(str(run / "temporary/socket"))
    original = (root / "root").read_bytes()
    if case in PENDING_CASES:
        pending = root / ("retired-" + RUN_ID + ".pending")
        pending.write_bytes(b"XRIO_STORAGE_RETIRED")
        pending.chmod(0o600)
        if case == "changed-pending":
            pending.write_bytes(b"unrelated")
        elif case == "oversized-pending":
            pending.write_bytes(b"X" * 512)
        elif case == "unsafe-pending":
            pending.chmod(0o644)
        elif case == "pending-symlink":
            pending.rename(home / "foreign-pending")
            pending.symlink_to(home / "foreign-pending")
        elif case == "pending-hardlink":
            os.link(pending, home / "foreign-pending")
        elif case == "pending-pipe":
            pending.unlink()
            os.mkfifo(pending, 0o600)
        preserved = {path: path.read_bytes() for path in home.rglob("*") if path.is_file()}
        retire(owner, root, "retained")
        require(not (root / ("retired-" + RUN_ID)).exists() and pending.lstat()
                and all(path.read_bytes() == contents for path, contents in preserved.items()),
                "Unsafe pending publication removed or changed data")
        print(json.dumps({"case": case, "storageRemoved": False, "retirementProof": False}), flush=True)
        return
    if case in ("pending-write-limit", "pending-short-write") or case.startswith("generated-write-limit:"):
        before = {path: path.read_bytes() for path in run.rglob("*") if path.is_file()}
        expected = f"XRIO_STORAGE_RETIRED 1 {ROOT_ID} {RUN_ID} {metadata.st_dev} {metadata.st_ino} {status}\n".encode()
        limit = 0 if case == "pending-write-limit" else 20 if case == "pending-short-write" else len(expected) * int(case.split(":")[1]) // 128
        report = retire(owner, root, "retained", write_limit=limit)
        pending = root / ("retired-" + RUN_ID + ".pending")
        require(report["errno"] == errno.EFBIG and pending.read_bytes() == expected[:limit]
                and not (root / ("retired-" + RUN_ID)).exists(), "Failed proof write did not retain its precise state")
        require(all(path.read_bytes() == value for path, value in before.items()),
                "Failed proof publication removed browser data")
    if case in ("partial-removal", "missing-metadata", "recovery-sync-denied") or case in RETENTION_CASES:
        blocked = run / "profile/nested"
        blocked.chmod(0o500)
        try:
            retire(owner, root, "retained")
            require((root / ("retired-" + RUN_ID)).is_file() and (blocked / "data").exists(),
                    "Failed unlink lost its committed recovery proof or residue")
        finally:
            if blocked.exists():
                blocked.chmod(0o700)
    if case == "recovery-sync-denied":
        before = {path: path.read_bytes() for path in run.rglob("*") if path.is_file()}
        require(retire(owner, root, "retained", deny_sync=True)["errno"] == errno.EPERM
                and all(path.exists() and path.read_bytes() == value for path, value in before.items()),
                "Recovery unlinked data before synchronizing published retirement proof")
    if case == "depth-limit":
        directory = run / "profile/nested"
        for _ in range(130):
            directory = directory / "deep"
            directory.mkdir(mode=0o700)
        (directory / "data").write_bytes(b"deep retained data")
        report = retire(owner, root, "retained")
        require(report["errno"] == errno.E2BIG and (directory / "data").read_bytes() == b"deep retained data"
                and (root / ("retired-" + RUN_ID)).is_file()
                and (root / "root").read_bytes() == original
                and all(path.read_bytes() == contents for path, contents in unrelated.items()),
                "Traversal depth bound lost its retained state")
        print(json.dumps({"case": case, "storageRemoved": False, "retirementProof": True}), flush=True)
        return
    if case == "entry-limit":
        directory = run / "profile/nested"
        for number in range(65536):
            descriptor = os.open(directory / ("entry-" + str(number)), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            os.close(descriptor)
        report = retire(owner, root, "retained")
        require(report["errno"] == errno.E2BIG and run.is_dir() and (root / ("retired-" + RUN_ID)).is_file()
                and any(path.is_file() for path in run.rglob("*")), "Entry bound did not retain resumable state")
    if case == "disk-full":
        before = {path: path.read_bytes() for path in run.rglob("*") if path.is_file()}
        fill_private_tmpfs(home)
        try:
            report = retire(owner, root, "retained")
            require(report["errno"] == errno.ENOSPC and not (root / ("retired-" + RUN_ID)).exists()
                    and all(path.read_bytes() == value for path, value in before.items()),
                    "Disk exhaustion removed data before proof publication")
        finally:
            (home / "filler").unlink()
    if case in RETENTION_CASES:
        reject_recovery(owner, root, run, home, case)
        require((root / "root").read_bytes() == original
                and all(path.read_bytes() == contents for path, contents in unrelated.items()),
                "Retained recovery changed unrelated data")
        print(json.dumps({"case": case, "storageRemoved": False, "retirementProof": True}), flush=True)
        return
    if case == "helper-interruption":
        interrupt_removal(owner, root, run)
    if case == "missing-metadata":
        # This local namespace control extends a real failed unlink; separate
        # process-interruption controls must establish crash behavior itself.
        for name in ("identity", "owner", "writers-stopped"):
            (run / name).unlink(missing_ok=True)
    retire(owner, root, "removed", status)
    require(not run.exists(), "Successful retirement retained the run")
    proof = root / ("retired-" + RUN_ID)
    require(proof.read_text() == f"XRIO_STORAGE_RETIRED 1 {ROOT_ID} {RUN_ID} {metadata.st_dev} {metadata.st_ino} {status}\n",
            "Retirement did not preserve exact physical writer proof")
    require(stat.S_IMODE(proof.stat().st_mode) == 0o600 and proof.stat().st_uid == os.getuid()
            and proof.stat().st_nlink == 1, "Retirement proof is not private")
    require((root / "root").read_bytes() == original
            and all(path.read_bytes() == contents for path, contents in unrelated.items()),
            "Retirement changed another run or unrelated root data")
    if case == "retirement-number-corpus":
        number_corpus(owner, root, proof)
    elif case == "retirement-record-corpus":
        record_corpus(owner, root, proof)
    proof_before = proof.read_bytes()
    retire(owner, root, "removed", status)
    require(proof.read_bytes() == proof_before, "Repeated retirement changed its proof")
    command(owner, root, "create-run", "retained", run_id=RUN_ID)
    require(not run.exists(), "Retired run identity was allocated again")
    print(json.dumps({"case": case, "storageRemoved": True, "retirementProof": True}), flush=True)


def number_corpus(owner, root, proof):
    original = proof.read_bytes()
    fields = original.decode().split()
    generator = random.Random(47)
    valid = {0, 1, 2**32 - 1, 2**32, 2**63 - 1, 2**63, 2**64 - 1}
    valid |= {generator.getrandbits(64) for _ in range(16)}
    invalid = {"", "-1", "+0", "00", "01", str(2**64), "9" * 100, " 0", "0 ", "0x1", "1.0", "１", "0\n0", "0\x00"}
    invalid |= {"0" + str(generator.getrandbits(64)) for _ in range(16)}
    try:
        for position in (4, 5):
            for value in sorted(valid):
                changed = fields.copy()
                changed[position] = str(value)
                proof.write_text(" ".join(changed) + "\n")
                retire(owner, root, "removed")
            for value in sorted(invalid):
                changed = fields.copy()
                changed[position] = value
                proof.write_text(" ".join(changed) + "\n")
                retire(owner, root, "retained")
    finally:
        proof.write_bytes(original)
    print(json.dumps({"case": "generated-directory-numbers", "valid": 2 * len(valid), "invalid": 2 * len(invalid),
                      "scope": "syntax-after-removal"}), flush=True)


def record_corpus(owner, root, proof):
    original = proof.read_bytes()
    generator = random.Random(48)
    end = original.index(RUN_ID.encode()) + len(RUN_ID)
    positions = list(range(end)) + [len(original) - 1]
    try:
        for _ in range(64):
            changed = bytearray(original)
            changed[generator.choice(positions)] ^= generator.randrange(1, 256)
            proof.write_bytes(changed)
            retire(owner, root, "retained")
    finally:
        proof.write_bytes(original)
    print(json.dumps({"case": "generated-retirement-records", "invalid": 64}), flush=True)


def interrupt_removal(owner, root, run):
    directory = run / "profile/nested"
    count = 32768
    for number in range(count):
        descriptor = os.open(directory / ("entry-" + str(number)), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        os.close(descriptor)
    library = ctypes.CDLL(None, use_errno=True)
    library.inotify_init1.argtypes = [ctypes.c_int]
    library.inotify_init1.restype = ctypes.c_int
    library.inotify_add_watch.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_uint32]
    library.inotify_add_watch.restype = ctypes.c_int
    changes = library.inotify_init1(os.O_CLOEXEC | os.O_NONBLOCK)
    require(changes >= 0, "Private deletion watch could not be opened")
    process = None
    identity = None
    try:
        require(library.inotify_add_watch(changes, os.fsencode(directory), 0x00000200) >= 0,
                "Private IN_DELETE watch could not be installed")
        process = subprocess.Popen([owner, "--storage-root", "remove-run", ROOT_ID, str(root), RUN_ID],
                                   stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        identity = os.pidfd_open(process.pid)
        ready = select.select([changes, identity], [], [], 10)[0]
        require(changes in ready and identity not in ready and os.read(changes, 32768),
                "Deletion activity was not observed before helper exit")
        signal.pidfd_send_signal(identity, signal.SIGSTOP)
        deadline = time.monotonic() + 5
        stopped = None
        while time.monotonic() < deadline:
            child, status = os.waitpid(process.pid, os.WUNTRACED | os.WNOHANG)
            if child == process.pid:
                stopped = status
                break
            time.sleep(0.001)
        require(stopped is not None and os.WIFSTOPPED(stopped) and os.WSTOPSIG(stopped) == signal.SIGSTOP,
                "Deletion helper did not reach a confirmed stopped state")
        remaining = len(list(directory.iterdir()))
        require(0 < remaining < count + 1 and (root / ("retired-" + RUN_ID)).is_file(),
                "Interruption did not preserve genuine partial deletion and durable proof")
        signal.pidfd_send_signal(identity, signal.SIGKILL)
        process.communicate(timeout=5)
        require(process.returncode == -signal.SIGKILL, "Deletion helper was not actually killed")
        print(json.dumps({"case": "interruption-observed", "remainingEntries": remaining,
                          "deletedEntries": count + 1 - remaining, "helperKilled": True}), flush=True)
    finally:
        if process is not None and process.poll() is None:
            if identity is not None:
                try:
                    signal.pidfd_send_signal(identity, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            else:
                process.kill()
            process.communicate(timeout=5)
        if identity is not None:
            os.close(identity)
        os.close(changes)


def owner_retention(owner, writer, root, run, case):
    if case == "not-started":
        retire(owner, root, "retained")
    else:
        with receipt_owner(owner, run, [writer, str(run / "writer"), "hold"]) as process:
            require(select.select([process["events"]], [], [], 5)[0]
                    and os.read(process["events"], 1) == b"R", "Writer did not acknowledge its actual flush")
            if case == "owner-kill":
                signal.pidfd_send_signal(process["identity"], signal.SIGKILL)
                require(select.select([process["identity"]], [], [], 5)[0], "Killed owner did not exit")
                child, status = os.waitpid(process["child"], 0)
                require(child == process["child"] and os.WIFSIGNALED(status)
                        and os.WTERMSIG(status) == signal.SIGKILL, "Wrong killed-owner outcome")
                (run / "writer").unlink()
                deadline = time.monotonic() + 3
                while not (run / "writer").exists() and time.monotonic() < deadline:
                    time.sleep(0.01)
                require((run / "writer").exists(), "Owner-loss negative lost its surviving writer")
            preserved = {path: path.read_bytes() for path in (root / "root", run / "identity", run / "owner")}
            retire(owner, root, "retained")
            require(all(path.read_bytes() == contents for path, contents in preserved.items()),
                    "Uncertain writer retention changed private authority")
    require(run.is_dir() and (run / "profile").is_dir()
            and not (root / ("retired-" + RUN_ID)).exists()
            and not (root / ("retired-" + RUN_ID + ".pending")).exists(),
            "Uncertain writer published retirement or removed data")
    print(json.dumps({"case": case, "storageRemoved": False, "retirementProof": False}), flush=True)


def reject_recovery(owner, root, run, home, case):
    proof = root / ("retired-" + RUN_ID)
    locks = []
    try:
        if case == "copied-retired-run":
            run.rename(home / "original-run")
            shutil.copytree(home / "original-run", run)
        elif case in ("locked-retired-lease", "changed-retired-lease"):
            lease = run / "owner"
            if not lease.exists():
                lease.write_text(f"XRIO_BROWSER_OWNER 1 {RUN_ID}\n")
                lease.chmod(0o600)
            if case == "locked-retired-lease":
                descriptor = os.open(lease, os.O_RDWR | os.O_NOFOLLOW)
                locks.append(descriptor)
                fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
            else:
                lease.write_bytes(b"unrelated")
        elif case == "unsafe-profile-recovery":
            (run / "profile").chmod(0o755)
        elif case == "unsafe-retirement":
            proof.chmod(0o644)
        elif case == "retirement-symlink":
            proof.rename(home / "foreign-proof")
            proof.symlink_to(home / "foreign-proof")
        elif case == "retirement-hardlink":
            os.link(proof, home / "foreign-proof")
        elif case == "retirement-pipe":
            proof.unlink()
            os.mkfifo(proof, 0o600)
        elif case == "partial-retirement":
            proof.write_bytes(proof.read_bytes()[:-1])
        elif case == "pending-with-retirement":
            (root / (proof.name + ".pending")).write_bytes(b"unrelated")
        else:
            fields = proof.read_text().split()
            position = {"wrong-retirement-root": 2, "wrong-retirement-run": 3,
                        "wrong-retirement-device": 4, "wrong-retirement-inode": 5, "wrong-retirement-status": 6}[case]
            fields[position] = "f" * 32 if position in (2, 3) else "11320" if position == 6 else str(int(fields[position]) + 1)
            proof.write_text(" ".join(fields) + "\n")
        preserved = {path: path.read_bytes() for path in home.rglob("*")
                     if path.is_file() and not path.is_symlink()}
        retire(owner, root, "retained")
        require((run / "profile/nested/data").exists()
                and all(path.read_bytes() == contents for path, contents in preserved.items()),
                "Rejected retirement changed retained or foreign data")
    finally:
        for descriptor in locks:
            os.close(descriptor)
        if (run / "profile").exists():
            (run / "profile").chmod(0o700)



MOUNT_CASES = ("prepare-record-mount", "mounted-retirement-record", "mounted-retirement-pending", "mounted-browser-data")


def mounted(owner, writer, home, case):
    root = home / "storage"
    pending_root = home / "pending/storage"
    if case == "prepare-record-mount":
        (home / "pending").mkdir(mode=0o700)
        for directory in (root, pending_root):
            command(owner, directory, "initialize", "initialized")
            command(owner, directory, "create-run", "created", run_id=RUN_ID)
            run = directory / RUN_ID
            with receipt_owner(owner, run, ["/usr/bin/true"]) as process:
                complete(process, 0)
            (run / "profile/nested").mkdir(mode=0o700)
            (run / "profile/nested/data").write_bytes(b"keep mounted browser data")
        blocked = root / RUN_ID / "profile/nested"
        blocked.chmod(0o500)
        try:
            require(retire(owner, root, "retained")["errno"] == errno.EACCES, "Wrong failed-unlink preparation")
        finally:
            blocked.chmod(0o700)
        require(retire(owner, pending_root, "retained", write_limit=0)["errno"] == errno.EFBIG,
                "Wrong incomplete-proof preparation")
    else:
        targets = {
            "mounted-retirement-record": root / ("retired-" + RUN_ID),
            "mounted-retirement-pending": pending_root / ("retired-" + RUN_ID + ".pending"),
            "mounted-browser-data": root / RUN_ID / "profile/nested/data",
        }
        target = targets[case]
        require(any(line.split()[4] == str(target) for line in Path("/proc/self/mountinfo").read_text().splitlines()),
                "Expected real file bind mount is absent")
        before = {path: path.read_bytes() for path in home.rglob("*") if path.is_file()}
        directory = pending_root if case == "mounted-retirement-pending" else root
        report = retire(owner, directory, "retained")
        require(report["errno"] == errno.EXDEV and (directory / RUN_ID).is_dir(),
                "Mounted entry did not retain its owned run")
        preserved = before if case != "mounted-browser-data" else {
            path: value for path, value in before.items() if not path.is_relative_to(root / RUN_ID) or path == target
        }
        require(all(path.read_bytes() == value for path, value in preserved.items()),
                "Mounted entry or unrelated data changed")
    print(json.dumps({"case": case, "mountBoundary": True}), flush=True)

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--owner", required=True)
    parser.add_argument("--writer", required=True)
    parser.add_argument("--case", choices=CASES + RETENTION_CASES + OWNER_CASES + PENDING_CASES + MOUNT_CASES + ("disk-full", "write-limit-corpus", "suite",), default="normal")
    parser.add_argument("--mounted-home", type=Path)
    arguments = parser.parse_args()
    if arguments.case in MOUNT_CASES:
        require(arguments.mounted_home is not None, "Mount controls require their contained fixture")
        with own_children():
            mounted(arguments.owner, arguments.writer, arguments.mounted_home, arguments.case)
        assert_no_children()
        return
    generator = random.Random(49)
    limits = sorted({0, 1, 2, 127} | {generator.randrange(128) for _ in range(16)})
    cases = CASES + RETENTION_CASES + OWNER_CASES + PENDING_CASES + tuple("generated-write-limit:" + str(value) for value in limits) if arguments.case == "suite" else tuple("generated-write-limit:" + str(value) for value in limits) if arguments.case == "write-limit-corpus" else (arguments.case,)
    for case in cases:
        with own_children() as home:
            execute(str(Path(arguments.owner).resolve(strict=True)), str(Path(arguments.writer).resolve(strict=True)), home, case)
        assert_no_children()


if __name__ == "__main__":
    main()
