// SPDX-License-Identifier: AGPL-3.0-only
// Runs the test files Vitest would run for the options and folder given, but
// for those named after --except, which the Windows jobs leave out until
// Windows can run them. Vitest's own --exclude reaches only the root
// configuration, not its projects, so the files to run are listed first and
// then named one by one. Each file left out must be one Vitest would have run
// here, so that a name that no longer reaches a file fails rather than leaves
// a list that only looks shorter.
//
// usage: node infra/ci-runner/vitest-except.mjs <vitest option>... <folder> [--except <file>...]
//
// The folder is the last argument before --except; the Vitest options before
// it, such as --project unit or --testTimeout=20000, go to both the listing
// and the run.
//
// Vitest is started as node runs this, by its own entry, so that nothing
// depends on how a shell starts node_modules/.bin's scripts on Windows.
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"

/**
 * The files of `listed` to run, each as a path from `root` with `/`
 * between its folders, and the problems that keep them from being run: a
 * file of `excepted` that is not among `listed`, or one to run that Vitest's
 * filter would take for a file left out. That filter matches any path holding
 * it, each made lower case as `toLocaleLowerCase` makes it, so the paths are
 * compared so too.
 * `relativeTo` is the system's `path.relative`, which a test can give as
 * another system's.
 */
export const filesToRun = (root, listed, excepted, relativeTo = relative) => {
  const paths = listed.map((file) => relativeTo(root, file).split("\\").join("/"))
  const problems = excepted
    .filter((file) => !paths.includes(file))
    .map((file) => `${file} is left out, but Vitest would not run it here: take it off the list`)
  const run = paths.filter((path) => !excepted.includes(path))
  for (const path of run) {
    for (const file of excepted.filter((each) => each.toLocaleLowerCase().includes(path.toLocaleLowerCase()))) {
      problems.push(`${path} would also run ${file}, which is left out`)
    }
  }
  if (run.length === 0) problems.push("no file is left to run")
  return { run, problems }
}

const main = (argv) => {
  const at = argv.indexOf("--except")
  const selection = at === -1 ? argv : argv.slice(0, at)
  const excepted = at === -1 ? [] : argv.slice(at + 1)
  const options = selection.slice(0, -1)
  const vitest = fileURLToPath(new URL("../../node_modules/vitest/vitest.mjs", import.meta.url))
  const root = process.cwd()
  const folder = mkdtempSync(join(tmpdir(), "vitest-except-"))
  try {
    const json = join(folder, "files.json")
    const list = spawnSync(process.execPath, [vitest, "list", "--filesOnly", `--json=${json}`, ...selection], {
      stdio: "inherit"
    })
    if (list.status !== 0) {
      process.stderr.write(`vitest list ended with ${list.status ?? list.signal}\n`)
      return 1
    }
    const listed = JSON.parse(readFileSync(json, "utf8")).map((entry) => entry.file)
    const { run, problems } = filesToRun(root, listed, excepted)
    for (const problem of problems) process.stderr.write(`vitest-except: ${problem}\n`)
    if (problems.length > 0) return 1
    process.stdout.write(`Running ${run.length} of ${listed.length} files, ${excepted.length} left out\n`)
    const tests = spawnSync(process.execPath, [vitest, "run", ...options, ...run], { stdio: "inherit" })
    return tests.status ?? 1
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)))
