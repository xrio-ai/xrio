// SPDX-License-Identifier: AGPL-3.0-only
// The command that loads an unpacked archive's own Persona library as the
// Engine loads it (scripts/check-build-library.ts): on the library pack.py
// writes for an archive of this commit, and on libraries made to be refused.
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Option } from "effect"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { personaLibraryVersion } from "../src/SessionPool.ts"
import { type EntryJson, forVersion, libraryInto } from "./BuildFolder.ts"

const script = fileURLToPath(new URL("../scripts/check-build-library.ts", import.meta.url))

/** This repository's root, and its packing tool, which writes what an archive of it carries. */
const repository = fileURLToPath(new URL("../../..", import.meta.url))
const packer = join(repository, "browser/tools/pack.py")

/** The version the Engine's own library is for: the tests' archives are of it. */
const version = Option.getOrThrow(
  await Effect.runPromise(personaLibraryVersion().pipe(Effect.provide(NodeServices.layer)))
)

/** Another version of the same major, for which the Engine's library has no device. */
const other = version.replace(/\d+$/u, (patch) => String(Number(patch) + 1))

/**
 * Runs the command on a folder an archive of `version` was unpacked into,
 * which holds `buildFile` as its `xrio-build.json`, none where it is false,
 * and the Engine's own library for that version, each entry passed through
 * `carried`, or an empty folder, or none.
 */
const checked = (
  carried: ((entry: EntryJson) => EntryJson) | "empty" | "none" = (entry) => entry,
  buildFile: string | false = JSON.stringify({ version, build: "0".repeat(16) })
) => {
  const folder = mkdtempSync(join(tmpdir(), "xrio-build-library-"))
  try {
    if (buildFile !== false) writeFileSync(join(folder, "xrio-build.json"), buildFile)
    if (carried === "empty") mkdirSync(join(folder, "personas"))
    else if (carried !== "none") libraryInto(folder, (entry) => carried(forVersion(version)(entry)))
    const ran = spawnSync(process.execPath, [script, folder], { encoding: "utf8" })
    return { status: ran.status, stdout: ran.stdout, stderr: ran.stderr, folder }
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

describe("check-build-library", () => {
  // What an archive of this commit carries of its library is the commit's own, as `pack.py` writes it, so this
  // commit's Engine loading it holds every archive packed from this commit, before any build is made.
  it("passes the library pack.py writes for an archive of this commit", () => {
    const folder = join(mkdtempSync(join(tmpdir(), "xrio-packed-library-")), "library")
    try {
      const written = spawnSync("python3", ["-B", packer, "--library", repository, folder], { encoding: "utf8" })
      assert.strictEqual(written.status, 0, written.stderr)
      const ran = spawnSync(process.execPath, [script, folder], { encoding: "utf8" })
      assert.strictEqual(ran.status, 0, ran.stderr)
      assert.include(ran.stdout, "passes this Engine's checks for Xrio Browser ")
    } finally {
      rmSync(join(folder, ".."), { recursive: true, force: true })
    }
  })

  it("passes a library the Engine loads for the version the archive gives", () => {
    const ran = checked()
    assert.strictEqual(ran.status, 0, ran.stderr)
    assert.include(ran.stdout, `passes this Engine's checks for Xrio Browser ${version}: `)
  })

  it("fails on each library the Engine refuses as the build starts, naming why", () => {
    for (
      const [carried, why] of [
        // A field this Engine does not know, which the packer, taking entries by version and schema, lets through.
        [(entry: EntryJson) => ({ ...entry, laterField: true }), "laterField"],
        [forVersion(other), `the device is for Chrome ${other}, not ${version}`],
        ["empty", "it holds no entries"],
        ["none", "there is no such folder"]
      ] as const
    ) {
      const ran = checked(carried)
      assert.strictEqual(ran.status, 1, `${why}: ${ran.stdout}`)
      assert.include(
        ran.stderr,
        `check-build-library: The Persona library ${ran.folder}/personas is refused for Xrio Browser ${version}: `
      )
      assert.include(ran.stderr, why)
    }
  })

  it("fails where the archive's xrio-build.json is missing or gives no version", () => {
    for (
      const [buildFile, why] of [
        [false, "xrio-build.json cannot be read: "],
        ["{}", "xrio-build.json gives no build version: "],
        ["not json", "xrio-build.json gives no build version: "]
      ] as const
    ) {
      const ran = checked(undefined, buildFile)
      assert.strictEqual(ran.status, 1, ran.stdout)
      assert.include(ran.stderr, why)
    }
  })
})
