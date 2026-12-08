// SPDX-License-Identifier: AGPL-3.0-only
// Holds every workflow of the repository to publishing only on a person's
// action: a step that publishes runs only after release publication or in
// the dedicated manual package publishing workflow. No workflow publishes
// a GitHub release.
//
// An unlisted action may create a release. Local reusable workflows are
// checked in the caller's event context. For a shell step,
// check the run and repository scripts it names for registry uploads,
// release commands and release API writes without an explicit draft flag.
// The scan reads literal commands by Bash's syntax and npm's own option
// definitions. It skips comments, quoted message text and
// JavaScript and Python test bodies, and follows literal script names in
// literal working directories. It does not resolve computed paths, commands
// built through eval or variables, or non-literal strings passed to sh -c
// or bash -c. It does not follow subprocess commands in JavaScript or Python
// test bodies. npm Trusted Publishing grants staging and npm's interactive
// approval controls publication.
//
// A publishing job may run in a workflow triggered only by release
// publication, when its own condition begins with the release event and
// contains no OR, or when it depends on such a job and has no condition
// that overrides GitHub's default success requirement.
//
// Each edit below adds a publishing step to a job that starts on its own,
// or loosens what keeps one to a person's action, and must fail it.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parse } from "yaml"
import { commandLines, shellCommands, shellRedirection } from "../ci-runner/shell-commands.mjs"

const root = fileURLToPath(new URL("../..", import.meta.url))
const guard = relative(root, fileURLToPath(import.meta.url))
const workflows = ".github/workflows"
const manualPackages = "publish-packages.yml"

// Parse the argument words using the npm bundled with the pinned Node runtime.
// Loading its definitions and parser does not load npm configuration.
const npmManifest = process.platform === "win32"
  ? "node_modules/npm/package.json"
  : "../lib/node_modules/npm/package.json"
const requireNpm = createRequire(resolve(dirname(process.execPath), npmManifest))
const { definitions, shorthands } = requireNpm("@npmcli/config/lib/definitions")
const { typeDefs } = requireNpm("@npmcli/config")
const { lib: npmOptions } = requireNpm("nopt")
const { deref: npmCommandName } = requireNpm("./lib/utils/cmd-list.js")
const npmOptionDefinitions = {
  types: Object.fromEntries(Object.entries(definitions).map(([name, definition]) => [name, definition.type])),
  shorthands,
  typeDefs
}

// These actions do not publish a release, package or image. Attestation
// writes a transparency record when the repository is public.
const quiet = new Set([
  "actions/attest",
  "actions/checkout",
  "actions/download-artifact",
  "actions/setup-python",
  "actions/upload-artifact"
])
const registryPublishers = [
  /\b(?:npm|pnpm|yarn|changeset|lerna)\b.*\bpublish\b/u,
  /\btwine\b.*\bupload\b/u,
  /\b(?:uv|poetry|flit|hatch)\b.*\bpublish\b/u,
  /\b(?:docker|podman|buildah)\b.*\bpush\b/u,
  /\bskopeo\b.*\bcopy\b/u,
  /\b(?:crane|oras)\b.*\b(?:push|copy|cp)\b/u
]
const statusFunction = /\b(?:always|cancelled|failure|success)\s*\(/u
const releaseEvent = /^\s*(?:\$\{\{\s*)?github\.event_name\s*==\s*'release'\s*(?:&&|(?:\}\})?\s*$)/u
const releaseEndpoint = /(?:[\s/"']|^)releases\b(?![\w-]|\/(?:assets|generate-notes)\b)/u
const releaseRequest = /(?:\bgh\s+api\b|\bgithub\s|\bcurl\s)/u
const writeRequest =
  /(?:-X\s*|--(?:method|request)[=\s]+)(?:POST|PUT|PATCH|DELETE)\b|(?:^|\s)-(?:f|F|d)(?:\s|["'])|\s--(?:json|data(?:-ascii|-binary|-raw|-urlencode)?|field|raw-field|input|form(?:-string)?)(?:=|\s)/u
const releaseCommand = /\bgh\s+release\s+(?:create|edit|upload)\b/u
const sharedDraftBody =
  /^\s*console\.log\(JSON\.stringify\(\{ tag_name: tag, name: tag, body, draft: true, prerelease: prerelease === "true" \}\)\)\s*$/u
const shellRedirectionWord = `(?:\\d+|\\{[A-Za-z_]\\w*\\})?(?:${shellRedirection.source})`
const plainShellWord = /(?:\\.|[^\s"';&|<>\\]+|"(?:\\.|[^"\\])*"|'[^']*')+/u
const shellArgument = new RegExp(`${shellRedirectionWord}|${plainShellWord.source}`, "gu")
const isShellRedirection = new RegExp(`^(?:${shellRedirectionWord})$`, "u")
const npmFixtureCall = [
  "env -i PATH=\"$PATH\" HOME=\"$work/home\"",
  "NPM_CONFIG_REGISTRY=https://registry.invalid/ NPM_CONFIG_OFFLINE=true HTTPS_PROXY=http://127.0.0.1:1",
  "REAL_NPM=\"$real_npm\" NPM_CALLS=\"$work/calls\" NPM_INTEGRITY=\"$1\"",
  "NPM_STATE=\"${2:-older}\" NPM_LATEST=\"$work/latest\" NPM_NEXT=\"$work/next\" NPM_OLDER_UPLOADS=\"$work/older-uploads\"",
  "bash \"$here/publish-npm.sh\" \"${3:-v0.1.0}\" \"$work/packages\" >\"$work/stdout\" 2>\"$work/stderr\""
].join(" ")
const packageWorkflowTest = "infra/release/test-publish-packages-workflow.mjs"
const readNpmPublisher =
  "const npmCommands = commandText(readFileSync(new URL(\"publish-npm.sh\", import.meta.url), \"utf8\"))"

// A file's text as it is, or as an edit gives it.
const reader = (edited) => (path) => edited[path] ?? readFileSync(join(root, path), "utf8")
// Whether <path> is a test's, whose text holds what it checks as data.
const isTestData = (path) => /(?:^|\/)(?:test[-_][^/]*\.(?:mjs|py|ts)|fixtures\/.*)$/u.test(path)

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

// Read a literal option value as one shell word. Phrases inside a notes
// argument cannot count as flags or as top-level properties.
const optionValues = (words, names) =>
  words.flatMap((word, index) => {
    const [option] = word.split("=", 1)
    if (!names.includes(option)) return []
    return [word === option ? words[index + 1] ?? "" : word.slice(option.length + 1)]
  })

const shellWord = (word) =>
  word.replace(/"(?:\\.|[^"\\])*"|'[^']*'|\\./gu, (part) => {
    if (part.startsWith("\"")) return part.slice(1, -1).replace(/\\([$`"\\])/gu, "$1")
    return part.startsWith("'") ? part.slice(1, -1) : part.slice(1)
  })
const shellArguments = (line) =>
  [...line.matchAll(shellArgument)].map(([word]) => word).filter((word, index, words) =>
    !isShellRedirection.test(word) && !isShellRedirection.test(words[index - 1] ?? "")
  )
const shellWords = (line) => shellArguments(line).map(shellWord)
const shellPrefixes = new Set([
  "!",
  "if",
  "then",
  "elif",
  "else",
  "while",
  "until",
  "do",
  "command",
  "exec",
  "time"
])
const envOptionsWithValues = new Set([
  "-a",
  "--argv0",
  "-C",
  "--chdir",
  "-f",
  "--file",
  "-S",
  "--split-string",
  "-u",
  "--unset"
])

const commandWord = (words) => {
  let throughEnv = false
  for (let index = 0; index < words.length; index++) {
    const word = words[index]
    if (/(?:^|\/)env$/u.test(word)) {
      throughEnv = true
    } else if (throughEnv && envOptionsWithValues.has(word)) {
      index += 1
    } else if (!shellPrefixes.has(word) && !/^(?:-|[A-Za-z_]\w*=)/u.test(word)) {
      return index
    }
  }
  return -1
}

// Re-read shell source passed as a literal argument to -c. The quoting
// marks data for the outer shell, which the inner shell executes as code.
const literalShellSource = (command) => {
  const argumentsAsWritten = shellArguments(command)
  const words = argumentsAsWritten.map(shellWord)
  const shell = commandWord(words)
  if (!/(?:^|\/)(?:bash|sh)$/u.test(words[shell] ?? "")) return undefined
  const option = words.findIndex((word, index) => index > shell && /^-[a-z]*c[a-z]*$/u.test(word))
  const sourceIndex = option + (words[option + 1] === "--" ? 2 : 1)
  const source = argumentsAsWritten[sourceIndex]
  return option >= 0 && /^(?:'[^']*'|"(?:\\.|[^"$`\\])*"|\\.|[^\s"'`$\\])+$/u.test(source ?? "")
    ? words[sourceIndex]
    : undefined
}

function* commandsIn(line) {
  for (const command of shellCommands(line)) {
    yield command
    const source = literalShellSource(command)
    if (source !== undefined) yield* commandsIn(source)
  }
}

const asksForDraft = (line) => {
  const words = shellWords(line)
  const fields = optionValues(words, ["-F", "--field"])
  const rawFields = optionValues(words, ["-f", "--raw-field"])
  const draftFields = fields.filter((field) => field.startsWith("draft="))
  const bodies = optionValues(words, ["--json", "--data", "--data-raw", "--data-binary", "-d", "--input"])
  if (draftFields.length > 0) {
    return draftFields.length === 1 && draftFields[0] === "draft=true" && bodies.length === 0
      && !rawFields.some((field) => field.startsWith("draft="))
  }
  if (bodies.length !== 1 || fields.length !== 0 || rawFields.length !== 0) return false
  try {
    return JSON.parse(bodies[0])?.draft === true
  } catch {
    return false
  }
}

// Match literal shell arguments, including npm's unambiguous abbreviations.
// The registry's interactive approval is the only way a stage goes public.
const publishesNpm = (command, gated) => {
  const words = shellWords(command)
  const executable = commandWord(words)
  const npm = /(?:^|\/)node$/u.test(words[executable] ?? "") ? executable + 1 : executable
  if (!/(?:^|\/)(?:npm|npm-cli\.js)$/u.test(words[npm] ?? "")) return false
  const [verb, subcommand] = npmOptions.nopt(words.slice(npm + 1), npmOptionDefinitions).argv.remain
  const name = npmCommandName(verb)
  return name === "publish" || (name === "stage" && (subcommand === "approve" || (!gated && subcommand === "publish")))
}

const publishesRelease = (line, previous, path, gated = true) => {
  // A literal executable can be made from adjacent quoted or escaped parts.
  if (!/\b(?:npm|bash|sh|gh|github|curl)\b/u.test(line.replace(/['"\\]/gu, ""))) return false
  for (const command of commandsIn(line)) {
    if (publishesNpm(command, gated)) return true
    if (!releaseRequest.test(command) || !releaseEndpoint.test(command) || !writeRequest.test(command)) {
      if (releaseCommand.test(command)) return true
      continue
    }
    // create_draft writes this body immediately before sending that file.
    const sharedDraft = path === "infra/release/github-api.sh"
      && [previous, ...line.split("\n")].some((part) => sharedDraftBody.test(part))
      && line.includes(">\"$request\"") && command.includes("--data-binary \"@$request\"")
    if (!sharedDraft && !asksForDraft(command)) return true
  }
  return false
}

// Where a run or a script it reaches can publish.
const publishingLine = (run, directory, read, gated) => {
  const seen = new Set()
  const pending = [{ path: "", directory }]
  while (pending.length > 0) {
    const { path, directory: workingDirectory } = pending.shift()
    // The guard reads its examples as text and never executes them.
    if (path === guard) continue
    const lines = commandLines(path ? read(path) : run, path)
      // The fixture calls the publisher with its stand-in and no credentials.
      .filter((line) =>
        path !== "infra/release/test-publish-npm.sh" || line.trim().replace(/\s+/gu, " ") !== npmFixtureCall
      )
      // The workflow test reads the publisher as text.
      .filter((line) => path !== packageWorkflowTest || line !== readNpmPublisher)
      // Ignore the asserted message, keeping any commands after grep.
      .map((line) =>
        path === "infra/release/test-check-draft.sh"
          ? line.replace(/^(\s*grep -qF )"Every check passed\. Publish the draft now,[^"`$]*\$tag[^"`$]*"/u, "$1\"\"")
          : line
      )
    const script = lines.join("\n")
    if (!isTestData(path)) {
      const match = lines.find((line, index) =>
        publishesRelease(line, lines[index - 1] ?? "", path, gated)
        || (!gated && registryPublishers.some((publisher) => publisher.test(line)))
      )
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
const publishing = (step, directory, read, gated) => {
  if (typeof step?.uses === "string") {
    return quiet.has(step.uses.split("@")[0]) ? undefined : `it calls an action that may create a release: ${step.uses}`
  }
  return typeof step?.run === "string"
    ? publishingLine(step.run, step["working-directory"] ?? directory, read, gated)
    : undefined
}

// The publishing steps of every workflow that run on more than a person's
// action, as "<file>: <job>, step <n>", with the files <edited> gives.
const problems = (edited = {}) => {
  const read = reader(edited)
  const found = []
  const files = new Set([
    ...readdirSync(join(root, workflows)).filter((name) => /\.ya?ml$/u.test(name)),
    ...Object.keys(edited).flatMap((path) => {
      const match = /^\.github\/workflows\/([\w.-]+\.ya?ml)$/u.exec(path)
      return match ? [match[1]] : []
    })
  ])
  const workflowsByName = new Map([...files].map((file) => [file, parse(read(`${workflows}/${file}`))]))
  const scan = (file, ancestors, inheritedGate) => {
    if (ancestors.includes(file)) {
      found.push(`${file}: it calls itself through ${ancestors.join(", ")}`)
      return
    }
    const workflow = workflowsByName.get(file)
    const on = workflow.on ?? workflow[true]
    const direct = ancestors.length === 0
    const onlyPublished = direct && JSON.stringify(on) === JSON.stringify({ release: { types: ["published"] } })
    const onlyDispatched = direct && file === manualPackages && Object.keys(on ?? {}).length === 1
      && Object.hasOwn(on, "workflow_dispatch")
    const releaseTypes = on?.release?.types
    const publishedAlone = direct
      && Array.isArray(releaseTypes) && releaseTypes.length === 1 && releaseTypes[0] === "published"
    const jobs = workflow.jobs ?? {}
    const gates = new Map()
    const isGated = (name) => {
      if (gates.has(name)) return gates.get(name)
      gates.set(name, false)
      const job = jobs[name] ?? {}
      const condition = typeof job.if === "string" ? job.if : ""
      const needs = [job.needs ?? []].flat()
      const result = inheritedGate || onlyPublished || onlyDispatched
        || (publishedAlone && releaseEvent.test(condition) && !condition.includes("||"))
        || (!statusFunction.test(condition) && needs.some((need) => isGated(need)))
      gates.set(name, result)
      return result
    }
    for (const [name, job] of Object.entries(jobs)) {
      const gatedByPublication = isGated(name)
      if (typeof job.uses === "string") {
        const target = /^\.\/\.github\/workflows\/([\w.-]+\.ya?ml)$/u.exec(job.uses)?.[1]
        if (target !== undefined && workflowsByName.has(target)) {
          scan(target, [...ancestors, file], gatedByPublication)
        } else {
          found.push(`${file}: ${name} calls an unverified reusable workflow: ${job.uses}`)
        }
      }
      const directory = job.defaults?.run?.["working-directory"] ?? workflow.defaults?.run?.["working-directory"] ?? ""
      for (const [index, step] of (job.steps ?? []).entries()) {
        const why = publishing(step, directory, read, gatedByPublication)
        if (why !== undefined) found.push(`${file}: ${name}, step ${index + 1}: ${why}`)
      }
    }
  }
  for (const [file, workflow] of workflowsByName) {
    const on = workflow.on ?? workflow[true]
    const events = typeof on === "string" ? [on] : Array.isArray(on) ? on : Object.keys(on ?? {})
    if (events.length === 1 && events[0] === "workflow_call") continue
    scan(file, [], false)
  }
  return found
}

const text = (path) => readFileSync(join(root, path), "utf8")
// Each edit: what it does, the file, the text it replaces and its replacement.
const edits = [
  [
    "npm and PyPI publication also started by a tag push",
    `${workflows}/${manualPackages}`,
    "on:\n",
    "on:\n  push:\n    tags: ['v*']\n"
  ],
  [
    "npm and PyPI publication also callable by another workflow",
    `${workflows}/${manualPackages}`,
    "on:\n",
    "on:\n  workflow_call:\n"
  ],
  [
    "a workflow approves an npm stage even after manual dispatch",
    `${workflows}/${manualPackages}`,
    "      - name: Publish the Python wheel and source archive\n",
    "      - run: npm stage approve staged-id\n      - name: Publish the Python wheel and source archive\n"
  ],
  [
    "an npm approval with a registry option before the command",
    `${workflows}/${manualPackages}`,
    "      - name: Publish the Python wheel and source archive\n",
    "      - run: npm --registry=https://registry.npmjs.org/ stage approve staged-id\n      - name: Publish the Python wheel and source archive\n"
  ],
  [
    "the Python upload step also publishes directly to npm",
    `${workflows}/${manualPackages}`,
    "          uv --no-config publish",
    "          npm publish release.tgz\n          uv --no-config publish"
  ],
  [
    "the npm helper uses npm's direct publish alias",
    "infra/release/publish-npm.sh",
    "set -euo pipefail\n",
    "set -euo pipefail\nnpm pub release.tgz\n"
  ],
  [
    "the npm helper approves a stage with a quoted command word",
    "infra/release/publish-npm.sh",
    "set -euo pipefail\n",
    "set -euo pipefail\nnpm 'stage' approve staged-id\n"
  ],
  [
    "the npm helper approves using an abbreviated stage command and a separate registry value",
    "infra/release/publish-npm.sh",
    "set -euo pipefail\n",
    "set -euo pipefail\nnpm --registry https://registry.npmjs.org/ stag approve staged-id\n"
  ],
  ...[
    ["direct npm publication after a separate option value", "npm --fetch-retries 0 publish release.tgz"],
    ["npm approval after a separate option value", "npm --fetch-retries 0 stage approve staged-id"],
    ["npm approval in a subshell", "(npm stage approve staged-id)"],
    ["npm approval in a brace group", "{ npm stage approve staged-id; }"],
    ["npm approval in a command substitution", "echo \"$(npm stage approve staged-id)\""],
    ["npm approval in a backtick substitution", "echo \"`npm stage approve staged-id`\""],
    ["npm approval in a literal shell command", "bash -c 'npm stage approve staged-id'"],
    ["npm approval after an input redirection", "</dev/null npm stage approve staged-id"],
    ["npm approval after an output redirection", ">/dev/null npm stage approve staged-id"],
    ["npm approval with a redirection among the arguments", "npm stage </dev/null approve staged-id"],
    ["npm approval after clearing an environment variable", "env -u NODE_OPTIONS npm stage approve staged-id"],
    ["npm approval after env changes the directory", "env --chdir /tmp npm stage approve staged-id"],
    [
      "npm approval in a case arm inside a command substitution",
      "echo \"$(case ready in ready) npm stage approve staged-id;; esac)\""
    ],
    ["npm approval in a literal Bash command after the option boundary", "bash -c -- 'npm stage approve staged-id'"],
    ["npm approval in a literal sh command after the option boundary", "sh -c -- 'npm stage approve staged-id'"]
  ].map(([name, command]) => [
    name,
    "infra/release/publish-npm.sh",
    "set -euo pipefail\n",
    `set -euo pipefail\n${command}\n`
  ]),
  [
    "the workflow test executes the publisher it usually reads",
    packageWorkflowTest,
    readNpmPublisher,
    "spawnSync(\"bash\", [new URL(\"publish-npm.sh\", import.meta.url).pathname])"
  ],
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
    "body, draft: true, prerelease: prerelease === \"true\"",
    "body, draft: false, prerelease: prerelease === \"true\""
  ],
  [
    "the draft helper omitting the draft field",
    "infra/release/github-api.sh",
    "body, draft: true, prerelease: prerelease === \"true\"",
    "body, prerelease: prerelease === \"true\""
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
    "GitHub's registry pushed when the release gate did not pass",
    `${workflows}/image.yml`,
    "    if: github.event.repository.visibility == 'public' && needs.tag.outputs.version != ''\n    # One push to this registry at a time, whatever the version, so",
    "    if: \"!success()\"\n    # One push to this registry at a time, whatever the version, so"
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
const withBeforeUpload = (run) => ({
  [packageWorkflow]: text(packageWorkflow).replace(
    uploadStep,
    `      - run: |\n${run.split("\n").map((line) => "          " + line).join("\n")}\n${uploadStep}`
  )
})
const publicationWorkflow = `${workflows}/release-list.yml`
const publicationAnchor = "      - name: Write the list to the release-list branch"
const releaseEndpointInShell = "\"https://api.github.com/repos/$GITHUB_REPOSITORY/releases\""
const releaseRequestBody = `curl ${releaseEndpointInShell} --json`
/** @type {Array<[string, Record<string, string>]>} */
const apiCases = [
  [
    "a release with a JSON request and implicit POST",
    withBeforeUpload(`${releaseRequestBody} '{"tag_name":"v0.1.0"}'`)
  ],
  [
    "draft wording in release notes",
    withBeforeUpload(`${releaseRequestBody} '{"tag_name":"v0.1.0","body":"draft: true"}'`)
  ],
  [
    "a draft flag in another command",
    withBeforeUpload(`${releaseRequestBody} '{"draft":true}' && ${releaseRequestBody} '{"tag_name":"v0.1.0"}'`)
  ],
  ["a publishing command after a message", withBeforeUpload("echo \"Publishing package\" && npm publish packed.tgz")],
  [
    "a test wrapper calls the real publishing script",
    {
      ...withBeforeUpload("bash infra/release/test-prepare-package-publish.sh"),
      "infra/release/test-prepare-package-publish.sh": "bash infra/release/publish-npm.sh v0.1.0 packages"
    }
  ],
  [
    "a release event that publishes another release",
    {
      [publicationWorkflow]: text(publicationWorkflow).replace(
        publicationAnchor,
        "      - run: gh release edit v0.1.0 --draft=false\n      - name: Write the list to the release-list branch"
      )
    }
  ],
  [
    "a test wrapper runs a registry command",
    {
      ...withBeforeUpload("bash infra/release/test-prepare-package-publish.sh"),
      "infra/release/test-prepare-package-publish.sh": "npm publish packed.tgz"
    }
  ],
  [
    "the npm fixture runs with the live command on PATH",
    {
      "infra/release/test-publish-npm.sh": text("infra/release/test-publish-npm.sh").replace(
        "PATH=\"$PATH\" ",
        ""
      )
    }
  ],
  [
    "a GitHub release action in a publication-gated job",
    {
      [publicationWorkflow]: text(publicationWorkflow).replace(
        publicationAnchor,
        "      - uses: softprops/action-gh-release@0000000000000000000000000000000000000000\n" + publicationAnchor
      )
    }
  ],
  [
    "an external reusable workflow in a publication-gated job",
    {
      [publicationWorkflow]: text(publicationWorkflow) +
        "\n  external:\n    uses: example/tools/.github/workflows/publish.yml@v1\n"
    }
  ],
  [
    "another GitHub release from a local reusable workflow",
    {
      [publicationWorkflow]: text(publicationWorkflow) + "\n  local:\n    uses: ./.github/workflows/called.yml\n",
      [`${workflows}/called.yml`]:
        "on: workflow_call\njobs:\n  second:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: gh release edit v0.1.0 --draft=false\n"
    }
  ]
]
const multilineDraft = withBeforeUpload(
  `${releaseRequestBody} '${JSON.stringify({ tag_name: "v0.1.0", draft: true }, null, 2)}'`
)
const multilinePublished = withBeforeUpload(
  `curl --json '${JSON.stringify({ tag_name: "v0.1.0", body: "draft: true" }, null, 2)}' ${releaseEndpointInShell}`
)
const failures = problems().map((problem) => `a workflow can publish without the required manual action: ${problem}`)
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
for (const [what, edited] of apiCases) {
  if (problems(edited).length === 0) {
    failures.push(`the edit "${what}" passes, though it lets a step publish on its own`)
  }
}
const jsonDraft = withBeforeUpload(`${releaseRequestBody} '{"tag_name":"v0.1.0","draft":true}'`)
if (problems(apiDraft).length !== 0 || problems(jsonDraft).length !== 0) {
  failures.push("an explicit API request for a draft is refused")
}
if (problems(multilineDraft).length !== 0) failures.push("a multiline JSON request for a draft is refused")
if (problems(multilinePublished).length === 0) failures.push("a multiline JSON request can publish on its own")

const localRegistry = {
  [publicationWorkflow]: text(publicationWorkflow) + "\n  local:\n    uses: ./.github/workflows/called.yml\n",
  [`${workflows}/called.yml`]:
    "on: workflow_call\njobs:\n  registry:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: npm stage publish release.tgz\n"
}
if (problems(localRegistry).length !== 0) failures.push("a local reusable workflow loses its caller's publication gate")
if (publishesRelease("(printf '%s ' 'npm' 'stage' 'approve')", "", "")) {
  failures.push("a message in a shell group was read as an npm command")
}

// Generate release notes from punctuation, quoting and words that look
// like an explicit draft. All combinations must be treated as notes alone.
const shellQuote = (value) => "'" + value.replaceAll("'", "'\"'\"'") + "'"
const noteFragments = [
  "ordinary release notes",
  "draft: true",
  "-F draft=true",
  "--json {\"draft\":true}",
  "\"double quotes\"",
  "'single quotes'",
  "before; after && later || last",
  "line one\nline two",
  "gh release edit as prose"
]
for (const first of noteFragments) {
  for (const second of noteFragments) {
    const body = first + " " + second
    const actual = `${releaseRequestBody} ${shellQuote(JSON.stringify({ tag_name: "v0.1.0", body }))}`
    const gh = `gh api repos/o/r/releases -f ${shellQuote("body=" + body)}`
    const draft = `${releaseRequestBody} ${shellQuote(JSON.stringify({ tag_name: "v0.1.0", body, draft: true }))}`
    if (!publishesRelease(actual, "", "") || !publishesRelease(gh, "", "") || publishesRelease(draft, "", "")) {
      failures.push(`generated note was read as a release flag: ${JSON.stringify(body)}`)
    }
    for (const operator of [";", "&&", "||", "|"]) {
      if (
        !publishesRelease(`${draft} ${operator} ${actual}`, "", "")
        || !publishesRelease(`${actual} ${operator} ${draft}`, "", "")
      ) {
        failures.push(`a draft flag crossed a command boundary: ${JSON.stringify([body, operator])}`)
      }
    }
  }
}
if (failures.length > 0) {
  for (const failure of failures) process.stderr.write(`FAIL: ${failure}\n`)
  process.exit(1)
}
process.stdout.write(
  `No workflow publishes but on a person's action, and each of ${
    edits.length + apiCases.length + 2
  } edits that would is refused\n`
)
