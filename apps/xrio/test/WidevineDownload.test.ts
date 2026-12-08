// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it, layer } from "@effect/vitest"
import { ReleaseList } from "@xrio-dev/engine"
import { Deferred, Effect, Fiber, FileSystem, Layer, Result, Schema } from "effect"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdir, rename, symlink } from "node:fs/promises"
import { basename } from "node:path"
import { joinedAsWritten } from "../src/Folders.ts"
import * as LinuxMove from "../src/LinuxMove.ts"
import * as WidevineDownload from "../src/WidevineDownload.ts"
import * as WidevineFolder from "../src/WidevineFolder.ts"
import { keyOf } from "./Crx3Files.ts"
import { fileOf, id, library, moduleArchive, publisher, updateServer, version } from "./WidevineServer.ts"

const browserVersion = "156.0.8078.80"

/** The download into `folder`, from `source`'s update server, for a browser of `browserVersion`. */
const downloadFrom = (folder: string, source: WidevineDownload.Source) =>
  WidevineDownload.download(folder, browserVersion).pipe(Effect.provideService(WidevineDownload.UpdateSource, source))

/** The names in `folder`, sorted. */
const namesIn = (folder: string) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    return (yield* fileSystem.readDirectory(folder)).toSorted()
  })

/** A new folder for the test, and the Widevine folder in it, not yet made. */
const widevineFolder = Effect.gen(function*() {
  const fileSystem = yield* FileSystem.FileSystem
  return joinedAsWritten(yield* fileSystem.makeTempDirectoryScoped(), "widevine")
})

// The download puts its module in place on Linux alone, the one system whose builds load one the user supplies; its
// folders' modes are Linux's.
describe.skipIf(process.platform !== "linux")("WidevineDownload", () => {
  layer(NodeServices.layer, { excludeTestServices: true })((it) => {
    it.effect("puts the module in place, private to this user, from one update check that names nothing of the machine", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const file = fileOf()
        const { asked, source } = yield* updateServer(file)
        const folder = yield* widevineFolder
        const done = yield* downloadFrom(folder, source)
        assert.deepStrictEqual(done, { version, folder: joinedAsWritten(folder, version), inPlaceAlready: false })
        assert.deepStrictEqual(yield* namesIn(folder), [version])
        assert.deepStrictEqual(
          yield* fileSystem.readFile(joinedAsWritten(done.folder, ...WidevineFolder.libraryPath)),
          library
        )
        assert.strictEqual((yield* fileSystem.stat(folder)).mode & 0o777, 0o700)
        assert.strictEqual((yield* fileSystem.stat(done.folder)).mode & 0o777, 0o700)
        assert.strictEqual((yield* fileSystem.stat(joinedAsWritten(done.folder, "manifest.json"))).mode & 0o777, 0o600)
        // The record of the library, which a later run checks the library against.
        const record = joinedAsWritten(done.folder, WidevineFolder.recordName)
        assert.deepStrictEqual(JSON.parse(yield* fileSystem.readFileString(record)), {
          length: library.length,
          sha256: createHash("sha256").update(library).digest("hex"),
          // The manifest the archive holds, as `moduleArchive` writes it, which the browser reads the module's
          // abilities from.
          manifest: createHash("sha256").update(JSON.stringify({ name: "WidevineCdm", version })).digest("hex"),
          // The CRX3 file it came from, verified by Google's signatures: what a later download takes it for.
          source: { kind: "download", crx3: createHash("sha256").update(file).digest("hex") }
        })
        assert.strictEqual((yield* fileSystem.stat(record)).mode & 0o777, 0o600)
        // All the update check says, written out here rather than by the code under test.
        assert.deepStrictEqual(asked.checks.map(({ body }) => JSON.parse(body)), [{
          request: {
            protocol: "4.0",
            acceptformat: "crx3,download,puff,run,xz,zucc",
            "@updater": "chromium",
            updaterversion: browserVersion,
            prodversion: browserVersion,
            "@os": "linux",
            arch: "x64",
            os: { platform: "Linux", arch: "x86_64" },
            apps: [{ appid: id, version: "0.0.0.0", updatecheck: {} }]
          }
        }])
        assert.deepStrictEqual(Object.keys(asked.checks[0]?.headers ?? {}).toSorted(), [
          "connection",
          "content-length",
          "content-type",
          "host"
        ])
        assert.deepStrictEqual(asked.downloads, ["/module.crx3"])
      }))

    it.effect("downloads nothing where the version offered is in place already", () =>
      Effect.gen(function*() {
        const { asked, source } = yield* updateServer(fileOf())
        const folder = yield* widevineFolder
        yield* downloadFrom(folder, source)
        const again = yield* downloadFrom(folder, source)
        assert.isTrue(again.inPlaceAlready)
        assert.deepStrictEqual(asked.downloads, ["/module.crx3"])
      }))

    it.effect("refuses a folder of the version offered that holds no module of it, and leaves it as it is", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { asked, source } = yield* updateServer(fileOf())
        const folder = yield* widevineFolder
        yield* fileSystem.makeDirectory(joinedAsWritten(folder, version), { recursive: true, mode: 0o700 })
        const failed = yield* Effect.flip(downloadFrom(folder, source))
        assert.match(failed.message, /is there and is no module of version 4\.10\.3112\.0: .*remove it, and run again/)
        assert.deepStrictEqual(yield* namesIn(folder), [version])
        assert.deepStrictEqual(yield* namesIn(joinedAsWritten(folder, version)), [])
        assert.deepStrictEqual(asked.downloads, [])
      }))

    it.effect("refuses a module in place whose library is cut short, or that holds no record, and leaves it as it is", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { asked, source } = yield* updateServer(fileOf())
        const folder = yield* widevineFolder
        const done = yield* downloadFrom(folder, source)
        const libraryFile = joinedAsWritten(done.folder, ...WidevineFolder.libraryPath)
        // Cut to its first byte, as a stopped copy may leave it: its manifest still names the version.
        yield* fileSystem.truncate(libraryFile, 1)
        const cut = yield* Effect.flip(downloadFrom(folder, source))
        assert.match(
          cut.message,
          /is there and is no module of version 4\.10\.3112\.0: .* is not the library of \d+ bytes/
        )
        assert.strictEqual((yield* fileSystem.stat(libraryFile)).size, 1n)
        // Whole again, without its record, as a folder no download wrote.
        yield* fileSystem.writeFile(libraryFile, library)
        yield* fileSystem.remove(joinedAsWritten(done.folder, WidevineFolder.recordName))
        const unrecorded = yield* Effect.flip(downloadFrom(folder, source))
        assert.match(unrecorded.message, /is there and is no module of version .*: The module holds no record/)
        assert.deepStrictEqual(yield* namesIn(done.folder), ["_platform_specific", "manifest.json"])
        assert.deepStrictEqual(asked.downloads, ["/module.crx3"])
      }))

    it.effect("refuses a Widevine folder other users may write in, before it reads anything in it", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { asked, source } = yield* updateServer(fileOf())
        const folder = yield* widevineFolder
        yield* fileSystem.makeDirectory(folder)
        yield* fileSystem.chmod(folder, 0o777)
        const failed = yield* Effect.flip(downloadFrom(folder, source))
        assert.match(failed.message, /^The Widevine folder .* cannot be used: /)
        assert.strictEqual((yield* fileSystem.stat(folder)).mode & 0o777, 0o777)
        assert.deepStrictEqual(yield* namesIn(folder), [])
        assert.deepStrictEqual(asked.downloads, [])
      }))

    it.effect("tries the next address where one fails", () =>
      Effect.gen(function*() {
        const { asked, source } = yield* updateServer(fileOf(), ["/gone.crx3", "/module.crx3"])
        const folder = yield* widevineFolder
        assert.isFalse((yield* downloadFrom(folder, source)).inPlaceAlready)
        assert.deepStrictEqual(asked.downloads, ["/gone.crx3", "/module.crx3"])
      }))

    it.effect("refuses a module the component's key did not sign, or one of another version, leaving nothing of it", () =>
      Effect.gen(function*() {
        for (
          const [file, refusal] of [
            [fileOf(moduleArchive(), [keyOf("RSA"), publisher]), /The module's file is refused: the component's key/],
            [fileOf(moduleArchive("4.10.9999.0")), /manifest does not name version 4\.10\.3112\.0/]
          ] as const
        ) {
          const { source } = yield* updateServer(file)
          const folder = yield* widevineFolder
          const failed = yield* Effect.flip(downloadFrom(folder, source))
          assert.match(failed.message, refusal)
          assert.deepStrictEqual(yield* namesIn(folder), [])
        }
      }))

    it.effect("refuses a folder of the version whose library is empty, or whose manifest is a named pipe, at once", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { asked, source } = yield* updateServer(fileOf())
        for (const manifest of ["file", "pipe"] as const) {
          const folder = yield* widevineFolder
          const module = joinedAsWritten(folder, version)
          yield* fileSystem.makeDirectory(joinedAsWritten(module, ...WidevineFolder.libraryPath.slice(0, -1)), {
            recursive: true,
            mode: 0o700
          })
          yield* fileSystem.writeFile(joinedAsWritten(module, ...WidevineFolder.libraryPath), new Uint8Array())
          if (manifest === "pipe") execFileSync("mkfifo", [joinedAsWritten(module, "manifest.json")])
          else yield* fileSystem.writeFileString(joinedAsWritten(module, "manifest.json"), JSON.stringify({ version }))
          const failed = yield* Effect.flip(downloadFrom(folder, source))
          assert.match(failed.message, /is there and is no module of version 4\.10\.3112\.0/, manifest)
        }
        assert.deepStrictEqual(asked.downloads, [])
      }))

    it.effect("refuses a Widevine folder below a folder other users may change before it makes or changes anything", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { asked, source } = yield* updateServer(fileOf())
        const shared = joinedAsWritten(yield* fileSystem.makeTempDirectoryScoped(), "shared")
        yield* fileSystem.makeDirectory(shared)
        yield* fileSystem.chmod(shared, 0o777)
        const widevine = joinedAsWritten(shared, "widevine")
        // Missing: it is not made.
        const missing = yield* Effect.flip(downloadFrom(widevine, source))
        assert.match(missing.message, /shared above it may be changed by other users, so another account could put/)
        assert.deepStrictEqual(yield* namesIn(shared), [])
        // There, this user's and closed to others' writes: its mode is left as it is, not made private.
        yield* fileSystem.makeDirectory(widevine)
        yield* fileSystem.chmod(widevine, 0o755)
        const there = yield* Effect.flip(downloadFrom(widevine, source))
        assert.match(there.message, /shared above it may be changed by other users, so another account could put/)
        assert.strictEqual((yield* fileSystem.stat(widevine)).mode & 0o777, 0o755)
        assert.deepStrictEqual(yield* namesIn(widevine), [])
        assert.deepStrictEqual(asked.downloads, [])
      }))

    it.effect("never replaces a folder of the version made, empty, after the module is unpacked and checked", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { source } = yield* updateServer(fileOf())
        const folder = yield* widevineFolder
        const target = joinedAsWritten(folder, version)
        // Another's empty folder of the version, made as the check of the unpacked module reads its library, the last
        // step before the module is put in place: a rename that replaces an empty folder would take its place.
        const making = Layer.succeed(FileSystem.FileSystem, {
          ...fileSystem,
          readFile: (path) =>
            basename(path) === WidevineFolder.libraryPath.at(-1) && path.includes("/.module-")
              ? Effect.andThen(fileSystem.makeDirectory(target, { mode: 0o700 }), fileSystem.readFile(path))
              : fileSystem.readFile(path)
        })
        const failed = yield* Effect.flip(downloadFrom(folder, source).pipe(Effect.provide(making)))
        assert.match(failed.message, /is there and is no module of version 4\.10\.3112\.0/)
        assert.deepStrictEqual(yield* namesIn(folder), [version])
        assert.deepStrictEqual(yield* namesIn(target), [])
      }))

    it.effect("refuses where the C library has no renameat2 before it asks or makes anything, and never renames otherwise", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { asked, source } = yield* updateServer(fileOf())
        const folder = yield* widevineFolder
        const failed = yield* Effect.flip(
          downloadFrom(folder, source).pipe(Effect.provideService(LinuxMove.CLibrary, "libxrio-test-none.so.0"))
        )
        assert.match(
          failed.message,
          /^The module cannot be put in place on this system: .*the C library's renameat2 could not be opened/
        )
        assert.deepStrictEqual(asked.checks, [])
        assert.isFalse(yield* fileSystem.exists(folder))
      }))

    it.effect("refuses a module in place whose manifest was replaced, though it names the same version", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { asked, source } = yield* updateServer(fileOf())
        const folder = yield* widevineFolder
        const done = yield* downloadFrom(folder, source)
        // The version alone, which the browser would read no more of what the module can do from.
        yield* fileSystem.writeFileString(joinedAsWritten(done.folder, "manifest.json"), JSON.stringify({ version }))
        const failed = yield* Effect.flip(downloadFrom(folder, source))
        assert.match(
          failed.message,
          /is there and is no module of version 4\.10\.3112\.0: The module's manifest\.json is not the one its record gives/
        )
        assert.deepStrictEqual(asked.downloads, ["/module.crx3"])
      }))

    it.effect("refuses a module whose library is empty, before it unpacks it, and a folder whose record gives 0 bytes", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const empty = yield* updateServer(fileOf(moduleArchive(version, new Uint8Array())))
        const folder = yield* widevineFolder
        const failed = yield* Effect.flip(downloadFrom(folder, empty.source))
        assert.match(failed.message, /^The module's archive holds no .*libwidevinecdm\.so with bytes in it/)
        assert.deepStrictEqual(yield* namesIn(folder), [])
        // A folder of the version with an empty library and a record that gives it, whole, as one could be written.
        const { asked, source } = yield* updateServer(fileOf())
        const module = joinedAsWritten(folder, version)
        yield* fileSystem.makeDirectory(joinedAsWritten(module, ...WidevineFolder.libraryPath.slice(0, -1)), {
          recursive: true,
          mode: 0o700
        })
        // Each file this user's alone, as a module put in place has them, whatever the umask.
        yield* fileSystem.writeFile(joinedAsWritten(module, ...WidevineFolder.libraryPath), new Uint8Array(), {
          mode: 0o600
        })
        yield* fileSystem.writeFileString(joinedAsWritten(module, "manifest.json"), JSON.stringify({ version }), {
          mode: 0o600
        })
        yield* fileSystem.writeFileString(
          joinedAsWritten(module, WidevineFolder.recordName),
          JSON.stringify({
            length: 0,
            sha256: createHash("sha256").update(new Uint8Array()).digest("hex"),
            manifest: createHash("sha256").update(JSON.stringify({ version })).digest("hex"),
            source: { kind: "copy" }
          }),
          { mode: 0o600 }
        )
        const recorded = yield* Effect.flip(downloadFrom(folder, source))
        assert.match(recorded.message, /is there and is no module of version .*: The module holds no record/)
        assert.deepStrictEqual(asked.downloads, [])
      }))

    it.effect("refuses a Widevine folder whose path, as the system resolves it, runs through a folder others may change", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { asked, source } = yield* updateServer(fileOf())
        const scratch = yield* fileSystem.makeTempDirectoryScoped()
        const own = joinedAsWritten(scratch, "own")
        const shared = joinedAsWritten(scratch, "shared")
        yield* fileSystem.makeDirectory(joinedAsWritten(own, "deep"), { recursive: true, mode: 0o700 })
        yield* fileSystem.makeDirectory(joinedAsWritten(shared, "deep"), { recursive: true })
        yield* fileSystem.chmod(joinedAsWritten(shared, "deep"), 0o755)
        yield* fileSystem.chmod(shared, 0o777)
        // `link/..` reads as `own` by its text, and as `shared` to the system, which follows the link first.
        yield* Effect.promise(() => symlink(joinedAsWritten(shared, "deep"), joinedAsWritten(own, "link")))
        for (const path of [joinedAsWritten(own, "link", "..", "widevine"), joinedAsWritten(own, "link", "widevine")]) {
          const failed = yield* Effect.flip(downloadFrom(path, source))
          assert.match(
            failed.message,
            /\/shared above it may be changed by other users, so another account could put/,
            path
          )
        }
        assert.deepStrictEqual(yield* namesIn(shared), ["deep"])
        assert.deepStrictEqual(yield* namesIn(joinedAsWritten(shared, "deep")), [])
        assert.strictEqual((yield* fileSystem.stat(shared)).mode & 0o777, 0o777)
        assert.deepStrictEqual(asked.downloads, [])
      }))

    it.effect("takes a home that is a link to a folder of this user's, below folders closed to others", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { source } = yield* updateServer(fileOf())
        const scratch = yield* fileSystem.makeTempDirectoryScoped()
        // As a system whose /home is a link elsewhere, as Fedora Silverblue's is: the link is the system's own.
        const real = joinedAsWritten(scratch, "var-home")
        yield* fileSystem.makeDirectory(real, { mode: 0o700 })
        yield* Effect.promise(() => symlink(real, joinedAsWritten(scratch, "home")))
        const done = yield* downloadFrom(joinedAsWritten(scratch, "home", ".cache", "xrio", "widevine"), source)
        assert.isFalse(done.inPlaceAlready)
        assert.deepStrictEqual(yield* namesIn(joinedAsWritten(real, ".cache", "xrio", "widevine")), [version])
      }))

    it.effect("refuses a home that is a link to a folder below one others may write in, making nothing", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { asked, source } = yield* updateServer(fileOf())
        const scratch = yield* fileSystem.makeTempDirectoryScoped()
        const shared = joinedAsWritten(scratch, "shared")
        const real = joinedAsWritten(shared, "home")
        yield* fileSystem.makeDirectory(real, { recursive: true, mode: 0o700 })
        yield* fileSystem.chmod(shared, 0o777)
        yield* Effect.promise(() => symlink(real, joinedAsWritten(scratch, "home")))
        const failed = yield* Effect.flip(
          downloadFrom(joinedAsWritten(scratch, "home", ".cache", "xrio", "widevine"), source)
        )
        assert.match(failed.message, /\/shared above it may be changed by other users, so another account could put/)
        assert.deepStrictEqual(yield* namesIn(real), [])
        assert.deepStrictEqual(asked.downloads, [])
      }))

    it.effect("refuses a folder of the version that is a link to a folder others may write in, holding a whole module", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { asked, source } = yield* updateServer(fileOf())
        const first = yield* widevineFolder
        const done = yield* downloadFrom(first, source)
        // The whole module, moved where others may write, and the version's folder of another Widevine folder a link
        // to it.
        const shared = joinedAsWritten(yield* fileSystem.makeTempDirectoryScoped(), "module")
        yield* Effect.promise(() => rename(done.folder, shared))
        yield* fileSystem.chmod(shared, 0o777)
        const folder = yield* widevineFolder
        yield* fileSystem.makeDirectory(folder, { mode: 0o700 })
        yield* Effect.promise(() => symlink(shared, joinedAsWritten(folder, version)))
        const failed = yield* Effect.flip(downloadFrom(folder, source))
        assert.match(failed.message, /is there and it is a link; it is taken only as a real folder of this user's/)
        assert.deepStrictEqual(asked.downloads, ["/module.crx3"])
        assert.deepStrictEqual(yield* namesIn(folder), [version])
      }))

    it.effect("never replaces a folder of the version made while it downloads, and refuses one that holds no module", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { held, open, source } = yield* updateServer(fileOf(), ["/gated.crx3"])
        const folder = yield* widevineFolder
        const fiber = yield* Effect.forkChild(downloadFrom(folder, source))
        yield* Deferred.await(held)
        yield* fileSystem.makeDirectory(joinedAsWritten(folder, version), { mode: 0o700 })
        open()
        const failed = yield* Effect.flip(Fiber.join(fiber))
        assert.match(failed.message, /is there and is no module of version 4\.10\.3112\.0/)
        assert.deepStrictEqual(yield* namesIn(folder), [version])
        assert.deepStrictEqual(yield* namesIn(joinedAsWritten(folder, version)), [])
      }))

    it.effect("leaves no staging folder when stopped while making one, though the system makes it after the stop", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { source } = yield* updateServer(fileOf())
        const folder = yield* widevineFolder
        // The staging folder's making, held: as Node's own, it goes on once started, whether the fiber waits or not.
        const reached = yield* Deferred.make<void>()
        const released = Promise.withResolvers<void>()
        let made: Promise<unknown> = Promise.resolve()
        const held = Layer.succeed(FileSystem.FileSystem, {
          ...fileSystem,
          makeDirectory: (path, options) =>
            basename(path).startsWith(".module-")
              ? Effect.promise(() => {
                Deferred.doneUnsafe(reached, Effect.void)
                made = released.promise.then(() => mkdir(path, { mode: options?.mode ?? 0o777 }))
                return made
              }).pipe(Effect.asVoid)
              : fileSystem.makeDirectory(path, options)
        })
        const fiber = yield* Effect.forkChild(
          downloadFrom(folder, source).pipe(Effect.provide(held))
        )
        yield* Deferred.await(reached)
        // Released only after a stop that did not wait for it would have run its cleanup, so that such a stop's cleanup
        // runs before the folder is made, as when Node's call ends late; a stop that waits ends after the release.
        yield* Effect.forkChild(Effect.andThen(Effect.sleep("100 millis"), Effect.sync(() => released.resolve())))
        yield* Fiber.interrupt(fiber)
        yield* Effect.promise(() => made.catch(() => undefined))
        assert.deepStrictEqual(yield* namesIn(folder), [])
      }))

    it.effect("leaves nothing of its own when stopped during the download", () =>
      Effect.gen(function*() {
        const { held, source } = yield* updateServer(fileOf(), ["/held.crx3"])
        const folder = yield* widevineFolder
        const fiber = yield* Effect.forkChild(downloadFrom(folder, source))
        yield* Deferred.await(held)
        yield* Fiber.interrupt(fiber)
        assert.deepStrictEqual(yield* namesIn(folder), [])
      }))
  })
})

/** An answer for the test's component whose update check is `updatecheck`. */
const answerWith = (updatecheck: unknown) =>
  ")]}'" + JSON.stringify({ response: { protocol: "4.0", apps: [{ appid: id, status: "ok", updatecheck }] } })

/** Why `text` offers nothing that can be taken, or "an offer". */
const failure = (text: string) => {
  const offer = WidevineDownload.offerIn(text, id)
  return Result.isFailure(offer) ? offer.failure : "an offer"
}

/** Operations an update server could give, valid and not, from which the property below draws pipelines. */
const AnyOperation = Schema.Struct({
  type: Schema.Literals(["download", "crx3", "xz", "puff"]),
  size: Schema.optionalKey(Schema.Literals([0, -1, 1.5, 10, 21970001, 2 ** 31, Number.MAX_SAFE_INTEGER + 2])),
  out: Schema.optionalKey(
    Schema.Struct({ sha256: Schema.Literals(["a".repeat(64), "b".repeat(64), "A".repeat(64), "a"]) })
  ),
  in: Schema.optionalKey(Schema.Struct({ sha256: Schema.Literals(["a".repeat(64), "b".repeat(64)]) })),
  urls: Schema.optionalKey(Schema.Array(Schema.Struct({
    url: Schema.Literals([
      "https://dl.example/m.crx3",
      "http://dl.example/m.crx3",
      "http://127.0.0.1:8/m.crx3",
      "https://user:pw@dl.example/m.crx3",
      "ftp://dl.example/m.crx3",
      "not a url"
    ])
  })))
})

describe("WidevineDownload.offerIn", () => {
  const sha256 = "a".repeat(64)

  it("says why an answer offers nothing that can be taken", () => {
    assert.strictEqual(failure("{}"), "its answer does not start as the protocol's does")
    assert.strictEqual(failure(answerWith({ status: "noupdate" })), "it offers no module for this browser's version")
    assert.strictEqual(
      failure(answerWith({ status: "error-inexpressible" })),
      "it answered \"error-inexpressible\" to the update check"
    )
    assert.strictEqual(
      failure(answerWith({ status: "ok", nextversion: "../1.2.3.4", pipelines: [] })),
      "it offers a module of no version that can be read"
    )
    // Plain http is taken only to this machine.
    assert.strictEqual(
      failure(answerWith({
        status: "ok",
        nextversion: version,
        pipelines: [{
          operations: [
            { type: "download", size: 10, out: { sha256 }, urls: [{ url: "http://dl.example/m.crx3" }] },
            { type: "crx3", in: { sha256 } }
          ]
        }]
      })),
      "it offers no download of the whole module over https"
    )
  })

  it.prop("takes only an offer every rule allows, from any pipelines, and never throws", [
    Schema.Array(Schema.Struct({ operations: Schema.Array(AnyOperation) })),
    Schema.Literals([version, "4.10", "../4.10.3112.0", "1.2.3.4.5"])
  ], ([pipelines, nextversion]) => {
    const offer = WidevineDownload.offerIn(answerWith({ status: "ok", nextversion, pipelines }), id)
    if (Result.isFailure(offer)) return
    const { size, sha256: taken, urls } = offer.success
    assert.strictEqual(offer.success.version, version)
    assert.isTrue(Number.isSafeInteger(size) && size > 0 && size <= 128 * 1024 * 1024)
    assert.match(taken, /^[0-9a-f]{64}$/u)
    assert.isNotEmpty(urls)
    for (const url of urls) assert.isUndefined(ReleaseList.releaseUrlProblem(url))
    // It came from a pipeline of a download and its crx3 step alone, one SHA-256 for both.
    assert.isTrue(
      pipelines.some(({ operations }) =>
        operations.length === 2 && operations[0]?.type === "download" && operations[1]?.type === "crx3"
        && operations[0].out?.sha256 === taken && operations[1].in?.sha256 === taken && operations[0].size === size
      )
    )
  })

  it.prop("takes a valid pipeline after one it cannot run, and refuses it once any one rule is broken", [
    Schema.Struct({
      size: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 128 * 1024 * 1024 })),
      sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
      host: Schema.String.check(Schema.isPattern(/^[a-z]{1,12}\.example$/u))
    }),
    Schema.Literals([
      "none",
      "size zero",
      "size over",
      "hash in capitals",
      "hashes differ",
      "plain http elsewhere",
      "a third step",
      "no address",
      "version"
    ])
  ], ([valid, broken]) => {
    const url = broken === "plain http elsewhere" ? `http://${valid.host}/m.crx3` : `https://${valid.host}/m.crx3`
    const size = broken === "size zero" ? 0 : broken === "size over" ? 128 * 1024 * 1024 + 1 : valid.size
    const out = broken === "hash in capitals" ? valid.sha256.toUpperCase() : valid.sha256
    const download = { type: "download", size, out: { sha256: out }, urls: broken === "no address" ? [] : [{ url }] }
    const crx3 = { type: "crx3", in: { sha256: broken === "hashes differ" ? "f".repeat(64) : out } }
    const offer = WidevineDownload.offerIn(
      answerWith({
        status: "ok",
        nextversion: broken === "version" ? "4.10" : version,
        pipelines: [
          { operations: [download, { type: "xz" }, crx3] },
          { operations: broken === "a third step" ? [download, crx3, { type: "run" }] : [download, crx3] }
        ]
      }),
      id
    )
    if (broken !== "none" || valid.sha256 === "f".repeat(64)) {
      if (broken !== "none") assert.isTrue(Result.isFailure(offer), broken)
      return
    }
    assert.deepStrictEqual(
      Result.map(offer, ({ urls, ...rest }) => ({ ...rest, urls: urls.map(String) })),
      Result.succeed({ version, size: valid.size, sha256: valid.sha256, urls: [url] })
    )
  })

  it.prop("refuses, and never throws on, any text", [Schema.String], ([text]) => {
    assert.isTrue(Result.isFailure(WidevineDownload.offerIn(text, id)))
    assert.isTrue(Result.isFailure(WidevineDownload.offerIn(`)]}'${text}`, id)))
  })
})
