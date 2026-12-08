// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it, layer } from "@effect/vitest"
import { Effect, FileSystem, Result } from "effect"
import { createHash } from "node:crypto"
import { createServer, type IncomingHttpHeaders } from "node:http"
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
    { name: WidevineDownload.libraryPath.join("/"), bytes: library, deflate: true, mode: 0o100755 }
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
 * with `answer` of its own origin, and serves `file` at `/module.crx3`; any
 * other path is not found.
 */
const updateServer = (file: Uint8Array, paths: ReadonlyArray<string> = ["/module.crx3"]) =>
  Effect.gen(function*() {
    const asked: Asked = { checks: [], downloads: [] }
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
          server.close(() => resume(Effect.void))
        })
    )
    const address = server.address()
    origin = `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`
    const source: WidevineDownload.Source = { server: new URL(`${origin}/service/update2/json`), keys }
    return { asked, source }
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

layer(NodeServices.layer, { excludeTestServices: true })("WidevineDownload", (it) => {
  it.effect("puts the module in place, private to this user, from one update check that names nothing of the machine", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { asked, source } = yield* updateServer(fileOf())
      const folder = joinedAsWritten(yield* fileSystem.makeTempDirectoryScoped(), "widevine")
      const done = yield* WidevineDownload.download(folder, browserVersion, source)
      assert.deepStrictEqual(done, { version, folder: joinedAsWritten(folder, version), inPlaceAlready: false })
      assert.deepStrictEqual(yield* namesIn(folder), [version])
      assert.deepStrictEqual(
        yield* fileSystem.readFile(joinedAsWritten(done.folder, ...WidevineDownload.libraryPath)),
        library
      )
      assert.strictEqual((yield* fileSystem.stat(folder)).mode & 0o777, 0o700)
      assert.strictEqual((yield* fileSystem.stat(joinedAsWritten(done.folder, "manifest.json"))).mode & 0o777, 0o600)
      assert.deepStrictEqual(asked.checks.map(({ body }) => body), [WidevineDownload.checkBody(keys, browserVersion)])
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
      const fileSystem = yield* FileSystem.FileSystem
      const { asked, source } = yield* updateServer(fileOf())
      const folder = joinedAsWritten(yield* fileSystem.makeTempDirectoryScoped(), "widevine")
      yield* WidevineDownload.download(folder, browserVersion, source)
      const again = yield* WidevineDownload.download(folder, browserVersion, source)
      assert.isTrue(again.inPlaceAlready)
      assert.deepStrictEqual(asked.downloads, ["/module.crx3"])
    }))

  it.effect("tries the next address where one fails", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { asked, source } = yield* updateServer(fileOf(), ["/gone.crx3", "/module.crx3"])
      const folder = joinedAsWritten(yield* fileSystem.makeTempDirectoryScoped(), "widevine")
      assert.isFalse((yield* WidevineDownload.download(folder, browserVersion, source)).inPlaceAlready)
      assert.deepStrictEqual(asked.downloads, ["/gone.crx3", "/module.crx3"])
    }))

  it.effect("refuses a module the component's key did not sign, or one of another version, leaving nothing of it", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      for (
        const [file, refusal] of [
          [fileOf(moduleArchive(), [keyOf("RSA"), publisher]), /The module's file is refused: the component's key/],
          [fileOf(moduleArchive("4.10.9999.0")), /manifest does not name version 4\.10\.3112\.0/]
        ] as const
      ) {
        const { source } = yield* updateServer(file)
        const folder = joinedAsWritten(yield* fileSystem.makeTempDirectoryScoped(), "widevine")
        const failed = yield* Effect.flip(WidevineDownload.download(folder, browserVersion, source))
        assert.match(failed.message, refusal)
        assert.deepStrictEqual(yield* namesIn(folder), [])
      }
    }))
})

/** An answer for the test's component whose update check is `updatecheck`. */
const answerWith = (updatecheck: unknown) =>
  ")]}'" + JSON.stringify({ response: { protocol: "4.0", apps: [{ appid: id, status: "ok", updatecheck }] } })

/** Why `text` offers nothing that can be taken, or "an offer". */
const failure = (text: string) => {
  const offer = WidevineDownload.offerIn(text, id)
  return Result.isFailure(offer) ? offer.failure : "an offer"
}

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
})
