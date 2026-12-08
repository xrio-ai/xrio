// SPDX-License-Identifier: AGPL-3.0-only
// Holds image.yml to these rules, each shown failing on copies of the
// workflow edited to break it:
// 1. it starts on a stable or dated nightly package tag, matched as GitHub matches a tag's
//    pattern, on a maintainer's request, and on a release being published;
// 2. the workflow gives no permission, and each job names only those it
//    needs, with no environment;
// 3. take runs on our own runner, and never on a release; tag runs on a
//    GitHub-hosted runner, only on a release of a v tag while the repository
//    is public, and the push jobs after it, on GitHub-hosted runners, only
//    for a package tag with the matching prerelease flag, and only while the repository is
//    public;
// 4. every action is pinned by its commit, and every checkout keeps the
//    job's token out of Git's settings;
// 5. Docker Hub's token is named once, in the docker-hub job's login step's
//    env, and no secret anywhere else; the job's token is named only in the
//    push jobs, in a step's env or the download's input, and never in a
//    command;
// 6. take checks the archive before it keeps it, for 3 days, and keeps it
//    only on a tag's push or while the repository is private, read as
//    private, so that a request on a public repository keeps nothing; each
//    push job finds the tag's run, downloads its artifact, checks it again
//    as a release's, logs in and pushes, in that order, and logs out
//    whatever happened;
// 7. one run at a time for an image, none in progress cancelled;
// 8. every step runs under bash with pipefail, and none chooses another
//    shell, so that a check that fails inside a pipeline fails its step;
// 9. each push job advances latest or next only when tag-run.sh found its
//    release the newest of its channel, in a registry group that every
//    version shares, registry-<job>, which no run's group, image-<name>, can
//    be, none in progress cancelled; and docker-hub runs after ghcr and
//    pushes only the archive ghcr pushed.
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { parse } from "yaml"

const path = fileURLToPath(new URL("../../.github/workflows/image.yml", import.meta.url))
const text = readFileSync(path, "utf8")
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

/**
 * A tag pattern as GitHub reads it, as a regular expression of the whole
 * tag: a class, `+`, `*` and `**`, the forms this workflow's pattern and the
 * edits below use. It throws on `?` and `!`, whose meanings in GitHub's
 * patterns it does not read, as the release workflow's test does.
 */
const patternOf = (glob) => {
  let source = ""
  for (let index = 0; index < glob.length; index++) {
    const character = glob[index]
    if (character === "[") {
      const end = glob.indexOf("]", index)
      if (end === -1) throw new Error(`an unclosed class in ${glob}`)
      source += glob.slice(index, end + 1)
      index = end
    } else if (character === "+") source += "+"
    else if (character === "*") source += glob[index + 1] === "*" ? (index++, ".*") : "[^/]*"
    else if ("?!".includes(character)) throw new Error(`${glob} holds ${character}, which this test does not read`)
    else source += character.replace(/[.\\^$|(){}]/u, "\\$&")
  }
  return new RegExp(`^${source}$`, "u")
}

const startingTags = ["v0.1.0", "v12.30.456", "v0.1.1-next.20261208"]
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

/** Where tag runs: a published release of a v tag, while the repository is public. */
const tagCondition =
  "github.event_name == 'release' && github.event.repository.visibility == 'public' && startsWith(github.event.release.tag_name, 'v')"
/** Where a push job runs: a tag that tag read as v<version>, while the repository is public. */
const tagCasesPass = (script) => {
  if (!script) return false
  const cases = [
    ["v0.1.0", "false", "0.1.0"],
    ["v0.1.0", "true", ""],
    ["v0.1.1-next.20261208", "true", "0.1.1-next.20261208"],
    ["v0.1.1-next.20261208", "false", ""],
    ["v0.1.1-next.2026120", "true", ""],
    ["v0.1.1-rc.1", "true", ""]
  ]
  const work = mkdtempSync(join(tmpdir(), "image-release-tag-"))
  const output = join(work, "output")
  try {
    return cases.every(([TAG, PRERELEASE, version]) => {
      writeFileSync(output, "")
      const result = spawnSync("bash", ["-e", "-c", script], {
        env: { TAG, PRERELEASE, GITHUB_OUTPUT: output },
        encoding: "utf8"
      })
      return result.status === 0 && readFileSync(output, "utf8") === (version === "" ? "" : `version=${version}\n`)
    })
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}
const pushCondition = "github.event.repository.visibility == 'public' && needs.tag.outputs.version != ''"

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
      tag: {},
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
    const { take, tag, ghcr, "docker-hub": dockerHub } = workflow.jobs ?? {}
    if (tag?.if !== tagCondition) problems.push(`where: tag runs if ${tag?.if}`)
    if (tag?.["runs-on"] !== "ubuntu-24.04") problems.push("where: tag is not on a GitHub-hosted runner")
    const read = stepNamed(tag, "Read the tag")
    if (
      tag?.outputs?.version !== "${{ steps.read.outputs.version }}" || read?.id !== "read" ||
      !same(read?.env, {
        TAG: "${{ github.event.release.tag_name }}",
        PRERELEASE: "${{ github.event.release.prerelease }}"
      }) ||
      !tagCasesPass(read?.run)
    ) {
      problems.push("where: tag does not require a package release tag with the matching prerelease flag")
    }
    if (!same(ghcr?.needs, "tag")) problems.push(`where: ghcr needs ${JSON.stringify(ghcr?.needs)}`)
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
        /^python3 -B infra\/image\/check-archive\.py "\$\{unpinned\[@\]\}" --source "\$image\/xrio-image-source\.tar\.xz" \\\n  "\$image\/xrio-image\.tar" "\$GITHUB_SHA" "\$version" >"\$image\/checked\.txt"$/mu
      )
    )
    const keep = indexOf(take, usesAction("actions/upload-artifact"))
    if (check < 0 || keep < 0 || check > keep) problems.push("order: take keeps an archive it has not checked")
    const main = stepNamed(take, "Check the nightly tag is on main")
    if (
      take?.steps?.[0]?.with?.["fetch-depth"] !==
        "${{ github.event_name == 'push' && contains(github.ref_name, '-next.') && '0' || '1' }}"
      || take?.steps?.[1] !== main || main?.if !== "github.event_name == 'push' && contains(github.ref_name, '-next.')"
      || main?.run !== "git merge-base --is-ancestor \"$GITHUB_SHA\" refs/remotes/origin/main"
    ) problems.push("order: take must check nightly tags are on main before checking their images")
    if (take?.steps?.[keep]?.if !== "github.event_name == 'push' || github.event.repository.private == true") {
      problems.push(`order: take keeps its artifact if ${take?.steps?.[keep]?.if}`)
    }
    const kept = take?.steps?.[keep]?.with ?? {}
    if (kept["retention-days"] !== 3 || kept.name !== "xrio-image-${{ env.IMAGE_NAME }}") {
      problems.push("order: take keeps its artifact otherwise than for 3 days under its name")
    }
    if (kept.overwrite !== true) problems.push("order: take cannot keep its artifact in a run made again")
    if (
      !/cp -- "\/opt\/xrio\/images\/\$name\/"\{xrio-image\.tar,xrio-image-source\.tar\.xz\} "\$image\/"/u.test(
        take?.steps?.[check]?.run ?? ""
      )
    ) {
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
          (step) => {
            const command = name === "ghcr"
              ? /^checked=\$\(python3 -B "\$GITHUB_WORKSPACE\/infra\/image\/check-archive\.py" --sha256-file "\$RUNNER_TEMP\/release-image\.sha256" \\\n  --source xrio-image-source\.tar\.xz xrio-image\.tar "\$GITHUB_SHA" "\$VERSION"\)$/mu
              : /^checked=\$\(python3 -B "\$GITHUB_WORKSPACE\/infra\/image\/check-archive\.py" \\\n  --source xrio-image-source\.tar\.xz xrio-image\.tar "\$GITHUB_SHA" "\$VERSION"\)$/mu
            return /^cd "\$RUNNER_TEMP\/image" && sha256sum --check --strict SHA256SUMS$/mu.test(step.run ?? "")
              && command.test(step.run ?? "")
              && /^bash "\$GITHUB_WORKSPACE\/infra\/release\/check-image-source-asset\.sh" "\$GITHUB_REPOSITORY" "\$TAG" "\$\{source_sum%% \*\}"$/mu
                .test(step.run ?? "")
          }
        ),
        indexOf(
          job,
          runs(new RegExp(`^skopeo login .*--password-stdin ${registry.replace(".", "\\.")} <<<"\\$TOKEN"$`, "u"))
        ),
        indexOf(job, runs(/^skopeo copy "\$image" "docker:\/\/\$REGISTRY:\$VERSION"$/mu))
      ]
      if (steps.some((index) => index < 0) || steps.some((index, at) => at > 0 && index < steps[at - 1])) {
        problems.push(
          `order: ${name}'s steps are not find, download, check, log in and push, in order (${steps.join(", ")})`
        )
      }
      const push = job?.steps?.[steps[4]]
      const run = push?.run ?? ""
      const repository = name === "ghcr" ? "ghcr.io/xrio-dev/xrio" : "docker.io/xriodev/xrio"
      if (
        push?.env?.REGISTRY !== repository ||
        !run.includes("skopeo copy --preserve-digests \"$1\" \"docker://$REGISTRY:$2\" || return") ||
        !run.includes("tagged=$(manifest_digest \":$2\") || return") ||
        !run.includes("by_digest=$(manifest_digest \"@$3\") || return") ||
        !run.includes("[[ $tagged == \"$3\" && $by_digest == \"$3\" ]]") ||
        !run.includes(
          "push_source \"$source\" \"$VERSION-source\" \"$source_digest\"\nskopeo copy \"$image\" \"docker://$REGISTRY:$VERSION\""
        ) ||
        !run.includes(
          "if push_source \"$source\" \"$ALIAS-source\" \"$source_digest\" &&\n  skopeo copy \"$image\" \"docker://$REGISTRY:$ALIAS\"; then"
        )
      ) {
        problems.push("order: " + name + " pushes an image tag before it verifies that tag's source")
      }
      if (name === "ghcr") {
        const digest = indexOf(
          job,
          (step) =>
            step.env?.GH_TOKEN === "${{ github.token }}" && step.env?.TAG === "${{ github.event.release.tag_name }}"
            && /^gh release download "\$TAG" --repo "\$GITHUB_REPOSITORY" --pattern xrio-image\.sha256 \\\n  --output "\$RUNNER_TEMP\/release-image\.sha256"$/u
              .test(step.run?.trim() ?? "")
        )
        if (digest < 0 || digest >= steps[2]) {
          problems.push("order: ghcr does not check the digest from the published package release")
        }
      }
      if (/--unpinned/u.test(JSON.stringify(job?.steps ?? []))) {
        problems.push(`order: ${name} takes an image that pins nothing`)
      }
      const out = indexOf(job, runs(new RegExp(`^skopeo logout ${registry.replace(".", "\\.")}`, "u")))
      if (out < 0 || job.steps[out].if !== "${{ always() }}") problems.push(`order: ${name} does not always log out`)
    }
    return problems
  },
  shell: (workflow) => {
    const problems = []
    if (!same(workflow.defaults, { run: { shell: "bash" } })) {
      problems.push("shell: steps do not run under bash by default")
    }
    for (const [name, job] of Object.entries(workflow.jobs ?? {})) {
      if (job.defaults !== undefined) problems.push(`shell: ${name} sets its own defaults`)
      for (const step of job.steps ?? []) {
        if (step.shell !== undefined) problems.push(`shell: ${name}'s step "${step.name}" runs under ${step.shell}`)
      }
    }
    return problems
  },
  registries: (workflow) => {
    const problems = []
    const { ghcr, "docker-hub": dockerHub } = workflow.jobs ?? {}
    for (const [name, job] of [["ghcr", ghcr], ["docker-hub", dockerHub]]) {
      if (!same(job?.concurrency, { group: `registry-${name}`, "cancel-in-progress": false })) {
        problems.push(`registries: ${name}'s pushes of different versions may overlap`)
      }
      const push = stepNamed(job, "Push the image")
      const run = push?.run ?? ""
      if (
        push?.env?.ALIAS !== "${{ steps.run.outputs.alias }}" ||
        !run.includes([
          "case \"$ALIAS\" in",
          "  \"\") exit 0 ;;",
          "  latest) [[ $VERSION != *-next.* ]] || exit 1 ;;",
          "  next) [[ $VERSION == *-next.* ]] || exit 1 ;;",
          "  *) exit 1 ;;",
          "esac"
        ].join("\n")) ||
        !run.includes("skopeo copy \"$image\" \"docker://$REGISTRY:$VERSION\"\ncase \"$ALIAS\" in") ||
        run.includes("skopeo copy \"$image\" \"docker://$REGISTRY:latest\"")
      ) {
        problems.push(`registries: ${name} pushes latest whatever the newest release is`)
      }
    }
    const pushed = stepNamed(ghcr, "Check the archive again")
    if (
      ghcr?.outputs?.archive !== "${{ steps.check.outputs.archive }}" || pushed?.id !== "check" ||
      !/^echo "archive=\$\{checked%% \*\}" >>"\$GITHUB_OUTPUT"$/mu.test(pushed?.run ?? "")
    ) {
      problems.push("registries: ghcr does not say which archive it pushed")
    }
    if (!same(dockerHub?.needs, ["tag", "ghcr"])) {
      problems.push(`registries: docker-hub needs ${JSON.stringify(dockerHub?.needs)}`)
    }
    const compared = stepNamed(dockerHub, "Check the archive again")
    if (
      compared?.env?.PUSHED !== "${{ needs.ghcr.outputs.archive }}" ||
      !/^\[\[ \$archive == "\$PUSHED" \]\] \|\| \{ echo "::error::.*"; exit 1; \}$/mu.test(compared?.run ?? "")
    ) {
      problems.push("registries: docker-hub may push another archive than ghcr pushed")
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
  [
    "order",
    "a nightly image taken from outside main",
    replace("run: git merge-base --is-ancestor \"$GITHUB_SHA\" refs/remotes/origin/main", "run: true")
  ],
  ["trigger", "a tag pattern that takes any v tag", replace("\"v[0-9]+.[0-9]+.[0-9]+\"", "\"v*\"")],
  ["trigger", "a pattern without its last number", replace("\"v[0-9]+.[0-9]+.[0-9]+\"", "\"v[0-9]+.[0-9]+\"")],
  ["trigger", "a branch's push", replace("  push:\n    #", "  push:\n    branches: [main]\n    #")],
  ["trigger", "a pull request", replace("  release:\n    types:", "  pull_request:\n  release:\n    types:")],
  ["trigger", "a release created", replace("types: [published]", "types: [published, created]")],
  [
    "permissions",
    "the workflow writes contents",
    replace("permissions: {}\n\n# Every step", "permissions:\n  contents: write\n\n# Every step")
  ],
  [
    "permissions",
    "tag reads contents",
    replace("    permissions: {}\n    outputs:", "    permissions:\n      contents: read\n    outputs:")
  ],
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
    "tag on any release",
    replace(
      "    if: github.event_name == 'release' && github.event.repository.visibility == 'public' && startsWith(github.event.release.tag_name, 'v')",
      "    if: github.event_name == 'release'"
    )
  ],
  [
    "where",
    "tag while the repository is private",
    replace(
      "github.event_name == 'release' && github.event.repository.visibility == 'public' && ",
      "github.event_name == 'release' && "
    )
  ],
  [
    "where",
    "tag gives any v tag's version",
    replace(
      "[[ $PRERELEASE == true && $TAG =~ ^v([0-9]+\\.[0-9]+\\.[0-9]+-next\\.[0-9]{8})$ ]]",
      "[[ $PRERELEASE == true && $TAG =~ ^v(.+)$ ]]"
    )
  ],
  [
    "where",
    "a push whatever tag read",
    replace(
      "    if: github.event.repository.visibility == 'public' && needs.tag.outputs.version != ''",
      "    if: github.event.repository.visibility == 'public'",
      2
    )
  ],
  [
    "where",
    "GitHub's registry while the repository is private",
    replace(
      "    needs: tag\n    # No release pushes while the repository is private.\n    if: github.event.repository.visibility == 'public' && ",
      "    needs: tag\n    # No release pushes while the repository is private.\n    if: "
    )
  ],
  [
    "where",
    "Docker Hub while the repository is private",
    replace(
      "    needs: [tag, ghcr]\n    # No release pushes while the repository is private.\n    if: github.event.repository.visibility == 'public' && ",
      "    needs: [tag, ghcr]\n    # No release pushes while the repository is private.\n    if: "
    )
  ],
  ["where", "ghcr before tag", replace("    needs: tag\n", "")],
  [
    "where",
    "a push on our runner",
    replace(
      "    runs-on: ubuntu-24.04\n    timeout-minutes: 30\n",
      "    runs-on: [self-hosted, linux, x64, xrio-bench]\n    timeout-minutes: 30\n",
      2
    )
  ],
  [
    "where",
    "tag on our runner",
    replace(
      "    runs-on: ubuntu-24.04\n    timeout-minutes: 5\n",
      "    runs-on: [self-hosted, linux, x64, xrio-bench]\n    timeout-minutes: 5\n"
    )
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
      "          REGISTRY: docker.io/xriodev/xrio\n",
      "          TOKEN: ${{ secrets.DOCKERHUB_TOKEN }}\n          REGISTRY: docker.io/xriodev/xrio\n"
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
      "--password-stdin ghcr.io <<<\"$TOKEN\"",
      "--password-stdin ghcr.io <<<\"${{ github.token }}\""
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
    "an artifact kept on a public repository's request",
    replace("        if: github.event_name == 'push' || github.event.repository.private == true\n", "")
  ],
  [
    "order",
    "no artifact kept on a tag's push",
    replace(
      "        if: github.event_name == 'push' || github.event.repository.private == true\n",
      "        if: github.event.repository.private == true\n"
    )
  ],
  [
    "order",
    "an artifact kept unless the repository says it is public",
    replace("github.event.repository.private == true\n", "github.event.repository.visibility != 'public'\n")
  ],
  [
    "order",
    "take's check that cannot fail",
    replace("\"$version\" >\"$image/checked.txt\"\n", "\"$version\" >\"$image/checked.txt\" || true\n")
  ],
  [
    "order",
    "take's check through tee",
    replace("\"$version\" >\"$image/checked.txt\"\n", "\"$version\" | tee \"$image/checked.txt\"\n")
  ],
  ["order", "no artifact kept in a run made again", replace("          overwrite: true\n", "")],
  [
    "order",
    "the archive checked where it lies",
    replace(
      "cp -- \"/opt/xrio/images/$name/\"{xrio-image.tar,xrio-image-source.tar.xz} \"$image/\"",
      "ln -s \"/opt/xrio/images/$name/xrio-image.tar\" \"$image/xrio-image.tar\""
    )
  ],
  [
    "order",
    "the binary can be pushed without its source",
    replace("          push_source \"$source\" \"$VERSION-source\" \"$source_digest\"\n", "")
  ],
  [
    "order",
    "the latest image lacks a matching source tag",
    replace("if push_source \"$source\" \"$ALIAS-source\"", "if push_source \"$source\" \"$VERSION-source\"")
  ],
  [
    "order",
    "the released source asset is not checked",
    replace("infra/release/check-image-source-asset.sh", "infra/release/skip-image-source-asset.sh", 2)
  ],
  ["order", "no check again before the push", replace("sha256sum --check --strict SHA256SUMS", "ls SHA256SUMS", 2)],
  [
    "order",
    "a check again that cannot fail",
    replace("checked=$(python3 -B \"$GITHUB_WORKSPACE", "checked=$(true || python3 -B \"$GITHUB_WORKSPACE", 2)
  ],
  [
    "order",
    "an unpinned image pushed",
    replace(
      "--source xrio-image-source.tar.xz xrio-image.tar",
      "--unpinned --source xrio-image-source.tar.xz xrio-image.tar",
      2
    )
  ],
  [
    "order",
    "the package release digest is not checked",
    replace(" --sha256-file \"$RUNNER_TEMP/release-image.sha256\"", "")
  ],
  [
    "order",
    "the package release digest is not downloaded",
    replace("--pattern xrio-image.sha256", "--pattern SHA256SUMS")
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
  [
    "concurrency",
    "a run cancelled",
    replace("  cancel-in-progress: false\n\njobs:", "  cancel-in-progress: true\n\njobs:")
  ],
  ["shell", "no shell by default", replace("defaults:\n  run:\n    shell: bash\n", "")],
  [
    "shell",
    "a step under sh",
    replace(
      "      - name: Read the tag\n        id: read\n",
      "      - name: Read the tag\n        id: read\n        shell: sh\n"
    )
  ],
  [
    "registries",
    "latest pushed whatever the newest release",
    replace("latest) [[ $VERSION != *-next.* ]] || exit 1 ;;", "latest) : ;;")
  ],
  [
    "registries",
    "latest pushed before checking release order",
    replace(
      "          skopeo copy \"$image\" \"docker://$REGISTRY:$VERSION\"\n",
      "          skopeo copy \"$image\" \"docker://$REGISTRY:latest\"\n"
    )
  ],
  ["registries", "docker-hub beside ghcr", replace("    needs: [tag, ghcr]\n", "    needs: tag\n")],
  [
    "registries",
    "ghcr's pushes of different versions at once",
    replace("      group: registry-ghcr\n", "      group: registry-ghcr-${{ github.event.release.tag_name }}\n")
  ],
  [
    "registries",
    "docker-hub's push cancelled by the next",
    replace(
      "      group: registry-docker-hub\n      cancel-in-progress: false\n",
      "      group: registry-docker-hub\n      cancel-in-progress: true\n"
    )
  ],
  [
    "registries",
    "ghcr in no group",
    replace("    concurrency:\n      group: registry-ghcr\n      cancel-in-progress: false\n", "")
  ],
  [
    "registries",
    "ghcr in a group a request named push-ghcr shares",
    replace("      group: registry-ghcr\n", "      group: image-push-ghcr\n")
  ],
  [
    "registries",
    "ghcr says nothing of its archive",
    replace("      archive: ${{ steps.check.outputs.archive }}\n", "")
  ],
  [
    "registries",
    "docker-hub pushes an archive it has not compared",
    replace("          [[ $archive == \"$PUSHED\" ]] ||", "          [[ -n $archive ]] ||")
  ]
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

// Run the publish steps against a file-backed registry. It reads the OCI
// layout that the real wrapper produces and can fail the latest copy or reads.
const registryFixture = () => {
  const work = mkdtempSync(join(tmpdir(), "image-source-promotion-"))
  const state = join(work, "tags.json")
  const initial = { latest: "old image", "latest-source": "old source" }
  // An empty XZ stream is enough for the wrapper, which moves bytes from a checked bundle.
  const bundle = Buffer.from("/Td6WFoAAATm1rRGAAAAABzfRCEFfllZ", "base64")
  try {
    mkdirSync(join(work, "image"))
    writeFileSync(join(work, "image", "xrio-image-source.tar.xz"), bundle)
    writeFileSync(
      join(work, "skopeo"),
      `#!/usr/bin/env node
const { readFileSync, writeFileSync } = require("node:fs")
const { createHash } = require("node:crypto")
const { join } = require("node:path")
const state = process.env.FIXTURE_TAGS
const registry = JSON.parse(readFileSync(state, "utf8"))
const { tags } = registry
const save = () => writeFileSync(state, JSON.stringify(registry))
const [command, ...args] = process.argv.slice(2)
const manifestOf = (ref) => ref.includes("@")
  ? Object.values(tags).concat("old source").find((value) =>
    ref.endsWith("sha256:" + createHash("sha256").update(value).digest("hex")))
  : tags[ref.split(":").at(-1)]
if (command === "list-tags") {
  console.log(JSON.stringify({ Tags: Object.keys(tags) }))
} else if (command === "inspect") {
  const ref = args.at(-1)
  if (ref.endsWith(":latest") && registry.promotionFailed) {
    registry.readbacks += 1
    save()
    if (registry.readbacks <= Number(process.env.FIXTURE_FAILED_READS)) process.exit(1)
  }
  const manifest = manifestOf(ref)
  if (manifest === undefined) process.exit(1)
  process.stdout.write(manifest)
} else if (command === "copy") {
  const [from, to] = args.slice(-2)
  const tag = to.split(":").at(-1)
  if (tag === "latest" && process.env.FIXTURE_LATEST_AFTER_COPY !== undefined) {
    tags.latest = process.env.FIXTURE_LATEST_AFTER_COPY
    registry.promotionFailed = true
    save()
    process.exit(1)
  }
  if (from.startsWith("oci:")) {
    const [, layout, ref] = from.split(":")
    const { manifests } = JSON.parse(readFileSync(join(layout, "index.json"), "utf8"))
    const descriptor = manifests.find((entry) => entry.annotations["org.opencontainers.image.ref.name"] === ref)
    tags[tag] = readFileSync(join(layout, "blobs", "sha256", descriptor.digest.split(":")[1]), "utf8")
  } else {
    tags[tag] = from.startsWith("docker-archive:") ? "new image" : manifestOf(from)
  }
  save()
} else {
  process.exit(1)
}
`,
      { mode: 0o755 }
    )
    const cases = [
      { latest: "old image", failedReads: 0, readbacks: 1, restored: true, inconclusive: false },
      { latest: "new image", failedReads: 0, readbacks: 1, restored: false, inconclusive: false },
      { latest: "old image", failedReads: 1, readbacks: 2, restored: true, inconclusive: false },
      { latest: "new image", failedReads: 1, readbacks: 2, restored: false, inconclusive: false },
      { latest: "new image", failedReads: 2, readbacks: 2, restored: false, inconclusive: true },
      { latest: "another image", failedReads: 1, readbacks: 2, restored: false, inconclusive: true }
    ]
    for (const name of ["ghcr", "docker-hub"]) {
      const step = stepNamed(parse(text).jobs[name], "Push the image")
      // A successful nightly push sets the dated and next tags in both
      // registries while preserving the existing stable image and source.
      const version = "0.2.0-next.20261208"
      rmSync(join(work, "source-oci"), { recursive: true, force: true })
      writeFileSync(state, JSON.stringify({ tags: initial }))
      const nightly = spawnSync("bash", ["-e", "-o", "pipefail", "-c", step.run], {
        env: {
          PATH: work + ":" + process.env.PATH,
          FIXTURE_TAGS: state,
          ALIAS: "next",
          VERSION: version,
          REGISTRY: step.env.REGISTRY,
          RUNNER_TEMP: work
        },
        encoding: "utf8"
      })
      const { tags: nightlyTags } = JSON.parse(readFileSync(state, "utf8"))
      if (
        nightly.status !== 0 || nightlyTags.next !== "new image" || nightlyTags[version] !== nightlyTags.next
        || !nightlyTags["next-source"] || nightlyTags[version + "-source"] !== nightlyTags["next-source"]
        || nightlyTags.latest !== initial.latest || nightlyTags["latest-source"] !== initial["latest-source"]
      ) failures.push(`${name} did not preserve stable tags on the nightly push: ${nightly.stderr}`)
      for (const { latest, failedReads, readbacks, restored, inconclusive } of cases) {
        rmSync(join(work, "source-oci"), { recursive: true, force: true })
        writeFileSync(state, JSON.stringify({ tags: initial, promotionFailed: false, readbacks: 0 }))
        const run = spawnSync("bash", ["-e", "-o", "pipefail", "-c", step.run], {
          env: {
            ...process.env,
            PATH: work + ":" + process.env.PATH,
            FIXTURE_TAGS: state,
            FIXTURE_LATEST_AFTER_COPY: latest,
            FIXTURE_FAILED_READS: String(failedReads),
            ALIAS: "latest",
            VERSION: "0.2.0",
            REGISTRY: step.env.REGISTRY,
            RUNNER_TEMP: work
          },
          encoding: "utf8"
        })
        const registry = JSON.parse(readFileSync(state, "utf8"))
        const { tags } = registry
        const source = tags["0.2.0-source"]
        const expectedSource = restored ? initial["latest-source"] : source
        const diagnosed = run.stdout.includes("Could not confirm the registry's latest image digest after promotion.")
        if (
          run.status !== 1 || registry.readbacks !== readbacks || diagnosed !== inconclusive
          || tags.latest !== latest || tags["latest-source"] !== expectedSource
          || tags["0.2.0"] !== "new image" || !source?.includes("application/vnd.oci.image.manifest.v1+json")
        ) {
          failures.push(
            name + " did not preserve the matching latest tags on a failed promotion"
              + " (latest after copy: " + latest + ", failed reads: " + failedReads + "): "
              + JSON.stringify(registry) + "\n" + run.stdout + run.stderr
          )
        }
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}
registryFixture()

if (failures.length > 0) {
  for (const failure of failures) process.stderr.write(`FAIL: ${failure}\n`)
  process.exit(1)
}
process.stdout.write(
  `image.yml holds its ${
    Object.keys(rules).length
  } rules, and each of the ${edits.length} edits breaks the rule it names\n`
)
