// SPDX-License-Identifier: AGPL-3.0-only
// Reads the release plan `changeset status --output` writes: for
// check-release-note.sh, which of the notes a pull request adds count as its
// release note, and for version-release.sh, the version the plan gives the
// release; for both, whether the plan would make the release 1.0.0.
//
//   node release-plan.mjs <plan.json> <config.json> <added> <changed>
//   node release-plan.mjs --version <plan.json> <config.json>
//
// <added> is a file of the ids of the notes the head adds, and <changed> of
// those it adds or changes, each ended by a NUL.
//
// With --version, it prints the version the plan moves the release's own
// fixed group to, the one that holds xrio-ai, and prints nothing when the
// plan moves none of its packages, as when every note is empty. A plan that
// moves the group's packages to more than one version is refused.
//
// A note counts when it is Changesets' empty note, which names no package,
// or when it moves a package of the release's own fixed group, the one that
// holds xrio-ai, whose version is the release's: a note that moves only a
// package outside that group, as the tests' own, moves no version a release
// carries. Each added note that counts is written to standard output, ended
// by a NUL.
//
// A note the head adds or changes that names a package other than those
// published on npm, as
// Published.ts lists them, is refused: the release's notes are read from the
// published packages' changelogs alone (package-notes.mjs), so the words of
// a note on the Engine, the driver or the content package would move the
// release and be in none of its notes. Such a change names xrio-ai, which
// bundles all three.
//
// A plan that moves any package from below 1.0.0 to 1.0.0 or above is
// refused, naming its notes, since no note chooses that version.
//
// It exits 1 when it refuses, saying why, and 2 when it cannot read its
// files or no fixed group holds xrio-ai.
import { readFileSync } from "node:fs"
import { namesOn } from "../packages/Published.ts"
import { releaseGroup } from "./fixed-group.mjs"

const fail = (why) => {
  process.stderr.write(`release-plan.mjs: ${why}\n`)
  process.exit(2)
}
const versionOnly = process.argv[2] === "--version"
const [planPath, configPath, addedPath, changedPath] = process.argv.slice(versionOnly ? 3 : 2)
let plan
let config
let added = []
let changed = []
try {
  plan = JSON.parse(readFileSync(planPath, "utf8"))
  config = JSON.parse(readFileSync(configPath, "utf8"))
  if (!versionOnly) {
    added = readFileSync(addedPath, "utf8").split("\0").filter(Boolean)
    changed = readFileSync(changedPath, "utf8").split("\0").filter(Boolean)
  }
} catch (error) {
  fail(`the plan, the configuration or the list of notes could not be read: ${error.message}`)
}
const refusals = []
// A note's file, as JSON writes a string, so that a name prints no control character.
const named = (id) => JSON.stringify(`.changeset/${id}.md`)

const released = releaseGroup(config)
if (released === undefined) {
  fail("no fixed group of .changeset/config.json holds xrio-ai, whose version is the release's")
}

const published = Object.values(namesOn("npm"))
const unpublishedIn = (id) =>
  (plan.changesets.find((changeset) => changeset.id === id)?.releases ?? [])
    .map((release) => release.name)
    .filter((name) => !published.includes(name))
for (const id of changed) {
  const unpublished = unpublishedIn(id)
  if (unpublished.length > 0) {
    refusals.push(
      `${named(id)} names ${unpublished.join(", ")}, which no release publishes: name the published package that `
        + `ships the change, ${published.join(", ")}; xrio-ai for the Engine, the driver and the content package, `
        + "which it bundles"
    )
  }
}
for (const id of added) {
  const note = plan.changesets.find((changeset) => changeset.id === id)
  if (note === undefined || unpublishedIn(id).length > 0) continue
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

if (versionOnly) {
  const moved = [
    ...new Set(
      plan.releases.filter((release) => release.type !== "none" && released(release.name)).map((release) =>
        release.newVersion
      )
    )
  ]
  if (moved.length > 1) {
    refusals.push(`the notes would move the release's packages to more than one version: ${moved.join(" ")}`)
  } else if (refusals.length === 0 && moved.length === 1) process.stdout.write(`${moved[0]}\n`)
}

const reader = versionOnly ? "version-release.sh" : "check-release-note.sh"
for (const refusal of refusals) process.stderr.write(`${reader}: ${refusal}\n`)
process.exit(refusals.length > 0 ? 1 : 0)
