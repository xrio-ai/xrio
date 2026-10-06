#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Contain actual CLI operations and require joined child cleanup."""

import argparse
import os
from pathlib import Path
import subprocess
import time

from FixtureOwner import assert_no_children, own_children


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--owner", required=True)
    parser.add_argument("--browser", required=True)
    arguments = parser.parse_args()
    with own_children(prefix="xcl-") as root:
        environment = {
            **os.environ,
            "XRIO_BROWSER_OWNER_PATH": str(Path(arguments.owner).resolve(strict=True)),
            "XRIO_BROWSER_PATH": str(Path(arguments.browser).resolve(strict=True)),
            "XRIO_OWNER_FIXTURE_ROOT": str(root),
        }
        subprocess.run([
            "node", "node_modules/vitest/vitest.mjs", "run", "--project", "integration",
            "apps/xrio/test/OwnedCli.integration.test.ts", "apps/xrio/test/Cli.integration.test.ts",
        ], env=environment, check=True)
        subprocess.run([
            "python3", "tests/native/OwnedCliProcess.py", "--owner", environment["XRIO_BROWSER_OWNER_PATH"],
            "--browser", environment["XRIO_BROWSER_PATH"], "--database", environment["XRIO_LOCATION_DATABASE"],
            "--root", str(root),
        ], env=environment, check=True)
        # Exact caller death reparents its owning helper to this outer waiter.
        # Reaping it supplies no storage authority; the actual CLI must recover.
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            try:
                child, status = os.waitpid(-1, os.WNOHANG | 0x40000000)
            except ChildProcessError:
                break
            if child:
                print("Adopted owned helper terminal status", status, flush=True)
            else:
                time.sleep(0.01)
        assert_no_children()
