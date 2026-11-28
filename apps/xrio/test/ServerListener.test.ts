// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BatchResponse, ErrorBody, maxFetchUrls, maxRequestBodyBytes } from "@xrio/contract"
import { Effect, Layer, Redacted, Schema } from "effect"
import { HttpServer } from "effect/http"
import * as Server from "../src/Server.ts"
import { idleEngine } from "./IdleEngine.ts"
import { answerTo, connection, connectRequest, exchange, firstAnswer } from "./RawHttp.ts"
import { jsonOf, key, partsOf, sendOver } from "./RestClient.ts"

const loopback = "127.0.0.1"

/** The listener's port, read from the `HttpServer` it serves through. */
const listenerPort = Effect.map(
  HttpServer.HttpServer,
  (server) => server.address._tag === "UnixPathAddress" ? 0 : server.address.port
)

const host = "Host: 127.0.0.1\r\n"
const withKey = `Authorization: Bearer ${key}\r\n`

/** A Fetch whose body is `body`, with the key, framed by its length or in one chunk. */
const fetchWith = (body: string, framing: "length" | "chunked") =>
  `POST /v1/fetch HTTP/1.1\r\n${host}${withKey}Content-Type: application/json\r\n` + (framing === "length"
    ? `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
    : `Transfer-Encoding: chunked\r\n\r\n${Buffer.byteLength(body).toString(16)}\r\n${body}\r\n0\r\n\r\n`)

/** The error type of an answer's body, in the contract's error shape. */
const errorType = (body: string) => Schema.decodeUnknownSync(Schema.fromJsonString(ErrorBody))(body).error.type

/**
 * Requests for an upgrade, each with its body when it has one: a chunked one
 * that is not a WebSocket's, which Effect's upgrade handling answers with a
 * bare 411 on Node 24 and 25, and a WebSocket's. Without the listener's
 * refusal to take any request as an upgrade, the chunked one fails the case
 * below on Node 24 and 25 alone: on Node 26, Effect's upgrade handling runs
 * the routes, the key checked first, so the case passes there either way.
 */
const upgrades = [
  ["chunked", "Connection: Upgrade\r\nUpgrade: example\r\nTransfer-Encoding: chunked\r\n", "0\r\n\r\n"],
  [
    "WebSocket",
    "Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n",
    ""
  ]
] as const

// On this machine's loopback alone, at a port the system picks, as `xrio serve` listens, with an Engine that starts no browser.
layer(
  Server.layer({ host: loopback, port: 0, key: Redacted.make(key) }).pipe(
    Layer.provide(idleEngine),
    Layer.provideMerge(NodeServices.layer)
  ),
  { excludeTestServices: true }
)("Server.layer on a socket", (it) => {
  it.effect("reads a request's body through Node within the bound, and refuses a longer one with invalid_request", () =>
    Effect.gen(function*() {
      const port = yield* listenerPort
      const refusedHost = JSON.stringify({ url: "http://10.0.0.1/" })
      const tooLong = `{"url":"http://10.0.0.1/"${" ".repeat(maxRequestBodyBytes)}}`
      for (const framing of ["length", "chunked"] as const) {
        const read = yield* answerTo(loopback, port, fetchWith(refusedHost, framing))
        assert.deepStrictEqual([read.statusLine, errorType(read.body)], ["HTTP/1.1 403 Forbidden", "forbidden_target"])
        const refused = yield* answerTo(loopback, port, fetchWith(tooLong, framing))
        assert.deepStrictEqual([refused.statusLine, errorType(refused.body)], [
          "HTTP/1.1 400 Bad Request",
          "invalid_request"
        ], framing)
      }
    }).pipe(Effect.scoped))

  it.effect("refuses a target in absolute form, which would be read as a URL with its . segments taken out", () =>
    Effect.gen(function*() {
      const port = yield* listenerPort
      const answer = yield* answerTo(
        loopback,
        port,
        `GET http://127.0.0.1:${port}/v1/./health HTTP/1.1\r\n${host}${withKey}\r\n`
      )
      assert.strictEqual(answer.statusLine, "HTTP/1.1 400 Bad Request")
      assert.strictEqual(errorType(answer.body), "invalid_request")
    }).pipe(Effect.scoped))

  it.effect("checks the key of a request whose Expect it does not meet, or that asks for an upgrade, before anything", () =>
    Effect.gen(function*() {
      const port = yield* listenerPort
      for (const [label, headers, body] of [["Expect", "Expect: example\r\n", ""], ...upgrades] as const) {
        const refused = yield* answerTo(loopback, port, `GET /v1/health HTTP/1.1\r\n${host}${headers}\r\n${body}`)
        assert.strictEqual(refused.statusLine, "HTTP/1.1 401 Unauthorized", label)
        assert.strictEqual(errorType(refused.body), "unauthorized", label)
        const served = yield* answerTo(
          loopback,
          port,
          `GET /v1/health HTTP/1.1\r\n${host}${withKey}${headers}\r\n${body}`
        )
        assert.strictEqual(served.statusLine, "HTTP/1.1 200 OK", label)
      }
    }).pipe(Effect.scoped))

  it.effect("answers a CONNECT and closes it, and goes on answering after one whose client resets it", () =>
    Effect.gen(function*() {
      const port = yield* listenerPort
      // Its client keeps its side open, so only the listener can end the exchange.
      const halfOpen = { allowHalfOpen: true }
      for (
        const [authorization, status, type] of [[undefined, 401, "unauthorized"], [
          `Bearer ${key}`,
          404,
          "not_found"
        ]] as const
      ) {
        const read = yield* exchange(
          yield* connection(loopback, port, halfOpen),
          connectRequest(authorization),
          (_read, ended) => ended
        )
        const answer = firstAnswer(read)
        assert.match(answer?.statusLine ?? "", new RegExp(`^HTTP/1.1 ${status} `), type)
        assert.strictEqual(errorType(answer?.body ?? ""), type)
      }
      const reset = yield* connection(loopback, port)
      yield* exchange(reset, connectRequest(), (read) => read.length > 0)
      reset.resetAndDestroy()
      assert.strictEqual(
        (yield* answerTo(loopback, port, `GET /v1/health HTTP/1.1\r\n${host}${withKey}\r\n`)).statusLine,
        "HTTP/1.1 200 OK"
      )
    }).pipe(Effect.scoped))

  it.effect("answers a HEAD of a stream's route as its GET, with no body, and ends its answer without the stream", () =>
    Effect.gen(function*() {
      const port = yield* listenerPort
      // A Batch this Engine never runs, so that its events' GET would stream until it is cancelled.
      const submitted = yield* sendOver({ path: "/v1/batch", body: { urls: ["https://example.com/"] } })
      const batch = Schema.decodeUnknownSync(BatchResponse)(jsonOf(submitted)).data.id
      // With `Connection: close`, the connection ends once the answer has: the HEAD's at once, a GET's never.
      const read = yield* exchange(
        yield* connection(loopback, port),
        `HEAD /v1/jobs/${batch}/events HTTP/1.1\r\n${host}${withKey}Connection: close\r\n\r\n`,
        (_, ended) => ended
      ).pipe(Effect.timeout("10 seconds"))
      const text = read.toString("latin1")
      const end = text.indexOf("\r\n\r\n")
      assert.match(text, /^HTTP\/1\.1 200 OK\r\n/)
      assert.match(text.slice(0, end), /^content-type: text\/event-stream/im)
      assert.notMatch(text.slice(0, end), /^transfer-encoding:/im)
      // Nothing after the head: no event of the stream, and no chunk of a body.
      assert.strictEqual(text.slice(end + 4), "")
    }).pipe(Effect.scoped))

  it.effect("answers TRACE, PROPFIND and PURGE, which no route names, with not_found with the key, and unauthorized without", () =>
    Effect.gen(function*() {
      const port = yield* listenerPort
      for (const method of ["TRACE", "PROPFIND", "PURGE"]) {
        const found = yield* answerTo(loopback, port, `${method} /v1/health HTTP/1.1\r\n${host}${withKey}\r\n`)
        assert.strictEqual(found.statusLine, "HTTP/1.1 404 Not Found", method)
        assert.strictEqual(errorType(found.body), "not_found", method)
        const refused = yield* answerTo(loopback, port, `${method} /v1/health HTTP/1.1\r\n${host}\r\n`)
        assert.strictEqual(refused.statusLine, "HTTP/1.1 401 Unauthorized", method)
      }
    }).pipe(Effect.scoped))

  it.effect("reads a Batch's pages through the listener from the first part to the last, each page once, in order", () =>
    Effect.gen(function*() {
      const urls = Array.from({ length: 2 * maxFetchUrls + 3 }, (_, index) => `https://site${index}.example/`)
      const submitted = yield* sendOver({ path: "/v1/batch", body: { urls } })
      assert.strictEqual(submitted.status, 202)
      const batch = Schema.decodeUnknownSync(BatchResponse)(jsonOf(submitted)).data.id
      const parts = yield* partsOf(sendOver, batch)
      assert.deepStrictEqual(parts.map(({ data }) => data.pages.length), [maxFetchUrls, maxFetchUrls, 3])
      assert.deepStrictEqual(parts.flatMap(({ data }) => data.pages.map((page) => page.url)), urls)
    }).pipe(Effect.scoped))

  it.effect("serves no DevTools traffic: no WebSocket at Chrome's path, and no discovery, with the key or without", () =>
    Effect.gen(function*() {
      const port = yield* listenerPort
      const webSocket = upgrades[1][1]
      for (
        const target of ["/devtools/browser", "/devtools/page/P1", "/json/version", "/json/version/", "/json/list"]
      ) {
        const refused = yield* answerTo(loopback, port, `GET ${target} HTTP/1.1\r\n${host}${webSocket}\r\n`)
        assert.strictEqual(refused.statusLine, "HTTP/1.1 401 Unauthorized", target)
        const served = yield* answerTo(loopback, port, `GET ${target} HTTP/1.1\r\n${host}${withKey}${webSocket}\r\n`)
        assert.strictEqual(served.statusLine, "HTTP/1.1 404 Not Found", target)
        assert.strictEqual(errorType(served.body), "not_found", target)
      }
    }).pipe(Effect.scoped))
})
