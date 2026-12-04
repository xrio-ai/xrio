// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { unusedPort } from "@xrio-dev/engine/test/Servers"
import { Effect, Fiber, Redacted } from "effect"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { exchangeWith } from "../src/McpExchange.ts"
import { sameEngine } from "../src/McpRelay.ts"

/**
 * A server on `127.0.0.1`, at a port the system picks, that answers each
 * request as `answer` does, for the scope; and its URL.
 */
const serving = (answer: (request: IncomingMessage, response: ServerResponse) => void) =>
  Effect.acquireRelease(
    Effect.callback<{ readonly url: string; readonly close: () => void }>((resume) => {
      const server = createServer(answer)
      server.listen(0, "127.0.0.1", () => {
        const address = server.address()
        const port = typeof address === "object" && address !== null ? address.port : 0
        resume(Effect.succeed({ url: `http://127.0.0.1:${port}`, close: () => server.close() }))
      })
    }),
    ({ close }) => Effect.sync(close)
  )

/** The Engine the exchange is given, at `url`, with a key of the test's own, and an instance's id of none. */
const engineAt = (url: string) => ({ url, pid: 1, key: Redacted.make("xk_test"), instance: "" })

const initialize = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })

describe("xrio mcp's exchange with the Engine", () => {
  it("names its Engine by its process, URL and instance, so that exchanges made anew with one Engine are told for it", () => {
    const found = { ...engineAt("http://127.0.0.1:4100"), instance: "i-1" }
    assert.deepStrictEqual(
      [
        sameEngine(exchangeWith(found), exchangeWith(found)),
        sameEngine(exchangeWith(found), exchangeWith({ ...found, pid: 2 })),
        sameEngine(exchangeWith(found), exchangeWith({ ...found, url: "http://127.0.0.1:4101" })),
        // An Engine started again on the same address, its process's id used again.
        sameEngine(exchangeWith(found), exchangeWith({ ...found, instance: "i-2" }))
      ],
      [true, false, false, false]
    )
  })

  it.live("says a message was not sent when its connection could not be made, and may have been once it was", () =>
    Effect.gen(function*() {
      // A port nothing listens on, which no listener is given, so the connection is refused.
      const refused = yield* Effect.flip(exchangeWith(engineAt(`http://127.0.0.1:${unusedPort}`)).post(initialize, {}))
      // A server that reads the request whole, then ends the connection with no answer.
      const cut = yield* serving((request, _response) => {
        request.resume()
        request.on("end", () => request.socket.destroy())
      })
      const lost = yield* Effect.flip(exchangeWith(engineAt(cut.url)).post(initialize, {}))
      assert.deepStrictEqual([refused._tag, refused._tag === "EngineGone" && refused.mayHaveArrived], [
        "EngineGone",
        false
      ])
      assert.deepStrictEqual([lost._tag, lost._tag === "EngineGone" && lost.mayHaveArrived], ["EngineGone", true])
    }).pipe(Effect.scoped))

  it.live("sends a DELETE as it sends a POST: failing when the Engine is gone, and giving the answer", () =>
    Effect.gen(function*() {
      const refused = yield* Effect.flip(exchangeWith(engineAt(`http://127.0.0.1:${unusedPort}`)).delete({}))
      const cut = yield* serving((request, _response) => {
        request.resume()
        request.on("end", () => request.socket.destroy())
      })
      const lost = yield* Effect.flip(exchangeWith(engineAt(cut.url)).delete({}))
      const gone = yield* serving((request, response) => {
        request.resume()
        response.writeHead(request.method === "DELETE" ? 404 : 500)
        response.end()
      })
      const answer = yield* exchangeWith(engineAt(gone.url)).delete({})
      assert.deepStrictEqual([refused._tag, lost._tag, answer.status], ["EngineGone", "EngineGone", 404])
    }).pipe(Effect.scoped))

  it.live("aborts its request when it is stopped, so that the Engine sees its client leave", () =>
    Effect.gen(function*() {
      const seen = { arrived: false, closed: false }
      // A server that holds every answer, and sees when its client leaves.
      const holding = yield* serving((request, response) => {
        seen.arrived = true
        request.resume()
        response.once("close", () => seen.closed = true)
      })
      const posting = yield* Effect.forkChild(exchangeWith(engineAt(holding.url)).post(initialize, {}))
      while (!seen.arrived) yield* Effect.sleep(5)
      yield* Fiber.interrupt(posting)
      for (let waited = 0; waited < 2_000 && !seen.closed; waited += 5) yield* Effect.sleep(5)
      assert.isTrue(seen.closed)
    }).pipe(Effect.scoped))

  it.live("stops reading an answer past its bound, and fails naming the bound", () =>
    Effect.gen(function*() {
      const long = yield* serving((_request, response) => {
        response.writeHead(200, { "content-type": "application/json" })
        response.end("x".repeat(4_096))
      })
      const failed = yield* Effect.flip(exchangeWith(engineAt(long.url), 1_024).post(initialize, {}))
      assert.deepStrictEqual(failed._tag === "AnswerTooLong" ? failed.maxBytes : failed._tag, 1_024)
    }).pipe(Effect.scoped))

  it.live("sends the key and the transport's headers, and gives the answer's headers in lower case", () =>
    Effect.gen(function*() {
      let seen: IncomingMessage["headers"] = {}
      const echo = yield* serving((request, response) => {
        seen = request.headers
        request.resume()
        request.on("end", () => {
          response.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "s-1" })
          response.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }))
        })
      })
      const answer = yield* exchangeWith(engineAt(echo.url)).post(initialize, { "mcp-protocol-version": "2025-11-25" })
      assert.deepStrictEqual(
        [seen.authorization, seen.accept, seen["content-type"], seen["mcp-protocol-version"]],
        ["Bearer xk_test", "application/json, text/event-stream", "application/json", "2025-11-25"]
      )
      assert.deepStrictEqual([answer.status, answer.headers["mcp-session-id"]], [200, "s-1"])
    }).pipe(Effect.scoped))
})
