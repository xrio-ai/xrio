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

// Changesets uses a level-two version heading. Markdown examples can use
// the same spelling inside a backtick or tilde fence.
const versionHeading = /^## ([0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.+-]+)?)\s*$/u
const fenceLine = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/u
const notesForVersion = (contents, wantedVersion) => {
  let fence
  let collecting = false
  const notes = []
  for (const line of contents.split("\n")) {
    const marker = fenceLine.exec(line)
    if (fence !== undefined) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && marker[2].trim() === "") {
        fence = undefined
      }
    } else if (marker) {
      fence = marker[1]
    } else {
      const heading = versionHeading.exec(line)
      if (heading) {
        if (collecting) break
        collecting = heading[1] === wantedVersion
        continue
      }
    }
    if (collecting) notes.push(line)
  }
  return collecting ? notes.join("\n").trim() : undefined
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
