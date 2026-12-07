// SPDX-License-Identifier: AGPL-3.0-only
// Holds every workflow of the repository to one rule: a job that can write,
// by any permission it holds at `write`, or that names a secret, installs
// nothing and restores nothing another run wrote. An install runs a
// dependency's scripts in the job, and a later step of the same job would
// run what they wrote with the job's token or secret; a restored cache is
// likewise what another run wrote, and a runner that lives on between jobs
// holds what an install in an earlier job wrote. So, in such a job:
// 1. no step installs dependencies: a run, or a script of the repository it
//    names, or one a shell script names in turn, holds no command below that
//    installs packages or runs one it may fetch (pnpm, npm or yarn install,
//    i, add or ci; npx, pnpx, npm exec or x, pnpm dlx and yarn dlx; bun
//    install, i, add or x, and bunx; pip install and python -m pip install;
//    uv sync, add, run, pip install, tool install and tool run, which sync
//    or fetch an environment; pipx and uvx; poetry install). A script is
//    looked for by the name a line gives it from each folder it may run in:
//    the step's working directory, a folder a literal cd in the run or the
//    script names, the folder of the script that names it, and the
//    repository's root; a working directory given by anything but a path
//    in the repository, which may start with ${{ github.workspace }}, fails
//    the step, since its scripts cannot be found;
// 2. no action is given an input that installs dependencies or restores a
//    cache, one whose name holds "install" or "cache", as pnpm/action-setup's
//    run_install or actions/setup-node's cache, but set to false or empty,
//    so that a setup action installs a toolchain alone, as
//    actions/setup-python given a version does for release.yml's macos;
// 3. no step uses actions/cache, or its restore or save, which restores
//    what another run wrote;
// 4. every checkout says persist-credentials: false, so that the token is
//    kept out of Git's settings, where any later step could read it;
// 5. it runs on a runner GitHub hosts and discards after the job, never on
//    our own, which keep what a job leaves for the next one, an install of
//    any pull request's dependencies among it.
// A job holds a permission it names, or else what its workflow names; one
// with neither is taken to hold the repository's default, which can write.
// It names a secret in its own text or in its workflow's env, which every
// job takes, and a reusable-workflow caller can also inherit secrets. A
// caller that can write or passes secrets must use a local workflow whose
// jobs this guard reads. The guard reads shell by patterns for literal
// paths and cd, line continuations, message quotes, command substitutions
// and command separators. Comment lines are ignored by file language: # in a
// step's run, a shell or a Python script, and //, /* or * in a Node or
// TypeScript one. The quoted arguments of a leading echo or printf are
// ignored, with any substitutions the shell runs and later commands kept.
// A script a message names is not followed. Nor is the
// text of a test read, a file whose name starts with test- or test_ or one
// under a fixtures/ folder, which holds such commands as data. A
// stated limit: a file a Node or Python script names is not followed,
// since such a script names others in its prose far more often than it
// runs them, so a Node or Python script that starts an install through
// another file is not seen.
//
// It also holds that release.yml's macos, which names the signing secrets,
// and draft and upload-list, which write contents, are among the jobs it
// reads, so that it cannot pass by reading none. Each edit below breaks one
// rule in one job and must fail it, and each of the edits after them,
// which keep to the rules, must pass.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parse } from "yaml"

const root = fileURLToPath(new URL("../..", import.meta.url))
const workflows = ".github/workflows"

const installers = [
  /\b(?:pnpm|npm|yarn)\s+(?:[^\s|;&]+\s+)*?(?:install|i|add|ci)\b/u,
  /\b(?:npx|pnpx|uvx|pipx|bunx)\b/u,
  /\b(?:pnpm|yarn)\s+dlx\b/u,
  /\bnpm\s+(?:[^\s|;&]+\s+)*?(?:exec|x)\b/u,
  /\bbun\s+(?:install|i|add|x)\b/u,
  /\bpip3?\s+install\b/u,
  /\bpython3?\s+(?:-\S+\s+)*-m\s+pip\s+install\b/u,
  /\buv\s+(?:[^\s|;&]+\s+)*?(?:sync|add|run|pip\s+install|tool\s+(?:install|run))\b/u,
  /\bpoetry\s+install\b/u
]
const secretNamed = /\bsecrets\s*[.[]|\btoJSON\s*\(\s*secrets\s*\)/iu

// A file's text as it is, or as an edit gives it.
const reader = (edited) => (path) => edited[path] ?? readFileSync(join(root, path), "utf8")

// Return the end of a quote or parenthesized command, including its closer.
// Quotes inside a substitution have their own delimiters.
const shellEnd = (line, start, closer) => {
  let index = start
  while (index < line.length) {
    const character = line[index]
    if (character === closer) return index + 1
    if (closer === "'") {
      index += 1
    } else if (character === "\\") {
      index += 2
    } else if (line.startsWith("$(", index)) {
      index = shellEnd(line, index + 2, ")")
    } else if (character === "`" || (closer !== "\"" && (character === "'" || character === "\""))) {
      index = shellEnd(line, index + 1, character)
    } else if (closer === ")" && character === "(") {
      index = shellEnd(line, index + 1, ")")
    } else {
      index += 1
    }
  }
  return line.length
}

// Keep the code a message runs, including later commands, and leave out its
// quoted prose so that mentioning a package or a script does not count.
const messageCommands = (line, start) => {
  let kept = line.slice(0, start)
  let doubleQuoted = false
  let index = start
  while (index < line.length) {
    const character = line[index]
    if (character === "\\") {
      if (!doubleQuoted) kept += line.slice(index, index + 2)
      index += 2
    } else if (!doubleQuoted && character === "'") {
      index = shellEnd(line, index + 1, "'")
      kept += " "
    } else if (character === "\"") {
      doubleQuoted = !doubleQuoted
      kept += " "
      index += 1
    } else if (line.startsWith("$(", index) || character === "`") {
      const end = character === "`" ? shellEnd(line, index + 1, character) : shellEnd(line, index + 2, ")")
      kept += line.slice(index, end)
      index = end
    } else if (!doubleQuoted && (";|".includes(character) || line.startsWith("&&", index))) {
      return kept + line.slice(index)
    } else {
      if (!doubleQuoted) kept += character
      index += 1
    }
  }
  return kept
}

// Keep logical command lines apart from comments and quoted message prose.
const commands = (text, path = "") => {
  const comment = /\.(?:mjs|ts)$/u.test(path) ? /^\s*(?:\/\/|\/\*|\*)/u : /^\s*#/u
  const shell = path === "" || path.endsWith(".sh")
  const logicalText = shell ? text.replace(/\\\r?\n/gu, "") : text
  return logicalText.split("\n").filter((line) => !comment.test(line)).map((line) => {
    const message = shell && /^\s*(?:echo|printf)\b/u.exec(line)
    return message ? messageCommands(line, message[0].length) : line
  }).join("\n")
}
// A literal cd can run from the starting directory or any directory an
// earlier cd reached, since the patterns do not follow shell branches.
const cdFolders = (text, directory) => {
  const folders = new Set([directory])
  for (const [, , target] of text.matchAll(/(?:^|[\s;&|(])cd\s+(["']?)([\w./-]+)\1(?=$|[\s;&|)])/gmu)) {
    const reached = []
    for (const start of folders) {
      const absolute = resolve(root, start, target)
      const folder = relative(root, absolute)
      if (!folder.startsWith("..") && existsSync(absolute) && statSync(absolute).isDirectory()) {
        reached.push(folder)
      }
    }
    for (const folder of reached) folders.add(folder)
  }
  return folders
}
// Whether <path> is a test's, whose text holds what it checks as data.
const isTest = (path) => /(?:^|\/)(?:test[-_][^/]*|fixtures\/.*)$/u.test(path)

// The repository's files <text> names by a path ending in a script's
// extension, each read from every folder of <folders>, with any of its
// first folders left out, as `$here/github-api.sh` names a file: every one
// that exists, since a name may be run from any of them.
const namedFiles = (text, folders) =>
  [...text.matchAll(/(?:[\w.-]+\/)*[\w.-]+\.(?:sh|mjs|py|ts)\b/gu)].flatMap(([written]) => {
    const parts = written.split("/")
    const candidates = parts.flatMap((_, index) => folders.map((folder) => join(folder, parts.slice(index).join("/"))))
    return [...new Set(candidates.map((path) => relative(root, resolve(root, path))))].filter((path) =>
      !path.startsWith("..") && existsSync(join(root, path)) && statSync(join(root, path)).isFile()
    )
  })

// Where <run>, run in the folder <directory> of the repository, or a script
// it names, or one a shell script names in turn, installs, as
// "<file>: <line>", or undefined where none does. A script is looked for
// from the step's working directory and the folders a literal cd names,
// which a script it runs inherits, from the folder of the script that
// names it, and from the root.
const installingLine = (run, directory, read) => {
  const seen = new Set()
  const pending = [{ path: "", directory }]
  while (pending.length > 0) {
    const { path, directory: workingDirectory } = pending.shift()
    const key = JSON.stringify([path, workingDirectory])
    if (seen.has(key)) continue
    seen.add(key)
    const script = commands(path ? read(path) : run, path)
    if (!isTest(path)) {
      const line = script.split("\n").find((each) => installers.some((installer) => installer.test(each)))
      if (line !== undefined) return `${path || "the run"}: ${line.trim()}`
    }
    if (!path || path.endsWith(".sh")) {
      for (const folder of cdFolders(script, workingDirectory)) {
        for (const child of namedFiles(script, [folder, dirname(path), ""])) {
          pending.push({ path: child, directory: folder })
        }
      }
    }
  }
  return undefined
}

// Whether <permissions>, as a job or a workflow names them, can write.
const writes = (permissions) =>
  permissions === "write-all" || (typeof permissions === "object" && permissions !== null &&
    Object.values(permissions).some((level) => level === "write"))

// The jobs that hold a write permission or name a secret, as "<file>: <job>",
// and what each breaks, as "<rule>: <file>: <job>, step <n>: <why>", with
// the files <edited> gives.
const problems = (edited = {}) => {
  const read = reader(edited)
  const held = []
  const found = []
  const files = readdirSync(join(root, workflows)).filter((name) => /\.ya?ml$/u.test(name))
  for (const file of files) {
    const workflow = parse(read(`${workflows}/${file}`))
    for (const [name, job] of Object.entries(workflow.jobs ?? {})) {
      const permissions = "permissions" in job ? job.permissions : workflow.permissions
      const canWrite = permissions === undefined || writes(permissions)
      const inheritsSecrets = typeof job.secrets === "string" && job.secrets.toLowerCase() === "inherit"
      if (!canWrite && !inheritsSecrets && !secretNamed.test(JSON.stringify([job, workflow.env ?? null]))) continue
      held.push(`${file}: ${name}`)
      if (typeof job.uses === "string") {
        if (!files.some((called) => job.uses === `./${workflows}/${called}`)) {
          found.push(`5: ${file}: ${name} calls ${job.uses}, whose jobs cannot be checked`)
        }
        continue
      }
      const runner = job["runs-on"]
      if (typeof runner !== "string" || !/^(?:ubuntu|macos|windows)-[0-9.]+$/u.test(runner)) {
        found.push(`5: ${file}: ${name} runs on ${JSON.stringify(runner)}, not a runner GitHub hosts`)
      }
      const directory = job.defaults?.run?.["working-directory"] ?? workflow.defaults?.run?.["working-directory"] ?? ""
      for (const [index, step] of (job.steps ?? []).entries()) {
        const where = `${file}: ${name}, step ${index + 1}`
        if (typeof step.run === "string") {
          const given = String(step["working-directory"] ?? directory)
          const folder = given.replace(/^\$\{\{\s*github\.workspace\s*\}\}(?:\/|$)/u, "")
          if (/[$`]|^\//u.test(folder) || relative(root, resolve(root, folder)).startsWith("..")) {
            found.push(`1: ${where}: it runs in ${given}, a working directory whose scripts cannot be found`)
            continue
          }
          const line = installingLine(step.run, folder, read)
          if (line !== undefined) found.push(`1: ${where}: it installs, ${line}`)
        }
        if (typeof step.uses !== "string") continue
        const action = step.uses.split("@")[0]
        const given = step.with ?? {}
        const input = Object.keys(given).find((key) =>
          /install|cache/iu.test(key) && given[key] !== false && given[key] !== "false" && given[key] !== ""
        )
        if (input !== undefined) found.push(`2: ${where}: ${action} is given ${input}`)
        if (/^actions\/cache(?:\/|$)/u.test(action)) found.push(`3: ${where}: it uses ${action}`)
        if (action === "actions/checkout" && step.with?.["persist-credentials"] !== false) {
          found.push(`4: ${where}: its checkout does not say persist-credentials: false`)
        }
      }
    }
  }
  return { held, found }
}

const text = (path) => readFileSync(join(root, path), "utf8")
const release = `${workflows}/release.yml`
const macosPython = "      - uses: actions/setup-python@6d4fd22b20465ccc0f7354476588e8df7c9ca0e0 # v7.1.0\n" +
  "        with:\n          python-version: \"3.13\"\n"
const draftCheck = "      - name: Check the release's files against the manifest list gave\n"
// Each edit: the rule it breaks, what it does, and its changes, each a file,
// the text it replaces and its replacement.
const edits = [
  [
    "1",
    "draft installs the workspace, as it did before its writing of the list moved to list",
    release,
    draftCheck,
    `      - run: pnpm install --frozen-lockfile\n${draftCheck}`
  ],
  ["2", "macos's setup-python is given cache: pip", release, macosPython, `${macosPython}          cache: pip\n`],
  [
    "3",
    "upload-list restores a cache",
    release,
    "          sparse-checkout: infra/release\n",
    "          sparse-checkout: infra/release\n      - uses: actions/cache@0057852bfaa89a56745cba8c7296529d2fc39830\n" +
    "        with:\n          path: node_modules\n          key: modules\n"
  ],
  [
    "1",
    "a script upload-list runs installs",
    "infra/release/upload-signed-list.sh",
    "set -euo pipefail\n",
    "set -euo pipefail\nnpm ci\n"
  ],
  [
    "1",
    "macos runs pip install",
    release,
    "      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2\n        with:\n          name: macos-unsigned\n",
    "      - run: python3 -m pip install requests\n" +
    "      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2\n        with:\n          name: macos-unsigned\n"
  ],
  [
    "1",
    "the release list's write job runs npx",
    `${workflows}/release-list.yml`,
    "      - name: Write the list to the release-list branch\n",
    "      - run: npx prettier --version\n      - name: Write the list to the release-list branch\n"
  ],
  [
    "1",
    "a job with no permissions of its own, in a workflow that names none, installs",
    `${workflows}/release-note.yml`,
    "permissions:\n  contents: read\n",
    ""
  ],
  [
    "1",
    "the release note's check, given contents: write",
    `${workflows}/release-note.yml`,
    "permissions:\n  contents: read\n",
    "permissions:\n  contents: write\n"
  ],
  [
    "2",
    "a setup action given cache-dependency-path in the Docker Hub job",
    `${workflows}/image.yml`,
    "      - name: Log in to Docker Hub\n",
    "      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020\n        with:\n" +
    "          cache-dependency-path: pnpm-lock.yaml\n      - name: Log in to Docker Hub\n"
  ],
  [
    "3",
    "the release pull request's push job restores a cache by actions/cache/restore",
    `${workflows}/release-pr.yml`,
    "      - name: Download the release's bundle\n",
    "      - uses: actions/cache/restore@0057852bfaa89a56745cba8c7296529d2fc39830\n        with:\n" +
    "          path: x\n          key: x\n      - name: Download the release's bundle\n"
  ],
  [
    "5",
    "draft moved back to our own runner",
    release,
    "    needs: list\n    if: ${{ !cancelled() && needs.list.result == 'success' }}\n    runs-on: ubuntu-24.04\n",
    "    needs: list\n    if: ${{ !cancelled() && needs.list.result == 'success' }}\n" +
    "    runs-on: [self-hosted, linux, x64, xrio-bench]\n"
  ],
  [
    "5",
    "the Docker Hub job on a runner given by an expression",
    `${workflows}/image.yml`,
    "    concurrency:\n      group: registry-docker-hub\n      cancel-in-progress: false\n    runs-on: ubuntu-24.04\n",
    "    concurrency:\n      group: registry-docker-hub\n      cancel-in-progress: false\n    runs-on: ${{ vars.RUNNER }}\n"
  ],
  [
    "1",
    "a script upload-list runs installs in a case arm",
    "infra/release/upload-signed-list.sh",
    "set -euo pipefail\n",
    "set -euo pipefail\ncase ${XRIO_DEBUG-} in\n  *) npm ci ;;\nesac\n"
  ],
  [
    "1",
    "the release list's write job pipes a message into an install",
    `${workflows}/release-list.yml`,
    "      - name: Write the list to the release-list branch\n",
    "      - run: echo \"$packages\" | xargs npm install\n      - name: Write the list to the release-list branch\n"
  ],
  [
    "1",
    "the release list's write job runs a script that installs, from that script's folder",
    `${workflows}/release-list.yml`,
    "      - name: Write the list to the release-list branch\n",
    "      - run: bash build.sh\n        working-directory: infra/image\n      - name: Write the list to the release-list branch\n"
  ],
  [
    "1",
    "a script run after a literal cd into infra/image installs",
    `${workflows}/release-list.yml`,
    "      - name: Write the list to the release-list branch\n",
    "      - run: cd infra/image && bash build.sh\n      - name: Write the list to the release-list branch\n"
  ],
  [
    "1",
    "a script run after two literal directory changes installs",
    `${workflows}/release-list.yml`,
    "      - name: Write the list to the release-list branch\n",
    "      - run: cd infra && cd image && bash build.sh\n      - name: Write the list to the release-list branch\n"
  ],
  [
    "1",
    "a working directory given from the workspace runs build.sh, which installs",
    `${workflows}/release-list.yml`,
    "      - name: Write the list to the release-list branch\n",
    "      - run: bash build.sh\n        working-directory: ${{ github.workspace }}/infra/image\n" +
    "      - name: Write the list to the release-list branch\n"
  ],
  [
    "1",
    "a working directory given by another expression",
    `${workflows}/release-list.yml`,
    "      - name: Write the list to the release-list branch\n",
    "      - run: bash build.sh\n        working-directory: ${{ inputs.folder }}\n" +
    "      - name: Write the list to the release-list branch\n"
  ],
  [
    "1",
    "draft runs the Python SDK's check through uv run, which syncs its environment",
    release,
    draftCheck,
    "      - run: uv run --locked --project sdks/python ruff check\n" + draftCheck
  ],
  [
    "1",
    "draft prints what an install printed",
    release,
    draftCheck,
    "      - run: |\n          echo \"installed: $(npm ci)\"\n" + draftCheck
  ],
  [
    "1",
    "draft runs a package through npm exec",
    release,
    draftCheck,
    "      - run: npm exec --yes prettier -- --version\n" + draftCheck
  ],
  [
    "1",
    "draft prints a message and runs a script whose path is quoted",
    release,
    draftCheck,
    "      - run: |\n          echo \"start\" && bash \"infra/image/build.sh\"\n" + draftCheck
  ],
  [
    "1",
    "draft prints the output of a substitution with a quoted argument",
    release,
    draftCheck,
    "      - run: |\n          echo \"installed: $(npm ci --prefix \"sdks\")\"\n" + draftCheck
  ],
  [
    "1",
    "draft continues an install on the next line",
    release,
    draftCheck,
    "      - run: |\n          pnpm \\\n          install --frozen-lockfile\n" + draftCheck
  ],
  [
    "1",
    "draft runs a package through npm with options before exec",
    release,
    draftCheck,
    "      - run: npm --yes exec prettier\n" + draftCheck
  ],
  [
    "5",
    "a read-only caller passes inherited secrets to a workflow outside the repository",
    `${workflows}/release-list.yml`,
    "\njobs:\n",
    "\njobs:\n  call:\n    uses: example/project/.github/workflows/build.yml@main\n    secrets: InHeRiT\n"
  ],
  [
    "2",
    "draft sets pnpm up and has it install the workspace",
    release,
    draftCheck,
    "      - uses: pnpm/action-setup@a7487c7e89a18df4991f7f222e4898a00d66ddda\n        with:\n          run_install: true\n" +
    draftCheck
  ],
  [
    "5",
    "a secret in image.yml's own env, which its job on our runner takes",
    `${workflows}/image.yml`,
    "\njobs:\n",
    "\nenv:\n  KEY: ${{ secrets.DOCKERHUB_TOKEN }}\n\njobs:\n"
  ],
  [
    "5",
    "upload-list on a runner that moves with each new image",
    release,
    "    needs: [draft, sign]\n    if: ${{ !cancelled() && needs.draft.result == 'success' && needs.sign.result == 'success' }}\n    runs-on: ubuntu-24.04\n",
    "    needs: [draft, sign]\n    if: ${{ !cancelled() && needs.draft.result == 'success' && needs.sign.result == 'success' }}\n    runs-on: ubuntu-latest\n"
  ],
  [
    "4",
    "upload-list's checkout keeps the token in Git's settings",
    release,
    "          persist-credentials: false\n          sparse-checkout: infra/release\n",
    "          sparse-checkout: infra/release\n"
  ]
]

// Each edit that keeps to the rules, which must pass: what it does, the
// file, the text it replaces and its replacement.
const fine = [
  [
    "draft prints a message that names an install",
    release,
    draftCheck,
    "      - run: |\n          echo 'To install: npm ci; or run pnpm install'\n" + draftCheck
  ],
  [
    "draft prints a message and runs a command that installs nothing",
    release,
    draftCheck,
    "      - run: |\n          printf '%s\\n' \"Run npm ci first | see the help\" && bash --version\n" + draftCheck
  ],
  [
    "draft sets pnpm up without its install",
    release,
    draftCheck,
    "      - uses: pnpm/action-setup@a7487c7e89a18df4991f7f222e4898a00d66ddda\n        with:\n          run_install: false\n" +
    draftCheck
  ],
  [
    "draft prints a message that names a script which installs",
    release,
    draftCheck,
    "      - run: echo \"Read infra/image/build.sh for the build.\"\n" + draftCheck
  ],
  [
    "a shell script upload-list runs holds a comment that names an install",
    "infra/release/upload-signed-list.sh",
    "set -euo pipefail\n",
    "set -euo pipefail\n# Not npm ci: nothing here needs a dependency.\n"
  ]
]

const failures = []
const { held, found } = problems()
failures.push(...found.map((problem) => `rule ${problem}`))
for (const job of ["release.yml: macos", "release.yml: draft", "release.yml: upload-list"]) {
  if (!held.includes(job)) failures.push(`${job} is not among the jobs read, though it can write or names a secret`)
}
// A wrapper that a write job runs from infra/image, as its working
// directory, and that runs build.sh from there, which installs.
const wrapper = {
  rule: "1",
  what: "a wrapper run from infra/image runs that folder's build.sh, which installs",
  changes: [
    [
      `${workflows}/release-list.yml`,
      "      - name: Write the list to the release-list branch\n",
      "      - run: bash ../release/upload-signed-list.sh\n        working-directory: infra/image\n" +
      "      - name: Write the list to the release-list branch\n"
    ],
    ["infra/release/upload-signed-list.sh", "set -euo pipefail\n", "set -euo pipefail\nbash build.sh\n"]
  ]
}
const breaking = [
  ...edits.map(([rule, what, path, from, to]) => ({ rule, what, changes: [[path, from, to]] })),
  wrapper,
  {
    rule: "1",
    what: "a wrapper changes directory from the step's literal cd and runs a script that installs",
    changes: [
      [
        `${workflows}/release-list.yml`,
        "      - name: Write the list to the release-list branch\n",
        "      - run: cd infra && bash release/upload-signed-list.sh\n" +
        "      - name: Write the list to the release-list branch\n"
      ],
      ["infra/release/upload-signed-list.sh", "set -euo pipefail\n", "set -euo pipefail\ncd image && bash build.sh\n"]
    ]
  }
]
for (const { rule, what, changes } of breaking) {
  const missing = changes.find(([file, old]) => !text(file).includes(old))
  if (missing !== undefined) {
    failures.push(`the edit "${what}": its text is no longer in ${missing[0]}`)
    continue
  }
  const edited = Object.fromEntries(
    changes.map(([file, old, replacement]) => [file, text(file).replace(old, replacement)])
  )
  if (!problems(edited).found.some((problem) => problem.startsWith(`${rule}:`))) {
    failures.push(`the edit "${what}" passes, though it breaks rule ${rule}`)
  }
}
for (const [what, path, from, to] of fine) {
  const original = text(path)
  if (!original.includes(from)) {
    failures.push(`the edit "${what}": its text is no longer in ${path}`)
    continue
  }
  const after = problems({ [path]: original.replace(from, to) }).found
  if (after.length > 0) failures.push(`the edit "${what}" fails, though it keeps to the rules: ${after.join("; ")}`)
}
if (failures.length > 0) {
  for (const failure of failures) process.stderr.write(`FAIL: ${failure}\n`)
  process.exit(1)
}
process.stdout.write(
  `${held.length} jobs can write or name a secret, each runs on a runner GitHub hosts, none installs or ` +
    `restores a cache, each checks out without keeping the token, and each of ${breaking.length} edits that ` +
    `breaks a rule is refused, and each of ${fine.length} that keeps to them passes\n`
)
