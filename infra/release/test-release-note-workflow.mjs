// SPDX-License-Identifier: AGPL-3.0-only
// Holds release-note.yml to the rules its header gives:
// 1. it is off: it starts only when a person starts it, with the base as its
//    one input, and on no other event, a pull request's or a push's among
//    them; and turning it on is the two lines `  # pull_request:` and
//    `  #   types: [opened, synchronize, reopened, ready_for_review]` under
//    `on:` made `  pull_request:` and its types, ready_for_review among them,
//    so that it runs on the release pull request when a person marks it
//    ready; after which it starts on a pull request of those types, with no
//    filter, or by a person, and every other rule still holds;
// 2. the workflow can read the repository's contents and nothing else, and
//    it has one job, release-note, which names no permission of its own;
// 3. the job runs on a runner GitHub hosts, within 15 minutes, with no
//    condition, environment or container, and neither it nor a step goes on
//    past its own failure: no key beyond those it holds today;
// 4. every action is pinned by its commit, and the one action is checkout,
//    of the commit the run is of, a pull request's merge with its base, which
//    holds the check whatever the branch was made from, or the branch
//    started, with the whole history, keeping the token out of Git's
//    settings;
// 5. nothing names a secret or the job's token;
// 6. it runs install-node.sh, the workspace's install, and
//    check-release-note.sh after making the branch main at the base, which
//    Changesets compares with, and nothing else; the check given the pull
//    request's base and the commit the run is of, or the base a person gave
//    and the branch they started;
// 7. a newer run of the same pull request or branch replaces the one in
//    progress.
// Each rule fails here when an edit below breaks it.
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { parse } from "yaml"

const path = fileURLToPath(new URL("../../.github/workflows/release-note.yml", import.meta.url))
const source = readFileSync(path, "utf8")
const off =
  "on:\n  # pull_request:\n  #   types: [opened, synchronize, reopened, ready_for_review]\n  workflow_dispatch:\n"
const turnedOn =
  "on:\n  pull_request:\n    types: [opened, synchronize, reopened, ready_for_review]\n  workflow_dispatch:\n"
const pullRequestTypes = ["opened", "synchronize", "reopened", "ready_for_review"]
const dispatch = {
  inputs: {
    base: {
      description: "The commit the branch is checked against, as a pull request's base: a SHA, or origin/<branch>",
      required: true,
      type: "string"
    }
  }
}
const head = "${{ github.sha }}"
const checkout = { "ref": head, "fetch-depth": 0, "persist-credentials": false }
const installs = ["bash infra/release/install-node.sh", "pnpm install --frozen-lockfile"]
const checkRun = "git branch main \"$BASE\"\nbash infra/release/check-release-note.sh \"$BASE\" \"$HEAD\""
const checkEnv = { BASE: "${{ github.event.pull_request.base.sha || inputs.base }}", HEAD: head }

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
  const job = jobs["release-note"] ?? {}
  const steps = Array.isArray(job.steps) ? job.steps : []

  // 1. Off, and on by one line.
  if (on) {
    if (!same(workflow.on, { pull_request: { types: pullRequestTypes }, workflow_dispatch: dispatch })) {
      found.push("1: turned on, it starts on another event than a pull request of its types or a person")
    }
  } else {
    if (!same(workflow.on, { workflow_dispatch: dispatch })) {
      found.push("1: it starts on another event than a person starting it, or with other inputs")
    }
    if (!text.includes(off)) {
      found.push("1: turning it on is not the two lines `  # pull_request:` and its types under `on:`")
    }
  }

  // 2. Read the contents alone, in one job.
  if (!same(workflow.permissions, { contents: "read" })) found.push("2: the workflow holds other permissions")
  if (!same(Object.keys(jobs), ["release-note"])) found.push("2: it has other jobs than release-note")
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

  // 4. Checkout alone, pinned, of the head, with the history and no token kept.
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

  // 5. No secret, no token.
  const all = [text, ...stringsOf(workflow)].join("\n")
  if (/\bsecrets\b/iu.test(all)) found.push("5: a secret is named")
  if (/github\.token|GITHUB_TOKEN/iu.test(all)) found.push("5: the job's token is named")

  // 6. The install, then the check, given the base and the head.
  const runs = steps.filter((step) => step.run !== undefined)
  const commands = runs.map((step) => step.run.trim())
  if (!same(commands, [...installs, checkRun]) || runs.slice(0, -1).some((step) => step.env !== undefined)) {
    found.push("6: the job runs more than the install and check-release-note.sh, or in another order")
  }
  if (!same(runs.at(-1)?.env, checkEnv)) found.push("6: the check is given another base or head")

  // 7. A newer run replaces the one in progress.
  if (!same(workflow.concurrency, { "group": "release-note-${{ github.ref }}", "cancel-in-progress": true })) {
    found.push("7: a newer run of the same pull request or branch does not replace the one in progress")
  }
  return found
}

// Each edit, as the rule it must break, the text it replaces and its
// replacement, each replacing the first place its text is found.
const edits = [
  ["1", "  # pull_request:\n", "  pull_request:\n"],
  ["1", "  # pull_request:\n", "  push:\n"],
  ["1", "  # pull_request:\n", "  pull_request_target:\n"],
  ["1", "  # pull_request:\n", ""],
  [
    "1",
    "  # pull_request:\n  #   types: [opened, synchronize, reopened, ready_for_review]\n  workflow_dispatch:",
    "  workflow_dispatch:\n  # pull_request:"
  ],
  ["1", "ready_for_review]", "edited]"],
  ["1", "  #   types: [opened, synchronize, reopened, ready_for_review]\n", ""],
  ["1", "        required: true\n", "        required: false\n"],
  ["1", "        type: string\n", "        type: string\n      head:\n        type: string\n"],
  ["2", "permissions:\n  contents: read", "permissions:\n  contents: write"],
  ["2", "permissions:\n  contents: read", "permissions:\n  contents: read\n  pull-requests: write"],
  ["2", "    runs-on: ubuntu-24.04\n", "    runs-on: ubuntu-24.04\n    permissions:\n      contents: read\n"],
  ["2", "\njobs:\n", "\njobs:\n  other:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: echo\n"],
  ["3", "    runs-on: ubuntu-24.04", "    runs-on: [self-hosted, linux, x64, xrio-bench]"],
  ["3", "    timeout-minutes: 15", "    timeout-minutes: 60"],
  ["3", "    timeout-minutes: 15\n", ""],
  ["3", "    runs-on: ubuntu-24.04\n", "    runs-on: ubuntu-24.04\n    if: false\n"],
  ["3", "    runs-on: ubuntu-24.04\n", "    runs-on: ubuntu-24.04\n    continue-on-error: true\n"],
  ["3", "    runs-on: ubuntu-24.04\n", "    runs-on: ubuntu-24.04\n    environment: public-text\n"],
  ["3", "      - name: Check for a release note\n", "      - name: Check for a release note\n        if: false\n"],
  [
    "3",
    "      - name: Check for a release note\n",
    "      - name: Check for a release note\n        continue-on-error: true\n"
  ],
  ["3", "\njobs:\n", "\nenv:\n  BASH_ENV: /dev/null\n\njobs:\n"],
  ["4", "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1", "actions/checkout@v7"],
  ["4", "          fetch-depth: 0\n", ""],
  ["4", "          persist-credentials: false\n", ""],
  ["4", "          persist-credentials: false\n", "          persist-credentials: true\n"],
  ["4", "          ref: ${{ github.sha }}\n", ""],
  [
    "4",
    "          ref: ${{ github.sha }}\n",
    "          ref: ${{ github.event.pull_request.head.sha || github.sha }}\n"
  ],
  [
    "4",
    "      - name: Check for a release note\n",
    "      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020\n      - name: Check for a release note\n"
  ],
  [
    "5",
    "          HEAD: ${{ github.sha }}\n",
    "          HEAD: ${{ github.sha }}\n          KEY: ${{ secrets.KEY }}\n"
  ],
  [
    "5",
    "          persist-credentials: false\n",
    "          persist-credentials: false\n          token: ${{ github.token }}\n"
  ],
  ["6", "\"$BASE\" \"$HEAD\"", "\"$HEAD\" \"$HEAD\""],
  ["6", "          HEAD: ${{ github.sha }}", "          HEAD: ${{ github.event.pull_request.head.sha || github.sha }}"],
  [
    "6",
    "          BASE: ${{ github.event.pull_request.base.sha || inputs.base }}",
    "          BASE: ${{ inputs.base }}"
  ],
  [
    "6",
    "          bash infra/release/check-release-note.sh",
    "          true || bash infra/release/check-release-note.sh"
  ],
  ["6", "          git branch main \"$BASE\"\n", ""],
  ["6", "          git branch main \"$BASE\"\n", "          git branch main \"$HEAD\"\n"],
  ["6", "      - name: Check for a release note\n", "      - run: bash x.sh\n      - name: Check for a release note\n"],
  ["6", "      - run: pnpm install --frozen-lockfile\n", ""],
  [
    "6",
    "        run: bash infra/release/install-node.sh\n",
    "        run: bash infra/release/install-node.sh || true\n"
  ],
  [
    "6",
    "      - run: pnpm install --frozen-lockfile\n",
    "      - run: pnpm install --frozen-lockfile\n        env:\n          npm_config_ignore_scripts: \"false\"\n"
  ],
  ["7", "  group: release-note-${{ github.ref }}", "  group: release-note"],
  ["7", "  cancel-in-progress: true", "  cancel-in-progress: false"]
]

const failures = problems(source).map((problem) => `release-note.yml: ${problem}`)
if (!source.includes(off)) {
  failures.push("release-note.yml: its `on:` is not followed by the two lines `  # pull_request:` and its types")
} else {
  const on = source.replace(off, turnedOn)
  failures.push(...problems(on, true).map((problem) => `release-note.yml, turned on: ${problem}`))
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
  `release-note.yml holds its seven rules, off and turned on, and each of ${edits.length} edits breaks the one it is written to\n`
)
