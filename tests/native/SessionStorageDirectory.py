#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Exercise Session allocation through its native interface and real files."""

import argparse
import errno
import os
from pathlib import Path
import random
import re
import stat
import subprocess

from FixtureOwner import assert_no_children, deny_directory_sync, own_children, require

CASES = ("normal", "second-session", "concurrent", "unsafe-profile", "profile-symlink", "profile-parent-symlink",
         "collection-symlink", "unsafe-collection", "denied-collection", "collection-file",
         "collection-pipe", "restrictive-umask", "sync-denied", "special-path", "path-corpus")


def command(fixture, path, *, failure=None, prepare=None):
    encoded = os.fsencode(path).hex()
    result = subprocess.run([fixture, "--hex", encoded], capture_output=True, text=True,
                            timeout=5, preexec_fn=prepare)
    require(not result.stderr and len(result.stdout) < 8200, "Invalid native fixture output")
    if failure is not None:
        require(result.returncode == 2 and re.fullmatch(r"retained [1-9][0-9]* [0-9]+\n", result.stdout),
                "Unsafe Session allocation succeeded: " + result.stdout)
        _, error, operation = result.stdout.split()
        require((int(error), int(operation)) == failure,
                "Wrong precise allocation failure: " + result.stdout)
        assert_no_children()
        return None
    require(result.returncode == 0 and re.fullmatch(r"allocated [0-9a-f]+\n", result.stdout),
            "Private Session allocation was refused: " + result.stdout)
    directory = Path(os.fsdecode(bytes.fromhex(result.stdout.split()[1])))
    require(directory.parent == Path(path) / "XrioSessions", "Session escaped its collection")
    require(re.fullmatch(r"[0-9a-f]{32}", directory.name), "Session identity is not opaque")
    require(list(directory.iterdir()) == [], "Fresh Session directory contains previous data")
    for item in (Path(path), directory.parent, directory):
        metadata = item.lstat()
        require(stat.S_ISDIR(metadata.st_mode) and metadata.st_uid == os.geteuid()
                and stat.S_IMODE(metadata.st_mode) == 0o700, "Session path is not private")
    assert_no_children()
    return directory


def execute(fixture, home, case):
    profile = home / ("profile-quote-\"-é" if case == "special-path" else "profile")
    profile.mkdir(mode=0o700)
    collection = profile / "XrioSessions"
    outside = home / "outside"
    outside.mkdir(mode=0o700)
    marker = outside / "unrelated"
    marker.write_bytes(b"keep existing data")
    if case in ("normal", "special-path"):
        command(fixture, profile)
    elif case == "second-session":
        first = command(fixture, profile)
        (first / "data").write_bytes(b"first Session")
        second = command(fixture, profile)
        require(first != second and (first / "data").read_bytes() == b"first Session",
                "A Fresh allocation reused or modified live Session data")
    elif case == "concurrent":
        children = [subprocess.Popen([fixture, str(profile)], stdout=subprocess.PIPE,
                                    stderr=subprocess.PIPE, text=True) for _ in range(8)]
        directories = []
        for child in children:
            output, error = child.communicate(timeout=5)
            require(child.returncode == 0 and not error and re.fullmatch(r"allocated [0-9a-f]+\n", output),
                    "Concurrent allocation failed: " + output)
            directories.append(Path(os.fsdecode(bytes.fromhex(output.split()[1]))))
        require(len(set(directories)) == 8 and set(collection.iterdir()) == set(directories),
                "Concurrent allocations lost isolation")
        for directory in directories:
            require(list(directory.iterdir()) == [] and stat.S_IMODE(directory.stat().st_mode) == 0o700,
                    "Concurrent allocation is not blank/private")
        assert_no_children()
    elif case == "unsafe-profile":
        profile.chmod(0o755)
        try:
            command(fixture, profile, failure=(errno.EINVAL, 2))
            require(not collection.exists(), "Unsafe profile was modified")
        finally:
            profile.chmod(0o700)
    elif case == "profile-symlink":
        alias = home / "alias"
        alias.symlink_to(profile, target_is_directory=True)
        command(fixture, alias, failure=(errno.ENOTDIR, 1))
        require(not collection.exists(), "A profile alias was adopted")
    elif case == "profile-parent-symlink":
        alias = home / "alias"
        alias.symlink_to(home, target_is_directory=True)
        command(fixture, alias / "profile", failure=(errno.ELOOP, 1))
        require(not collection.exists(), "A parent alias was adopted")
    elif case == "collection-symlink":
        collection.symlink_to(outside, target_is_directory=True)
        command(fixture, profile, failure=(errno.ENOTDIR, 4))
        require(set(outside.iterdir()) == {marker}, "Allocation wrote through a collection symlink")
    elif case in ("unsafe-collection", "denied-collection"):
        collection.mkdir(mode=0o700)
        (collection / "unrelated").write_bytes(b"keep collection data")
        collection.chmod(0o755 if case == "unsafe-collection" else 0o000)
        try:
            command(fixture, profile, failure=(errno.EINVAL, 5) if case == "unsafe-collection"
                    else (errno.EACCES, 4))
            require(stat.S_IMODE(collection.stat().st_mode) ==
                    (0o755 if case == "unsafe-collection" else 0o000), "Admission repaired existing permissions")
        finally:
            collection.chmod(0o700)
        require((collection / "unrelated").read_bytes() == b"keep collection data"
                and set(collection.iterdir()) == {collection / "unrelated"}, "Admission changed existing data")
    elif case in ("collection-file", "collection-pipe"):
        if case == "collection-file":
            collection.write_bytes(b"keep file")
        else:
            os.mkfifo(collection, 0o600)
        command(fixture, profile, failure=(errno.ENOTDIR, 4))
        require(collection.read_bytes() == b"keep file" if case == "collection-file"
                else stat.S_ISFIFO(collection.lstat().st_mode), "Rejected collection was changed")
    elif case == "restrictive-umask":
        try:
            command(fixture, profile, failure=(errno.EACCES, 4), prepare=lambda: os.umask(0o777))
            require(collection.is_dir() and stat.S_IMODE(collection.stat().st_mode) == 0o000,
                    "Restrictive allocation silently repaired permissions or lost its residue")
        finally:
            if collection.exists():
                collection.chmod(0o700)
    elif case == "sync-denied":
        command(fixture, profile, failure=(errno.EPERM, 10), prepare=deny_directory_sync)
        retained = list(collection.iterdir())
        require(len(retained) == 1 and list(retained[0].iterdir()) == [], "Failed sync lost its precise profile residue")
    elif case == "path-corpus":
        generator = random.Random(20261006)
        paths = [os.fsencode(profile) + b"\0child", b"", b"/", b"relative",
                 os.fsencode(profile) + b"/", b"/" + b"a" * 4096]
        for _ in range(100):
            suffix = generator.choice((b"/../profile", b"/./child", b"//child", b"\0child", b"/"))
            paths.append(os.fsencode(profile) + suffix)
        for path in paths:
            command(fixture, path, failure=(errno.EINVAL, 0))
        require(not collection.exists(), "Invalid path corpus changed the profile")
    require(marker.read_bytes() == b"keep existing data", "Allocation changed unrelated data")
    print("Session allocation case passed: " + case, flush=True)


parser = argparse.ArgumentParser()
parser.add_argument("--fixture", required=True)
parser.add_argument("--case", choices=CASES, action="append")
arguments = parser.parse_args()
fixture = str(Path(arguments.fixture).resolve(strict=True))
for case in arguments.case or CASES:
    with own_children(prefix="xsa-") as home:
        execute(fixture, home, case)
