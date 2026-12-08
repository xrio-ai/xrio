// SPDX-License-Identifier: AGPL-3.0-only
/**
 * A stand-in for Google's component update server, on 127.0.0.1, and the
 * module it serves, signed by test keys, for the Widevine download's tests
 * and the command's.
 */
import { Deferred, Effect } from "effect"
import { createHash } from "node:crypto"
import { createServer, type IncomingHttpHeaders } from "node:http"
import * as Crx3 from "../src/Crx3.ts"
import * as WidevineDownload from "../src/WidevineDownload.ts"
import * as WidevineFolder from "../src/WidevineFolder.ts"
import { crx3Of, keyOf, type TestKey, zipOf } from "./Crx3Files.ts"

/** The component's key, and the publisher's, which must have signed a module the server serves. */
const component = keyOf("RSA")
export const publisher = keyOf("ECDSA")
const keys: Crx3.RequiredKeys = { component: component.sha256, publisher: publisher.sha256 }
export const id = Crx3.idOfKeyHash(keys.component)

/** The module's version the server offers, and its library. */
export const version = "4.10.3112.0"
export const library = new TextEncoder().encode("a stand-in for the module's library ".repeat(100))

/** A module's archive: its manifest naming `named`, and `bytes` as its library. */
export const moduleArchive = (named = version, bytes = library) =>
  zipOf([
    { name: "manifest.json", bytes: new TextEncoder().encode(JSON.stringify({ name: "WidevineCdm", version: named })) },
    { name: "_platform_specific/" },
    { name: "_platform_specific/linux_x64/" },
    { name: WidevineFolder.libraryPath.join("/"), bytes, deflate: true }
  ])

/** A CRX3 file of `archive`, signed by `signers`, as the update server serves the module. */
export const fileOf = (archive = moduleArchive(), signers: ReadonlyArray<TestKey> = [component, publisher]) =>
  crx3Of({ archive, signers, crxId: component.sha256.slice(0, 32) })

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
 * An update server on 127.0.0.1 for the scope, and the source that names it
 * with the test keys, for `WidevineDownload.UpdateSource`: it answers each
 * update check with `answerOf` its own origin, serves `file` at
 * `/module.crx3`, and at `/held.crx3` sends part of it and then nothing,
 * having completed `held`; at `/gated.crx3` it completes `held` and serves
 * `file` once `open` is called; any other path is not found.
 */
export const updateServer = (file: Uint8Array, paths: ReadonlyArray<string> = ["/module.crx3"]) =>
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
