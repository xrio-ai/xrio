// SPDX-License-Identifier: AGPL-3.0-only
// Run by check-packed.sh and check-command.sh on each packed file: holds the
// name its manifest gives to the names the packages are published under,
// `tests/PackageNames.ts`'s list, and, given the folder it was packed from,
// to the name the list gives that folder. Prints what is wrong and exits 1
// when the name is not one of them.
//
// usage: node names-check.mjs <packed file> [<folder from the repository's root>]
import { execFileSync } from "node:child_process"
import { packedNameProblem } from "../../tests/PackageNames.ts"

const [packed, folder] = process.argv.slice(2)
if (packed === undefined) {
  process.stderr.write("usage: node names-check.mjs <packed file> [<folder from the repository's root>]\n")
  process.exit(2)
}
const { name } = JSON.parse(execFileSync("tar", ["-xzOf", packed, "package/package.json"], { encoding: "utf8" }))
const problem = packedNameProblem(typeof name === "string" ? name : undefined, folder)
if (problem !== undefined) {
  process.stderr.write(`${problem}\n`)
  process.exit(1)
}
