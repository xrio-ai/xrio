// SPDX-License-Identifier: AGPL-3.0-only
// Run by check-packed.sh on each packed file: holds an MIT package, as packed
// for a registry, to the license boundary, as `lint/PackedBoundary.ts` says,
// prints each thing that keeps it from it, and exits 1 when anything does.
//
// usage: node boundary-check.mjs <packed file>
import { packedProblems } from "../../lint/PackedBoundary.ts"

const [packed] = process.argv.slice(2)
if (packed === undefined) {
  process.stderr.write("usage: node boundary-check.mjs <packed file>\n")
  process.exit(2)
}
const problems = packedProblems(packed)
for (const problem of problems) process.stderr.write(`${problem}\n`)
process.exit(problems.length === 0 ? 0 : 1)
