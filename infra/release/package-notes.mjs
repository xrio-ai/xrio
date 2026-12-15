// SPDX-License-Identifier: AGPL-3.0-only
// Collect one version's sections from the release group's Changesets changelogs.
// With --workspace, it reads only the changelogs of the group's packages that
// are published on npm, as Published.ts lists them: the release's notes are
// the published packages', and the Engine, the driver and the content
// package, which are never published, are not named in them. A change section
// that holds nothing but the lines Changesets writes for a package moved with
// its dependencies, as `- xrio-contract@0.1.0`, is left out, so that the
// version every package of the group moves to adds no section of its own.
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { namesOn } from "../packages/Published.ts"
import { notesForVersion } from "./ChangelogNotes.ts"
import { releaseGroup } from "./fixed-group.mjs"

const fail = (reason) => {
  process.stderr.write(`package-notes.mjs: ${reason}\n`)
  process.exit(1)
}

const workspaceChangelogs = (workspace) => {
  const config = JSON.parse(readFileSync(join(workspace, ".changeset/config.json"), "utf8"))
  const released = releaseGroup(config)
  if (released === undefined) return []
  const listed = execFileSync("pnpm", ["--recursive", "list", "--depth", "-1", "--json"], {
    cwd: workspace,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"]
  })
  const published = new Set(Object.values(namesOn("npm")))
  return JSON.parse(listed)
    .filter((entry) => released(entry.name) && published.has(entry.name))
    .map((entry) => join(entry.path, "CHANGELOG.md"))
}

const [version, ...arguments_] = process.argv.slice(2)
if (version === undefined || arguments_.length === 0 || (arguments_[0] === "--workspace" && arguments_.length !== 2)) {
  fail("usage: node package-notes.mjs <version> <changelog>... | <version> --workspace <checkout>")
}
let changelogs
try {
  changelogs = arguments_[0] === "--workspace" ? workspaceChangelogs(arguments_[1]) : arguments_
} catch {
  fail("the workspace release group could not be read")
}
if (changelogs.length === 0) fail("the workspace release group has no changelogs")

const sections = []
for (const changelog of changelogs) {
  let contents
  try {
    contents = readFileSync(changelog, "utf8")
  } catch {
    fail(`${changelog} cannot be read`)
  }
  const notes = notesForVersion(contents, version)
  if (notes === undefined) fail(`${changelog} has no section for ${version}`)
  if (notes.length > 0 && notes !== "No changes in this release.") {
    const [heading] = contents.split("\n", 1)
    sections.push({ name: heading.replace(/^# /u, "").trim(), notes })
  }
}
if (sections.length === 0) fail(`the changelogs have no release notes for ${version}`)
const combined = sections.length === 1
  ? sections[0].notes
  : sections.map(({ name, notes }) => `## ${name}\n\n${notes}`).join("\n\n")
process.stdout.write(`${combined}\n`)
