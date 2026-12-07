// SPDX-License-Identifier: AGPL-3.0-only
// Reads the release plan `changeset status --output` writes, for
// check-release-note.sh: which of the notes a pull request adds count as its
// release note, and whether the plan would make the release 1.0.0.
//
//   node release-plan.mjs <plan.json> <config.json> [<added note id>...]
//
// A note counts when it is Changesets' empty note, which names no package,
// or when it moves a package of the release's own fixed group, the one that
// holds xrio-dev, whose version is the release's: a note that moves only a
// package outside that group, as the tests' own, moves no version a release
// carries. Each added note that counts is printed on a line of its own.
//
// A plan that moves any package from below 1.0.0 to 1.0.0 or above is
// refused, naming its notes, since no note chooses that version: it exits 1,
// and 2 when it cannot read its files.
import { readFileSync } from "node:fs"

const [planPath, configPath, ...added] = process.argv.slice(2)
let plan
let config
try {
  plan = JSON.parse(readFileSync(planPath, "utf8"))
  config = JSON.parse(readFileSync(configPath, "utf8"))
} catch (error) {
  process.stderr.write(`release-plan.mjs: the plan or the configuration could not be read: ${error.message}\n`)
  process.exit(2)
}

// A fixed group's pattern, as Changesets' configuration writes one: a name, or one with * for any part of a name.
const matches = (pattern, name) =>
  new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/gu, "\\$&")).join("[^/]*")}$`, "u")
    .test(name)
const group = (config.fixed ?? []).find((patterns) => patterns.some((pattern) => matches(pattern, "xrio-dev"))) ?? [
  "xrio-dev"
]
const released = (name) => group.some((pattern) => matches(pattern, name))

for (const id of added) {
  const note = plan.changesets.find((changeset) => changeset.id === id)
  if (note === undefined) continue
  if (
    note.releases.length === 0 || note.releases.some((release) => release.type !== "none" && released(release.name))
  ) {
    process.stdout.write(`${id}\n`)
  }
}

const major = (version) => Number(version.split(".")[0])
const crossing = plan.releases.filter((release) =>
  release.type !== "none" && major(release.oldVersion) === 0 && major(release.newVersion) >= 1
)
if (crossing.length > 0) {
  const notes = plan.changesets
    .filter((changeset) => changeset.releases.some((release) => release.type === "major"))
    .map((changeset) => `.changeset/${changeset.id}.md`)
  const [first] = crossing
  process.stderr.write(
    `check-release-note.sh: the notes would take ${first.name} from ${first.oldVersion} to ${first.newVersion}, `
      + `which no note chooses: ${notes.join(" ")}\n`
  )
  process.exit(1)
}
