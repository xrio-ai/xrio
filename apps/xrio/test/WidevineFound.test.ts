// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, layer } from "@effect/vitest"
import { Effect, FileSystem, Option } from "effect"
import { realpathSync } from "node:fs"
import { joinedAsWritten } from "../src/Folders.ts"
import * as WidevineFolder from "../src/WidevineFolder.ts"
import { library, placed } from "./WidevineModules.ts"

/** A folder of the test's own, as the system resolves it, closed to others, and the Widevine folder in it. */
const scratch = Effect.gen(function*() {
  const fileSystem = yield* FileSystem.FileSystem
  const root = realpathSync(yield* fileSystem.makeTempDirectoryScoped())
  yield* fileSystem.chmod(root, 0o700)
  return { root, widevine: joinedAsWritten(root, "cache", "xrio", "widevine") }
})

// The Widevine folder is Linux's alone, the one system whose builds load a module the user supplies; its modes are
// Linux's.
describe.skipIf(process.platform !== "linux")("WidevineFolder.found", () => {
  layer(NodeServices.layer, { excludeTestServices: true })((it) => {
    it.effect("finds none, and says nothing, where the Widevine folder is not there or holds no module", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { root, widevine } = yield* scratch
        assert.deepStrictEqual(yield* WidevineFolder.found(widevine), { module: Option.none(), warnings: [] })
        // Read, and nothing made.
        assert.deepStrictEqual(yield* fileSystem.readDirectory(root), [])
        yield* WidevineFolder.open(widevine)
        assert.deepStrictEqual(yield* WidevineFolder.found(widevine), { module: Option.none(), warnings: [] })
      }).pipe(Effect.scoped))

    it.effect("takes the newest version by its numbers, and passes over names that are no version's", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { widevine } = yield* scratch
        // Of these, 4.10.900.0 sorts first as text, 4.10.2830.0 as numbers.
        yield* placed(widevine, "4.10.900.0")
        const newest = yield* placed(widevine, "4.10.2830.0")
        // A folder a stopped copy left, and a file: neither is read.
        yield* fileSystem.makeDirectory(joinedAsWritten(widevine, "module-left"), { mode: 0o700 })
        yield* fileSystem.writeFileString(joinedAsWritten(widevine, "notes"), "")
        assert.deepStrictEqual(yield* WidevineFolder.found(widevine), {
          module: Option.some({ version: "4.10.2830.0", folder: newest }),
          warnings: []
        })
      }).pipe(Effect.scoped))

    it.effect("passes over a module changed since it was put in place, saying why, and takes the next", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { widevine } = yield* scratch
        const older = yield* placed(widevine, "4.10.900.0")
        const newest = yield* placed(widevine, "4.10.2830.0")
        const changed = joinedAsWritten(newest, ...WidevineFolder.libraryPath)
        yield* fileSystem.writeFile(changed, library.map((byte, at) => at === 100 ? byte ^ 1 : byte))
        assert.deepStrictEqual(yield* WidevineFolder.found(widevine), {
          module: Option.some({ version: "4.10.900.0", folder: older }),
          warnings: [
            `Google's Widevine module in ${newest} is not loaded: The module's `
            + `${WidevineFolder.libraryPath.join("/")} is not the library of ${library.length} bytes its record gives`
          ]
        })
      }).pipe(Effect.scoped))

    it.effect("passes over a link in place of a version's folder, and a module whose library others may write", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { root, widevine } = yield* scratch
        const elsewhere = yield* placed(joinedAsWritten(root, "elsewhere"), "4.10.2830.0")
        yield* WidevineFolder.open(widevine)
        const linked = joinedAsWritten(widevine, "4.10.2830.0")
        yield* fileSystem.symlink(elsewhere, linked)
        const open = yield* placed(widevine, "4.10.900.0")
        yield* fileSystem.chmod(joinedAsWritten(open, ...WidevineFolder.libraryPath), 0o622)
        assert.deepStrictEqual(yield* WidevineFolder.found(widevine), {
          module: Option.none(),
          warnings: [
            `Google's Widevine module in ${linked} is not loaded: it is a link`,
            `Google's Widevine module in ${open} is not loaded: The module's `
            + `${WidevineFolder.libraryPath.join("/")}: others may write in it`
          ]
        })
      }).pipe(Effect.scoped))

    it.effect("passes over a module whose manifest or record others may write in, saying why", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        for (const name of ["manifest.json", WidevineFolder.recordName]) {
          const { widevine } = yield* scratch
          const module = yield* placed(widevine, "4.10.2830.0")
          yield* fileSystem.chmod(joinedAsWritten(module, name), 0o666)
          assert.deepStrictEqual(yield* WidevineFolder.found(widevine), {
            module: Option.none(),
            warnings: [
              `Google's Widevine module in ${module} is not loaded: The module's ${name}: others may write in it`
            ]
          }, name)
        }
      }).pipe(Effect.scoped))

    it.effect("says nothing where no Widevine folder is there, below a cache folder its group may write in", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { root, widevine } = yield* scratch
        const cache = joinedAsWritten(root, "cache")
        yield* fileSystem.makeDirectory(cache)
        yield* fileSystem.chmod(cache, 0o775)
        assert.deepStrictEqual(yield* WidevineFolder.found(widevine), { module: Option.none(), warnings: [] })
      }).pipe(Effect.scoped))

    it.effect("loads nothing from a Widevine folder others may write in, or below one, saying why", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { root, widevine } = yield* scratch
        yield* placed(widevine, "4.10.2830.0")
        yield* fileSystem.chmod(widevine, 0o770)
        const inFolder = yield* WidevineFolder.found(widevine)
        assert.isTrue(Option.isNone(inFolder.module))
        assert.deepStrictEqual(inFolder.warnings, [
          `The Widevine folder ${widevine} cannot be used: others may write in it, so another account could put `
          + "another folder in its place; it is taken only as a real folder of this user's, below folders closed to "
          + "others"
        ])
        yield* fileSystem.chmod(widevine, 0o700)
        const cache = joinedAsWritten(root, "cache")
        yield* fileSystem.chmod(cache, 0o777)
        const below = yield* WidevineFolder.found(widevine)
        assert.isTrue(Option.isNone(below.module))
        assert.lengthOf(below.warnings, 1)
        assert.include(below.warnings[0], `${cache} above it may be changed by other users`)
      }).pipe(Effect.scoped))
  })
})
