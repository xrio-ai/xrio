// SPDX-License-Identifier: AGPL-3.0-only
// Holds every workflow of the repository to publishing only on a person's
// action: a step that publishes runs only in a job that nothing but a
// release's publishing starts, `release: published`, which a person does,
// since no workflow publishes a release.
//
// A step publishes when it uses an action not listed below as one that
// publishes nothing, since an action can publish; or when its run, a script
// of the repository that run names, or one such a script names in turn,
// holds a command below that publishes: a package to npm or PyPI, an image
// to a registry, a GitHub release made or edited by gh, or a release sent
// to GitHub's API as no draft. Comment lines are not read, nor lines that
// start with echo or printf, which print a message, as check-draft.sh's
// line that tells a person how to publish; nor the text of a test, a file
// whose name starts with test- or test_ or one under a fixtures/ folder,
// which holds such commands as data, though the scripts a test names are
// read. A stated limit: a command a message line also runs, as after a
// semicolon, is not seen, and nor is one a test runs itself. A job runs only
// on a release's publishing when its workflow starts on nothing else; when
// its own condition asks for that event and holds no `||`; or when it needs
// such a job and its condition holds no status function, always(),
// cancelled() or failure(), so that GitHub skips it with that job.
//
// Each edit below adds a publishing step to a job that starts on its own,
// or loosens what keeps one to a person's action, and must fail it.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parse } from "yaml"

const root = fileURLToPath(new URL("../..", import.meta.url))
const workflows = ".github/workflows"

// The actions that publish nothing, by name, whatever commit they are pinned to.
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
  /["']?\bdraft["']?\s*:\s*false\b/u
]
const statusFunction = /\b(?:always|cancelled|failure)\s*\(/u
const releaseEvent = /\bgithub\.event_name\s*==\s*'release'/u

// A file's text as it is, or as an edit gives it.
const reader = (edited) => (path) => edited[path] ?? readFileSync(join(root, path), "utf8")
// Its lines but comments, a shell's, a script's or a document comment's, and messages.
const commands = (text) =>
  text.split("\n").filter((line) => !/^\s*(?:#|\/\/|\*|\/\*|(?:echo|printf)\b)/u.test(line)).join("\n")
// Whether <path> is a test's, whose text holds what it checks as data.
const isTest = (path) => /(?:^|\/)(?:test[-_][^/]*|fixtures\/.*)$/u.test(path)

// The repository's files <text> names by a path ending in a script's
// extension, read against the root and against <from>'s folder, with any
// of its first folders left out, as `$here/github-api.sh` names a file.
const namedFiles = (text, from) =>
  [...text.matchAll(/(?:[\w.-]+\/)*[\w.-]+\.(?:sh|mjs|py|ts)\b/gu)].flatMap(([written]) => {
    const parts = written.split("/")
    const candidates = parts.flatMap((_, index) => {
      const tail = parts.slice(index).join("/")
      return [tail, join(dirname(from), tail)]
    })
    const found = candidates.map((path) => relative(root, resolve(root, path))).find((path) =>
      !path.startsWith("..") && existsSync(join(root, path)) && statSync(join(root, path)).isFile()
    )
    return found === undefined ? [] : [found]
  })

// Where <run>, or a script it names, or one a shell, Node or Python script
// names in turn, publishes, as "<file>: <line>", or undefined where none does.
const publishingLine = (run, read) => {
  const seen = new Set()
  const pending = namedFiles(run, "")
  const texts = [["the run", commands(run)]]
  while (pending.length > 0) {
    const path = pending.shift()
    if (seen.has(path)) continue
    seen.add(path)
    const text = commands(read(path))
    if (!isTest(path)) texts.push([path, text])
    if (/\.(?:sh|mjs|py)$/u.test(path)) pending.push(...namedFiles(text, path))
  }
  for (const [where, text] of texts) {
    const line = text.split("\n").find((each) => publishers.some((publisher) => publisher.test(each)))
    if (line !== undefined) return `${where}: ${line.trim()}`
  }
  return undefined
}

// Why <step> publishes, or may, or undefined where it does not.
const publishing = (step, read) => {
  if (typeof step?.uses === "string") {
    return quiet.has(step.uses.split("@")[0]) ? undefined : `it uses ${step.uses}`
  }
  return typeof step?.run === "string" ? publishingLine(step.run, read) : undefined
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
      for (const [index, step] of (job.steps ?? []).entries()) {
        const why = publishing(step, read)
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
if (failures.length > 0) {
  for (const failure of failures) process.stderr.write(`FAIL: ${failure}\n`)
  process.exit(1)
}
process.stdout.write(
  `No workflow publishes but on a person's action, and each of ${edits.length} edits that would is refused\n`
)
