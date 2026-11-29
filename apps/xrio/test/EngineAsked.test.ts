// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { listen } from "@xrio/engine/test/Servers"
import { Effect, Option, Redacted } from "effect"
import { createServer, type IncomingMessage } from "node:http"
import type { Socket } from "node:net"
import * as EngineAsked from "../src/EngineAsked.ts"

/** What a stand-in Engine says of itself. */
const description = {
  browser: { product: "HeadlessChrome/156.0.8078.80", version: "156.0.8078.80", xrioBrowser: true },
  releaseCheck: { state: "current" }
} as const

const key = Redacted.make("sample-key")

/**
 * A listener on `127.0.0.1` that answers every request with `status` and
 * `body`, and the requests it received: its URL, as an Engine's record gives
 * it.
 */
const answering = (status: number, body: string) =>
  Effect.gen(function*() {
    const received: Array<IncomingMessage> = []
    const server = createServer((request, response) => {
      received.push(request)
      response.writeHead(status, { "content-type": "application/json" })
      response.end(body)
    })
    const port = yield* listen(server, new Set<Socket>())
    return { url: `http://127.0.0.1:${port}`, received }
  })

describe("EngineAsked.describe", () => {
  // On the live clock, since it listens on a socket.
  it.live("gives what the Engine says of itself, asked with its key at GET /v1/engine", () =>
    Effect.gen(function*() {
      const { received, url } = yield* answering(
        200,
        JSON.stringify({ data: description, meta: { requestId: "r1" } })
      )
      const said = yield* EngineAsked.describe({ url, pid: 1, key, instance: "" })
      assert.deepStrictEqual(said, Option.some(description))
      assert.deepStrictEqual(received.map((request) => `${request.method} ${request.url}`), ["GET /v1/engine"])
      assert.strictEqual(received[0]?.headers.authorization, "Bearer sample-key")
    }).pipe(Effect.scoped))

  it.live("reads a release check's state this xrio does not know openly, as a newer Engine may give it", () =>
    Effect.gen(function*() {
      const later = { ...description, releaseCheck: { state: "later", warning: "A later warning" } }
      const { url } = yield* answering(200, JSON.stringify({ data: later, meta: { requestId: "r1" } }))
      assert.deepStrictEqual(yield* EngineAsked.describe({ url, pid: 1, key, instance: "" }), Option.some(later))
    }).pipe(Effect.scoped))

  it.live("gives nothing for another status, a body past its bound, a body that is no description, or a known state with fields the contract refuses", () =>
    Effect.gen(function*() {
      for (
        const [status, body] of [
          [404, JSON.stringify({ data: description, meta: { requestId: "r1" } })],
          [200, JSON.stringify({ data: description, meta: { requestId: "x".repeat(70_000) } })],
          [200, JSON.stringify({ data: { status: "ok" }, meta: { requestId: "r1" } })],
          // A state this xrio knows whose fields the contract refuses, not read as one it does not know.
          ...[
            { state: "newer", version: "156.0.8078.95" },
            { state: "notMadeFor", version: "nonsense", warning: "A warning" }
          ].map((releaseCheck) =>
            [200, JSON.stringify({ data: { ...description, releaseCheck }, meta: { requestId: "r1" } })] as const
          )
        ] as const
      ) {
        const { url } = yield* answering(status, body)
        assert.deepStrictEqual(
          yield* EngineAsked.describe({ url, pid: 1, key, instance: "" }),
          Option.none(),
          `${status}`
        )
      }
    }).pipe(Effect.scoped))

  it.live("sends nothing, the key with it, to a URL no Engine listens at", () =>
    Effect.gen(function*() {
      const { received, url } = yield* answering(200, "{}")
      // A path, which `xrio serve` never writes, and a host that is no loopback address.
      for (const at of [`${url}/v1`, "http://example.test:43517"]) {
        assert.deepStrictEqual(yield* EngineAsked.describe({ url: at, pid: 1, key, instance: "" }), Option.none(), at)
      }
      assert.deepStrictEqual(received, [])
    }).pipe(Effect.scoped))
})
