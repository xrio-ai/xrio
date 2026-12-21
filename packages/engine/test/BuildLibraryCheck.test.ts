// SPDX-License-Identifier: AGPL-3.0-only
// The command that loads an unpacked archive's own Persona library as the
// Engine loads it (scripts/check-build-library.ts), on libraries made to be
// refused. PackedLibrary.test.ts runs it on the library pack.py writes. The
// command's two refusals of this Engine's own library, unreadable or in no
// one Persona schema, have no test: they are reached only when the checkout's
// own library is broken, which every test that starts a Session fails on, and
// a test of them would need a second way to name the Engine's library.
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Option } from "effect"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { personaLibraryVersion } from "../src/SessionPool.ts"
import { type EntryJson, forVersion, libraryInto, ownPersonaSchema } from "./BuildFolder.ts"

const script = fileURLToPath(new URL("../scripts/check-build-library.ts", import.meta.url))

/** The version the Engine's own library is for: the tests' archives are of it. */
const version = Option.getOrThrow(
  await Effect.runPromise(personaLibraryVersion().pipe(Effect.provide(NodeServices.layer)))
)

/** The Persona schema the Engine's own library is in, which the tests' archives give unless a case says otherwise. */
const schema = await ownPersonaSchema()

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
  buildFile: string | false = JSON.stringify({ version, build: "0".repeat(16), personaSchema: schema })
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
  it("passes a library the Engine loads for the version the archive gives", () => {
    const ran = checked()
    assert.strictEqual(ran.status, 0, ran.stderr)
    assert.include(ran.stdout, `passes this Engine's checks for Xrio Browser ${version}: `)
  })

  // Each case is a test of its own, since each starts the command, which loads the Engine, once.
  for (
    const [refused, carried, why] of [
      // Which the packer, taking entries by version and schema, lets through.
      [
        "an entry with a field this Engine does not know",
        (entry: EntryJson) => ({ ...entry, laterField: true }),
        "laterField"
      ],
      ["a device for another version", forVersion(other), `the device is for Chrome ${other}, not ${version}`],
      ["an empty library", "empty", "it holds no entries"],
      ["no library", "none", "there is no such folder"]
    ] as const
  ) {
    it(`fails on ${refused}, which the Engine refuses as the build starts, naming why`, () => {
      const ran = checked(carried)
      assert.strictEqual(ran.status, 1, `${why}: ${ran.stdout}`)
      const library = join(ran.folder, "personas")
      assert.include(
        ran.stderr,
        `check-build-library: The Persona library ${library} is refused for Xrio Browser ${version}: `
      )
      assert.include(ran.stderr, why)
    })
  }

  const advice = "check it from a checkout whose Engine reads the archive's schema, as the commit it was packed from"
  for (
    const [given, buildFile, why] of [
      [
        "another Persona schema",
        { version, build: "0".repeat(16), personaSchema: schema + 1 },
        `xrio-build.json gives Persona schema ${schema + 1}, and this Engine reads schema ${schema}: ${advice}`
      ],
      [
        "no Persona schema",
        { version, build: "0".repeat(16) },
        `xrio-build.json gives no Persona schema, and this Engine reads schema ${schema}: ${advice}: `
      ]
    ] as const
  ) {
    it(`fails, before loading the library, where the archive's xrio-build.json gives ${given}`, () => {
      // A library this Engine refuses, which the schema's refusal comes before.
      const ran = checked(forVersion(other), JSON.stringify(buildFile))
      assert.strictEqual(ran.status, 1, ran.stdout)
      assert.include(ran.stderr, why)
      assert.notInclude(ran.stderr, "is refused for Xrio Browser")
    })
  }

  for (
    const [state, buildFile, why] of [
      ["is missing", false, "xrio-build.json cannot be read: "],
      ["gives no version", "{}", "xrio-build.json gives no build version: "],
      ["is not JSON", "not json", "xrio-build.json gives no build version: "]
    ] as const
  ) {
    it(`fails where the archive's xrio-build.json ${state}`, () => {
      const ran = checked(undefined, buildFile)
      assert.strictEqual(ran.status, 1, ran.stdout)
      assert.include(ran.stderr, why)
    })
  }
})
