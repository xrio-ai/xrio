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
//    result would report; the concurrency group and its cancelling are the
//    ones written here, so that a run for another label cancels no run of the
//    pull request, which is shown failing on a copy that still names the
//    label but groups such a run with the pull request's;
// 4. every file a step leaves out is a tracked file;
// 5. every command that runs tests comes right after the listener watch's
//    check on the record its job's watch started, in a step after the start,
//    so that no tests start unwatched; the rule is shown failing on copies of
//    the workflow with a check taken out, moved below its tests, or moved out
//    of a loop that runs tests more than once;
// 6. the Engine's job makes the two local standard accounts before any step
//    that runs tests, and no other job makes them; make-windows-accounts.ps1
//    masks each password before anything uses it; each file that holds the
//    cases with another account, which require-cases.mjs lists and the rule
//    checks against the files, runs as the runner's account and again as the
//    standard account, each line that runs tests written in one of two forms
//    the rule reads word for word, Node run directly as the runner's account
//    or run-as-account.ps1 given the standard account's variable, and any
//    other form refused, in steps that no condition turns off, of which each
//    after the first runs whatever the one before it ended with, that may not
//    fail and still pass, and that leave out neither file, in their left_out
//    lists or after --except; each run that reaches them writes Vitest's JSON
//    report, which require-cases.mjs then reads for that file's cases, with
//    its failure failing the step, so that what holds is that the cases ran
//    and passed, whatever could have left one out; and, as a second guard,
//    each line that runs them is read as Vitest's own parser reads it, from
//    the subset of bash that shellWords reads, and its name filter, in any
//    spelling, must match the full name of each such case as Vitest joins it,
//    with " > "; the rule is shown failing on copies of the job that break
//    each of these, passing on filters that keep the cases, and failing on a
//    copy of the script that masks a password after its first use, or that
//    draws one from more than letters and digits;
// 7. require-cases.mjs finds a problem in a report whose case is skipped,
//    failed, missing, in a nested block or in another file, or in a file it
//    does not know, and none when every case passed;
// 8. every Engine test that packs archives with tar -J, which fails on the
//    Windows runner, where Git for Windows' tar reads the drive letter of
//    the archive's path as a remote host, directly or through
//    test/ReleaseFiles.ts, is left out of
//    the Engine's job, so that a new one fails here, on Linux, before it
//    fails that job; the rule is shown failing on a copy of the list without
//    one of them;
// 9. install-windows-tools.sh, run with stand-ins on a PATH without unzip,
//    as on runner images whose Git for Windows has none, extracts Node's and
//    uv's archives with Windows' tar named by its full path, and fails with a
//    message where that tar is missing; the rule is shown failing on copies
//    that extract either archive with unzip.
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, win32 } from "node:path"
import { fileURLToPath } from "node:url"
import { parseCLI } from "vitest/node"
import { parse } from "yaml"
import { idsToDeselect } from "./pytest-except.mjs"
import { caseProblems, crossAccountCases } from "./require-cases.mjs"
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
    (from, to) => win32.relative(from, to)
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
// A pull request's run is in the group of its merge ref, unless another
// label started it, when it is in a group of its own; a push's, and a start
// by hand's, is in its commit's.
const group = "windows-${{ github.event_name == 'pull_request' "
  + "&& (github.event.action != 'labeled' || github.event.label.name == 'windows') "
  + "&& github.ref || github.event_name == 'pull_request' && github.run_id || github.sha }}"
const concurrency = (candidate) => [
  ...(oneLine(candidate.concurrency?.group) === group ? [] : [
    `concurrency: the group is ${JSON.stringify(candidate.concurrency?.group)}`
  ]),
  ...(candidate.concurrency?.["cancel-in-progress"] === "${{ github.event_name == 'pull_request' }}" ? [] : [
    `concurrency: cancel-in-progress is ${JSON.stringify(candidate.concurrency?.["cancel-in-progress"])}`
  ])
]
failures.push(...concurrency(workflow))
// A group that names the label but puts a run another label started in the
// pull request's group, which a rule that only looked for the label's clause
// would pass.
{
  const loose = "windows-${{ github.event_name == 'pull_request' && github.ref "
    + "|| github.event.label.name == 'windows' && github.run_id || github.sha }}"
  expect(
    concurrency({ ...workflow, concurrency: { ...workflow.concurrency, group: loose } }).length > 0,
    "concurrency: the rule does not find a group that names the label but holds a run for another label"
  )
}
const jobs = Object.entries(workflow.jobs ?? {})
expect(jobs.length > 0, "jobs: none")
for (const [id, job] of jobs) {
  expect(oneLine(job.if) === condition, `condition: ${id} runs if ${JSON.stringify(job.if)}`)
  expect(!requiredChecks.has(oneLine(job.name)), `name: ${id} is named as a required check`)
}

// 4. What the steps leave out.
const tracked = new Set(execFileSync("git", ["-C", root, "ls-files"], { encoding: "utf8" }).split("\n"))
// The names a step's left_out list holds, without its comments.
const leftOut = (step) => {
  const list = typeof step.run === "string" ? step.run.match(/left_out=\(\n([\s\S]*?)\n\s*\)/)?.[1] ?? "" : ""
  return list.split("\n").map((each) => each.trim()).filter((each) => each !== "" && !each.startsWith("#"))
}
for (const [id, job] of jobs) {
  for (const step of job.steps ?? []) {
    for (const line of leftOut(step)) {
      const file = line.split("::")[0]
      expect(
        tracked.has(file) || tracked.has(`sdks/python/${file}`),
        `left out: ${id}'s step "${step.name}" names ${line}, which is no tracked file`
      )
    }
  }
}

// 5. The listener watch's check before each command that runs tests.
const runsTests = /(?:vitest|pytest)-except\.mjs/
const checkLine = /^( *)(pwsh [^\n]*watch-listeners\.ps1 check [^\n]*)\n/m
const meaningful = (run) =>
  run.split("\n").map((line) => line.trim()).filter((line) => line !== "" && !line.startsWith("#"))
const unwatched = (id, job) => {
  const steps = job.steps ?? []
  const start = steps.findIndex((step) =>
    typeof step.run === "string" && step.run.includes("watch-listeners.ps1 start ")
  )
  const record = steps[start]?.run.match(/watch-listeners\.ps1 start "\$env:([^"]+)"/)?.[1]
  if (record === undefined) return [`watch: ${id} starts no listener watch on a record`]
  // The start runs in PowerShell, the tests in bash, where a backslash in
  // double quotes is written twice.
  const check = "pwsh -NoProfile -NonInteractive -File infra/ci-runner/watch-listeners.ps1 check "
    + `"$${record.replaceAll("\\", "\\\\")}"`
  const problems = []
  steps.forEach((step, index) => {
    if (typeof step.run !== "string") return
    const lines = meaningful(step.run)
    lines.forEach((line, at) => {
      if (!runsTests.test(line)) return
      if (index < start) problems.push(`watch: ${id}'s step "${step.name}" runs tests before the watch starts`)
      if (lines[at - 1] !== check) {
        problems.push(`watch: ${id}'s step "${step.name}" runs tests without the watch's check right before them`)
      }
    })
  })
  return problems
}
for (const [id, job] of jobs) failures.push(...unwatched(id, job))
// A copy of a job with edit made to each step's commands, and one with the
// check moved out of the loop over the Pythons to before it.
const edited = (job, edit) => ({
  ...job,
  steps: job.steps.map((step) => (typeof step.run === "string" ? { ...step, run: edit(step.run) } : step))
})
const outOfLoop = (run) => {
  const check = run.match(checkLine)?.[2]
  return check === undefined
    ? run
    : run.replace(checkLine, "").replace(
      /^( *)(for python)/m,
      (_, indent, loop) => `${indent}${check}\n${indent}${loop}`
    )
}
{
  const edits = [
    ["a check taken out", workflow.jobs?.engine, (run) => run.replace(checkLine, "")],
    [
      "a check below its tests",
      workflow.jobs?.engine,
      (run) => run.replace(/^( *)(pwsh [^\n]* check [^\n]*)\n( *)(node [^\n]*)$/m, "$3$4\n$1$2")
    ],
    ["a check before a loop", workflow.jobs?.others, outOfLoop]
  ]
  for (const [name, job, edit] of edits) {
    const copy = job === undefined ? undefined : edited(job, edit)
    expect(
      copy !== undefined && !same(copy, job) && unwatched(name, copy).length > 0,
      `watch: the rule does not find ${name}`
    )
  }
}

// 6. The accounts, and the cases that need them.
const makesAccounts = (step) => typeof step.run === "string" && step.run.includes("make-windows-accounts.ps1")
// The cases that need another account are require-cases.mjs's list; Vitest
// joins a case's block and name with " > " into the full name its name
// filter is matched against.
const ownerCheckFiles = Object.keys(crossAccountCases)
for (const [file, cases] of Object.entries(crossAccountCases)) {
  const text = read(file)
  for (const [block, name] of cases) {
    expect(
      text.includes(JSON.stringify(block)) && text.includes(JSON.stringify(name)),
      `accounts: ${file} has no case "${name}" in "${block}": correct the rule's list`
    )
  }
}
// The left-out list's words, the one expansion the rule reads, where a
// vitest-except.mjs line gives it after --except.
const leftOutList = "\"${left_out[@]}\""
// A command line's words, up to its first shell operator, and the operator
// and what follows it, as written; or undefined for a line this does not
// read. It reads a subset of bash: words of plain characters, single quotes
// and double quotes, ended by blanks; an unquoted ;, & or |, or a # that
// starts a word, ends the command. It refuses a word bash would change and this would not: one
// holding $, a backtick or a backslash outside single quotes (though bash
// keeps a backslash in double quotes before most characters), or an
// unquoted *, ?, [, { or a leading ~; the left-out list's own words are
// given back as they are written.
const shellWords = (line) => {
  const words = []
  let at = 0
  for (const match of line.matchAll(/\s*(#.*$|[;&|].*$|(?:[^\s"';&|]+|"[^"]*"|'[^']*')+)/gy)) {
    at = match.index + match[0].length
    const [, word] = match
    if (/^[;&|#]/.test(word)) return { words, rest: word.trim() }
    if (word === leftOutList) {
      words.push(word)
      continue
    }
    if (word.startsWith("~")) return undefined
    let text = ""
    for (const [part] of word.matchAll(/[^"']+|"[^"]*"|'[^']*'/g)) {
      if (part.startsWith("'")) text += part.slice(1, -1)
      else if (/[$`\\]/.test(part) || (!part.startsWith("\"") && /[*?[{]/.test(part))) return undefined
      else text += part.startsWith("\"") ? part.slice(1, -1) : part
    }
    words.push(text)
  }
  return line.slice(at).trim() === "" ? { words, rest: "" } : undefined
}
// Whether a path Vitest is given, or a folder of the left-out list, names
// `file` or a folder that holds it.
const reaches = (path, file) => path === file || (path.endsWith("/") && file.startsWith(path))
// What a line that runs vitest-except.mjs gives Vitest: the paths it runs
// from, the name filter, read by Vitest's own parser so that every way of
// writing it is read as Vitest reads it, the JSON report it writes, and the
// files it names to leave out; or the reason the rule cannot read it.
const vitestRun = (line) => {
  const split = shellWords(line)
  if (split === undefined) return { unread: "holds a word that bash would expand, or a form the rule does not read" }
  const { words } = split
  const at = words.findIndex((word) => word.endsWith("vitest-except.mjs"))
  const except = words.indexOf("--except")
  const selection = words.slice(at + 1, except === -1 ? undefined : except)
  const excepted = except === -1 ? [] : words.slice(except + 1)
  if (selection.includes(leftOutList)) return { unread: "gives Vitest the left-out list" }
  const { filter, options } = parseCLI(["vitest", "run", ...selection])
  const pattern = options.testNamePattern
  if (pattern !== undefined && typeof pattern !== "string") return { unread: "gives Vitest more than one name filter" }
  const reporters = [options.reporter ?? []].flat()
  const report = reporters.includes("json") && typeof options.outputFile?.json === "string"
    ? options.outputFile.json
    : undefined
  return { paths: filter, pattern, report, excepted: excepted.filter((word) => word !== leftOutList) }
}
// The problems with a line's name filter for `file`: one that would leave
// out one of its cases with another account.
const filterProblems = (where, pattern, file) =>
  pattern === undefined ?
    [] :
    crossAccountCases[file].flatMap(([block, name]) =>
      new RegExp(pattern).test(`${block} > ${name}`)
        ? []
        : [`accounts: ${where} filters names by ${JSON.stringify(pattern)}, which leaves out "${name}"`]
    )
// Whether `line` is require-cases.mjs reading `report` for `file`, with its
// status reaching the step: as its own command, which ends the step when it
// fails, or with `|| status=1` in a step whose last command exits with that
// status.
const requires = (line, report, file, lastLine) => {
  const split = shellWords(line)
  if (split === undefined) return false
  const [node, script, path, ...files] = split.words
  return node === "node" && script === "infra/ci-runner/require-cases.mjs" && path === report && files.includes(file)
    && (split.rest === "" || (split.rest === "|| status=1" && lastLine === "exit \"$status\""))
}
const ranAlways = "${{ !cancelled() }}"
// The account a line that runs tests runs them as, read from the two forms
// the rule knows, word for word: Node running vitest-except.mjs, as the
// runner's account; or pwsh running run-as-account.ps1 by its path from the
// workspace, given the standard account's variable, then the script's own
// options, then that same Node command, as the standard account. Any other
// form, as the script named by another path, or another program before
// Node, gives undefined, which the rule refuses: it cannot tell whose run
// that is, and a run it took for the runner's could be the standard
// account's.
const runsAs = (line) => {
  const words = shellWords(line)?.words
  if (words === undefined) return undefined
  const nodeAt = (at) => words[at] === "node" && words[at + 1] === "infra/ci-runner/vitest-except.mjs"
  if (nodeAt(0)) return "runner"
  if (words[0] !== "pwsh") return undefined
  let at = 1
  while (["-NoLogo", "-NoProfile", "-NonInteractive"].includes(words[at])) at += 1
  if (
    words[at] !== "-File" || words[at + 1] !== "infra/ci-runner/run-as-account.ps1"
    || words[at + 2] !== "XRIO_STANDARD_ACCOUNT"
  ) return undefined
  at += 3
  for (;;) {
    if (words[at] === "-PassInput") at += 1
    else if (words[at] === "-FolderFrom" || words[at] === "-Keep") at += 2
    else break
  }
  return nodeAt(at) ? "standard" : undefined
}
// Whether a step runs tests as the standard account.
const asStandard = (step) =>
  typeof step.run === "string" && meaningful(step.run).some((line) => runsAs(line) === "standard")
const accountProblems = (id, job) => {
  const steps = job?.steps ?? []
  const made = steps.findIndex(makesAccounts)
  if (made === -1) return [`accounts: ${id} makes no accounts`]
  const problems = []
  if (job["continue-on-error"] !== undefined) problems.push(`accounts: ${id} may fail and still pass`)
  const testing = steps.filter((step) => typeof step.run === "string" && runsTests.test(step.run))
  const ran = { runner: new Set(), standard: new Set() }
  testing.forEach((step, index) => {
    const where = `${id}'s step "${step.name}"`
    if (steps.indexOf(step) < made) problems.push(`accounts: ${where} runs tests before the accounts are made`)
    // The first step that runs tests runs once the steps before it passed;
    // each after it runs whatever the one before it ended with.
    if (index === 0 ? step.if !== undefined && oneLine(step.if) !== ranAlways : oneLine(step.if) !== ranAlways) {
      problems.push(`accounts: ${where} runs only if ${JSON.stringify(step.if ?? "the steps before it passed")}`)
    }
    if (step["continue-on-error"] !== undefined) problems.push(`accounts: ${where} may fail and still pass`)
    for (const file of ownerCheckFiles.filter((each) => leftOut(step).includes(each))) {
      problems.push(`accounts: ${where} leaves out ${file}`)
    }
    const lines = meaningful(step.run)
    lines.forEach((line, at) => {
      if (!runsTests.test(line)) return
      const run = vitestRun(line)
      if (run.unread !== undefined) {
        problems.push(`accounts: ${where} runs tests on a line the rule cannot read: it ${run.unread}`)
        return
      }
      const account = runsAs(line)
      if (account === undefined) {
        problems.push(
          `accounts: ${where} runs tests in a form the rule does not read as the runner's account or the standard account`
        )
        return
      }
      for (const file of ownerCheckFiles) {
        if (run.excepted.some((path) => reaches(path, file))) {
          problems.push(`accounts: ${where} leaves out ${file} after --except`)
        } else if (run.paths.some((path) => reaches(path, file))) {
          ran[account].add(file)
          problems.push(...filterProblems(where, run.pattern, file))
          if (run.report === undefined) {
            problems.push(`accounts: ${where} runs ${file} with no JSON report for require-cases.mjs to read`)
          } else if (!lines.slice(at + 1).some((later) => requires(later, run.report, file, lines.at(-1)))) {
            problems.push(`accounts: ${where} does not check in ${run.report} that ${file}'s cases passed`)
          }
        }
      }
    })
  })
  for (const file of ownerCheckFiles) {
    if (!ran.runner.has(file)) problems.push(`accounts: ${id} does not run ${file} as the runner's account`)
    if (!ran.standard.has(file)) problems.push(`accounts: ${id} does not run ${file} as the standard account`)
  }
  return problems
}
failures.push(...accountProblems("engine", workflow.jobs?.engine))
for (const [id, job] of jobs.filter(([name]) => name !== "engine")) {
  expect(
    !(job.steps ?? []).some(makesAccounts),
    `accounts: ${id} makes the accounts, which only the Engine's job needs`
  )
}
{
  const engine = workflow.jobs?.engine
  const steps = engine?.steps ?? []
  const made = steps.findIndex(makesAccounts)
  const withoutAccounts = steps.filter((step) => !makesAccounts(step))
  const stepEdited = (change) => ({
    ...engine,
    steps: steps.map((step) => (asStandard(step) ? change(step) : step))
  })
  const copies = [
    ["no accounts", { ...engine, steps: withoutAccounts }],
    ["the accounts made after the tests", {
      ...engine,
      steps: [...withoutAccounts.slice(0, -1), steps[made], ...withoutAccounts.slice(-1)]
    }],
    [
      "a name filter that leaves out the case with another account",
      edited(engine ?? { steps: [] }, (run) => run.replace("-t \"Relay users\"", "-t \"and logs whose they were\""))
    ],
    [
      "a name filter in a form it does not read",
      edited(engine ?? { steps: [] }, (run) => run.replace("-t \"Relay users\"", "-t \"$filter\""))
    ],
    ["the run as the standard account turned off", stepEdited((step) => ({ ...step, if: "false" }))],
    [
      "the run as the standard account allowed to fail",
      stepEdited((step) => ({ ...step, "continue-on-error": true }))
    ],
    [
      "the Engine's tests not run as the runner's account",
      edited(engine ?? { steps: [] }, (run) => run.replace(" packages/engine/ --except", " apps/xrio/ --except"))
    ],
    [
      "Relay.test.ts left out",
      edited(engine ?? { steps: [] }, (run) => run.replace(/left_out=\(\n/, "$&packages/engine/test/Relay.test.ts\n"))
    ],
    [
      "no run as the standard account",
      edited(engine ?? { steps: [] }, (run) => run.replaceAll(/^.*run-as-account\.ps1.*$/gm, ""))
    ],
    [
      "the Engine's tests run as the standard account, through the script by another path",
      edited(engine ?? { steps: [] }, (run) =>
        run.replace(
          /^( *)node (infra\/ci-runner\/vitest-except\.mjs --project unit --project ratios .*)$/m,
          "$1pwsh -NoProfile -NonInteractive -File ./infra/ci-runner/run-as-account.ps1 XRIO_STANDARD_ACCOUNT node $2\n"
            + "$1node infra/ci-runner/vitest-except.mjs --project unit packages/engine/test/Signals.test.ts"
        ))
    ],
    [
      "the run as the other account in place of the standard one",
      edited(
        engine ?? { steps: [] },
        (run) =>
          run.replaceAll("run-as-account.ps1 XRIO_STANDARD_ACCOUNT ", "run-as-account.ps1 XRIO_TEST_OTHER_ACCOUNT ")
      )
    ],
    [
      "a name filter spelled --test-name-pattern that leaves out the cases with another account",
      edited(engine ?? { steps: [] }, (run) =>
        run.replace(
          " packages/engine/test/TcpTable.test.ts",
          " --test-name-pattern \"finds the account of a connection from this process\" packages/engine/test/TcpTable.test.ts"
        ))
    ],
    [
      "a name filter that matches the case's name only as joined with a space",
      edited(engine ?? { steps: [] }, (run) => run.replace("-t \"Relay users\"", "-t \"Windows closes a connection\""))
    ],
    [
      "the run as the standard account run only if the Engine's tests passed",
      stepEdited((step) => Object.fromEntries(Object.entries(step).filter(([key]) => key !== "if")))
    ],
    ["the job allowed to fail", { ...engine, "continue-on-error": true }],
    [
      "the Engine's run with no check of its report",
      edited(engine ?? { steps: [] }, (run) => run.replace(/^.*require-cases\.mjs vitest-engine\.json.*$/m, ""))
    ],
    [
      "a check of another run's report",
      edited(
        engine ?? { steps: [] },
        (run) => run.replace("require-cases.mjs vitest-relay-standard.json", "require-cases.mjs vitest-engine.json")
      )
    ],
    [
      "a check whose failure the step does not take",
      edited(engine ?? { steps: [] }, (run) =>
        run.replace(
          "require-cases.mjs vitest-relay-standard.json packages/engine/test/Relay.test.ts || status=1",
          "require-cases.mjs vitest-relay-standard.json packages/engine/test/Relay.test.ts || true"
        ))
    ],
    [
      "a run with no JSON report",
      edited(engine ?? { steps: [] }, (run) =>
        run.replace(
          "--reporter=json --outputFile.json=vitest-tcptable-standard.json ",
          "--outputFile.json=vitest-tcptable-standard.json "
        ))
    ],
    [
      "a check of the Engine's report that leaves TcpTable.test.ts out",
      edited(engine ?? { steps: [] }, (run) =>
        run.replace(
          "require-cases.mjs vitest-engine.json packages/engine/test/Relay.test.ts packages/engine/test/TcpTable.test.ts",
          "require-cases.mjs vitest-engine.json packages/engine/test/Relay.test.ts"
        ))
    ],
    [
      "a name filter that bash would read otherwise than the rule, with a glob",
      edited(engine ?? { steps: [] }, (run) => run.replace("-t \"Relay users\"", "-t Relay*"))
    ],
    [
      "Relay.test.ts named after --except",
      edited(
        engine ?? { steps: [] },
        (run) =>
          run.replace(" --except \"${left_out[@]}\"", " --except \"${left_out[@]}\" packages/engine/test/Relay.test.ts")
      )
    ]
  ]
  for (const [name, copy] of copies) {
    expect(
      engine !== undefined && made !== -1 && !same(copy, engine) && accountProblems(name, copy).length > 0,
      `accounts: the rule does not find ${name}`
    )
  }
  // A filter that keeps the case, written as Vitest joins a full name, and by
  // another spelling, is no problem.
  const keeps = [
    "-t \"^Relay users on Windows > closes a connection of another account\"",
    "--testNamePattern=\"Relay users\"",
    "--test-name-pattern 'Relay users'"
  ]
  for (const filter of keeps) {
    const copy = edited(engine ?? { steps: [] }, (run) => run.replace("-t \"Relay users\"", filter))
    const problems = accountProblems(filter, copy)
    expect(
      engine !== undefined && !same(copy, engine) && problems.length === 0,
      `accounts: the rule finds a problem in ${filter}, which keeps the case: ${problems.join("; ")}`
    )
  }
}
// The first line after a password is made masks it, so that no use of it,
// the account's own making among them, can reach the log first.
const masksFirst = (script) => {
  const uses = meaningful(script).filter((line) => line.includes("$password"))
  return uses.length > 2 && uses[0].startsWith("$password = ") && uses[1] === "Write-Output \"::add-mask::$password\""
}
// A password of letters and digits alone: Git for Windows' bash, which runs
// the test steps, rewrites a variable whose value looks like a path for the
// Windows programs it starts, so a password that started with / would reach
// run-as-account.ps1 changed.
const plainPassword = (script) =>
  /^\$letters = '[A-Za-z0-9]+'$/m.test(script)
  && meaningful(script).some((line) => /^\$password = .*\$letters\[.*\+ '[A-Za-z0-9]+'$/.test(line))
  && !meaningful(script).some((line) => line.startsWith("$password = ") && /ToBase64String/.test(line))
{
  const script = read("infra/ci-runner/make-windows-accounts.ps1")
  expect(masksFirst(script), "accounts: make-windows-accounts.ps1 uses a password before it masks it")
  expect(plainPassword(script), "accounts: make-windows-accounts.ps1 makes a password of more than letters and digits")
  expect(
    !plainPassword(script.replace(/^(\$letters = '[A-Za-z0-9]+)'$/m, "$1+/'")),
    "accounts: the rule does not find a password that may hold / or +"
  )
  const lines = script.split("\n")
  const mask = lines.findIndex((line) => line.includes("::add-mask::"))
  const late = [...lines.slice(0, mask), ...lines.slice(mask + 1, mask + 3), lines[mask], ...lines.slice(mask + 3)]
  expect(mask !== -1 && !masksFirst(late.join("\n")), "accounts: the rule does not find a password masked late")
}

// 7. require-cases.mjs: each case with another account of the files named
// must be in the report as passed, in its file, in its block at the top
// level; a skipped, failed or missing case, one in a nested block or in
// another file, and a file it does not know are each a problem.
// A Vitest JSON report's result for `file`, as a Windows runner names it,
// with its cases, each as its block, or its blocks from the outermost, its
// name and its status.
const reportResult = (file, cases) => ({
  name: `D:\\a\\xrio\\xrio\\${file.replaceAll("/", "\\")}`,
  assertionResults: cases.map(([block, title, status]) => ({ ancestorTitles: [block].flat(), title, status }))
})
{
  const relay = "packages/engine/test/Relay.test.ts"
  const tcpTable = "packages/engine/test/TcpTable.test.ts"
  const all = (status) => [
    reportResult(relay, crossAccountCases[relay].map(([block, title]) => [block, title, status])),
    reportResult(tcpTable, crossAccountCases[tcpTable].map(([block, title]) => [block, title, status]))
  ]
  const [[relayBlock, relayCase]] = crossAccountCases[relay]
  const cases = [
    { name: "every case passed", report: { testResults: all("passed") }, files: [relay, tcpTable], count: 0 },
    { name: "each case skipped", report: { testResults: all("skipped") }, files: [relay, tcpTable], count: 3 },
    {
      name: "a case failed",
      report: { testResults: [reportResult(relay, [[relayBlock, relayCase, "failed"]])] },
      files: [relay],
      count: 1
    },
    { name: "no case run", report: { testResults: [] }, files: [relay, tcpTable], count: 3 },
    { name: "no report's results", report: {}, files: [relay], count: 1 },
    {
      name: "the case in a nested block",
      report: { testResults: [reportResult(relay, [[["Outer", relayBlock], relayCase, "passed"]])] },
      files: [relay],
      count: 1
    },
    {
      name: "the case in another file",
      report: { testResults: [reportResult(tcpTable, [[relayBlock, relayCase, "passed"]])] },
      files: [relay],
      count: 1
    },
    {
      name: "the case passed once and skipped once",
      report: {
        testResults: [reportResult(relay, [[relayBlock, relayCase, "passed"], [relayBlock, relayCase, "skipped"]])]
      },
      files: [relay],
      count: 1
    },
    {
      name: "a file with no such case",
      report: { testResults: all("passed") },
      files: ["packages/engine/test/Cache.test.ts"],
      count: 1
    }
  ]
  for (const { name, report, files, count } of cases) {
    const problems = caseProblems(report, files)
    expect(
      problems.length === count,
      `require-cases: ${name}: ${problems.length} problems, not ${count}: ${problems.join("; ")}`
    )
  }
}

// 8. Tests that pack archives with tar -J, left out of the Engine's job.
const packsTarXz = (text) => /from "\.\/ReleaseFiles\.ts"/u.test(text) || /-cJf/u.test(text)
const packing = [...tracked].filter((file) =>
  file.startsWith("packages/engine/") && file.endsWith(".test.ts") && packsTarXz(read(file))
)
const runOnWindows = (left) =>
  packing.filter((file) => !left.has(file)).map((file) =>
    `tar: ${file} packs archives with tar -J, which fails on the Windows runner, where Git for Windows' tar reads the drive letter of the archive's path as a remote host: leave it out of the engine job`
  )
{
  const left = new Set((workflow.jobs?.engine?.steps ?? []).flatMap(leftOut))
  expect(
    packing.length > 0,
    "tar: no Engine test packs archives with tar -J, so the rule finds nothing; update this test"
  )
  failures.push(...runOnWindows(left))
  const [first] = packing
  expect(
    first !== undefined && runOnWindows(new Set([...left].filter((file) => file !== first))).length > 0,
    "tar: the rule does not find a test that packs with tar -J and is not left out"
  )
}

// 9. install-windows-tools.sh, run with stand-ins for the runner's tools and
// for Windows' tar, on a PATH without unzip.
{
  const installer = `${root}/infra/ci-runner/install-windows-tools.sh`
  const source = readFileSync(installer, "utf8")
  const nodeVersion = source.match(/^node_version=(.*)$/m)?.[1]
  const scratch = mkdtempSync(join(tmpdir(), "install-windows-tools-"))
  try {
    const bin = join(scratch, "bin")
    const system32 = join(scratch, "System32")
    const temp = join(scratch, "temp")
    for (const folder of [bin, system32, temp]) mkdirSync(folder)
    const bash = execFileSync("sh", ["-c", "command -v bash"], { encoding: "utf8" }).trim()
    const stand = (path, body) => writeFileSync(path, `#!${bash}\n${body}\n`, { mode: 0o755 })
    // curl writes the archive it is asked for; every archive's checksum
    // holds; cygpath gives Windows' tar at the stand-in's path, and any other
    // path as it is.
    stand(
      join(bin, "curl"),
      "while (($# > 1)) && [[ $1 != -o ]]; do shift; done\n"
        + "(($# > 1)) || { echo 'curl stand-in: no -o <file>' >&2; exit 2; }\n: >\"$2\""
    )
    stand(join(bin, "sha256sum"), "while read -r _; do :; done")
    stand(
      join(bin, "cygpath"),
      `if [[ $1 == -u && $2 == 'C:\\Windows\\System32\\tar.exe' ]]; then echo '${system32}/tar.exe'; else echo "$2"; fi`
    )
    symlinkSync(execFileSync("sh", ["-c", "command -v mkdir"], { encoding: "utf8" }).trim(), join(bin, "mkdir"))
    // Windows' tar records how it was run and gives each archive what the
    // script runs from it.
    const calls = join(scratch, "tar-calls")
    const windowsTar = join(system32, "tar.exe")
    const standInTar = () =>
      stand(
        windowsTar,
        [
          `echo "$*" >>'${calls}'`,
          `case $2 in`,
          `  *node-*) mkdir -p "$4/node-v${nodeVersion}-win-x64"`,
          `    printf '#!${bash}\\n' >"$4/node-v${nodeVersion}-win-x64/npm.cmd"`,
          `    chmod +x "$4/node-v${nodeVersion}-win-x64/npm.cmd" ;;`,
          `  *uv-*) printf '#!${bash}\\n' >"$4/uv.exe"; chmod +x "$4/uv.exe" ;;`,
          `esac`
        ].join("\n")
      )
    symlinkSync(execFileSync("sh", ["-c", "command -v chmod"], { encoding: "utf8" }).trim(), join(bin, "chmod"))
    const install = (script) => {
      for (const file of [calls, join(scratch, "path"), join(scratch, "env")]) rmSync(file, { force: true })
      rmSync(temp, { recursive: true, force: true })
      mkdirSync(temp)
      try {
        execFileSync(bash, [script, "node", "python"], {
          env: {
            PATH: bin,
            RUNNER_TEMP: temp,
            GITHUB_PATH: join(scratch, "path"),
            GITHUB_ENV: join(scratch, "env")
          },
          encoding: "utf8",
          stdio: "pipe"
        })
        return { status: 0, stderr: "" }
      } catch (error) {
        return { status: error.status, stderr: String(error.stderr) }
      }
    }
    standInTar()
    const ran = install(installer)
    const tarCalls = ran.status === 0 ? readFileSync(calls, "utf8").trim().split("\n") : []
    expect(
      same(tarCalls, [
        `-xf ${temp}/node-v${nodeVersion}-win-x64.zip -C ${temp}/node`,
        `-xf ${temp}/uv-x86_64-pc-windows-msvc.zip -C ${temp}/uv`
      ]),
      `installer: without unzip, it ended with ${ran.status} (${ran.stderr.trim()}), and ran Windows' tar as ${
        JSON.stringify(tarCalls)
      }`
    )
    rmSync(windowsTar)
    const missing = install(installer)
    expect(
      missing.status === 1 && missing.stderr.includes(`is missing at ${windowsTar}`),
      `installer: without Windows' tar, it ended with ${missing.status}: ${missing.stderr.trim()}`
    )
    // The rule fails on a copy that extracts either archive with unzip again.
    standInTar()
    for (const [tool, folder] of [["node", "node"], ["uv", "uv"]]) {
      const copy = join(scratch, `with-unzip-for-${tool}.sh`)
      const call = `extract "$archive" ${folder}\n`
      writeFileSync(copy, source.replace(call, `unzip -q "$RUNNER_TEMP/$archive" -d "$RUNNER_TEMP/${folder}"\n`))
      expect(
        source.includes(call) && install(copy).status !== 0,
        `installer: the rule does not find a copy that extracts ${tool}'s archive with unzip`
      )
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

if (failures.length > 0) {
  for (const failure of failures) process.stderr.write(`FAIL: ${failure}\n`)
  process.exit(1)
}
process.stdout.write(
  "windows.yml's files to run, versions, conditions, left-out files, watch checks, accounts and tar -J tests hold, require-cases.mjs reads a report, and install-windows-tools.sh extracts without unzip\n"
)
