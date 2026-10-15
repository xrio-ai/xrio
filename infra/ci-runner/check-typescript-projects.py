# SPDX-License-Identifier: AGPL-3.0-only
"""Check tracked TypeScript membership. Run through pnpm exec for the workspace tsc."""

import json
from pathlib import Path
import subprocess
import sys


def command(*arguments, cwd=None):
    """Preserve compiler and Git failures instead of treating them as empty lists."""
    return subprocess.run(
        arguments, cwd=cwd, check=True, capture_output=True, text=True
    ).stdout


def main():
    root = Path(command("git", "rev-parse", "--show-toplevel").strip()).resolve()
    names = command(
        "git", "ls-files", "-z", "--", "*.ts", "*.tsx", "*.mts", "*.cts", cwd=root
    ).split("\0")
    tracked = [name for name in names if name]
    pending = [root / "tsconfig.json"]
    visited = set()
    included = set()
    while pending:
        project = pending.pop().resolve()
        if project in visited:
            continue
        visited.add(project)
        config = json.loads(command("tsc", "--showConfig", "-p", str(project), cwd=root))
        files = command("tsc", "--listFilesOnly", "-p", str(project), cwd=root)
        included.update((root / name).resolve() for name in files.splitlines() if name)
        for reference in config.get("references", []):
            target = project.parent / reference["path"]
            if target.suffix != ".json":
                target /= "tsconfig.json"
            pending.append(target)

    missing = sorted(name for name in tracked if (root / name).resolve() not in included)
    if missing:
        print("Tracked TypeScript files outside the root project graph:", file=sys.stderr)
        for name in missing:
            print(f"  {name}", file=sys.stderr)
        return 1
    print(f"All {len(tracked)} tracked TypeScript files belong to a project.")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except subprocess.CalledProcessError as error:
        print(error.stdout + error.stderr, file=sys.stderr, end="")
        sys.exit(1)
