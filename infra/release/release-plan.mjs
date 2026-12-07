// SPDX-License-Identifier: AGPL-3.0-only
// Reads the release plan `changeset status --output` writes, for
// check-release-note.sh: whether Changesets read every note it was to read,
// which of the notes a pull request adds count as its release note, and
// whether the plan would make the release 1.0.0.
//
//   node release-plan.mjs <plan.json> <config.json> <read> <added>
//
// <read> and <added> are files of note ids, each ended by a NUL: the notes
// the head adds or changes, which `changeset version` will read from the
// files, and the notes it adds. A note to be read that the plan does not
// hold is refused: `changeset status --since` finds its notes in git's list
// of changed files, which quotes a name it cannot print plainly, so such a
// note would go unread here and be read at the release.
//
// A note counts when it is Changesets' empty note, which names no package,
// or when it moves a package of the release's own fixed group, the one that
// holds xrio-dev, whose version is the release's: a note that moves only a
// package outside that group, as the tests' own, moves no version a release
// carries. Each added note that counts is written to standard output, ended
// by a NUL.
//
// A plan that moves any package from below 1.0.0 to 1.0.0 or above is
// refused, naming its notes, since no note chooses that version.
//
// It exits 1 when it refuses, saying why, and 2 when it cannot read its
// files or no fixed group holds xrio-dev.
import { readFileSync } from "node:fs"

const fail = (why) => {
  process.stderr.write(`release-plan.mjs: ${why}\n`)
  process.exit(2)
}
const [planPath, configPath, readPath, addedPath] = process.argv.slice(2)
let plan
let config
let read
let added
try {
  plan = JSON.parse(readFileSync(planPath, "utf8"))
  config = JSON.parse(readFileSync(configPath, "utf8"))
  read = readFileSync(readPath, "utf8").split("\0").filter(Boolean)
  added = readFileSync(addedPath, "utf8").split("\0").filter(Boolean)
} catch (error) {
  fail(`the plan, the configuration or the notes' lists could not be read: ${error.message}`)
}
const refusals = []
// A note's file, as JSON writes a string, so that no name prints a character that is not plain.
const named = (id) => JSON.stringify(`.changeset/${id}.md`)

const planned = new Set(plan.changesets.map((changeset) => changeset.id))
for (const id of read.filter((each) => !planned.has(each))) {
  refusals.push(
    `Changesets did not read ${named(id)}, which \`changeset version\` would read: name it as \`pnpm changeset\` does`
  )
}

// A fixed group's pattern, as Changesets' configuration writes one: a name, or one with * for any part of a name.
const matches = (pattern, name) =>
  new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/gu, "\\$&")).join("[^/]*")}$`, "u")
    .test(name)
const group = (config.fixed ?? []).find((patterns) => patterns.some((pattern) => matches(pattern, "xrio-dev")))
if (group === undefined) fail("no fixed group of .changeset/config.json holds xrio-dev, whose version is the release's")
const released = (name) => group.some((pattern) => matches(pattern, name))

for (const id of added) {
  const note = plan.changesets.find((changeset) => changeset.id === id)
  if (note === undefined) continue
  if (
    note.releases.length === 0 || note.releases.some((release) => release.type !== "none" && released(release.name))
  ) {
    process.stdout.write(`${id}\0`)
  }
}

const major = (version) => Number(version.split(".")[0])
const crossing = plan.releases.filter((release) =>
  release.type !== "none" && major(release.oldVersion) === 0 && major(release.newVersion) >= 1
)
if (crossing.length > 0) {
  const notes = plan.changesets
    .filter((changeset) => changeset.releases.some((release) => release.type === "major"))
    .map((changeset) => named(changeset.id))
  const [first] = crossing
  refusals.push(
    `the notes would take ${first.name} from ${first.oldVersion} to ${first.newVersion}, which no note chooses: `
      + notes.join(" ")
  )
}

for (const refusal of refusals) process.stderr.write(`check-release-note.sh: ${refusal}\n`)
process.exit(refusals.length > 0 ? 1 : 0)
