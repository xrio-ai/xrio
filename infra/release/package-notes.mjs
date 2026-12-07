// SPDX-License-Identifier: AGPL-3.0-only
// Collect one version's sections from the release group's Changesets changelogs.
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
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
  return JSON.parse(listed).filter((entry) => released(entry.name)).map((entry) => join(entry.path, "CHANGELOG.md"))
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
  const [heading, ...versions] = contents.split(/^## /mu)
  const section = versions.find((text) => text.split("\n", 1)[0].trim() === version)
  if (section === undefined) fail(`${changelog} has no section for ${version}`)
  const firstLine = section.indexOf("\n")
  const notes = firstLine < 0 ? "" : section.slice(firstLine + 1).trim()
  if (notes.length > 0 && notes !== "No changes in this release.") {
    sections.push({ name: heading.split("\n")[0].replace(/^# /u, "").trim(), notes })
  }
}
if (sections.length === 0) fail(`the changelogs have no release notes for ${version}`)
const combined = sections.length === 1
  ? sections[0].notes
  : sections.map(({ name, notes }) => `## ${name}\n\n${notes}`).join("\n\n")
process.stdout.write(`${combined}\n`)
