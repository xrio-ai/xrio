#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Interrupt real mount fixtures and require contained or retained host files."""

import argparse
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import tempfile
import time


def docker(*arguments):
    """Bound a real daemon operation without changing shared daemon state."""
    return subprocess.run(["docker", *arguments], capture_output=True, text=True, timeout=10)


def inspect(identifier):
    """Require a successful daemon lookup or successful confirmation of absence."""
    result = docker("inspect", identifier)
    if result.returncode == 0:
        return json.loads(result.stdout)[0]
    listing = docker("ps", "-a", "--no-trunc", "--filter", "id=" + identifier, "--format", "{{.ID}}")
    if listing.returncode != 0 or listing.stdout.strip():
        raise RuntimeError("Container state is uncertain")
    return None


def fixture_home(state, root):
    """Bind a labeled object to this controller's exclusive private mount."""
    mounts = [entry for entry in state["Mounts"] if entry["Destination"] == "/fixture"
              and Path(entry["Source"]).is_relative_to(root)]
    if len(mounts) != 1:
        raise RuntimeError("Container label does not bind the private fixture")
    return Path(mounts[0]["Source"])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--script", default=str(Path(__file__).with_name("StorageOwnershipMounts.sh")))
    parser.add_argument("--build", required=True)
    parser.add_argument("--image", required=True)
    parser.add_argument("--wrapper-log", type=Path)
    parser.add_argument("--case", choices=("interruption", "container-loss"), default="interruption")
    arguments = parser.parse_args()
    root = Path(tempfile.mkdtemp(prefix="xrio-mount-interruption-"))
    ownership = "label=xrio.storage-mount-owner-root=" + str(root)
    process = None
    owned = set()
    contained = True
    try:
        with (arguments.wrapper_log or root / "wrapper.log").open("x") as log:
            process = subprocess.Popen(
                ["bash", arguments.script, arguments.build, arguments.image], stdout=log, stderr=subprocess.STDOUT,
                env={**os.environ, "TMPDIR": str(root), "XRIO_STORAGE_MOUNT_HOLD": "1"}, start_new_session=True)
            deadline = time.monotonic() + 30
            selected = None
            while time.monotonic() < deadline and process.poll() is None:
                listing = docker("ps", "-a", "--no-trunc", "--filter", ownership, "--format", "{{.ID}}")
                if listing.returncode != 0:
                    raise RuntimeError("Cannot list owned fixture candidates")
                for identifier in listing.stdout.split():
                    state = inspect(identifier)
                    if state is None:
                        continue
                    home = fixture_home(state, root)
                    owned.add(identifier)
                    if state["State"]["Running"] and docker("pause", identifier).returncode == 0:
                        selected = (identifier, home)
                        break
                if selected:
                    break
                time.sleep(0.005)
            if selected is None:
                raise RuntimeError("Did not capture a live owned container; no interruption result")
            identifier, home = selected
            before = inspect(identifier)
            if before is None or not before["State"]["Paused"] or not home.exists():
                raise RuntimeError("Interruption precondition failed")
            if arguments.case == "interruption":
                os.killpg(process.pid, signal.SIGTERM)
            elif docker("unpause", identifier).returncode != 0 or docker("rm", "-f", identifier).returncode != 0:
                raise RuntimeError("Cannot remove the owned fault container")
            status = process.wait(timeout=20)
            after = inspect(identifier)
            running = after is not None and after["State"]["Running"]
            retained = home.exists()
            print(json.dumps({"case": "mount-wrapper-" + arguments.case, "wrapperStatus": status,
                              "pausedBefore": True, "containerRunningAfter": running,
                              "fixtureRetainedAfter": retained}), flush=True)
            if running and not retained:
                raise RuntimeError("Interrupted wrapper removed files before container containment")
            if arguments.case == "container-loss" and (status != 2 or not retained or after is not None):
                raise RuntimeError("Unknown container removal did not retain its fixture obligation")
    finally:
        if process is not None and process.poll() is None:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait(timeout=5)
        listing = docker("ps", "-a", "--no-trunc", "--filter", ownership, "--format", "{{.ID}}")
        if listing.returncode != 0:
            contained = False
        else:
            owned.update(listing.stdout.split())
        for identifier in owned:
            state = inspect(identifier)
            if state is not None:
                fixture_home(state, root)
                if state["State"]["Paused"]:
                    docker("unpause", identifier)
                if docker("rm", "-f", identifier).returncode != 0:
                    contained = False
        if contained:
            shutil.rmtree(root)
        else:
            raise RuntimeError("Outer fixture retained uncertain container files: " + str(root))
