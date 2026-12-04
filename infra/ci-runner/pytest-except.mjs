// SPDX-License-Identifier: AGPL-3.0-only
// Runs the Python SDK's tests on the Python given, but for the tests named
// after --except, which the Windows jobs leave out until Windows can run them.
// pytest's --deselect takes any test whose id starts with what it is given,
// and says nothing of one that matches none, so the tests are collected first:
// each name left out must be a test's id, or the id a parametrized test's
// cases share before their [, and each id deselected must start no other id,
// so that a name that no longer reaches a test fails, and none leaves out a
// test it does not name.
//
// usage: node infra/ci-runner/pytest-except.mjs <python version> [--except <test id>...]
//
// The ids are pytest's, from sdks/python: tests/test_file.py::test_name.
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

/**
 * The ids of `collected` to deselect for the names of `excepted`, and the
 * problems that keep them from being deselected: a name that is no test's id
 * and no parametrized test's, and an id that would deselect another test too.
 */
export const idsToDeselect = (collected, excepted) => {
  const problems = []
  const deselect = []
  for (const name of excepted) {
    const ids = collected.filter((id) => id === name || id.startsWith(`${name}[`))
    if (ids.length === 0) problems.push(`${name} is left out, but pytest collects no such test: take it off the list`)
    deselect.push(...ids)
  }
  for (const id of deselect) {
    for (const other of collected.filter((each) => each !== id && each.startsWith(id) && !deselect.includes(each))) {
      problems.push(`deselecting ${id} would also deselect ${other}, which is not left out`)
    }
  }
  return { deselect, problems }
}

const main = (argv) => {
  const [python, ...rest] = argv
  const excepted = rest[0] === "--except" ? rest.slice(1) : []
  if (python === undefined || (rest.length > 0 && rest[0] !== "--except")) {
    process.stderr.write("usage: pytest-except.mjs <python version> [--except <test id>...]\n")
    return 2
  }
  const pytest = ["run", "--directory", "sdks/python", "--locked", "--python", python, "pytest"]
  const collect = spawnSync("uv", [...pytest, "--collect-only", "-q"], { encoding: "utf8" })
  if (collect.status !== 0) {
    process.stderr.write(collect.stdout + collect.stderr)
    process.stderr.write(`pytest --collect-only ended with ${collect.status ?? collect.signal}\n`)
    return 1
  }
  const collected = collect.stdout.split(/\r?\n/).filter((line) => line.includes("::"))
  const { deselect, problems } = idsToDeselect(collected, excepted)
  for (const problem of problems) process.stderr.write(`pytest-except: ${problem}\n`)
  if (problems.length > 0) return 1
  process.stdout.write(
    `Running ${collected.length - deselect.length} of ${collected.length} tests, ${deselect.length} left out\n`
  )
  const tests = spawnSync("uv", [...pytest, ...deselect.map((id) => `--deselect=${id}`)], { stdio: "inherit" })
  return tests.status ?? 1
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)))
