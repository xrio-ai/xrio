// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { listen } from "@xrio-ai/engine/test/Servers"
import { DateTime, Effect, Option, Redacted } from "effect"
import { createServer, type IncomingMessage } from "node:http"
import type { Socket } from "node:net"
import { EngineOutdated, Internal, maxStartWarningLength, maxStartWarnings, toErrorBody } from "xrio-contract"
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

  it.live("reads the last browser check, a result or browser this xrio does not know openly", () =>
    Effect.gen(function*() {
      for (
        const lastBrowserCheck of [
          { at: "2026-12-16T14:20:01.002Z", browser: "headless", result: "networkServiceUnanswered" },
          { at: "2026-12-16T14:20:01.002Z", browser: "later", result: "later" }
        ]
      ) {
        const { url } = yield* answering(
          200,
          JSON.stringify({ data: { ...description, lastBrowserCheck }, meta: { requestId: "r1" } })
        )
        const said = Option.getOrUndefined(yield* EngineAsked.describe({ url, pid: 1, key, instance: "" }))
        assert.strictEqual(said?.lastBrowserCheck?.result, lastBrowserCheck.result)
        assert.strictEqual(said?.lastBrowserCheck?.browser, lastBrowserCheck.browser)
        assert.strictEqual(
          said?.lastBrowserCheck === undefined ? undefined : DateTime.formatIso(said.lastBrowserCheck.at),
          lastBrowserCheck.at
        )
      }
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

  it.live("reads start warnings at the contract's bounds, each character one JSON writes as a six-byte escape", () =>
    Effect.gen(function*() {
      const warned: EngineAsked.ReadDescription = {
        ...description,
        settings: {
          form: 1,
          values: Object.fromEntries(
            Array.from({ length: 64 }, (_, at) => [`setting${at}`, { digest: "D".repeat(43) }])
          )
        },
        startWarnings: Array.from({ length: maxStartWarnings }, () => "\u0001".repeat(maxStartWarningLength))
      }
      const body = JSON.stringify({ data: warned, meta: { requestId: "r1" } })
      assert.isAbove(body.length, 48_000)
      const { url } = yield* answering(200, body)
      assert.deepStrictEqual(yield* EngineAsked.describe({ url, pid: 1, key, instance: "" }), Option.some(warned))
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

/** A listener on `127.0.0.1` that takes each request and then does `withRequest` to it: answers nothing, or drops it. */
const unanswering = (withRequest: "stall" | "drop") =>
  Effect.gen(function*() {
    const server = createServer((request) => {
      if (withRequest === "drop") request.socket.destroy()
    })
    const port = yield* listen(server, new Set<Socket>())
    return `http://127.0.0.1:${port}`
  })

describe("EngineAsked.ask", () => {
  it.live("tells an answer it reads from one it cannot read, as describe reads both", () =>
    Effect.gen(function*() {
      const later = { ...description, releaseCheck: { state: "later" } }
      const read = yield* answering(200, JSON.stringify({ data: later, meta: { requestId: "r1" } }))
      assert.deepStrictEqual(yield* EngineAsked.ask({ url: read.url, pid: 1, key, instance: "" }), {
        _tag: "Read",
        description: later
      })
      // Another status, a body that is no description, and settings of a form this xrio does not read, as a later
      // Engine's may be, which the contract's description does not decode.
      const laterForm = { ...description, settings: { form: 2, values: {} } }
      for (
        const [status, body] of [
          [404, "{}"],
          [200, "not JSON"],
          [200, JSON.stringify({ data: laterForm, meta: { requestId: "r1" } })],
          // A body past its bound, cut as it passes it, is an answer read and not taken: not no answer.
          [200, JSON.stringify({ data: description, meta: { requestId: "x".repeat(70_000) } })]
        ] as const
      ) {
        const { url } = yield* answering(status, body)
        assert.deepStrictEqual(yield* EngineAsked.ask({ url, pid: 1, key, instance: "" }), { _tag: "Unreadable" })
      }
    }).pipe(Effect.scoped))

  it.live("reads the engine_outdated of an Engine older than its state directory's database, and no other 503", () =>
    Effect.gen(function*() {
      const outdated = new EngineOutdated({ message: "stop this older xrio", databaseVersion: 19, knownVersion: 18 })
      const { url } = yield* answering(503, JSON.stringify(toErrorBody(outdated, "r1")))
      assert.deepStrictEqual(yield* EngineAsked.ask({ url, pid: 1, key, instance: "" }), {
        _tag: "Outdated",
        error: outdated
      })
      for (const body of [JSON.stringify(toErrorBody(new Internal({ message: "inside" }))), "not JSON"]) {
        const other = yield* answering(503, body)
        assert.deepStrictEqual(yield* EngineAsked.ask({ url: other.url, pid: 1, key, instance: "" }), {
          _tag: "Unreadable"
        })
      }
    }).pipe(Effect.scoped))

  it.live(
    "gives no answer for an Engine that drops the request or does not answer within its bound",
    () =>
      Effect.gen(function*() {
        for (const withRequest of ["drop", "stall"] as const) {
          const url = yield* unanswering(withRequest)
          const began = Date.now()
          assert.deepStrictEqual(
            yield* EngineAsked.ask({ url, pid: 1, key, instance: "" }),
            { _tag: "NoAnswer" },
            withRequest
          )
          // Within its 2 s, and a margin for a loaded machine.
          assert.isBelow(Date.now() - began, 10_000, withRequest)
        }
      }).pipe(Effect.scoped),
    30_000
  )
})
