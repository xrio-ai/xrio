// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, layer } from "@effect/vitest"
import { Effect, FileSystem, Option } from "effect"
import { createHash } from "node:crypto"
import { realpathSync } from "node:fs"
import { symlink } from "node:fs/promises"
import { dirname } from "node:path"
import { joinedAsWritten } from "../src/Folders.ts"
import * as WidevineCopy from "../src/WidevineCopy.ts"
import * as WidevineFolder from "../src/WidevineFolder.ts"

/** A stand-in for the module's library: the first bytes of a 64-bit ELF file for x86-64, and then text. */
const library = (() => {
  const bytes = new Uint8Array(4096)
  bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1])
  bytes.set([0x3e, 0], 18)
  bytes.set(new TextEncoder().encode("a stand-in for the module's library"), 64)
  return bytes
})()

/** A manifest as Chrome's module's gives one, naming `version`. */
const manifestOf = (version: string) =>
  JSON.stringify({ manifest_version: 2, name: "WidevineCdm", version, "x-cdm-interface-versions": "10" })

/** The names in `folder`, sorted. */
const namesIn = (folder: string) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    return (yield* fileSystem.readDirectory(folder)).toSorted()
  })

/**
 * Makes `folder` and each folder above it that is missing at 0755, whatever
 * the umask, which may leave a folder open to its group.
 */
const closedFolder = (folder: string) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const missing: Array<string> = []
    for (let at = folder; !(yield* fileSystem.exists(at)); at = dirname(at)) missing.push(at)
    for (const at of missing.toReversed()) {
      yield* fileSystem.makeDirectory(at)
      yield* fileSystem.chmod(at, 0o755)
    }
  })

/**
 * Lays out a module of `version` in `folder`, as Chrome keeps one: its
 * manifest and its library, each folder at 0755 and each file at 0644,
 * whatever the umask, as Chrome's package and its updates leave them.
 */
const moduleAt = (folder: string, version: string, bytes: Uint8Array = library) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const inner = joinedAsWritten(folder, ...WidevineFolder.libraryPath.slice(0, -1))
    yield* closedFolder(inner)
    const manifest = joinedAsWritten(folder, "manifest.json")
    yield* fileSystem.writeFileString(manifest, manifestOf(version))
    const libraryFile = joinedAsWritten(folder, ...WidevineFolder.libraryPath)
    yield* fileSystem.writeFile(libraryFile, bytes)
    for (const file of [manifest, libraryFile]) yield* fileSystem.chmod(file, 0o644)
    return folder
  })

/**
 * A folder of the test's own, as the system resolves it, closed to others;
 * Chrome's two folders in it, not yet made; and the Widevine folder.
 */
const scratch = Effect.gen(function*() {
  const fileSystem = yield* FileSystem.FileSystem
  const root = realpathSync(yield* fileSystem.makeTempDirectoryScoped())
  yield* fileSystem.chmod(root, 0o700)
  return {
    root,
    places: {
      installed: joinedAsWritten(root, "opt", "google", "chrome", "WidevineCdm"),
      updated: joinedAsWritten(root, "config", "google-chrome", "WidevineCdm")
    },
    widevine: joinedAsWritten(root, "cache", "xrio", "widevine")
  }
})

// The copy runs on Linux alone, the one system whose builds load a module the user supplies; its folders' modes are
// Linux's.
describe.skipIf(process.platform !== "linux")("WidevineCopy", () => {
  layer(NodeServices.layer, { excludeTestServices: true })((it) => {
    it.effect("copies the module from the folder named, private to this user, with the record of its library", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { places, root, widevine } = yield* scratch
        const from = yield* moduleAt(joinedAsWritten(root, "chrome-module"), "4.10.2830.0")
        const done = yield* WidevineCopy.copy(widevine, Option.some(from), places)
        const folder = joinedAsWritten(widevine, "4.10.2830.0")
        assert.deepStrictEqual(done, { version: "4.10.2830.0", folder, inPlaceAlready: false, from })
        assert.deepStrictEqual(yield* namesIn(widevine), ["4.10.2830.0"])
        assert.deepStrictEqual(yield* namesIn(folder), [
          WidevineFolder.recordName,
          "_platform_specific",
          "manifest.json"
        ])
        assert.deepStrictEqual(
          yield* fileSystem.readFile(joinedAsWritten(folder, ...WidevineFolder.libraryPath)),
          library
        )
        assert.strictEqual(
          yield* fileSystem.readFileString(joinedAsWritten(folder, "manifest.json")),
          manifestOf("4.10.2830.0")
        )
        assert.deepStrictEqual(
          JSON.parse(yield* fileSystem.readFileString(joinedAsWritten(folder, WidevineFolder.recordName))),
          {
            length: library.length,
            sha256: createHash("sha256").update(library).digest("hex")
          }
        )
        for (const at of [widevine, folder, joinedAsWritten(folder, "_platform_specific")]) {
          assert.strictEqual((yield* fileSystem.stat(at)).mode & 0o777, 0o700, at)
        }
        for (const file of ["manifest.json", WidevineFolder.libraryPath.join("/")]) {
          assert.strictEqual((yield* fileSystem.stat(joinedAsWritten(folder, file))).mode & 0o777, 0o600, file)
        }
        // Again: the module of that version is in place, and nothing is copied.
        const again = yield* WidevineCopy.copy(widevine, Option.some(from), places)
        assert.isTrue(again.inPlaceAlready)
      }))

    it.effect("copies from a folder named by a link, read where the system resolves it", () =>
      Effect.gen(function*() {
        const { places, root, widevine } = yield* scratch
        const from = yield* moduleAt(joinedAsWritten(root, "chrome-module"), "4.10.2830.0")
        yield* Effect.promise(() => symlink(from, joinedAsWritten(root, "linked")))
        const done = yield* WidevineCopy.copy(widevine, Option.some(joinedAsWritten(root, "linked")), places)
        assert.strictEqual(done.from, from)
        assert.isFalse(done.inPlaceAlready)
      }))

    it.effect("copies the newest module of Google Chrome's folders where none is named", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { places, widevine } = yield* scratch
        yield* moduleAt(places.installed, "4.10.2830.0")
        yield* moduleAt(joinedAsWritten(places.updated, "4.10.2557.0"), "4.10.2557.0")
        const newest = yield* moduleAt(joinedAsWritten(places.updated, "4.10.2891.0"), "4.10.2891.0")
        // What Chrome keeps beside its updates' folders, which names no version.
        yield* fileSystem.writeFileString(
          joinedAsWritten(places.updated, "latest-component-updated-widevine-cdm"),
          "{}"
        )
        const done = yield* WidevineCopy.copy(widevine, Option.none(), places)
        assert.strictEqual(done.version, "4.10.2891.0")
        assert.strictEqual(done.from, newest)
        assert.deepStrictEqual(yield* namesIn(widevine), ["4.10.2891.0"])
      }))

    it.effect("passes over a module of Google Chrome's that cannot be taken, and names each where none can", () =>
      Effect.gen(function*() {
        const { places, widevine } = yield* scratch
        yield* moduleAt(places.installed, "4.10.2830.0", new TextEncoder().encode("no ELF file"))
        const taken = yield* moduleAt(joinedAsWritten(places.updated, "4.10.2557.0"), "4.10.2557.0")
        const done = yield* WidevineCopy.copy(widevine, Option.none(), places)
        assert.strictEqual(done.from, taken)
        // With the one that could be taken gone, the refusal names why the other was passed over.
        const fileSystem = yield* FileSystem.FileSystem
        yield* fileSystem.remove(places.updated, { recursive: true })
        yield* fileSystem.remove(widevine, { recursive: true })
        const failed = yield* Effect.flip(WidevineCopy.copy(widevine, Option.none(), places))
        assert.match(
          failed.message,
          /^No module of Google Chrome's can be copied: .* is no 64-bit ELF library for x86-64/
        )
        assert.isFalse(yield* fileSystem.exists(widevine))
      }))

    it.effect("says where it looked, and to name a folder, where Google Chrome's folders hold no module", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { places, root, widevine } = yield* scratch
        const failed = yield* Effect.flip(WidevineCopy.copy(widevine, Option.none(), places))
        assert.strictEqual(
          failed.message,
          `Google Chrome's Widevine module is in neither ${places.installed} nor ${places.updated}: install Google `
            + "Chrome, or name a folder that holds the module with --from"
        )
        const missing = yield* Effect.flip(
          WidevineCopy.copy(widevine, Option.some(joinedAsWritten(root, "none")), places)
        )
        assert.match(missing.message, /^No module can be copied from .*\/none: it is not there$/)
        assert.isFalse(yield* fileSystem.exists(widevine))
      }))

    it.effect("refuses a module in a folder others may change, or below one, and copies nothing", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { places, root, widevine } = yield* scratch
        const open = yield* moduleAt(joinedAsWritten(root, "open"), "4.10.2830.0")
        yield* fileSystem.chmod(open, 0o777)
        const failed = yield* Effect.flip(WidevineCopy.copy(widevine, Option.some(open), places))
        assert.match(failed.message, /: the folder .*\/open may be changed by other users$/)
        const shared = joinedAsWritten(root, "shared")
        const below = yield* moduleAt(joinedAsWritten(shared, "module"), "4.10.2830.0")
        yield* fileSystem.chmod(shared, 0o777)
        const under = yield* Effect.flip(WidevineCopy.copy(widevine, Option.some(below), places))
        assert.match(under.message, /: .*\/shared above it may be changed by other users$/)
        // A folder within the module, and a file, that others may write.
        yield* fileSystem.chmod(shared, 0o755)
        yield* fileSystem.chmod(joinedAsWritten(below, "_platform_specific"), 0o775)
        const inner = yield* Effect.flip(WidevineCopy.copy(widevine, Option.some(below), places))
        assert.match(inner.message, /\/_platform_specific: others may write in it$/)
        yield* fileSystem.chmod(joinedAsWritten(below, "_platform_specific"), 0o755)
        yield* fileSystem.chmod(joinedAsWritten(below, ...WidevineFolder.libraryPath), 0o664)
        const file = yield* Effect.flip(WidevineCopy.copy(widevine, Option.some(below), places))
        assert.match(file.message, /libwidevinecdm\.so: others may write it$/)
        assert.isFalse(yield* fileSystem.exists(widevine))
      }))

    it.effect("refuses a library or a folder within the module that is a link, without reading through it", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { places, root, widevine } = yield* scratch
        const elsewhere = yield* moduleAt(joinedAsWritten(root, "elsewhere"), "4.10.2830.0")
        // The library a link to a whole library elsewhere.
        const linkedLibrary = yield* moduleAt(joinedAsWritten(root, "linked-library"), "4.10.2830.0")
        const libraryFile = joinedAsWritten(linkedLibrary, ...WidevineFolder.libraryPath)
        yield* fileSystem.remove(libraryFile)
        yield* Effect.promise(() => symlink(joinedAsWritten(elsewhere, ...WidevineFolder.libraryPath), libraryFile))
        const failed = yield* Effect.flip(WidevineCopy.copy(widevine, Option.some(linkedLibrary), places))
        assert.match(failed.message, /libwidevinecdm\.so cannot be read: it is a link$/)
        // `_platform_specific` a link to the folder of a whole library elsewhere.
        const linkedFolder = yield* moduleAt(joinedAsWritten(root, "linked-folder"), "4.10.2830.0")
        yield* fileSystem.remove(joinedAsWritten(linkedFolder, "_platform_specific"), { recursive: true })
        yield* Effect.promise(() =>
          symlink(
            joinedAsWritten(elsewhere, "_platform_specific"),
            joinedAsWritten(linkedFolder, "_platform_specific")
          )
        )
        const throughFolder = yield* Effect.flip(WidevineCopy.copy(widevine, Option.some(linkedFolder), places))
        assert.match(throughFolder.message, /\/_platform_specific: it is a link$/)
        assert.isFalse(yield* fileSystem.exists(widevine))
      }))

    it.effect("refuses a manifest whose version could not name a folder, and a library that is no ELF file for x86-64", () =>
      Effect.gen(function*() {
        const { places, root, widevine } = yield* scratch
        for (
          const [version, bytes, refusal] of [
            ["../../escaped", library, /manifest\.json names no version of four numbers$/],
            ["4.10.2830", library, /manifest\.json names no version of four numbers$/],
            ["4.10.2830.0", library.map((byte, at) => (at === 18 ? 0xb7 : byte)), /no 64-bit ELF library for x86-64$/],
            ["4.10.2830.0", new Uint8Array(), /no 64-bit ELF library for x86-64$/]
          ] as const
        ) {
          const from = yield* moduleAt(
            joinedAsWritten(root, `module-${version.length}-${bytes.length}`),
            version,
            bytes
          )
          const failed = yield* Effect.flip(WidevineCopy.copy(widevine, Option.some(from), places))
          assert.match(failed.message, refusal, version)
        }
        const fileSystem = yield* FileSystem.FileSystem
        assert.isFalse(yield* fileSystem.exists(widevine))
        assert.isFalse(yield* fileSystem.exists(joinedAsWritten(root, "escaped")))
      }))

    it.effect("refuses a Widevine folder below a folder others may change, making nothing", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { places, root } = yield* scratch
        const from = yield* moduleAt(joinedAsWritten(root, "chrome-module"), "4.10.2830.0")
        const shared = joinedAsWritten(root, "shared")
        yield* closedFolder(shared)
        yield* fileSystem.chmod(shared, 0o777)
        const failed = yield* Effect.flip(
          WidevineCopy.copy(joinedAsWritten(shared, "widevine"), Option.some(from), places)
        )
        assert.match(failed.message, /shared above it may be changed by other users, so another account could put/)
        assert.deepStrictEqual(yield* namesIn(shared), [])
      }))

    it.effect("refuses a folder of the version in place that holds another library, and leaves it as it is", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { places, root, widevine } = yield* scratch
        const from = yield* moduleAt(joinedAsWritten(root, "chrome-module"), "4.10.2830.0")
        const done = yield* WidevineCopy.copy(widevine, Option.some(from), places)
        const libraryFile = joinedAsWritten(done.folder, ...WidevineFolder.libraryPath)
        yield* fileSystem.truncate(libraryFile, 1)
        const failed = yield* Effect.flip(WidevineCopy.copy(widevine, Option.some(from), places))
        assert.match(failed.message, /is there and is no module of version 4\.10\.2830\.0: .*remove it, and run again$/)
        assert.strictEqual((yield* fileSystem.stat(libraryFile)).size, 1n)
      }))
  })
})
