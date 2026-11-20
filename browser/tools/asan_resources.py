# SPDX-License-Identifier: AGPL-3.0-only
"""Record how close one phase of a run, an ASan phase or a CI step, comes
to its memory limit, and how long it waited for memory, CPU and disk.

    asan_resources.py CGROUP PHASE TABLE CONTROL

Its caller starts it before the phase, in the background: run-asan.sh before
each ASan phase, and infra/ci-runner/run-browser-tests.sh before the command
of a CI step that sets XRIO_MEMORY_CHECK, whose row
infra/ci-runner/check-memory.py then checks. It reads the container's cgroup,
CGROUP, then creates CONTROL/started, which the phase waits for, so that its
counts start with the phase. It samples the cgroup five times a second until
CONTROL/stopped exists, which its caller creates once the phase has ended,
then appends the phase's row to TABLE, whose first line names the columns,
separated by tabs:

- peak_mib: the highest memory.current sampled, in MiB. It counts page
  cache, which the run fills by reading its binaries and the kernel reclaims
  at the limit, so it reaches the limit even while the browsers are far from
  it.
- peak_uncached_mib: the highest sample of memory.current less its page
  cache of files: what processes and the kernel held, shared memory
  included, where /dev/shm is. It estimates what has to fit under the
  limit: the binaries' pages the processes run from count against it too,
  and fault back in when reclaim drops them.
- max, oom and oom_kill: memory.events' counts for the phase. How often the
  container came to its limit and the kernel reclaimed memory, how often
  that was not enough, and how many processes the kernel then ended.
- memory_stall_seconds, cpu_stall_seconds and io_stall_seconds: the seconds
  of the phase in which some of the container's processes waited for
  memory, for a CPU or for the disk, from memory.pressure, cpu.pressure and
  io.pressure; "-" where the kernel keeps no such record. A phase's timed
  tests fail more often the longer it waited, whether for its own load or
  the server's.
- memory_peak_mib: memory.peak, the highest memory.current since the
  container started, where the kernel keeps it (Linux 5.19 and later), and
  "-" elsewhere. The phase in which it last grew reached it.

Sampling misses a peak shorter than its interval; memory.events does not.
"""

from collections.abc import Callable
from pathlib import Path
import sys
import time


COLUMNS = ("phase", "peak_mib", "peak_uncached_mib", "max", "oom", "oom_kill",
           "memory_stall_seconds", "cpu_stall_seconds", "io_stall_seconds", "memory_peak_mib")
EVENTS = ("max", "oom", "oom_kill")
PRESSURES = ("memory", "cpu", "io")
MIB = 1024 * 1024


def keyed(path: Path) -> dict[str, int]:
    """A flat keyed cgroup file, such as memory.stat, as integers by key."""
    return {key: int(value) for key, value in
            (line.split() for line in path.read_text().splitlines())}


def stalled(cgroup: Path, resource: str) -> float | None:
    """The seconds some process waited for `resource`, if the kernel keeps them."""
    try:
        lines = (cgroup / (resource + ".pressure")).read_text().splitlines()
    except OSError:
        return None
    for line in lines:
        kind, *fields = line.split()
        if kind == "some":
            return int(dict(field.split("=", 1) for field in fields)["total"]) / 1e6
    return None


def usage(cgroup: Path) -> tuple[int, int]:
    """memory.current, and memory.current less its page cache of files."""
    current = int((cgroup / "memory.current").read_text())
    stat = keyed(cgroup / "memory.stat")
    # memory.stat's file counts shared memory too, which reclaim cannot
    # simply drop, unlike clean page cache.
    return current, current - (stat["file"] - stat["shmem"])


def watch(cgroup: Path, phase: str, control: Path,
          pause: Callable[[], None] = lambda: time.sleep(0.2)) -> dict[str, str]:
    """Reads the phase's starting counts from `cgroup`, then creates
    `control`/started, which the phase waits for; samples the cgroup between
    pauses until `control`/stopped exists, and returns the phase's row by
    column."""
    events_before = keyed(cgroup / "memory.events")
    stalls_before = [stalled(cgroup, resource) for resource in PRESSURES]
    (control / "started").touch()
    peak = peak_uncached = 0
    while True:
        # Checked before the sample, so that the last sample follows the phase.
        stopping = (control / "stopped").exists()
        current, uncached = usage(cgroup)
        peak, peak_uncached = max(peak, current), max(peak_uncached, uncached)
        if stopping:
            break
        pause()
    events = keyed(cgroup / "memory.events")
    stalls_after = [stalled(cgroup, resource) for resource in PRESSURES]
    try:
        memory_peak = str(int((cgroup / "memory.peak").read_text()) // MIB)
    except FileNotFoundError:
        memory_peak = "-"
    row = {"phase": phase, "peak_mib": str(peak // MIB), "peak_uncached_mib": str(peak_uncached // MIB)}
    row.update((name, str(events[name] - events_before[name])) for name in EVENTS)
    row.update((resource + "_stall_seconds", "-" if before is None or after is None else f"{after - before:.1f}")
               for resource, before, after in zip(PRESSURES, stalls_before, stalls_after))
    row["memory_peak_mib"] = memory_peak
    return row


def main() -> int:
    """Appends the phase's row to the table, which starts with its header."""
    if len(sys.argv) != 5:
        print("usage: asan_resources.py CGROUP PHASE TABLE CONTROL", file=sys.stderr)
        return 1
    cgroup, phase, table, control = Path(sys.argv[1]), sys.argv[2], Path(sys.argv[3]), Path(sys.argv[4])
    row = watch(cgroup, phase, control)
    with table.open("a") as output:
        if output.tell() == 0:
            output.write("\t".join(COLUMNS) + "\n")
        output.write("\t".join(row[column] for column in COLUMNS) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
