// SPDX-License-Identifier: AGPL-3.0-only
// Fails unless a Vitest run's JSON report shows each case that needs another
// account, of the test files named, as passed. The Windows Engine job runs
// those cases as the runner's account and again as a standard account, and a
// case that is skipped or not run holds nothing, whatever left it out: a
// filter, a shard, a condition of the step, or a variable the account's run
// did not get, which leaves the case's own condition false. So each run's
// report is read for the cases themselves, rather than its command for what
// it should run.
//
// usage: node infra/ci-runner/require-cases.mjs <report> <test file>...
//
// The report is the one `--reporter=json --outputFile.json=<report>` writes.
// A case is found by its describe block and its own name, and by the file it
// is in, which the report names by its full path, in the system's form.
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

/**
 * The cases that need another account, by test file, each as its describe
 * block and its own name.
 */
export const crossAccountCases = {
  "packages/engine/test/Relay.test.ts": [
    ["Relay users on Windows", "closes a connection of another account's process unread, with no answer"]
  ],
  "packages/engine/test/TcpTable.test.ts": [
    ["TcpTable.makeOwners on Windows", "finds another account's connection to be that account's"],
    ["TcpTable.makeOwners on Windows", "run as another account, finds that account's connection and this one's apart"]
  ]
}

/**
 * The problems that keep `report`, a Vitest JSON report as parsed, from
 * showing each case of `files` as passed: a file this does not know, and a
 * case that is not in the report, or is there with a status other than
 * passed, each time it is there.
 */
export const caseProblems = (report, files) => {
  const problems = []
  const results = Array.isArray(report?.testResults) ? report.testResults : []
  for (const file of files) {
    const cases = crossAccountCases[file]
    if (cases === undefined) {
      problems.push(`${file} holds no case that needs another account`)
      continue
    }
    const inFile = results.filter((result) =>
      typeof result?.name === "string" && result.name.replaceAll("\\", "/").endsWith(`/${file}`)
    )
    for (const [block, name] of cases) {
      const found = inFile.flatMap((result) => Array.isArray(result.assertionResults) ? result.assertionResults : [])
        .filter((each) =>
          Array.isArray(each?.ancestorTitles) && each.ancestorTitles.length === 1 && each.ancestorTitles[0] === block
          && each.title === name
        )
      if (found.length === 0) problems.push(`"${block} > ${name}" of ${file} did not run`)
      for (const each of found.filter((one) => one.status !== "passed")) {
        problems.push(`"${block} > ${name}" of ${file} is ${each.status}, not passed`)
      }
    }
  }
  return problems
}

const main = ([path, ...files]) => {
  if (path === undefined || files.length === 0) {
    process.stderr.write("usage: require-cases.mjs <report> <test file>...\n")
    return 2
  }
  let report
  try {
    report = JSON.parse(readFileSync(path, "utf8"))
  } catch (error) {
    process.stderr.write(`require-cases: ${path} cannot be read as a report: ${error.message}\n`)
    return 1
  }
  const problems = caseProblems(report, files)
  for (const problem of problems) process.stderr.write(`require-cases: ${problem}\n`)
  if (problems.length > 0) return 1
  process.stdout.write(`require-cases: every case with another account of ${files.join(" and ")} passed\n`)
  return 0
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)))
