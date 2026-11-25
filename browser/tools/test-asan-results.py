# SPDX-License-Identifier: AGPL-3.0-only
"""Check run validation through real result files and diagnostic text."""

import json
from pathlib import Path
import random
import subprocess
import sys
import tempfile
import unittest

from asan_resources import COLUMNS as RESOURCE_COLUMNS
from asan_results import (CAPTURE_COMPLETE, CRASHES_ON_PURPOSE, INTENTIONAL_CRASHES, check_results,
                          crash_mark, rewrite_modules)


FATAL_LINE = ("[213:5:1008/232921.696761:FATAL:third_party/blink/renderer/core/"
              "inspector/devtools_session.cc:145] NOTREACHED hit. ")
DRIVER_CRASH = ("packages/driver/test/Page.integration.test.ts",
                "fails at once when the page crashes while loading")
ENGINE_CRASH = ("packages/engine/test/FetcherCaptures.integration.test.ts",
                "ends a refused page whose renderer crashes while it is drawn Blocked, with no Screenshot")
REPOSITORY = Path(__file__).resolve().parents[2]


def capture(*lines, mark=None):
    """A complete capture of a browser's standard error, which names first, when
    `mark` gives it, the file whose case crashes the browser's renderers on purpose."""
    return "".join(line + "\n" for line in ([crash_mark(mark)] if mark else []) + list(lines)) \
        + "\n" + CAPTURE_COMPLETE + "\n"


def unaccounted(case):
    """The failure for a passing crash case whose browser logged no crash."""
    return ("No intentional crash was logged by the browser that its case crashes on purpose: "
            + ": ".join(case))


class AsanResultsTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        (self.root / "raw").mkdir()
        (self.root / "unit_tests.txt").write_text("content_unittests Owner.*\n")
        self.phases = ["native-content_unittests", "parity", "persona", "integration"]
        self.write_phases(self.phases)
        self.write_resources(self.phases)
        (self.root / "RUN.txt").write_text("inputs 0123456789abcdef\nlimits --memory 16g --shm-size 2g\n")
        self.write_limits("17179869184", "max 100000")
        self.write_native({"Owner.Test": [{"status": "SUCCESS"}]},
                          "[ RUN      ] Owner.Test\n[       OK ] Owner.Test (0 ms)\n")
        for phase in self.phases[1:]:
            self.write_json(phase, dict(numTotalTests=2, numPassedTests=1,
                                        numPendingTests=1, numFailedTests=0))
            complete = self.root / "raw" / phase / "chrome.complete"
            complete.parent.mkdir(parents=True, exist_ok=True)
            complete.write_text(CAPTURE_COMPLETE + "\n")

    def write_phases(self, phases):
        (self.root / "phases.tsv").write_text("phase\tseconds\texit\n" + "".join(
            phase + "\t1\t0\n" for phase in phases))

    def write_resources(self, phases):
        (self.root / "resources.tsv").write_text("\t".join(RESOURCE_COLUMNS) + "\n" + "".join(
            phase + "\t9000\t6000\t12\t0\t0\t0.4\t0.1\t2.5\t-\n" for phase in phases))

    def write_limits(self, memory, cpu):
        (self.root / "limits.txt").write_text(f"memory.max {memory}\ncpu.max {cpu}\n")

    def write_json(self, phase, data):
        (self.root / (phase + ".json")).write_text(json.dumps(data))

    def write_native(self, results, output):
        self.write_json(self.phases[0], {"per_iteration_data": [results]})
        (self.root / (self.phases[0] + ".log")).write_bytes(
            output.encode() if isinstance(output, str) else output)

    def test_complete_run_keeps_partial_skips(self):
        result = check_results(self.root)
        self.assertEqual(result.failures, [])
        self.assertEqual(result.reports, [])
        self.assertEqual(result.counts["persona"], dict(total=2, passed=1, skipped=1, failed=0))
        self.assertEqual(result.counts[self.phases[0]]["passed"], 1)

    def test_missing_phase_fails(self):
        self.write_phases(self.phases[:-1])
        self.assertIn("Missing test phase: integration", check_results(self.root).failures)

    def test_each_phase_needs_its_resource_record(self):
        self.write_resources(self.phases[:-1])
        self.assertEqual(check_results(self.root).failures, ["Missing resource record for phase: integration"])
        (self.root / "resources.tsv").unlink()
        failures = check_results(self.root).failures
        self.assertTrue(failures[0].startswith("Invalid resource record: "), failures)
        self.assertIn("Missing resource record for phase: parity", failures)

    def test_the_container_must_get_the_limits_it_asked_for(self):
        self.assertEqual(check_results(self.root).failures, [])
        self.write_limits("8589934592", "max 100000")
        self.assertEqual(check_results(self.root).failures,
                         ["The container's memory limit was 8589934592, not the 17179869184 bytes RUN.txt names"])
        self.write_limits("17179869184", "800000 100000")
        self.assertEqual(check_results(self.root).failures, ["The container had a CPU limit: cpu.max 800000 100000"])
        (self.root / "limits.txt").unlink()
        [failure] = check_results(self.root).failures
        self.assertTrue(failure.startswith("Invalid limits record: "), failure)
        self.write_limits("17179869184", "max 100000")
        (self.root / "RUN.txt").write_text("inputs 0123456789abcdef\n")
        self.assertEqual(check_results(self.root).failures, ["RUN.txt names no memory limit"])

    def test_todo_cases_count_as_skipped(self):
        self.write_json("persona", dict(numTotalTests=3, numPassedTests=1,
                                        numPendingTests=1, numTodoTests=1, numFailedTests=0))
        result = check_results(self.root)
        self.assertEqual(result.failures, [])
        self.assertEqual(result.counts["persona"]["skipped"], 2)

    def test_invalid_todo_count_fails(self):
        for todo in ("1", True, -1):
            with self.subTest(todo=todo):
                self.write_json("persona", dict(numTotalTests=3, numPassedTests=1,
                                                numPendingTests=1, numTodoTests=todo,
                                                numFailedTests=0))
                self.assertTrue(check_results(self.root).failures)

    def test_missing_native_phase_fails(self):
        self.write_phases(self.phases[1:])
        self.assertIn("No native test results were recorded", check_results(self.root).failures)

    def test_missing_or_malformed_results_fail(self):
        report = self.root / "parity.json"
        for contents in (None, "{", "{}"):
            with self.subTest(contents=contents):
                if contents is None:
                    report.unlink()
                else:
                    report.write_text(contents)
                self.assertTrue(check_results(self.root).failures)

    def test_entirely_skipped_suite_fails(self):
        self.write_json("persona", dict(numTotalTests=2, numPassedTests=0,
                                        numPendingTests=2, numFailedTests=0))
        self.assertIn("No passing result: persona", check_results(self.root).failures)

    def test_wrong_native_result_shapes_are_reported(self):
        for data in ([], {"per_iteration_data": [[]]}):
            with self.subTest(data=data):
                self.write_json(self.phases[0], data)
                self.assertTrue(any(failure.startswith("Invalid test result for native-")
                                    for failure in check_results(self.root).failures))

    def test_invalid_count_fields_fail(self):
        for total in ("2", True, -1, 3):
            with self.subTest(total=total):
                self.write_json("parity", dict(numTotalTests=total, numPassedTests=1,
                                               numPendingTests=1, numFailedTests=0))
                self.assertTrue(check_results(self.root).failures)

    def test_native_failure_or_empty_selection_fails(self):
        for status in ("FAILURE", "CRASH", "SKIPPED", None):
            with self.subTest(status=status):
                results = {} if status is None else {"Owner.Test": [{"status": status}]}
                self.write_json(self.phases[0], {"per_iteration_data": [results]})
                self.assertTrue(check_results(self.root).failures)

    def test_native_runtime_skip_is_counted_apart_from_success(self):
        skipped = "[ RUN      ] Owner.Skips\nfixture.cc:10: Skipped\n[  SKIPPED ] Owner.Skips (0 ms)\n"
        for output in (skipped.encode(),
                       skipped.replace("[  SKIPPED ]", "\x1b[0;33m[  SKIPPED ]\x1b[m").encode(),
                       b"\xff" + skipped.encode()):
            with self.subTest(output=output):
                self.write_native({"Owner.Passes": [{"status": "SUCCESS", "output_snippet": ""}],
                                   "Owner.Skips": [{"status": "SUCCESS", "output_snippet": ""}]},
                                  b"[       OK ] Owner.Passes (0 ms)\n" + output)
                result = check_results(self.root)
                self.assertEqual(result.counts[self.phases[0]],
                                 dict(total=2, passed=1, skipped=1, failed=0))
                self.assertEqual(result.failures, [])

    def test_entirely_runtime_skipped_native_phase_fails(self):
        self.write_native({"Owner.Skips": [{"status": "SUCCESS"}]},
                          "[  SKIPPED ] Owner.Skips (0 ms)\n")
        self.assertIn("No passing result: " + self.phases[0], check_results(self.root).failures)

    def test_native_success_requires_a_named_log_result(self):
        for output in ("", "noise", "[ OK ] Owner.Other (0 ms)\n"):
            with self.subTest(output=output):
                self.write_native({"Owner.Test": [{"status": "SUCCESS"}]}, output)
                self.assertTrue(any(failure.startswith("Invalid test result for native-")
                                    for failure in check_results(self.root).failures))
        (self.root / (self.phases[0] + ".log")).unlink()
        self.assertTrue(any(failure.startswith("Invalid test result for native-")
                            for failure in check_results(self.root).failures))

    def test_a_prefix_matched_result_cannot_count_as_the_test_result(self):
        for terminal in ("OK", "SKIPPED"):
            with self.subTest(terminal=terminal):
                self.write_native({"Owner.Test": [{"status": "SUCCESS"}]},
                                  f"[ RUN      ] Owner.TestLonger\n[ {terminal} ] Owner.TestLonger (0 ms)\n")
                self.assertTrue(any(failure.startswith("Invalid test result for native-")
                                    for failure in check_results(self.root).failures))

    def test_full_log_distinguishes_prefix_names(self):
        self.write_native({"Owner.TestLonger": [{"status": "SUCCESS"}],
                           "Owner.Test": [{"status": "SUCCESS"}]},
                          "[ OK ] Owner.TestLonger (0 ms)\n[ SKIPPED ] Owner.Test (0 ms)\n")
        self.assertEqual(check_results(self.root).counts[self.phases[0]],
                         dict(total=2, passed=1, skipped=1, failed=0))

    def test_native_setup_and_teardown_diagnostics_remain_visible(self):
        # This checks scanning a supplied log; test-stage-browser.sh checks
        # the launcher's capture settings.
        for before, after in (("ERROR: AddressSanitizer: setup\n", ""),
                              ("", "ERROR: LeakSanitizer: teardown\n")):
            with self.subTest(before=before, after=after):
                self.write_native({"Owner.Test": [{"status": "SUCCESS"}]},
                                  before + "[ OK ] Owner.Test (0 ms)\n" + after)
                self.assertEqual(check_results(self.root).reports,
                                 [self.root / (self.phases[0] + ".log")])

    def test_runtime_skip_marker_is_a_line_not_prose(self):
        randomizer = random.Random(384)
        tokens = ["[", "]", "SKIPPED", "OK", "note:", " ", "\t", "\n", "Owner.Test", "Owner.TestLonger", "(0 ms)"]
        for _ in range(100):
            before = "".join(randomizer.choices(tokens, k=30))
            after = "".join(randomizer.choices(tokens, k=30))
            for marker in ("[ OK ] Owner.Test (0 ms)", "[ SKIPPED ] Owner.Test (0 ms)",
                           "note: [ SKIPPED ] Owner.Test (0 ms)", "[ SKIPPED ] Owner.TestLonger (0 ms)"):
                snippet = before + "\n" + marker + "\n" + after
                own_results = []
                for line in snippet.splitlines():
                    if not line.startswith("[") or "]" not in line:
                        continue
                    tag, _, tail = line[1:].partition("]")
                    fields = tail.split()
                    if (tag.strip(" \t") in ("OK", "SKIPPED") and tail[:1] in (" ", "\t")
                            and len(fields) >= 2 and fields[0] == "Owner.Test" and fields[1].startswith("(")):
                        own_results.append(tag.strip(" \t"))
                self.write_native({"Owner.Test": [{"status": "SUCCESS"}]}, snippet)
                result = check_results(self.root)
                if len(own_results) != 1:
                    self.assertTrue(any(failure.startswith("Invalid test result for native-")
                                        for failure in result.failures))
                else:
                    skipped = int(own_results[0] == "SKIPPED")
                    self.assertEqual(result.counts[self.phases[0]],
                                     dict(total=1, passed=1 - skipped, skipped=skipped, failed=0))

    def test_each_native_filter_must_match(self):
        (self.root / "unit_tests.txt").write_text("content_unittests Owner.*:Missing.*\n")
        self.assertIn("Native filter matched no tests: content_unittests Missing.*",
                      check_results(self.root).failures)

    def test_native_filter_wildcards_match_test_names(self):
        (self.root / "unit_tests.txt").write_text("content_unittests Owner.*:*wner.Te?t\n")
        self.assertEqual(check_results(self.root).failures, [])

    def test_failed_suite_or_process_fails(self):
        self.write_json("parity", dict(numTotalTests=2, numPassedTests=1,
                                       numPendingTests=0, numFailedTests=1))
        self.assertIn("Failed tests in: parity", check_results(self.root).failures)
        self.write_phases(self.phases)
        record = self.root / "phases.tsv"
        record.write_text(record.read_text().replace("integration\t1\t0", "integration\t1\t1"))
        self.assertIn("Failed phase: integration", check_results(self.root).failures)

    def test_duplicate_phase_fails_even_after_invalid_results(self):
        self.write_phases([*self.phases, "parity"])
        self.assertIn("Duplicate phase: parity", check_results(self.root).failures)
        self.write_json("parity", [])
        self.assertIn("Duplicate phase: parity", check_results(self.root).failures)

    def test_missing_browser_stderr_capture_fails(self):
        (self.root / "raw" / "parity" / "chrome.complete").unlink()
        self.assertIn("Missing ASan stderr capture for parity", check_results(self.root).failures)

    def test_incomplete_browser_stderr_capture_fails(self):
        report = self.root / "raw" / "parity" / "chrome.incomplete"
        report.write_text("ERROR: AddressSanitizer: heap-use-after-free\n")
        self.assertIn("Incomplete ASan stderr capture: raw/parity/chrome.incomplete",
                      check_results(self.root).failures)

    def test_sanitizer_and_fatal_reports_are_retained(self):
        for text in ("ERROR: AddressSanitizer: heap-use-after-free", "ERROR: LeakSanitizer:",
                     "[82:82:FATAL:worker.cc:719] DCHECK failed: IsWorker().",
                     "Check failed: pointer", "CHECK failed: pointer"):
            with self.subTest(text=text):
                report = self.root / "raw" / "chrome.test"
                report.write_text(text)
                self.assertEqual(check_results(self.root).reports, [report])
                self.assertEqual(report.read_text(), text)

    def test_removed_fixture_modules_use_retained_binary(self):
        browser = self.root / "browser"
        browser.mkdir()
        (browser / "libffmpeg.so").touch()
        text = "(/removed/chrome.real+0x123) (/removed/libffmpeg.so+0xabc)"
        expected = f"({browser}/chrome+0x123) ({browser}/libffmpeg.so+0xabc)"
        self.assertEqual(rewrite_modules(text, browser), expected)

    def intentional_crash_result(self, status, cases=(DRIVER_CRASH,), mark=True):
        """An integration result with one file for each case given, holding it,
        and one capture holding Page.crash's fatal, whose first line names, as a
        browser that a case crashes on purpose does, `mark`: a file, the first
        case's when True, or none when None."""
        self.write_json("integration", dict(numTotalTests=len(cases), numPassedTests=len(cases),
            numPendingTests=0, numFailedTests=0, testResults=[dict(
                name="/tmp/xrio-asan/repo/" + path, assertionResults=[dict(title=title, status=status)])
                for path, title in cases]))
        (self.root / "raw" / "integration").mkdir(exist_ok=True)
        report = self.root / "raw" / "integration" / "chrome.intentional"
        report.write_text(capture(FATAL_LINE, mark=cases[0][0] if mark is True else mark))
        return report

    def test_intentional_crash_requires_passing_test(self):
        report = self.intentional_crash_result("skipped")
        self.assertEqual(check_results(self.root).reports, [report])
        self.intentional_crash_result("passed")
        result = check_results(self.root)
        self.assertEqual(result.reports, [])
        self.assertEqual(result.expected_diagnostics, [report])
        self.assertIn("FATAL:", report.read_text())

    def test_intentional_crash_never_hides_other_diagnostics(self):
        report = self.intentional_crash_result("passed")
        for diagnostic in ("ERROR: AddressSanitizer: heap-use-after-free", "FATAL:other.cc:1"):
            with self.subTest(diagnostic=diagnostic):
                report.write_text(capture(FATAL_LINE, diagnostic, mark=DRIVER_CRASH[0]))
                self.assertEqual(check_results(self.root).reports, [report])

    def test_intentional_crash_allowance_requires_its_file(self):
        report = self.intentional_crash_result("passed")
        data = json.loads((self.root / "integration.json").read_text())
        data["testResults"][0]["name"] = "/tmp/xrio-asan/repo/tests/other/File.test.ts"
        (self.root / "integration.json").write_text(json.dumps(data))
        result = check_results(self.root)
        self.assertEqual(result.reports, [report])
        self.assertEqual(result.expected_diagnostics, [])

    def test_only_one_intentional_crash_is_allowed(self):
        report = self.intentional_crash_result("passed")
        extra = report.with_name("chrome.other")
        extra.write_text(report.read_text())
        self.assertEqual(check_results(self.root).reports, [extra])

    def test_other_phases_cannot_use_the_intentional_crash_allowance(self):
        report = self.intentional_crash_result("passed")
        (self.root / "raw" / "parity").mkdir(exist_ok=True)
        other = self.root / "raw" / "parity" / report.name
        report.rename(other)
        result = check_results(self.root)
        self.assertEqual(result.reports, [other])
        self.assertIn(unaccounted(DRIVER_CRASH), result.failures)

    def test_only_a_browser_capture_holds_an_intentional_crash(self):
        report = self.intentional_crash_result("passed")
        log = report.with_name("arbitrary.log")
        report.rename(log)
        report.write_text(capture())
        result = check_results(self.root)
        self.assertEqual(result.reports, [log])
        self.assertEqual(result.expected_diagnostics, [])
        self.assertIn(unaccounted(DRIVER_CRASH), result.failures)

    def test_the_engines_intentional_crash_is_accepted(self):
        report = self.intentional_crash_result("passed", cases=(ENGINE_CRASH,))
        result = check_results(self.root)
        self.assertEqual(result.reports, [])
        self.assertEqual(result.expected_diagnostics, [report])
        self.assertNotIn(unaccounted(ENGINE_CRASH), result.failures)

    def test_each_passing_crash_case_accepts_one_crash_from_its_own_browser(self):
        report = self.intentional_crash_result("passed", cases=(DRIVER_CRASH, ENGINE_CRASH))
        engine = report.with_name("chrome.engine")
        engine.write_text(capture(FATAL_LINE, mark=ENGINE_CRASH[0]))
        result = check_results(self.root)
        self.assertEqual(result.reports, [])
        self.assertEqual(result.expected_diagnostics, [engine, report])
        third = report.with_name("chrome.third")
        third.write_text(engine.read_text())
        self.assertEqual(check_results(self.root).reports, [third])

    def test_a_crash_from_another_cases_browser_never_fills_a_cases_place(self):
        # Both cases pass, the Engine's browser logs nothing, and the driver's
        # logs its fatal twice, in two browsers: the second is reported, and
        # the Engine's case left with none.
        report = self.intentional_crash_result("passed", cases=(DRIVER_CRASH, ENGINE_CRASH))
        second = report.with_name("chrome.second")
        second.write_text(report.read_text())
        report.with_name("chrome.engine").write_text(capture(mark=ENGINE_CRASH[0]))
        result = check_results(self.root)
        self.assertEqual(result.reports, [second])
        self.assertIn(unaccounted(ENGINE_CRASH), result.failures)
        self.assertNotIn(unaccounted(DRIVER_CRASH), result.failures)
        # The driver's case fails, and its browser's fatal is no Engine case's.
        report = self.intentional_crash_result("passed", cases=(ENGINE_CRASH,), mark=DRIVER_CRASH[0])
        second.unlink()
        result = check_results(self.root)
        self.assertEqual(result.reports, [report])
        self.assertIn(unaccounted(ENGINE_CRASH), result.failures)

    def test_a_crash_from_a_browser_no_case_crashes_on_purpose_is_rejected(self):
        report = self.intentional_crash_result("passed", cases=(ENGINE_CRASH,), mark=None)
        result = check_results(self.root)
        self.assertEqual(result.reports, [report])
        self.assertEqual(result.expected_diagnostics, [])
        self.assertIn(unaccounted(ENGINE_CRASH), result.failures)

    def test_a_like_fatal_from_another_browser_never_stands_in_for_a_cases_own(self):
        # Another browser logs the same fatal, beside the case's own browser,
        # which logs it in one subtest and not in the other.
        for own in (capture(mark=ENGINE_CRASH[0]), capture(FATAL_LINE, mark=ENGINE_CRASH[0])):
            with self.subTest(own=own.splitlines()[1]):
                other = self.intentional_crash_result("passed", cases=(ENGINE_CRASH,), mark=None)
                case_browser = other.with_name("chrome.case")
                case_browser.write_text(own)
                result = check_results(self.root)
                self.assertEqual(result.reports, [other])
                self.assertEqual(result.expected_diagnostics, [] if FATAL_LINE not in own else [case_browser])
                case_browser.unlink()

    def test_the_mark_counts_only_as_a_captures_whole_first_line_naming_the_case(self):
        randomizer = random.Random(1406)
        mark = crash_mark(DRIVER_CRASH[0])
        # Noise on one line, of the mark's own words, before or after it.
        tokens = ["[xrio] ", "Page.crash", " crashes this browser's renderers on purpose", ": ", " ", "\t",
                  CRASHES_ON_PURPOSE, mark, ENGINE_CRASH[0], "note"]
        report = self.intentional_crash_result("passed", mark=None)
        for _ in range(300):
            noise = "".join(randomizer.choices(tokens, k=12))
            for text, accepted in ((mark + "\n" + noise, True),
                                   (noise + "\n" + mark, False),
                                   ("note: " + mark + noise, False),
                                   (mark + "x" + noise.lstrip(), False),
                                   (crash_mark(ENGINE_CRASH[0]) + "\n" + noise, False),
                                   (CRASHES_ON_PURPOSE + "\n" + noise, False)):
                report.write_text(text + "\n" + FATAL_LINE + "\n\n" + CAPTURE_COMPLETE + "\n")
                result = check_results(self.root)
                self.assertEqual(result.expected_diagnostics, [report] if accepted else [], text)

    def test_each_listed_crash_case_is_in_its_file_and_marks_its_browser(self):
        # A renamed case, or a file whose browser is no longer marked with it,
        # would otherwise leave its crash a report until the next full run.
        self.assertEqual(INTENTIONAL_CRASHES, (DRIVER_CRASH, ENGINE_CRASH))
        for path, title in INTENTIONAL_CRASHES:
            with self.subTest(path=path):
                source = (REPOSITORY / path).read_text()
                self.assertIn(json.dumps(title), source)
                self.assertIn(f"XRIO_ASAN_CRASHES_ON_PURPOSE: {json.dumps(path)}", source)
        wrapper = (REPOSITORY / "browser" / "tools" / "asan-executable.sh").read_text()
        self.assertIn(f'printf "{CRASHES_ON_PURPOSE}: %s\\n"', wrapper)

    def test_existing_system_module_is_not_rewritten(self):
        library = self.root / "libsystem.so"
        library.touch()
        text = f"({library}+0x123)"
        self.assertEqual(rewrite_modules(text, self.root / "browser"), text)

    def test_symbolizer_failure_keeps_processing_reports(self):
        chromium = self.root / "chromium"
        script = chromium / "tools/valgrind/asan/asan_symbolize.py"
        script.parent.mkdir(parents=True)
        script.write_text("import sys\ntext = sys.stdin.read()\nprint(text)\n"
                          "sys.exit(1 if 'first' in text else 0)\n")
        for name in ("first", "second"):
            (self.root / "raw" / name).write_text("ERROR: AddressSanitizer: " + name)
        result = subprocess.run(
            [sys.executable, "-B", str(Path(__file__).with_name("asan_results.py")),
             str(self.root), str(chromium), str(self.root / "browser")],
            capture_output=True, text=True, check=False)
        self.assertEqual(result.returncode, 1)
        self.assertIn("Symbolization failed for raw/first", result.stdout)
        self.assertNotIn("Traceback", result.stderr)
        self.assertIn("second", (self.root / "symbolized/raw/second").read_text())

    def test_symbolizer_failure_alone_fails_the_run(self):
        self.intentional_crash_result("passed")
        chromium = self.root / "chromium"
        script = chromium / "tools/valgrind/asan/asan_symbolize.py"
        script.parent.mkdir(parents=True)
        script.write_text("raise SystemExit(1)\n")
        result = subprocess.run(
            [sys.executable, "-B", str(Path(__file__).with_name("asan_results.py")),
             str(self.root), str(chromium), str(self.root / "browser")],
            capture_output=True, text=True, check=False)
        self.assertEqual(json.loads((self.root / "diagnostic-reports.json").read_text()), [])
        self.assertEqual(result.returncode, 1)
        self.assertIn("Symbolization failed for raw/integration/", result.stdout)


if __name__ == "__main__":
    unittest.main()
