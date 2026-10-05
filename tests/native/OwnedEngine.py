#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Contain actual Engine operations and startup recovery in a private ancestry."""

import argparse
import os
from pathlib import Path
import subprocess

from FixtureOwner import assert_no_children, own_children


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--owner", required=True)
    parser.add_argument("--browser", required=True)
    parser.add_argument("--version", required=True)
    arguments = parser.parse_args()
    with own_children(prefix="xen-") as root:
        environment = {
            **os.environ,
            "XRIO_BROWSER_OWNER_PATH": str(Path(arguments.owner).resolve(strict=True)),
            "XRIO_BROWSER_PATH": str(Path(arguments.browser).resolve(strict=True)),
            "XRIO_BROWSER_VERSION": arguments.version,
            "XRIO_OWNER_FIXTURE_ROOT": str(root),
        }
        subprocess.run([
            "node", "node_modules/vitest/vitest.mjs", "run", "--project", "integration",
            "packages/engine/test/OwnedEngine.integration.test.ts",
        ], env=environment, check=True)
        assert_no_children()
