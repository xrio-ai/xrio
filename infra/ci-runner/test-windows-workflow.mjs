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
//    cases with another account runs as the runner's account and again as the
//    standard account, in steps that run whatever came before, may not fail
//    and still pass, and leave out none of those files, with no name filter
//    that leaves out one of those cases or that the rule cannot read; the
//    rule is shown failing on copies of the job without the accounts, with
//    them made after the tests, with a file of those cases left out, without
//    the run as the standard account, with that run turned off or allowed to
//    fail, with a name filter that leaves out a case or that bash would
//    expand, and without the Engine's tests as the runner's account, and on a
//    copy of the script that masks a password after its first use.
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
// The cases that need another account, each as its describe block and its
// own name, which make its full name as Vitest's -t filter reads it, by file.
const crossAccountCases = {
  "packages/engine/test/Relay.test.ts": [
    ["Relay users on Windows", "closes a connection of another account's process unread, with no answer"]
  ],
  "packages/engine/test/TcpTable.test.ts": [
    ["TcpTable.makeOwners on Windows", "finds another account's connection to be that account's"],
    ["TcpTable.makeOwners on Windows", "run as another account, finds that account's connection and this one's apart"]
  ]
}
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
// Whether a command line names `file`, or a folder that holds it, among its words.
const covers = (line, file) =>
  line.split(/\s+/).map((word) => word.replace(/^["']|["']$/g, "")).some((word) =>
    word === file || (word.endsWith("/") && file.startsWith(word))
  )
// The patterns of the name filters a command line gives Vitest, or undefined
// for a filter written in a form this does not read.
const nameFilters = (line) => {
  const filters = []
  for (const match of line.matchAll(/(?:^|\s)(?:-t|--testNamePattern)(?=[\s=])(?:=|\s+)(\S*)/g)) {
    const quoted = line.slice(match.index + match[0].length - match[1].length).match(/^(?:"([^"]*)"|'([^']*)')/)
    // In double quotes bash expands $, a backtick and a backslash, so such a
    // pattern is not the one written.
    if (quoted !== null && (quoted[1] === undefined || !/[$`\\]/.test(quoted[1]))) filters.push(quoted[1] ?? quoted[2])
    else if (quoted !== null) return undefined
    else if (/^[^"'$\\]+$/.test(match[1])) filters.push(match[1])
    else return undefined
  }
  return filters
}
// The problems with a command line that runs `file`: a name filter that
// would leave out one of its cases with another account.
const filterProblems = (where, line, file) => {
  const filters = nameFilters(line)
  if (filters === undefined) return [`accounts: ${where} filters names in a form the rule does not read`]
  return crossAccountCases[file].flatMap(([block, name]) =>
    filters.filter((filter) => !new RegExp(filter).test(`${block} ${name}`)).map((filter) =>
      `accounts: ${where} filters by ${JSON.stringify(filter)}, which leaves out "${name}"`
    )
  )
}
const ranAlways = "${{ !cancelled() }}"
// Whether a step runs tests as the standard account.
const asStandard = (step) => typeof step.run === "string" && step.run.includes("run-as-account.ps1")
const accountProblems = (id, job) => {
  const steps = job?.steps ?? []
  const made = steps.findIndex(makesAccounts)
  if (made === -1) return [`accounts: ${id} makes no accounts`]
  const problems = []
  if (job["continue-on-error"] !== undefined) problems.push(`accounts: ${id} may fail and still pass`)
  const testing = steps.filter((step) => typeof step.run === "string" && runsTests.test(step.run))
  const lines = { runner: new Set(), standard: new Set() }
  for (const step of testing) {
    const where = `${id}'s step "${step.name}"`
    if (steps.indexOf(step) < made) problems.push(`accounts: ${where} runs tests before the accounts are made`)
    if (step.if !== undefined && oneLine(step.if) !== ranAlways) {
      problems.push(`accounts: ${where} runs only if ${JSON.stringify(step.if)}`)
    }
    if (step["continue-on-error"] !== undefined) problems.push(`accounts: ${where} may fail and still pass`)
    for (const file of ownerCheckFiles.filter((each) => leftOut(step).includes(each))) {
      problems.push(`accounts: ${where} leaves out ${file}`)
    }
    for (const line of meaningful(step.run).filter((each) => runsTests.test(each))) {
      for (const file of ownerCheckFiles.filter((each) => covers(line, each))) {
        lines[line.includes("run-as-account.ps1") ? "standard" : "runner"].add(file)
        problems.push(...filterProblems(where, line, file))
      }
    }
  }
  for (const file of ownerCheckFiles) {
    if (!lines.runner.has(file)) problems.push(`accounts: ${id} does not run ${file} as the runner's account`)
    if (!lines.standard.has(file)) problems.push(`accounts: ${id} does not run ${file} as the standard account`)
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
    ]
  ]
  for (const [name, copy] of copies) {
    expect(
      engine !== undefined && made !== -1 && !same(copy, engine) && accountProblems(name, copy).length > 0,
      `accounts: the rule does not find ${name}`
    )
  }
}
// The first line after a password is made masks it, so that no use of it,
// the account's own making among them, can reach the log first.
const masksFirst = (script) => {
  const uses = meaningful(script).filter((line) => line.includes("$password"))
  return uses.length > 2 && uses[0].startsWith("$password = ") && uses[1] === "Write-Output \"::add-mask::$password\""
}
{
  const script = read("infra/ci-runner/make-windows-accounts.ps1")
  expect(masksFirst(script), "accounts: make-windows-accounts.ps1 uses a password before it masks it")
  const lines = script.split("\n")
  const mask = lines.findIndex((line) => line.includes("::add-mask::"))
  const late = [...lines.slice(0, mask), ...lines.slice(mask + 1, mask + 3), lines[mask], ...lines.slice(mask + 3)]
  expect(mask !== -1 && !masksFirst(late.join("\n")), "accounts: the rule does not find a password masked late")
}

if (failures.length > 0) {
  for (const failure of failures) process.stderr.write(`FAIL: ${failure}\n`)
  process.exit(1)
}
process.stdout.write(
  "windows.yml's files to run, versions, conditions, left-out files, watch checks and accounts hold\n"
)
