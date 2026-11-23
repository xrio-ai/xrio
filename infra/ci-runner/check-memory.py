# SPDX-License-Identifier: AGPL-3.0-only
"""Print how much memory a CI step held, and fail it when it came too close
to the runner's limit.

    check-memory.py TABLE

TABLE is the resource record browser/tools/asan_resources.py wrote for the
step: a header and one row. run-browser-tests.sh runs this after the command
of a step that sets XRIO_MEMORY_CHECK.

The step fails when the kernel ran out of memory in it (oom or oom_kill), or
when its peak less page cache passed CEILING_MIB. A `max` event alone fails
nothing: a runner's container lives for days, and the pages of the staged
builds it read are charged to it, so it can reach its limit on page cache,
which reclaim frees there, while its processes are in no danger. Memory less
page cache cannot be freed that way.
"""

from pathlib import Path
import sys

# Three quarters of a runner's 16 GiB, above what the Persona and
# integration suites hold at their file concurrency (each project's comment
# in vitest.config.ts gives the measurements). Past it, the binaries' pages,
# which the processes run from and which count against the limit too, and
# peaks shorter than the record's sampling leave too little room.
CEILING_MIB = 12 * 1024


def check(row: dict[str, str]) -> list[str]:
    """The reasons the step fails, if any."""
    reasons = []
    oom, oom_kill = int(row["oom"]), int(row["oom_kill"])
    if oom or oom_kill:
        reasons.append(f"the kernel ran out of memory in it (oom {oom}, oom_kill {oom_kill})")
    uncached = int(row["peak_uncached_mib"])
    if uncached > CEILING_MIB:
        reasons.append(f"it held {uncached:,} MiB less page cache, more than {CEILING_MIB:,}")
    return reasons


def main() -> int:
    if len(sys.argv) != 2:
        print("usage: check-memory.py TABLE", file=sys.stderr)
        return 2
    lines = Path(sys.argv[1]).read_text().splitlines()
    if len(lines) != 2:
        print(f"::error::{sys.argv[1]} must hold a header and one row; it holds {len(lines)} lines", file=sys.stderr)
        return 1
    row = dict(zip(lines[0].split("\t"), lines[1].split("\t")))
    step = row["phase"]
    print(f"Memory of the {step} step: peak {int(row['peak_mib']):,} MiB, "
          f"{int(row['peak_uncached_mib']):,} MiB less page cache; "
          f"max {row['max']}, oom {row['oom']}, oom_kill {row['oom_kill']}")
    reasons = check(row)
    if not reasons:
        return 0
    print(f"::error::The {step} step came too close to the runner's memory limit: {'; '.join(reasons)}. "
          "Lower the suite's file concurrency, its maxWorkers in vitest.config.ts, rather than raise the "
          "runner's limit; a single file that needs this much goes to the maintainers.")
    return 1


if __name__ == "__main__":
    sys.exit(main())
