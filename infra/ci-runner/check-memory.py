# SPDX-License-Identifier: AGPL-3.0-only
"""Print how much memory a CI step held, and fail it when it came too close
to the runner's limit.

    check-memory.py [--no-ceiling] TABLE

TABLE is the resource record browser/tools/asan_resources.py wrote for the
step: a header and one row. run-browser-tests.sh runs this after the command
of a step that sets XRIO_MEMORY_CHECK, with --no-ceiling when the step also
sets XRIO_MEMORY_CEILING to none.

The step fails when the kernel ran out of memory in it: an oom, the container
at its limit with an allocation that reclaim could not satisfy, or an
oom_kill, a process the kernel ended for it. Unless given --no-ceiling, it
also fails when its peak less page cache passed CEILING_MIB. A `max` event
alone fails nothing: a runner's container lives for days, and the pages of
the staged builds it read are charged to it, so it can reach its limit on
page cache, which reclaim frees there, while its processes are in no danger.
Memory less page cache cannot be freed that way.

--no-ceiling is for a step whose ordinary peak sits too close to the ceiling
for it to tell a heavier change from the spread between runs: pnpm check,
whose unit tests peaked at 10.1 to 11.2 GiB with 32 files at once. The
ceiling's room, for the binaries' pages and for peaks shorter than the
record's sampling, is then not checked, and the 12 GiB the unit tests'
worker count aims at is an aim. An oom or an oom_kill still fails it, so
that a process the kernel ended does not read as a test that failed by
itself.
"""

from pathlib import Path
import sys

# Three quarters of a runner's 16 GiB, above what the Persona and
# integration suites hold at their file concurrency (each project's comment
# in vitest.config.ts gives the measurements). Past it, the binaries' pages,
# which the processes run from and which count against the limit too, and
# peaks shorter than the record's sampling leave too little room.
CEILING_MIB = 12 * 1024


def check(row: dict[str, str], ceiling: bool = True) -> list[str]:
    """The reasons the step fails, if any; with ceiling false, an oom or an
    oom_kill alone."""
    reasons = []
    oom, oom_kill = int(row["oom"]), int(row["oom_kill"])
    if oom or oom_kill:
        reasons.append(f"the kernel ran out of memory in it (oom {oom}, oom_kill {oom_kill})")
    uncached = int(row["peak_uncached_mib"])
    if ceiling and uncached > CEILING_MIB:
        reasons.append(f"it held {uncached:,} MiB less page cache, more than {CEILING_MIB:,}")
    return reasons


def main() -> int:
    arguments = sys.argv[1:]
    ceiling = arguments[:1] != ["--no-ceiling"]
    if not ceiling:
        arguments = arguments[1:]
    if len(arguments) != 1 or arguments[0].startswith("-"):
        print("usage: check-memory.py [--no-ceiling] TABLE", file=sys.stderr)
        return 2
    table = arguments[0]
    lines = Path(table).read_text().splitlines()
    if len(lines) != 2:
        print(f"::error::{table} must hold a header and one row; it holds {len(lines)} lines", file=sys.stderr)
        return 1
    row = dict(zip(lines[0].split("\t"), lines[1].split("\t")))
    step = row["phase"]
    print(f"Memory of the {step} step: peak {int(row['peak_mib']):,} MiB, "
          f"{int(row['peak_uncached_mib']):,} MiB less page cache; "
          f"max {row['max']}, oom {row['oom']}, oom_kill {row['oom_kill']}"
          + ("" if ceiling else " (no ceiling: an oom or an oom_kill alone fails it)"))
    reasons = check(row, ceiling)
    if not reasons:
        return 0
    print(f"::error::The {step} step came too close to the runner's memory limit: {'; '.join(reasons)}. "
          "Lower the suite's file concurrency, its maxWorkers in vitest.config.ts, rather than raise the "
          "runner's limit; a single file that needs this much goes to the maintainers.")
    return 1


if __name__ == "__main__":
    sys.exit(main())
