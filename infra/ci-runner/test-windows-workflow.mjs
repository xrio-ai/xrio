// SPDX-License-Identifier: AGPL-3.0-only
// Holds windows.yml and what it runs to these rules, on Linux, where a change
// to them is checked on every pull request:
// 1. vitest-except.mjs runs every file Vitest lists but those left out, and
//    refuses a name left out that Vitest would not run, a file to run whose
//    name Vitest's filter would match in a file left out, in any case, and
//    nothing to run; pytest-except.mjs deselects each case of a test left out
//    and nothing else, and refuses a name that is no test's and one that would
//    deselect another test too;
// 2. install-windows-tools.sh installs the versions of Node, pnpm, uv and
//    Python the runners' image pins, so that both systems test with the same;
// 3. every job runs only under its condition: never for a draft or a fork's
//    pull request, and for a pull request only with the label windows, and
//    only for that label when one is added, while the repository is private;
//    and none is named as one of the checks main requires, under which its
//    result would report;
// 4. every file a step leaves out is a tracked file.
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { win32 } from "node:path"
import { fileURLToPath } from "node:url"
import { parse } from "yaml"
import { idsToDeselect } from "./pytest-except.mjs"
import { filesToRun } from "./vitest-except.mjs"

const root = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "")
const read = (path) => readFileSync(`${root}/${path}`, "utf8")
const failures = []
const expect = (ok, message) => {
  if (!ok) failures.push(message)
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

// 1. The files to run.
{
  const listed = ["a/test/One.test.ts", "a/test/Two.test.ts", "a/test/Three.test.ts"].map((file) => `${root}/${file}`)
  const all = filesToRun(root, listed, [])
  expect(
    same(all, { run: ["a/test/One.test.ts", "a/test/Two.test.ts", "a/test/Three.test.ts"], problems: [] }),
    `every file: ${JSON.stringify(all)}`
  )
  const one = filesToRun(root, listed, ["a/test/Two.test.ts"])
  expect(
    same(one, { run: ["a/test/One.test.ts", "a/test/Three.test.ts"], problems: [] }),
    `one left out: ${JSON.stringify(one)}`
  )
  const windows = filesToRun(
    "D:\\a\\x",
    ["D:/a/x/a/test/One.test.ts", "D:\\a\\x\\a\\test\\Two.test.ts"],
    [],
    win32.relative
  )
  expect(same(windows.run, ["a/test/One.test.ts", "a/test/Two.test.ts"]), `a Windows path: ${JSON.stringify(windows)}`)
  const stale = filesToRun(root, listed, ["a/test/Gone.test.ts"])
  expect(
    stale.problems.some((problem) => problem.startsWith("a/test/Gone.test.ts is left out")),
    `a stale name: ${JSON.stringify(stale)}`
  )
  const shadow = filesToRun(root, [`${root}/a/One.test.ts`, `${root}/b/a/One.test.ts`], ["b/a/One.test.ts"])
  expect(
    shadow.problems.some((problem) => problem.startsWith("a/One.test.ts would also run b/a/One.test.ts")),
    `a name inside another: ${JSON.stringify(shadow)}`
  )
  const cased = filesToRun(root, [`${root}/a/One.test.ts`, `${root}/b/A/one.test.ts`], ["b/A/one.test.ts"])
  expect(
    cased.problems.some((problem) => problem.startsWith("a/One.test.ts would also run b/A/one.test.ts")),
    `a name inside another in another case: ${JSON.stringify(cased)}`
  )
  const none = filesToRun(root, listed.slice(0, 1), ["a/test/One.test.ts"])
  expect(none.problems.includes("no file is left to run"), `nothing to run: ${JSON.stringify(none)}`)

  const collected = [
    "tests/test_a.py::test_one",
    "tests/test_a.py::test_one_more",
    "tests/test_a.py::test_two[x]",
    "tests/test_a.py::test_two[y]",
    "tests/test_a.py::test_three"
  ]
  const cases = idsToDeselect(collected, ["tests/test_a.py::test_two", "tests/test_a.py::test_three"])
  expect(
    same(cases, {
      deselect: ["tests/test_a.py::test_two[x]", "tests/test_a.py::test_two[y]", "tests/test_a.py::test_three"],
      problems: []
    }),
    `a parametrized test's cases: ${JSON.stringify(cases)}`
  )
  const prefix = idsToDeselect(collected, ["tests/test_a.py::test_one"])
  expect(
    prefix.problems.includes(
      "deselecting tests/test_a.py::test_one would also deselect tests/test_a.py::test_one_more, which is not left out"
    ),
    `a test whose id starts another's: ${JSON.stringify(prefix)}`
  )
  const gone = idsToDeselect(collected, ["tests/test_a.py::test_gone"])
  expect(
    gone.problems.some((problem) => problem.startsWith("tests/test_a.py::test_gone is left out")),
    `a stale test: ${JSON.stringify(gone)}`
  )
}

// 2. The versions.
{
  const dockerfile = read("infra/ci-runner/Dockerfile")
  const installer = read("infra/ci-runner/install-windows-tools.sh")
  const argument = (name) => dockerfile.match(new RegExp(`^ARG ${name}="?([^"\\n]*)"?$`, "m"))?.[1]
  const variable = (name) => installer.match(new RegExp(`^${name}=\\(?([^)\\n]*)\\)?$`, "m"))?.[1]
  for (
    const [image, windows] of [["NODE_VERSION", "node_version"], ["PNPM_VERSION", "pnpm_version"], [
      "UV_VERSION",
      "uv_version"
    ], ["PYTHON_VERSIONS", "python_versions"]]
  ) {
    expect(
      argument(image) !== undefined && argument(image) === variable(windows),
      `versions: the image's ${image} is ${argument(image)}, the Windows jobs' ${windows} ${variable(windows)}`
    )
  }
}

// 3. When the jobs run.
const condition = "github.event_name != 'pull_request' || "
  + "(github.event.pull_request.head.repo.full_name == github.repository && !github.event.pull_request.draft "
  + "&& contains(github.event.pull_request.labels.*.name, 'windows') "
  + "&& (github.event.action != 'labeled' || github.event.label.name == 'windows'))"
// The checks main requires.
const requiredChecks = new Set(["check", "dcheck", "public text"])
const oneLine = (text) => (typeof text === "string" ? text.replace(/\s+/g, " ").trim() : text)
const workflow = parse(read(".github/workflows/windows.yml"))
expect(
  same(workflow.on?.pull_request?.types, ["opened", "synchronize", "reopened", "ready_for_review", "labeled"]),
  `events: ${JSON.stringify(workflow.on)}`
)
expect(
  oneLine(workflow.concurrency?.group)?.includes("github.event.label.name == 'windows'"),
  "concurrency: a run for another label shares the pull request's group, and would cancel its run"
)
const jobs = Object.entries(workflow.jobs ?? {})
expect(jobs.length > 0, "jobs: none")
for (const [id, job] of jobs) {
  expect(oneLine(job.if) === condition, `condition: ${id} runs if ${JSON.stringify(job.if)}`)
  expect(!requiredChecks.has(oneLine(job.name)), `name: ${id} is named as a required check`)
}

// 4. What the steps leave out.
const tracked = new Set(execFileSync("git", ["-C", root, "ls-files"], { encoding: "utf8" }).split("\n"))
for (const [id, job] of jobs) {
  for (const step of job.steps ?? []) {
    const list = typeof step.run === "string" ? step.run.match(/left_out=\(\n([\s\S]*?)\n\s*\)/)?.[1] ?? "" : ""
    for (
      const line of list.split("\n").map((each) => each.trim()).filter((each) => each !== "" && !each.startsWith("#"))
    ) {
      const file = line.split("::")[0]
      expect(
        tracked.has(file) || tracked.has(`sdks/python/${file}`),
        `left out: ${id}'s step "${step.name}" names ${line}, which is no tracked file`
      )
    }
  }
}

if (failures.length > 0) {
  for (const failure of failures) process.stderr.write(`FAIL: ${failure}\n`)
  process.exit(1)
}
process.stdout.write("windows.yml's files to run, versions, conditions and left-out files hold\n")
