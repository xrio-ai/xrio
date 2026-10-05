#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Contain real Node/native adapter tests in an outer unprivileged ancestry."""

import argparse
from http.server import ThreadingHTTPServer
import json
import os
from pathlib import Path
import subprocess
import threading
import select
import signal
import time

from BrowserOwnerChromium import FixtureHandler
from FixtureOwner import assert_no_children, own_children, require
from StorageOwnership import command, ROOT_ID
from StorageRetirement import record_removal, retire


def parent_frame(pipe):
    """Read one bounded, deadline-limited Node fixture acknowledgement."""
    require(pipe is not None, "Node parent acknowledgement pipe missing")
    pending = b""
    deadline = time.monotonic() + 10
    while b"\n" not in pending:
        remaining = deadline - time.monotonic()
        require(remaining > 0 and select.select([pipe], [], [], remaining)[0],
                "Node parent acknowledgement deadline expired")
        block = os.read(pipe.fileno(), 1)
        require(block, "Node parent closed before its acknowledgement")
        pending += block
        require(len(pending) <= 1024, "Node parent acknowledgement exceeded its bound")
    return json.loads(pending)


def parent_control(owner, writer, root, mode):
    """Observe a real Node consumer without a test runner keeping it alive."""
    marker = root / ("parent-" + mode)
    parent = subprocess.Popen([
        "node", "packages/driver/test/OwnerParent.ts", owner, writer, str(marker), mode,
    ], stdout=subprocess.PIPE)
    parent_identity = os.pidfd_open(parent.pid)
    owner_identity = None
    try:
        frame = parent_frame(parent.stdout)
        require(isinstance(frame, dict) and set(frame) == {"ownerPid", "browserPid"},
                "Node parent did not provide private owner identity")
        require(all(type(value) is int and 0 < value <= 2147483647 for value in frame.values()),
                "Node parent supplied invalid process identity")
        owner_identity = os.pidfd_open(frame["ownerPid"])
        require(marker.stat().st_size > 0, "Acknowledged native writer bytes missing")
        if mode == "kill":
            signal.pidfd_send_signal(parent_identity, signal.SIGKILL)
            require(parent.wait(timeout=5) == -signal.SIGKILL, "Node parent did not reach the requested fault")
            require(select.select([owner_identity], [], [], 10)[0], "Native owner did not survive to retire its writers")
            child, status = os.waitpid(frame["ownerPid"], 0)
            require(child == frame["ownerPid"] and os.WIFEXITED(status) and os.WEXITSTATUS(status) == 0,
                    "Native owner did not establish completion after Node parent loss")
        else:
            completion = parent_frame(parent.stdout)
            require(completion == {"browserPid": frame["browserPid"], "browserStatus": signal.SIGTERM},
                    "The Node completion waiter did not observe the actual barrier")
            require(parent.wait(timeout=5) == 0, "Node completion waiter did not exit successfully")
        assert_no_children()
        print(json.dumps({"case": "node-parent-" + mode,
                          "outerBarrier": "ECHILD", "directoryRemoved": False}), flush=True)
    finally:
        os.close(parent_identity)
        if owner_identity is not None:
            os.close(owner_identity)
        if parent.stdout is not None:
            parent.stdout.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--owner", required=True)
    parser.add_argument("--writer", required=True)
    parser.add_argument("--browser", required=True)
    parser.add_argument("--version", required=True)
    arguments = parser.parse_args()
    owner = str(Path(arguments.owner).resolve(strict=True))
    writer = str(Path(arguments.writer).resolve(strict=True))
    for owned_run in (False, True):
        # The owner-death negative deliberately leaves a writer for outer
        # containment. Fresh ancestry isolates the checked-removal positives.
        with own_children(prefix="xn-") as root:
            environment = {
                **os.environ,
                "XRIO_BROWSER_OWNER_PATH": owner,
                "XRIO_OWNER_WRITER_PATH": writer,
                "XRIO_OWNER_FIXTURE_ROOT": str(root),
                "XRIO_OWNER_BROWSER_PATH": str(Path(arguments.browser).resolve(strict=True)),
                "XRIO_OWNER_BROWSER_VERSION": arguments.version,
            }
            for key in ("XRIO_OWNER_STORAGE_ROOT", "XRIO_OWNER_STORAGE_ROOT_ID"):
                environment.pop(key, None)
            storage = root / "storage"
            preserved = {}
            if owned_run:
                command(owner, storage, "initialize", "initialized")
                for identity in ("1" * 32, "2" * 32, "0" * 32):
                    command(owner, storage, "create-run", "created", run_id=identity)
                preserved = {storage / "root": (storage / "root").read_bytes(),
                             storage / ("0" * 32) / "profile/data": b"keep neighboring Run"}
                (storage / ("0" * 32) / "profile/data").write_bytes(preserved[storage / ("0" * 32) / "profile/data"])
                environment.update({"XRIO_OWNER_STORAGE_ROOT": str(storage), "XRIO_OWNER_STORAGE_ROOT_ID": ROOT_ID})
            server = ThreadingHTTPServer(("127.0.0.1", 0), FixtureHandler)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                environment["XRIO_OWNER_STORAGE_URL"] = f"http://127.0.0.1:{server.server_port}/"
                subprocess.run([
                    "node", "node_modules/vitest/vitest.mjs", "run", "--project", "integration",
                    "packages/driver/test/NodeBrowserOwner.integration.test.ts",
                    *(["-t", " in an owned Run"] if owned_run else []),
                ], env=environment, check=True)
                if owned_run:
                    assert_no_children()
                    for identity, status in (("1" * 32, 0), ("2" * 32, signal.SIGKILL)):
                        run = storage / identity
                        require((run / "writers-stopped").read_text() == f"XRIO_WRITERS_STOPPED 1 {identity} {status}\n",
                                "Real Node/Chromium completion lacks its matching durable receipt")
                        report = retire(owner, storage, "removed", status, run_id=identity)
                        require(report["browserStatus"] == status and not run.exists(),
                                "Real Node/Chromium Run did not reach checked removal")
                        record_removal(root, identity, status)
                        command(owner, storage, "acknowledge-run", "acknowledged", run_id=identity)
                        require(not (storage / ("retired-" + identity)).exists(),
                                "Real Node/Chromium proof was not acknowledged after durable caller recording")
                    require(all(path.read_bytes() == value for path, value in preserved.items()),
                            "Real Node/Chromium removal changed unrelated storage")
                    print(json.dumps({"case": "node-owned-chromium", "runsRemoved": 2, "proofsAcknowledged": 2,
                                      "outerBarrier": "ECHILD"}), flush=True)
            finally:
                server.shutdown()
                thread.join()
                server.server_close()
    for mode in ("wait", "kill"):
        with own_children() as root:
            parent_control(owner, writer, root, mode)
