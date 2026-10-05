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
    with own_children() as root:
        environment = {
            **os.environ,
            "XRIO_BROWSER_OWNER_PATH": owner,
            "XRIO_OWNER_WRITER_PATH": writer,
            "XRIO_OWNER_FIXTURE_ROOT": str(root),
            "XRIO_OWNER_BROWSER_PATH": str(Path(arguments.browser).resolve(strict=True)),
            "XRIO_OWNER_BROWSER_VERSION": arguments.version,
        }
        server = ThreadingHTTPServer(("127.0.0.1", 0), FixtureHandler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            environment["XRIO_OWNER_STORAGE_URL"] = f"http://127.0.0.1:{server.server_port}/"
            subprocess.run([
                "node", "node_modules/vitest/vitest.mjs", "run", "--project", "integration",
                "packages/driver/test/NodeBrowserOwner.integration.test.ts",
            ], env=environment, check=True)
        finally:
            server.shutdown()
            thread.join()
            server.server_close()
    for mode in ("wait", "kill"):
        with own_children() as root:
            parent_control(owner, writer, root, mode)
