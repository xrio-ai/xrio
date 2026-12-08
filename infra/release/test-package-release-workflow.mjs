// SPDX-License-Identifier: AGPL-3.0-only
// Holds package-release.yml to the rules its header gives:
// 1. it starts on the push of a stable or dated nightly package tag and on
//    no other event, a pull request's among them;
// 2. permissions are scoped per job. The package and image checks both
//    need the verified pin, and the draft needs both checks;
// 3. every job runs on a GitHub-hosted runner with a timeout,
//    no environment, container or step condition, and cannot ignore failure;
//    only the public repository attests the manifest from a successful draft;
// 4. every action is pinned by its commit, and each step uses the action it
//    does today with what it gives it: no checkout keeps the token in Git's
//    settings, browser-inputs checks out the whole history, pin and draft
//    the release scripts alone, and each artifact is kept a day, in place of
//    an earlier attempt's;
// 5. nothing names a secret, and each token is scoped to pin's GitHub call,
//    the read-only image lookup and download, or the draft upload;
// 6. each job runs what it does today, with the same environment and in
//    the same order, and hands on the same outputs; pin and draft install
//    nothing, and run nothing outside infra/release;
// 7. one run of a tag at a time, none in progress cancelled.
// Each rule fails here when an edit below breaks it.
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { parse } from "yaml"
import { stringsOf } from "./fixtures/workflow-values.mjs"

const path = fileURLToPath(new URL("../../.github/workflows/package-release.yml", import.meta.url))
const source = readFileSync(path, "utf8")
const checkout = "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1"
const upload = "actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9"
const download = "actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333"
const kept = (name, folder) => ({
  uses: upload,
  with: {
    "name": name,
    "path": `\${{ runner.temp }}/${folder}`,
    "if-no-files-found": "error",
    "retention-days": 1,
    "overwrite": true
  }
})
const scriptsAlone = { "persist-credentials": false, "sparse-checkout": "infra/release" }
const checked = (folder) =>
  [
    `printf '%s\\n' "$SUMS" >"$RUNNER_TEMP/${folder}.sums"`,
    `bash infra/release/check-sums.sh "$RUNNER_TEMP/${folder}" "$RUNNER_TEMP/${folder}.sums"`
  ].join("\n")
// Each job's steps, as the rules hold them: what each uses or runs, with what, its environment and its id.
const expectedSteps = {
  "browser-inputs": [
    { uses: checkout, with: { "fetch-depth": 0, "persist-credentials": false } },
    {
      id: "same",
      env: {
        TAG: "${{ github.ref_name }}",
        VISIBILITY: "${{ github.event.repository.visibility }}"
      },
      run: [
        "bash infra/release/check-package-tag.sh \"$TAG\" \"$GITHUB_SHA\" \"$VISIBILITY\"",
        "source infra/release/package-tag.sh",
        "read_package_tag \"$TAG\"",
        "tags=$(bash infra/release/same-inputs.sh \"$GITHUB_SHA\" ${nightly_date:+\"$nightly_date\"})",
        "echo \"nightly-date=$nightly_date\" >>\"$GITHUB_OUTPUT\"",
        "{ echo \"tags<<TAGS\"; echo \"$tags\"; echo TAGS; } >>\"$GITHUB_OUTPUT\""
      ].join("\n")
    }
  ],
  "pin": [
    { uses: checkout, with: scriptsAlone },
    {
      id: "pin",
      env: {
        GITHUB_TOKEN: "${{ github.token }}",
        TAGS: "${{ needs.browser-inputs.outputs.tags }}",
        NIGHTLY_DATE: "${{ needs.browser-inputs.outputs.nightly-date }}",
        VISIBILITY: "${{ github.event.repository.visibility }}"
      },
      run: [
        "tag=$(bash infra/release/pin-release.sh \"$GITHUB_REPOSITORY\" \"$VISIBILITY\" \"$RUNNER_TEMP/pin\" ${NIGHTLY_DATE:+\"$NIGHTLY_DATE\"} <<<\"$TAGS\")",
        "echo \"::notice::The release pins the build of $tag.\"",
        "{ echo \"sums<<SHA256SUMS\"; (cd \"$RUNNER_TEMP/pin\" && sha256sum -- *); echo SHA256SUMS; } >>\"$GITHUB_OUTPUT\""
      ].join("\n")
    },
    kept("browser-release-list", "pin")
  ],
  "image": [
    { uses: checkout, with: { "persist-credentials": false } },
    { uses: download, with: { name: "browser-release-list", path: "${{ runner.temp }}/pin" } },
    { env: { SUMS: "${{ needs.pin.outputs.sums }}" }, run: checked("pin") },
    {
      id: "take",
      env: { GH_TOKEN: "${{ github.token }}", TAG: "${{ github.ref_name }}" },
      run:
        "bash infra/image/tag-run.sh --wait-for-artifact 1200 \"$GITHUB_REPOSITORY\" \"$TAG\" \"$GITHUB_SHA\" >>\"$GITHUB_OUTPUT\""
    },
    {
      uses: download,
      with: {
        "artifact-ids": "${{ steps.take.outputs.artifact }}",
        "run-id": "${{ steps.take.outputs.run }}",
        "github-token": "${{ github.token }}",
        "path": "${{ runner.temp }}/image"
      }
    },
    {
      id: "image",
      env: { VERSION: "${{ steps.take.outputs.version }}" },
      run: [
        "cd \"$RUNNER_TEMP/image\"",
        "sha256sum --check --strict SHA256SUMS",
        "checked=$(python3 -B \"$GITHUB_WORKSPACE/infra/image/check-archive.py\" \\",
        "  --release-list \"$RUNNER_TEMP/pin/release-list.unsigned.json\" --source xrio-image-source.tar.xz \\",
        "  xrio-image.tar \"$GITHUB_SHA\" \"$VERSION\")",
        "printf '%s\\n' \"$checked\"",
        "echo \"archive=${checked%% *}\" >>\"$GITHUB_OUTPUT\"",
        "source_sum=$(sha256sum -- xrio-image-source.tar.xz)",
        "echo \"source=${source_sum%% *}\" >>\"$GITHUB_OUTPUT\""
      ].join("\n")
    }
  ],
  "packages": [
    { uses: checkout, with: { "persist-credentials": false } },
    { uses: download, with: { name: "browser-release-list", path: "${{ runner.temp }}/pin" } },
    { env: { SUMS: "${{ needs.pin.outputs.sums }}" }, run: checked("pin") },
    { run: "bash infra/release/install-node.sh" },
    { run: "bash infra/release/install-python.sh" },
    { run: "pnpm install --frozen-lockfile" },
    {
      env: { TAG: "${{ github.ref_name }}" },
      run: [
        "bash infra/release/package-files.sh \"$GITHUB_REPOSITORY\" \"$TAG\" \"$RUNNER_TEMP/pin\" \"$RUNNER_TEMP/release\" \\",
        "  --workspace \"$GITHUB_WORKSPACE\""
      ].join("\n")
    },
    {
      id: "sums",
      run:
        "{ echo \"sums<<SHA256SUMS\"; (cd \"$RUNNER_TEMP/release\" && sha256sum -- notes.md files/*); echo SHA256SUMS; } >>\"$GITHUB_OUTPUT\""
    },
    kept("package-release", "release")
  ],
  "draft": [
    { uses: checkout, with: scriptsAlone },
    { uses: download, with: { name: "package-release", path: "${{ runner.temp }}/release" } },
    {
      uses: download,
      with: {
        "artifact-ids": "${{ needs.image.outputs.artifact }}",
        "run-id": "${{ needs.image.outputs.run }}",
        "github-token": "${{ github.token }}",
        "path": "${{ runner.temp }}/image"
      }
    },
    { env: { SUMS: "${{ needs.packages.outputs.sums }}" }, run: checked("release") },
    {
      id: "draft",
      env: {
        GITHUB_TOKEN: "${{ github.token }}",
        TAG: "${{ github.ref_name }}",
        IMAGE_SHA256: "${{ needs.image.outputs.archive }}",
        SOURCE_SHA256: "${{ needs.image.outputs.source }}"
      },
      run: [
        "[[ $IMAGE_SHA256 =~ ^[0-9a-f]{64}$ && $SOURCE_SHA256 =~ ^[0-9a-f]{64}$ ]] || exit 1",
        "source infra/release/package-tag.sh",
        "read_package_tag \"$TAG\"",
        "source_name=\"xrio-image-$npm_version-source.tar.xz\"",
        "source_archive=\"$RUNNER_TEMP/image/$source_name\"",
        "mv -- \"$RUNNER_TEMP/image/xrio-image-source.tar.xz\" \"$source_archive\"",
        "printf '%s  %s\\n' \"$SOURCE_SHA256\" \"$source_archive\" | sha256sum --check --strict -",
        "printf '%s\\n' \"$IMAGE_SHA256\" >\"$RUNNER_TEMP/release/xrio-image.sha256\"",
        "release=$(bash infra/release/upload-package-draft.sh \"$GITHUB_REPOSITORY\" \"$TAG\" \"$GITHUB_SHA\" \\",
        "  \"$RUNNER_TEMP/release/notes.md\" \"$RUNNER_TEMP/release/files\"/* \"$RUNNER_TEMP/release/xrio-image.sha256\" \"$source_archive\")",
        "[[ $release =~ ^[0-9]+$ ]]",
        "bash infra/release/check-image-source-asset.sh \"$GITHUB_REPOSITORY\" \"$TAG\" \"$SOURCE_SHA256\" \"$release\"",
        "{",
        "  echo \"manifest<<MANIFEST\"",
        "  printf 'release %s\\n' \"$release\"",
        "  cat \"$RUNNER_TEMP/release/files/SHA256SUMS\"",
        "  printf '%s  %s\\n' \"$SOURCE_SHA256\" \"$source_name\"",
        "  echo MANIFEST",
        "} >>\"$GITHUB_OUTPUT\""
      ].join("\n")
    }
  ],
  "attest": [
    {
      env: { MANIFEST: "${{ needs.draft.outputs.manifest }}" },
      run: "printf '%s\\n' \"$MANIFEST\" >\"$RUNNER_TEMP/package-manifest\""
    },
    {
      uses: "actions/attest@1e69f48acb82d1966a394da916b4c1698aa569d6",
      with: { "subject-path": "${{ runner.temp }}/package-manifest" }
    }
  ]
}
const expectedJobs = {
  "browser-inputs": {
    "runs-on": "ubuntu-24.04",
    "minutes": 10,
    "permissions": { contents: "read" },
    "outputs": {
      tags: "${{ steps.same.outputs.tags }}",
      "nightly-date": "${{ steps.same.outputs.nightly-date }}"
    }
  },
  "pin": {
    "needs": "browser-inputs",
    "runs-on": "ubuntu-24.04",
    "minutes": 10,
    "permissions": { actions: "read", contents: "write" },
    "outputs": { sums: "${{ steps.pin.outputs.sums }}" }
  },
  "image": {
    "needs": "pin",
    "runs-on": "ubuntu-24.04",
    "minutes": 30,
    "permissions": { actions: "read", contents: "read" },
    "outputs": {
      archive: "${{ steps.image.outputs.archive }}",
      source: "${{ steps.image.outputs.source }}",
      run: "${{ steps.take.outputs.run }}",
      artifact: "${{ steps.take.outputs.artifact }}"
    }
  },
  "packages": {
    "needs": "pin",
    "runs-on": "ubuntu-24.04",
    "minutes": 30,
    "permissions": { contents: "read" },
    "outputs": { sums: "${{ steps.sums.outputs.sums }}" }
  },
  "draft": {
    "needs": ["packages", "image"],
    "runs-on": "ubuntu-24.04",
    "minutes": 30,
    "permissions": { actions: "read", contents: "write" },
    "outputs": { manifest: "${{ steps.draft.outputs.manifest }}" }
  },
  "attest": {
    "needs": "draft",
    "if": "github.event.repository.visibility == 'public'",
    "runs-on": "ubuntu-24.04",
    "minutes": 10,
    "permissions": { "id-token": "write", attestations: "write" }
  }
}

const workflowKeys = new Set(["name", "on", "permissions", "defaults", "concurrency", "jobs"])
const jobKeys = new Set(["name", "needs", "if", "runs-on", "timeout-minutes", "permissions", "outputs", "steps"])
const stepKeys = new Set(["name", "id", "uses", "with", "env", "run", "if"])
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
const stepsHold = (steps, name, keys) =>
  steps.length === expectedSteps[name].length
  && steps.every((step, index) => same(picked(step, keys), picked(expectedSteps[name][index], keys)))

const tokenNames = (value) =>
  stringsOf(value).filter((string) => /github\.token|\b(?:GITHUB_TOKEN|GH_TOKEN)\b/iu.test(string))

// The rules each broken in <text>.
const problems = (text) => {
  const found = []
  let workflow
  try {
    workflow = parse(text)
  } catch (error) {
    return [`0: it is not YAML: ${error.message}`]
  }
  const jobs = workflow.jobs ?? {}
  const names = Object.keys(expectedJobs)
  const stepsOf = (name) => (Array.isArray(jobs[name]?.steps) ? jobs[name].steps : [])

  // 1. A tag's push alone.
  const stableTag = "v[0-9]+.[0-9]+.[0-9]+"
  const nightlyTag = stableTag + "-next." + "[0-9]".repeat(8)
  if (!same(workflow.on, { push: { tags: [stableTag, nightlyTag] } })) {
    found.push("1: it starts on events other than a stable or nightly package tag push")
  }

  // 2. No permission but each job's own, each job after the one before it.
  if (!same(workflow.permissions, {})) found.push("2: the workflow gives permissions")
  if (!same(Object.keys(jobs), names)) found.push(`2: its jobs are not ${names.join(", ")}`)
  for (const name of names) {
    const job = jobs[name] ?? {}
    if (!same(job.permissions, expectedJobs[name].permissions)) found.push(`2: ${name} holds other permissions`)
    if (!same(job.needs, expectedJobs[name].needs)) found.push(`2: ${name} needs another job`)
  }

  // 3. Where and how the jobs run.
  for (const name of names) {
    const job = jobs[name] ?? {}
    if (!same(job.if, expectedJobs[name].if)) found.push(`3: ${name} has an unexpected condition`)
    if (!same(job["runs-on"], expectedJobs[name]["runs-on"])) found.push(`3: ${name} runs on another runner`)
    if (!Number.isInteger(job["timeout-minutes"]) || job["timeout-minutes"] > expectedJobs[name].minutes) {
      found.push(`3: ${name} may run longer than ${expectedJobs[name].minutes} minutes`)
    }
  }
  const keys = [
    ...unlisted(workflow, workflowKeys).map((key) => `the workflow's ${key}`),
    ...Object.entries(jobs).flatMap(([name, job]) => unlisted(job, jobKeys).map((key) => `${name}'s ${key}`)),
    ...Object.keys(jobs).flatMap((name) =>
      stepsOf(name).flatMap((step) => unlisted(step, stepKeys).map((key) => `a step's ${key}`))
    )
  ]
  if (keys.length > 0) found.push(`3: it holds keys beyond today's: ${keys.join(", ")}`)
  if (!same(workflow.defaults, { run: { shell: "bash" } })) found.push("3: its steps run in another shell")
  for (const name of names) {
    if (stepsOf(name).length === expectedSteps[name].length && !stepsHold(stepsOf(name), name, ["if"])) {
      found.push(`3: ${name} has an unexpected step condition`)
    }
  }

  // 4. The actions: pinned, and each the one expected, with what it is given.
  for (const name of Object.keys(jobs)) {
    for (const step of stepsOf(name).filter((each) => each.uses !== undefined)) {
      if (!/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/u.test(step.uses)) found.push(`4: ${step.uses} is not pinned by its commit`)
    }
  }
  for (const name of names) {
    if (!stepsHold(stepsOf(name), name, ["uses", "with"])) {
      found.push(`4: ${name} uses another action, or gives one another checkout, artifact or token`)
    }
  }

  // 5. No secret. Tokens go only to the steps that call GitHub.
  if (/\bsecrets\b/iu.test([text, ...stringsOf(workflow)].join("\n"))) found.push("5: a secret is named")
  const tokens = tokenNames(workflow)
  const expectedTokens = names.flatMap((name) => tokenNames(expectedSteps[name]))
  if (!same(tokens, expectedTokens)) found.push("5: job tokens are named outside their GitHub steps")

  // 6. What each job runs, with what, and what it hands on.
  for (const name of names) {
    if (!stepsHold(stepsOf(name), name, ["id", "run", "env"])) {
      found.push(`6: ${name} runs other than it should, with another environment, or in another order`)
    }
    if (!same(jobs[name]?.outputs, expectedJobs[name].outputs)) found.push(`6: ${name} hands on other outputs`)
  }
  for (const name of ["pin", "draft"]) {
    const runs = stepsOf(name).flatMap((step) => (typeof step.run === "string" ? [step.run] : []))
    if (runs.some((run) => /\b(?:pnpm|npm|npx|pip|uv|install-node)\b/u.test(run))) {
      found.push(`6: ${name} installs something`)
    }
    if (
      runs.some((run) =>
        [...run.matchAll(/\bbash\s+(\S+)/gu)].some(([, script]) => !script.startsWith("infra/release/"))
      )
    ) {
      found.push(`6: ${name} runs a script outside infra/release`)
    }
  }

  // 7. One run of a tag at a time, each to its end.
  if (!same(workflow.concurrency, { "group": "package-release-${{ github.ref_name }}", "cancel-in-progress": false })) {
    found.push("7: runs of a tag do not go one at a time, each to its end")
  }
  return found
}

// Each edit, as the rule it must break, the text it replaces and its
// replacement, each replacing the first place its text is found.
const edits = [
  [
    "3",
    "    if: github.event.repository.visibility == 'public'",
    "    if: always()"
  ],
  ["1", "    tags:\n      - \"v[0-9]+.[0-9]+.[0-9]+\"\n", "    tags:\n      - \"v*\"\n"],
  ["1", "on:\n  push:\n", "on:\n  pull_request:\n  push:\n"],
  ["1", "on:\n  push:\n", "on:\n  workflow_dispatch:\n  push:\n"],
  ["2", "permissions: {}\n", "permissions:\n  contents: write\n"],
  ["2", "      contents: read\n    outputs:\n      tags:", "      contents: write\n    outputs:\n      tags:"],
  [
    "2",
    "      actions: read\n      contents: write\n    outputs:\n      sums:",
    "      actions: write\n      contents: write\n    outputs:\n      sums:"
  ],
  ["2", "      contents: read\n    outputs:\n      sums:", "      contents: write\n    outputs:\n      sums:"],
  ["2", "      contents: write\n    outputs:", "      contents: write\n      packages: write\n    outputs:"],
  ["2", "    needs: pin\n", ""],
  ["2", "    needs: [packages, image]\n", "    needs: packages\n"],
  ["2", "\njobs:\n", "\njobs:\n  other:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: echo\n"],
  [
    "3",
    "    needs: [packages, image]\n    runs-on: ubuntu-24.04\n",
    "    needs: [packages, image]\n    runs-on: [self-hosted, linux, x64, xrio-bench]\n"
  ],
  [
    "3",
    "    needs: browser-inputs\n    runs-on: ubuntu-24.04\n",
    "    needs: browser-inputs\n    runs-on: [self-hosted, linux, x64, xrio-bench]\n"
  ],
  [
    "3",
    "    needs: pin\n    runs-on: ubuntu-24.04\n",
    "    needs: pin\n    runs-on: [self-hosted, linux, x64, xrio-bench]\n"
  ],
  ["3", "    timeout-minutes: 30\n", "    timeout-minutes: 60\n"],
  ["3", "    needs: [packages, image]\n", "    needs: [packages, image]\n    if: always()\n"],
  ["3", "    needs: [packages, image]\n", "    needs: [packages, image]\n    environment: release\n"],
  [
    "3",
    "      - name: Build and check the packages\n",
    "      - name: Build and check the packages\n        continue-on-error: true\n"
  ],
  [
    "3",
    "      - name: Upload the packages to a draft release\n",
    "      - name: Upload the packages to a draft release\n        if: false\n"
  ],
  ["3", "    shell: bash\n", "    shell: sh\n"],
  ["4", checkout, "actions/checkout@v7"],
  ["4", "          fetch-depth: 0\n", ""],
  ["4", "          persist-credentials: false\n", "          persist-credentials: true\n"],
  ["4", "          sparse-checkout: infra/release\n", ""],
  ["4", "          retention-days: 1\n", "          retention-days: 90\n"],
  ["4", "          overwrite: true\n", ""],
  [
    "4",
    "      - name: Upload the packages to a draft release\n",
    "      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020\n      - name: Upload the packages to a draft release\n"
  ],
  ["5", "          SUMS: ${{ needs.pin.outputs.sums }}\n", "          SUMS: ${{ secrets.SUMS }}\n"],
  [
    "5",
    "      - name: Build and check the packages\n        env:\n",
    "      - name: Build and check the packages\n        env:\n          GITHUB_TOKEN: ${{ github.token }}\n"
  ],
  [
    "5",
    "          sparse-checkout: infra/release\n",
    "          sparse-checkout: infra/release\n          token: ${{ github.token }}\n"
  ],
  ["6", "    outputs:\n      tags:", "    outputs:\n      head: ${{ github.sha }}\n      tags:"],
  [
    "6",
    "          bash infra/release/check-sums.sh \"$RUNNER_TEMP/pin\"",
    "          true || bash infra/release/check-sums.sh \"$RUNNER_TEMP/pin\""
  ],
  [
    "6",
    "      - name: Upload the packages to a draft release\n",
    "      - run: pnpm install --frozen-lockfile\n      - name: Upload the packages to a draft release\n"
  ],
  [
    "6",
    "      - name: Find the browser release and download its list\n",
    "      - run: bash infra/ci-runner/cleanup-tmp.sh\n      - name: Find the browser release and download its list\n"
  ],
  ["6", "      - run: pnpm install --frozen-lockfile\n", ""],
  ["6", "      - run: bash infra/release/install-python.sh\n", ""],
  [
    "6",
    "          bash infra/release/check-package-tag.sh",
    "          true || bash infra/release/check-package-tag.sh"
  ],
  [
    "6",
    "checked=$(python3 -B",
    "checked=$(true || python3 -B"
  ],
  ["6", "\"$GITHUB_SHA\" \\\n", "\"$(git rev-parse HEAD)\" \\\n"],
  ["6", "IMAGE_SHA256: ${{ needs.image.outputs.archive }}", "IMAGE_SHA256: ''"],
  ["6", "        id: image\n", ""],
  ["6", " --source xrio-image-source.tar.xz", ""],
  ["6", "bash infra/release/check-image-source-asset.sh", "true infra/release/check-image-source-asset.sh"],
  ["6", " --wait-for-artifact 1200", ""],
  ["6", " ${nightly_date:+\"$nightly_date\"}", ""],
  ["6", " ${NIGHTLY_DATE:+\"$NIGHTLY_DATE\"}", ""],
  ["4", "          artifact-ids: ${{ steps.take.outputs.artifact }}\n", ""],
  ["6", "--workspace \"$GITHUB_WORKSPACE\"", "apps/xrio/CHANGELOG.md"],
  ["7", "  cancel-in-progress: false", "  cancel-in-progress: true"],
  ["7", "  group: package-release-${{ github.ref_name }}", "  group: package-release"]
]

const failures = problems(source).map((problem) => `package-release.yml: ${problem}`)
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
  `package-release.yml holds its seven rules, and each of ${edits.length} edits breaks the one it is written to\n`
)
