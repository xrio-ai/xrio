// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it, layer } from "@effect/vitest"
import { ReleaseList } from "@xrio-dev/engine"
import { Deferred, Effect, Fiber, FileSystem, Layer, Result, Schema } from "effect"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdir } from "node:fs/promises"
import { createServer, type IncomingHttpHeaders } from "node:http"
import { basename } from "node:path"
import * as Crx3 from "../src/Crx3.ts"
import { joinedAsWritten } from "../src/Folders.ts"
import * as WidevineDownload from "../src/WidevineDownload.ts"
import { crx3Of, keyOf, type TestKey, zipOf } from "./Crx3Files.ts"

const component = keyOf("RSA")
const publisher = keyOf("ECDSA")
const keys: Crx3.RequiredKeys = { component: component.sha256, publisher: publisher.sha256 }
const id = Crx3.idOfKeyHash(keys.component)
const browserVersion = "156.0.8078.80"
const version = "4.10.3112.0"
const library = new TextEncoder().encode("a stand-in for the module's library ".repeat(100))

/** A module's archive: its manifest naming `named`, and its library. */
const moduleArchive = (named = version) =>
  zipOf([
    { name: "manifest.json", bytes: new TextEncoder().encode(JSON.stringify({ name: "WidevineCdm", version: named })) },
    { name: "_platform_specific/" },
    { name: "_platform_specific/linux_x64/" },
    { name: WidevineDownload.libraryPath.join("/"), bytes: library, deflate: true }
  ])

/** The update check's answer, offering `file` at each of `paths` of `origin`, after a pipeline this download cannot run. */
const answerOf = (origin: string, file: Uint8Array, paths: ReadonlyArray<string>) => {
  const sha256 = createHash("sha256").update(file).digest("hex")
  const download = {
    type: "download",
    size: file.length,
    out: { sha256 },
    urls: paths.map((path) => ({ url: origin + path }))
  }
  return ")]}'\n" + JSON.stringify({
    response: {
      server: "test",
      protocol: "4.0",
      apps: [{
        appid: id,
        status: "ok",
        updatecheck: {
          status: "ok",
          nextversion: version,
          pipelines: [
            { pipeline_id: "patch", operations: [download, { type: "xz" }, { type: "crx3", in: { sha256 } }] },
            { pipeline_id: "full", operations: [download, { type: "crx3", in: { sha256 } }] }
          ]
        }
      }]
    }
  })
}

/** What the test's update server was asked: each update check's body and headers, and each path asked for. */
interface Asked {
  readonly checks: Array<{ readonly body: string; readonly headers: IncomingHttpHeaders }>
  readonly downloads: Array<string>
}

/**
 * An update server on 127.0.0.1 for the scope: it answers each update check
 * with `answerOf` its own origin, serves `file` at `/module.crx3`, and at
 * `/held.crx3` sends part of it and then nothing, having completed
 * `held`; at `/gated.crx3` it completes `held` and serves `file` once
 * `open` is called; any other path is not found.
 */
const updateServer = (file: Uint8Array, paths: ReadonlyArray<string> = ["/module.crx3"]) =>
  Effect.gen(function*() {
    const asked: Asked = { checks: [], downloads: [] }
    const held = yield* Deferred.make<void>()
    const gate = Promise.withResolvers<void>()
    let origin = ""
    const server = createServer((request, response) => {
      const chunks: Array<Buffer> = []
      request.on("data", (chunk: Buffer) => chunks.push(chunk))
      request.on("end", () => {
        if (request.method === "POST" && request.url === "/service/update2/json") {
          asked.checks.push({ body: Buffer.concat(chunks).toString(), headers: request.headers })
          response.end(answerOf(origin, file, paths))
          return
        }
        asked.downloads.push(request.url ?? "")
        if (request.url === "/module.crx3") {
          response.end(file)
          return
        }
        if (request.url === "/gated.crx3") {
          Deferred.doneUnsafe(held, Effect.void)
          void gate.promise.then(() => response.end(file))
          return
        }
        if (request.url === "/held.crx3") {
          response.write(file.subarray(0, 100))
          Deferred.doneUnsafe(held, Effect.void)
          return
        }
        response.statusCode = 404
        response.end()
      })
    })
    yield* Effect.acquireRelease(
      Effect.callback<void>((resume) => {
        server.listen(0, "127.0.0.1", () => resume(Effect.void))
      }),
      () =>
        Effect.callback<void>((resume) => {
          server.closeAllConnections()
          server.close(() => resume(Effect.void))
        })
    )
    const address = server.address()
    origin = `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`
    const source: WidevineDownload.Source = { server: new URL(`${origin}/service/update2/json`), keys }
    return { asked, source, held, open: gate.resolve }
  })

/** A CRX3 file of `archive`, signed by `signers`, as the update server serves the module. */
const fileOf = (archive = moduleArchive(), signers: ReadonlyArray<TestKey> = [component, publisher]) =>
  crx3Of({ archive, signers, crxId: component.sha256.slice(0, 32) })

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
        const { asked, source } = yield* updateServer(fileOf())
        const folder = yield* widevineFolder
        const done = yield* WidevineDownload.download(folder, browserVersion, source)
        assert.deepStrictEqual(done, { version, folder: joinedAsWritten(folder, version), inPlaceAlready: false })
        assert.deepStrictEqual(yield* namesIn(folder), [version])
        assert.deepStrictEqual(
          yield* fileSystem.readFile(joinedAsWritten(done.folder, ...WidevineDownload.libraryPath)),
          library
        )
        assert.strictEqual((yield* fileSystem.stat(folder)).mode & 0o777, 0o700)
        assert.strictEqual((yield* fileSystem.stat(done.folder)).mode & 0o777, 0o700)
        assert.strictEqual((yield* fileSystem.stat(joinedAsWritten(done.folder, "manifest.json"))).mode & 0o777, 0o600)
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
        yield* WidevineDownload.download(folder, browserVersion, source)
        const again = yield* WidevineDownload.download(folder, browserVersion, source)
        assert.isTrue(again.inPlaceAlready)
        assert.deepStrictEqual(asked.downloads, ["/module.crx3"])
      }))

    it.effect("refuses a folder of the version offered that holds no module of it, and leaves it as it is", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { asked, source } = yield* updateServer(fileOf())
        const folder = yield* widevineFolder
        yield* fileSystem.makeDirectory(joinedAsWritten(folder, version), { recursive: true, mode: 0o700 })
        const failed = yield* Effect.flip(WidevineDownload.download(folder, browserVersion, source))
        assert.match(failed.message, /is there and is no module of version 4\.10\.3112\.0: .*remove it, and run again/)
        assert.deepStrictEqual(yield* namesIn(folder), [version])
        assert.deepStrictEqual(yield* namesIn(joinedAsWritten(folder, version)), [])
        assert.deepStrictEqual(asked.downloads, [])
      }))

    it.effect("refuses a Widevine folder other users may write in, before it reads anything in it", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { asked, source } = yield* updateServer(fileOf())
        const folder = yield* widevineFolder
        yield* fileSystem.makeDirectory(folder)
        yield* fileSystem.chmod(folder, 0o777)
        const failed = yield* Effect.flip(WidevineDownload.download(folder, browserVersion, source))
        assert.match(failed.message, /^The Widevine folder .* cannot be used: /)
        assert.strictEqual((yield* fileSystem.stat(folder)).mode & 0o777, 0o777)
        assert.deepStrictEqual(yield* namesIn(folder), [])
        assert.deepStrictEqual(asked.downloads, [])
      }))

    it.effect("tries the next address where one fails", () =>
      Effect.gen(function*() {
        const { asked, source } = yield* updateServer(fileOf(), ["/gone.crx3", "/module.crx3"])
        const folder = yield* widevineFolder
        assert.isFalse((yield* WidevineDownload.download(folder, browserVersion, source)).inPlaceAlready)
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
          const failed = yield* Effect.flip(WidevineDownload.download(folder, browserVersion, source))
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
          yield* fileSystem.makeDirectory(joinedAsWritten(module, ...WidevineDownload.libraryPath.slice(0, -1)), {
            recursive: true,
            mode: 0o700
          })
          yield* fileSystem.writeFile(joinedAsWritten(module, ...WidevineDownload.libraryPath), new Uint8Array())
          if (manifest === "pipe") execFileSync("mkfifo", [joinedAsWritten(module, "manifest.json")])
          else yield* fileSystem.writeFileString(joinedAsWritten(module, "manifest.json"), JSON.stringify({ version }))
          const failed = yield* Effect.flip(WidevineDownload.download(folder, browserVersion, source))
          assert.match(failed.message, /is there and is no module of version 4\.10\.3112\.0/, manifest)
        }
        assert.deepStrictEqual(asked.downloads, [])
      }))

    it.effect("refuses a Widevine folder of this user's below a folder other users may change", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { asked, source } = yield* updateServer(fileOf())
        const shared = joinedAsWritten(yield* fileSystem.makeTempDirectoryScoped(), "shared")
        yield* fileSystem.makeDirectory(shared)
        yield* fileSystem.chmod(shared, 0o777)
        const failed = yield* Effect.flip(
          WidevineDownload.download(joinedAsWritten(shared, "widevine"), browserVersion, source)
        )
        assert.match(failed.message, /shared above it may be changed by other users, so another account could put/)
        assert.deepStrictEqual(asked.downloads, [])
      }))

    it.effect("never replaces a folder of the version made while it downloads, and refuses one that holds no module", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { held, open, source } = yield* updateServer(fileOf(), ["/gated.crx3"])
        const folder = yield* widevineFolder
        const fiber = yield* Effect.forkChild(WidevineDownload.download(folder, browserVersion, source))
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
          WidevineDownload.download(folder, browserVersion, source).pipe(Effect.provide(held))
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
        const fiber = yield* Effect.forkChild(WidevineDownload.download(folder, browserVersion, source))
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
