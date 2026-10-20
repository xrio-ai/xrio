# SPDX-License-Identifier: AGPL-3.0-only
"""Validate a complete ASan run and symbolize its native diagnostics."""

import csv
from dataclasses import dataclass
import json
from pathlib import Path
import re
import subprocess
import sys

from native_test_results import native_test_statuses


CAPTURE_COMPLETE = "[xrio] ASan stderr kept in full"


@dataclass(frozen=True)
class Validation:
    """Counts, diagnostic files and failures found in one run directory."""

    counts: dict[str, dict[str, int]]
    reports: list[Path]
    expected_diagnostics: list[Path]
    failures: list[str]


def docker_bytes(size: str) -> int:
    """A size as infra/ci-runner/limits.sh gives it to `docker run`, such as 16g, in bytes."""
    match = re.fullmatch(r"(\d+)([bkmg]?)", size.lower())
    if match is None:
        raise ValueError("not a size: " + size)
    return int(match.group(1)) * 1024 ** "bkmg".index(match.group(2) or "b")


def check_resources(root: Path, phases: set[str]) -> list[str]:
    """Require a resource record for each phase, which shows how close it came to the memory limit."""
    try:
        with (root / "resources.tsv").open() as resources:
            recorded = {row["phase"] for row in csv.DictReader(resources, delimiter="\t")}
    except (OSError, KeyError) as error:
        return ["Invalid resource record: " + str(error),
                *("Missing resource record for phase: " + phase for phase in sorted(phases))]
    return ["Missing resource record for phase: " + phase for phase in sorted(phases - recorded)]


def check_limits(root: Path) -> list[str]:
    """Require the limits the container got to be the ones RUN.txt names, with no CPU limit."""
    try:
        asked = next((line.split()[1:] for line in (root / "RUN.txt").read_text().splitlines()
                      if line.startswith("limits ")), None)
        if asked is None or "--memory" not in asked[:-1]:
            return ["RUN.txt names no memory limit"]
        memory = docker_bytes(asked[asked.index("--memory") + 1])
        got = dict(line.split(maxsplit=1) for line in (root / "limits.txt").read_text().splitlines())
        failures = []
        if got["memory.max"] != str(memory):
            failures.append("The container's memory limit was " + got["memory.max"] + ", not the "
                            + str(memory) + " bytes RUN.txt names")
        # A runner has no CPU limit, so the ASan run has none either.
        if got["cpu.max"].split()[0] != "max":
            failures.append("The container had a CPU limit: cpu.max " + got["cpu.max"])
        return failures
    except (OSError, ValueError, KeyError) as error:
        return ["Invalid limits record: " + str(error)]


def check_results(root: Path) -> Validation:
    """Require every suite and native tests to finish with passing cases, each
    phase's resource record, and the limits the container asked for."""
    counts = {}
    failures = []
    seen = set()
    intentional_crash_passed = False
    intentional_test_file = ""
    native_filters = {}
    try:
        for line in (root / "unit_tests.txt").read_text().splitlines():
            if not line.strip() or line.lstrip().startswith("#"):
                continue
            binary, selection = line.split()
            native_filters["native-" + binary.replace("/", "_")] = (binary, selection)
    except (OSError, ValueError) as error:
        failures.append("Invalid native test list: " + str(error))
    with (root / "phases.tsv").open() as phases:
        for row in csv.DictReader(phases, delimiter="\t"):
            phase = row["phase"]
            if phase in seen:
                failures.append("Duplicate phase: " + phase)
                continue
            seen.add(phase)
            if row["exit"] != "0":
                failures.append("Failed phase: " + phase)
            try:
                data = json.loads((root / (phase + ".json")).read_text())
                if phase.startswith("native-"):
                    iterations = data.get("per_iteration_data", [])
                    results = iterations[0] if iterations else {}
                    output = (root / (phase + ".log")).read_text(errors="replace")
                    statuses = list(native_test_statuses(results, output).values())
                    passed = statuses.count("SUCCESS")
                    skipped = statuses.count("SKIPPED")
                    counts[phase] = dict(total=len(statuses), passed=passed, skipped=skipped,
                                         failed=len(statuses) - passed - skipped)
                    if phase not in native_filters:
                        failures.append("No filter recorded for native phase: " + phase)
                    else:
                        binary, selection = native_filters[phase]
                        for pattern in (selection.partition("-")[0] or "*").split(":"):
                            expression = re.escape(pattern).replace(r"\*", ".*").replace(r"\?", ".")
                            if not any(re.fullmatch(expression, name) for name in results):
                                failures.append("Native filter matched no tests: " + binary + " " + pattern)
                else:
                    if phase == "integration":
                        intentional_test_file = next((
                            file.get("name", "") for file in data.get("testResults", [])
                            for test in file.get("assertionResults", [])
                            if test.get("title") == "fails at once when the page crashes while loading"
                        ), "")
                        intentional_crash_passed = any(
                            test.get("title") == "fails at once when the page crashes while loading"
                            and test.get("status") == "passed"
                            for file in data.get("testResults", [])
                            for test in file.get("assertionResults", []))
                    todo = data.get("numTodoTests", 0)
                    if type(todo) is not int or todo < 0:
                        raise ValueError("todo count must be a nonnegative integer")
                    pending = data["numPendingTests"]
                    if type(pending) is not int or pending < 0:
                        raise ValueError("pending count must be a nonnegative integer")
                    counts[phase] = dict(total=data["numTotalTests"], passed=data["numPassedTests"],
                                         skipped=pending + todo,
                                         failed=data["numFailedTests"])
                values = counts[phase]
                if any(type(value) is not int or value < 0 for value in values.values()):
                    raise ValueError("test counts must be nonnegative integers")
                if values["total"] != values["passed"] + values["skipped"] + values["failed"]:
                    raise ValueError("test counts do not add up")
                if not counts[phase]["passed"]:
                    failures.append("No passing result: " + phase)
                if counts[phase]["failed"]:
                    failures.append("Failed tests in: " + phase)
            except (OSError, ValueError, KeyError, TypeError, AttributeError) as error:
                failures.append("Invalid test result for " + phase + ": " + str(error))
    for phase in ("parity", "persona", "integration"):
        if phase not in counts:
            failures.append("Missing test phase: " + phase)
    failures.extend(check_resources(root, seen))
    failures.extend(check_limits(root))
    if not any(phase.startswith("native-") for phase in counts):
        failures.append("No native test results were recorded")
    for phase in native_filters:
        if phase not in counts:
            failures.append("Missing native test phase: " + phase)
    # Every browser in a JavaScript suite runs through asan-executable.sh. Its
    # copier writes the marker only after tee has read standard error to the end
    # and appended it to the report, so an absent or trailing marker means the
    # capture may be incomplete and must fail before diagnostics are interpreted.
    for phase in ("parity", "persona", "integration"):
        phase_directory = root / "raw" / phase
        captures = [source for name in ("chrome.*", "xrio_persona_validator_fixture.*")
                    for source in phase_directory.glob(name) if source.is_file()]
        if not captures:
            failures.append("Missing ASan stderr capture for " + phase)
        for source in captures:
            if not source.read_text(errors="replace").endswith(CAPTURE_COMPLETE + "\n"):
                failures.append("Incomplete ASan stderr capture: " + source.relative_to(root).as_posix())

    # Page.crash intentionally reaches this one NOTREACHED in Chromium. Keep its
    # log, but only accept it once and when the crash-handling test passed.
    intentional_fatal = re.compile(
        r"^\[[^\]\n]*:FATAL:third_party/blink/renderer/core/inspector/devtools_session\.cc:"
        r"\d+\] NOTREACHED hit\.[ \t]*$", re.MULTILINE)
    reports = []
    expected_diagnostics = []
    raw_files = [source for source in (root / "raw").rglob("*") if source.is_file()]
    for source in sorted([*root.glob("*.log"), *raw_files]):
        contents = source.read_text(errors="replace")
        if (intentional_crash_passed and source.parent == root / "raw" / "integration"
                and intentional_test_file.endswith("packages/driver/test/Page.integration.test.ts")
                and len(intentional_fatal.findall(contents)) == 1):
            expected_diagnostics.append(source)
            contents = intentional_fatal.sub("", contents)
            intentional_crash_passed = False
        # Never exclude sanitizer reports, even beside an intentional crash.
        if re.search(r"AddressSanitizer|LeakSanitizer|FATAL:|(?:D?CHECK|Check) failed:", contents):
            reports.append(source)
    return Validation(counts, reports, expected_diagnostics, failures)


def rewrite_modules(text: str, browser: Path) -> str:
    """Resolve removed fixture executables to the retained identical build."""
    def retained_module(match: re.Match[str]) -> str:
        original = Path(match.group(0))
        name = original.name
        if name in ("chrome.real", "xrio_persona_validator_fixture.real"):
            return str(browser / name.removesuffix(".real"))
        retained = browser / name
        return str(retained) if not original.exists() and retained.is_file() else str(original)
    return re.sub(r"/[^()\s]+(?=\+0x)", retained_module, text)


def main() -> int:
    """Write counts and symbolized copies without modifying the raw reports."""
    if len(sys.argv) != 4:
        print("usage: asan_results.py REPORTS_DIRECTORY CHROMIUM_SRC BROWSER_OUTPUT_DIRECTORY",
              file=sys.stderr)
        return 1
    root, chromium, browser = map(Path, sys.argv[1:])
    result = check_results(root)
    (root / "counts.json").write_text(json.dumps(result.counts, indent=2) + "\n")
    report_names = [source.relative_to(root).as_posix() for source in result.reports]
    (root / "diagnostic-reports.json").write_text(json.dumps(report_names, indent=2) + "\n")
    expected_names = [source.relative_to(root).as_posix() for source in result.expected_diagnostics]
    (root / "expected-diagnostics.json").write_text(json.dumps(expected_names, indent=2) + "\n")
    for phase, counts in result.counts.items():
        print(phase + ": " + json.dumps(counts))
    for failure in result.failures:
        print(failure)
    (root / "symbolized").mkdir(exist_ok=True)
    symbolization_failed = False
    for source in dict.fromkeys([*result.reports, *result.expected_diagnostics]):
        print("Native diagnostic report: " + source.relative_to(root).as_posix())
        destination = root / "symbolized" / source.relative_to(root)
        destination.parent.mkdir(parents=True, exist_ok=True)
        try:
            with destination.open("w") as output:
                completed = subprocess.run(
                    [sys.executable, str(chromium / "tools/valgrind/asan/asan_symbolize.py")],
                    input=rewrite_modules(source.read_text(errors="replace"), browser),
                    text=True, stdout=output, stderr=subprocess.STDOUT, check=False)
            if completed.returncode:
                raise OSError("exit " + str(completed.returncode))
        except OSError as error:
            print("Symbolization failed for " + source.relative_to(root).as_posix() + ": " + str(error))
            symbolization_failed = True
    return int(bool(result.reports or result.failures or symbolization_failed))


if __name__ == "__main__":
    sys.exit(main())
