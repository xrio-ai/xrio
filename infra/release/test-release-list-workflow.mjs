// SPDX-License-Identifier: AGPL-3.0-only
// Holds release-list.yml to the rules its header gives:
// 1. it starts when a release is published alone: no push, no pull request,
//    a fork's among them, and no other event or kind of release event;
// 2. the workflow gives no permission, and each job names its own: check
//    reads contents and actions alone; write writes contents alone; there
//    is no other job;
// 3. check runs only while the repository is public, for a browser tag's
//    release, and write only after check has passed and found its release
//    the newest, with no other condition that could run it otherwise;
// 4. every action is pinned by its commit;
// 5. no step, job or the workflow names a secret; of the steps that name
//    the job's token, the two that call GitHub's API alone do, as
//    GITHUB_TOKEN in their env, never in a command's text or the workflow's
//    or a job's env;
// 6. check runs on a runner GitHub hosts, uses no action but checkout, of
//    the commit the tag named when the release was published, keeping the
//    token out of Git's settings, and runs nothing but install-node.sh, the
//    packages' install and check-published-list.sh, given the id and the tag
//    of the release whose publishing started the run and that commit, and
//    giving the script's seven lines as its outputs, in their order:
//    outcome, sha256, branch, release, tag, commit and assets;
// 7. each release's runs in a group of their own, by the release's id, one
//    at a time, and none in progress cancelled;
// 8. write runs on a runner GitHub hosts, uses no action but checkout, of
//    infra/release alone, and runs nothing but write-list-branch.sh, given
//    six of check's outputs, all but outcome, each where the script takes
//    it; and no job or step goes on past its own failure (continue-on-error).
// Each rule fails here when an edit below breaks it.
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { parse } from "yaml"

const path = fileURLToPath(new URL("../../.github/workflows/release-list.yml", import.meta.url))
const source = readFileSync(path, "utf8")
const checkIf =
  "github.event.repository.visibility == 'public' && startsWith(github.event.release.tag_name, 'browser-')"
const outputs = ["outcome", "sha256", "branch", "release", "tag", "commit", "assets"]
const checkRun = [
  "bash infra/release/check-published-list.sh \"$GITHUB_REPOSITORY\" \"$RELEASE\" \"$TAG\" \"$GITHUB_SHA\" \\",
  "  \"$RUNNER_TEMP/published\" >\"$RUNNER_TEMP/checked\"",
  `paste -d = <(printf '%s\\n' ${outputs.join(" ")}) "$RUNNER_TEMP/checked" \\`,
  "  >>\"$GITHUB_OUTPUT\""
].join("\n")
const checkEnv = {
  GITHUB_TOKEN: "${{ github.token }}",
  RELEASE: "${{ github.event.release.id }}",
  TAG: "${{ github.event.release.tag_name }}"
}
const writeIf = "needs.check.outputs.outcome == 'write'"
const writeRun = [
  "bash infra/release/write-list-branch.sh \"$GITHUB_REPOSITORY\" \"$RELEASE\" \"$TAG\" \"$COMMIT\" \"$SHA256\" \"$ASSETS\" \\",
  "  \"$BRANCH\""
].join("\n")
const group = "release-list-${{ github.event.release.id }}"
const token = "${{ github.token }}"

// Every key and string of a parsed YAML <value>, as YAML reads them, quotes and escapes undone.
const stringsOf = (value) => {
  if (typeof value === "string") return [value]
  if (Array.isArray(value)) return value.flatMap(stringsOf)
  if (value !== null && typeof value === "object") {
    return Object.entries(value).flatMap(([key, inner]) => [key, ...stringsOf(inner)])
  }
  return []
}
// Whether <read> names the secrets context, in any letter case, as secrets.<name>, secrets[...] or toJSON(secrets).
const namesSecrets = (read) => /\bsecrets\b/iu.test(read)
// Whether <job> runs on a runner GitHub hosts, used for one job and discarded.
const hosted = (job) => typeof job?.["runs-on"] === "string" && /^ubuntu-[0-9.]+$/u.test(job["runs-on"])
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

const problems = (text) => {
  const found = []
  const workflow = parse(text)
  const jobs = workflow.jobs ?? {}
  const check = jobs.check ?? {}
  const write = jobs.write ?? {}

  // 1. A release published alone.
  if (!same(workflow.on, { release: { types: ["published"] } })) {
    found.push("1: it starts on another event than a release published")
  }

  // 2. Permissions.
  if (!same(workflow.permissions, {})) found.push("2: the workflow gives a permission")
  if (!same(Object.keys(jobs), ["check", "write"])) found.push("2: it has other jobs than check and write")
  if (!same(check.permissions, { contents: "read", actions: "read" })) found.push("2: check holds other permissions")
  if (!same(write.permissions, { contents: "write" })) found.push("2: write holds other permissions")

  // 3. When each job runs.
  if (check.if !== checkIf) {
    found.push("3: check runs other than for a browser tag's release while the repository is public")
  }
  if (write.needs !== "check" || write.if !== writeIf) {
    found.push("3: write runs other than after check has passed and found its release the newest")
  }

  // 4. Every action pinned by its commit.
  for (const [name, job] of Object.entries(jobs)) {
    for (const step of job.steps ?? []) {
      if (step.uses && !/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/u.test(step.uses)) found.push(`4: ${name} uses ${step.uses}`)
    }
  }

  // 5. No secret; the token in two steps' env alone.
  if (namesSecrets(text) || namesSecrets(stringsOf(workflow).join("\n"))) found.push("5: a secret is named")
  if (JSON.stringify(workflow.env ?? {}).includes("github.token")) {
    found.push("5: the workflow gives the token to every step")
  }
  const tokenSteps = []
  for (const [name, job] of Object.entries(jobs)) {
    if (JSON.stringify(job.env ?? {}).includes("github.token")) found.push(`5: ${name} gives the token to every step`)
    for (const step of job.steps ?? []) {
      const env = step.env ?? {}
      if (JSON.stringify(step.with ?? {}).includes("github.token") || (step.run ?? "").includes("github.token")) {
        found.push(`5: a step of ${name} names the token outside its env`)
      }
      for (const [key, value] of Object.entries(env)) {
        if (String(value).includes("github.token") && (key !== "GITHUB_TOKEN" || value !== token)) {
          found.push(`5: the token is in ${key} of a step of ${name}`)
        }
      }
      if (env.GITHUB_TOKEN !== undefined) tokenSteps.push(step.run?.trim() ?? "")
    }
  }
  if (!same(tokenSteps, [checkRun, writeRun])) {
    found.push(`5: the token reaches other steps than the two that call GitHub's API: ${tokenSteps.join(" | ")}`)
  }

  // 6. Where check runs, and what it checks out and runs.
  const checkSteps = check.steps ?? []
  if (!hosted(check)) found.push("6: check runs on another runner than one GitHub hosts")
  const checkUses = checkSteps.filter((step) => step.uses).map((step) => step.uses.split("@")[0])
  if (!same(checkUses, ["actions/checkout"])) found.push(`6: check uses other actions than checkout: ${checkUses}`)
  const checkRuns = checkSteps.filter((step) => step.run !== undefined).map((step) => step.run.trim())
  if (!same(checkRuns, ["bash infra/release/install-node.sh", "pnpm install --frozen-lockfile", checkRun])) {
    found.push("6: check runs more than the install of Node, the packages' install and check-published-list.sh")
  }
  const checkCheckout = checkSteps.find((step) => step.uses?.startsWith("actions/checkout@"))?.with ?? {}
  if (!same(checkCheckout, { "ref": "${{ github.sha }}", "persist-credentials": false })) {
    found.push("6: check checks out another commit than the tag's, or keeps the token in Git's settings")
  }
  const checkStep = checkSteps.find((step) => step.id === "check") ?? {}
  if (checkStep.run?.trim() !== checkRun || !same(checkStep.env, checkEnv)) {
    found.push("6: check does not run check-published-list.sh, giving its lines as its outputs in their order")
  }
  if (!same(check.outputs, Object.fromEntries(outputs.map((name) => [name, `\${{ steps.check.outputs.${name} }}`])))) {
    found.push("6: check does not give the script's seven lines as its outputs")
  }

  // 7. One run of a release at a time, in the release's own group.
  if (!same(workflow.concurrency, { "group": group, "cancel-in-progress": false })) {
    found.push("7: a release's runs are not one at a time in a group of its own, with none in progress cancelled")
  }

  // 8. The job that writes, and every failure stopping the run.
  const writeSteps = write.steps ?? []
  if (!hosted(write)) found.push("8: write runs on another runner than one GitHub hosts")
  const writeUses = writeSteps.filter((step) => step.uses).map((step) => step.uses.split("@")[0])
  if (!same(writeUses, ["actions/checkout"])) found.push(`8: write uses other actions than checkout: ${writeUses}`)
  const writeCheckout = writeSteps.find((step) => step.uses?.startsWith("actions/checkout@"))?.with ?? {}
  if (
    !same(writeCheckout, {
      "ref": "${{ github.sha }}",
      "persist-credentials": false,
      "sparse-checkout": "infra/release"
    })
  ) {
    found.push("8: write checks out more than infra/release, or keeps the token in Git's settings")
  }
  const writeRuns = writeSteps.filter((step) => step.run !== undefined)
  if (
    writeRuns.length !== 1 || writeRuns[0].run.trim() !== writeRun
    || !same(writeRuns[0].env, {
      GITHUB_TOKEN: token,
      RELEASE: "${{ needs.check.outputs.release }}",
      TAG: "${{ needs.check.outputs.tag }}",
      COMMIT: "${{ needs.check.outputs.commit }}",
      SHA256: "${{ needs.check.outputs.sha256 }}",
      ASSETS: "${{ needs.check.outputs.assets }}",
      BRANCH: "${{ needs.check.outputs.branch }}"
    })
  ) {
    found.push("8: write runs more than write-list-branch.sh, or gives it other than what check gave")
  }
  for (const [name, job] of Object.entries(jobs)) {
    if ("continue-on-error" in job || (job.steps ?? []).some((step) => "continue-on-error" in step)) {
      found.push(`8: ${name} goes on past a failure`)
    }
  }
  return found
}

// Each edit, as the rule it must break, the text it replaces and its
// replacement, each replacing the first place its text is found.
const edits = [
  ["1", "on:\n  release:", "on:\n  pull_request:\n  release:"],
  ["1", "    types: [published]", "    types: [published, created]"],
  ["1", "on:\n  release:\n    types: [published]", "on:\n  release:"],
  ["2", "permissions: {}", "permissions:\n  contents: read"],
  ["2", "      contents: read\n", "      contents: write\n"],
  ["2", "      actions: read\n", "      actions: read\n      id-token: write\n"],
  ["2", "      # To write the branch.\n      contents: write", "      contents: write\n      pull-requests: write"],
  ["2", "\n  write:\n", "\n  other:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: echo\n  write:\n"],
  ["3", "    if: github.event.repository.visibility == 'public' && ", "    if: "],
  ["3", " && startsWith(github.event.release.tag_name, 'browser-')", ""],
  ["3", "    needs: check\n", ""],
  ["3", "    if: needs.check.outputs.outcome == 'write'\n", "    if: always()\n"],
  ["3", "    if: needs.check.outputs.outcome == 'write'\n", ""],
  ["3", "needs.check.outputs.outcome == 'write'", "needs.check.outputs.outcome != 'newer'"],
  ["4", "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1", "actions/checkout@v7"],
  [
    "5",
    "          COMMIT: ${{ needs.check.outputs.commit }}\n",
    "          COMMIT: ${{ needs.check.outputs.commit }}\n          KEY: ${{ secrets.RELEASE_LIST_SIGNING_KEY }}\n"
  ],
  ["5", "          SHA256: ${{ needs.check.outputs.sha256 }}", "          SHA256: \"${{ toJSON(\\x73ecrets) }}\""],
  [
    "5",
    "      - run: pnpm install --frozen-lockfile",
    "      - run: pnpm install --frozen-lockfile\n        env:\n          GITHUB_TOKEN: ${{ github.token }}"
  ],
  ["5", "  write:\n", "  write:\n    env:\n      GITHUB_TOKEN: ${{ github.token }}\n"],
  ["5", "\njobs:\n", "\nenv:\n  GITHUB_TOKEN: ${{ github.token }}\n\njobs:\n"],
  [
    "5",
    "          bash infra/release/write-list-branch.sh",
    "          GITHUB_TOKEN=${{ github.token }} bash infra/release/write-list-branch.sh"
  ],
  [
    "5",
    "          BRANCH: ${{ needs.check.outputs.branch }}\n        run: |",
    "          BRANCH: ${{ needs.check.outputs.branch }}\n          TOKEN: ${{ github.token }}\n        run: |"
  ],
  [
    "6",
    "          ref: ${{ github.sha }}\n          persist-credentials: false\n      - name: Install",
    "          persist-credentials: false\n      - name: Install"
  ],
  [
    "6",
    "          persist-credentials: false\n      - name: Install",
    "          persist-credentials: true\n      - name: Install"
  ],
  ["6", "\"$RUNNER_TEMP/published\" >", "\"$RUNNER_TEMP\" >"],
  ["6", "\"$TAG\" \"$GITHUB_SHA\"", "\"$TAG\" \"$RELEASE\""],
  ["6", "          RELEASE: ${{ github.event.release.id }}", "          RELEASE: ${{ github.event.release.tag_name }}"],
  [
    "6",
    "    runs-on: ubuntu-24.04\n    timeout-minutes: 15",
    "    runs-on: [self-hosted, linux, x64, xrio-bench]\n    timeout-minutes: 15"
  ],
  [
    "6",
    "      - name: Install Node and pnpm\n        run: bash infra/release/install-node.sh",
    "      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020"
  ],
  [
    "6",
    "      - run: pnpm install --frozen-lockfile",
    "      - run: pnpm install --frozen-lockfile\n      - run: bash x.sh"
  ],
  [
    "6",
    "          TAG: ${{ github.event.release.tag_name }}\n        run: |\n          bash infra/release/check",
    "          TAG: browser-1.2.3.4\n        run: |\n          bash infra/release/check"
  ],
  ["6", "      sha256: ${{ steps.check.outputs.sha256 }}\n", ""],
  ["6", "      outcome: ${{ steps.check.outputs.outcome }}\n", ""],
  ["6", "outcome sha256 branch", "sha256 outcome branch"],
  ["6", "sha256 branch release tag commit assets", "branch sha256 release tag commit assets"],
  ["6", "      assets: ${{ steps.check.outputs.assets }}\n", ""],
  ["7", "  group: release-list-${{ github.event.release.id }}", "  group: release-list-browser"],
  ["7", "  group: release-list-${{ github.event.release.id }}", "  group: release-list-${{ github.run_id }}"],
  ["7", "  cancel-in-progress: false", "  cancel-in-progress: true"],
  [
    "8",
    "    runs-on: ubuntu-24.04\n    timeout-minutes: 10",
    "    runs-on: [self-hosted, linux, x64, xrio-bench]\n    timeout-minutes: 10"
  ],
  [
    "8",
    "          TAG: ${{ needs.check.outputs.tag }}\n",
    "          TAG: ${{ github.event.release.tag_name }}\n"
  ],
  ["8", "          sparse-checkout: infra/release\n", ""],
  [
    "8",
    "      - name: Write the list to the release-list branch",
    "      - run: pnpm install --frozen-lockfile\n      - name: Write the list to the release-list branch"
  ],
  [
    "8",
    "      - name: Write the list to the release-list branch",
    "      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020\n      - name: Write the list to the release-list branch"
  ],
  ["8", "\"$ASSETS\" \\\n            \"$BRANCH\"", "\"$ASSETS\" \\\n            none"],
  ["8", "\"$TAG\" \"$COMMIT\"", "\"$TAG\" \"$GITHUB_SHA\""],
  ["8", "          ASSETS: ${{ needs.check.outputs.assets }}", "          ASSETS: ${{ needs.check.outputs.sha256 }}"],
  ["8", "          BRANCH: ${{ needs.check.outputs.branch }}", "          BRANCH: ${{ needs.check.outputs.sha256 }}"],
  ["8", "  write:\n", "  write:\n    continue-on-error: true\n"],
  ["8", "        id: check\n", "        id: check\n        continue-on-error: true\n"]
]

const failures = problems(source).map((problem) => `release-list.yml: ${problem}`)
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
  `release-list.yml holds its eight rules, and each of ${edits.length} edits breaks the one it is written to\n`
)
