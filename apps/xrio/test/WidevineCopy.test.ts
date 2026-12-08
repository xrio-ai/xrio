// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, layer } from "@effect/vitest"
import { ConfigProvider, Effect, FileSystem, Layer, Option, Schema } from "effect"
import { createHash } from "node:crypto"
import { realpathSync } from "node:fs"
import { mkdir, readdir, symlink } from "node:fs/promises"
import { basename, dirname } from "node:path"
import { joinedAsWritten } from "../src/Folders.ts"
import * as LinuxMove from "../src/LinuxMove.ts"
import { chromePlaces } from "../src/WidevineCommand.ts"
import * as WidevineCopy from "../src/WidevineCopy.ts"
import * as WidevineDownload from "../src/WidevineDownload.ts"
import * as WidevineFolder from "../src/WidevineFolder.ts"
import { fileOf, moduleArchive, updateServer } from "./WidevineServer.ts"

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
 * manifest, `manifestText` where given, and its library, each folder at 0755 and each file at 0644,
 * whatever the umask, as Chrome's package and its updates leave them.
 */
const moduleAt = (folder: string, version: string, bytes: Uint8Array = library, manifestText = manifestOf(version)) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const inner = joinedAsWritten(folder, ...WidevineFolder.libraryPath.slice(0, -1))
    yield* closedFolder(inner)
    const manifest = joinedAsWritten(folder, "manifest.json")
    yield* fileSystem.writeFileString(manifest, manifestText)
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

/** Chrome's two folders of `places`, as the copy is given them, each named. */
const chromeAt = (places: { readonly installed: string; readonly updated: string }): WidevineCopy.ChromePlaces => ({
  installed: places.installed,
  updated: Effect.succeed(places.updated)
})

/** Makes the folder `bytes` names, a path that need not be UTF-8, at 0755, and gives its entries' names as bytes. */
const folderOfBytes = (bytes: Buffer) =>
  Effect.promise(async () => {
    await mkdir(bytes, { mode: 0o755 })
    return () => readdir(bytes, { encoding: "buffer" })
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
        const done = yield* WidevineCopy.copy(widevine, Option.some(from), chromeAt(places))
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
            sha256: createHash("sha256").update(library).digest("hex"),
            manifest: createHash("sha256").update(manifestOf("4.10.2830.0")).digest("hex"),
            source: { kind: "copy" }
          }
        )
        for (const at of [widevine, folder, joinedAsWritten(folder, "_platform_specific")]) {
          assert.strictEqual((yield* fileSystem.stat(at)).mode & 0o777, 0o700, at)
        }
        for (const file of ["manifest.json", WidevineFolder.libraryPath.join("/")]) {
          assert.strictEqual((yield* fileSystem.stat(joinedAsWritten(folder, file))).mode & 0o777, 0o600, file)
        }
        // Again: the module of that version is in place, and nothing is copied.
        const again = yield* WidevineCopy.copy(widevine, Option.some(from), chromeAt(places))
        assert.isTrue(again.inPlaceAlready)
      }))

    it.effect("copies from a folder named by a link, read where the system resolves it", () =>
      Effect.gen(function*() {
        const { places, root, widevine } = yield* scratch
        const from = yield* moduleAt(joinedAsWritten(root, "chrome-module"), "4.10.2830.0")
        yield* Effect.promise(() => symlink(from, joinedAsWritten(root, "linked")))
        const done = yield* WidevineCopy.copy(
          widevine,
          Option.some(joinedAsWritten(root, "linked")),
          chromeAt(places)
        )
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
        const done = yield* WidevineCopy.copy(widevine, Option.none(), chromeAt(places))
        assert.strictEqual(done.version, "4.10.2891.0")
        assert.strictEqual(done.from, newest)
        assert.deepStrictEqual(yield* namesIn(widevine), ["4.10.2891.0"])
      }))

    it.effect("passes over a module of Google Chrome's that cannot be taken, and names each where none can", () =>
      Effect.gen(function*() {
        const { places, widevine } = yield* scratch
        yield* moduleAt(places.installed, "4.10.2830.0", new TextEncoder().encode("no ELF file"))
        const taken = yield* moduleAt(joinedAsWritten(places.updated, "4.10.2557.0"), "4.10.2557.0")
        const done = yield* WidevineCopy.copy(widevine, Option.none(), chromeAt(places))
        assert.strictEqual(done.from, taken)
        // With the one that could be taken gone, the refusal names why the other was passed over.
        const fileSystem = yield* FileSystem.FileSystem
        yield* fileSystem.remove(places.updated, { recursive: true })
        yield* fileSystem.remove(widevine, { recursive: true })
        const failed = yield* Effect.flip(WidevineCopy.copy(widevine, Option.none(), chromeAt(places)))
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
        const failed = yield* Effect.flip(WidevineCopy.copy(widevine, Option.none(), chromeAt(places)))
        assert.strictEqual(
          failed.message,
          `Google Chrome's Widevine module is in neither ${places.installed} nor ${places.updated}: install Google `
            + "Chrome, or name a folder that holds the module with --from"
        )
        const missing = yield* Effect.flip(
          WidevineCopy.copy(widevine, Option.some(joinedAsWritten(root, "none")), chromeAt(places))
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
        const failed = yield* Effect.flip(WidevineCopy.copy(widevine, Option.some(open), chromeAt(places)))
        assert.match(failed.message, /: the folder .*\/open may be changed by other users$/)
        const shared = joinedAsWritten(root, "shared")
        const below = yield* moduleAt(joinedAsWritten(shared, "module"), "4.10.2830.0")
        yield* fileSystem.chmod(shared, 0o777)
        const under = yield* Effect.flip(WidevineCopy.copy(widevine, Option.some(below), chromeAt(places)))
        assert.match(under.message, /: .*\/shared above it may be changed by other users$/)
        // A folder within the module, and a file, that others may write.
        yield* fileSystem.chmod(shared, 0o755)
        yield* fileSystem.chmod(joinedAsWritten(below, "_platform_specific"), 0o775)
        const inner = yield* Effect.flip(WidevineCopy.copy(widevine, Option.some(below), chromeAt(places)))
        assert.match(inner.message, /\/_platform_specific: others may write in it$/)
        yield* fileSystem.chmod(joinedAsWritten(below, "_platform_specific"), 0o755)
        yield* fileSystem.chmod(joinedAsWritten(below, ...WidevineFolder.libraryPath), 0o664)
        const file = yield* Effect.flip(WidevineCopy.copy(widevine, Option.some(below), chromeAt(places)))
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
        const failed = yield* Effect.flip(
          WidevineCopy.copy(widevine, Option.some(linkedLibrary), chromeAt(places))
        )
        assert.match(failed.message, /libwidevinecdm\.so: it is a link$/)
        // `_platform_specific` a link to the folder of a whole library elsewhere.
        const linkedFolder = yield* moduleAt(joinedAsWritten(root, "linked-folder"), "4.10.2830.0")
        yield* fileSystem.remove(joinedAsWritten(linkedFolder, "_platform_specific"), { recursive: true })
        yield* Effect.promise(() =>
          symlink(
            joinedAsWritten(elsewhere, "_platform_specific"),
            joinedAsWritten(linkedFolder, "_platform_specific")
          )
        )
        const throughFolder = yield* Effect.flip(
          WidevineCopy.copy(widevine, Option.some(linkedFolder), chromeAt(places))
        )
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
          const failed = yield* Effect.flip(WidevineCopy.copy(widevine, Option.some(from), chromeAt(places)))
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
          WidevineCopy.copy(joinedAsWritten(shared, "widevine"), Option.some(from), chromeAt(places))
        )
        assert.match(failed.message, /shared above it may be changed by other users, so another account could put/)
        assert.deepStrictEqual(yield* namesIn(shared), [])
      }))

    it.effect("refuses a folder of the version in place that holds another library, and leaves it as it is", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { places, root, widevine } = yield* scratch
        const from = yield* moduleAt(joinedAsWritten(root, "chrome-module"), "4.10.2830.0")
        const done = yield* WidevineCopy.copy(widevine, Option.some(from), chromeAt(places))
        const libraryFile = joinedAsWritten(done.folder, ...WidevineFolder.libraryPath)
        yield* fileSystem.truncate(libraryFile, 1)
        const failed = yield* Effect.flip(WidevineCopy.copy(widevine, Option.some(from), chromeAt(places)))
        assert.match(failed.message, /is there and is no module of version 4\.10\.2830\.0: .*remove it, and run again$/)
        assert.strictEqual((yield* fileSystem.stat(libraryFile)).size, 1n)
      }))

    it.effect(
      "names a folder of Chrome's updates it cannot list, rather than say none is there",
      () =>
        Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const { places, widevine } = yield* scratch
          yield* moduleAt(joinedAsWritten(places.updated, "4.10.2830.0"), "4.10.2830.0")
          yield* fileSystem.chmod(places.updated, 0o300)
          const failed = yield* Effect.flip(WidevineCopy.copy(widevine, Option.none(), chromeAt(places))).pipe(
            Effect.ensuring(fileSystem.chmod(places.updated, 0o755).pipe(Effect.orDie))
          )
          assert.match(
            failed.message,
            /^No module of Google Chrome's can be copied: .*\/WidevineCdm cannot be listed: /
          )
        }),
      { skip: process.getuid?.() === 0 }
    )

    it.effect("refuses a module in place whose folder within is a link, though the library there is the recorded one", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { places, root, widevine } = yield* scratch
        const from = yield* moduleAt(joinedAsWritten(root, "chrome-module"), "4.10.2830.0")
        const done = yield* WidevineCopy.copy(widevine, Option.some(from), chromeAt(places))
        // `_platform_specific` moved to a folder others may write in, and a link left in its place: its library is
        // still the recorded one, but another account could change it from there.
        const open = joinedAsWritten(root, "open")
        yield* closedFolder(open)
        yield* fileSystem.chmod(open, 0o777)
        yield* fileSystem.rename(joinedAsWritten(done.folder, "_platform_specific"), joinedAsWritten(open, "moved"))
        yield* Effect.promise(() =>
          symlink(joinedAsWritten(open, "moved"), joinedAsWritten(done.folder, "_platform_specific"))
        )
        const failed = yield* Effect.flip(WidevineCopy.copy(widevine, Option.some(from), chromeAt(places)))
        assert.match(
          failed.message,
          /is there and is no module of version 4\.10\.2830\.0: The module's _platform_specific: it is a link/
        )
      }))

    it.effect("never takes a copied module for a download, nor a module of another library for a copy", () =>
      Effect.gen(function*() {
        const { places, root, widevine } = yield* scratch
        // A copy of the version the update server offers, whose library is not the server's.
        const from = yield* moduleAt(joinedAsWritten(root, "chrome-module"), "4.10.3112.0")
        yield* WidevineCopy.copy(widevine, Option.some(from), chromeAt(places))
        const { asked, source } = yield* updateServer(fileOf(moduleArchive()))
        const download = yield* Effect.flip(
          WidevineDownload.download(widevine, "156.0.8078.80").pipe(
            Effect.provideService(WidevineDownload.UpdateSource, source)
          )
        )
        assert.match(
          download.message,
          /is there and is no module of version 4\.10\.3112\.0: it was copied from Google Chrome/
        )
        assert.deepStrictEqual(asked.downloads, [])
        // Another Chrome's module of that version, whose library differs.
        const other = yield* moduleAt(
          joinedAsWritten(root, "other-module"),
          "4.10.3112.0",
          library.map((byte, at) => (at === 100 ? 1 : byte))
        )
        const copied = yield* Effect.flip(WidevineCopy.copy(widevine, Option.some(other), chromeAt(places)))
        assert.match(
          copied.message,
          /is there and is no module of version 4\.10\.3112\.0: it holds another library than the one in .*other-module/
        )
      }))

    it.effect("refuses a folder another account makes, or a link it puts, where a missing folder is to be made", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { places, root } = yield* scratch
        const from = yield* moduleAt(joinedAsWritten(root, "chrome-module"), "4.10.2830.0")
        // A private folder of this user's elsewhere, where a link would lead.
        const elsewhere = joinedAsWritten(root, "elsewhere")
        yield* fileSystem.makeDirectory(elsewhere, { mode: 0o700 })
        for (const put of ["folder open to others", "link"] as const) {
          // Missing when the path is read; put there just before the copy's own `mkdir` of it, as another account
          // below a sticky folder could.
          const taken = joinedAsWritten(root, `taken-${put.length}`)
          const racing = Layer.succeed(FileSystem.FileSystem, {
            ...fileSystem,
            makeDirectory: (path, options) =>
              Effect.gen(function*() {
                if (path === taken) {
                  if (put === "link") yield* Effect.promise(() => symlink(elsewhere, taken))
                  else {
                    yield* fileSystem.makeDirectory(taken)
                    yield* fileSystem.chmod(taken, 0o777)
                  }
                }
                return yield* fileSystem.makeDirectory(path, options)
              })
          })
          const widevine = joinedAsWritten(taken, "cache", "widevine")
          const failed = yield* Effect.flip(
            WidevineCopy.copy(widevine, Option.some(from), chromeAt(places)).pipe(Effect.provide(racing))
          )
          assert.include(
            failed.message,
            `${taken}, as made or found, ${put === "link" ? "it is a link" : "others may write in it"}`
          )
          if (put === "folder open to others") {
            assert.deepStrictEqual(yield* namesIn(taken), [], put)
            assert.strictEqual((yield* fileSystem.stat(taken)).mode & 0o777, 0o777, put)
          }
        }
        // Nothing was made, nor any mode changed, through the link.
        assert.deepStrictEqual(yield* namesIn(elsewhere), [])
        assert.strictEqual((yield* fileSystem.stat(elsewhere)).mode & 0o777, 0o700)
      }))

    it.effect(
      "names a folder named whose path this user cannot search, rather than say it is not there",
      () =>
        Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const { places, root, widevine } = yield* scratch
          const shut = joinedAsWritten(root, "shut")
          const from = yield* moduleAt(joinedAsWritten(shut, "module"), "4.10.2830.0")
          yield* fileSystem.chmod(shut, 0o600)
          const failed = yield* Effect.flip(WidevineCopy.copy(widevine, Option.some(from), chromeAt(places)))
            .pipe(
              Effect.ensuring(fileSystem.chmod(shut, 0o755).pipe(Effect.orDie))
            )
          assert.match(failed.message, /^No module can be copied from .*\/shut\/module: .* cannot be resolved: EACCES/)
        }),
      { skip: process.getuid?.() === 0 }
    )

    it.effect("refuses where the C library has no renameat2 before it reads or makes anything", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { places, root, widevine } = yield* scratch
        // A source the read would refuse, as others may change it: a refusal of renameat2 shows nothing was read.
        const from = yield* moduleAt(joinedAsWritten(root, "chrome-module"), "4.10.2830.0")
        yield* fileSystem.chmod(from, 0o777)
        const failed = yield* Effect.flip(
          WidevineCopy.copy(widevine, Option.some(from), chromeAt(places)).pipe(
            Effect.provideService(LinuxMove.CLibrary, "libxrio-test-none.so.0")
          )
        )
        assert.match(
          failed.message,
          /^The module cannot be put in place on this system: .*the C library's renameat2 could not be opened/
        )
        assert.isFalse(yield* fileSystem.exists(widevine))
      }))

    it.effect("never reports a module a copy put in place meanwhile as the download, once the copy wins the rename", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { places, root, widevine } = yield* scratch
        // Chrome's module of the version the server offers, copied while the download checks its own unpacked module,
        // the last step before it renames it into place.
        const from = yield* moduleAt(joinedAsWritten(root, "chrome-module"), "4.10.3112.0")
        let copied = false
        const copying = Layer.succeed(FileSystem.FileSystem, {
          ...fileSystem,
          readFile: (path) =>
            !copied && basename(path) === WidevineFolder.libraryPath.at(-1) && path.includes("/.module-")
              ? Effect.andThen(
                Effect.sync(() => {
                  copied = true
                }).pipe(
                  Effect.andThen(WidevineCopy.copy(widevine, Option.some(from), chromeAt(places))),
                  Effect.provideService(FileSystem.FileSystem, fileSystem),
                  Effect.orDie
                ),
                fileSystem.readFile(path)
              )
              : fileSystem.readFile(path)
        })
        const { source } = yield* updateServer(fileOf(moduleArchive()))
        const failed = yield* Effect.flip(
          WidevineDownload.download(widevine, "156.0.8078.80").pipe(
            Effect.provideService(WidevineDownload.UpdateSource, source),
            Effect.provide(copying)
          )
        )
        assert.isTrue(copied)
        assert.match(
          failed.message,
          /is there and is no module of version 4\.10\.3112\.0: it was copied from Google Chrome/
        )
        // The copy stays as it was put, and the download leaves nothing of its own.
        assert.deepStrictEqual(yield* namesIn(widevine), ["4.10.3112.0"])
        const record = JSON.parse(
          yield* fileSystem.readFileString(joinedAsWritten(widevine, "4.10.3112.0", WidevineFolder.recordName))
        )
        assert.deepStrictEqual(record.source, { kind: "copy" })
      }))

    it.effect("passes over a folder of updates that cannot be named, and copies the module in Chrome's package's folder", () =>
      Effect.gen(function*() {
        const { places, root, widevine } = yield* scratch
        yield* moduleAt(places.installed, "4.10.2830.0")
        // XDG_CONFIG_HOME as the command reads it, naming a folder whose path cannot be read back as it is written.
        const unnamed = { ...chromePlaces(root), installed: places.installed }
        const withVariable = Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({ env: { XDG_CONFIG_HOME: "/config/\uFFFD" } })
        )
        const done = yield* WidevineCopy.copy(widevine, Option.none(), unnamed).pipe(withVariable)
        assert.strictEqual(done.from, places.installed)
        assert.deepStrictEqual(yield* namesIn(widevine), ["4.10.2830.0"])
        // Where the package's folder holds none either, the refusal names why the updates' folder was passed over.
        const fileSystem = yield* FileSystem.FileSystem
        yield* fileSystem.remove(places.installed, { recursive: true })
        const failed = yield* Effect.flip(WidevineCopy.copy(widevine, Option.none(), unnamed).pipe(withVariable))
        assert.match(
          failed.message,
          /^No module of Google Chrome's can be copied: Google Chrome's folder of updates cannot be named: .*XDG_CONFIG_HOME/
        )
      }))

    it.effect("refuses a module in place whose manifest's bytes changed though they decode to the text recorded", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { places, root, widevine } = yield* scratch
        // A manifest that holds U+FFFD itself, written as UTF-8.
        const text = JSON.stringify({ name: "WidevineCdm \uFFFD", version: "4.10.2830.0" })
        const from = yield* moduleAt(joinedAsWritten(root, "chrome-module"), "4.10.2830.0", library, text)
        yield* WidevineCopy.copy(widevine, Option.some(from), chromeAt(places))
        // The same text, but for a byte that is not UTF-8 in place of U+FFFD, which decodes to U+FFFD again.
        const placed = joinedAsWritten(widevine, "4.10.2830.0", "manifest.json")
        const [before, after] = text.split("\uFFFD")
        const bytes = Buffer.concat([Buffer.from(before ?? ""), Buffer.from([0xff]), Buffer.from(after ?? "")])
        assert.strictEqual(new TextDecoder().decode(bytes), text)
        yield* fileSystem.writeFile(placed, bytes)
        const failed = yield* Effect.flip(WidevineCopy.copy(widevine, Option.some(from), chromeAt(places)))
        assert.match(
          failed.message,
          /is there and is no module of version 4\.10\.2830\.0: The module's manifest\.json is not the one its record gives/
        )
        assert.deepStrictEqual(yield* fileSystem.readFile(placed), new Uint8Array(bytes))
      }))

    it.effect("refuses a module in place of the same library and another manifest, and leaves its manifest", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { places, root, widevine } = yield* scratch
        const from = yield* moduleAt(joinedAsWritten(root, "chrome-module"), "4.10.2830.0")
        yield* WidevineCopy.copy(widevine, Option.some(from), chromeAt(places))
        // Another Chrome's module of that version and library, whose manifest says more.
        const otherText = JSON.stringify({ name: "WidevineCdm", version: "4.10.2830.0", "x-cdm-codecs": "vp9" })
        const other = yield* moduleAt(joinedAsWritten(root, "other-module"), "4.10.2830.0", library, otherText)
        const failed = yield* Effect.flip(WidevineCopy.copy(widevine, Option.some(other), chromeAt(places)))
        assert.match(
          failed.message,
          /is there and is no module of version 4\.10\.2830\.0: it holds another manifest than the one in .*other-module/
        )
        assert.strictEqual(
          yield* fileSystem.readFileString(joinedAsWritten(widevine, "4.10.2830.0", "manifest.json")),
          manifestOf("4.10.2830.0")
        )
      }))

    it.effect("refuses a path that resolves to a name that is not UTF-8, and reads or makes nothing in the U+FFFD sibling", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { places, root, widevine } = yield* scratch
        // A folder whose name holds a byte that is not UTF-8, and a link to it; beside them, a folder whose name holds
        // U+FFFD, what Node gives in place of that byte, with a whole module in it.
        const named = yield* folderOfBytes(Buffer.concat([Buffer.from(`${root}/module-`), Buffer.from([0xff])]))
        const sibling = yield* moduleAt(joinedAsWritten(root, "module-\uFFFD"), "4.10.2830.0")
        const link = joinedAsWritten(root, "link")
        yield* Effect.promise(() => symlink(Buffer.from([0x6d, 0x6f, 0x64, 0x75, 0x6c, 0x65, 0x2d, 0xff]), link))
        const sourceRefused = yield* Effect.flip(WidevineCopy.copy(widevine, Option.some(link), chromeAt(places)))
        assert.strictEqual(
          sourceRefused.message,
          `No module can be copied from ${link}: ${link} cannot be resolved: the system resolves it to a path whose `
            + "name is not UTF-8, which Node cannot give back as it is"
        )
        assert.isFalse(yield* fileSystem.exists(widevine))
        // The Widevine folder below the link, whose nearest folder there is the one the link leads to.
        const real = yield* moduleAt(joinedAsWritten(root, "chrome-module"), "4.10.2830.0")
        const folderRefused = yield* Effect.flip(
          WidevineCopy.copy(joinedAsWritten(link, "cache", "widevine"), Option.some(real), chromeAt(places))
        )
        assert.match(
          folderRefused.message,
          /cannot be resolved: the system resolves it to a path whose name is not UTF-8/
        )
        assert.deepStrictEqual(yield* namesIn(sibling), ["_platform_specific", "manifest.json"])
        assert.deepStrictEqual(yield* Effect.promise(named), [])
      }))

    it.effect.prop(
      "copies a module only where its manifest names a version of four numbers, as its folder's name",
      [Schema.Union([
        Schema.String,
        Schema.String.check(Schema.isPattern(/^\d{1,9}(\.\d{1,9}){3}$/u)),
        Schema.Literals(["../4.10.0.0", "4.10.0.0/..", "4.10.0", "4.10.0.0.0", "-1.0.0.0", " 4.10.0.0", "4.1O.0.0"])
      ])],
      ([version]) =>
        Effect.gen(function*() {
          const { places, root, widevine } = yield* scratch
          const from = yield* moduleAt(joinedAsWritten(root, "chrome-module"), version)
          const done = yield* WidevineCopy.copy(widevine, Option.some(from), chromeAt(places)).pipe(Effect.result)
          if (/^\d{1,9}(\.\d{1,9}){3}$/u.test(version)) {
            assert.isTrue(done._tag === "Success", version)
            assert.deepStrictEqual(yield* namesIn(widevine), [version])
          } else {
            assert.isTrue(
              done._tag === "Failure" && done.failure.message.endsWith("names no version of four numbers"),
              version
            )
          }
        }).pipe(Effect.scoped)
    )

    it.effect.prop(
      "copies a library only where it starts as a 64-bit little-endian ELF file for x86-64",
      [
        Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 64 })),
        Schema.Array(
          Schema.Struct({
            at: Schema.Literals([0, 1, 2, 3, 4, 5, 18, 19]),
            byte: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }))
          })
        )
      ],
      ([length, changes]) =>
        Effect.gen(function*() {
          const bytes = length === 64 ? library.slice() : library.slice(0, length)
          for (const { at, byte } of changes) if (at < bytes.length) bytes[at] = byte
          const elf = bytes.length >= 20
            && [0x7f, 0x45, 0x4c, 0x46, 2, 1].every((byte, at) => bytes[at] === byte) && bytes[18] === 0x3e &&
            bytes[19] === 0
          const { places, root, widevine } = yield* scratch
          const from = yield* moduleAt(joinedAsWritten(root, "chrome-module"), "4.10.2830.0", bytes)
          const done = yield* WidevineCopy.copy(widevine, Option.some(from), chromeAt(places)).pipe(Effect.result)
          assert.strictEqual(done._tag === "Success", elf, Buffer.from(bytes.subarray(0, 20)).toString("hex"))
          if (!elf && done._tag === "Failure") assert.match(done.failure.message, /no 64-bit ELF library for x86-64$/)
        }).pipe(Effect.scoped)
    )
  })
})
