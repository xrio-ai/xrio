// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { BatchRequest, ErrorBody, HealthResponse, HttpUrl, makeEngineKey, maxRequestBodyBytes } from "@xrio/contract"
import { Batcher } from "@xrio/engine"
import { ArticleSite, engineLayer } from "@xrio/engine/test/ArticleSite"
import { type Export, makeCollector } from "@xrio/engine/test/Collector"
import { freePort } from "@xrio/engine/test/Servers"
import { Duration, Effect, FileSystem, Redacted, Schedule, Schema } from "effect"
import { dirname, join, sep } from "node:path"
import * as KeyFile from "../src/KeyFile.ts"
import { inContainer, ownAddress } from "./Isolation.ts"
import { answerTo, connection, connectRequest, exchange } from "./RawHttp.ts"
import { otherKey } from "./RestClient.ts"
import { places, serve } from "./ServeProcess.ts"

// The browser to test, usually a build of Xrio Browser: the Engine starts it as it starts.
const executablePath = process.env["XRIO_BROWSER_PATH"]

/** Sends `GET path` to `url` with `authorization` when given, and gives the status and the JSON body. */
const get = (url: string, path: string, authorization?: string) =>
  Effect.promise(async () => {
    const response = await fetch(`${url}${path}`, {
      headers: authorization === undefined ? {} : { authorization }
    })
    return { status: response.status, body: await response.json() }
  })

/** Sends `POST path` to `url` with `body` as its body, and the key `key`, and gives the status and the JSON body. */
const post = (url: string, path: string, key: string, body: string) =>
  Effect.promise(async () => {
    const response = await fetch(`${url}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body
    })
    return { status: response.status, body: await response.json() }
  })

/**
 * Sends a `CONNECT` to the Engine at `address`, with `authorization` when
 * given, keeping its own side of the connection open, and gives all it
 * answered once the Engine has ended its side; with `reset`, it resets the
 * connection as soon as the answer starts instead, as a client that goes away
 * does. The socket is destroyed when the scope closes.
 */
const connectTo = (address: URL, authorization?: string, reset = false) =>
  Effect.gen(function*() {
    const socket = yield* connection(address.hostname, Number(address.port), { allowHalfOpen: true })
    const answered = yield* exchange(
      socket,
      connectRequest(authorization),
      (read, ended) => reset ? read.length > 0 : ended
    )
    if (reset) socket.resetAndDestroy()
    return answered.toString("utf8")
  })

/** Sends `request`, written whole, to the Engine at `address` and gives its answer's status line. */
const sendRaw = (address: URL, request: string) =>
  Effect.map(answerTo(address.hostname, Number(address.port), request), (answer) => answer.statusLine)

/** A span as OTLP/HTTP's JSON gives it, with what these tests read of it. */
const ExportedSpan = Schema.Struct({
  traceId: Schema.String,
  parentSpanId: Schema.optional(Schema.String),
  name: Schema.String,
  kind: Schema.optional(Schema.Number)
})

/** The body of a request to a collector's `/v1/traces`, with what these tests read of it. */
const TracesBody = Schema.Struct({
  resourceSpans: Schema.optional(Schema.Array(Schema.Struct({
    scopeSpans: Schema.optional(Schema.Array(Schema.Struct({ spans: Schema.optional(Schema.Array(ExportedSpan)) })))
  })))
})

/** Every span in the traces a collector received, from each request's JSON body. */
const exportedSpans = (received: ReadonlyArray<Export>): ReadonlyArray<typeof ExportedSpan.Type> =>
  received.filter((sent) => sent.path === "/v1/traces").flatMap((sent) => {
    const body = Schema.decodeUnknownSync(TracesBody)(JSON.parse(sent.body))
    return (body.resourceSpans ?? []).flatMap((resource) =>
      (resource.scopeSpans ?? []).flatMap((scope) => scope.spans ?? [])
    )
  })

// OTLP's number for a span a server made for a request it took.
const serverKind = 2

describe.skipIf(executablePath === undefined)("xrio serve", () => {
  it.live("listens on 127.0.0.1, answers its health with the key alone, keeps the key out of its logs, and stops on SIGTERM", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const where = yield* places
      const { drained, handle, url } = yield* serve(where)
      const address = new URL(url)
      assert.strictEqual(address.hostname, "127.0.0.1")
      assert.isAbove(Number(address.port), 0)

      const key = (yield* fileSystem.readFileString(join(where.stateDirectory, KeyFile.fileName))).trim()
      const health = yield* get(url, "/v1/health", `Bearer ${key}`)
      assert.strictEqual(health.status, 200)
      // A request that obtained nothing has a meta of its id alone, as written: decoded refusing any other field.
      const healthy = Schema.decodeUnknownSync(HealthResponse, { onExcessProperty: "error" })(health.body)
      assert.deepStrictEqual(healthy.data, { status: "ok" })
      assert.isNotEmpty(healthy.meta.requestId)
      for (const authorization of [undefined, `Bearer ${otherKey(key)}`]) {
        const refused = yield* get(url, "/v1/health", authorization)
        assert.strictEqual(refused.status, 401)
        assert.strictEqual(Schema.decodeUnknownSync(ErrorBody)(refused.body).error.type, "unauthorized")
      }

      // The REST API over the listener: a Fetch is decoded from its body and refused for what it asks, and a
      // body longer than the Engine reads, or one with a field no Fetch takes, is refused in the contract's shape.
      for (
        const [body, status, type] of [
          [JSON.stringify({ url: "http://10.0.0.1/" }), 403, "forbidden_target"],
          [JSON.stringify({ url: "http://10.0.0.1/", visibel: true }), 400, "invalid_request"],
          [`{"url":"http://10.0.0.1/"${" ".repeat(maxRequestBodyBytes)}}`, 400, "invalid_request"]
        ] as const
      ) {
        const answered = yield* post(url, "/v1/fetch", key, body)
        assert.strictEqual(answered.status, status, type)
        assert.strictEqual(Schema.decodeUnknownSync(ErrorBody)(answered.body).error.type, type)
      }

      // A CONNECT, which Node hands the server apart from every other request, is answered too, and its
      // connection closed by the Engine; one its client resets leaves the Engine answering.
      for (
        const [authorization, status, label] of [[undefined, 401, "without the key"], [
          `Bearer ${key}`,
          404,
          "with it"
        ]] as const
      ) {
        const answered = yield* connectTo(address, authorization)
        assert.match(answered, new RegExp(`^HTTP/1.1 ${status} `), label)
      }
      yield* connectTo(address, undefined, true)
      assert.strictEqual((yield* get(url, "/v1/health", `Bearer ${key}`)).status, 200)
      // A target in absolute form is refused, since it would be read as a URL, its `.` segments taken out;
      // an `Expect` the Engine does not meet is no way past the key.
      const host = `Host: ${address.host}\r\n`
      const withKey = `Authorization: Bearer ${key}\r\n`
      assert.strictEqual(
        yield* sendRaw(address, `GET ${url}/v1/./health HTTP/1.1\r\n${host}${withKey}\r\n`),
        "HTTP/1.1 400 Bad Request"
      )
      assert.strictEqual(
        yield* sendRaw(address, `GET /v1/health HTTP/1.1\r\n${host}Expect: example\r\n\r\n`),
        "HTTP/1.1 401 Unauthorized"
      )
      assert.strictEqual(
        yield* sendRaw(address, `GET /v1/health HTTP/1.1\r\n${host}${withKey}Expect: example\r\n\r\n`),
        "HTTP/1.1 200 OK"
      )
      // A request for an upgrade, of any protocol, is a request as any other: the key is checked first.
      for (
        const [upgrade, body] of [
          ["Upgrade: example\r\nTransfer-Encoding: chunked\r\n", "0\r\n\r\n"],
          ["Upgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n", ""]
        ] as const
      ) {
        const label = upgrade.split("\r\n")[0] ?? ""
        const asked = `GET /v1/health HTTP/1.1\r\n${host}Connection: Upgrade\r\n${upgrade}`
        assert.strictEqual(yield* sendRaw(address, `${asked}\r\n${body}`), "HTTP/1.1 401 Unauthorized", label)
        assert.strictEqual(yield* sendRaw(address, `${asked}${withKey}\r\n${body}`), "HTTP/1.1 200 OK", label)
      }
      // One whose client keeps its side open, until the scope closes, holds nothing: the stop below is not held by it.
      yield* connectTo(address)

      const stopping = Date.now()
      yield* handle.kill({ killSignal: "SIGTERM" })
      // Ended by its signal, as a program the user stopped, well before the 20 s a held connection would make it wait.
      assert.strictEqual(yield* handle.exitCode, 130)
      assert.isBelow(Date.now() - stopping, 15_000)
      const after = yield* Effect.exit(Effect.tryPromise(() => fetch(`${url}/v1/health`)))
      assert.isTrue(after._tag === "Failure", "nothing listens once it has stopped")
      // It logged each request, a CONNECT's too, and nothing of the key, up to its last line.
      const written = yield* drained
      assert.include(written.stderr, "Sent HTTP response")
      assert.include(written.stderr, `"http.method":"CONNECT"`)
      assert.notInclude(written.stderr, key)
      assert.strictEqual(written.stdout, `${url}\n`)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("opens a state directory given with .. after a symbolic link once, its database, its key file and its private folder one folder", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const where = yield* places
      const folder = dirname(where.stateDirectory)
      // `link/..` is `outer` for the system, which follows the link to `outer/inner` first, and `folder` for
      // the path's text.
      yield* fileSystem.makeDirectory(join(folder, "outer", "inner"), { recursive: true })
      yield* fileSystem.symlink(join(folder, "outer", "inner"), join(folder, "link"))
      const given = `${join(folder, "link")}${sep}..${sep}state`
      const resolved = join(folder, "outer", "state")
      const { handle, url } = yield* serve({ ...where, stateDirectory: given })
      assert.includeMembers(yield* fileSystem.readDirectory(resolved), ["engine.db", KeyFile.fileName])
      assert.strictEqual((yield* fileSystem.stat(resolved)).mode & 0o777, 0o700)
      assert.isFalse(yield* fileSystem.exists(join(folder, "state")))
      const key = (yield* fileSystem.readFileString(join(resolved, KeyFile.fileName))).trim()
      assert.strictEqual((yield* get(url, "/v1/health", `Bearer ${key}`)).status, 200)
      yield* handle.kill({ killSignal: "SIGTERM" })
      assert.strictEqual(yield* handle.exitCode, 130)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("opens the state directory a config file named through a symbolic link and .. gives, relative to its folder, as the system reads it", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const where = yield* places
      const folder = dirname(where.configFile)
      // The file is in `outer/conf`, named as `link/../conf`: its `stateDirectory: state` is made absolute
      // against the folder as written, so the Engine is given a `..` after a link the user never wrote there.
      yield* fileSystem.makeDirectory(join(folder, "outer", "inner"), { recursive: true })
      yield* fileSystem.makeDirectory(join(folder, "outer", "conf"))
      yield* fileSystem.symlink(join(folder, "outer", "inner"), join(folder, "link"))
      const settings = yield* fileSystem.readFileString(where.configFile)
      yield* fileSystem.writeFileString(
        join(folder, "outer", "conf", "xrio.yaml"),
        `${settings}stateDirectory: state\n`
      )
      const configFile = `${join(folder, "link")}${sep}..${sep}conf${sep}xrio.yaml`
      const resolved = join(folder, "outer", "conf", "state")
      const { handle, url } = yield* serve({ ...where, stateDirectory: undefined, configFile })
      assert.includeMembers(yield* fileSystem.readDirectory(resolved), ["engine.db", KeyFile.fileName])
      assert.strictEqual((yield* fileSystem.stat(resolved)).mode & 0o777, 0o700)
      assert.isFalse(yield* fileSystem.exists(join(folder, "conf")))
      const key = (yield* fileSystem.readFileString(join(resolved, KeyFile.fileName))).trim()
      assert.strictEqual((yield* get(url, "/v1/health", `Bearer ${key}`)).status, 200)
      yield* handle.kill({ killSignal: "SIGTERM" })
      assert.strictEqual(yield* handle.exitCode, 130)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("sends each request that carries no trace context as a trace of its own while it runs, under no span of the Engine's life", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const collector = yield* makeCollector()
      const where = yield* places
      const { handle, url } = yield* serve(where, ["--otlp-endpoint", collector.endpoint])
      const key = (yield* fileSystem.readFileString(join(where.stateDirectory, KeyFile.fileName))).trim()
      for (const _ of [1, 2]) assert.strictEqual((yield* get(url, "/v1/health", `Bearer ${key}`)).status, 200)
      // Both requests' spans reach the collector while the Engine still runs, each the root of its own trace.
      const requests = yield* Effect.sync(() =>
        exportedSpans(collector.received).filter((span) => span.kind === serverKind)
      ).pipe(
        Effect.repeat({ until: (spans) => spans.length >= 2, schedule: Schedule.spaced("250 millis") }),
        Effect.timeoutOrElse({
          duration: Duration.seconds(30),
          orElse: () => Effect.die("the requests' spans were not sent while the Engine ran")
        })
      )
      assert.strictEqual(new Set(requests.map((span) => span.traceId)).size, requests.length)
      for (const span of requests) assert.isTrue(span.parentSpanId === undefined || span.parentSpanId === "")
      yield* handle.kill({ killSignal: "SIGTERM" })
      assert.strictEqual(yield* handle.exitCode, 130)
      // A span of the Engine's life would be sent as it stops, with what is left: there is none.
      assert.notInclude(exportedSpans(collector.received).map((span) => span.name), "xrio.serve")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("takes a server's key from XRIO_API_KEY beside the key file's, and writes neither", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const where = yield* places
      const serverKey = Redacted.value(makeEngineKey())
      const { drained, handle, url } = yield* serve(where, [], { variables: { XRIO_API_KEY: serverKey } })
      const key = (yield* fileSystem.readFileString(join(where.stateDirectory, KeyFile.fileName))).trim()
      assert.strictEqual((yield* get(url, "/v1/health", `Bearer ${serverKey}`)).status, 200)
      assert.strictEqual((yield* get(url, "/v1/health", `Bearer ${key}`)).status, 200)
      const other = yield* get(url, "/v1/health", `Bearer ${otherKey(serverKey)}`)
      assert.strictEqual(other.status, 401)
      yield* handle.kill({ killSignal: "SIGTERM" })
      const written = yield* drained
      for (const given of [serverKey, key]) {
        assert.notInclude(`${written.stdout}${written.stderr}${JSON.stringify(other.body)}`, given)
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("with --no-authentication, serves a request with no key on loopback, refuses a page's, and warns", () =>
    Effect.gen(function*() {
      const where = yield* places
      const { drained, handle, url } = yield* serve(where, ["--no-authentication"])
      assert.strictEqual((yield* get(url, "/v1/health")).status, 200)
      const page = yield* Effect.promise(async () => {
        const response = await fetch(`${url}/v1/health`, { headers: { origin: "https://page.example" } })
        return { status: response.status, body: await response.json() }
      })
      assert.strictEqual(page.status, 400)
      assert.strictEqual(Schema.decodeUnknownSync(ErrorBody)(page.body).error.type, "invalid_request")
      const address = new URL(url)
      assert.strictEqual(
        yield* sendRaw(address, "GET /v1/health HTTP/1.1\r\nHost: rebound.example\r\n\r\n"),
        "HTTP/1.1 400 Bad Request"
      )
      yield* handle.kill({ killSignal: "SIGTERM" })
      const written = yield* drained
      assert.include(written.stderr, "The Engine serves requests without its key on 127.0.0.1")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // Off loopback only inside a container, on Docker's bridge network, as CI's runners are; skipped on any host.
  it.live.skipIf(!inContainer)(
    "listens off loopback with a server's key, from the container's own address, and warns of plain HTTP",
    () =>
      Effect.gen(function*() {
        const where = yield* places
        const serverKey = Redacted.value(makeEngineKey())
        const { drained, handle, url } = yield* serve(where, ["--host", "0.0.0.0"], {
          variables: { XRIO_API_KEY: serverKey }
        })
        const port = new URL(url).port
        const own = ownAddress()
        assert.isDefined(own, "the container's own address")
        assert.strictEqual((yield* get(`http://${own}:${port}`, "/v1/health", `Bearer ${serverKey}`)).status, 200)
        assert.strictEqual((yield* get(`http://${own}:${port}`, "/v1/health")).status, 401)
        yield* handle.kill({ killSignal: "SIGTERM" })
        const written = yield* drained
        assert.include(written.stderr, "over plain HTTP")
        assert.notInclude(`${written.stdout}${written.stderr}`, serverKey)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.live("listens on another loopback address and the port it is given", () =>
    Effect.gen(function*() {
      const port = yield* freePort("::1")
      const { url } = yield* serve(yield* places, ["--host", "::1", "--port", String(port)])
      assert.strictEqual(url, `http://[::1]:${port}`)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("runs the jobs waiting in its state directory", () =>
    Effect.gen(function*() {
      const where = yield* places
      // An Engine of the test's own on the same state directory, which runs no
      // job, puts a Batch in the queue and reads it.
      const { pages, visits } = yield* Effect.gen(function*() {
        const site = yield* ArticleSite
        const batcher = yield* Batcher.Batcher
        const urls = [site.url("127.0.0.1", "/article/first"), site.url("127.0.0.1", "/article/last")]
        const batch = yield* batcher.submit(
          new BatchRequest({ urls: Schema.decodeUnknownSync(Schema.NonEmptyArray(HttpUrl))(urls) })
        )
        assert.strictEqual((yield* batcher.get(batch)).status, "running")
        yield* serve(where, ["--allow", "127.0.0.1", "--echo-endpoint", site.url("127.0.0.1", "/trace")])
        const ended = yield* batcher.get(batch).pipe(
          Effect.repeat({ until: (found) => found.status !== "running", schedule: Schedule.spaced("250 millis") }),
          Effect.timeoutOrElse({ duration: Duration.seconds(90), orElse: () => Effect.die("the Batch never ended") })
        )
        assert.strictEqual(ended.status, "completed")
        return {
          pages: (yield* batcher.pages(batch)).pages.map((page) => page.status),
          visits: site.visits.map((visit) => visit.path)
        }
      }).pipe(Effect.provide(engineLayer({ concurrency: 0, contentWorkers: 0, stateDirectory: where.stateDirectory })))
      assert.deepStrictEqual(pages, ["succeeded", "succeeded"])
      assert.sameMembers(visits, ["/article/first", "/article/last"])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})
