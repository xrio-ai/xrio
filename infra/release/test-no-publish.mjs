// SPDX-License-Identifier: AGPL-3.0-only
// Holds every workflow of the repository to publishing only on a person's
// action: a step that publishes runs only in a job that nothing but a
// release's publishing starts, `release: published`, which a person does,
// since no workflow publishes a release.
//
// A reusable workflow or unlisted action may publish. For a shell step,
// check the run and repository scripts it names for registry uploads,
// release commands and release API writes without an explicit draft flag.
// The scan uses patterns. It skips comments, message lines and test bodies,
// and follows literal script names and working directories.
//
// A publishing job may run in a workflow triggered only by release
// publication, when its own condition begins with the release event and
// contains no OR, or when it depends on such a job and has no condition
// that overrides GitHub's default success requirement.
//
// Each edit below adds a publishing step to a job that starts on its own,
// or loosens what keeps one to a person's action, and must fail it.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parse } from "yaml"

const root = fileURLToPath(new URL("../..", import.meta.url))
const workflows = ".github/workflows"

// These actions do not publish a release, package or image. Attestation
// writes a transparency record when the repository is public.
const quiet = new Set([
  "actions/attest",
  "actions/checkout",
  "actions/download-artifact",
  "actions/setup-python",
  "actions/upload-artifact"
])
const publishers = [
  /\b(?:npm|pnpm|yarn|changeset|lerna)\b.*\bpublish\b/u,
  /\btwine\b.*\bupload\b/u,
  /\b(?:uv|poetry|flit|hatch)\b.*\bpublish\b/u,
  /\b(?:docker|podman|buildah)\b.*\bpush\b/u,
  /\bskopeo\b.*\bcopy\b/u,
  /\b(?:crane|oras)\b.*\b(?:push|copy|cp)\b/u,
  /\bgh\b.*\brelease\b.*\b(?:create|edit|upload)\b/u,
  /["']?\bdraft["']?\s*(?:=|:)\s*false\b/u
]
const statusFunction = /\b(?:always|cancelled|failure)\s*\(/u
const releaseEvent = /^\s*(?:\$\{\{\s*)?github\.event_name\s*==\s*'release'\s*(?:&&|(?:\}\})?\s*$)/u
const releaseEndpoint = /(?:[\s/"']|^)releases\b(?![\w-]|\/(?:assets|generate-notes)\b)/u
const releaseRequest = /(?:\bgh\s+api\b|\bgithub\s|\bcurl\s)/u
const writeRequest =
  /(?:-X\s*|--method[=\s]+)(?:POST|PUT|PATCH|DELETE)\b|(?:^|\s)-(?:f|F|d)(?:\s|["'])|\s--(?:data(?:-binary|-raw|-urlencode)?|field|raw-field|input|form)(?:=|\s)/u
const draftFlag = /["']?\bdraft["']?\s*(?:=|:)\s*true\b/u
const releaseBody = /\btag_name["']?\s*:/u

// A file's text as it is, or as an edit gives it.
const reader = (edited) => (path) => edited[path] ?? readFileSync(join(root, path), "utf8")
// Its lines but comments, a shell's, a script's or a document comment's, and messages.
const commands = (text) =>
  text.replace(/\\\r?\n/gu, "").split("\n").filter((line) => !/^\s*(?:#|\/\/|\*|\/\*|(?:echo|printf)\b)/u.test(line))
    .join("\n")
// Whether <path> is a test's, whose text holds what it checks as data.
const isTest = (path) => /(?:^|\/)(?:test[-_][^/]*|fixtures\/.*)$/u.test(path)

// Resolve literal working directories conservatively across shell branches.
const inside = (path) => path !== ".." && !path.startsWith("../")
const directories = (text, start) => {
  const found = new Set([start])
  for (const [, , target] of text.matchAll(/(?:^|[\s;&|(])cd\s+(["']?)([\w./-]+)\1(?=$|[\s;&|)])/gmu)) {
    const next = [...found].map((folder) => relative(root, resolve(root, folder, target))).filter((folder) =>
      inside(folder) && existsSync(join(root, folder)) && statSync(join(root, folder)).isDirectory()
    )
    for (const folder of next) found.add(folder)
  }
  return found
}

// Repository scripts can be named relative to the step or a calling script.
const namedFiles = (text, folders) =>
  [...text.matchAll(/(?:[\w.-]+\/)*[\w.-]+\.(?:sh|mjs|py|ts)\b/gu)].flatMap(([written]) => {
    const parts = written.split("/")
    return parts.flatMap((_, index) => [...folders].map((folder) => join(folder, parts.slice(index).join("/")))).filter(
      (path) => inside(path) && existsSync(join(root, path)) && statSync(join(root, path)).isFile()
    )
  })

const publishes = (line, previous, path) => {
  if (publishers.some((publisher) => publisher.test(line))) return true
  const request = releaseRequest.test(line) && releaseEndpoint.test(line) && writeRequest.test(line)
  if (!request) return false
  if (draftFlag.test(line)) return false
  // create_draft writes this request body immediately before sending that file.
  const sharedDraft = path === "infra/release/github-api.sh"
    && previous.includes("JSON.stringify(") && releaseBody.test(previous) && draftFlag.test(previous)
    && line.includes(">\"$request\"") && line.includes("--data-binary \"@$request\"")
  return !sharedDraft
}

// Where a run or a script it reaches can publish.
const publishingLine = (run, directory, read) => {
  const seen = new Set()
  const pending = [{ path: "", directory }]
  while (pending.length > 0) {
    const { path, directory: workingDirectory } = pending.shift()
    const script = commands(path ? read(path) : run)
    const lines = script.split("\n")
    if (!isTest(path)) {
      const match = lines.find((line, index) => publishes(line, lines[index - 1] ?? "", path))
      if (match !== undefined) return `${path || "the run"}: ${match.trim()}`
    }
    if (path === "" || /\.(?:sh|mjs|py)$/u.test(path)) {
      for (const folder of directories(script, workingDirectory)) {
        for (const named of namedFiles(script, new Set([folder, dirname(path), ""]))) {
          const key = JSON.stringify([named, folder])
          if (seen.has(key)) continue
          seen.add(key)
          pending.push({ path: named, directory: folder })
        }
      }
    }
  }
  return undefined
}

// Why <step> publishes, or may, or undefined where it does not.
const publishing = (step, directory, read) => {
  if (typeof step?.uses === "string") {
    return quiet.has(step.uses.split("@")[0]) ? undefined : `it uses ${step.uses}`
  }
  return typeof step?.run === "string"
    ? publishingLine(step.run, step["working-directory"] ?? directory, read)
    : undefined
}

// The publishing steps of every workflow that run on more than a release's
// publishing, as "<file>: <job>, step <n>", with the files <edited> gives.
const problems = (edited = {}) => {
  const read = reader(edited)
  const found = []
  const files = readdirSync(join(root, workflows)).filter((name) => /\.ya?ml$/u.test(name))
  for (const file of files) {
    const workflow = parse(read(`${workflows}/${file}`))
    const on = workflow.on ?? workflow[true]
    const onlyPublished = JSON.stringify(on) === JSON.stringify({ release: { types: ["published"] } })
    const releaseTypes = on?.release?.types
    const publishedAlone = Array.isArray(releaseTypes) && releaseTypes.length === 1 && releaseTypes[0] === "published"
    const jobs = workflow.jobs ?? {}
    const gated = new Map()
    const isGated = (name) => {
      if (gated.has(name)) return gated.get(name)
      gated.set(name, false)
      const job = jobs[name] ?? {}
      const condition = typeof job.if === "string" ? job.if : ""
      const needs = [job.needs ?? []].flat()
      const result = onlyPublished
        || (publishedAlone && releaseEvent.test(condition) && !condition.includes("||"))
        || (!statusFunction.test(condition) && needs.some((need) => isGated(need)))
      gated.set(name, result)
      return result
    }
    for (const [name, job] of Object.entries(jobs)) {
      if (isGated(name)) continue
      if (typeof job.uses === "string") found.push(`${file}: ${name} calls ${job.uses}`)
      const directory = job.defaults?.run?.["working-directory"] ?? workflow.defaults?.run?.["working-directory"] ?? ""
      for (const [index, step] of (job.steps ?? []).entries()) {
        const why = publishing(step, directory, read)
        if (why !== undefined) found.push(`${file}: ${name}, step ${index + 1}: ${why}`)
      }
    }
  }
  return found
}

const text = (path) => readFileSync(join(root, path), "utf8")
// Each edit: what it does, the file, the text it replaces and its replacement.
const edits = [
  [
    "npm publish in the package release's draft job",
    `${workflows}/package-release.yml`,
    "      - name: Upload the packages to a draft release\n",
    "      - run: npm publish \"$RUNNER_TEMP/release/files/xrio-dev.tgz\"\n      - name: Upload the packages to a draft release\n"
  ],
  [
    "pnpm publish in CI",
    `${workflows}/ci.yml`,
    "      - run: node infra/release/test-release-workflow.mjs\n",
    "      - run: pnpm --filter xrio-dev publish --no-git-checks\n      - run: node infra/release/test-release-workflow.mjs\n"
  ],
  [
    "twine upload in the package release",
    `${workflows}/package-release.yml`,
    "      - name: Upload the packages to a draft release\n",
    "      - run: uv run twine upload dist/*\n      - name: Upload the packages to a draft release\n"
  ],
  [
    "an action that publishes to PyPI",
    `${workflows}/package-release.yml`,
    "      - name: Upload the packages to a draft release\n",
    "      - uses: pypa/gh-action-pypi-publish@0000000000000000000000000000000000000000\n      - name: Upload the packages to a draft release\n"
  ],
  [
    "a release published by gh",
    `${workflows}/release.yml`,
    "      - name: Say why no attestation is made\n",
    "      - run: gh release edit \"$GITHUB_REF_NAME\" --draft=false\n      - name: Say why no attestation is made\n"
  ],
  [
    "the draft's helper sending a release as no draft",
    "infra/release/github-api.sh",
    "body, draft: true, prerelease: false",
    "body, draft: false, prerelease: false"
  ],
  [
    "the draft helper omitting the draft field",
    "infra/release/github-api.sh",
    "body, draft: true, prerelease: false",
    "body, prerelease: false"
  ],
  [
    "a release made with REST request fields",
    `${workflows}/package-release.yml`,
    "      - name: Upload the packages to a draft release\n",
    "      - run: gh api \"repos/$GITHUB_REPOSITORY/releases\" -f tag_name=v0.1.0\n"
    + "      - name: Upload the packages to a draft release\n"
  ],
  [
    "a release published with a REST draft field",
    `${workflows}/package-release.yml`,
    "      - name: Upload the packages to a draft release\n",
    "      - run: gh api -X PATCH \"repos/$GITHUB_REPOSITORY/releases/1\" -F draft=false\n"
    + "      - name: Upload the packages to a draft release\n"
  ],
  [
    "a reusable workflow called on a tag push",
    `${workflows}/package-release.yml`,
    "\njobs:\n",
    "\njobs:\n  publish:\n    uses: ./.github/workflows/publish.yml\n"
  ],
  [
    "a negated release condition",
    `${workflows}/image.yml`,
    "    if: github.event_name == 'release' && github.event.repository.visibility == 'public' && startsWith(github.event.release.tag_name, 'v')",
    "    if: ${{ !(github.event_name == 'release') && github.event.repository.visibility == 'public' && startsWith(github.event.release.tag_name, 'v') }}"
  ],
  [
    "the image pushed on the tag's push",
    `${workflows}/image.yml`,
    "      - name: Keep the archive\n",
    "      - run: skopeo copy \"docker-archive:$RUNNER_TEMP/image/xrio-image.tar\" docker://ghcr.io/xrio-dev/xrio:next\n      - name: Keep the archive\n"
  ],
  [
    "the image's pushes on a release's making as well as its publishing",
    `${workflows}/image.yml`,
    "    types: [published]\n",
    "    types: [published, created]\n"
  ],
  [
    "the image's tag job asking for no event",
    `${workflows}/image.yml`,
    "    if: github.event_name == 'release' && ",
    "    if: "
  ],
  [
    "the image's tag job read on any event but the release's",
    `${workflows}/image.yml`,
    "    if: github.event_name == 'release' && ",
    "    if: github.event_name == 'push' || github.event_name == 'release' && "
  ],
  [
    "GitHub's registry pushed however the tag job ended",
    `${workflows}/image.yml`,
    "    if: github.event.repository.visibility == 'public' && needs.tag.outputs.version != ''\n    # One push to this registry at a time, whatever the version, so",
    "    if: always() && github.event.repository.visibility == 'public' && needs.tag.outputs.version != ''\n    # One push to this registry at a time, whatever the version, so"
  ]
]

const packageWorkflow = `${workflows}/package-release.yml`
const uploadStep = "      - name: Upload the packages to a draft release\n"
const nestedPublish = {
  [packageWorkflow]: text(packageWorkflow).replace(
    uploadStep,
    "      - run: cd infra && cd release && bash check-sums.sh\n" + uploadStep
  ),
  "infra/release/check-sums.sh": "npm publish packed.tgz\n"
}
const apiDraft = {
  [packageWorkflow]: text(packageWorkflow).replace(
    uploadStep,
    "      - run: gh api \"repos/$GITHUB_REPOSITORY/releases\" -F draft=true -f tag_name=v0.1.0\n" + uploadStep
  )
}
const failures = problems().map((problem) =>
  `a step that publishes runs on more than a release's publishing: ${problem}`
)
for (const [what, path, from, to] of edits) {
  const original = text(path)
  if (!original.includes(from)) {
    failures.push(`the edit "${what}": its text is no longer in ${path}`)
  } else if (problems({ [path]: original.replace(from, to) }).length === 0) {
    failures.push(`the edit "${what}" passes, though it lets a step publish on its own`)
  }
}
if (
  !problems(nestedPublish).some((problem) =>
    problem.includes("draft, step 4: infra/release/check-sums.sh: npm publish")
  )
) {
  failures.push("a script reached after cd can publish")
}
if (problems(apiDraft).length !== 0) failures.push("an explicit API request for a draft is refused")
if (failures.length > 0) {
  for (const failure of failures) process.stderr.write(`FAIL: ${failure}\n`)
  process.exit(1)
}
process.stdout.write(
  `No workflow publishes but on a person's action, and each of ${edits.length + 1} edits that would is refused\n`
)
