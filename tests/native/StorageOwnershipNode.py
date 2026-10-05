#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Contain real Node storage commands and owned writers in a private ancestry."""

import argparse
import os
from pathlib import Path
import subprocess

from FixtureOwner import assert_no_children, own_children


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--owner", required=True)
    parser.add_argument("--writer", required=True)
    arguments = parser.parse_args()
    with own_children(prefix="xs-") as root:
        environment = {
            **os.environ,
            "XRIO_BROWSER_OWNER_PATH": str(Path(arguments.owner).resolve(strict=True)),
            "XRIO_OWNER_WRITER_PATH": str(Path(arguments.writer).resolve(strict=True)),
            "XRIO_OWNER_FIXTURE_ROOT": str(root),
        }
        subprocess.run([
            "node", "node_modules/vitest/vitest.mjs", "run", "--project", "integration",
            "packages/driver/test/NodeStorageOwnership.integration.test.ts",
        ], env=environment, check=True)
        assert_no_children()
