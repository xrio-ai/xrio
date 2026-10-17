# SPDX-License-Identifier: AGPL-3.0-only
"""Check each phase's resource record against a cgroup made of real files."""

from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from asan_resources import COLUMNS, MIB, watch


class AsanResourcesTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.cgroup = self.root / "cgroup"
        self.cgroup.mkdir()
        self.control = self.root / "control"
        self.control.mkdir()
        self.stop = self.control / "stopped"
        self.set_usage(current=900, file=500, shmem=100)
        self.set_events(max=10, oom=0, oom_kill=1)
        self.set_pressures(memory=2_000_000, cpu=500_000, io=40_000_000)

    def write(self, name, text):
        (self.cgroup / name).write_text(text)

    def set_usage(self, current, file, shmem):
        self.write("memory.current", f"{current * MIB}\n")
        self.write("memory.stat",
                   f"anon {(current - file) * MIB}\nfile {file * MIB}\nkernel_stack 32768\nshmem {shmem * MIB}\n")

    def set_events(self, max, oom, oom_kill):
        self.write("memory.events", f"low 0\nhigh 0\nmax {max}\noom {oom}\noom_kill {oom_kill}\n")

    def set_pressures(self, **some):
        # Each file's full line holds less, which the record leaves out.
        for resource, total in some.items():
            self.write(resource + ".pressure",
                       f"some avg10=0.00 avg60=0.00 avg300=0.00 total={total}\n"
                       f"full avg10=0.00 avg60=0.00 avg300=0.00 total={total // 2}\n")

    def stalls(self, row):
        return row["memory_stall_seconds"], row["cpu_stall_seconds"], row["io_stall_seconds"]

    def test_counts_shared_memory_as_held_and_nothing_from_before_the_phase(self):
        self.stop.touch()
        row = watch(self.cgroup, "persona", self.control)
        self.assertEqual(row["phase"], "persona")
        self.assertEqual((row["peak_mib"], row["peak_uncached_mib"]), ("900", "500"))
        self.assertEqual((row["max"], row["oom"], row["oom_kill"]), ("0", "0", "0"))
        self.assertEqual(self.stalls(row), ("0.0", "0.0", "0.0"))

    def test_keeps_the_highest_sample_and_the_phase_counts(self):
        # Each pause moves the cgroup to its next state; the last also ends the phase.
        def peak():
            self.set_usage(current=15_000, file=4_000, shmem=1_500)

        def last():
            self.set_usage(current=8_000, file=7_000, shmem=0)
            self.set_events(max=17_475, oom=1, oom_kill=3)
            self.set_pressures(memory=9_300_000, cpu=1_700_000, io=78_600_000)
            self.stop.touch()

        states = iter([peak, last])
        row = watch(self.cgroup, "parity", self.control, pause=lambda: next(states)())
        self.assertEqual((row["peak_mib"], row["peak_uncached_mib"]), ("15000", "12500"))
        self.assertEqual((row["max"], row["oom"], row["oom_kill"]), ("17465", "1", "2"))
        self.assertEqual(self.stalls(row), ("7.3", "1.2", "38.6"))
        self.assertEqual(row["memory_peak_mib"], "-")

    def test_says_it_has_started_by_its_first_pause(self):
        def first_pause():
            self.assertTrue((self.control / "started").exists())
            self.stop.touch()

        watch(self.cgroup, "parity", self.control, pause=first_pause)

    def test_does_not_start_the_phase_without_its_starting_counts(self):
        (self.cgroup / "memory.events").unlink()
        with self.assertRaises(FileNotFoundError):
            watch(self.cgroup, "parity", self.control)
        self.assertFalse((self.control / "started").exists())

    def test_samples_once_more_after_the_stop(self):
        self.stop.touch()
        self.set_usage(current=12_000, file=1_000, shmem=0)
        row = watch(self.cgroup, "integration", self.control)
        self.assertEqual(row["peak_mib"], "12000")

    def test_reports_the_kernel_peak_where_kept_and_no_stall_where_not(self):
        (self.cgroup / "memory.peak").write_text(f"{16 * 1024 * MIB}\n")
        (self.cgroup / "cpu.pressure").unlink()
        self.stop.touch()
        row = watch(self.cgroup, "persona", self.control)
        self.assertEqual(row["memory_peak_mib"], "16384")
        self.assertEqual(self.stalls(row), ("0.0", "-", "0.0"))

    def test_appends_one_row_for_each_phase_under_one_header(self):
        table = self.root / "resources.tsv"
        self.stop.touch()
        for phase in ("native-content_unittests", "parity"):
            subprocess.run(
                [sys.executable, str(Path(__file__).with_name("asan_resources.py")),
                 str(self.cgroup), phase, str(table), str(self.control)], check=True)
        lines = table.read_text().splitlines()
        self.assertEqual(lines[0].split("\t"), list(COLUMNS))
        self.assertEqual([line.split("\t")[0] for line in lines[1:]], ["native-content_unittests", "parity"])

    def test_a_cgroup_without_memory_files_fails(self):
        (self.cgroup / "memory.current").unlink()
        self.stop.touch()
        with self.assertRaises(FileNotFoundError):
            watch(self.cgroup, "parity", self.control)


if __name__ == "__main__":
    unittest.main()
