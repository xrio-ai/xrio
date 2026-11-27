// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { ErrorBody } from "@xrio/contract"
import { Effect, Layer, Redacted, Schema } from "effect"
import { HttpServer } from "effect/http"
import * as Server from "../src/Server.ts"
import { answerTo, connection, connectRequest, exchange, firstAnswer } from "./RawHttp.ts"

const key = "q7Vh0cX2mB9sLr4tYw1nE8aKp5zJ3uGdF6iOxCeT0Hb"

const loopback = "127.0.0.1"

/** The listener's port, read from the `HttpServer` it serves through. */
const listenerPort = Effect.map(
  HttpServer.HttpServer,
  (server) => server.address._tag === "UnixPathAddress" ? 0 : server.address.port
)

const host = "Host: 127.0.0.1\r\n"
const withKey = `Authorization: Bearer ${key}\r\n`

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

// On this machine's loopback alone, at a port the system picks, as `xrio serve` listens, with no Engine behind it.
layer(
  Server.layer({ host: loopback, port: 0, key: Redacted.make(key) }).pipe(Layer.provideMerge(NodeServices.layer)),
  { excludeTestServices: true }
)("Server.layer on a socket", (it) => {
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
})
