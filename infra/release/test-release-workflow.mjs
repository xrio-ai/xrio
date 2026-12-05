// SPDX-License-Identifier: AGPL-3.0-only
// Holds release.yml to the rules its header gives:
// 1. it starts on a push of a tag of the two forms alone, browser-<version>
//    and browser-<version>-<n>, so that no pull request, a fork's among
//    them, no other event and no other tag starts the self-hosted job: its
//    patterns, read as GitHub reads them, take every tag of those forms
//    below and none of the others;
// 2. the workflow gives no permission, and each job names its own: files
//    writes contents alone, to make the draft and upload to it; attest holds
//    id-token and attestations alone, and no other job holds either;
// 3. attest runs only when the repository is public, after files, and runs
//    nothing of the repository's: no checkout, and no step but the one that
//    writes SHA256SUMS from files' output and the attesting action; while
//    the repository is private, files says why no attestation is made;
// 4. every action is pinned by its commit;
// 5. no secret reaches any step, the signing key's among them: the release
//    list is uploaded unsigned, and no run signs it before the first public
//    release; and of the steps that name the job's token, the two that call
//    GitHub's API alone do, as GITHUB_TOKEN in their env, never in a
//    command's text or the workflow's or a job's env. The actions get it
//    through their own inputs, which default to it: no test of this file can
//    see that, and actions/checkout's persist-credentials: false keeps it out
//    of Git's settings;
// 6. the list is written by write-release-list.ts, and uploaded as the
//    list's unsigned text with the files release-files.sh gathers, the
//    location database's credit among them, by a step that gives the upload
//    the run's commit and the release the list was written on;
// 7. one release run at a time, whatever its tag, and none in progress
//    cancelled. GitHub keeps one run waiting in a group: a newer one replaces
//    it, which then made no draft, so its tag is pushed again.
// Each rule fails here when an edit below breaks it.
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { parse } from "yaml"

const path = fileURLToPath(new URL("../../.github/workflows/release.yml", import.meta.url))
const source = readFileSync(path, "utf8")
const isPublic = "github.event.repository.visibility == 'public'"
const isPrivate = "github.event.repository.visibility != 'public'"

// A tag filter pattern as GitHub reads one, matched against the whole tag,
// for the part of its syntax the workflow uses: a class in brackets, + for
// one or more of what goes before, and literal characters. Any other
// special character throws, so that a pattern this cannot read fails.
const tagPattern = (pattern) => {
  let expression = ""
  for (let i = 0; i < pattern.length; i++) {
    const character = pattern[i]
    if (character === "[") {
      const end = pattern.indexOf("]", i)
      if (end === -1) throw new Error(`an unclosed class in ${pattern}`)
      expression += pattern.slice(i, end + 1)
      i = end
    } else if (character === "+") {
      expression += "+"
    } else if ("*?!".includes(character)) {
      throw new Error(`${pattern} holds ${character}, which this test does not read`)
    } else {
      expression += character.replace(/[.\\^$|(){}]/u, "\\$&")
    }
  }
  return new RegExp(`^${expression}$`, "u")
}
const tagsTaken = ["browser-150.0.7800.12", "browser-1.2.3.4-2", "browser-150.0.7800.12-10"]
const tagsLeft = [
  "browser-150.0.7800.12-typo",
  "browser-150.0.7800",
  "browser-150.0.7800.12.1",
  "browser-150a0.7800.12",
  "browser-",
  "browser-x",
  "v150.0.7800.12",
  "browser-150.0.7800.12-"
]

const problems = (text) => {
  const found = []
  const workflow = parse(text)
  const jobs = workflow.jobs ?? {}

  // 1. The tag push alone.
  const on = workflow.on ?? {}
  const events = Object.keys(on)
  if (events.length !== 1 || events[0] !== "push") {
    found.push(`1: it starts on ${events.join(", ")}, not a tag's push alone`)
  }
  const push = on.push ?? {}
  if (Object.keys(push).join() !== "tags" || !Array.isArray(push.tags)) {
    found.push("1: its push is not of tags alone")
  } else {
    try {
      const patterns = push.tags.map((pattern) => tagPattern(String(pattern)))
      const taken = (tag) => patterns.some((pattern) => pattern.test(tag))
      for (const tag of tagsTaken) if (!taken(tag)) found.push(`1: the tag ${tag} does not start it`)
      for (const tag of tagsLeft) if (taken(tag)) found.push(`1: the tag ${tag} starts it`)
    } catch (error) {
      found.push(`1: ${error instanceof Error ? error.message : "a pattern cannot be read"}`)
    }
  }

  // 7. One run at a time.
  const concurrency = workflow.concurrency ?? {}
  if (concurrency.group !== "release" || concurrency["cancel-in-progress"] !== false) {
    found.push("7: release runs are not one at a time, whatever their tag, with none in progress cancelled")
  }

  // 2. Permissions.
  if (JSON.stringify(workflow.permissions) !== "{}") found.push("2: the workflow gives a permission")
  const permissions = (name) => JSON.stringify(jobs[name]?.permissions ?? null)
  if (permissions("files") !== JSON.stringify({ "contents": "write" })) found.push("2: files holds other permissions")
  if (permissions("attest") !== JSON.stringify({ "id-token": "write", "attestations": "write" })) {
    found.push("2: attest holds other permissions")
  }
  for (const [name, job] of Object.entries(jobs)) {
    if (name === "attest") continue
    const held = job.permissions ?? {}
    if ("id-token" in held || "attestations" in held) found.push(`2: ${name} holds id-token or attestations`)
  }

  // 3. Attest's condition, and what it runs.
  const attest = jobs.attest ?? {}
  if (attest.if !== isPublic) found.push("3: attest runs other than when the repository is public")
  if (attest.needs !== "files") found.push("3: attest does not wait for files")
  const attestSteps = attest.steps ?? []
  const attestUses = attestSteps.filter((step) => step.uses).map((step) => step.uses.split("@")[0])
  if (JSON.stringify(attestUses) !== JSON.stringify(["actions/attest"])) found.push("3: attest uses another action")
  const attestRuns = attestSteps.filter((step) => step.run)
  if (
    attestSteps.length !== 2 || attestRuns.length !== 1
    || attestRuns[0].run.trim() !== "printf '%s\\n' \"$SUMS\" >\"$RUNNER_TEMP/SHA256SUMS\""
  ) {
    found.push("3: attest runs more than writing SHA256SUMS and the attestation")
  }
  const said = (jobs.files?.steps ?? []).filter((step) =>
    step.if === isPrivate && /no attestation/iu.test(step.run ?? "")
  )
  if (said.length !== 1) found.push("3: a private run does not say why no attestation is made")

  // 4. Every action pinned by its commit.
  for (const [name, job] of Object.entries(jobs)) {
    for (const step of job.steps ?? []) {
      if (step.uses && !/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/u.test(step.uses)) found.push(`4: ${name} uses ${step.uses}`)
    }
  }

  // 5. No secret; the token in two steps' env alone.
  if (/secrets\./u.test(text) || /SIGNING_KEY/u.test(text)) found.push("5: a secret is named")
  const tokenSteps = []
  for (const [name, job] of Object.entries(jobs)) {
    if (JSON.stringify(job.env ?? {}).includes("github.token")) found.push(`5: ${name} gives the token to every step`)
    for (const step of job.steps ?? []) {
      const env = step.env ?? {}
      if (JSON.stringify(step.with ?? {}).includes("github.token") || (step.run ?? "").includes("github.token")) {
        found.push(`5: a step of ${name} names the token outside its env`)
      }
      for (const [key, value] of Object.entries(env)) {
        if (String(value).includes("github.token") && key !== "GITHUB_TOKEN") found.push(`5: the token is in ${key}`)
      }
      if (env.GITHUB_TOKEN !== undefined) tokenSteps.push(step.run ?? "")
    }
  }
  if (JSON.stringify(workflow.env ?? {}).includes("github.token")) {
    found.push("5: the workflow gives the token to every step")
  }
  const callers = tokenSteps.map((run) => run.match(/infra\/release\/(earlier-list|upload-draft)\.sh/u)?.[1] ?? run)
  if (
    JSON.stringify(callers.toSorted((a, b) => a.localeCompare(b))) !== JSON.stringify(["earlier-list", "upload-draft"])
  ) {
    found.push(`5: the token reaches other steps than the two that call GitHub's API: ${callers.join(" | ")}`)
  }

  // 6. What is uploaded.
  const runs = (jobs.files?.steps ?? []).map((step) => step.run ?? "").join("\n")
  if (!runs.includes("infra/release/release-files.sh")) found.push("6: the files are not gathered by release-files.sh")
  if (!runs.includes("packages/engine/scripts/write-release-list.ts")) {
    found.push("6: the list is not written by its tool")
  }
  if (!runs.includes("--out \"$RUNNER_TEMP/release/release-list.unsigned.json\"")) {
    found.push("6: the list is not written among the release's files as its unsigned text")
  }
  const upload = (jobs.files?.steps ?? []).filter((step) => (step.run ?? "").includes("infra/release/upload-draft.sh"))
  if (upload.length !== 1 || !upload[0].run.trim().endsWith(" \"$RUNNER_TEMP/release\"/*")) {
    found.push("6: not every gathered file is uploaded")
  }
  if (upload.length !== 1 || !upload[0].run.includes("\"$TAG\" \"$GITHUB_SHA\" \"$(<\"$RUNNER_TEMP/earlier\")\"")) {
    found.push("6: the upload is not given the run's commit and the release the list was written on")
  }
  return found
}

// Each edit, as the rule it must break, the text it replaces and its
// replacement, each replacing the first place its text is found.
const attestPin = source.match(/actions\/attest@[0-9a-f]{40}/u)?.[0] ?? "actions/attest@"
const edits = [
  ["1", "on:\n  push:", "on:\n  pull_request:\n  push:"],
  ["1", "      - \"browser-[0-9]+.[0-9]+.[0-9]+.[0-9]+\"\n", "      - \"browser-*\"\n"],
  [
    "1",
    "      - \"browser-[0-9]+.[0-9]+.[0-9]+.[0-9]+-[0-9]+\"",
    "      - \"browser-[0-9]+.[0-9]+.[0-9]+.[0-9]+-[0-9a-z]+\""
  ],
  ["1", "      - \"browser-[0-9]+.[0-9]+.[0-9]+.[0-9]+-[0-9]+\"", "      - \"browser-[0-9]+.[0-9]+.[0-9]+.[0-9]+-\""],
  ["1", "      - \"browser-[0-9]+.[0-9]+.[0-9]+.[0-9]+\"\n", "      - \"browser-[0-9]+.[0-9]+.[0-9]+\"\n"],
  ["7", "  group: release\n", "  group: release-${{ github.ref }}\n"],
  ["7", "  cancel-in-progress: false", "  cancel-in-progress: true"],
  ["1", "    tags:", "    branches: [main]\n    tags:"],
  ["2", "permissions: {}", "permissions:\n  contents: read"],
  ["2", "      contents: write\n", "      contents: write\n      packages: write\n"],
  ["2", "      contents: write\n", "      contents: write\n      id-token: write\n"],
  ["2", "      attestations: write\n", "      attestations: write\n      contents: write\n"],
  ["3", `    if: ${isPublic}`, "    if: always()"],
  ["3", "    needs: files\n", ""],
  [
    "3",
    "      - name: Write SHA256SUMS",
    "      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1\n      - name: Write SHA256SUMS"
  ],
  ["3", ">\"$RUNNER_TEMP/SHA256SUMS\"", ">\"$RUNNER_TEMP/SHA256SUMS\" && bash infra/x.sh"],
  ["3", `        if: ${isPrivate}\n`, ""],
  ["4", attestPin, "actions/attest@v4"],
  [
    "5",
    "          SUMS: ${{ needs.files.outputs.sums }}",
    "          SUMS: ${{ needs.files.outputs.sums }}\n          KEY: ${{ secrets.RELEASE_LIST_SIGNING_KEY }}"
  ],
  [
    "5",
    "      - run: pnpm install --frozen-lockfile",
    "      - run: pnpm install --frozen-lockfile\n        env:\n          GITHUB_TOKEN: ${{ github.token }}"
  ],
  ["5", "  files:\n", "  files:\n    env:\n      GITHUB_TOKEN: ${{ github.token }}\n"],
  ["5", "bash infra/release/upload-draft.sh", "GITHUB_TOKEN=${{ github.token }} bash infra/release/upload-draft.sh"],
  ["6", "release-list.unsigned.json", "list.json"],
  ["6", "\"$RUNNER_TEMP/release\"/*", "\"$RUNNER_TEMP/release\"/*.tar.xz"],
  ["6", "\"$TAG\" \"$GITHUB_SHA\"", "\"$TAG\" \"$(git rev-parse HEAD)\""],
  ["6", "\"$(<\"$RUNNER_TEMP/earlier\")\" \\", "\"\" \\"]
]

const failures = problems(source).map((problem) => `release.yml: ${problem}`)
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
  `release.yml holds its seven rules, and each of ${edits.length} edits breaks the one it is written to\n`
)
