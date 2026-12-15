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

// Changesets uses a level-two version heading. Markdown examples can use
// the same spelling inside a backtick or tilde fence.
const versionHeading = /^## ([0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.+-]+)?)\s*$/u
const fenceLine = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/u
// A change section's heading, as `### Patch Changes`, and a line Changesets
// writes for a package moved with its dependencies: a list item naming a
// package at a version, at any depth, or the line it can put above them.
const changeHeading = /^### /u
const dependencyLine = /^\s*- (?:Updated dependencies(?: \[[^\]]*\])?|(?:@[\w.-]+\/)?[\w.-]+@[0-9]\S*)\s*$/u
const notesForVersion = (contents, wantedVersion) => {
  let fence
  let collecting = false
  const parts = [[]]
  for (const line of contents.split("\n")) {
    const marker = fenceLine.exec(line)
    let outside = false
    if (fence !== undefined) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && marker[2].trim() === "") {
        fence = undefined
      }
    } else if (marker) {
      fence = marker[1]
    } else {
      outside = true
      const heading = versionHeading.exec(line)
      if (heading) {
        if (collecting) break
        collecting = heading[1] === wantedVersion
        continue
      }
    }
    if (!collecting) continue
    if (outside && changeHeading.test(line)) parts.push([])
    parts.at(-1).push({ line, outside })
  }
  if (!collecting) return undefined
  // The text before the first change section, and each section that holds anything but dependency lines.
  const kept = parts.filter((part, index) => {
    if (index === 0) return true
    const body = part.slice(1).filter(({ line }) => line.trim() !== "")
    return !body.every(({ line, outside }) => outside && dependencyLine.test(line))
  })
  return kept.flat().map(({ line }) => line).join("\n").trim()
}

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
