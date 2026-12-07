// SPDX-License-Identifier: AGPL-3.0-only
// Holds release-pr.yml to the rules its header gives:
// 1. it is off: it starts only when a person starts it, with `open` as its
//    one input, a boolean off by default, and on no other event, a pull
//    request's among them; turning it on is the two lines `  # push:` and
//    `  #   branches: [main]` under `on:` made `  push:` and
//    `    branches: [main]`, after which it starts on a push to main alone,
//    or by a person, and every other rule still holds;
// 2. the workflow gives no permission; it has two jobs, write, which can
//    read the repository's contents and nothing else, and push, which needs
//    write and can write the repository's contents and pull requests and
//    nothing else;
// 3. each job runs on a runner GitHub hosts, write within 15 minutes and
//    push within 10, with no environment or container, and neither a job nor
//    a step goes on past its own failure: no key beyond those they hold
//    today, and no step condition but the three that skip the bundle with
//    no release;
// 4. every action is pinned by its commit; each job checks out the branch
//    as it is when the job starts, not the commit its event names, with the
//    whole history, and push names nothing of write's there; write hands on
//    the bundle for a day, in place of an earlier attempt's, and push
//    downloads it; neither keeps the token in Git's settings, and they use no
//    other action;
// 5. nothing names a secret, and the job's token is named once, as push's
//    last step's GITHUB_TOKEN;
// 6. write runs install-node.sh, the workspace's install, and then, from a
//    branch, after making main at the commit checked out, detached,
//    version-release.sh and release-bundle.sh write, handing on the commit
//    it examined, the version or none and the bundle's SHA-256 alone; push
//    runs no install and nothing but release-bundle.sh take, held to that
//    SHA-256, and, when it took a release or none is planned,
//    open-release-pr.sh with the version and the release's commit, or none
//    and the commit write examined, so that an open release no longer
//    planned at it is closed, with --open on a push or when the person asks;
// 7. runs of a branch go one at a time, each to its end, none replacing
//    another that waits.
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
const checkout = "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1"
const upload = "actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9"
const download = "actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333"
const noRelease = (from) => `${from}.outputs.version != 'none'`
const writeRun = [
  "[[ $GITHUB_REF == refs/heads/* ]] || { echo \"a release is written from a branch, not $GITHUB_REF\" >&2; exit 1; }",
  "git checkout -q --detach",
  "git branch -f main HEAD",
  "echo \"from=$(git rev-parse HEAD)\" >>\"$GITHUB_OUTPUT\"",
  "bash infra/release/version-release.sh \"$RUNNER_TEMP/version\"",
  "version=none sha256=",
  "if [[ -e $RUNNER_TEMP/version ]]; then",
  "  version=$(<\"$RUNNER_TEMP/version\")",
  "  sha256=$(bash infra/release/release-bundle.sh write \"$RUNNER_TEMP/release.bundle\")",
  "fi",
  "echo \"version=$version\" >>\"$GITHUB_OUTPUT\"",
  "echo \"sha256=$sha256\" >>\"$GITHUB_OUTPUT\""
].join("\n")
const takeRun = "bash infra/release/release-bundle.sh take \"$RUNNER_TEMP/release/release.bundle\" \"$SHA256\""
const pushRun = [
  "release=$FROM",
  "if [[ $VERSION != none ]]; then",
  "  release=refs/xrio/release",
  "  git rev-parse --verify --quiet \"$release\" >/dev/null || exit 0",
  "fi",
  "open=()",
  "[[ $OPEN != true ]] || open=(--open)",
  "bash infra/release/open-release-pr.sh \"${open[@]}\" \"$GITHUB_REPOSITORY\" \"$GITHUB_REF_NAME\" \"$VERSION\" \"$release\""
].join("\n")
// Each job's steps, as the rules hold them: what each uses or runs, with what, its condition and its environment.
const expectedSteps = {
  write: [
    { uses: checkout, with: { "ref": "${{ github.ref }}", "fetch-depth": 0, "persist-credentials": false } },
    { run: "bash infra/release/install-node.sh" },
    { run: "pnpm install --frozen-lockfile" },
    { id: "write", run: writeRun },
    {
      if: noRelease("steps.write"),
      uses: upload,
      with: {
        "name": "release-bundle",
        "path": "${{ runner.temp }}/release.bundle",
        "if-no-files-found": "error",
        "retention-days": 1,
        "overwrite": true
      }
    }
  ],
  push: [
    { uses: checkout, with: { "ref": "${{ github.ref }}", "fetch-depth": 0, "persist-credentials": false } },
    {
      if: noRelease("needs.write"),
      uses: download,
      with: { name: "release-bundle", path: "${{ runner.temp }}/release" }
    },
    { if: noRelease("needs.write"), env: { SHA256: "${{ needs.write.outputs.sha256 }}" }, run: takeRun },
    {
      env: {
        FROM: "${{ needs.write.outputs.from }}",
        GITHUB_TOKEN: "${{ github.token }}",
        OPEN: "${{ github.event_name == 'push' || inputs.open }}",
        VERSION: "${{ needs.write.outputs.version }}"
      },
      run: pushRun
    }
  ]
}
const writeOutputs = {
  from: "${{ steps.write.outputs.from }}",
  version: "${{ steps.write.outputs.version }}",
  sha256: "${{ steps.write.outputs.sha256 }}"
}

const workflowKeys = new Set(["name", "on", "permissions", "concurrency", "jobs"])
const jobKeys = {
  write: new Set(["name", "runs-on", "timeout-minutes", "permissions", "outputs", "steps"]),
  push: new Set(["name", "needs", "runs-on", "timeout-minutes", "permissions", "steps"])
}
const stepKeys = new Set(["name", "id", "if", "uses", "with", "env", "run"])
const unlisted = (value, listed) => Object.keys(value ?? {}).filter((key) => !listed.has(key))
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
// <step>'s <keys> that it holds, a run trimmed of its last line break.
const picked = (step, keys) =>
  Object.fromEntries(
    keys.filter((key) => step !== null && typeof step === "object" && key in step).map((key) => [
      key,
      key === "run" && typeof step[key] === "string" ? step[key].trim() : step[key]
    ])
  )
// Whether each of <name>'s steps holds what the rules expect of it in <keys>.
const stepsHold = (steps, name, keys) =>
  steps.length === expectedSteps[name].length
  && steps.every((step, index) => same(picked(step, keys), picked(expectedSteps[name][index], keys)))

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
  const stepsOf = (name) => (Array.isArray(jobs[name]?.steps) ? jobs[name].steps : [])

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

  // 2. No permission but each job's own, push after write.
  if (!same(workflow.permissions, {})) found.push("2: the workflow gives permissions")
  if (!same(Object.keys(jobs), ["write", "push"])) found.push("2: it has other jobs than write and push")
  if (!same(jobs.write?.permissions, { contents: "read" })) found.push("2: write holds more than reading contents")
  if (!same(jobs.push?.permissions, { "contents": "write", "pull-requests": "write" })) {
    found.push("2: push holds other permissions than writing contents and pull requests")
  }
  if (jobs.push?.needs !== "write") found.push("2: push does not need write")

  // 3. Where and how the jobs run.
  for (const [name, minutes] of [["write", 15], ["push", 10]]) {
    const job = jobs[name] ?? {}
    if (typeof job["runs-on"] !== "string" || !/^ubuntu-[0-9.]+$/u.test(job["runs-on"])) {
      found.push(`3: ${name} runs on another runner than one GitHub hosts`)
    }
    if (!Number.isInteger(job["timeout-minutes"]) || job["timeout-minutes"] > minutes) {
      found.push(`3: ${name} may run longer than ${minutes} minutes`)
    }
  }
  const keys = [
    ...unlisted(workflow, workflowKeys).map((key) => `the workflow's ${key}`),
    ...Object.entries(jobs).flatMap(([name, job]) =>
      unlisted(job, jobKeys[name] ?? new Set()).map((key) => `${name}'s ${key}`)
    ),
    ...Object.keys(jobs).flatMap((name) =>
      stepsOf(name).flatMap((step) => unlisted(step, stepKeys).map((key) => `a step's ${key}`))
    )
  ]
  if (keys.length > 0) found.push(`3: it holds keys beyond today's: ${keys.join(", ")}`)
  for (const name of ["write", "push"]) {
    if (!stepsHold(stepsOf(name), name, ["if"])) found.push(`3: a step of ${name} runs on another condition`)
  }

  // 4. The actions: pinned, and each the one expected, with what it is given.
  for (const name of Object.keys(jobs)) {
    for (const step of stepsOf(name).filter((each) => each.uses !== undefined)) {
      if (!/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/u.test(step.uses)) {
        found.push(`4: ${step.uses} is not pinned by its commit`)
      }
    }
  }
  for (const name of ["write", "push"]) {
    if (!stepsHold(stepsOf(name), name, ["uses", "with"])) {
      found.push(`4: ${name} uses another action, or gives one another commit, history, bundle or token`)
    }
  }

  // 5. No secret; the token in push's last step alone.
  const all = [text, ...stringsOf(workflow)].join("\n")
  if (/\bsecrets\b/iu.test(all)) found.push("5: a secret is named")
  const tokens = stringsOf(workflow).filter((string) => /github\.token|GITHUB_TOKEN/iu.test(string))
  if (
    !same(tokens, ["GITHUB_TOKEN", "${{ github.token }}"])
    || stepsOf("push").at(-1)?.env?.GITHUB_TOKEN !== "${{ github.token }}"
  ) {
    found.push("5: the job's token is named elsewhere than as push's last step's GITHUB_TOKEN")
  }

  // 6. What each job runs, with what, and what write hands on.
  for (const name of ["write", "push"]) {
    if (!stepsHold(stepsOf(name), name, ["id", "run", "env"])) {
      found.push(`6: ${name} runs other than it should, with another environment, or in another order`)
    }
  }
  if (!same(jobs.write?.outputs, writeOutputs)) {
    found.push("6: write hands on other than the commit it examined, the version and the SHA-256")
  }
  if (stringsOf(stepsOf("push")[0]).some((string) => /\bneeds\b/u.test(string))) {
    found.push("4: push's checkout names something of write's")
  }
  if (stringsOf(jobs.push).some((string) => /\bpnpm\b|install-node/u.test(string))) {
    found.push("6: push installs something")
  }

  // 7. One run of a branch at a time, each to its end.
  if (
    !same(workflow.concurrency, {
      "group": "release-pr-${{ github.ref }}",
      "cancel-in-progress": false,
      "queue": "max"
    })
  ) {
    found.push("7: runs of a branch do not go one at a time, each to its end, none replacing another")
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
  ["2", "permissions: {}\n", "permissions:\n  contents: write\n"],
  ["2", "    permissions:\n      contents: read\n", "    permissions:\n      contents: write\n"],
  ["2", "    permissions:\n      contents: read\n", "    permissions:\n      contents: read\n      actions: write\n"],
  ["2", "      pull-requests: write\n", "      pull-requests: write\n      actions: write\n"],
  ["2", "    needs: write\n", ""],
  ["2", "\njobs:\n", "\njobs:\n  other:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: echo\n"],
  [
    "3",
    "    runs-on: ubuntu-24.04\n    # The install",
    "    runs-on: [self-hosted, linux, x64, xrio-bench]\n    # The install"
  ],
  ["3", "    timeout-minutes: 10\n", "    timeout-minutes: 30\n"],
  ["3", "    timeout-minutes: 15\n", "    timeout-minutes: 15\n    environment: release\n"],
  ["3", "    needs: write\n", "    needs: write\n    if: always()\n"],
  ["3", "      - name: Write the release\n", "      - name: Write the release\n        continue-on-error: true\n"],
  [
    "3",
    "      - name: Push the release and keep its pull request\n",
    "      - name: Push the release and keep its pull request\n        if: false\n"
  ],
  ["3", "        if: needs.write.outputs.version != 'none'\n        env:", "        env:"],
  ["3", "\njobs:\n", "\nenv:\n  BASH_ENV: /dev/null\n\njobs:\n"],
  ["4", "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1", "actions/checkout@v7"],
  ["4", "          fetch-depth: 0\n", ""],
  ["4", "          persist-credentials: false\n", "          persist-credentials: true\n"],
  ["4", "          ref: ${{ github.ref }}\n", "          ref: ${{ github.sha }}\n"],
  [
    "4",
    "          ref: ${{ github.ref }}\n          fetch-depth: 0\n          persist-credentials: false\n      - name: Download",
    "          ref: ${{ needs.write.outputs.from }}\n          fetch-depth: 0\n          persist-credentials: false\n      - name: Download"
  ],
  [
    "4",
    "          fetch-depth: 0\n          persist-credentials: false\n      - name: Download",
    "          persist-credentials: false\n      - name: Download"
  ],
  ["6", "    outputs:\n", "    outputs:\n      head: ${{ github.sha }}\n"],
  ["6", "      from: ${{ steps.write.outputs.from }}\n", ""],
  ["6", "          echo \"from=$(git rev-parse HEAD)\" >>\"$GITHUB_OUTPUT\"\n", ""],
  ["6", "          release=$FROM\n", "          release=HEAD\n"],
  ["6", "          FROM: ${{ needs.write.outputs.from }}\n", ""],
  ["6", "            git rev-parse --verify --quiet \"$release\" >/dev/null || exit 0\n", ""],
  ["4", "          retention-days: 1\n", "          retention-days: 90\n"],
  ["4", "          overwrite: true\n", ""],
  [
    "4",
    "      - name: Write the release\n",
    "      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020\n      - name: Write the release\n"
  ],
  ["5", "          SHA256: ${{ needs.write.outputs.sha256 }}\n", "          SHA256: ${{ secrets.SHA256 }}\n"],
  [
    "5",
    "      - name: Write the release\n",
    "      - name: Write the release\n        env:\n          GITHUB_TOKEN: ${{ github.token }}\n"
  ],
  [
    "5",
    "          persist-credentials: false\n",
    "          persist-credentials: false\n          token: ${{ github.token }}\n"
  ],
  ["6", "          git branch -f main HEAD\n", ""],
  ["6", "          git checkout -q --detach\n", ""],
  ["6", "${{ github.event_name == 'push' || inputs.open }}", "true"],
  ["6", "${{ github.event_name == 'push' || inputs.open }}", "${{ github.ref == 'refs/heads/main' || inputs.open }}"],
  ["6", "            release=refs/xrio/release\n", ""],
  [
    "6",
    "        run: bash infra/release/release-bundle.sh take",
    "        run: true || bash infra/release/release-bundle.sh take"
  ],
  [
    "6",
    "      - name: Download the release's bundle\n",
    "      - run: pnpm install --frozen-lockfile\n      - name: Download the release's bundle\n"
  ],
  ["6", "      sha256: ${{ steps.write.outputs.sha256 }}\n", ""],
  ["7", "  cancel-in-progress: false", "  cancel-in-progress: true"],
  ["7", "  queue: max\n", ""],
  ["7", "  queue: max\n", "  queue: single\n"],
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
