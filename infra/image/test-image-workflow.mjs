// SPDX-License-Identifier: AGPL-3.0-only
// Holds image.yml to these rules, each shown failing on copies of the
// workflow edited to break it:
// 1. it starts on a tag v<version> alone, matched as GitHub matches a tag's
//    pattern, on a maintainer's request, and on a release being published;
// 2. the workflow gives no permission, and each job names only those it
//    needs, with no environment;
// 3. take runs on our own runner, and never on a release; the push jobs run
//    on a GitHub-hosted runner, only on a release of a v tag, and only while
//    the repository is public;
// 4. every action is pinned by its commit, and every checkout keeps the
//    job's token out of Git's settings;
// 5. Docker Hub's token is named once, in the docker-hub job's login step's
//    env, and no secret anywhere else; the job's token is named only in the
//    push jobs, in a step's env or the download's input, and never in a
//    command;
// 6. take checks the archive before it keeps it, for 3 days; each push job
//    finds the tag's run, downloads its artifact, checks it again as a
//    release's, logs in and pushes, in that order, and logs out whatever
//    happened;
// 7. one run at a time for an image, none in progress cancelled.
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { parse } from "yaml"

const path = fileURLToPath(new URL("../../.github/workflows/image.yml", import.meta.url))
const text = readFileSync(path, "utf8")
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

/** A tag pattern as GitHub reads it, as a regular expression of the whole tag. */
const patternOf = (glob) => {
  let source = ""
  for (let index = 0; index < glob.length; index++) {
    const character = glob[index]
    if (character === "[") {
      const end = glob.indexOf("]", index)
      source += glob.slice(index, end + 1)
      index = end
    } else if (character === "+") source += "+"
    else if (character === "*") source += glob[index + 1] === "*" ? (index++, ".*") : "[^/]*"
    else if (character === "?") source += "."
    else source += character.replace(/[.\\^$|(){}]/u, "\\$&")
  }
  return new RegExp(`^${source}$`, "u")
}

const startingTags = ["v0.1.0", "v12.30.456"]
const otherTags = [
  "v0.1",
  "v0.1.0-rc.1",
  "v0.1.0.1",
  "xv0.1.0",
  "browser-146.0.7680.153",
  "browser-146.0.7680.153-2",
  "0.1.0"
]

const stepNamed = (job, name) => (job?.steps ?? []).find((step) => step.name === name)
const indexOf = (job, predicate) => (job?.steps ?? []).findIndex(predicate)
const runs = (pattern) => (step) => pattern.test(step.run ?? "")
const usesAction = (action) => (step) => (step.uses ?? "").startsWith(`${action}@`)

/** Where a push job runs: a published v release, while the repository is public. */
const pushCondition =
  "github.event_name == 'release' && github.event.repository.visibility == 'public' && startsWith(github.event.release.tag_name, 'v')"

/** Each rule's problems with the workflow `source`, as lines. */
const rules = {
  trigger: (workflow) => {
    const problems = []
    const on = workflow.on ?? {}
    if (!same(Object.keys(on).toSorted(), ["push", "release", "workflow_dispatch"])) {
      problems.push(`trigger: starts on ${Object.keys(on).join(", ")}`)
    }
    if (!same(Object.keys(on.push ?? {}), ["tags"])) problems.push("trigger: the push names more than tags")
    const patterns = (on.push?.tags ?? []).map(patternOf)
    for (const tag of startingTags) {
      if (!patterns.some((pattern) => pattern.test(tag))) problems.push(`trigger: ${tag} starts no run`)
    }
    for (const tag of otherTags) {
      if (patterns.some((pattern) => pattern.test(tag))) problems.push(`trigger: ${tag} starts a run`)
    }
    if (!same(on.release, { types: ["published"] })) {
      problems.push("trigger: a release starts it on more than its publishing")
    }
    return problems
  },
  permissions: (workflow) => {
    const problems = []
    if (!same(workflow.permissions, {})) problems.push("permissions: the workflow gives some")
    const expected = {
      take: { contents: "read" },
      ghcr: { actions: "read", contents: "read", packages: "write" },
      "docker-hub": { actions: "read", contents: "read" }
    }
    if (!same(Object.keys(workflow.jobs ?? {}).toSorted(), Object.keys(expected).toSorted())) {
      problems.push(`permissions: the jobs are ${Object.keys(workflow.jobs ?? {}).join(", ")}`)
    }
    for (const [name, permissions] of Object.entries(expected)) {
      const job = workflow.jobs?.[name]
      if (!same(job?.permissions, permissions)) {
        problems.push(`permissions: ${name} has ${JSON.stringify(job?.permissions)}`)
      }
      if (job?.environment !== undefined) problems.push(`permissions: ${name} declares an environment`)
    }
    return problems
  },
  where: (workflow) => {
    const problems = []
    const { take, ghcr, "docker-hub": dockerHub } = workflow.jobs ?? {}
    if (take?.if !== "github.event_name == 'push' || github.event_name == 'workflow_dispatch'") {
      problems.push(`where: take runs if ${take?.if}`)
    }
    if (!same(take?.["runs-on"], ["self-hosted", "linux", "x64", "xrio-bench"])) {
      problems.push("where: take is not on our runner")
    }
    for (const [name, job] of [["ghcr", ghcr], ["docker-hub", dockerHub]]) {
      if (job?.if !== pushCondition) {
        problems.push(`where: ${name} runs if ${job?.if}`)
      }
      if (job?.["runs-on"] !== "ubuntu-24.04") problems.push(`where: ${name} is not on a GitHub-hosted runner`)
    }
    return problems
  },
  pinned: (workflow, source) => {
    const problems = []
    for (const [name, job] of Object.entries(workflow.jobs ?? {})) {
      for (const step of job.steps ?? []) {
        if (step.uses === undefined) continue
        if (!/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/u.test(step.uses)) problems.push(`pinned: ${name} uses ${step.uses}`)
        else if (!new RegExp(`uses: ${step.uses} # v\\d`, "u").test(source)) {
          problems.push(`pinned: ${step.uses} has no version`)
        }
        if (usesAction("actions/checkout")(step) && step.with?.["persist-credentials"] !== false) {
          problems.push(`pinned: ${name}'s checkout keeps the token in Git's settings`)
        }
      }
    }
    return problems
  },
  tokens: (workflow, source) => {
    const problems = []
    const secrets = source.match(/secrets\.[\w-]+/gu) ?? []
    if (!same(secrets, ["secrets.DOCKERHUB_TOKEN"])) {
      problems.push(`tokens: the secrets named are ${secrets.join(", ")}`)
    }
    const login = stepNamed(workflow.jobs?.["docker-hub"], "Log in to Docker Hub")
    if (login?.env?.TOKEN !== "${{ secrets.DOCKERHUB_TOKEN }}") {
      problems.push("tokens: Docker Hub's token is not the login's")
    }
    const allowed = new Set(["ghcr", "docker-hub"])
    for (const [name, job] of Object.entries(workflow.jobs ?? {})) {
      for (const step of job.steps ?? []) {
        const inCommand = /github\.token|secrets\./u.test(step.run ?? "")
        if (inCommand) problems.push(`tokens: ${name}'s step "${step.name}" names a token in its command`)
        const named = JSON.stringify({ env: step.env, with: step.with }).includes("github.token")
        if (named && !allowed.has(name)) problems.push(`tokens: ${name} names the job's token`)
      }
      if (JSON.stringify({ env: job.env, with: job.with }).includes("token")) {
        problems.push(`tokens: ${name} gives a token to every step`)
      }
    }
    if (JSON.stringify(workflow.env ?? {}).includes("token")) {
      problems.push("tokens: the workflow gives a token to every job")
    }
    return problems
  },
  order: (workflow) => {
    const problems = []
    const take = workflow.jobs?.take
    const check = indexOf(
      take,
      runs(
        /^python3 -B infra\/image\/check-archive\.py "\$\{unpinned\[@\]\}" "\$image\/xrio-image\.tar" "\$GITHUB_SHA"/mu
      )
    )
    const keep = indexOf(take, usesAction("actions/upload-artifact"))
    if (check < 0 || keep < 0 || check > keep) problems.push("order: take keeps an archive it has not checked")
    const kept = take?.steps?.[keep]?.with ?? {}
    if (kept["retention-days"] !== 3 || kept.name !== "xrio-image-${{ env.IMAGE_NAME }}") {
      problems.push("order: take keeps its artifact otherwise than for 3 days under its name")
    }
    if (!/cp -- "\/opt\/xrio\/images\/\$name\/xrio-image\.tar"/u.test(take?.steps?.[check]?.run ?? "")) {
      problems.push("order: take does not check a copy of its own")
    }
    for (const [name, registry] of [["ghcr", "ghcr.io"], ["docker-hub", "docker.io"]]) {
      const job = workflow.jobs?.[name]
      const steps = [
        indexOf(job, runs(/^bash infra\/image\/tag-run\.sh "\$GITHUB_REPOSITORY" "\$TAG" "\$GITHUB_SHA"/u)),
        indexOf(
          job,
          (step) =>
            usesAction("actions/download-artifact")(step) && step.with?.["run-id"] === "${{ steps.run.outputs.run }}" &&
            step.with?.name === "xrio-image-${{ github.event.release.tag_name }}"
        ),
        indexOf(
          job,
          (step) =>
            /^cd "\$RUNNER_TEMP\/image" && sha256sum --check --strict SHA256SUMS$/mu.test(step.run ?? "") &&
            /^python3 -B "\$GITHUB_WORKSPACE\/infra\/image\/check-archive\.py" xrio-image\.tar "\$GITHUB_SHA" "\$VERSION"$/mu
              .test(step.run ?? "")
        ),
        indexOf(
          job,
          runs(new RegExp(`^skopeo login .*--password-stdin ${registry.replace(".", "\\.")} <<<"\\$TOKEN"$`, "u"))
        ),
        indexOf(job, runs(/skopeo copy "docker-archive:\$RUNNER_TEMP\/image\/xrio-image\.tar"/u))
      ]
      if (steps.some((index) => index < 0) || steps.some((index, at) => at > 0 && index < steps[at - 1])) {
        problems.push(
          `order: ${name}'s steps are not find, download, check, log in and push, in order (${steps.join(", ")})`
        )
      }
      if (/--unpinned/u.test(JSON.stringify(job?.steps ?? []))) {
        problems.push(`order: ${name} takes an image that pins nothing`)
      }
      const out = indexOf(job, runs(new RegExp(`^skopeo logout ${registry.replace(".", "\\.")}`, "u")))
      if (out < 0 || job.steps[out].if !== "${{ always() }}") problems.push(`order: ${name} does not always log out`)
    }
    return problems
  },
  concurrency: (workflow) =>
    workflow.concurrency?.["cancel-in-progress"] === false &&
      workflow.concurrency?.group === "image-${{ github.event.release.tag_name || inputs.name || github.ref_name }}"
      ? []
      : ["concurrency: runs of an image are not one at a time, none cancelled"]
}

const problemsOf = (source) => {
  const workflow = parse(source)
  return Object.values(rules).flatMap((rule) => rule(workflow, source))
}

const failures = []
const found = problemsOf(text)
if (found.length > 0) failures.push(...found.map((problem) => `image.yml: ${problem}`))

/** Edits of the workflow's text, each of which must break the rule named. */
const replace = (from, to, count = 1) => (source) => {
  const parts = source.split(from)
  if (parts.length - 1 !== count) throw new Error(`the edit's text is found ${parts.length - 1} times: ${from}`)
  return parts.join(to)
}
/** @type {Array<[rule: string, what: string, edit: (source: string) => string]>} */
const edits = [
  ["trigger", "a tag pattern that takes any v tag", replace("\"v[0-9]+.[0-9]+.[0-9]+\"", "\"v*\"")],
  ["trigger", "a pattern without its last number", replace("\"v[0-9]+.[0-9]+.[0-9]+\"", "\"v[0-9]+.[0-9]+\"")],
  ["trigger", "a branch's push", replace("  push:\n    #", "  push:\n    branches: [main]\n    #")],
  ["trigger", "a pull request", replace("  release:\n    types:", "  pull_request:\n  release:\n    types:")],
  ["trigger", "a release created", replace("types: [published]", "types: [published, created]")],
  ["permissions", "the workflow writes contents", replace("permissions: {}", "permissions:\n  contents: write")],
  [
    "permissions",
    "take writes packages",
    replace(
      "    permissions:\n      contents: read\n",
      "    permissions:\n      contents: read\n      packages: write\n"
    )
  ],
  [
    "permissions",
    "docker-hub writes packages",
    replace(
      "      actions: read\n      contents: read\n    steps:",
      "      actions: read\n      contents: read\n      packages: write\n    steps:"
    )
  ],
  [
    "permissions",
    "an environment",
    replace(
      "    name: the image, pushed to Docker Hub\n",
      "    name: the image, pushed to Docker Hub\n    environment: release\n"
    )
  ],
  [
    "where",
    "take on a release",
    replace("if: github.event_name == 'push' || github.event_name == 'workflow_dispatch'", "if: always()")
  ],
  [
    "where",
    "a push on any release",
    replace(
      "if: github.event_name == 'release' && github.event.repository.visibility == 'public' && startsWith(github.event.release.tag_name, 'v')",
      "if: github.event_name == 'release'",
      2
    )
  ],
  [
    "where",
    "GitHub's registry while the repository is private",
    replace(
      "pushed to GitHub's registry\n    # A browser release's tag, browser-<version>, starts no push, and no\n    # release does while the repository is private.\n    if: github.event_name == 'release' && github.event.repository.visibility == 'public' && ",
      "pushed to GitHub's registry\n    # A browser release's tag, browser-<version>, starts no push, and no\n    # release does while the repository is private.\n    if: github.event_name == 'release' && "
    )
  ],
  [
    "where",
    "Docker Hub while the repository is private",
    replace(
      "pushed to Docker Hub\n    # A browser release's tag, browser-<version>, starts no push, and no\n    # release does while the repository is private.\n    if: github.event_name == 'release' && github.event.repository.visibility == 'public' && ",
      "pushed to Docker Hub\n    # A browser release's tag, browser-<version>, starts no push, and no\n    # release does while the repository is private.\n    if: github.event_name == 'release' && "
    )
  ],
  [
    "where",
    "a push on our runner",
    replace("    runs-on: ubuntu-24.04\n", "    runs-on: [self-hosted, linux, x64, xrio-bench]\n", 2)
  ],
  [
    "pinned",
    "an action by its tag",
    replace(
      "actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2",
      "actions/download-artifact@v8",
      2
    )
  ],
  ["pinned", "a checkout that keeps the token", replace("persist-credentials: false", "persist-credentials: true", 3)],
  [
    "tokens",
    "Docker Hub's token in the push step",
    replace(
      "          VERSION: ${{ steps.run.outputs.version }}\n        run: |\n          for tag in \"$VERSION\" latest; do\n            skopeo copy \"docker-archive:$RUNNER_TEMP/image/xrio-image.tar\" \"docker://docker.io",
      "          VERSION: ${{ steps.run.outputs.version }}\n          TOKEN: ${{ secrets.DOCKERHUB_TOKEN }}\n        run: |\n          for tag in \"$VERSION\" latest; do\n            skopeo copy \"docker-archive:$RUNNER_TEMP/image/xrio-image.tar\" \"docker://docker.io"
    )
  ],
  [
    "tokens",
    "another secret",
    replace("          TOKEN: ${{ github.token }}\n", "          TOKEN: ${{ secrets.GITHUB_TOKEN }}\n")
  ],
  [
    "tokens",
    "a token in a command",
    replace(
      "<<<\"$TOKEN\"\n      - name: Push the image\n        env:\n          VERSION: ${{ steps.run.outputs.version }}\n        run: |\n          for tag in \"$VERSION\" latest; do\n            skopeo copy \"docker-archive:$RUNNER_TEMP/image/xrio-image.tar\" \"docker://ghcr",
      "<<<\"${{ github.token }}\"\n      - name: Push the image\n        env:\n          VERSION: ${{ steps.run.outputs.version }}\n        run: |\n          for tag in \"$VERSION\" latest; do\n            skopeo copy \"docker-archive:$RUNNER_TEMP/image/xrio-image.tar\" \"docker://ghcr"
    )
  ],
  [
    "tokens",
    "the job's token in take",
    replace(
      "          NAME: ${{ inputs.name }}\n",
      "          NAME: ${{ inputs.name }}\n          GH_TOKEN: ${{ github.token }}\n"
    )
  ],
  [
    "tokens",
    "a token for every step of a job",
    replace("    timeout-minutes: 20\n", "    timeout-minutes: 20\n    env:\n      GH_TOKEN: ${{ github.token }}\n")
  ],
  [
    "order",
    "take keeps an unchecked archive",
    replace(
      "          python3 -B infra/image/check-archive.py \"${unpinned[@]}\"",
      "          true python3 -B infra/image/check-archive.py \"${unpinned[@]}\""
    )
  ],
  ["order", "an artifact kept 90 days", replace("retention-days: 3", "retention-days: 90")],
  [
    "order",
    "the archive checked where it lies",
    replace(
      "cp -- \"/opt/xrio/images/$name/xrio-image.tar\" \"$image/xrio-image.tar\"",
      "ln -s \"/opt/xrio/images/$name/xrio-image.tar\" \"$image/xrio-image.tar\""
    )
  ],
  ["order", "no check again before the push", replace("sha256sum --check --strict SHA256SUMS", "ls SHA256SUMS", 2)],
  [
    "order",
    "a check again that cannot fail",
    replace("          python3 -B \"$GITHUB_WORKSPACE", "          true python3 -B \"$GITHUB_WORKSPACE", 2)
  ],
  [
    "order",
    "an unpinned image pushed",
    replace("check-archive.py\" xrio-image.tar", "check-archive.py\" --unpinned xrio-image.tar", 2)
  ],
  ["order", "a push before the login", (source) => {
    const login =
      "      - name: Log in to Docker Hub\n        env:\n          TOKEN: ${{ secrets.DOCKERHUB_TOKEN }}\n        run: skopeo login --username xriodev --password-stdin docker.io <<<\"$TOKEN\"\n"
    const out = "      - name: Log out\n        if: ${{ always() }}\n        run: skopeo logout docker.io || true\n"
    return replace(out, `${out}${login}`)(replace(login, "")(source))
  }],
  [
    "order",
    "no logout after a failure",
    replace("        if: ${{ always() }}\n        run: skopeo logout ghcr.io", "        run: skopeo logout ghcr.io")
  ],
  ["concurrency", "a run cancelled", replace("cancel-in-progress: false", "cancel-in-progress: true")]
]
for (const [rule, what, edit] of edits) {
  let edited
  try {
    edited = edit(text)
  } catch (error) {
    failures.push(`the edit "${what}": ${error instanceof Error ? error.message : String(error)}`)
    continue
  }
  const problems = problemsOf(edited)
  if (!problems.some((problem) => problem.startsWith(`${rule}:`))) {
    failures.push(`the edit "${what}" does not break the rule ${rule}: ${problems.join("; ") || "no problem"}`)
  }
}

if (failures.length > 0) {
  for (const failure of failures) process.stderr.write(`FAIL: ${failure}\n`)
  process.exit(1)
}
process.stdout.write(
  `image.yml holds its ${
    Object.keys(rules).length
  } rules, and each of the ${edits.length} edits breaks the rule it names\n`
)
