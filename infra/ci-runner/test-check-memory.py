# SPDX-License-Identifier: AGPL-3.0-only
"""Check which resource records fail a CI step, and what the step prints."""

from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).with_name("check-memory.py")
HEADER = ("phase", "peak_mib", "peak_uncached_mib", "max", "oom", "oom_kill",
          "memory_stall_seconds", "cpu_stall_seconds", "io_stall_seconds", "memory_peak_mib")


class CheckMemoryTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.table = Path(self.directory.name) / "resources.tsv"

    def run_check(self, peak, uncached, max_events=0, oom=0, oom_kill=0, rows=1, options=()):
        row = ["persona", str(peak), str(uncached), str(max_events), str(oom), str(oom_kill), "0.0", "0.0", "0.0", "-"]
        self.table.write_text("\t".join(HEADER) + "\n" + ("\t".join(row) + "\n") * rows)
        return subprocess.run([sys.executable, str(SCRIPT), *options, str(self.table)], capture_output=True, text=True)

    def test_prints_the_peaks_and_events_and_passes_well_under_the_ceiling(self):
        result = self.run_check(peak=8_452, uncached=8_446)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(result.stdout.strip(), "Memory of the persona step: peak 8,452 MiB, "
                         "8,446 MiB less page cache; max 0, oom 0, oom_kill 0")

    def test_a_max_event_alone_fails_nothing(self):
        # The container reached its limit on page cache it could reclaim.
        result = self.run_check(peak=16_384, uncached=9_100, max_events=3_110)
        self.assertEqual(result.returncode, 0, result.stdout)
        self.assertNotIn("::error::", result.stdout)

    def test_the_ceiling_itself_passes_and_one_mib_more_fails(self):
        self.assertEqual(self.run_check(peak=13_000, uncached=12_288).returncode, 0)
        result = self.run_check(peak=13_000, uncached=12_289)
        self.assertEqual(result.returncode, 1)
        self.assertIn("::error::The persona step came too close to the runner's memory limit: "
                      "it held 12,289 MiB less page cache, more than 12,288.", result.stdout)
        self.assertIn("maxWorkers in vitest.config.ts", result.stdout)

    def test_an_oom_or_an_oom_kill_fails_whatever_the_peak(self):
        for oom, oom_kill in ((1, 0), (0, 1), (37, 2)):
            with self.subTest(oom=oom, oom_kill=oom_kill):
                result = self.run_check(peak=16_384, uncached=7_000, max_events=1, oom=oom, oom_kill=oom_kill)
                self.assertEqual(result.returncode, 1)
                self.assertIn(f"the kernel ran out of memory in it (oom {oom}, oom_kill {oom_kill})", result.stdout)

    def test_names_every_reason(self):
        result = self.run_check(peak=16_384, uncached=16_367, max_events=3_510, oom=37, oom_kill=2)
        self.assertEqual(result.returncode, 1)
        self.assertIn("(oom 37, oom_kill 2); it held 16,367 MiB less page cache", result.stdout)

    def test_without_a_ceiling_any_peak_passes_and_says_so(self):
        result = self.run_check(peak=16_384, uncached=16_367, max_events=3_510, options=["--no-ceiling"])
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(result.stdout.strip(), "Memory of the persona step: peak 16,384 MiB, "
                         "16,367 MiB less page cache; max 3510, oom 0, oom_kill 0 "
                         "(no ceiling: an oom or an oom_kill alone fails it)")

    def test_without_a_ceiling_an_oom_or_an_oom_kill_still_fails(self):
        for oom, oom_kill in ((1, 0), (0, 1), (37, 2)):
            with self.subTest(oom=oom, oom_kill=oom_kill):
                result = self.run_check(peak=16_384, uncached=16_367, max_events=1, oom=oom, oom_kill=oom_kill,
                                        options=["--no-ceiling"])
                self.assertEqual(result.returncode, 1)
                self.assertIn(f"the kernel ran out of memory in it (oom {oom}, oom_kill {oom_kill}).", result.stdout)
                self.assertNotIn("less page cache, more than", result.stdout)

    def test_arguments_other_than_the_option_and_a_table_are_refused(self):
        for arguments in ([], ["--ceiling", "t"], ["--no-ceiling"], ["--no-ceiling", "--no-ceiling"], ["a", "b"]):
            with self.subTest(arguments=arguments):
                result = subprocess.run([sys.executable, str(SCRIPT), *arguments], capture_output=True, text=True)
                self.assertEqual(result.returncode, 2)
                self.assertIn("usage: check-memory.py [--no-ceiling] TABLE", result.stderr)

    def test_a_record_without_exactly_one_row_fails(self):
        for rows in (0, 2):
            with self.subTest(rows=rows):
                result = self.run_check(peak=1, uncached=1, rows=rows)
                self.assertEqual(result.returncode, 1)
                self.assertIn("must hold a header and one row", result.stderr)


if __name__ == "__main__":
    unittest.main()
