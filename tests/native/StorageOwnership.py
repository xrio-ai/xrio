#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Exercise native private-root admission through real filesystem operations."""

import argparse
import errno
import fcntl
import json
import os
from pathlib import Path
import random
import resource
import shutil
import stat
import subprocess

from FixtureOwner import assert_no_children, own_children, require
from BrowserOwnerReceipt import fill_private_tmpfs

ROOT_ID = "0123456789abcdef0123456789abcdef"
RUN_ID = "abcdef0123456789abcdef0123456789"
ROOT_CASES = ("normal-root", "restrictive-umask", "write-limit", "unmarked-root", "unsafe-parent",
              "parent-symlink", "root-symlink", "copied-root", "unsafe-root", "denied-root",
              "wrong-root-id", "changed-root-record", "partial-root-record", "unsafe-root-record",
              "root-record-symlink", "root-record-hardlink", "root-record-pipe", "locked-parent", "locked-root")
RUN_CASES = ("normal-run", "run-umask", "duplicate-run", "unmarked-run", "copied-run", "run-symlink",
             "unsafe-run", "denied-run", "wrong-run-record", "wrong-root-record", "partial-run-record",
             "unsafe-run-record", "run-record-symlink", "run-record-hardlink", "run-record-pipe",
             "changed-lease", "unsafe-lease", "lease-symlink", "lease-hardlink", "lease-pipe",
             "profile-symlink", "unsafe-profile", "missing-profile", "active-run", "run-write-limit")
EXTRA_CASES = ("concurrent-roots", "concurrent-runs", "path-corpus", "record-corpus")
MANUAL_CASES = ("path-capability-denied", "disk-full")
MOUNT_CASES = ("prepare-record-mount", "mounted-root-record", "mounted-run-record", "mounted-owner-lease")


def command(owner, root, action, expected, identity=ROOT_ID, write_limit=False, restrictive_umask=False, run_id=None):
    def prepare():
        if write_limit:
            resource.setrlimit(resource.RLIMIT_FSIZE, (0, 0))
        if restrictive_umask:
            os.umask(0o777)
    arguments = [owner, "--storage-root", action, identity, str(root)]
    if run_id is not None:
        arguments.append(run_id)
    result = subprocess.run(arguments,
                            stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=5,
                            preexec_fn=prepare)
    require(result.returncode == (2 if expected == "retained" else 0),
            "Wrong ownership command status: " + result.stderr)
    require(len(result.stdout) <= 256, "Ownership report exceeded its bound")
    report = json.loads(result.stdout)
    require(set(report) == {"event", "outcome", "errno"} and report["event"] == "storageOwnership"
            and report["outcome"] == expected and type(report["errno"]) is int
            and (report["errno"] > 0 if expected == "retained" else report["errno"] == 0),
            "Wrong ownership report: " + result.stdout)
    assert_no_children()
    return report


def execute(owner, home, case):
    root = home / "storage"
    if case in RUN_CASES:
        execute_run(owner, home, case)
        return
    preserved = {}
    locks = []
    if case == "write-limit":
        report = command(owner, root, "initialize", "retained", write_limit=True)
        require(report["errno"] == errno.EFBIG and root.is_dir() and (root / "root").stat().st_size == 0,
                "Failed root write did not retain its precise residue")
        print(json.dumps({"case": case, "owned": False, "storageRemoved": False}), flush=True)
        return
    if case == "unmarked-root":
        root.mkdir(mode=0o700)
        (root / "unrelated").write_bytes(b"keep")
        command(owner, root, "initialize", "retained")
        require((root / "unrelated").read_bytes() == b"keep" and not (root / "root").exists(),
                "Unmarked root was adopted or changed")
    elif case == "unsafe-parent":
        home.chmod(0o755)
        try:
            command(owner, root, "initialize", "retained")
            require(not root.exists(), "Unsafe parent admitted a root")
        finally:
            home.chmod(0o700)
    elif case == "parent-symlink":
        alias = home / "alias"
        alias.symlink_to(home, target_is_directory=True)
        command(owner, alias / "storage", "initialize", "retained")
        require(not root.exists(), "Parent symlink admitted a root")
    else:
        command(owner, root, "initialize", "initialized", restrictive_umask=case == "restrictive-umask")
        if case not in ("normal-root", "restrictive-umask"):
            (root / "unrelated").write_bytes(b"keep")
            preserved[root / "unrelated"] = b"keep"
            identity = ROOT_ID
            actual = root
            record = root / "root"
            if case == "root-symlink":
                alias = home / "alias"
                alias.symlink_to(root, target_is_directory=True)
                actual = alias
            elif case == "copied-root":
                actual = home / "copied"
                shutil.copytree(root, actual)
                preserved[actual / "unrelated"] = b"keep"
            elif case in ("unsafe-root", "denied-root"):
                root.chmod(0o755 if case == "unsafe-root" else 0o000)
            elif case == "wrong-root-id":
                identity = "f" * 32
            elif case == "changed-root-record":
                record.write_bytes(b"x" * record.stat().st_size)
            elif case == "partial-root-record":
                record.write_bytes(record.read_bytes()[:-1])
            elif case == "unsafe-root-record":
                record.chmod(0o644)
            elif case == "root-record-symlink":
                record.rename(root / "real-record")
                record.symlink_to("real-record")
                preserved[root / "real-record"] = (root / "real-record").read_bytes()
            elif case == "root-record-hardlink":
                os.link(record, home / "other-link")
                preserved[home / "other-link"] = record.read_bytes()
            elif case == "root-record-pipe":
                record.unlink()
                os.mkfifo(record, 0o600)
            elif case in ("locked-parent", "locked-root"):
                locked = os.open(home if case == "locked-parent" else record, os.O_RDONLY | os.O_NOFOLLOW)
                fcntl.flock(locked, fcntl.LOCK_EX | fcntl.LOCK_NB)
                locks.append(locked)
            try:
                command(owner, actual, "check-root", "retained", identity)
            finally:
                root.chmod(0o700)
                for locked in locks:
                    os.close(locked)
            for path, contents in preserved.items():
                require(path.read_bytes() == contents, "Rejected root admission changed unrelated data")
        else:
            check_root(owner, root)
    print(json.dumps({"case": case, "owned": case in ("normal-root", "restrictive-umask"), "storageRemoved": False}), flush=True)


def check_root(owner, root):
    metadata = root.stat()
    require(stat.S_IMODE(metadata.st_mode) == 0o700, "Root permissions are not private")
    record = root / "root"
    require(record.read_text() == f"XRIO_STORAGE_ROOT 1 {ROOT_ID} {metadata.st_dev} {metadata.st_ino}\n",
            "Root record does not bind its physical directory")
    require(stat.S_IMODE(record.stat().st_mode) == 0o600 and record.stat().st_nlink == 1,
            "Root record permissions or links are unsafe")
    command(owner, root, "check-root", "owned")


def execute_run(owner, home, case):
    root = home / "storage"
    command(owner, root, "initialize", "initialized")
    run = root / RUN_ID
    if case == "unmarked-run":
        run.mkdir(mode=0o700)
        (run / "unrelated").write_bytes(b"keep")
        command(owner, root, "check-run", "retained", run_id=RUN_ID)
        command(owner, root, "create-run", "retained", run_id=RUN_ID)
        require((run / "unrelated").read_bytes() == b"keep", "Unmarked run was adopted or changed")
    elif case == "run-write-limit":
        original = (root / "root").read_bytes()
        report = command(owner, root, "create-run", "retained", run_id=RUN_ID, write_limit=True)
        require(report["errno"] == errno.EFBIG and (run / "identity").stat().st_size == 0
                and not (run / "owner").exists() and (root / "root").read_bytes() == original,
                "Failed run write lost or widened its residue")
        command(owner, root, "check-run", "retained", run_id=RUN_ID)
    else:
        command(owner, root, "create-run", "created", run_id=RUN_ID, restrictive_umask=case == "run-umask")
        identity = run / "identity"
        lease = run / "owner"
        profile = run / "profile"
        preserved = {}
        locks = []
        if case in ("normal-run", "run-umask"):
            metadata = run.stat()
            require(identity.read_text() == f"XRIO_STORAGE_RUN 1 {ROOT_ID} {RUN_ID} {metadata.st_dev} {metadata.st_ino}\n",
                    "Run identity does not bind its root and physical directory")
            for directory in (run, profile):
                require(stat.S_IMODE(directory.stat().st_mode) == 0o700 and directory.stat().st_uid == os.geteuid(),
                        "Run directory is not private")
            for record in (identity, lease):
                require(stat.S_IMODE(record.stat().st_mode) == 0o600 and record.stat().st_nlink == 1,
                        "Run record is not private")
            require(list(profile.iterdir()) == [] and lease.read_bytes() == b"", "New run is not blank")
        else:
            (profile / "unrelated").write_bytes(b"keep")
            preserved[profile / "unrelated"] = b"keep"
            if case == "duplicate-run":
                preserved[identity] = identity.read_bytes()
                command(owner, root, "create-run", "retained", run_id=RUN_ID)
            elif case == "copied-run":
                run.rename(root / "original-run")
                shutil.copytree(root / "original-run", run)
                preserved[root / "original-run/profile/unrelated"] = b"keep"
            elif case == "run-symlink":
                run.rename(root / "original-run")
                run.symlink_to("original-run", target_is_directory=True)
            elif case in ("unsafe-run", "denied-run"):
                run.chmod(0o755 if case == "unsafe-run" else 0o000)
            elif case in ("wrong-run-record", "wrong-root-record"):
                identity.write_text(identity.read_text().replace(RUN_ID if case == "wrong-run-record" else ROOT_ID, "f" * 32))
            elif case == "partial-run-record":
                identity.write_bytes(identity.read_bytes()[:-1])
            elif case in ("unsafe-run-record", "unsafe-lease"):
                (identity if case == "unsafe-run-record" else lease).chmod(0o644)
            elif case in ("run-record-symlink", "lease-symlink"):
                entry = identity if case == "run-record-symlink" else lease
                actual = entry.with_name("real-" + entry.name)
                entry.rename(actual)
                entry.symlink_to(actual.name)
                preserved[actual] = actual.read_bytes()
            elif case in ("run-record-hardlink", "lease-hardlink"):
                entry = identity if case == "run-record-hardlink" else lease
                os.link(entry, home / "other-link")
                preserved[home / "other-link"] = entry.read_bytes()
            elif case in ("run-record-pipe", "lease-pipe"):
                entry = identity if case == "run-record-pipe" else lease
                entry.unlink()
                os.mkfifo(entry, 0o600)
            elif case == "changed-lease":
                lease.write_bytes(b"unrelated")
                preserved[lease] = b"unrelated"
            elif case == "profile-symlink":
                profile.rename(home / "unrelated-profile")
                profile.symlink_to(home / "unrelated-profile", target_is_directory=True)
                preserved[home / "unrelated-profile/unrelated"] = b"keep"
            elif case == "unsafe-profile":
                profile.chmod(0o755)
            elif case == "missing-profile":
                (profile / "unrelated").unlink()
                preserved.clear()
                profile.rmdir()
            elif case == "active-run":
                lease.write_text(f"XRIO_BROWSER_OWNER 1 {RUN_ID}\n")
                locked = os.open(lease, os.O_RDWR | os.O_NOFOLLOW)
                fcntl.flock(locked, fcntl.LOCK_EX | fcntl.LOCK_NB)
                locks.append(locked)
        try:
            command(owner, root, "check-run", "owned" if case in ("normal-run", "run-umask", "duplicate-run", "active-run") else "retained", run_id=RUN_ID)
        finally:
            run.chmod(0o700)
            for locked in locks:
                os.close(locked)
        for path, contents in preserved.items():
            require(path.read_bytes() == contents, "Run admission changed unrelated data")
    print(json.dumps({"case": case, "owned": case in ("normal-run", "run-umask", "duplicate-run", "active-run"), "storageRemoved": False}), flush=True)


def token_corpus(owner):
    generator = random.Random(42)
    valid = ["0" * 32, "f" * 32, ROOT_ID] + [generator.randbytes(16).hex() for _ in range(16)]
    invalid = ["0" * length for length in (0, 1, 31, 33, 1024)]
    for position in range(32):
        token = generator.randbytes(16).hex()
        invalid.append(token[:position] + generator.choice("gZ/ .:\n\tΣ") + token[position + 1:])
    for field in ("root", "run"):
        for token in valid + invalid:
            with own_children() as home:
                root = home / "storage"
                if field == "root":
                    command(owner, root, "initialize", "initialized" if token in valid else "retained", token)
                    require(root.exists() == (token in valid), "Invalid root identity mutated storage")
                else:
                    command(owner, root, "initialize", "initialized")
                    command(owner, root, "create-run", "created" if token in valid else "retained", run_id=token)
                    require(set(entry.name for entry in root.iterdir()) == ({"root", token} if token in valid else {"root"}),
                            "Invalid run identity widened its path")
    print(json.dumps({"case": "token-corpus", "seed": 42, "fields": 2, "validPerField": len(valid), "invalidPerField": len(invalid)}), flush=True)


def extra(owner, home, case):
    root = home / "storage"
    if case == "path-capability-denied":
        report = command(owner, root, "initialize", "retained")
        require(report["errno"] in (errno.EPERM, errno.ENOSYS) and not root.exists(),
                "Unavailable path capability widened admission")
    elif case == "disk-full":
        command(owner, root, "initialize", "initialized")
        command(owner, root, "create-run", "created", run_id="0" * 32)
        original = (root / "root").read_bytes()
        (root / ("0" * 32) / "profile/unrelated").write_bytes(b"keep")
        fill_private_tmpfs(home)
        report = command(owner, root, "create-run", "retained", run_id=RUN_ID)
        require(report["errno"] == errno.ENOSPC and (root / "root").read_bytes() == original
                and (root / ("0" * 32) / "profile/unrelated").read_bytes() == b"keep",
                "Disk-full creation widened or hid its failure")
    elif case in ("concurrent-roots", "concurrent-runs"):
        if case == "concurrent-runs":
            command(owner, root, "initialize", "initialized")
        action = "initialize" if case == "concurrent-roots" else "create-run"
        arguments = [owner, "--storage-root", action, ROOT_ID, str(root)]
        if case == "concurrent-runs":
            arguments.append(RUN_ID)
        children = [subprocess.Popen(arguments, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                     stderr=subprocess.PIPE, text=True) for _ in range(16)]
        successes = 0
        for child in children:
            stdout, stderr = child.communicate(timeout=5)
            require(child.returncode in (0, 2) and len(stdout) <= 256 and not stderr, "Concurrent ownership failed unexpectedly")
            report = json.loads(stdout)
            require(report["event"] == "storageOwnership" and report["outcome"] in ("initialized", "created", "retained"),
                    "Wrong concurrent report")
            successes += child.returncode == 0
        require(successes >= 1 and (successes == 1 if case == "concurrent-runs" else True),
                "Concurrent create did not preserve exclusive run allocation")
        command(owner, root, "check-root", "owned")
        if case == "concurrent-runs":
            command(owner, root, "check-run", "owned", run_id=RUN_ID)
        assert_no_children()
    elif case == "path-corpus":
        generator = random.Random(43)
        names = ["with space", "quote\"", "λ-device", "line\nbreak"]
        names += ["".join(generator.choices("abcdef0123456789_-λ", k=24)) for _ in range(16)]
        for name in names:
            command(owner, home / name, "initialize", "initialized")
            command(owner, home / name, "check-root", "owned")
        invalid = ["relative", "/", str(root) + "/", str(home) + "//storage", str(home) + "/./storage",
                   str(home) + "/../storage", "/" + "a" * 4096]
        for path in invalid:
            report = command(owner, path, "initialize", "retained")
            require(report["errno"] == errno.EINVAL, "Unsafe lexical path reached filesystem admission")
        require(not root.exists(), "Invalid path mutated its target")
    elif case == "record-corpus":
        command(owner, root, "initialize", "initialized")
        command(owner, root, "create-run", "created", run_id=RUN_ID)
        generator = random.Random(44)
        for record, action in ((root / "root", "check-root"), (root / RUN_ID / "identity", "check-run")):
            original = record.read_bytes()
            for _ in range(32):
                mutated = bytearray(original)
                position = generator.randrange(len(mutated))
                mutated[position] ^= generator.randrange(1, 256)
                record.write_bytes(mutated)
                command(owner, root, action, "retained", run_id=RUN_ID if action == "check-run" else None)
                require(record.read_bytes() == mutated, "Record rejection changed its input")
            record.write_bytes(original)
            command(owner, root, action, "owned", run_id=RUN_ID if action == "check-run" else None)
    print(json.dumps({"case": case, "storageRemoved": False}), flush=True)


def mounted_record(owner, home, case):
    """Check a daemon-prepared file mount without mounting inside the fixture."""
    require(home.is_absolute() and not home.is_symlink() and home.is_dir()
            and home.stat().st_uid == os.geteuid() and stat.S_IMODE(home.stat().st_mode) == 0o700,
            "Record mount fixture needs an owned private directory")
    root = home / "storage"
    if case == "prepare-record-mount":
        require(list(home.iterdir()) == [], "Mount preparation would adopt existing fixture data")
        command(owner, root, "initialize", "initialized")
        command(owner, root, "create-run", "created", run_id=RUN_ID)
        (root / RUN_ID / "profile/unrelated").write_bytes(b"keep")
    else:
        record = root / "root" if case == "mounted-root-record" else root / RUN_ID / (
            "identity" if case == "mounted-run-record" else "owner")
        escaped = str(record).replace("\\", "\\134").replace(" ", "\\040").replace("\t", "\\011").replace("\n", "\\012")
        require(any(line.split()[4] == escaped for line in Path("/proc/self/mountinfo").read_text().splitlines()),
                "The tested record is not a real mount point")
        preserved = {path: path.read_bytes() for path in
                     (root / "root", root / RUN_ID / "identity", root / RUN_ID / "owner", root / RUN_ID / "profile/unrelated")}
        report = command(owner, root, "check-root" if case == "mounted-root-record" else "check-run", "retained",
                         run_id=None if case == "mounted-root-record" else RUN_ID)
        require(report["errno"] == errno.EXDEV, "Record mount did not fail at mount-crossing admission")
        require(all(path.read_bytes() == contents for path, contents in preserved.items()),
                "Rejected mount admission changed fixture data")
    print(json.dumps({"case": case, "storageRemoved": False}), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--owner", required=True)
    parser.add_argument("--case", choices=(*ROOT_CASES, *RUN_CASES, *EXTRA_CASES, *MANUAL_CASES, *MOUNT_CASES, "token-corpus", "suite"), default="normal-root")
    parser.add_argument("--mounted-home", type=Path, help="Private daemon-mounted fixture for the explicit record mount controls")
    arguments = parser.parse_args()
    owner = str(Path(arguments.owner).resolve(strict=True))
    for case in (*ROOT_CASES, *RUN_CASES, *EXTRA_CASES, "token-corpus") if arguments.case == "suite" else (arguments.case,):
        if case == "token-corpus":
            token_corpus(owner)
        else:
            with own_children() as home:
                if case in MOUNT_CASES:
                    require(arguments.mounted_home is not None, "Record mount control needs --mounted-home")
                    mounted_record(owner, arguments.mounted_home, case)
                elif case in EXTRA_CASES + MANUAL_CASES:
                    extra(owner, home, case)
                else:
                    execute(owner, home, case)
