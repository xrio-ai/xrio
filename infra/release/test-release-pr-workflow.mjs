// SPDX-License-Identifier: AGPL-3.0-only
// Holds release-pr.yml to the rules its header gives:
// 1. it is off: it starts only when a person starts it, with `open` as its
//    one input, a boolean off by default, and on no other event, a pull
//    request's among them; turning it on is the two lines `  # push:` and
//    `  #   branches: [main]` under `on:` made `  push:` and
//    `    branches: [main]`, after which it starts on a push to main alone,
//    or by a person, and every other rule still holds;
// 2. the workflow can write the repository's contents and pull requests and
//    nothing else, and it has one job, release-pr, which names no permission
//    of its own;
// 3. the job runs on a runner GitHub hosts, within 15 minutes, with no
//    condition, environment or container, and neither it nor a step goes on
//    past its own failure: no key beyond those it holds today;
// 4. every action is pinned by its commit, and the one action is checkout,
//    of the commit the run is of, with the whole history, keeping the token
//    out of Git's settings;
// 5. nothing names a secret, and the job's token is named once, as the last
//    step's GITHUB_TOKEN;
// 6. it runs install-node.sh, the workspace's install, version-release.sh
//    from a branch after making main at the commit, and open-release-pr.sh
//    with the version written, or none when no release is planned, so that
//    an open release no longer planned is closed, with --open on a push or
//    when the person asks, and nothing else;
// 7. runs of a branch go one at a time, each to its end.
// Each rule fails here when an edit below breaks it.
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { parse } from "yaml"

const path = fileURLToPath(new URL("../../.github/workflows/release-pr.yml", import.meta.url))
const source = readFileSync(path, "utf8")
const off = "on:\n  # push:\n  #   branches: [main]\n  workflow_dispatch:\n"
const turnedOn = "on:\n  push:\n    branches: [main]\n  workflow_dispatch:\n"
const dispatch = {
  inputs: {
    open: {
      description: "Open the release pull request when none is open; a rehearsal leaves it off",
      required: false,
      type: "boolean",
      default: false
    }
  }
}
const checkout = { "ref": "${{ github.sha }}", "fetch-depth": 0, "persist-credentials": false }
const installs = ["bash infra/release/install-node.sh", "pnpm install --frozen-lockfile"]
const writeRun = [
  "[[ $GITHUB_REF == refs/heads/* ]] || { echo \"a release is written from a branch, not $GITHUB_REF\" >&2; exit 1; }",
  "git branch main \"$HEAD\"",
  "bash infra/release/version-release.sh \"$RUNNER_TEMP/version\""
].join("\n")
const writeEnv = { HEAD: "${{ github.sha }}" }
const pushRun = [
  "version=none",
  "[[ ! -e $RUNNER_TEMP/version ]] || version=$(<\"$RUNNER_TEMP/version\")",
  "open=()",
  "[[ $OPEN != true ]] || open=(--open)",
  "bash infra/release/open-release-pr.sh \"${open[@]}\" \"$GITHUB_REPOSITORY\" \"$GITHUB_REF_NAME\" \"$version\""
].join("\n")
const pushEnv = { GITHUB_TOKEN: "${{ github.token }}", OPEN: "${{ github.event_name == 'push' || inputs.open }}" }

const workflowKeys = new Set(["name", "on", "permissions", "concurrency", "jobs"])
const jobKeys = new Set(["name", "runs-on", "timeout-minutes", "steps"])
const stepKeys = new Set(["name", "uses", "with", "env", "run"])
const unlisted = (value, listed) => Object.keys(value ?? {}).filter((key) => !listed.has(key))
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

// Every key and string of a parsed YAML <value>, as YAML reads them, quotes and escapes undone.
const stringsOf = (value) => {
  if (typeof value === "string") return [value]
  if (Array.isArray(value)) return value.flatMap(stringsOf)
  if (value !== null && typeof value === "object") {
    return Object.entries(value).flatMap(([key, inner]) => [key, ...stringsOf(inner)])
  }
  return []
}

// The rules each broken in <text>, read as the workflow off, or with <on> as turned on.
const problems = (text, on = false) => {
  const found = []
  let workflow
  try {
    workflow = parse(text)
  } catch (error) {
    return [`0: it is not YAML: ${error.message}`]
  }
  const jobs = workflow.jobs ?? {}
  const job = jobs["release-pr"] ?? {}
  const steps = Array.isArray(job.steps) ? job.steps : []

  // 1. Off, and on by two lines.
  if (on) {
    if (!same(workflow.on, { push: { branches: ["main"] }, workflow_dispatch: dispatch })) {
      found.push("1: turned on, it starts on another event than a push to main or a person")
    }
  } else {
    if (!same(workflow.on, { workflow_dispatch: dispatch })) {
      found.push("1: it starts on another event than a person starting it, or with other inputs")
    }
    if (!text.includes(off)) found.push("1: turning it on is not the two push lines under `on:`")
  }

  // 2. Contents and pull requests alone, in one job.
  if (!same(workflow.permissions, { "contents": "write", "pull-requests": "write" })) {
    found.push("2: the workflow holds other permissions")
  }
  if (!same(Object.keys(jobs), ["release-pr"])) found.push("2: it has other jobs than release-pr")
  if ("permissions" in job) found.push("2: the job names permissions of its own")

  // 3. Where and how the job runs.
  if (typeof job["runs-on"] !== "string" || !/^ubuntu-[0-9.]+$/u.test(job["runs-on"])) {
    found.push("3: the job runs on another runner than one GitHub hosts")
  }
  if (!Number.isInteger(job["timeout-minutes"]) || job["timeout-minutes"] > 15) {
    found.push("3: the job may run longer than 15 minutes")
  }
  const keys = [
    ...unlisted(workflow, workflowKeys).map((key) => `the workflow's ${key}`),
    ...Object.values(jobs).flatMap((each) => unlisted(each, jobKeys).map((key) => `the job's ${key}`)),
    ...steps.flatMap((step) => unlisted(step, stepKeys).map((key) => `a step's ${key}`))
  ]
  if (keys.length > 0) found.push(`3: it holds keys beyond today's: ${keys.join(", ")}`)

  // 4. Checkout alone, pinned, of the commit, with the history and no token kept.
  const uses = steps.filter((step) => step.uses !== undefined)
  for (const step of uses) {
    if (!/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/u.test(step.uses)) found.push(`4: ${step.uses} is not pinned by its commit`)
  }
  if (!same(uses.map((step) => step.uses.split("@")[0]), ["actions/checkout"]) || steps[0]?.uses === undefined) {
    found.push("4: the job uses other actions than checkout, or checks out after its first step")
  }
  if (!same(uses[0]?.with, checkout)) {
    found.push("4: checkout takes another commit, less history, or keeps the token in Git's settings")
  }

  // 5. No secret; the token in the last step alone.
  const all = [text, ...stringsOf(workflow)].join("\n")
  if (/\bsecrets\b/iu.test(all)) found.push("5: a secret is named")
  const tokens = stringsOf(workflow).filter((string) => /github\.token|GITHUB_TOKEN/iu.test(string))
  if (!same(tokens, ["GITHUB_TOKEN", "${{ github.token }}"]) || !same(steps.at(-1)?.env, pushEnv)) {
    found.push("5: the job's token is named elsewhere than as the last step's GITHUB_TOKEN")
  }

  // 6. The install, the release written, then pushed.
  const runs = steps.filter((step) => step.run !== undefined)
  const commands = runs.map((step) => step.run.trim())
  if (!same(commands, [...installs, writeRun, pushRun]) || runs.slice(0, 2).some((step) => step.env !== undefined)) {
    found.push("6: the job runs other than the install, version-release.sh and open-release-pr.sh, or in another order")
  }
  if (!same(runs.at(-2)?.env, writeEnv)) found.push("6: the release is written at another commit")
  if (!same(runs.at(-1)?.env?.OPEN, pushEnv.OPEN)) found.push("6: the pull request is opened on another condition")

  // 7. One run of a branch at a time, each to its end.
  if (!same(workflow.concurrency, { "group": "release-pr-${{ github.ref }}", "cancel-in-progress": false })) {
    found.push("7: runs of a branch do not go one at a time, each to its end")
  }
  return found
}

// Each edit, as the rule it must break, the text it replaces and its
// replacement, each replacing the first place its text is found.
const edits = [
  ["1", "  # push:\n  #   branches: [main]\n", "  push:\n    branches: [main]\n"],
  ["1", "  # push:\n", "  pull_request:\n"],
  ["1", "  # push:\n", "  pull_request_target:\n"],
  ["1", "  # push:\n  #   branches: [main]\n", ""],
  ["1", "        default: false\n", "        default: true\n"],
  ["1", "        type: boolean\n", "        type: string\n"],
  ["2", "  contents: write\n", "  contents: write\n  actions: write\n"],
  ["2", "  pull-requests: write\n", ""],
  ["2", "    runs-on: ubuntu-24.04\n", "    runs-on: ubuntu-24.04\n    permissions:\n      contents: read\n"],
  ["2", "\njobs:\n", "\njobs:\n  other:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: echo\n"],
  ["3", "    runs-on: ubuntu-24.04", "    runs-on: [self-hosted, linux, x64, xrio-bench]"],
  ["3", "    timeout-minutes: 15", "    timeout-minutes: 60"],
  ["3", "    runs-on: ubuntu-24.04\n", "    runs-on: ubuntu-24.04\n    environment: release\n"],
  ["3", "      - name: Write the release\n", "      - name: Write the release\n        continue-on-error: true\n"],
  ["3", "\njobs:\n", "\nenv:\n  BASH_ENV: /dev/null\n\njobs:\n"],
  ["4", "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1", "actions/checkout@v7"],
  ["4", "          fetch-depth: 0\n", ""],
  ["4", "          persist-credentials: false\n", "          persist-credentials: true\n"],
  ["4", "          ref: ${{ github.sha }}\n", "          ref: main\n"],
  [
    "4",
    "      - name: Write the release\n",
    "      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020\n      - name: Write the release\n"
  ],
  [
    "5",
    "          HEAD: ${{ github.sha }}\n",
    "          HEAD: ${{ github.sha }}\n          KEY: ${{ secrets.KEY }}\n"
  ],
  [
    "5",
    "          HEAD: ${{ github.sha }}\n",
    "          HEAD: ${{ github.sha }}\n          GITHUB_TOKEN: ${{ github.token }}\n"
  ],
  [
    "5",
    "          persist-credentials: false\n",
    "          persist-credentials: false\n          token: ${{ github.token }}\n"
  ],
  ["6", "          git branch main \"$HEAD\"\n", ""],
  ["6", "          HEAD: ${{ github.sha }}", "          HEAD: main"],
  ["6", "          version=none\n", ""],
  ["6", "          version=none\n", "          [[ -e $RUNNER_TEMP/version ]] || exit 0\n"],
  ["6", "${{ github.event_name == 'push' || inputs.open }}", "true"],
  ["6", "          bash infra/release/version-release.sh", "          true || bash infra/release/version-release.sh"],
  [
    "6",
    "      - run: pnpm install --frozen-lockfile\n",
    "      - run: pnpm install --frozen-lockfile\n      - run: bash x.sh\n"
  ],
  ["7", "  cancel-in-progress: false", "  cancel-in-progress: true"],
  ["7", "  group: release-pr-${{ github.ref }}", "  group: release-pr-${{ github.sha }}"]
]

const failures = problems(source).map((problem) => `release-pr.yml: ${problem}`)
if (!source.includes(off)) {
  failures.push("release-pr.yml: its `on:` is not followed by the two push lines, commented")
} else {
  const on = source.replace(off, turnedOn)
  failures.push(...problems(on, true).map((problem) => `release-pr.yml, turned on: ${problem}`))
}
for (const [index, [rule, from, to]] of edits.entries()) {
  const named = `edit ${index + 1}, for rule ${rule}, of ${JSON.stringify(from)}`
  if (!source.includes(from)) {
    failures.push(`${named}: its text is no longer in the workflow`)
    continue
  }
  if (!problems(source.replace(from, to)).some((problem) => problem.startsWith(`${rule}:`))) {
    failures.push(`${named}: it passes, though it breaks the rule`)
  }
}

if (failures.length > 0) {
  for (const failure of failures) process.stderr.write(`FAIL: ${failure}\n`)
  process.exit(1)
}
process.stdout.write(
  `release-pr.yml holds its seven rules, off and turned on, and each of ${edits.length} edits breaks the one it is written to\n`
)
