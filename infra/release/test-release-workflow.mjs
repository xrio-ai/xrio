// SPDX-License-Identifier: AGPL-3.0-only
// Holds release.yml to the rules its header gives:
// 1. it starts on a push of a tag of the two forms alone, browser-<version>
//    and browser-<version>-<n>, so that no pull request, a fork's among
//    them, no other event and no other tag starts the self-hosted job: its
//    patterns, read as GitHub reads them, take every tag of those forms
//    below and none of the others;
// 2. the workflow gives no permission, and each job names its own: files
//    writes contents alone, to make the draft and upload to it; attest holds
//    id-token and attestations alone, and no other job holds either; sign
//    reads contents alone; upload-list writes contents alone;
// 3. attest runs only when the repository is public, after files, and runs
//    nothing of the repository's: no checkout, and no step but the one that
//    writes SHA256SUMS from files' output and the attesting action; while
//    the repository is private, files says why no attestation is made;
// 4. every action is pinned by its commit;
// 5. one secret, the release's signing key, reaches one step: sign's step
//    that signs with it, as RELEASE_LIST_SIGNING_KEY in its env, which runs
//    sign-list.mjs alone and only while the repository is public, so that it
//    signs nothing while the repository is private, and first signs the list
//    of the first release made once it is public, while that release is
//    still a draft; no other step, job
//    or the workflow names a secret; and of the steps that name the job's
//    token, the three that call GitHub's API alone do, as GITHUB_TOKEN in
//    their env, never in a command's text or the workflow's or a job's env.
//    The actions get it through their own inputs, which default to it: no
//    test of this file can see that, and actions/checkout's
//    persist-credentials: false keeps it out of Git's settings;
// 6. the list is written by write-release-list.ts, and uploaded as the
//    list's unsigned text with the files release-files.sh gathers, the
//    location database's credit among them, by a step that gives the upload
//    the run's commit and the release the list was written on;
// 7. one release run at a time, whatever its tag, and none in progress
//    cancelled. GitHub keeps one run waiting in a group: a newer one replaces
//    it, which then made no draft, so its tag is pushed again;
// 8. sign runs after files on a runner GitHub hosts, uses no action but
//    checkout, of sign-list.mjs alone, and the two that move artifacts, and
//    signs only once the list's text checks against the SHA-256 files gave:
//    with the release's key while the repository is public, and otherwise
//    with a throwaway key, by one step each, so that a run signs once; and no
//    job or step of the workflow goes on past its own failure
//    (continue-on-error), so that a failed check stops the run;
// 9. the list's text goes from files to sign as the artifact
//    release-list-text, with its SHA-256 as files' output list, and the
//    signed list from sign to upload-list as release-list-signed; upload-list
//    runs after both on a runner GitHub hosts and gives the signed list
//    through upload-signed-list.sh, with that SHA-256, to the draft files
//    made, named by the id upload-draft.sh printed, files' output draft;
// 10. no other workflow of the repository names the signing key, passes
//    every secret to a workflow it calls (secrets: inherit), or reads every
//    secret at once (toJSON(secrets)), each in any letter case, in its text
//    or as YAML reads it, quotes and escapes undone, so that release.yml's
//    one step stays the only place a run reaches the key. It guards against
//    a slip: anyone who can write a workflow can still name the secret, as
//    by an expression that builds its name.
// Rules 1 to 9 each fail here when an edit below breaks them, and rule 10
// when a slip below is written into a workflow.
import { readdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { parse } from "yaml"

const path = fileURLToPath(new URL("../../.github/workflows/release.yml", import.meta.url))
const source = readFileSync(path, "utf8")
const isPublic = "github.event.repository.visibility == 'public'"
const isPrivate = "github.event.repository.visibility != 'public'"
// What sign runs: the check of the list's text, and its two ways to sign.
const checkRun = [
  "[[ $SHA256 =~ ^[0-9a-f]{64}$ ]] || {",
  "  echo \"::error::The files job gave no SHA-256 of the list's text.\"",
  "  exit 1",
  "}",
  "echo \"$SHA256  $RUNNER_TEMP/text/release-list.unsigned.json\" | sha256sum --check --strict"
].join("\n")
const signRun =
  "node infra/release/sign-list.mjs \"$RUNNER_TEMP/text/release-list.unsigned.json\" \"$RUNNER_TEMP/release-list.json\""
const throwawayRun =
  "node infra/release/sign-list.mjs --throwaway \"$RUNNER_TEMP/text/release-list.unsigned.json\" \"$RUNNER_TEMP/release-list.json\""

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

// Every key and string of a parsed YAML <value>, as YAML reads them, quotes and escapes undone.
const stringsOf = (value) => {
  if (typeof value === "string") return [value]
  if (Array.isArray(value)) return value.flatMap(stringsOf)
  if (value !== null && typeof value === "object") {
    return Object.entries(value).flatMap(([key, inner]) => [key, ...stringsOf(inner)])
  }
  return []
}
// How many times <read> names the secrets context, in any letter case.
const secretsNamed = (read) => (read.match(/\bsecrets\b/giu) ?? []).length
// Whether <job> runs on a runner GitHub hosts, used for one job and discarded.
const hosted = (job) => typeof job?.["runs-on"] === "string" && /^ubuntu-[0-9.]+$/u.test(job["runs-on"])
// The steps of <job> that <action>, upload or download, the run's artifact <name>.
const artifact = (job, action, name) =>
  (job.steps ?? []).filter((step) => step.uses?.startsWith(`actions/${action}-artifact@`) && step.with?.name === name)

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
  if (permissions("sign") !== JSON.stringify({ "contents": "read" })) found.push("2: sign holds other permissions")
  if (permissions("upload-list") !== JSON.stringify({ "contents": "write" })) {
    found.push("2: upload-list holds other permissions")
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

  // 5. The signing key in one step's env alone; the token in three steps' env alone.
  const keyExpression = "${{ secrets.RELEASE_LIST_SIGNING_KEY }}"
  const keySteps = Object.entries(jobs).flatMap(([name, job]) =>
    (job.steps ?? []).filter((step) => JSON.stringify(step).includes("secrets.")).map((step) => ({ name, step }))
  )
  const keyStep = keySteps[0]?.step ?? {}
  if (
    keySteps.length !== 1 || keySteps[0].name !== "sign"
    || JSON.stringify(keyStep.env ?? {}) !== JSON.stringify({ RELEASE_LIST_SIGNING_KEY: keyExpression })
    || keyStep.if !== isPublic || (keyStep.run ?? "").trim() !== signRun
  ) {
    found.push("5: a secret reaches another step than sign's one step that signs with the release's key")
  }
  // GitHub reads a context's name in any case, and as secrets[...] or toJSON(secrets) as well as secrets.<name>.
  if (secretsNamed(text) !== 1 || secretsNamed(stringsOf(workflow).join("\n")) !== 1) {
    found.push("5: a secret is named outside that step's env")
  }
  if (JSON.stringify(workflow.env ?? {}).includes("secrets.")) {
    found.push("5: the workflow gives a secret to every step")
  }
  for (const [name, job] of Object.entries(jobs)) {
    if (JSON.stringify(job.env ?? {}).includes("secrets.")) found.push(`5: ${name} gives a secret to every step`)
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
        if (String(value).includes("github.token") && key !== "GITHUB_TOKEN") found.push(`5: the token is in ${key}`)
      }
      if (env.GITHUB_TOKEN !== undefined) tokenSteps.push(step.run ?? "")
    }
  }
  if (JSON.stringify(workflow.env ?? {}).includes("github.token")) {
    found.push("5: the workflow gives the token to every step")
  }
  const callers = tokenSteps.map((run) =>
    run.match(/infra\/release\/(earlier-list|upload-draft|upload-signed-list)\.sh/u)?.[1] ?? run
  )
  if (
    JSON.stringify(callers.toSorted((a, b) => a.localeCompare(b)))
      !== JSON.stringify(["earlier-list", "upload-draft", "upload-signed-list"])
  ) {
    found.push(`5: the token reaches other steps than the three that call GitHub's API: ${callers.join(" | ")}`)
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
  if (upload.length !== 1 || !upload[0].run.includes(" \"$RUNNER_TEMP/release\"/* >\"$RUNNER_TEMP/draft\"\n")) {
    found.push("6: not every gathered file is uploaded")
  }
  if (upload.length !== 1 || !upload[0].run.includes("\"$TAG\" \"$GITHUB_SHA\" \"$(<\"$RUNNER_TEMP/earlier\")\"")) {
    found.push("6: the upload is not given the run's commit and the release the list was written on")
  }

  // 8. The signing job.
  const sign = jobs.sign ?? {}
  const signSteps = sign.steps ?? []
  if (!hosted(sign)) found.push("8: sign runs on another runner than one GitHub hosts")
  if (sign.needs !== "files") found.push("8: sign does not wait for files")
  const signUses = signSteps.filter((step) => step.uses).map((step) => step.uses.split("@")[0])
  if (
    JSON.stringify(signUses)
      !== JSON.stringify(["actions/checkout", "actions/download-artifact", "actions/upload-artifact"])
  ) {
    found.push(`8: sign uses other actions than checkout and the artifacts': ${signUses.join(", ")}`)
  }
  const signCheckout = signSteps.find((step) => step.uses?.startsWith("actions/checkout@"))?.with ?? {}
  if (
    signCheckout["sparse-checkout"] !== "infra/release/sign-list.mjs"
    || signCheckout["sparse-checkout-cone-mode"] !== false || signCheckout["persist-credentials"] !== false
  ) {
    found.push("8: sign checks out more than sign-list.mjs, or keeps the token in Git's settings")
  }
  // What sign runs, in order: the check, then one signing step for each condition.
  const signRuns = signSteps.filter((step) => step.run !== undefined)
  if (
    JSON.stringify(signRuns.map((step) => step.run.trim())) !== JSON.stringify([checkRun, signRun, throwawayRun])
    || signRuns[0].env?.SHA256 !== "${{ needs.files.outputs.list }}" || "if" in signRuns[0]
  ) {
    found.push(
      "8: sign runs more than sign-list.mjs, or signs a text it has not checked against the SHA-256 files gave"
    )
  }
  for (const [name, job] of Object.entries(jobs)) {
    if ("continue-on-error" in job || (job.steps ?? []).some((step) => "continue-on-error" in step)) {
      found.push(`8: ${name} goes on past a failure`)
    }
  }
  const throwaway = signRuns.find((step) => step.run.trim() === throwawayRun) ?? {}
  if (throwaway.if !== isPrivate || JSON.stringify(throwaway).includes("secrets.")) {
    found.push("8: sign does not sign with a throwaway key alone while the repository is private")
  }

  // 9. The hand-off.
  const files = jobs.files ?? {}
  const fileSteps = files.steps ?? []
  const given = artifact(files, "upload", "release-list-text")
  if (
    given.length !== 1 || given[0].with.path !== "${{ runner.temp }}/release/release-list.unsigned.json"
    || files.outputs?.list !== "${{ steps.list.outputs.sha256 }}"
    || !(fileSteps.find((step) => step.id === "list")?.run ?? "").includes(
      "sha256sum \"$RUNNER_TEMP/release/release-list.unsigned.json\""
    )
  ) {
    found.push("9: files does not give the list's text and its SHA-256 to sign")
  }
  if (
    files.outputs?.draft !== "${{ steps.upload.outputs.draft }}"
    || !(fileSteps.find((step) => step.id === "upload")?.run ?? "").includes(
      "\necho \"draft=$(<\"$RUNNER_TEMP/draft\")\" >>\"$GITHUB_OUTPUT\""
    )
  ) {
    found.push("9: files does not give the id of the draft it made")
  }
  if (
    artifact(sign, "download", "release-list-text").length !== 1
    || artifact(sign, "upload", "release-list-signed").length !== 1
  ) {
    found.push("9: sign does not take the text and give the signed list as the run's artifacts")
  }
  const uploadList = jobs["upload-list"] ?? {}
  const uploadRun = (uploadList.steps ?? []).filter((step) => (step.run ?? "").includes("upload-signed-list.sh"))
  if (
    !hosted(uploadList) || JSON.stringify(uploadList.needs) !== JSON.stringify(["files", "sign"])
    || artifact(uploadList, "download", "release-list-signed").length !== 1 || uploadRun.length !== 1
    || uploadRun[0].env?.SHA256 !== "${{ needs.files.outputs.list }}"
    || uploadRun[0].env?.DRAFT !== "${{ needs.files.outputs.draft }}"
    || !uploadRun[0].run.includes("\"$TAG\" \"$GITHUB_SHA\" \"$DRAFT\" \"$SHA256\"")
  ) {
    found.push("9: upload-list does not give files' draft the signed list, checked against the SHA-256 files gave")
  }
  return found
}

// 10. What a workflow other than release.yml must not hold, each in any
// letter case, read in its text and in every key and string YAML reads in
// it, so that a quote or an escape hides nothing: the key's name, and every
// secret read at once.
const keyForms = [
  [/RELEASE_LIST_SIGNING_KEY/iu, "names the signing key"],
  [/toJSON\s*\(\s*secrets\s*\)/iu, "reads every secret with toJSON(secrets)"]
]
// Whether a job of the parsed <workflow> passes every secret on, by a key
// and a value each read in any letter case.
const inheritsSecrets = (workflow) =>
  Object.values(workflow?.jobs ?? {}).some((job) =>
    job !== null && typeof job === "object"
    && Object.entries(job).some(([key, value]) =>
      key.trim().toLowerCase() === "secrets" && typeof value === "string" && value.trim().toLowerCase() === "inherit"
    )
  )
const otherProblems = (name, text) => {
  let workflow
  try {
    workflow = parse(text)
  } catch {
    return [`10: ${name} cannot be read as YAML`]
  }
  const read = [text, ...stringsOf(workflow)].join("\n")
  const found = keyForms.flatMap(([form, what]) => form.test(read) ? [`10: ${name} ${what}`] : [])
  const inherits = /secrets\s*:\s*inherit/iu.test(text) || inheritsSecrets(workflow)
  return inherits ? [...found, `10: ${name} passes every secret on with secrets: inherit`] : found
}
const folder = dirname(path)
const others = readdirSync(folder).filter((name) => /\.ya?ml$/u.test(name) && name !== "release.yml")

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
  [
    "2",
    "      # To check out sign-list.mjs while the repository is private.\n      contents: read",
    "      contents: write"
  ],
  [
    "2",
    "      # To upload the signed list to the draft release.\n      contents: write",
    "      contents: write\n      id-token: write"
  ],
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
    "        if: github.event.repository.visibility == 'public'\n        env:\n          RELEASE_LIST_SIGNING_KEY",
    "        env:\n          RELEASE_LIST_SIGNING_KEY"
  ],
  [
    "5",
    "      - name: Sign the list with a throwaway key, in a rehearsal\n",
    "      - name: Sign the list with a throwaway key, in a rehearsal\n        env:\n          RELEASE_LIST_SIGNING_KEY: ${{ secrets.RELEASE_LIST_SIGNING_KEY }}\n"
  ],
  [
    "5",
    "          TAG: ${{ github.ref_name }}\n        run: |\n          bash infra/release/upload-signed-list.sh",
    "          TAG: ${{ github.ref_name }}\n          KEY: ${{ secrets.RELEASE_LIST_SIGNING_KEY }}\n        run: |\n          bash infra/release/upload-signed-list.sh"
  ],
  ["5", "  sign:\n", "  sign:\n    env:\n      OTHER: ${{ secrets.OTHER }}\n"],
  ["5", "          SUMS: ${{ needs.files.outputs.sums }}", "          SUMS: ${{ toJSON(secrets) }}"],
  ["5", "          SUMS: ${{ needs.files.outputs.sums }}", "          SUMS: \"${{ toJSON(\\x73ecrets) }}\""],
  [
    "5",
    "          SUMS: ${{ needs.files.outputs.sums }}",
    "          SUMS: ${{ Secrets['RELEASE_LIST_SIGNING_KEY'] }}"
  ],
  [
    "5",
    "sign-list.mjs \"$RUNNER_TEMP/text/release-list.unsigned.json\" \"$RUNNER_TEMP/release-list.json\"\n",
    "sign-list.mjs \"$RUNNER_TEMP/text/release-list.unsigned.json\" \"$RUNNER_TEMP/release-list.json\" && bash x.sh\n"
  ],
  [
    "5",
    "      - run: pnpm install --frozen-lockfile",
    "      - run: pnpm install --frozen-lockfile\n        env:\n          GITHUB_TOKEN: ${{ github.token }}"
  ],
  ["5", "  files:\n", "  files:\n    env:\n      GITHUB_TOKEN: ${{ github.token }}\n"],
  ["5", "bash infra/release/upload-draft.sh", "GITHUB_TOKEN=${{ github.token }} bash infra/release/upload-draft.sh"],
  ["6", "--out \"$RUNNER_TEMP/release/release-list.unsigned.json\"", "--out \"$RUNNER_TEMP/release/list.json\""],
  ["6", "\"$RUNNER_TEMP/release\"/*", "\"$RUNNER_TEMP/release\"/*.tar.xz"],
  ["6", "\"$TAG\" \"$GITHUB_SHA\"", "\"$TAG\" \"$(git rev-parse HEAD)\""],
  ["6", "\"$(<\"$RUNNER_TEMP/earlier\")\" \\", "\"\" \\"],
  [
    "8",
    "    needs: files\n    runs-on: ubuntu-24.04\n    timeout-minutes: 10\n    permissions:\n      # To check out sign-list.mjs",
    "    needs: files\n    runs-on: [self-hosted, linux, x64, xrio-bench]\n    timeout-minutes: 10\n    permissions:\n      # To check out sign-list.mjs"
  ],
  [
    "8",
    "  sign:\n    name: the release list, signed\n    needs: files\n",
    "  sign:\n    name: the release list, signed\n"
  ],
  ["8", "          sparse-checkout: infra/release/sign-list.mjs\n", "          sparse-checkout: infra/release\n"],
  ["8", "          sparse-checkout-cone-mode: false\n", ""],
  [
    "8",
    "      - name: Check the list's text against the SHA-256 files gave",
    "      - run: pnpm install --frozen-lockfile\n      - name: Check the list's text against the SHA-256 files gave"
  ],
  [
    "8",
    "      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2\n        with:\n          name: release-list-text",
    "      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020\n      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2\n        with:\n          name: release-list-text"
  ],
  [
    "8",
    "        if: github.event.repository.visibility != 'public'\n        run: node infra/release/sign-list.mjs --throwaway",
    "        run: node infra/release/sign-list.mjs --throwaway"
  ],
  ["8", "sign-list.mjs --throwaway", "sign-list.mjs"],
  ["8", "| sha256sum --check --strict", "| sha256sum --check --strict || true"],
  ["9", "      list: ${{ steps.list.outputs.sha256 }}\n", ""],
  [
    "9",
    "          name: release-list-text\n          path: ${{ runner.temp }}/release/release-list.unsigned.json",
    "          name: release-list-text\n          path: ${{ runner.temp }}/release/SHA256SUMS"
  ],
  [
    "9",
    "          name: release-list-signed\n          path: ${{ runner.temp }}/release-list.json",
    "          name: release-list-other\n          path: ${{ runner.temp }}/release-list.json"
  ],
  ["9", "    needs: [files, sign]\n", "    needs: files\n"],
  ["9", "\"$GITHUB_SHA\" \"$DRAFT\" \"$SHA256\"", "\"$GITHUB_SHA\" \"$DRAFT\" \"\""],
  ["9", "\"$GITHUB_SHA\" \"$DRAFT\" \"$SHA256\"", "\"$GITHUB_SHA\" \"\" \"$SHA256\""],
  ["9", "      draft: ${{ steps.upload.outputs.draft }}\n", ""],
  ["9", "          DRAFT: ${{ needs.files.outputs.draft }}", "          DRAFT: ${{ needs.files.outputs.list }}"],
  ["9", "\n          echo \"draft=$(<\"$RUNNER_TEMP/draft\")\" >>\"$GITHUB_OUTPUT\"", ""],
  [
    "8",
    "      - name: Check the list's text against the SHA-256 files gave\n",
    "      - name: Check the list's text against the SHA-256 files gave\n        continue-on-error: true\n"
  ],
  ["8", "  upload-list:\n", "  upload-list:\n    continue-on-error: true\n"],
  [
    "8",
    "      - name: Check the list's text against the SHA-256 files gave\n",
    "      - name: Check the list's text against the SHA-256 files gave\n        if: github.run_attempt == 0\n"
  ],
  [
    "9",
    "    needs: [files, sign]\n    runs-on: ubuntu-24.04",
    "    needs: [files, sign]\n    runs-on: [self-hosted, linux, x64, xrio-bench]"
  ]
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
for (const name of others) {
  failures.push(
    ...otherProblems(name, readFileSync(join(folder, name), "utf8")).map((problem) => `${name}: ${problem}`)
  )
}
// A workflow that calls another and runs a step, with <job> among the
// calling job's keys and <variable> in the step's env.
const workflowWith = ({ job = "", variable = "          KEY: plain" }) =>
  [
    "on: push",
    "jobs:",
    "  call:",
    "    uses: ./.github/workflows/other.yml",
    ...(job ? [job] : []),
    "  run:",
    "    runs-on: ubuntu-24.04",
    "    steps:",
    "      - run: echo",
    "        env:",
    variable,
    ""
  ].join("\n")
// Each slip fails rule 10; another secret, and none, pass it.
const slips = [
  { variable: "          KEY: ${{ secrets.RELEASE_LIST_SIGNING_KEY }}" },
  { variable: "          KEY: ${{ secrets['release_list_signing_key'] }}" },
  { variable: "          KEY: \"${{ secrets.RELEASE_LIST_\\x53IGNING_KEY }}\"" },
  { variable: "          ALL: ${{ toJSON( secrets ) }}" },
  { variable: "          ALL: \"${{ to\\x4aSON(secrets) }}\"" },
  { job: "    secrets: inherit" },
  { job: "    secrets: \"inherit\"" },
  { job: "    \"secrets\": inherit" },
  { job: "    \"secr\\x65ts\": 'inherit'" },
  { job: "    \"Secrets\": \"Inherit\"" }
]
for (const slip of slips) {
  if (otherProblems("a workflow", workflowWith(slip)).length === 0) {
    failures.push(`10: a workflow with ${JSON.stringify(slip)} passes`)
  }
}
for (const fine of [{}, { variable: "          KEY: ${{ secrets.ANOTHER_KEY }}" }]) {
  const found = otherProblems("a workflow", workflowWith(fine))
  if (found.length > 0) failures.push(`10: a workflow with ${JSON.stringify(fine)} fails: ${found.join(", ")}`)
}

if (failures.length > 0) {
  for (const failure of failures) process.stderr.write(`FAIL: ${failure}\n`)
  process.exit(1)
}
process.stdout.write(
  `release.yml holds its nine rules, and each of ${edits.length} edits breaks the one it is written to; `
    + `no other of ${others.length} workflows reaches the signing key, and each of ${slips.length} slips is found\n`
)
