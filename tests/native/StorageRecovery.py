#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Contain real Engine recovery and owned writers in a private ancestry."""

import argparse
import os
from pathlib import Path
import subprocess
import time

from FixtureOwner import assert_no_children, own_children


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--owner", required=True)
    parser.add_argument("--writer", required=True)
    parser.add_argument("--browser", required=True)
    parser.add_argument("--version", required=True)
    arguments = parser.parse_args()
    with own_children(prefix="xsr-") as root:
        environment = {
            **os.environ,
            "XRIO_BROWSER_OWNER_PATH": str(Path(arguments.owner).resolve(strict=True)),
            "XRIO_OWNER_WRITER_PATH": str(Path(arguments.writer).resolve(strict=True)),
            "XRIO_OWNER_FIXTURE_ROOT": str(root),
            "XRIO_BROWSER_PATH": str(Path(arguments.browser).resolve(strict=True)),
            "XRIO_BROWSER_VERSION": arguments.version,
        }
        subprocess.run([
            "node", "node_modules/vitest/vitest.mjs", "run", "--project", "integration",
            "packages/engine/test/StorageRecovery.integration.test.ts",
        ], env=environment, check=True)
        # Exact caller death reparents its still-owning native helper here.
        # Wait for terminal observation before the final ECHILD assertion;
        # only native admission in the test supplies storage deletion authority.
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
