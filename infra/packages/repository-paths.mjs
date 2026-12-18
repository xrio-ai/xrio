// SPDX-License-Identifier: AGPL-3.0-only
// Run by check-command.sh on the packed xrio package's files: says where
// what the package tells a user names a path of the repository at <root>,
// which a user of the installed package does not have: a string of a
// JavaScript file in <folder>, the folder the packed file was unpacked in,
// which holds its package/, or a line of a Markdown file there, as the skill
// file `xrio skill install` writes (apps/xrio/scripts/RepositoryPaths.ts says
// which paths, and what of the code it reads). Each file is named by its path
// under <folder>. Exits 0 where nothing names one, 1 where something does,
// and 2, saying why, where it cannot read its arguments or <folder>'s
// package/, cannot list the repository's files, or a JavaScript file does
// not parse.
//
// usage: node repository-paths.mjs <root> <folder>
import { execFileSync } from "node:child_process"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { namedIn, pathsIn, repositoryPaths } from "../../apps/xrio/scripts/RepositoryPaths.ts"

const [root, folder] = process.argv.slice(2)
if (root === undefined || folder === undefined) {
  process.stderr.write("usage: node repository-paths.mjs <root> <folder>\n")
  process.exit(2)
}
let tracked
try {
  tracked = execFileSync("git", ["-C", root, "ls-files", "-z"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
} catch (error) {
  process.stderr.write(
    `the repository's files cannot be listed: ${error instanceof Error ? error.message : String(error)}\n`
  )
  process.exit(2)
}
// What the package holds at its own top, as its package.json, which its code names from its own folder.
let own
try {
  own = new Set(readdirSync(join(folder, "package")))
} catch (error) {
  process.stderr.write(
    `${folder} holds no package to read: ${error instanceof Error ? error.message : String(error)}\n`
  )
  process.exit(2)
}
const paths = repositoryPaths(tracked.split("\0").filter((file) => file !== ""), own)
/** At most this many characters of a text are shown around the path it names. */
const shown = 60
// The README links to files a reader can open without a checkout. Leave link
// labels and the rest of each line in the check, including relative links.
const githubLink =
  /\]\(https:\/\/(?:github\.com\/xrio-ai\/xrio\/blob|raw\.githubusercontent\.com\/xrio-ai\/xrio)\/main\/[\w./-]+\)/gu
let found = 0
let unreadable = 0
for (const name of readdirSync(folder, { recursive: true, encoding: "utf8" }).toSorted()) {
  const source = name.endsWith(".js") || name.endsWith(".cjs") || name.endsWith(".md")
    ? readFileSync(join(folder, name), "utf8")
    : undefined
  if (source === undefined) continue
  let named
  if (name.endsWith(".md")) {
    const markdown = name === join("package", "README.md") ? source.replaceAll(githubLink, "]") : source
    named = markdown.split("\n").flatMap((text) => pathsIn(text, paths).map((path) => ({ path, text })))
  } else {
    const read = namedIn(source, paths)
    // The Result's tag, read as it is, since `effect` and its Result.isFailure do not resolve from this folder:
    // the root package does not depend on it. test-check-command.sh's unparsable case fails if the tag reads otherwise.
    if (read._tag === "Failure") {
      process.stderr.write(`${name} cannot be read as JavaScript: ${read.failure}\n`)
      unreadable++
      continue
    }
    named = read.success
  }
  for (const { path, text } of named) {
    const at = text.replaceAll("\\", "/").indexOf(path)
    const excerpt = text.slice(Math.max(0, at - shown), at + path.length + shown).replaceAll("\n", " ")
    process.stderr.write(
      `${name}: a ${name.endsWith(".md") ? "line" : "string"} names the repository's ${path}: ${excerpt}\n`
    )
    found++
  }
}
process.exit(unreadable > 0 ? 2 : found > 0 ? 1 : 0)
