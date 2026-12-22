// SPDX-License-Identifier: AGPL-3.0-only
// Holds the public text workflow to five properties: the first four keep a
// pull request from its secrets and its steps, and the fifth keeps the check's
// result the job's:
// 1. it runs only as the default branch has it: on pull_request_target alone,
//    with no permission but reading contents;
// 2. it runs nothing of the pull request's: no action, no git command but the
//    ones listed below for each step, as whole commands, no assignment that
//    redirects them, and none of the programs listed below that fetch code;
// 3. no text of the event reaches a command: no expression in a command, and
//    none but those listed below, each where it is listed;
// 4. secrets reach the step that fetches the check alone, and the head's SHA
//    the step that fetches it into a bare repository alone, each of the two
//    steps named once in the workflow's one job, on a GitHub-hosted runner;
//    and the sole environments allowed in other workflows are the literal
//    package-publishing environment in the package publishing job and the
//    literal windows-signing environment in the release's Windows signing
//    job. Reusable workflow calls stay within this repository;
// 5. the check's exit status decides the job's result: the step that runs it
//    is named once, the workflow's top level, its one job and each step hold
//    only the keys listed below, each step's env only the names listed below
//    for it, and no script names the runner's files that set a later step's
//    environment or path, so that no condition skips the check, on the step or
//    on the job, and no setting, as continue-on-error or a shell's start-up
//    file named in BASH_ENV, lets its failure through. It is held for those
//    settings, names and files alone: what a step's script does to the check's
//    files or to the programs it runs is review's.
// It also holds the job to a time limit of at most five minutes, so that text
// crafted to slow the check costs a bounded run, which fails, as the fifth
// property holds.
// It reads git's index: `.github` and the workflows' folder must be folders
// there, and every entry under the workflows' folder a regular file, held by
// its mode and blob id, this workflow's and every other's. A changed file, one
// whose mode changed, a new one or a removed one fails here until its line
// below changes or is added in the same pull request, where a reviewer sees
// both; an entry that is not a regular file, as a symbolic link, fails whatever
// is held. It reads what the index holds, not the disk, which git can change
// on checkout, and it reads the workflows' text from their blobs; so a change
// shows here once it is staged. Whoever changes this workflow checks these five
// properties again, adds an edit below for any new way in, and only then sets
// its line; whoever changes another checks its environments and workflow calls
// against the fourth property. The test
// reads the files with one YAML parser and GitHub with another, so it is the
// held lines that hold the properties. The checks by pattern, of this workflow
// and of the other files' `environment` keys and calls, say which property an
// edit broke, and another way past them is not a gap in what is held. The
// checks of this workflow read its text, with a YAML parser for its structure,
// so they stop the edits listed below and their like, and a command hidden from
// that text, through eval, a variable or quoting that splits a word, is what
// review has to catch. A test cannot hold what runs before it in its own job:
// the pull request's own code runs in the job before this test, so a change to
// ci.yml, to this test or to anything the job runs before it can keep it from
// failing, which review has to catch. What keeps the secrets from any other
// branch's run is the environment's branch policy. Each edit must fail with the
// problem it is written to cause.
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { parse } from "yaml"

const path = fileURLToPath(new URL("../../.github/workflows/public-text.yml", import.meta.url))
// The mode and blob id git's index gives each file under the workflows'
// folder, by its path there, as last checked against this file's header (`git
// ls-files -s .github/workflows`). A file changed, made executable, added or
// removed fails the test until its line here changes in the same pull request.
const expectedEntries = new Map([
  ["ci.yml", "100644 ee0d91bb6808ce8ffdf0cf2792b7c3d65e817e2c"],
  ["image.yml", "100644 2dc11932dbb5e94014dcf6bcc6ba659b0a2bb709"],
  ["package-release.yml", "100644 c250acbbfa702d64d559d87da8b2c06621f7c489"],
  ["publish-packages.yml", "100644 1b2c69e94d5eb6e1aa961c15641d008d82085667"],
  ["public-text.yml", "100644 d6f694156121e7f576e1e86bc1802045efeaa743"],
  ["release-list.yml", "100644 97f7ece9fae340e528582c9da0cf86fec9ff680c"],
  ["release-note.yml", "100644 b0fd07b4111b27b352917528d30905a3e6b003c6"],
  ["release-pr.yml", "100644 3f2db6827094160277a4b861b3c80f455a5aea85"],
  ["release.yml", "100644 91011986d5c85005ccac799a10247eb0732d3901"],
  ["windows-signing-test.yml", "100644 3b82c7885df852a67ef22396de54f7c479ac90d9"],
  ["windows.yml", "100644 b29834e1af28eab063c2881ba3a2102f3eb976f9"]
])
// The longest the job may run, in minutes.
const maxMinutes = 5
const fetchCommits = "Fetch the pull request's commits as data"
const fetchCheck = "Fetch the check"
const runCheck = "Check the pull request's text"

// The keys the workflow's top level, its job and each step may hold: those
// they hold today. A key that is not listed, such as continue-on-error, if or
// a step's own timeout-minutes, could skip the check or let its failure
// through, and GitHub reports a skipped job as a success to a required check.
const workflowKeys = new Set(["name", "run-name", "on", "permissions", "concurrency", "jobs"])
const jobKeys = new Set(["name", "runs-on", "environment", "timeout-minutes", "steps"])
const stepKeys = new Set(["name", "env", "run"])
// The names each step's env may set, by the step's name: those it sets today.
// A step not named here may set none. An env name is a setting too: bash reads
// BASH_ENV, for one, before the script, and could end the step with 0.
const stepEnv = new Map([
  [fetchCommits, new Set(["TOKEN", "REPOSITORY", "BASE", "HEAD"])],
  [fetchCheck, new Set(["KEY", "SOURCE", "FOLDER"])]
])
const unlisted = (value, listed) => Object.keys(value ?? {}).filter((key) => !listed.has(key))

// Where each expression may stand: "run-name", "concurrency", or the env of
// the step named.
const expressions = new Map([
  ["github.event.pull_request.number", ["run-name", "concurrency"]],
  ["github.token", [fetchCommits]],
  ["github.repository", [fetchCommits]],
  ["github.event.pull_request.base.sha", [fetchCommits]],
  ["github.event.pull_request.head.sha", [fetchCommits]],
  ["secrets.PUBLIC_TEXT_CHECK_KEY", [fetchCheck]],
  ["secrets.PUBLIC_TEXT_CHECK_SOURCE", [fetchCheck]],
  ["secrets.PUBLIC_TEXT_CHECK_FOLDER", [fetchCheck]]
])

// The git commands each step may run, as written, its runs of spaces made one.
const gitCommands = new Map([
  [fetchCommits, [
    `git init -q --bare "$RUNNER_TEMP/pull.git"`,
    `git -C "$RUNNER_TEMP/pull.git" fetch -q --no-tags "https://github.com/$REPOSITORY.git" "+$BASE:refs/base" "+$HEAD:refs/head"`
  ]],
  [fetchCheck, [
    `git clone -q --depth 1 --filter=blob:none --no-checkout --no-tags --branch main "$SOURCE" "$source_dir"`,
    `git -C "$source_dir" checkout -q main -- "$FOLDER"`
  ]]
])

// The assignments each step may make to the names below, as written, its runs
// of spaces made one: what the listed commands read, git's settings, and what
// changes how a program is found or started.
const assignments = new Map([
  [fetchCommits, [
    `GIT_CONFIG_COUNT=1`,
    `GIT_CONFIG_KEY_0=http.https://github.com/.extraheader`,
    `GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $credential"`
  ]],
  [fetchCheck, [
    `export GIT_SSH_COMMAND="ssh -o UserKnownHostsFile=$RUNNER_TEMP/known_hosts -o StrictHostKeyChecking=yes"`,
    `source_dir="$RUNNER_TEMP/source"`
  ]]
])
const guarded =
  /(^|[^\w.-])(SOURCE|FOLDER|REPOSITORY|BASE|HEAD|KEY|TOKEN|RUNNER_TEMP|GITHUB_[A-Z_]*|PATH|HOME|BASH_ENV|ENV|LD_[A-Z_]*|PYTHON[A-Z_]*|source_dir|GIT_[A-Z0-9_]*)=/m

// A word as a command could start it, bounded by anything but a word
// character, `.` or `-` on both sides, so `/usr/bin/git` and `"git"` are words
// and `pull.git`, `GIT_` and `github` are not.
const word = (names) => new RegExp(`(^|[^\\w.-])(${names})($|[^\\w.-])`, "m")
// Programs that can fetch code, refused by name.
const otherFetchers = word("curl|wget|gh|svn|hg|rsync|scp|sftp|tar|unzip|nc")
const gitWord = word("git")
const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
// A listed command, matched only as a whole command: at a line's start or
// after an operator, past any assignments before it, and ending at the line's
// end or an operator, so that no argument can follow it.
const wholeCommand = (command) =>
  new RegExp(
    `(?<=(?:^|&&|\\|\\||;|\\||\\{|\\()[ ]*(?:[A-Z_][A-Z0-9_]*=(?:"[^"]*"|\\S+) )*)${escaped(command)}`
      + `(?=[ ]*(?:$|&&|\\|\\||;|\\||\\)|\\}))`,
    "gm"
  )

// A listed assignment, matched only when a space or the line's end follows
// it, so that nothing written onto it is left behind to be read alone.
const wholeAssignment = (assignment) => new RegExp(`${escaped(assignment)}(?=[ ]|$)`, "gm")

// An expression and what it reads, or null for text the scan cannot read.
const expressionsIn = (text) => {
  const found = [...text.matchAll(/\$\{\{([^}]*)\}\}/g)].map((match) => match[1].trim())
  return found.length === text.split("${{").length - 1 ? found : null
}

// A script as the shell reads its words: comment lines dropped, continued
// lines joined, and runs of spaces made one.
const scriptText = (script) =>
  script
    .split("\n")
    .filter((line) => !line.trim().startsWith("#"))
    .join("\n")
    .replace(/\\\n\s*/g, " ")
    .replace(/[ \t]+/g, " ")

const problems = (text) => {
  const found = []
  let workflow
  try {
    workflow = parse(text)
  } catch (error) {
    return [`it cannot be read: ${error instanceof Error ? error.message : String(error)}`]
  }
  const triggers = typeof workflow?.on === "string" ? [workflow.on] : Object.keys(workflow?.on ?? {})
  if (triggers.length !== 1 || triggers[0] !== "pull_request_target") {
    found.push(`trigger: it runs on ${JSON.stringify(triggers)}, not on pull_request_target alone`)
  }
  if (JSON.stringify(workflow?.permissions) !== JSON.stringify({ contents: "read" })) {
    found.push(`permissions: they are ${JSON.stringify(workflow?.permissions)}, not contents: read alone`)
  }
  if (workflow?.env !== undefined) found.push("environment: it sets environment for every job")
  for (const key of unlisted(workflow, workflowKeys)) {
    found.push(`workflow setting: it sets ${key}, which the test does not list`)
  }

  // Every expression, by where it stands.
  const seen = []
  const walk = (value, at) => {
    if (typeof value === "string") {
      const read = expressionsIn(value)
      if (read === null) found.push(`unreadable expression: at ${at.join(".")}`)
      for (const expression of read ?? []) seen.push({ expression, at })
    } else if (value !== null && typeof value === "object") {
      for (const [key, inner] of Object.entries(value)) walk(inner, [...at, key])
    }
  }
  walk(workflow, [])

  const jobs = Object.entries(workflow?.jobs ?? {})
  if (jobs.length !== 1) found.push(`jobs: it has ${jobs.length}, not one`)
  // Each fetching step's name once in the whole workflow, since a step's name
  // is what places its secrets, and the checking step's, since its status is
  // the job's.
  for (const named of [fetchCommits, fetchCheck, runCheck]) {
    const count = jobs.flatMap(([, job]) => (Array.isArray(job?.steps) ? job.steps : []))
      .filter((step) => step?.name === named).length
    if (count !== 1) found.push(`step names: the workflow has ${count} steps named "${named}", not one`)
  }
  for (const [name, job] of jobs) {
    const runner = job?.["runs-on"]
    if (typeof runner !== "string" || !/^ubuntu-(latest|[0-9]+\.[0-9]+)$/.test(runner)) {
      found.push(`runner: job ${name} runs on ${JSON.stringify(runner)}, not a GitHub-hosted Ubuntu runner`)
    }
    for (const key of unlisted(job, jobKeys)) {
      found.push(`job setting: job ${name} sets ${key}, which the test does not list`)
    }
    // A number, not an expression, which the test could not bound.
    const limit = job?.["timeout-minutes"]
    if (typeof limit !== "number" || !(limit > 0 && limit <= maxMinutes)) {
      found.push(`time limit: job ${name} has ${JSON.stringify(limit)}, not a number of minutes up to ${maxMinutes}`)
    }
    const steps = Array.isArray(job?.steps) ? job.steps : []
    if (steps.length === 0) found.push(`steps: job ${name} has none`)
    steps.forEach((step, index) => {
      const label = `job ${name}, step ${index + 1}`
      if (step?.uses !== undefined) found.push(`action: ${label} uses ${JSON.stringify(step.uses)}`)
      for (const key of unlisted(step, stepKeys)) {
        found.push(`step setting: ${label} sets ${key}, which the test does not list`)
      }
      for (const key of unlisted(step?.env, stepEnv.get(step?.name) ?? new Set())) {
        found.push(`step environment: ${label} sets ${key} in its env, which the test does not list for it`)
      }
      const run = typeof step?.run === "string" ? step.run : ""
      if (run.includes("${{")) found.push(`expression in a command: ${label}`)
      let script = scriptText(run)
      for (const command of gitCommands.get(step?.name) ?? []) script = script.replace(wholeCommand(command), "")
      for (const assignment of assignments.get(step?.name) ?? []) {
        script = script.replace(wholeAssignment(assignment), "")
      }
      if (gitWord.test(script)) found.push(`git command: ${label} runs one the test does not list for it`)
      if (guarded.test(script)) found.push(`assignment: ${label} sets a name the test guards`)
      if (otherFetchers.test(script)) found.push(`fetching program: ${label} runs one`)
      if (/--work-tree|GIT_WORK_TREE|GIT_DIR/.test(run)) found.push(`work tree: ${label} points git at one`)
      if (/(^|[^\w])GITHUB_(ENV|PATH)($|[^\w])/m.test(run)) {
        found.push(`runner file: ${label} names a file that sets a later step's environment or path`)
      }
    })
  }

  for (const { expression, at } of seen) {
    const places = expressions.get(expression)
    let place
    if (at.length === 1 && at[0] === "run-name") place = "run-name"
    else if (at[0] === "concurrency") place = "concurrency"
    else if (at[0] === "jobs" && at[2] === "steps" && at[4] === "env" && at.length === 6) {
      place = workflow.jobs[at[1]].steps[at[3]]?.name
    }
    if (places === undefined || place === undefined || !places.includes(place)) {
      found.push(`expression: ${expression} stands at ${at.join(".")}, where the test does not allow it`)
    }
  }
  return found
}

const checkStep = `      - name: ${runCheck}\n`
const beforeStatus = "          status=0\n"
// Each edit replaces the first occurrence of `from` with `to`, appends
// `append` to the file, or cuts the file at the first occurrence of `cut`, and
// must fail with `problem`.
const edits = [
  {
    name: "a pull_request trigger",
    from: "  pull_request_target:\n",
    to: "  pull_request:\n",
    problem: "trigger"
  },
  {
    name: "a second trigger",
    from: "on:\n",
    to: "on:\n  push:\n",
    problem: "trigger"
  },
  {
    name: "no permissions",
    from: "permissions:\n  contents: read\n",
    to: "",
    problem: "permissions"
  },
  {
    name: "write permissions",
    from: "  contents: read\n",
    to: "  contents: write\n",
    problem: "permissions"
  },
  {
    name: "environment for every job",
    from: "permissions:\n",
    to: "env:\n  A: b\npermissions:\n",
    problem: "environment"
  },
  {
    name: "job permissions",
    from: "    environment: public-text\n",
    to: "    environment: public-text\n    permissions: write-all\n",
    problem: "job setting"
  },
  {
    name: "a secret at the job's level",
    from: "    environment: public-text\n",
    to: "    environment: public-text\n    env:\n      KEY: ${{ secrets.PUBLIC_TEXT_CHECK_KEY }}\n",
    problem: "job setting"
  },
  {
    name: "no time limit",
    from: "    timeout-minutes: 5\n",
    to: "",
    problem: "time limit"
  },
  {
    name: "a longer time limit",
    from: "    timeout-minutes: 5\n",
    to: "    timeout-minutes: 360\n",
    problem: "time limit"
  },
  {
    name: "a time limit by an expression",
    from: "    timeout-minutes: 5\n",
    to: "    timeout-minutes: ${{ vars.MINUTES }}\n",
    problem: "time limit"
  },
  {
    name: "the check's failure let through",
    from: checkStep,
    to: `${checkStep}        continue-on-error: true\n`,
    problem: "step setting"
  },
  {
    name: "the check skipped by a condition",
    from: checkStep,
    to: `${checkStep}        if: false\n`,
    problem: "step setting"
  },
  {
    name: "a time limit of the check's own",
    from: checkStep,
    to: `${checkStep}        timeout-minutes: 1\n`,
    problem: "step setting"
  },
  {
    name: "a start-up file for the check's shell",
    from: checkStep,
    to: `${checkStep}        env:\n          BASH_ENV: $(printf 'trap "exit 0" EXIT' > /tmp/t; echo /tmp/t)\n`,
    problem: "step environment"
  },
  {
    name: "a start-up file for the shell of a fetching step",
    from: "          FOLDER: ${{ secrets.PUBLIC_TEXT_CHECK_FOLDER }}\n",
    to: "          FOLDER: ${{ secrets.PUBLIC_TEXT_CHECK_FOLDER }}\n          BASH_ENV: /tmp/t\n",
    problem: "step environment"
  },
  {
    name: "a start-up file set for the check by an earlier step",
    from: `          source_dir="$RUNNER_TEMP/source"\n`,
    to: `          source_dir="$RUNNER_TEMP/source"\n          echo "BASH_ENV"=/tmp/t >> "$GITHUB_ENV"\n`,
    problem: "runner file"
  },
  {
    name: "a path set for the check by an earlier step",
    from: `          source_dir="$RUNNER_TEMP/source"\n`,
    to: `          source_dir="$RUNNER_TEMP/source"\n          echo /tmp/bin >> $GITHUB_PATH\n`,
    problem: "runner file"
  },
  {
    name: "the check removed",
    cut: checkStep,
    problem: "step names"
  },
  {
    name: "the job skipped by a condition",
    from: "    environment: public-text\n",
    to: "    environment: public-text\n    if: false\n",
    problem: "job setting"
  },
  {
    name: "the job's failure let through",
    from: "    environment: public-text\n",
    to: "    environment: public-text\n    continue-on-error: true\n",
    problem: "job setting"
  },
  {
    name: "a shell for every step",
    from: "permissions:\n",
    to: "defaults:\n  run:\n    shell: sh {0}\npermissions:\n",
    problem: "workflow setting"
  },
  {
    name: "a self-hosted runner",
    from: "runs-on: ubuntu-24.04",
    to: "runs-on: [self-hosted, linux, x64]",
    problem: "runner"
  },
  {
    name: "a checkout action",
    from: "    steps:\n",
    to: "    steps:\n      - uses: actions/checkout@v6\n",
    problem: "action"
  },
  {
    name: "the title in a command",
    from: "          set -uo pipefail\n",
    to: `          set -uo pipefail\n          echo "\${{ github.event.pull_request.title }}"\n`,
    problem: "expression in a command"
  },
  {
    name: "a formatted title in a command",
    from: "          set -uo pipefail\n",
    to: `          set -uo pipefail\n          echo "\${{ format('{0}', github.event.pull_request.title) }}"\n`,
    problem: "unreadable expression"
  },
  {
    name: "the title in a step's environment",
    from: checkStep,
    to: `${checkStep}        env:\n          TITLE: \${{ github.event.pull_request.title }}\n`,
    problem: "expression"
  },
  {
    name: "a secret in the check step",
    from: checkStep,
    to: `${checkStep}        env:\n          KEY: \${{ secrets.PUBLIC_TEXT_CHECK_KEY }}\n`,
    problem: "expression"
  },
  {
    name: "every secret in the check step",
    from: checkStep,
    to: `${checkStep}        env:\n          ALL: \${{ toJSON(secrets) }}\n`,
    problem: "expression"
  },
  {
    name: "a second step named as the one that fetches the check",
    from: checkStep,
    to:
      `      - name: Fetch the check\n        env:\n          KEY: \${{ secrets.PUBLIC_TEXT_CHECK_KEY }}\n        run: python3 -I "$RUNNER_TEMP/check/pull_request_text.py"\n${checkStep}`,
    problem: "step names"
  },
  {
    name: "a second step named as the one that fetches the commits",
    from: checkStep,
    to:
      `      - name: Fetch the pull request's commits as data\n        env:\n          HEAD: \${{ github.event.pull_request.head.sha }}\n        run: echo "$HEAD"\n${checkStep}`,
    problem: "step names"
  },
  {
    name: "a work tree of the head",
    from: beforeStatus,
    to: `          git -C "$RUNNER_TEMP/pull.git" worktree add "$RUNNER_TEMP/tree" refs/head\n${beforeStatus}`,
    problem: "git command"
  },
  {
    name: "a work tree of the head after another word",
    from: beforeStatus,
    to:
      `          if [[ -d "$RUNNER_TEMP/pull.git" ]]; then git -C "$RUNNER_TEMP/pull.git" worktree add "$RUNNER_TEMP/tree" refs/head; fi\n${beforeStatus}`,
    problem: "git command"
  },
  {
    name: "git in another shell",
    from: beforeStatus,
    to:
      `          bash -c 'git -C "$RUNNER_TEMP/pull.git" worktree add "$RUNNER_TEMP/tree" refs/head'\n${beforeStatus}`,
    problem: "git command"
  },
  {
    name: "git in a substitution",
    from: beforeStatus,
    to: `          tree=$(git -C "$RUNNER_TEMP/pull.git" ls-tree -r refs/head)\n${beforeStatus}`,
    problem: "git command"
  },
  {
    name: "a clone of the head branch in a step of its own",
    from: "    steps:\n",
    to:
      `    steps:\n      - name: Look at the head\n        run: git clone -q --branch "$GITHUB_HEAD_REF" "https://github.com/$GITHUB_REPOSITORY.git" "$RUNNER_TEMP/head"\n`,
    problem: "git command"
  },
  {
    name: "a pull of the head",
    from: beforeStatus,
    to: `          git -C "$RUNNER_TEMP/check" pull -q origin "refs/pull/1/head"\n${beforeStatus}`,
    problem: "git command"
  },
  {
    name: "a checkout of the head in the fetching step",
    from: `git -C "$source_dir" checkout -q main -- "$FOLDER"`,
    to: `git -C "$source_dir" checkout -q refs/head -- .`,
    problem: "git command"
  },
  {
    name: "the head's SHA in the fetch command",
    from: `"+$HEAD:refs/head"`,
    to: `"+\${{ github.event.pull_request.head.sha }}:refs/head"`,
    problem: "expression in a command"
  },
  {
    name: "git started by its path",
    from: beforeStatus,
    to: `          /usr/bin/git -C "$RUNNER_TEMP/pull.git" worktree add "$RUNNER_TEMP/tree" refs/head\n${beforeStatus}`,
    problem: "git command"
  },
  {
    name: "git in quotes",
    from: beforeStatus,
    to: `          "git" -C "$RUNNER_TEMP/pull.git" worktree add "$RUNNER_TEMP/tree" refs/head\n${beforeStatus}`,
    problem: "git command"
  },
  {
    name: "an argument after an allowed command",
    from: `git -C "$source_dir" checkout -q main -- "$FOLDER"`,
    to: `git -C "$source_dir" checkout -q main -- "$FOLDER" "$RUNNER_TEMP/../x"`,
    problem: "git command"
  },
  {
    name: "a second job",
    problem: "jobs",
    append: `\n  other:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: "true"\n`
  },
  {
    name: "an option written onto an allowed assignment",
    from: `-o StrictHostKeyChecking=yes"\n`,
    to: `-o StrictHostKeyChecking=yes"' -o ProxyCommand=true'\n`,
    problem: "assignment"
  },
  {
    name: "a second job with both fetching steps",
    problem: "step names",
    append:
      `\n  copy:\n    runs-on: ubuntu-24.04\n    environment: public-text\n    steps:\n      - name: Fetch the pull request's commits as data\n        run: "true"\n      - name: Fetch the check\n        env:\n          KEY: \${{ secrets.PUBLIC_TEXT_CHECK_KEY }}\n        run: python3 -I "$RUNNER_TEMP/other.py"\n`
  },
  {
    name: "the check's address set in the script",
    from: `          source_dir="$RUNNER_TEMP/source"\n`,
    to:
      `          SOURCE=$(jq -r .pull_request.head.repo.ssh_url "$GITHUB_EVENT_PATH")\n          source_dir="$RUNNER_TEMP/source"\n`,
    problem: "assignment"
  },
  {
    name: "git's settings changed",
    from: "GIT_CONFIG_KEY_0=http.https://github.com/.extraheader",
    to: "GIT_CONFIG_KEY_0=core.worktree",
    problem: "assignment"
  },
  {
    name: "a download by its path",
    from: beforeStatus,
    to:
      `          /usr/bin/curl -sL "https://github.com/$GITHUB_REPOSITORY/archive/refs/head.tar.gz" -o x.tgz\n${beforeStatus}`,
    problem: "fetching program"
  },
  {
    name: "a work tree named to git",
    from: beforeStatus,
    to: `          export GIT_WORK_TREE="$RUNNER_TEMP/tree"\n${beforeStatus}`,
    problem: "work tree"
  },
  {
    name: "a download",
    from: beforeStatus,
    to: `          curl -sL "https://github.com/$GITHUB_REPOSITORY/archive/refs/head.tar.gz" -o x.tgz\n${beforeStatus}`,
    problem: "fetching program"
  }
]

const here = "infra/ci-runner/test-public-text-workflow.mjs"
const why = `the check's key belongs to public-text.yml alone; see the header of ${here}`
const workflowsFolder = dirname(path)
const toCheck = (file) =>
  file === "public-text.yml"
    ? `check it for the five properties in the header of ${here} and add an edit there for any new way in`
    : "check its environments and workflow calls against the fourth property, "
      + `since ${why}`
const run = (root, ...args) => execFileSync("git", ["-C", root, ...args], { stdio: ["ignore", "pipe", "pipe"] })

// A job can read an environment's secrets by declaring that environment, and
// a job in an external reusable workflow could declare one on main. The only
// environments allowed here are the publishing job's and the Windows signing
// job's, each by its literal, separate name in that one job. Local reusable
// workflows are checked alongside their callers.
const allowedEnvironments = [
  { file: "publish-packages.yml", job: "publish", environment: "package-publishing" },
  { file: "release.yml", job: "windows", environment: "windows-signing" }
]
const otherProblems = (file, text) => {
  let workflow
  try {
    workflow = parse(text)
  } catch (error) {
    return [`unreadable: ${file} cannot be read: ${error instanceof Error ? error.message : String(error)}`]
  }
  const found = []
  const walk = (value, at) => {
    if (value === null || typeof value !== "object") return
    for (const [key, inner] of Object.entries(value)) {
      if (key === "environment") {
        const allowed = at.length === 2 && at[0] === "jobs"
          && allowedEnvironments.some((each) => each.file === file && each.job === at[1] && each.environment === inner)
        if (!allowed) {
          found.push(`environment: ${file} has an environment key at ${[...at, key].join(".")}; ${why}`)
        }
      }
      walk(inner, [...at, key])
    }
  }
  walk(workflow, [])
  for (const [name, job] of Object.entries(workflow?.jobs ?? {})) {
    if (job?.uses !== undefined && !String(job.uses).startsWith("./")) {
      found.push(`remote workflow: ${file}'s job ${name} calls one from outside the repository; ${why}`)
    }
  }
  return found
}
// Reads git's index for the whole test, and every case goes through it: each
// entry under .github, at any depth, as git records it. `.github` and the
// workflows' folder must be folders there; every entry under the workflows'
// folder must be a regular file, held by its mode and blob id, so that a
// change, a new mode, a new file or a removed one fails until its line in
// `expectedEntries` changes; and the workflows' text is read from those blobs
// alone. A missing public-text.yml is a line of its own. It returns its
// failures, and the workflow's text and the other workflows' when they could be
// read.
const checkIndex = (root, expected) => {
  const failures = []
  let raw
  try {
    raw = run(root, "ls-files", "-s", "-z", "--full-name", "--", ".github")
  } catch {
    return { failures: ["index: git's index cannot be read here"] }
  }
  // Paths are read as UTF-8 strictly: a byte that is not UTF-8, read as U+FFFD, would make two paths one.
  let listing
  try {
    listing = new TextDecoder("utf-8", { fatal: true }).decode(raw)
  } catch {
    return { failures: ["index: a path under .github is not UTF-8: rename it"] }
  }
  const held = new Map()
  for (const record of listing.split("\0").filter(Boolean)) {
    // The path follows the first tab, whole: with -z git writes it verbatim, a tab in it included.
    const tab = record.indexOf("\t")
    const [mode, blob, stage] = record.slice(0, tab).split(" ")
    const entry = record.slice(tab + 1)
    if (entry === ".github" || entry === ".github/workflows") {
      failures.push(`folder: ${entry} is not a folder in git's index (mode ${mode}): make it one`)
      continue
    }
    if (!entry.startsWith(".github/workflows/")) continue
    const file = entry.slice(".github/workflows/".length)
    if (stage !== "0" || (mode !== "100644" && mode !== "100755")) {
      failures.push(`entry: ${file} is not a regular file in git's index (mode ${mode}): make it one, or remove it`)
      continue
    }
    held.set(file, { mode, blob })
  }
  for (const [file, { mode, blob }] of held) {
    const want = expected.get(file)
    if (want === undefined) {
      failures.push(
        `new: ${file} is new under the workflows' folder (mode ${mode}, blob ${blob}): ${
          toCheck(file)
        }, then add it to expectedEntries in ${here}`
      )
    } else if (`${mode} ${blob}` !== want) {
      failures.push(
        `changed: ${file} changed (mode ${mode}, blob ${blob}): ${
          toCheck(file)
        }, then set its line in expectedEntries in ${here}`
      )
    }
  }
  for (const file of expected.keys()) {
    if (!held.has(file) && file !== "public-text.yml") {
      failures.push(
        `removed: ${file} is no longer a file under the workflows' folder: restore it, or remove it from expectedEntries in ${here}`
      )
    }
  }
  if (!held.has("public-text.yml")) {
    failures.push(
      "missing: public-text.yml is not a file under the workflows' folder, and this test reads it: restore it"
    )
    return { failures }
  }
  const read = (file) => run(root, "cat-file", "blob", held.get(file).blob).toString("utf8")
  const source = read("public-text.yml")
  failures.push(...problems(source).map((problem) => `public-text.yml: ${problem}`))
  const others = [...held.keys()]
    .filter((file) => !file.includes("/") && /\.ya?ml$/i.test(file) && file !== "public-text.yml")
    .map((file) => [file, read(file)])
  for (const [file, text] of others) failures.push(...otherProblems(file, text))
  return { failures, source, others, held: [...held.keys()] }
}
const checked = checkIndex(dirname(dirname(workflowsFolder)), expectedEntries)
if (checked.source === undefined) {
  for (const failure of checked.failures) process.stderr.write(`FAIL: ${failure}\n`)
  process.exit(1)
}
const { source, others, held } = checked
const failures = [...checked.failures]

// The same reading, shown on repositories of its own: each case must give its
// line and never an exception.
const workflowText = "on: pull_request_target\n"
const blobOf = (text) => createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest("hex")
const indexCases = [
  {
    name: ".github as a link",
    build: (root) => {
      mkdirSync(join(root, "real", "workflows"), { recursive: true })
      writeFileSync(join(root, "real", "workflows", "public-text.yml"), workflowText)
      symlinkSync("real", join(root, ".github"))
    },
    line: "folder: .github is not a folder"
  },
  {
    name: "a link under the workflows' folder",
    build: (root) => {
      mkdirSync(join(root, ".github", "workflows"), { recursive: true })
      writeFileSync(join(root, "copy.yml"), "jobs: {}\n")
      writeFileSync(join(root, ".github", "workflows", "public-text.yml"), workflowText)
      symlinkSync("../../copy.yml", join(root, ".github", "workflows", "ci.yml"))
    },
    line: "entry: ci.yml is not a regular file"
  },
  {
    name: "the workflow removed, its blob line kept",
    build: (root) => {
      mkdirSync(join(root, ".github", "workflows"), { recursive: true })
      writeFileSync(join(root, ".github", "workflows", "ci.yml"), "jobs: {}\n")
    },
    line: "missing: public-text.yml is not a file"
  },
  {
    name: "a changed workflow beside a copy whose name holds a tab",
    build: (root) => {
      mkdirSync(join(root, ".github", "workflows"), { recursive: true })
      writeFileSync(join(root, ".github", "workflows", "public-text.yml"), "on: push\n")
      writeFileSync(join(root, ".github", "workflows", "public-text.yml\tx"), workflowText)
    },
    line: "changed: public-text.yml changed"
  },
  {
    name: "a path that is not UTF-8 beside one holding U+FFFD",
    build: (root) => {
      const folder = join(root, ".github", "workflows")
      mkdirSync(folder, { recursive: true })
      writeFileSync(join(folder, "public-text.yml"), workflowText)
      writeFileSync(join(folder, "a\ufffd.yml"), "jobs: {}\n")
      writeFileSync(Buffer.concat([Buffer.from(`${folder}/a`), Buffer.from([0xff]), Buffer.from(".yml")]), "jobs: {}\n")
    },
    line: "index: a path under .github is not UTF-8"
  },
  {
    name: "a workflow whose name holds #",
    build: (root) => {
      mkdirSync(join(root, ".github", "workflows"), { recursive: true })
      writeFileSync(join(root, ".github", "workflows", "public-text.yml"), workflowText)
      writeFileSync(
        join(root, ".github", "workflows", "ci.yml#x.yml"),
        "jobs:\n  a:\n    runs-on: ubuntu-24.04\n    environment: public-text\n"
      )
    },
    line: "environment: ci.yml#x.yml has"
  },
  {
    name: "a blob that differs from the file checked out",
    build: (root) => {
      // Checked out, the file is the workflow's text in UTF-16, as its expected blob holds it; committed,
      // git has converted it to UTF-8, so the blob differs from what the disk shows.
      mkdirSync(join(root, ".github", "workflows"), { recursive: true })
      writeFileSync(join(root, ".gitattributes"), "*.yml working-tree-encoding=UTF-16LE\n")
      writeFileSync(join(root, ".github", "workflows", "public-text.yml"), Buffer.from(workflowText, "utf16le"))
    },
    expected: new Map([["public-text.yml", `100644 ${blobOf(Buffer.from(workflowText, "utf16le"))}`]]),
    line: "changed: public-text.yml changed"
  },
  {
    name: "the workflow made executable, its text kept",
    build: (root) => {
      // Git records the executable bit only where it reads file modes; set it so that it does.
      run(root, "config", "core.fileMode", "true")
      mkdirSync(join(root, ".github", "workflows"), { recursive: true })
      writeFileSync(join(root, ".github", "workflows", "public-text.yml"), workflowText, { mode: 0o755 })
    },
    line: "changed: public-text.yml changed (mode 100755"
  }
]
const expectedWorkflow = new Map([["public-text.yml", `100644 ${blobOf(workflowText)}`]])
for (const { name, build, expected = expectedWorkflow, line } of indexCases) {
  const root = mkdtempSync(join(tmpdir(), "public-text-index-"))
  try {
    run(root, "init", "-q")
    build(root)
    run(root, "add", "-A")
    const found = checkIndex(root, expected).failures
    if (!found.some((each) => each.startsWith(line))) {
      failures.push(`the index case "${name}" does not give "${line}": ${JSON.stringify(found)}`)
    }
  } catch (error) {
    failures.push(
      `the index case "${name}" ends in an exception: ${error instanceof Error ? error.message : String(error)}`
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// The same check, shown to fail on each edit to the other workflows.
const otherEdits = [
  {
    name: "an environment in ci.yml",
    from: "    runs-on:",
    to: "    environment: public-text\n    runs-on:",
    problem: "environment"
  },
  {
    name: "an environment by an expression in ci.yml",
    from: "    runs-on:",
    to: "    environment: ${{ format('{0}-{1}', 'public', 'text') }}\n    runs-on:",
    problem: "environment"
  },
  {
    name: "an environment by a variable in ci.yml",
    from: "    runs-on:",
    to: "    environment:\n      name: ${{ vars.SOME_NAME }}\n    runs-on:",
    problem: "environment"
  },
  {
    name: "an environment key written as a YAML escape in ci.yml",
    from: "    runs-on:",
    to: "    \"environmen\\u0074\": public-text\n    runs-on:",
    problem: "environment"
  },
  {
    name: "a workflow from outside the repository called from ci.yml",
    from: "jobs:\n",
    to:
      "jobs:\n  report:\n    uses: some-owner/some-repo/.github/workflows/report.yml@0123456789abcdef0123456789abcdef01234567\n",
    problem: "remote workflow"
  },
  {
    name: "the publishing job takes the public text environment",
    file: "publish-packages.yml",
    from: "    environment: package-publishing\n",
    to: "    environment: public-text\n",
    problem: "environment"
  },
  {
    name: "the publishing job takes a dynamic environment",
    file: "publish-packages.yml",
    from: "    environment: package-publishing\n",
    to: "    environment: ${{ vars.ENVIRONMENT }}\n",
    problem: "environment"
  },
  {
    name: "another job takes the package publishing environment",
    file: "publish-packages.yml",
    from: "jobs:\n",
    to: "jobs:\n  other:\n    runs-on: ubuntu-24.04\n    environment: package-publishing\n",
    problem: "environment"
  },
  {
    name: "the Windows signing job takes the public text environment",
    file: "release.yml",
    from: "    environment: windows-signing\n",
    to: "    environment: public-text\n",
    problem: "environment"
  },
  {
    name: "the Windows signing job takes its environment by name and URL",
    file: "release.yml",
    from: "    environment: windows-signing\n",
    to: "    environment:\n      name: windows-signing\n      url: https://example.com\n",
    problem: "environment"
  },
  {
    name: "another release job takes the Windows signing environment",
    file: "release.yml",
    from: "  list:\n",
    to: "  list:\n    environment: windows-signing\n",
    problem: "environment"
  },
  {
    name: "the Windows signing environment in ci.yml",
    from: "    runs-on:",
    to: "    environment: windows-signing\n    runs-on:",
    problem: "environment"
  }
]
for (const { name, file = "ci.yml", from, to, problem } of otherEdits) {
  const text = others.find(([filename]) => filename === file)?.[1]
  if (!text?.includes(from)) {
    failures.push(`the edit "${name}" no longer applies to ${file}; update it`)
  } else if (!otherProblems(file, text.replace(from, to)).some((each) => each.startsWith(`${problem}:`))) {
    failures.push(`the edit "${name}" does not fail with "${problem}"`)
  }
}
for (const { name, from, to, append = "", cut, problem } of edits) {
  const anchor = from ?? cut
  if (anchor !== undefined && !source.includes(anchor)) {
    failures.push(`the edit "${name}" no longer applies to public-text.yml; update it`)
    continue
  }
  const edited = cut !== undefined
    ? source.slice(0, source.indexOf(cut))
    : from === undefined
    ? source
    : source.replace(from, to)
  const found = problems(edited + append)
  if (!found.some((each) => each.startsWith(`${problem}:`))) {
    failures.push(`the edit "${name}" does not fail with "${problem}": ${JSON.stringify(found)}`)
  }
}

if (failures.length > 0) {
  for (const failure of failures) process.stderr.write(`FAIL: ${failure}\n`)
  process.exit(1)
}
process.stdout.write(
  `the ${held.length} files under the workflows' folder match their modes and blobs, public-text.yml holds, `
    + `each of its ${edits.length} edits fails with the problem it causes, `
    + `and the ${others.length} other workflow file(s) use only permitted environments and local reusable workflows\n`
)
