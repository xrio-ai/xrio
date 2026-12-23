// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Content } from "@xrio-ai/content"
import { Engine, Guard, LocationDatabase, Relay, SessionPool, Storage, Telemetry } from "@xrio-ai/engine"
import { exportedAt, makeCollector } from "@xrio-ai/engine/test/Collector"
import { maxMindDb, temporaryFile } from "@xrio-ai/engine/test/MaxMindDb"
import { findNewer, refusal as newerRefusal } from "@xrio-ai/engine/test/NewerEngine"
import { newStateDirectory } from "@xrio-ai/engine/test/Paths"
import {
  type Answer,
  echoing,
  makeStandInBrowser,
  Refusal,
  type StandInBrowser
} from "@xrio-ai/engine/test/StandInBrowser"
import {
  Context,
  Deferred,
  Effect,
  Layer,
  Logger,
  type LogLevel,
  Queue,
  Redacted,
  References,
  Schedule,
  Schema
} from "effect"
import type { Socket as NodeSocket } from "node:net"
import { Writable } from "node:stream"
import { ErrorBody, toErrorBody } from "xrio-contract"
import * as CdpEndpoint from "../src/CdpEndpoint.ts"
import { cdpClient } from "./CdpClient.ts"
import { type Answer as RawAnswer, answerTo, answerToEnd, connection, connectRequest, exchange } from "./RawHttp.ts"

const key = "q7Vh0cX2mB9sLr4tYw1nE8aKp5zJ3uGdF6iOxCeT0Hb"
// Another key of the same form.
const otherKey = "q7Vh0cX2mB9sLr4tYw1nE8aKp5zJ3uGdF6iOxCeT0Hc"

/** The error type of an answer's body, in the contract's error shape. */
const errorOf = (body: string) => Schema.decodeUnknownSync(Schema.fromJsonString(ErrorBody))(body).error

/**
 * Answers `Target.attachToBrowserTarget` as Chrome does, reporting the
 * browser target's channel attached on the browser's own before it answers
 * with it, and `Target.getTargets` with the browser's targets, none of the
 * stand-in's pages; and the IP echo endpoint's page as it reads `ip=1.1.1.1`.
 */
const answering: Answer = (command, browser) =>
  command.method === "Target.attachToBrowserTarget"
    ? Effect.as(
      browser.emit(undefined, "Target.attachedToTarget", {
        sessionId: "B",
        targetInfo: {
          targetId: "browser",
          type: "browser",
          title: "",
          url: "",
          attached: true,
          canAccessOpener: false
        },
        waitingForDebugger: false
      }),
      { sessionId: "B" }
    )
    : command.method === "Target.getTargets"
    ? Effect.succeed({ targetInfos: [] })
    : echoing("ip=1.1.1.1")(command, browser)

/**
 * The endpoint, on a port the system picks, with the Engine's Session Pool
 * on a stand-in browser behind it, which makes BrowserContexts and answers
 * as Chrome does, or as `answer` says, but reaches no network; until the
 * test's scope closes. Gives the lines it logs, as JSON, in `logged`: those
 * of `level` and above, the default level, Info, unless given. With
 * `telemetry`, its spans and the same lines go to that collector too, as the
 * scope closes, the test's logger beside the telemetry's. With `outdated`,
 * the Engine's `Engine.Outdated` is that Layer's.
 */
const endpointWith = (
  answer: Answer,
  options: {
    readonly telemetry?: Layer.Layer<never>
    readonly level?: LogLevel.LogLevel
    readonly outdated?: Layer.Layer<never>
  } = {}
) =>
  Effect.gen(function*() {
    const browser = yield* makeStandInBrowser(answer)
    const services = yield* Layer.build(
      Layer.mergeAll(
        Relay.layer().pipe(Layer.provide(Guard.layer({ allow: [] }))),
        LocationDatabase.layer(yield* temporaryFile(maxMindDb([]))),
        Content.layer
      )
    )
    const pool = yield* SessionPool.make({
      browser: { executablePath: "/nonexistent/stand-in", screen: { width: 1, height: 1 }, environment: {} },
      launch: browser.launch,
      echoEndpoint: "https://1.1.1.1/cdn-cgi/trace",
      // Every Session checks its Exit IP, in a BrowserContext the tests count beside the Session's own.
      directExitIpMaxAgeMs: 0,
      // Never checked while a test runs, so that the stand-in's health is no part of it.
      browserLimits: { checkIntervalMs: 3_600_000 }
    }).pipe(Effect.provide(services))
    const logged: Array<string> = []
    const kept = Logger.map(Logger.formatJson, (line) => void logged.push(line))
    const loggers = options.telemetry === undefined
      ? Logger.layer([kept])
      : Layer.provideMerge(Logger.layer([kept], { mergeWithExisting: true }), options.telemetry)
    const built = yield* Layer.build(
      CdpEndpoint.layer({ port: 0, key: Redacted.make(key) }).pipe(
        Layer.provide(Layer.succeed(SessionPool.SessionPool, pool)),
        Layer.provide(loggers),
        Layer.provide(
          options.level === undefined ? Layer.empty : Layer.succeed(References.MinimumLogLevel, options.level)
        ),
        Layer.provide(options.outdated ?? Layer.empty)
      )
    )
    const { url } = Context.get(built, CdpEndpoint.CdpEndpoint)
    const port = Number(new URL(url).port)
    return { browser, url, port, logged }
  })

const endpoint = endpointWith(answering)

/** The first line of `logged` that `matches`, once one does, as the endpoint logs an answer after sending it. */
const loggedLine = (logged: ReadonlyArray<string>, matches: (line: string) => boolean) =>
  Effect.suspend(() => {
    const line = logged.find(matches)
    return line === undefined ? Effect.fail("not logged yet") : Effect.succeed(line)
  }).pipe(Effect.retry({ schedule: Schedule.spaced("20 millis"), times: 250 }))

/** Done once `done` says so, which is asked every 20 milliseconds for 30 seconds at most. */
const until = (done: () => boolean) =>
  Effect.suspend(() => done() ? Effect.void : Effect.fail("not yet")).pipe(
    Effect.retry({ schedule: Schedule.spaced("20 millis"), times: 1500 })
  )

/** The BrowserContexts the stand-in made so far: each Session's, and its exit's check's before it. */
const browserContextsMade = (browser: StandInBrowser) =>
  browser.received().filter((command) => command.method === "Target.createBrowserContext").length

/**
 * The BrowserContexts the stand-in has made and not disposed of: a Session's
 * alone, once its exit's check has disposed of its own.
 */
const browserContextsOpen = (browser: StandInBrowser) => {
  const disposed = new Set(
    browser.received()
      .filter((command) => command.method === "Target.disposeBrowserContext")
      .map((command) => command.params["browserContextId"])
  )
  return browser.browserContexts().filter((browserContextId) => !disposed.has(browserContextId))
}

/**
 * `text` as a client's WebSocket frame: final, of text, or of the `opcode`
 * given, as 0x9 for a ping, and masked, as RFC 6455 has a client send one.
 */
const maskedFrame = (text: string, opcode = 0x1) => {
  const payload = Buffer.from(text)
  const mask = Buffer.from([0x5a, 0x1b, 0x2c, 0x7d])
  assert.isAtMost(payload.length, 125, "a frame of the test's is of 125 bytes at most")
  return Buffer.concat([
    Buffer.from([0x80 | opcode, 0x80 | payload.length]),
    mask,
    Buffer.from(payload.map((byte, index) => byte ^ (mask[index % 4] ?? 0)))
  ])
}

/**
 * Reads on `socket` the frames a server writes, unmasked, as they come, and
 * gives, as they grow: the payload's length of each text frame read whole,
 * in order, `whole`; and the opcode of each frame read whole, a control
 * frame's as a pong's among them, `opcodes`. Once `pauseAfter` text frames
 * are read whole, the socket is paused, at that frame's end, as a client that
 * stops reading there; and `begun` is called as each text frame's header is
 * read, with how many have begun.
 */
const framesRead = (socket: NodeSocket, pauseAfter: number, begun: (count: number) => void = () => {}) => {
  const whole: Array<number> = []
  const opcodes: Array<number> = []
  let texts = 0
  let header = Buffer.alloc(0)
  // What is left to read of the payload of the frame being read, or -1 while its header is read.
  let left = -1
  let length = 0
  let opcode = 0
  socket.on("data", (chunk: Buffer) => {
    let at = 0
    // The rest of the chunk is read too, a frame's start among it: a pause stops only the chunks after it.
    while (at < chunk.length) {
      if (left < 0) {
        header = Buffer.concat([header, chunk.subarray(at, at + 1)])
        at++
        const short = header.length < 2 ? -1 : (header[1] ?? 0) & 0x7f
        const size = short === 127 ? 10 : short === 126 ? 4 : 2
        if (short >= 0 && header.length === size) {
          length = short === 127 ? Number(header.readBigUInt64BE(2)) : short === 126 ? header.readUInt16BE(2) : short
          left = length
          opcode = (header[0] ?? 0) & 0x0f
          if (opcode === 0x1) begun(++texts)
          header = Buffer.alloc(0)
        }
      } else {
        const taken = Math.min(left, chunk.length - at)
        at += taken
        left -= taken
      }
      if (left === 0) {
        left = -1
        opcodes.push(opcode)
        if (opcode === 0x1) {
          whole.push(length)
          if (whole.length === pauseAfter) socket.pause()
        }
      }
    }
  })
  return { whole, opcodes }
}

/** A request for a WebSocket at `target`, with `headers`, written whole. */
const upgradeRequest = (
  target: string,
  headers: string,
  handshake = "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n"
) => `GET ${target} HTTP/1.1\r\n${headers}Connection: Upgrade\r\nUpgrade: websocket\r\n${handshake}\r\n`

/** All of an answer as read, its status line, its headers and its body: whatever of a request it could quote. */
const answerText = (answer: RawAnswer) => [answer.statusLine, ...answer.headers, answer.body].join("\r\n")

/** A request for `target` with `headers`, both ways the endpoint is asked: as a WebSocket's, and as a plain GET. */
const bothWays = (target: string, headers: string) => [
  upgradeRequest(target, headers),
  `GET ${target} HTTP/1.1\r\n${headers}\r\n`
]

layer(NodeServices.layer, { excludeTestServices: true })("CdpEndpoint.layer", (it) => {
  it.effect("listens on 127.0.0.1 alone, at the port the system picked, and serves a client with the key", () =>
    Effect.gen(function*() {
      const { url } = yield* endpoint
      assert.match(url, /^ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser$/)
      const cdp = yield* cdpClient(url, key)
      const answer = JSON.parse(yield* cdp.call(1, "Browser.getVersion"))
      assert.strictEqual(answer.id, 1)
      assert.strictEqual(answer.result.product, "HeadlessChrome/156.0.0.0")
    }).pipe(Effect.scoped))

  it.effect(
    "closes a client's connection, and answers engine_outdated, once the Engine finds its database at a newer release's version",
    () =>
      Effect.gen(function*() {
        // Not made yet, so that Storage makes it private; on Windows a folder that was there is used only where it is
        // private already.
        const directory = yield* newStateDirectory
        const storage = yield* Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
        const { url, port } = yield* endpointWith(answering, {
          outdated: Engine.outdatedLayer.pipe(Layer.provide(Layer.succeed(Storage.Storage, storage)))
        })
        // A client connected before, which the endpoint serves, its Session started.
        const connected = yield* cdpClient(url, key)
        yield* findNewer(directory, storage)
        // That client's connection is closed, saying why, and a new one is refused.
        const closed = yield* connected.closedWith.pipe(Effect.timeout("5 seconds"))
        assert.strictEqual(closed.code, 1011)
        assert.match(closed.reason, /^engine_outdated: this Engine is older than its state directory's database/)
        const answer = yield* answerTo(
          "127.0.0.1",
          port,
          upgradeRequest(CdpEndpoint.path, `Host: 127.0.0.1:${port}\r\nAuthorization: Bearer ${key}\r\n`)
        )
        assert.strictEqual(answer.statusLine, "HTTP/1.1 503 Service Unavailable")
        const { requestId: _, ...error } = errorOf(answer.body)
        assert.deepStrictEqual(error, toErrorBody(Engine.outdatedOf(newerRefusal)).error)
        // And a CONNECT the endpoint lets in, which it answers apart from its routes.
        const connectAnswer = yield* answerToEnd(
          "127.0.0.1",
          port,
          connectRequest(`Bearer ${key}`, `Host: 127.0.0.1:${port}\r\n`)
        )
        assert.match(connectAnswer, /^HTTP\/1\.1 503 Service Unavailable\r\n/)
        assert.include(connectAnswer, "\"type\":\"engine_outdated\"")
        // The REST API's three requests to stop the Engine, which this listener does not serve, are spared nowhere here.
        for (const path of ["/v1/engine/proof", "/v1/engine/challenge", "/v1/engine/stop"]) {
          const stopping = yield* answerTo(
            "127.0.0.1",
            port,
            `POST ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${key}\r\nContent-Length: 0\r\n\r\n`
          )
          assert.strictEqual(stopping.statusLine, "HTTP/1.1 503 Service Unavailable", path)
          assert.strictEqual(errorOf(stopping.body).type, "engine_outdated", path)
        }
      }).pipe(Effect.scoped),
    30_000
  )

  it.effect("refuses a request without the key, or with another, before anything starts", () =>
    Effect.gen(function*() {
      const { browser, port, url } = yield* endpoint
      const before = browserContextsMade(browser)
      for (const authorization of ["", `Authorization: Bearer ${otherKey}\r\n`, `Authorization: Basic ${key}\r\n`]) {
        const answer = yield* answerTo(
          "127.0.0.1",
          port,
          upgradeRequest(CdpEndpoint.path, `Host: 127.0.0.1:${port}\r\n${authorization}`)
        )
        assert.strictEqual(answer.statusLine, "HTTP/1.1 401 Unauthorized", authorization)
        assert.strictEqual(errorOf(answer.body).type, "unauthorized")
        // As JSON with its charset, as every JSON answer the Engine sends its clients.
        assert.include(
          answer.headers.map((line) => line.toLowerCase()),
          "content-type: application/json; charset=utf-8",
          authorization
        )
      }
      assert.strictEqual(yield* Effect.flip(cdpClient(url, otherKey)), "The endpoint refused the WebSocket")
      assert.strictEqual(browserContextsMade(browser), before)
    }).pipe(Effect.scoped))

  it.effect("refuses a request with an Origin, as a web page's WebSocket carries, before its key is read", () =>
    Effect.gen(function*() {
      const { browser, port } = yield* endpoint
      const before = browserContextsMade(browser)
      for (
        const origin of [
          `http://127.0.0.1:${port}`,
          `http://localhost:${port}`,
          "https://example.com",
          "null",
          "chrome-extension://abc"
        ]
      ) {
        for (const authorization of ["", `Authorization: Bearer ${key}\r\n`]) {
          const answer = yield* answerTo(
            "127.0.0.1",
            port,
            upgradeRequest(CdpEndpoint.path, `Host: 127.0.0.1:${port}\r\nOrigin: ${origin}\r\n${authorization}`)
          )
          assert.strictEqual(answer.statusLine, "HTTP/1.1 400 Bad Request", origin)
          assert.include(errorOf(answer.body).message, "Origin", origin)
        }
      }
      assert.strictEqual(browserContextsMade(browser), before)
    }).pipe(Effect.scoped))

  it.effect("refuses a Host that does not name it, as a page that rebinds its name to this machine sends", () =>
    Effect.gen(function*() {
      const { browser, port } = yield* endpoint
      const before = browserContextsMade(browser)
      for (
        const host of [
          `Host: attacker.example:${port}\r\n`,
          `Host: 127.0.0.1:${port + 1}\r\n`,
          `Host: [::1]:${port}\r\n`,
          `Host: 127.0.0.1\r\n`,
          "",
          // Two, of which Node keeps the first alone: another name after its own, or its own twice.
          `Host: 127.0.0.1:${port}\r\nHost: attacker.example:${port}\r\n`,
          `Host: 127.0.0.1:${port}\r\nHost: 127.0.0.1:${port}\r\n`
        ]
      ) {
        const answer = yield* answerTo(
          "127.0.0.1",
          port,
          upgradeRequest(CdpEndpoint.path, `${host}Authorization: Bearer ${key}\r\n`)
        )
        assert.strictEqual(answer.statusLine, "HTTP/1.1 400 Bad Request", host)
        assert.include(errorOf(answer.body).message, `127.0.0.1:${port} or localhost:${port}`, host)
      }
      // A plain GET of HTTP/1.1 with no Host, which Node's own refusal, turned off on the Engine's listeners, would
      // have answered with an empty 400: the endpoint answers it in its own shape.
      const plain = yield* answerTo(
        "127.0.0.1",
        port,
        `GET ${CdpEndpoint.path} HTTP/1.1\r\nAuthorization: Bearer ${key}\r\n\r\n`
      )
      assert.strictEqual(plain.statusLine, "HTTP/1.1 400 Bad Request")
      assert.include(errorOf(plain.body).message, `127.0.0.1:${port} or localhost:${port}`)
      assert.strictEqual(browserContextsMade(browser), before)
      // Its own names, in any case.
      for (const name of [`localhost:${port}`, `LOCALHOST:${port}`, `127.0.0.1:${port}`]) {
        const answer = yield* answerTo(
          "127.0.0.1",
          port,
          upgradeRequest(CdpEndpoint.path, `Host: ${name}\r\nAuthorization: Bearer ${key}\r\n`)
        )
        assert.strictEqual(answer.statusLine, "HTTP/1.1 101 Switching Protocols", name)
      }
    }).pipe(Effect.scoped))

  it.effect("quotes nothing of a request's Origin, Host or authority back, refused or served, in its status line, headers or body", () =>
    Effect.gen(function*() {
      const { port } = yield* endpoint
      const own = `Host: 127.0.0.1:${port}\r\n`
      // Every value a page or a rebound name could send holds this, which no answer may hold.
      const hostile = "h0st1le"
      const origins = [
        `https://${hostile}-origin.example`,
        `http://${hostile}-origin.example:${port}`,
        `chrome-extension://${hostile}-extension`
      ]
      const hosts = [
        `${hostile}-host.example:${port}`,
        `${hostile}-host.example`,
        `127.0.0.1.${hostile}-host.example:${port}`
      ]
      // The endpoint's own path in absolute form, by an authority not its own.
      const absolute = `http://${hostile}-authority.example:${port}${CdpEndpoint.path}`
      for (const authorization of ["", `Authorization: Bearer ${key}\r\n`]) {
        const asked: Array<string> = []
        for (const origin of origins) {
          const headers = `${own}Origin: ${origin}\r\n${authorization}`
          asked.push(...bothWays(CdpEndpoint.path, headers), connectRequest(undefined, headers))
        }
        for (const host of hosts) {
          const headers = `Host: ${host}\r\n${authorization}`
          asked.push(...bothWays(CdpEndpoint.path, headers), ...bothWays(absolute, headers))
          asked.push(connectRequest(undefined, headers))
        }
        // Its own Host, but a target by another authority: in absolute form, refused for its form, and a CONNECT's.
        asked.push(...bothWays(absolute, `${own}${authorization}`))
        asked.push(connectRequest(undefined, `${own}${authorization}`, `${hostile}-authority.example:443`))
        for (const request of asked) {
          // All of each answer: a CONNECT's read to the connection's end, which the endpoint closes after it, and
          // any other's by its length.
          const answer = request.startsWith("CONNECT ")
            ? yield* Effect.scoped(answerToEnd("127.0.0.1", port, request))
            : answerText(yield* Effect.scoped(answerTo("127.0.0.1", port, request)))
          assert.match(answer, /^HTTP\/1\.1 (400 Bad Request|401 Unauthorized|404 Not Found)\r\n/, request)
          assert.notInclude(answer, hostile, request)
        }
      }
      // A WebSocket it serves, by its own name written in capitals, which its answer does not quote either.
      const served = yield* Effect.scoped(
        answerTo(
          "127.0.0.1",
          port,
          upgradeRequest(CdpEndpoint.path, `Host: LOCALHOST:${port}\r\nAuthorization: Bearer ${key}\r\n`)
        )
      )
      assert.strictEqual(served.statusLine, "HTTP/1.1 101 Switching Protocols")
      // Nor as the endpoint reads it, lowercased.
      assert.notInclude(answerText(served).toLowerCase(), "localhost")
    }).pipe(Effect.scoped))

  it.effect("refuses a query, which no browser flag, Persona or Proxy Source is chosen by, and starts no Session", () =>
    Effect.gen(function*() {
      const { browser, port } = yield* endpoint
      const before = browserContextsMade(browser)
      for (
        const query of [
          "?flags=--remote-debugging-port=9222",
          "?--remote-debugging-address=0.0.0.0",
          "?persona=windows&os=linux",
          "?proxy=http://attacker.example:8080",
          "?seed=../../state",
          "?"
        ]
      ) {
        const answer = yield* answerTo(
          "127.0.0.1",
          port,
          upgradeRequest(`${CdpEndpoint.path}${query}`, `Host: 127.0.0.1:${port}\r\nAuthorization: Bearer ${key}\r\n`)
        )
        assert.strictEqual(answer.statusLine, "HTTP/1.1 400 Bad Request", query)
        assert.include(errorOf(answer.body).message, "takes no query", query)
      }
      assert.strictEqual(browserContextsMade(browser), before)
    }).pipe(Effect.scoped))

  it.effect("answers a HEAD of its path as a path it does not serve, one asking for a WebSocket too", () =>
    Effect.gen(function*() {
      const { browser, port } = yield* endpoint
      const before = browserContextsMade(browser)
      // The router would look a HEAD up as the GET of its path, were no route of every method to match it first.
      for (const asks of ["", "Connection: Upgrade\r\nUpgrade: websocket\r\n"]) {
        const socket = yield* connection("127.0.0.1", port)
        const read = yield* exchange(
          socket,
          `HEAD ${CdpEndpoint.path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${key}\r\n${asks}`
            + "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
          (bytes) => bytes.includes("\r\n\r\n")
        )
        assert.match(read.toString("latin1"), /^HTTP\/1\.1 404 Not Found\r\n/, asks)
      }
      assert.strictEqual(browserContextsMade(browser), before)
    }).pipe(Effect.scoped))

  it.effect("serves no discovery, nothing but its WebSocket at its path, and answers a CONNECT as no proxy", () =>
    Effect.gen(function*() {
      const { port } = yield* endpoint
      const headers = `Host: 127.0.0.1:${port}\r\nAuthorization: Bearer ${key}\r\n`
      const targets = [
        "/json/version",
        "/json/version/",
        "/json/list",
        "/json",
        "/devtools/page/P1",
        "/",
        "/json?k=v4lu3",
        // A path the router would read only up to its `;`, and spellings the router would decode to the endpoint's.
        "/devtools/browser;token=s3cr3t",
        "/devtools/%62rowser",
        "/%64evtools/browser",
        "/devtools/browser#t0k3n"
      ]
      for (const target of targets) {
        const answer = yield* answerTo("127.0.0.1", port, `GET ${target} HTTP/1.1\r\n${headers}\r\n`)
        assert.strictEqual(answer.statusLine, "HTTP/1.1 404 Not Found", target)
        assert.strictEqual(errorOf(answer.body).type, "not_found", target)
        // The same for every target, so that nothing of one is quoted back.
        assert.strictEqual(
          errorOf(answer.body).message,
          `The raw CDP endpoint serves nothing but ${CdpEndpoint.path}, as a WebSocket`,
          target
        )
      }
      const plain = yield* answerTo("127.0.0.1", port, `GET ${CdpEndpoint.path} HTTP/1.1\r\n${headers}\r\n`)
      assert.strictEqual(plain.statusLine, "HTTP/1.1 400 Bad Request")
      assert.include(errorOf(plain.body).message, "as a WebSocket alone")
      const connect = yield* answerToEnd(
        "127.0.0.1",
        port,
        connectRequest(`Bearer ${key}`, `Host: 127.0.0.1:${port}\r\n`)
      )
      assert.match(connect, /^HTTP\/1\.1 404 Not Found/)
      // Each answer has a request id of its own.
      const ids = new Set<string | undefined>()
      for (let sent = 0; sent < 2; sent++) {
        const answer = yield* answerTo("127.0.0.1", port, `GET /json/version HTTP/1.1\r\n${headers}\r\n`)
        ids.add(errorOf(answer.body).requestId)
      }
      assert.strictEqual(ids.size, 2)
      assert.isFalse(ids.has(undefined))
    }).pipe(Effect.scoped))

  it.effect("starts no Session for a spelling of its path that only decodes to it", () =>
    Effect.gen(function*() {
      const { browser, port } = yield* endpoint
      const before = browserContextsMade(browser)
      for (const target of ["/devtools/%62rowser", "/%64evtools/%62rowser", "/devtools/browser#t0k3n"]) {
        const answer = yield* answerTo(
          "127.0.0.1",
          port,
          upgradeRequest(target, `Host: 127.0.0.1:${port}\r\nAuthorization: Bearer ${key}\r\n`)
        )
        assert.strictEqual(answer.statusLine, "HTTP/1.1 404 Not Found", target)
      }
      assert.strictEqual(browserContextsMade(browser), before)
    }).pipe(Effect.scoped))

  it.effect("refuses a path whose percent-encoding does not decode, for the key first, and starts no Session", () =>
    Effect.gen(function*() {
      const { browser, port } = yield* endpoint
      const before = browserContextsMade(browser)
      const own = `Host: 127.0.0.1:${port}\r\n`
      for (const target of ["/devtools/browser%", "/devtools/%zz", "/devtools/browser%FF", "/%E0%A4%A"]) {
        for (const request of bothWays(target, `${own}Authorization: Bearer ${key}\r\n`)) {
          const answer = yield* answerTo("127.0.0.1", port, request)
          assert.strictEqual(answer.statusLine, "HTTP/1.1 400 Bad Request", request)
          assert.strictEqual(errorOf(answer.body).type, "invalid_request", request)
          assert.strictEqual(
            errorOf(answer.body).message,
            "The request's path is not percent-encoded as URLs are",
            request
          )
        }
        for (
          const request of [
            ...bothWays(target, own),
            ...bothWays(target, `${own}Authorization: Bearer ${otherKey}\r\n`)
          ]
        ) {
          const answer = yield* answerTo("127.0.0.1", port, request)
          assert.strictEqual(answer.statusLine, "HTTP/1.1 401 Unauthorized", request)
          assert.strictEqual(errorOf(answer.body).type, "unauthorized", request)
        }
      }
      assert.strictEqual(browserContextsMade(browser), before)
    }).pipe(Effect.scoped))

  it.effect("checks a request whose Expect it does not meet as it checks any other, never with Node's bare 417", () =>
    Effect.gen(function*() {
      const { browser, port } = yield* endpoint
      const before = browserContextsMade(browser)
      const own = `Host: 127.0.0.1:${port}\r\n`
      const expect = "Expect: example\r\n"
      // As a WebSocket's request and as a plain GET. Node would answer the GET with its own 417 were it not handed
      // on; it takes a WebSocket's request for an upgrade before it reads its Expect, so the WebSocket half shows that
      // an Expect changes none of the endpoint's checks. No WebSocket's request with the key at its path is sent,
      // since it would be served.
      const asked = (target: string, headers: string) => bothWays(target, `${headers}${expect}`)
      for (
        const [headers, status, refusal] of [
          [own, "HTTP/1.1 401 Unauthorized", "unauthorized"],
          [`${own}Authorization: Bearer ${otherKey}\r\n`, "HTTP/1.1 401 Unauthorized", "unauthorized"],
          [
            `${own}Origin: https://example.com\r\nAuthorization: Bearer ${key}\r\n`,
            "HTTP/1.1 400 Bad Request",
            "Origin"
          ],
          [
            `Host: example.test:${port}\r\nAuthorization: Bearer ${key}\r\n`,
            "HTTP/1.1 400 Bad Request",
            `127.0.0.1:${port} or localhost:${port}`
          ]
        ] as const
      ) {
        for (const request of asked(CdpEndpoint.path, headers)) {
          const answer = yield* answerTo("127.0.0.1", port, request)
          assert.strictEqual(answer.statusLine, status, request)
          const error = errorOf(answer.body)
          assert.include(`${error.type} ${error.message}`, refusal, request)
        }
      }
      // With the key, each is answered by its route, as without the Expect.
      const withKey = `${own}Authorization: Bearer ${key}\r\n`
      const plain = yield* answerTo("127.0.0.1", port, `GET ${CdpEndpoint.path} HTTP/1.1\r\n${withKey}${expect}\r\n`)
      assert.strictEqual(plain.statusLine, "HTTP/1.1 400 Bad Request")
      assert.include(errorOf(plain.body).message, "as a WebSocket alone")
      for (const request of asked("/json/version", withKey)) {
        const answer = yield* answerTo("127.0.0.1", port, request)
        assert.strictEqual(answer.statusLine, "HTTP/1.1 404 Not Found", request)
        assert.strictEqual(errorOf(answer.body).type, "not_found", request)
      }
      assert.strictEqual(browserContextsMade(browser), before)
    }).pipe(Effect.scoped))

  it.effect("refuses a CONNECT with an Origin, or by a name not its own, before its key is read", () =>
    Effect.gen(function*() {
      const { port } = yield* endpoint
      for (
        const [headers, refusal] of [
          [`Host: 127.0.0.1:${port}\r\nOrigin: https://example.com\r\n`, "Origin"],
          ["Host: example.test:443\r\n", `127.0.0.1:${port} or localhost:${port}`],
          [`Host: 127.0.0.1:${port + 1}\r\n`, `127.0.0.1:${port} or localhost:${port}`],
          [`Host: 127.0.0.1:${port}\r\nHost: example.test:443\r\n`, `127.0.0.1:${port} or localhost:${port}`]
        ] as const
      ) {
        for (const authorization of [undefined, `Bearer ${key}`]) {
          const answer = yield* answerToEnd("127.0.0.1", port, connectRequest(authorization, headers))
          assert.match(answer, /^HTTP\/1\.1 400 Bad Request/, headers)
          assert.notInclude(answer.toLowerCase(), "www-authenticate", headers)
          assert.include(errorOf(answer.slice(answer.indexOf("\r\n\r\n") + 4)).message, refusal, headers)
        }
      }
    }).pipe(Effect.scoped))

  it.effect("starts no Session for a WebSocket's handshake the WebSocket library would refuse, or one offering a subprotocol", () =>
    Effect.gen(function*() {
      const { browser, port } = yield* endpoint
      const before = browserContextsMade(browser)
      for (
        const [handshake, lacks] of [
          ["Sec-WebSocket-Version: 13\r\n", "Sec-WebSocket-Key"],
          ["Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: short==\r\n", "Sec-WebSocket-Key"],
          ["Sec-WebSocket-Version: 12\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n", "Sec-WebSocket-Version"],
          [
            "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Protocol: x\r\n",
            // The endpoint's own rule: the library would answer with the subprotocol offered.
            "speaks no WebSocket subprotocol"
          ]
        ] as const
      ) {
        const answer = yield* answerTo(
          "127.0.0.1",
          port,
          upgradeRequest(CdpEndpoint.path, `Host: 127.0.0.1:${port}\r\nAuthorization: Bearer ${key}\r\n`, handshake)
        )
        assert.strictEqual(answer.statusLine, "HTTP/1.1 400 Bad Request", lacks)
        assert.include(errorOf(answer.body).message, lacks)
      }
      assert.strictEqual(browserContextsMade(browser), before)
    }).pipe(Effect.scoped))

  // The fragments paths are made of: those that would reach another folder, or another id, if a path were read as
  // one, and the endpoint's own path's.
  const Fragment = Schema.Union([
    Schema.Literals([
      "/",
      "..",
      "%2e%2e",
      "%2E%2E",
      "\\",
      "%5c",
      "%00",
      "%2f",
      "%62",
      "%64",
      ".",
      "devtools",
      "browser",
      "page",
      "json"
    ]),
    Schema.String.check(Schema.isPattern(/^[A-Za-z0-9._~-]*$/))
  ])
  const Path = Schema.Array(Fragment).check(Schema.isMinLength(1), Schema.isMaxLength(6))

  it.effect.prop(
    "takes no path but its own, whatever it holds, and starts no Session for any",
    [Path],
    ([fragments]) =>
      Effect.gen(function*() {
        const target = `/${fragments.join("")}`
        if (target === CdpEndpoint.path) return
        const { browser, port } = yield* endpoint
        const before = browserContextsMade(browser)
        const answer = yield* answerTo(
          "127.0.0.1",
          port,
          upgradeRequest(target, `Host: 127.0.0.1:${port}\r\nAuthorization: Bearer ${key}\r\n`)
        )
        assert.include(["HTTP/1.1 404 Not Found", "HTTP/1.1 400 Bad Request"], answer.statusLine, target)
        assert.strictEqual(browserContextsMade(browser), before)
      }).pipe(Effect.scoped),
    { timeout: 60_000, arbitrary: { runs: 40 } }
  )

  it.effect("starts no Session for a request Node does not hand over as an upgrade, as one without Connection: Upgrade", () =>
    Effect.gen(function*() {
      const { browser, port } = yield* endpoint
      const before = browserContextsMade(browser)
      const handshake =
        "Upgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n"
      for (const connectionHeader of ["", "Connection: close\r\n"]) {
        const answer = yield* answerTo(
          "127.0.0.1",
          port,
          `GET ${CdpEndpoint.path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${key}\r\n`
            + `${connectionHeader}${handshake}\r\n`
        )
        assert.strictEqual(answer.statusLine, "HTTP/1.1 400 Bad Request", connectionHeader)
        assert.include(errorOf(answer.body).message, "as a WebSocket alone", connectionHeader)
      }
      assert.strictEqual(browserContextsMade(browser), before)
    }).pipe(Effect.scoped))

  it.effect("logs each answer by its route, never by its target, and a WebSocket served with its 101", () =>
    Effect.gen(function*() {
      const { logged, port, url } = yield* endpoint
      const withKey = `Host: 127.0.0.1:${port}\r\nAuthorization: Bearer ${key}\r\n`
      // Targets that hold what their client would not have written anywhere, with the key and without.
      for (
        const target of [
          "/devtools/browser;token=S3CR3T",
          "/json/version",
          "/S3CR3T",
          "//reader:S3CR3T@example.test/devtools/browser"
        ]
      ) {
        for (const headers of [withKey, `Host: 127.0.0.1:${port}\r\n`]) {
          yield* answerTo("127.0.0.1", port, `GET ${target} HTTP/1.1\r\n${headers}\r\n`)
        }
      }
      yield* answerToEnd("127.0.0.1", port, connectRequest(undefined, withKey, "reader:S3CR3T@shop.example:443"))
      // Its own path, with a query, which it refuses: logged by its route, with nothing of the query.
      yield* answerTo("127.0.0.1", port, upgradeRequest(`${CdpEndpoint.path}?k=S3CR3T`, withKey))
      // A WebSocket served, until its client closes it.
      yield* Effect.scoped(Effect.andThen(cdpClient(url, key), (cdp) => cdp.call(1, "Browser.getVersion")))
      const served = yield* loggedLine(logged, (line) => line.includes(`"http.status":101`))
      assert.include(served, `"http.route":"${CdpEndpoint.path}"`)
      assert.include(served, `"http.method":"GET"`)
      // Each answer has a line, which names its method, its status and the route the router found, if any: a
      // target refused before routing names none, and none names a target.
      const answers = logged.filter((line) => line.includes("Sent HTTP response"))
      assert.strictEqual(answers.length, 11)
      for (const line of answers) {
        assert.notInclude(line, "http.url")
        assert.match(line, /"http\.route":"(\/devtools\/browser|\/\*)"|^(?!.*http\.route)/)
      }
      for (const line of logged) assert.notInclude(line, "S3CR3T")
    }).pipe(Effect.scoped))

  // The browser holds its answers to Target.createBrowserContext until the test lets them go.
  const holding = Effect.gen(function*() {
    const release = yield* Deferred.make<void>()
    const served = yield* endpointWith((command, standIn) =>
      command.method === "Target.createBrowserContext"
        ? Effect.as(Deferred.await(release), undefined)
        : answering(command, standIn)
    )
    return { ...served, release: Deferred.succeed(release, undefined) }
  })

  it.effect("logs a WebSocket whose client resets its connection while its Session starts, and discards that Session", () =>
    Effect.gen(function*() {
      const { browser, logged, port, release } = yield* holding
      const socket = yield* connection("127.0.0.1", port)
      socket.write(upgradeRequest(CdpEndpoint.path, `Host: 127.0.0.1:${port}\r\nAuthorization: Bearer ${key}\r\n`))
      yield* browser.waitFor((command) => command.method === "Target.createBrowserContext")
      // A reset, which the listener sees at once, as a client that is killed sends.
      socket.resetAndDestroy()
      yield* Effect.sleep("100 millis")
      yield* release
      const line = yield* loggedLine(logged, (entry) => entry.includes(`"http.route":"${CdpEndpoint.path}"`))
      // Logged as an answer sent, with no cause, as Effect's logger logs a client that went away.
      assert.include(line, `"http.status":499`)
      assert.include(line, "Sent HTTP response")
      assert.notInclude(line, `"cause"`)
      // The BrowserContext the browser makes after that is disposed of as its answer comes.
      yield* browser.waitFor((command) => command.method === "Target.disposeBrowserContext")
    }).pipe(Effect.scoped))

  it.effect("logs a WebSocket whose client ends its side while its Session starts by the handshake's failure", () =>
    Effect.gen(function*() {
      const { browser, logged, port, release } = yield* holding
      const socket = yield* connection("127.0.0.1", port)
      socket.write(upgradeRequest(CdpEndpoint.path, `Host: 127.0.0.1:${port}\r\nAuthorization: Bearer ${key}\r\n`))
      yield* browser.waitFor((command) => command.method === "Target.createBrowserContext")
      // An end of its side alone, which the listener, holding the socket half open, sees only as the handshake
      // fails, once the Session has started.
      socket.destroy()
      yield* release
      const line = yield* loggedLine(logged, (entry) => entry.includes(`"http.route":"${CdpEndpoint.path}"`))
      assert.include(line, `"http.status":500`)
      assert.include(line, `"cause"`)
      assert.include(line, "SocketError")
      yield* browser.waitFor((command) => command.method === "Target.disposeBrowserContext")
    }).pipe(Effect.scoped))

  // On Windows the socket of a client that reads nothing took more of the answers than Linux's buffers take, so that
  // too few waited to pass the count this case needs, and the connection was not ended.
  it.effect.skipIf(process.platform === "win32")(
    "ends a client's connection as a message would leave more than maxUnsentLength waiting, and discards its Session",
    () =>
      Effect.gen(function*() {
        // Answers of 16 MiB each, none written whole to a client that reads none: the fifth would leave four of them
        // besides the largest, past 64 MiB. No answer comes after the fifth.
        const product = "x".repeat(16 * 1024 * 1024)
        const { browser, logged, port } = yield* endpointWith((command, standIn) =>
          command.method === "Browser.getVersion"
            ? Effect.succeed({ protocolVersion: "1.3", product, revision: "", userAgent: "", jsVersion: "" })
            : answering(command, standIn)
        )
        const socket = yield* connection("127.0.0.1", port)
        const opened = yield* exchange(
          socket,
          upgradeRequest(CdpEndpoint.path, `Host: 127.0.0.1:${port}\r\nAuthorization: Bearer ${key}\r\n`),
          (read) => read.includes("\r\n\r\n")
        )
        assert.match(opened.toString("latin1"), /^HTTP\/1\.1 101 /)
        // The client's own BrowserContext, its Session's, made before the WebSocket opened.
        const open = browserContextsOpen(browser)
        assert.lengthOf(open, 1)
        const own = open[0]
        // From here on the client reads nothing: the first answer is written in part, to the kernel's buffers, and
        // the rest wait.
        socket.removeAllListeners("data")
        socket.pause()
        // One at a time, each answer taken before the next is asked for: the connection, holding the first, which
        // it cannot write, is given no other, so that the rest wait, counted, and the fifth crosses.
        for (let id = 1; id <= 5; id++) {
          socket.write(maskedFrame(JSON.stringify({ id, method: "Browser.getVersion" })))
          yield* Effect.sleep("500 millis")
        }
        const line = yield* loggedLine(logged, (entry) => entry.includes("read too slowly"))
        assert.include(line, "The raw CDP endpoint closed a client's connection")
        assert.include(line, `past the ${CdpEndpoint.maxUnsentLength} a client may leave unread`)
        yield* browser.waitFor((command) =>
          command.method === "Target.disposeBrowserContext" && command.params["browserContextId"] === own
        )
        // A paused socket sees no end, so the client reads again, and its connection is found ended.
        const closed = Effect.callback<void>((resume) => {
          socket.once("close", () => resume(Effect.void))
        })
        socket.resume()
        yield* closed.pipe(Effect.timeout("10 seconds"))
      }).pipe(Effect.scoped),
    { timeout: 60_000 }
  )

  it.effect(
    "ends a client's connection as a second message larger than maxUnsentLength would wait with another",
    () =>
      Effect.gen(function*() {
        // Two answers of 72 MiB, the first not yet written whole as the second is taken: only the largest is spared.
        const product = "x".repeat(72 * 1024 * 1024)
        const { logged, port } = yield* endpointWith((command, standIn) =>
          command.method === "Browser.getVersion"
            ? Effect.succeed({ protocolVersion: "1.3", product, revision: "", userAgent: "", jsVersion: "" })
            : answering(command, standIn)
        )
        const socket = yield* connection("127.0.0.1", port)
        const opened = yield* exchange(
          socket,
          upgradeRequest(CdpEndpoint.path, `Host: 127.0.0.1:${port}\r\nAuthorization: Bearer ${key}\r\n`),
          (read) => read.includes("\r\n\r\n")
        )
        assert.match(opened.toString("latin1"), /^HTTP\/1\.1 101 /)
        socket.removeAllListeners("data")
        socket.pause()
        for (let id = 1; id <= 2; id++) {
          socket.write(maskedFrame(JSON.stringify({ id, method: "Browser.getVersion" })))
        }
        const line = yield* loggedLine(logged, (entry) => entry.includes("read too slowly"))
        assert.include(line, "besides its largest")
        assert.include(line, `past the ${CdpEndpoint.maxUnsentLength} a client may leave unread`)
        // A paused socket sees no end, so the client reads again, and its connection is found ended.
        const closed = Effect.callback<void>((resume) => {
          socket.once("close", () => resume(Effect.void))
        })
        socket.resume()
        yield* closed.pipe(Effect.timeout("10 seconds"))
      }).pipe(Effect.scoped),
    { timeout: 60_000 }
  )

  // On Windows the socket of a paused client took the rest of the first answer and the second before the pong was
  // written, so that the pong came after the second answer, not behind the first, as this case needs.
  it.effect.skipIf(process.platform === "win32")(
    "lets an answer larger than maxUnsentLength wait behind a smaller one not yet written whole, sparing the largest",
    () =>
      Effect.gen(function*() {
        // Three answers, of 72 MiB, 24 MiB and 72 MiB, in the order asked. The client reads the first whole, then
        // stops: the second is not written whole as the third is taken, and is the oldest unwritten, the third the
        // largest.
        const large = "x".repeat(72 * 1024 * 1024)
        const products = [large, "y".repeat(24 * 1024 * 1024), large]
        let asked = 0
        const { logged, port } = yield* endpointWith((command, standIn) =>
          command.method === "Browser.getVersion"
            ? Effect.sync(() => ({
              protocolVersion: "1.3",
              product: products[asked++] ?? "",
              revision: "",
              userAgent: "",
              jsVersion: ""
            }))
            : answering(command, standIn)
        )
        const socket = yield* connection("127.0.0.1", port)
        const opened = yield* exchange(
          socket,
          upgradeRequest(CdpEndpoint.path, `Host: 127.0.0.1:${port}\r\nAuthorization: Bearer ${key}\r\n`),
          (read) => read.includes("\r\n\r\n")
        )
        assert.match(opened.toString("latin1"), /^HTTP\/1\.1 101 /)
        socket.removeAllListeners("data")
        // The client stops as the first answer begins, so that the endpoint cannot write the rest of it, past the
        // kernel's buffers, before it has read the ping.
        const firstBegun = yield* Deferred.make<void>()
        const { opcodes, whole } = framesRead(socket, 1, (count) => {
          if (count !== 1) return
          socket.pause()
          Deferred.doneUnsafe(firstBegun, Effect.void)
        })
        for (let id = 1; id <= 2; id++) {
          socket.write(maskedFrame(JSON.stringify({ id, method: "Browser.getVersion" })))
        }
        yield* Deferred.await(firstBegun)
        // A ping, which the WebSocket answers with a pong behind the rest of the first answer, still being written.
        socket.write(maskedFrame("p1ng", 0x9))
        // A margin for the endpoint to read the ping and write its pong: the pause is what keeps the first answer
        // unwritten, since its rest is far more than the kernel's buffers hold.
        yield* Effect.sleep("200 millis")
        socket.resume()
        const read = (frames: number) => until(() => whole.length >= frames)
        yield* read(1)
        // Paused at the first answer's end; the third is asked for, and taken while the second waits.
        socket.write(maskedFrame(JSON.stringify({ id: 3, method: "Browser.getVersion" })))
        // Once the stand-in has answered it, the endpoint takes the answer, written again, as it comes. The case
        // pins the rule only if it does so within this wait, which the endpoint gives the test nothing to see: a
        // slower run checks less, but cannot fail.
        yield* Effect.suspend(() => asked === 3 ? Effect.void : Effect.fail("not answered yet")).pipe(
          Effect.retry({ schedule: Schedule.spaced("20 millis"), times: 500 })
        )
        yield* Effect.sleep("3 seconds")
        assert.isFalse(logged.some((entry) => entry.includes("read too slowly")))
        socket.resume()
        yield* read(3)
        assert.isAbove(whole[0] ?? 0, 72 * 1024 * 1024)
        assert.isAbove(whole[1] ?? 0, 24 * 1024 * 1024)
        assert.isAbove(whole[2] ?? 0, 72 * 1024 * 1024)
        // The pong came behind the first answer, before the second.
        assert.strictEqual(opcodes.indexOf(0xa), 1)
        assert.isFalse(logged.some((entry) => entry.includes("read too slowly")))
      }).pipe(Effect.scoped),
    { timeout: 90_000 }
  )

  it.effect(
    "counts what waits as what the connection holds is counted, by its length, whatever its text",
    () =>
      Effect.gen(function*() {
        // An answer of 16 Mi characters of ASCII, then two of 24 Mi characters of CJK text, 72 MiB each in UTF-8,
        // to a client that reads none: by their lengths, 64 Mi characters besides the largest are not passed.
        const cjk = "漢".repeat(24 * 1024 * 1024)
        const products = ["x".repeat(16 * 1024 * 1024), cjk, cjk]
        let asked = 0
        const { logged, port } = yield* endpointWith((command, standIn) =>
          command.method === "Browser.getVersion"
            ? Effect.sync(() => ({
              protocolVersion: "1.3",
              product: products[asked++] ?? "",
              revision: "",
              userAgent: "",
              jsVersion: ""
            }))
            : answering(command, standIn)
        )
        const socket = yield* connection("127.0.0.1", port)
        const opened = yield* exchange(
          socket,
          upgradeRequest(CdpEndpoint.path, `Host: 127.0.0.1:${port}\r\nAuthorization: Bearer ${key}\r\n`),
          (read) => read.includes("\r\n\r\n")
        )
        assert.match(opened.toString("latin1"), /^HTTP\/1\.1 101 /)
        socket.removeAllListeners("data")
        socket.pause()
        const { whole } = framesRead(socket, Number.POSITIVE_INFINITY)
        // One at a time: the connection holds the first, which it cannot write, and the other two wait.
        for (let id = 1; id <= 3; id++) {
          socket.write(maskedFrame(JSON.stringify({ id, method: "Browser.getVersion" })))
          yield* Effect.sleep("1 second")
        }
        assert.isFalse(logged.some((entry) => entry.includes("read too slowly")))
        socket.resume()
        yield* until(() => whole.length >= 3)
        assert.isAbove(whole[1] ?? 0, 72 * 1024 * 1024)
        assert.isAbove(whole[2] ?? 0, 72 * 1024 * 1024)
        assert.isFalse(logged.some((entry) => entry.includes("read too slowly")))
      }).pipe(Effect.scoped),
    { timeout: 90_000 }
  )

  it.effect("counts a frame Node has taken whole as written, though a pong written behind it is still pending", () =>
    Effect.gen(function*() {
      // The connection, as Node keeps a socket: it holds a string as one, counted by its length, and each write calls
      // back only once the test says. Only the pong waits behind the frame here, so Node writes it alone, by `write`.
      // `writev`, by which Node writes as one batch what waits together, is there for a writer that would write
      // something of its own behind the frame, as an empty write to learn that the frame was taken: that write would
      // wait with the pong, and be called back only once the pong was written.
      const callbacks: Array<() => void> = []
      const nodeConnection = new Writable({
        decodeStrings: false,
        write: (_chunk, _encoding, done) => {
          callbacks.push(() => done())
        },
        writev: (_chunks, done) => {
          callbacks.push(() => done())
        }
      })
      const written = yield* CdpEndpoint.clientWriter(nodeConnection, (message) =>
        Effect.sync(() => {
          nodeConnection.write(message)
        }))
      yield* Effect.forkScoped(written.writing)
      const large = "x".repeat(72 * 1024 * 1024)
      assert.isUndefined(written.take(large))
      yield* until(() => callbacks.length === 1)
      // A pong, as the WebSocket writes it in answer to a ping, waits behind the frame.
      nodeConnection.write(Buffer.from([0x8a, 0x04, 0x70, 0x31, 0x6e, 0x67]))
      // Node takes the frame whole, and writes the pong, which is still pending.
      callbacks.shift()?.()
      yield* until(() => callbacks.length === 1)
      assert.strictEqual(nodeConnection.writableLength, 6)
      // A second message over the bound is let wait: what is counted besides it is the pong alone.
      assert.isUndefined(written.take(large))
    }).pipe(Effect.scoped))

  it.effect("writes a client's messages one at a time, the rest left in the queue while a write waits", () =>
    Effect.gen(function*() {
      const outgoing = yield* Queue.unbounded<string>()
      for (const message of ["first", "second", "third"]) yield* Queue.offer(outgoing, message)
      // A write that waits until it is let go, as a connection's that a client does not read.
      const letGo = yield* Deferred.make<void>()
      const written: Array<string> = []
      yield* CdpEndpoint.writeEach(
        outgoing,
        (message) => Effect.andThen(Effect.sync(() => written.push(message)), Deferred.await(letGo))
      ).pipe(Effect.forkScoped)
      yield* until(() => written.length === 1)
      // The two not yet given to the write are still in the queue, and the write has neither of them.
      assert.strictEqual(yield* Queue.size(outgoing), 2)
      yield* Deferred.succeed(letGo, undefined)
      yield* until(() => written.length === 3)
      assert.deepStrictEqual(written, ["first", "second", "third"])
      assert.strictEqual(yield* Queue.size(outgoing), 0)
    }).pipe(Effect.scoped))

  it.effect(
    "gives a client that reads as it goes many answers larger than the connection holds at once, no listener left",
    () =>
      Effect.gen(function*() {
        // Sixteen answers of 1 MiB, each past what the connection holds before it says `drain`.
        const product = "x".repeat(1024 * 1024)
        const { logged, url } = yield* endpointWith((command, standIn) =>
          command.method === "Browser.getVersion"
            ? Effect.succeed({ protocolVersion: "1.3", product, revision: "", userAgent: "", jsVersion: "" })
            : answering(command, standIn)
        )
        // Node warns once an emitter holds more than ten listeners for one event, as a connection would that kept one
        // for each answer.
        const warnings: Array<string> = []
        const warned = (warning: Error) => {
          warnings.push(warning.name)
        }
        yield* Effect.acquireRelease(
          Effect.sync(() => process.on("warning", warned)),
          () => Effect.sync(() => process.off("warning", warned))
        )
        const cdp = yield* cdpClient(url, key)
        for (let id = 1; id <= 16; id++) {
          cdp.socket.send(JSON.stringify({ id, method: "Browser.getVersion", params: {} }))
        }
        for (let id = 1; id <= 16; id++) {
          const answer = Schema.decodeUnknownSync(
            Schema.fromJsonString(
              Schema.Struct({ id: Schema.Number, result: Schema.Struct({ product: Schema.String }) })
            )
          )(yield* cdp.next)
          assert.strictEqual(answer.id, id)
          assert.strictEqual(answer.result.product.length, product.length)
        }
        // A warning is emitted on the next tick.
        yield* Effect.sleep("100 millis")
        assert.notInclude(warnings, "MaxListenersExceededWarning")
        assert.isFalse(logged.some((entry) => entry.includes("read too slowly")))
      }).pipe(Effect.scoped),
    { timeout: 60_000 }
  )

  it.effect(
    "gives a client that reads as it goes an answer larger than maxUnsentLength whole, and what comes after it",
    () =>
      Effect.gen(function*() {
        // One answer of 72 MiB, and a small one sent at once after it, while the first is still being written.
        const product = "x".repeat(72 * 1024 * 1024)
        const { logged, url } = yield* endpointWith((command, standIn) =>
          command.method === "Browser.getVersion"
            ? Effect.succeed({ protocolVersion: "1.3", product, revision: "", userAgent: "", jsVersion: "" })
            : answering(command, standIn)
        )
        const cdp = yield* cdpClient(url, key)
        // The next message, or a failure as soon as the connection closes before it comes.
        const read = Effect.raceFirst(
          cdp.next,
          Effect.flatMap(cdp.closedWith, ({ code, reason }) => Effect.fail(`closed with ${code}: ${reason}`))
        )
        cdp.socket.send(JSON.stringify({ id: 1, method: "Browser.getVersion", params: {} }))
        cdp.socket.send(JSON.stringify({ id: 2, method: "Target.getTargets", params: {} }))
        const first = Schema.decodeUnknownSync(
          Schema.fromJsonString(Schema.Struct({ id: Schema.Number, result: Schema.Struct({ product: Schema.String }) }))
        )(yield* read)
        assert.strictEqual(first.id, 1)
        assert.strictEqual(first.result.product.length, product.length)
        const second = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ id: Schema.Number })))(
          yield* read
        )
        assert.strictEqual(second.id, 2)
        assert.isFalse(logged.some((entry) => entry.includes("read too slowly")))
      }).pipe(Effect.scoped),
    { timeout: 60_000 }
  )

  it.effect("reads the Host a client sent, not the authority of a target in absolute form, before its key", () =>
    Effect.gen(function*() {
      const { browser, port } = yield* endpoint
      const before = browserContextsMade(browser)
      // The target names the endpoint by its own address; the Host names another, as a page that rebinds its name
      // sends.
      for (const authorization of ["", `Authorization: Bearer ${key}\r\n`]) {
        const answer = yield* answerTo(
          "127.0.0.1",
          port,
          upgradeRequest(`http://127.0.0.1:${port}${CdpEndpoint.path}`, `Host: example.test\r\n${authorization}`)
        )
        assert.strictEqual(answer.statusLine, "HTTP/1.1 400 Bad Request", authorization)
        assert.include(errorOf(answer.body).message, `127.0.0.1:${port} or localhost:${port}`, authorization)
      }
      // With its own name as the Host, the same request with the key gets past that check to the key's, and is
      // refused for its target's form.
      const named = yield* answerTo(
        "127.0.0.1",
        port,
        upgradeRequest(
          `http://127.0.0.1:${port}${CdpEndpoint.path}`,
          `Host: 127.0.0.1:${port}\r\nAuthorization: Bearer ${key}\r\n`
        )
      )
      assert.strictEqual(named.statusLine, "HTTP/1.1 400 Bad Request")
      assert.include(errorOf(named.body).message, `as a path alone, as ${CdpEndpoint.path}`)
      assert.strictEqual(browserContextsMade(browser), before)
    }).pipe(Effect.scoped))

  it.effect("reads no key of a request it refuses first, so that its span joins no trace the request names", () =>
    Effect.gen(function*() {
      const collector = yield* makeCollector()
      const telemetry = Telemetry.layer({
        collector: Schema.decodeUnknownSync(Telemetry.CollectorUrl)(collector.endpoint)
      }).pipe(Layer.orDie)
      const refusedTrace = "4bf92f3577b34da6a3ce929d0e0e4736"
      const misnamedTrace = "6df92f3577b34da6a3ce929d0e0e4738"
      const servedTrace = "5cf92f3577b34da6a3ce929d0e0e4737"
      // The endpoint's scope closes before the collector is read, which sends what its telemetry holds.
      yield* Effect.scoped(Effect.gen(function*() {
        const { port } = yield* endpointWith(answering, { telemetry })
        const sent = (headers: string, traceId: string) =>
          answerTo(
            "127.0.0.1",
            port,
            `GET /json/version HTTP/1.1\r\n${headers}Authorization: Bearer ${key}\r\n`
              + `traceparent: 00-${traceId}-00f067aa0ba902b7-01\r\n\r\n`
          )
        // With the key, but from a web page: refused for its Origin before its key is read.
        const refused = yield* sent(`Host: 127.0.0.1:${port}\r\nOrigin: https://example.com\r\n`, refusedTrace)
        assert.strictEqual(refused.statusLine, "HTTP/1.1 400 Bad Request")
        assert.include(errorOf(refused.body).message, "Origin")
        // With the key, but by a name not the endpoint's, as a page that rebinds its name sends: refused for its Host.
        const misnamed = yield* sent(`Host: example.test:${port}\r\n`, misnamedTrace)
        assert.strictEqual(misnamed.statusLine, "HTTP/1.1 400 Bad Request")
        assert.include(errorOf(misnamed.body).message, `127.0.0.1:${port} or localhost:${port}`)
        // With the key, from no page: its span joins the trace it names.
        const answered = yield* sent(`Host: 127.0.0.1:${port}\r\n`, servedTrace)
        assert.strictEqual(answered.statusLine, "HTTP/1.1 404 Not Found")
      }))
      const traces = exportedAt(collector.received, "/v1/traces")
      assert.include(traces, servedTrace)
      assert.notInclude(traces, refusedTrace)
      assert.notInclude(traces, misnamedTrace)
    }).pipe(Effect.scoped))

  it.effect("makes a connection's Session with the Engine's options alone, whatever its headers ask", () =>
    Effect.gen(function*() {
      const { browser, url } = yield* endpoint
      // How the browser was asked to make each BrowserContext: by its method, and the names of what it was given.
      const made = (from: number) =>
        browser.received().slice(from)
          .filter((command) => command.method === "Target.createBrowserContext" || command.method.startsWith("Xrio."))
          .map((command) => `${command.method}(${Object.keys(command.params).toSorted().join(",")})`)
      yield* Effect.scoped(Effect.andThen(cdpClient(url, key), (cdp) => cdp.call(1, "Browser.getVersion")))
      const before = browser.received().length
      // Headers a client might write to choose a Persona, a Proxy Source, a Mode or a browser flag.
      const asking = {
        "x-xrio-persona": "persona-h3ad3r",
        "x-xrio-proxy-source": "http://reader:p4ssh3ad3r@proxy-h3ad3r.test:3128",
        "x-xrio-mode": "mode-h3ad3r",
        "x-browser-args": "--remote-debugging-port=9222 --remote-debugging-address=0.0.0.0 --h3ad3r"
      }
      yield* Effect.scoped(Effect.andThen(cdpClient(url, key, asking), (cdp) => cdp.call(1, "Browser.getVersion")))
      const asked = made(before)
      // Its Session was made as the first connection's was, with what the Engine gives every Session: each step
      // one the first took, the first's but for its one look at whether the browser is Xrio Browser.
      assert.isNotEmpty(asked)
      for (const step of asked) assert.include(made(0).slice(0, made(0).length - asked.length), step)
      // And nothing of what its headers asked reached the browser.
      const sent = JSON.stringify(browser.received().slice(before))
      assert.notInclude(sent, "h3ad3r")
      assert.notInclude(sent, "9222")
    }).pipe(Effect.scoped))

  it.effect("traces each request by its route, so that no target it refuses, nor its authority, is exported", () =>
    Effect.gen(function*() {
      const collector = yield* makeCollector()
      const telemetry = Telemetry.layer({
        collector: Schema.decodeUnknownSync(Telemetry.CollectorUrl)(collector.endpoint)
      }).pipe(Layer.orDie)
      // The endpoint's scope closes before the collector is read, which sends what its telemetry holds.
      yield* Effect.scoped(Effect.gen(function*() {
        const { port, url } = yield* endpointWith(answering, { telemetry })
        const withKey = `Host: 127.0.0.1:${port}\r\nAuthorization: Bearer ${key}\r\n`
        for (const target of ["/devtools/browser;token=S3CR3T", "/S3CR3T", "//reader:S3CR3T@example.test/x"]) {
          for (const headers of [withKey, `Host: 127.0.0.1:${port}\r\n`]) {
            yield* answerTo("127.0.0.1", port, `GET ${target} HTTP/1.1\r\n${headers}\r\n`)
          }
        }
        yield* answerTo(
          "127.0.0.1",
          port,
          upgradeRequest(`http://127.0.0.1:${port}/devtools/browser;token=S3CR3T`, withKey)
        )
        // At the endpoint's own path, in absolute form, by an authority not its own, with the key and without.
        for (const headers of [withKey, `Host: 127.0.0.1:${port}\r\n`]) {
          yield* answerTo("127.0.0.1", port, upgradeRequest("http://s3cr3t-h0st.test:8080/devtools/browser", headers))
        }
        yield* Effect.scoped(Effect.andThen(cdpClient(url, key), (cdp) => cdp.call(1, "Browser.getVersion")))
      }))
      const traces = exportedAt(collector.received, "/v1/traces")
      assert.notInclude(traces, "S3CR3T")
      assert.notInclude(traces, "s3cr3t-h0st")
      // Its own path's requests are traced by their route: the WebSocket served, in a server span at its path.
      assert.include(traces, "CdpEndpoint.devtools")
      assert.include(traces, `"stringValue":"${CdpEndpoint.path}"`)
    }).pipe(Effect.scoped))

  it.effect(
    "writes no key it is given to a log line of any level, kept or exported, or a span, whatever it serves or refuses",
    () =>
      Effect.gen(function*() {
        const collector = yield* makeCollector()
        const telemetry = Telemetry.layer({
          collector: Schema.decodeUnknownSync(Telemetry.CollectorUrl)(collector.endpoint)
        }).pipe(Layer.orDie)
        // The endpoint's scope closes before the collector is read, which sends what its telemetry holds.
        const lines = yield* Effect.scoped(Effect.gen(function*() {
          // Every line, a debug or a trace one among them, not those of the default level and above alone: kept, and
          // exported with the spans.
          const { logged, port, url } = yield* endpointWith(answering, { telemetry, level: "All" })
          // A WebSocket served, which its client uses and closes.
          yield* Effect.scoped(Effect.andThen(cdpClient(url, key), (cdp) => cdp.call(1, "Browser.getVersion")))
          const own = `Host: 127.0.0.1:${port}\r\n`
          // The key, another of its form, and the key under another scheme or none, each where the endpoint serves it
          // and where it refuses it: for its path's form, its query, another path, an Origin or a name not its own.
          const authorizations = [`Bearer ${key}`, `Bearer ${otherKey}`, `Basic ${key}`, key]
          for (const authorization of authorizations) {
            const given = `Authorization: ${authorization}\r\n`
            for (
              const request of [
                upgradeRequest(CdpEndpoint.path, `${own}${given}`),
                upgradeRequest(`${CdpEndpoint.path}?q=1`, `${own}${given}`),
                upgradeRequest("/devtools/%zz", `${own}${given}`),
                `GET ${CdpEndpoint.path} HTTP/1.1\r\n${own}${given}\r\n`,
                `GET /json/version HTTP/1.1\r\n${own}${given}\r\n`,
                `GET /json/version HTTP/1.1\r\n${own}Origin: https://example.com\r\n${given}\r\n`,
                `GET /json/version HTTP/1.1\r\nHost: example.test:${port}\r\n${given}\r\n`
              ]
            ) {
              // Each connection closed once answered, a WebSocket served with the key among them.
              yield* Effect.scoped(answerTo("127.0.0.1", port, request))
            }
            yield* Effect.scoped(answerToEnd("127.0.0.1", port, connectRequest(authorization, own)))
          }
          // Each answer's line: the first WebSocket's, and the eight requests' of each authorization.
          yield* until(() => logged.filter((line) => line.includes("Sent HTTP response")).length >= 1 + 8 * 4)
          return logged
        }))
        const traces = exportedAt(collector.received, "/v1/traces")
        const logs = exportedAt(collector.received, "/v1/logs")
        // What was exported, so that the test reads something: a span of its path, and every answer's log line.
        assert.include(traces, "CdpEndpoint.devtools")
        assert.isAtLeast(logs.split("Sent HTTP response").length - 1, 1 + 8 * 4)
        for (const sent of [key, otherKey]) {
          assert.notInclude(traces, sent)
          assert.notInclude(logs, sent)
          for (const line of lines) assert.notInclude(line, sent)
        }
      }).pipe(Effect.scoped),
    { timeout: 60_000 }
  )

  it.effect("closes a client's WebSocket with a reason cut at a character's boundary, never within one", () =>
    Effect.gen(function*() {
      const told = "the browser refused Target.attachToBrowserTarget: "
      // A character of four bytes, two UTF-16 units, just past the 123 bytes a close frame's reason holds.
      const refused = `${"a".repeat(123 - 3 - told.length)}\u{1F600}`
      const { url } = yield* endpointWith((command, browser) =>
        command.method === "Target.attachToBrowserTarget"
          ? Effect.succeed(new Refusal(refused))
          : answering(command, browser)
      )
      const cdp = yield* cdpClient(url, key)
      const { code, reason } = yield* cdp.closedWith
      assert.strictEqual(code, 1011)
      assert.strictEqual(reason, `${told}${"a".repeat(123 - 3 - told.length)}`)
    }).pipe(Effect.scoped))

  it.effect("gives each connection a Client Session of its own, discarded once it disconnects", () =>
    Effect.gen(function*() {
      const { browser, url } = yield* endpoint
      const madeBefore = browser.received().filter((command) => command.method === "Target.createBrowserContext")
      const first = yield* cdpClient(url, key)
      yield* first.call(1, "Browser.getVersion")
      const second = yield* cdpClient(url, key)
      yield* second.call(1, "Browser.getVersion")
      // Each Session's BrowserContext, after its exit's check's, in the order they connected.
      const made = browser.received().filter((command) => command.method === "Target.createBrowserContext")
      assert.strictEqual(made.length - madeBefore.length, 4)
      const disposed = () =>
        browser.received().filter((command) => command.method === "Target.disposeBrowserContext").length
      const disposedBefore = disposed()
      yield* Effect.sync(() => first.socket.close())
      yield* first.closed
      yield* browser.waitFor((command) =>
        command.method === "Target.disposeBrowserContext" && disposed() > disposedBefore
      )
      // The other connection goes on.
      const answer = JSON.parse(yield* second.call(2, "Browser.getVersion"))
      assert.strictEqual(answer.id, 2)
    }).pipe(Effect.scoped))
})
