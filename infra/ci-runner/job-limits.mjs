// SPDX-License-Identifier: AGPL-3.0-only
// Prints each job of the workflow at the path given, and its timeout-minutes:
// a positive whole number, "none" when it sets none, or "unreadable" when it
// sets one that is not a positive whole number, as an expression. Read with a YAML parser, so
// that no layout of the file, its quoting or its shell text changes what a
// job's own limit is.
import { readFileSync } from "node:fs"
import { parse } from "yaml"

const read = () => {
  try {
    return parse(readFileSync(process.argv[2] ?? "", "utf8"))
  } catch (error) {
    process.stderr.write(`The workflow cannot be read: ${error instanceof Error ? error.message : String(error)}\n`)
    return process.exit(1)
  }
}
const jobs = read()?.jobs
if (jobs === null || typeof jobs !== "object" || Object.keys(jobs).length === 0) {
  process.stderr.write("The workflow has no jobs\n")
  process.exit(1)
}
for (const [name, job] of Object.entries(jobs)) {
  const minutes = job?.["timeout-minutes"]
  const limit = minutes === undefined ? "none" : Number.isInteger(minutes) && minutes > 0 ? minutes : "unreadable"
  process.stdout.write(`${name} ${limit}\n`)
}
