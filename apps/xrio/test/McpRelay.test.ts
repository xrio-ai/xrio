// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Jobs } from "@xrio-ai/engine"
import { Deferred, Effect, Fiber, Option, Schema } from "effect"
import * as Mcp from "../src/Mcp.ts"
import * as McpRelay from "../src/McpRelay.ts"
import * as McpSessions from "../src/McpSessions.ts"
import { heldReads } from "./HeldReads.ts"
import { idleEngine } from "./IdleEngine.ts"
import { logged } from "./Logged.ts"
import { openSession, type Send } from "./McpClient.ts"
import { key, withHandler } from "./RestClient.ts"

/** The relay's exchange with what `send` serves, as `xrio mcp`'s with the Engine, with the key. */
const exchangeOf = (send: Send): McpRelay.Exchange => {
  const sent = (method: "POST" | "DELETE", body: string | undefined, headers: Readonly<Record<string, string>>) =>
    Effect.promise(async () => {
      const response = await send(
        new Request(`http://127.0.0.1${Mcp.path}`, {
          method,
          headers: {
            authorization: `Bearer ${key}`,
            accept: "application/json, text/event-stream",
            ...(body === undefined ? {} : { "content-type": "application/json" }),
            ...headers
          },
          ...(body === undefined ? {} : { body })
        })
      )
      const answerHeaders: Record<string, string> = {}
      response.headers.forEach((value, name) => {
        answerHeaders[name] = value
      })
      return { status: response.status, headers: answerHeaders, body: await response.text() }
    })
  return {
    post: (body, headers) => sent("POST", body, headers),
    delete: (headers) => sent("DELETE", undefined, headers)
  }
}

/** What a client of the relay writes: a request, as a line. */
const requestLine = (id: number, method: string, params: unknown = {}) =>
  JSON.stringify({ jsonrpc: "2.0", id, method, params })

/** A client's `initialize`, under the id `id`. */
const initializeAs = (id: number) =>
  requestLine(id, "initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "xrio-tests", version: "1" }
  })
const initializeLine = initializeAs(1)
const initializedLine = JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })

/** Waits, on the live clock, until `condition` holds. */
const until = (condition: () => boolean) =>
  Effect.gen(function*() {
    while (!condition()) yield* Effect.sleep(5)
  })

/** A line, as standard input gives the relay one. */
const lineOf = (line: string): McpRelay.ReadLine => ({ _tag: "Line", line })

/** A JSON-RPC answer, as the relay writes one. */
const Answer = Schema.Struct({
  jsonrpc: Schema.Literal("2.0"),
  id: Schema.Union([Schema.Number, Schema.Null]),
  result: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(Schema.Struct({ code: Schema.Number, message: Schema.String }))
})
const decodeAnswer = Schema.decodeUnknownSync(Schema.fromJsonString(Answer))

/**
 * A line the relay wrote, as an answer, or none for one that is not, as an
 * Engine's response of another shape that the relay relays.
 */
const answerOf = Schema.decodeUnknownOption(Schema.fromJsonString(Answer))

/** A cancellation of the request `requestId`, as a client writes one. */
const cancellationOf = (requestId: number) =>
  JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId } })

/** The id of a request a test's exchange was given. */
const idOf = (body: string) =>
  Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ id: Schema.Number })))(body).id

/** The method of a message a test's exchange was given. */
const methodOf = (body: string) =>
  Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ method: Schema.String })))(body).method

/**
 * A relay of `exchange`, found by `connect` when one is given, the lines it
 * writes kept in order, and a way to hand it a line and wait for the answer
 * to the request `id`.
 */
const relayOf = (
  exchange: McpRelay.Exchange,
  options: {
    readonly connect?: Effect.Effect<McpRelay.Exchange, McpRelay.EngineGone | McpRelay.EngineRefused>
    readonly write?: (line: string) => Effect.Effect<void, McpRelay.OutputClosed>
    readonly endWaitMs?: number
    readonly deleteWaitMs?: number
  } = {}
) =>
  Effect.gen(function*() {
    const written: Array<string> = []
    const relay = yield* McpRelay.make({
      connect: options.connect ?? Effect.succeed(exchange),
      write: options.write ?? ((line) => Effect.sync(() => void written.push(line))),
      ...(options.endWaitMs === undefined ? {} : { endWaitMs: options.endWaitMs }),
      ...(options.deleteWaitMs === undefined ? {} : { deleteWaitMs: options.deleteWaitMs })
    })
    const answerTo = (id: number) =>
      written.flatMap((line) => Option.toArray(answerOf(line))).find((answer) => answer.id === id)
    const answered = (id: number) =>
      Effect.gen(function*() {
        let answer = answerTo(id)
        while (answer === undefined) {
          yield* Effect.sleep(5)
          answer = answerTo(id)
        }
        return answer
      })
    const asked = (line: string, id: number) => Effect.andThen(relay.line(lineOf(line)), answered(id))
    return { relay, written, asked, answered }
  })

/**
 * Runs `use` with a relay of the Engine's `/mcp`, through the Web handler of
 * what the stand-in Engine serves, on the live clock, the relay's waits
 * among it; `posted` keeps the body of each `POST` the relay sent, and the
 * answer each got, in order; `findings` counts the findings of the Engine,
 * the one at the relay's start among them. `before`, given a `POST`'s body,
 * runs before it is sent, so that a test can hold one on its way to the
 * Engine.
 */
const withRelay = <A>(
  use: (
    relayed: Effect.Success<ReturnType<typeof relayOf>>,
    engine: {
      readonly exchange: McpRelay.Exchange
      readonly posted: ReadonlyArray<{ readonly body: string; readonly answer: McpRelay.Answer }>
      readonly findings: () => number
    }
  ) => Effect.Effect<A, McpRelay.EngineGone | McpRelay.AnswerTooLong>,
  before: (body: string) => Effect.Effect<void> = () => Effect.void
) =>
  withHandler((send) =>
    Effect.runPromise(
      Effect.gen(function*() {
        const exchange = exchangeOf(send)
        const posted: Array<{ readonly body: string; readonly answer: McpRelay.Answer }> = []
        const counting: McpRelay.Exchange = {
          ...exchange,
          post: (body, headers) =>
            Effect.andThen(
              before(body),
              Effect.tap(
                exchange.post(body, headers),
                (answer) => Effect.sync(() => void posted.push({ body, answer }))
              )
            )
        }
        let findings = 0
        const connect = Effect.sync(() => {
          findings += 1
          return counting
        })
        return yield* use(yield* relayOf(counting, { connect }), { exchange, posted, findings: () => findings })
      }).pipe(Effect.scoped)
    )
  ).pipe(Effect.provide(idleEngine), Effect.scoped)

describe("xrio mcp's relay, against the Engine's /mcp", () => {
  it.live("relays an initialize, a list of the tools and a tool's refusal, each as a line of JSON-RPC alone", () =>
    Effect.gen(function*() {
      const { initialized, listed, refused, written, findings } = yield* withRelay((relayed, engine) =>
        Effect.gen(function*() {
          const first = yield* relayed.asked(initializeLine, 1)
          yield* relayed.relay.line(lineOf(initializedLine))
          const tools = yield* relayed.asked(requestLine(2, "tools/list"), 2)
          const refusal = yield* relayed.asked(
            requestLine(3, "tools/call", { name: "fetch", arguments: { url: "https://shop.example/", unknown: 1 } }),
            3
          )
          return {
            initialized: first,
            listed: tools,
            refused: refusal,
            written: [...relayed.written],
            findings: engine.findings()
          }
        })
      )
      assert.isDefined(initialized.result)
      const tools = Schema.decodeUnknownSync(
        Schema.Struct({ tools: Schema.Array(Schema.Struct({ name: Schema.String })) })
      )(
        listed.result
      )
      assert.deepStrictEqual(tools.tools.map((tool) => tool.name), ["search", "fetch", "map", "batch", "crawl", "job"])
      const result = Schema.decodeUnknownSync(Schema.Struct({
        isError: Schema.Boolean,
        content: Schema.Array(Schema.Struct({ text: Schema.optionalKey(Schema.String) }))
      }))(refused.result)
      assert.isTrue(result.isError)
      assert.include(result.content[0]?.text ?? "", "invalid_request")
      // Three answers and nothing else: the notification is answered 202, with nothing to write.
      assert.strictEqual(written.length, 3)
      for (const line of written) assert.notInclude(line, "\n")
      // The Engine's own answers, each read as its server's (`ServerAnswer`), kept it: the finding at the start, and the
      // one before the initialize, alone.
      assert.strictEqual(findings, 2)
    }))

  it.live("answers a notifications/initialized that has an id as the request it is, under its id, after the session is gone", () =>
    Effect.gen(function*() {
      const { refused, pinged, after, first } = yield* withRelay(({ relay, asked }, engine) =>
        Effect.gen(function*() {
          yield* asked(initializeLine, 1)
          yield* relay.line(lineOf(initializedLine))
          yield* asked(requestLine(2, "ping"), 2)
          const given = engine.posted[0]?.answer.headers
          yield* engine.exchange.delete({
            "mcp-session-id": given?.["mcp-session-id"] ?? "",
            "mcp-protocol-version": given?.["mcp-protocol-version"] ?? ""
          })
          const from = engine.posted.length
          // The method of the client's notification, with an id: a request, of a method the transport does not know.
          const refusal = yield* asked(requestLine(5, "notifications/initialized"), 5)
          const again = yield* asked(requestLine(6, "ping"), 6)
          return {
            refused: refusal,
            pinged: again,
            after: engine.posted.slice(from).map((each) => each.body),
            first: engine.posted[from]?.answer.status
          }
        })
      )
      assert.deepStrictEqual([refused.error?.code, pinged.result, first], [-32601, {}, 404])
      // The session opened again with the client's own notification, the one with no id, and the request sent again.
      assert.deepStrictEqual(after, [
        requestLine(5, "notifications/initialized"),
        initializeLine,
        initializedLine,
        requestLine(5, "notifications/initialized"),
        requestLine(6, "ping")
      ])
    }))

  it.live("opens the session again with the client's own initialize once the Engine has ended it, and sends the request again", () =>
    Effect.gen(function*() {
      const { pinged, methods } = yield* withRelay(({ relay, asked }, engine) =>
        Effect.gen(function*() {
          yield* asked(initializeLine, 1)
          yield* relay.line(lineOf(initializedLine))
          yield* asked(requestLine(2, "ping"), 2)
          // The relay's session, ended behind its back, as an Engine restarted without it would lack it.
          const given = engine.posted[0]?.answer.headers
          yield* engine.exchange.delete({
            "mcp-session-id": given?.["mcp-session-id"] ?? "",
            "mcp-protocol-version": given?.["mcp-protocol-version"] ?? ""
          })
          const again = yield* asked(requestLine(3, "ping"), 3)
          return {
            pinged: again,
            methods: engine.posted.map((each) => [methodOf(each.body), each.answer.status] as const)
          }
        })
      )
      assert.isDefined(pinged.result)
      // The ping's 404, the initialize and the notification again, and the ping once more.
      assert.deepStrictEqual(methods.slice(-4), [
        ["ping", 404],
        ["initialize", 200],
        ["notifications/initialized", 202],
        ["ping", 200]
      ])
    }))

  it.live("answers a refusal with no JSON-RPC message, as of a wrong key, with a JSON-RPC error under the request's id", () =>
    Effect.gen(function*() {
      const written = yield* withHandler((send) =>
        Effect.runPromise(
          Effect.gen(function*() {
            // An exchange with a wrong key, which the Engine refuses in the contract's error shape.
            const wrongKey: McpRelay.Exchange = {
              post: (body) =>
                Effect.promise(async () => {
                  const response = await send(
                    new Request(`http://127.0.0.1${Mcp.path}`, {
                      method: "POST",
                      headers: {
                        authorization: "Bearer xk_wrong",
                        accept: "application/json, text/event-stream",
                        "content-type": "application/json"
                      },
                      body
                    })
                  )
                  return {
                    status: response.status,
                    headers: { "content-type": "application/json" },
                    body: await response.text()
                  }
                }),
              delete: () => Effect.succeed(sessionEnded)
            }
            const { relay, asked, written: lines } = yield* relayOf(wrongKey)
            yield* asked(initializeLine, 1)
            yield* relay.line(lineOf(initializedLine))
            // The end waits for the messages in flight, the notification's among them.
            yield* relay.end
            return [...lines]
          }).pipe(Effect.scoped)
        )
      ).pipe(Effect.provide(idleEngine), Effect.scoped)
      // One line, the initialize's error; the notification, refused too, writes none.
      assert.strictEqual(written.length, 1)
      const answer = decodeAnswer(written[0] ?? "")
      assert.deepStrictEqual([answer.id, answer.error?.code], [1, McpRelay.relayErrorCode])
    }))

  it.live("answers a request with the Engine's own 503 when its session is gone and every other session is in use", () =>
    Effect.gen(function*() {
      const { batch, held, release, started } = yield* heldReads
      const { refused, engineSaid } = yield* withHandler((send) =>
        Effect.runPromise(
          Effect.gen(function*() {
            const exchange = exchangeOf(send)
            const posted: Array<McpRelay.Answer> = []
            const counting: McpRelay.Exchange = {
              ...exchange,
              post: (body, headers) =>
                Effect.tap(exchange.post(body, headers), (answer) => Effect.sync(() => void posted.push(answer)))
            }
            const { relay, asked } = yield* relayOf(counting)
            yield* asked(initializeLine, 1)
            yield* relay.line(lineOf(initializedLine))
            // The relay's session, ended behind its back once its notification is answered; then maxSessions others,
            // each with a job call in flight.
            yield* until(() => posted.length === 2)
            const given = posted[0]?.headers
            yield* exchange.delete({
              "mcp-session-id": given?.["mcp-session-id"] ?? "",
              "mcp-protocol-version": given?.["mcp-protocol-version"] ?? ""
            })
            const sessions = yield* Effect.promise(() =>
              Promise.all(Array.from({ length: McpSessions.maxSessions }, () => openSession(send)))
            )
            const calls = sessions.map((session) =>
              session.request("tools/call", { name: "job", arguments: { id: batch } })
            )
            yield* until(() => started() === McpSessions.maxSessions)
            // The ping finds its session gone; the reopening's initialize is refused, every other session in use.
            const answer = yield* asked(requestLine(2, "ping"), 2)
            release()
            yield* Effect.promise(() => Promise.all(calls))
            const atCapacity = posted.find((each) => each.status === 503)
            return { refused: answer, engineSaid: atCapacity === undefined ? undefined : decodeAnswer(atCapacity.body) }
          }).pipe(Effect.scoped)
        )
      ).pipe(Effect.provideService(Jobs.Jobs, held))
      // The Engine's own refusal, given whole: its words, the wait it gives among them, under the request's id.
      assert.isDefined(engineSaid?.error)
      assert.include(engineSaid?.error?.message ?? "", `The MCP server holds ${McpSessions.maxSessions} sessions`)
      assert.deepStrictEqual([refused.id, refused.error], [2, {
        code: McpRelay.relayErrorCode,
        message: engineSaid?.error?.message ?? ""
      }])
    }).pipe(Effect.provide(idleEngine), Effect.scoped))

  it.live("ends its session with a DELETE at its end", () =>
    Effect.gen(function*() {
      const after = yield* withRelay(({ relay, asked }, engine) =>
        Effect.gen(function*() {
          yield* asked(initializeLine, 1)
          yield* relay.line(lineOf(initializedLine))
          yield* relay.end
          const given = engine.posted[0]?.answer.headers
          return yield* engine.exchange.post(requestLine(9, "ping"), {
            "mcp-session-id": given?.["mcp-session-id"] ?? "",
            "mcp-protocol-version": given?.["mcp-protocol-version"] ?? ""
          })
        })
      )
      assert.strictEqual(after.status, 404)
    }))
})

/** The Engine's answer to a `DELETE` of a session it had: the transport's `204`. */
const sessionEnded: McpRelay.Answer = { status: 204, headers: {}, body: "" }

/** The Engine's refusal of a key it does not take, as one started again with a new key gives it. */
const keyRefused: McpRelay.Answer = {
  status: 401,
  headers: { "content-type": "application/json", "www-authenticate": "Bearer" },
  body: JSON.stringify({ error: { type: "unauthorized", message: "The request's key is not this Engine's" } })
}

/** An answer of a status the relay names nowhere, with a JSON-RPC message under the id `id`. */
const namedNowhere = (id: number): McpRelay.Answer => ({
  status: 207,
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ jsonrpc: "2.0", id, result: {} })
})

/** An exchange that answers each `POST` with what `answer` gives of its body, and counts what it is sent. */
const answering = (
  answer: (body: string, headers: Readonly<Record<string, string>>) => Effect.Effect<
    McpRelay.Answer,
    McpRelay.EngineGone | McpRelay.AnswerTooLong
  >
) => {
  const posted: Array<{ readonly body: string; readonly headers: Readonly<Record<string, string>> }> = []
  const deleted: Array<Readonly<Record<string, string>>> = []
  const exchange: McpRelay.Exchange = {
    post: (body, headers) =>
      Effect.suspend(() => {
        posted.push({ body, headers })
        return answer(body, headers)
      }),
    delete: (headers) =>
      Effect.sync(() => {
        deleted.push(headers)
        return sessionEnded
      })
  }
  return { exchange, posted, deleted }
}

/** An answer to an `initialize` that gives the session `id`. */
const initializedAs = (id: string): McpRelay.Answer => ({
  status: 200,
  headers: { "content-type": "application/json", "mcp-session-id": id, "mcp-protocol-version": "2025-11-25" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} })
})

/** An answer to the `initialize` `body` that gives the session `s-<its id>`, under its id. */
const initializedUnderItsId = (body: string): McpRelay.Answer => ({
  ...initializedAs(`s-${idOf(body)}`),
  body: JSON.stringify({ jsonrpc: "2.0", id: idOf(body), result: {} })
})

/** A JSON-RPC result under the id of the request `body`. */
const resultFor = (body: string): McpRelay.Answer => ({
  status: 200,
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(body).id, result: {} })
})

const mcpSessionGone: McpRelay.Answer = { status: 404, headers: {}, body: "" }

/** A `200` whose body is `message`, as JSON. */
const jsonRpcAnswer = (message: unknown): McpRelay.Answer => ({
  status: 200,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(message)
})

/** A client's call of the `crawl` tool with a webhook, under the id `id`. */
const crawlWithWebhook = (id: number) =>
  requestLine(id, "tools/call", {
    name: "crawl",
    arguments: { url: "https://shop.example/", webhook: { url: "https://hooks.example/" } }
  })

/** The Engine's refusal of an `initialize` with every session in use, as `McpSessions.maxSessions` gives it. */
const atCapacity: McpRelay.Answer = {
  status: 503,
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    error: { code: -32000, message: `The MCP server holds ${McpSessions.maxSessions} sessions` }
  })
}

describe("xrio mcp's relay, against the Engine's /mcp, cancelling", () => {
  it.live("answers a ping whose params are null, which the transport takes for none, when it is not cancelled", () =>
    Effect.gen(function*() {
      const pinged = yield* withRelay(({ asked, relay }) =>
        Effect.gen(function*() {
          yield* asked(initializeLine, 1)
          yield* relay.line(lineOf(initializedLine))
          return yield* asked(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping", params: null }), 2)
        })
      )
      assert.deepStrictEqual([pinged.result, pinged.error], [{}, undefined])
    }))

  it.live("stops a request whose params are null, which the transport runs, and none whose envelope it refuses under its id", () =>
    Effect.forEach(
      [
        { message: { jsonrpc: "2.0", id: 2, method: "ping", params: null }, refusedWith: undefined },
        { message: { id: 2, method: "ping" }, refusedWith: -32600 },
        { message: { jsonrpc: "2.0", id: 2, method: "ping", params: [] }, refusedWith: -32602 },
        { message: { jsonrpc: "2.0", id: 2, method: "ping", params: 3 }, refusedWith: -32602 }
      ],
      ({ message, refusedWith }) =>
        Effect.gen(function*() {
          const line = JSON.stringify(message)
          const gate = yield* Deferred.make<void>()
          let reached = false
          let stopped = false
          // The message is held on its way to the Engine, as one whose POST has not arrived, until it is let go.
          const before = (body: string) =>
            body === line
              ? Effect.suspend(() => {
                reached = true
                return Deferred.await(gate).pipe(Effect.onInterrupt(() => Effect.sync(() => stopped = true)))
              })
              : Effect.void
          const { answer, written } = yield* withRelay((relayed, engine) =>
            Effect.gen(function*() {
              yield* relayed.asked(initializeLine, 1)
              yield* relayed.relay.line(lineOf(initializedLine))
              yield* relayed.relay.line(lineOf(line))
              yield* until(() => reached)
              yield* relayed.relay.line(lineOf(cancellationOf(2)))
              yield* until(() => engine.posted.some((each) => each.body === cancellationOf(2)))
              yield* Deferred.succeed(gate, undefined)
              const got = refusedWith === undefined
                ? yield* Effect.as(Effect.sleep(50), undefined)
                : Option.getOrUndefined(yield* relayed.answered(2).pipe(Effect.timeoutOption(2_000)))
              return { answer: got, written: [...relayed.written] }
            }), before)
          if (refusedWith === undefined) {
            // Stopped, and nothing of it written.
            assert.deepStrictEqual(
              [
                stopped,
                written.map((each) => decodeAnswer(each)).filter((each) => each.id === 2)
              ],
              [true, []],
              line
            )
          } else {
            assert.deepStrictEqual([stopped, answer?.error?.code], [false, refusedWith], line)
          }
        }).pipe(Effect.orDie),
      { discard: true }
    ))
})

describe("xrio mcp's relay, on a stand-in exchange", () => {
  it.live("holds requests that come while the session is opened again until it is, each then sent on the new one", () =>
    Effect.gen(function*() {
      const gate = yield* Deferred.make<void>()
      let initializes = 0
      const { exchange, posted } = answering((body, headers) => {
        if (methodOf(body) === "initialize") {
          initializes++
          return initializes === 1
            ? Effect.succeed(initializedAs("s-1"))
            : Effect.as(Deferred.await(gate), initializedAs("s-2"))
        }
        if (methodOf(body) === "notifications/initialized") {
          return Effect.succeed({ status: 202, headers: {}, body: "" })
        }
        return Effect.succeed(headers["mcp-session-id"] === "s-1" ? mcpSessionGone : resultFor(body))
      })
      const { relay, asked, answered } = yield* relayOf(exchange)
      yield* asked(initializeLine, 1)
      yield* relay.line(lineOf(initializedLine))
      yield* relay.line(lineOf(requestLine(2, "ping")))
      yield* until(() => initializes === 2)
      // A second request while the first's reopening waits.
      yield* relay.line(lineOf(requestLine(3, "ping")))
      yield* Effect.sleep(30)
      yield* Deferred.succeed(gate, undefined)
      const [second, third] = [yield* answered(2), yield* answered(3)]
      assert.isDefined(second.result)
      assert.isDefined(third.result)
      // One reopening, and no request sent with no session.
      assert.strictEqual(initializes, 2)
      const pings = posted.filter((each) => methodOf(each.body) === "ping")
      assert.isTrue(pings.every((each) => each.headers["mcp-session-id"] !== undefined))
    }))

  it.live("gives each request that waited on a reopening that failed its refusal under its own id, and tries again on the next", () =>
    Effect.gen(function*() {
      const gate = yield* Deferred.make<void>()
      let initializes = 0
      const { exchange } = answering((body, headers) => {
        if (methodOf(body) === "initialize") {
          initializes++
          if (initializes === 1) return Effect.succeed(initializedAs("s-1"))
          if (initializes === 2) return Effect.as(Deferred.await(gate), atCapacity)
          return Effect.succeed(initializedAs("s-3"))
        }
        if (methodOf(body) === "notifications/initialized") {
          return Effect.succeed({ status: 202, headers: {}, body: "" })
        }
        return Effect.succeed(headers["mcp-session-id"] === "s-3" ? resultFor(body) : mcpSessionGone)
      })
      const { relay, asked, answered } = yield* relayOf(exchange)
      yield* asked(initializeLine, 1)
      yield* relay.line(lineOf(initializedLine))
      // The first finds the session gone, and its reopening waits on the gate; the second comes while it waits.
      yield* relay.line(lineOf(requestLine(2, "ping")))
      yield* until(() => initializes === 2)
      yield* relay.line(lineOf(requestLine(3, "ping")))
      yield* Deferred.succeed(gate, undefined)
      const refusals = [yield* answered(2), yield* answered(3)]
      const later = yield* asked(requestLine(4, "ping"), 4)
      assert.deepStrictEqual(
        refusals.map((each) => [each.id, each.error]),
        [2, 3].map((id) => [id, {
          code: McpRelay.relayErrorCode,
          message: `The MCP server holds ${McpSessions.maxSessions} sessions`
        }])
      )
      assert.isDefined(later.result)
      assert.strictEqual(initializes, 3)
    }))

  it.live("finds or starts the Engine again once when it cannot be reached, and sends the message again", () =>
    Effect.gen(function*() {
      let connects = 0
      const gone = answering(() =>
        Effect.fail(new McpRelay.EngineGone({ reason: "connection refused", mayHaveArrived: false }))
      )
      const back = answering(() => Effect.succeed(initializedAs("s-1")))
      // The Engine found at the start, and again before the initialize, has stopped by the time the initialize is sent.
      const connect = Effect.sync(() => (connects++ < 2 ? gone.exchange : back.exchange))
      const { asked } = yield* relayOf(gone.exchange, { connect })
      const answer = yield* asked(initializeLine, 1)
      assert.deepStrictEqual([connects, gone.posted.length, back.posted.length], [3, 1, 1])
      assert.isDefined(answer.result)
    }))

  it.live("finds the Engine again once for every request that found it gone together", () =>
    Effect.gen(function*() {
      let connects = 0
      const gate = yield* Deferred.make<void>()
      const gone = answering(() =>
        Effect.fail(new McpRelay.EngineGone({ reason: "connection refused", mayHaveArrived: false }))
      )
      const back = answering((body) => Effect.succeed(resultFor(body)))
      const connect = Effect.suspend(() =>
        connects++ === 0 ? Effect.succeed(gone.exchange) : Effect.as(Deferred.await(gate), back.exchange)
      )
      const { relay, answered } = yield* relayOf(gone.exchange, { connect })
      for (const id of [2, 3, 4]) yield* relay.line(lineOf(requestLine(id, "ping")))
      // Each ping either found the Engine gone itself, or came while it was being found again, and waits for that.
      yield* until(() => connects === 2)
      yield* Deferred.succeed(gate, undefined)
      for (const id of [2, 3, 4]) yield* answered(id)
      assert.deepStrictEqual([connects, back.posted.length], [2, 3])
    }))

  it.live("sends no message again that may have reached the Engine, answering it with an error under its id", () =>
    Effect.gen(function*() {
      let connects = 0
      const { exchange, posted } = answering(() =>
        Effect.fail(new McpRelay.EngineGone({ reason: "socket hang up", mayHaveArrived: true }))
      )
      const connect = Effect.sync(() => {
        connects++
        return exchange
      })
      const { asked } = yield* relayOf(exchange, { connect })
      const answer = yield* asked(
        requestLine(5, "tools/call", { name: "batch", arguments: { urls: ["https://shop.example/"] } }),
        5
      )
      assert.deepStrictEqual([connects, posted.length], [1, 1])
      assert.strictEqual(answer.error?.code, McpRelay.relayErrorCode)
      assert.include(answer.error?.message ?? "", "xrio mcp does not send again")
    }))

  it.live("stops a request in flight when the client cancels it, aborting its POST, and sends the cancellation on", () =>
    Effect.gen(function*() {
      let stopped = false
      let stoppedBeforeCancel = false
      const call = requestLine(5, "tools/call", { name: "fetch", arguments: { url: "https://shop.example/" } })
      const cancel = JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: 5, reason: "The user stopped it", _meta: {} }
      })
      // The call's POST does not come back, as one still on its way to the Engine; its stop is seen, and whether
      // it came before the cancellation was posted.
      const { exchange, posted } = answering((body) => {
        if (body === call) return Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => stopped = true)))
        if (body === cancel) stoppedBeforeCancel = stopped
        return Effect.succeed(
          methodOf(body) === "initialize" ? initializedAs("s-1") : { status: 202, headers: {}, body: "" }
        )
      })
      const { relay, asked, written } = yield* relayOf(exchange)
      yield* asked(initializeLine, 1)
      yield* relay.line(lineOf(call))
      yield* until(() => posted.some((each) => each.body === call))
      yield* relay.line(lineOf(cancel))
      yield* until(() => posted.some((each) => each.body === cancel))
      // Time for an answer to the call to be written, were one.
      yield* Effect.sleep(30)
      assert.deepStrictEqual([stopped, stoppedBeforeCancel], [true, true])
      assert.isUndefined(written.map((line) => decodeAnswer(line)).find((answer) => answer.id === 5))
    }))

  it.live("opens the session again for the others when the request whose reopening they wait on is cancelled", () =>
    Effect.gen(function*() {
      const gate = yield* Deferred.make<void>()
      let initializes = 0
      const { exchange } = answering((body, headers) => {
        if (methodOf(body) === "initialize") {
          initializes++
          return initializes === 1
            ? Effect.succeed(initializedAs("s-1"))
            : Effect.as(Deferred.await(gate), initializedAs("s-2"))
        }
        if (methodOf(body).startsWith("notifications/")) return Effect.succeed({ status: 202, headers: {}, body: "" })
        return Effect.succeed(headers["mcp-session-id"] === "s-2" ? resultFor(body) : mcpSessionGone)
      })
      const { relay, asked, answered, written } = yield* relayOf(exchange)
      yield* asked(initializeLine, 1)
      yield* relay.line(lineOf(initializedLine))
      // The first ping finds the session gone and begins the reopening, which waits; a second waits on it; then
      // the first is cancelled.
      yield* relay.line(lineOf(requestLine(2, "ping")))
      yield* until(() => initializes === 2)
      yield* relay.line(lineOf(requestLine(3, "ping")))
      yield* relay.line(
        lineOf(cancellationOf(2))
      )
      yield* Deferred.succeed(gate, undefined)
      const third = yield* answered(3).pipe(Effect.timeout(2_000))
      assert.deepStrictEqual([third.result, initializes], [{}, 2])
      assert.isUndefined(written.map((line) => decodeAnswer(line)).find((answer) => answer.id === 2))
    }))

  it.live("finds the Engine again for the others when the request whose reconnect they wait on is cancelled", () =>
    Effect.gen(function*() {
      const gate = yield* Deferred.make<void>()
      let connects = 0
      const gone = answering((body) =>
        methodOf(body) === "notifications/cancelled"
          ? Effect.succeed({ status: 202, headers: {}, body: "" })
          : Effect.fail(new McpRelay.EngineGone({ reason: "connection refused", mayHaveArrived: false }))
      )
      const back = answering((body) =>
        Effect.succeed(
          methodOf(body) === "notifications/cancelled" ? { status: 202, headers: {}, body: "" } : resultFor(body)
        )
      )
      const connect = Effect.suspend(() =>
        connects++ === 0 ? Effect.succeed(gone.exchange) : Effect.as(Deferred.await(gate), back.exchange)
      )
      const { relay, answered, written } = yield* relayOf(gone.exchange, { connect })
      // The first ping begins finding the Engine again, which waits; a second waits on it, sent nowhere meanwhile;
      // then the first is cancelled.
      yield* relay.line(lineOf(requestLine(2, "ping")))
      yield* until(() => connects === 2)
      yield* relay.line(lineOf(requestLine(3, "ping")))
      yield* relay.line(
        lineOf(cancellationOf(2))
      )
      yield* Deferred.succeed(gate, undefined)
      const third = yield* answered(3).pipe(Effect.timeout(2_000))
      // The cancellation reached the Engine found again, and nothing after the finding began reached the one gone.
      yield* until(() => back.posted.some((each) => methodOf(each.body) === "notifications/cancelled")).pipe(
        Effect.timeout(2_000)
      )
      assert.deepStrictEqual([third.result, connects, gone.posted.length], [{}, 2, 1])
      assert.isUndefined(written.map((line) => decodeAnswer(line)).find((answer) => answer.id === 2))
    }))

  it.live("stops a cancelled request though every room in flight is held, without waiting for one", () =>
    Effect.gen(function*() {
      const release = yield* Deferred.make<void>()
      const stopped: Array<unknown> = []
      const held = answering((body) =>
        methodOf(body) === "notifications/cancelled"
          ? Effect.succeed({ status: 202, headers: {}, body: "" })
          : Effect.as(Deferred.await(release), resultFor(body)).pipe(
            Effect.onInterrupt(() => Effect.sync(() => void stopped.push(idOf(body))))
          )
      )
      const { relay } = yield* relayOf(held.exchange)
      for (let index = 0; index < McpRelay.maxInFlight; index++) {
        yield* relay.line(lineOf(requestLine(10 + index, "ping")))
      }
      yield* until(() => held.posted.length === McpRelay.maxInFlight)
      // With every room held, the cancellation stops the request it names before it waits for room, which that
      // stop frees: it is handed on well before any held request ends.
      const cancelling = yield* Effect.forkChild(relay.line(
        lineOf(cancellationOf(12))
      ))
      const handedOn = yield* Fiber.join(cancelling).pipe(Effect.timeoutOption(1_000))
      const stoppedAtOnce = [...stopped]
      yield* Deferred.succeed(release, undefined)
      yield* until(() => held.posted.some((each) => methodOf(each.body) === "notifications/cancelled"))
      assert.deepStrictEqual([handedOn._tag, stoppedAtOnce], ["Some", [12]])
    }))

  it.live("stops nothing for a message of the cancellation's method that is not a valid cancellation", () =>
    Effect.forEach(
      [
        { jsonrpc: "2.0", id: 9, method: "notifications/cancelled", params: { requestId: 2 } },
        { method: "notifications/cancelled", params: { requestId: 2 } },
        { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2, reason: true } },
        { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2, _meta: "x" } },
        { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: [2] } }
      ],
      (message) =>
        Effect.gen(function*() {
          const release = yield* Deferred.make<void>()
          let stopped = false
          const { exchange, posted } = answering((body) =>
            methodOf(body) === "ping"
              ? Effect.as(Deferred.await(release), resultFor(body)).pipe(
                Effect.onInterrupt(() => Effect.sync(() => stopped = true))
              )
              : Effect.succeed({ status: 202, headers: {}, body: "" })
          )
          const { relay, answered } = yield* relayOf(exchange)
          yield* relay.line(lineOf(requestLine(2, "ping")))
          yield* until(() => posted.length === 1)
          const notCancellation = JSON.stringify(message)
          yield* relay.line(lineOf(notCancellation))
          yield* until(() => posted.some((each) => each.body === notCancellation))
          yield* Deferred.succeed(release, undefined)
          const pinged = yield* answered(2).pipe(Effect.timeout(2_000))
          assert.deepStrictEqual([stopped, pinged.result], [false, {}], notCancellation)
        }),
      { discard: true }
    ))

  it.live("stops nothing for a cancellation whose requestId is past a number's range, which reads as Infinity", () =>
    Effect.gen(function*() {
      const release = yield* Deferred.make<void>()
      let stopped = false
      // Both written as a client writes them: `1e400` is a JSON number, which `JSON.stringify` cannot give.
      const ping = `{"jsonrpc":"2.0","id":1e400,"method":"ping"}`
      const cancel = `{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":1e400}}`
      const { exchange, posted } = answering((body) =>
        body === ping
          ? Effect.as(Deferred.await(release), { status: 202, headers: {}, body: "" }).pipe(
            Effect.onInterrupt(() => Effect.sync(() => stopped = true))
          )
          : Effect.succeed({ status: 202, headers: {}, body: "" })
      )
      const { relay } = yield* relayOf(exchange)
      yield* relay.line(lineOf(ping))
      yield* until(() => posted.length === 1)
      yield* relay.line(lineOf(cancel))
      yield* until(() => posted.some((each) => each.body === cancel))
      yield* Deferred.succeed(release, undefined)
      assert.isFalse(stopped)
    }))

  it.live("answers a line that is not UTF-8 with the parse error, sends it nowhere, and stops nothing for it", () =>
    Effect.gen(function*() {
      const release = yield* Deferred.make<void>()
      let stopped = false
      const { exchange, posted } = answering((body) =>
        methodOf(body) === "ping"
          ? Effect.as(Deferred.await(release), resultFor(body)).pipe(
            Effect.onInterrupt(() => Effect.sync(() => stopped = true))
          )
          : Effect.succeed({ status: 202, headers: {}, body: "" })
      )
      const { relay, answered, written } = yield* relayOf(exchange)
      yield* relay.line(lineOf(requestLine(2, "ping")))
      yield* until(() => posted.length === 1)
      // A cancellation of it whose reason holds a byte that is not UTF-8, read as standard input gives it.
      const cancel = encode(cancellationOf(2).replace("{\"requestId\":2}", "{\"requestId\":2,\"reason\":\"\u0000\"}"))
      const bytes = Uint8Array.from([...cancel, 10].map((byte) => (byte === 0 ? 0xff : byte)))
      for (const read of McpRelay.makeLineReader().push(bytes)) yield* relay.line(read)
      yield* until(() => written.includes(McpRelay.notTextLine))
      yield* Deferred.succeed(release, undefined)
      const pinged = yield* answered(2).pipe(Effect.timeout(2_000))
      assert.deepStrictEqual([stopped, pinged.result, posted.length], [false, {}, 1])
    }))

  it.live("stops neither the initialize nor a response of the client's that a cancellation names", () =>
    Effect.gen(function*() {
      const release = yield* Deferred.make<void>()
      const stopped: Array<string> = []
      const response = JSON.stringify({ jsonrpc: "2.0", id: 7, result: {} })
      const held = (name: string, answer: McpRelay.Answer) =>
        Effect.as(Deferred.await(release), answer).pipe(
          Effect.onInterrupt(() => Effect.sync(() => void stopped.push(name)))
        )
      const { exchange, posted } = answering((body) => {
        if (body === initializeLine) return held("initialize", initializedAs("s-1"))
        return Effect.succeed({ status: 202, headers: {}, body: "" })
      })
      const { relay, answered } = yield* relayOf(exchange)
      yield* relay.line(lineOf(initializeLine))
      yield* until(() => posted.length === 1)
      // The cancellation waits while the `initialize` is answered, and is posted once it is.
      yield* relay.line(lineOf(cancellationOf(1)))
      yield* Deferred.succeed(release, undefined)
      const initialized = yield* answered(1).pipe(Effect.timeout(2_000))
      yield* until(() => posted.some((each) => each.body === cancellationOf(1)))
      // A response the client sends, as to a request of the server's, has an id but is no request.
      const again = yield* Deferred.make<void>()
      const { exchange: second, posted: secondPosted } = answering((body) =>
        body === response
          ? Effect.as(Deferred.await(again), { status: 202, headers: {}, body: "" }).pipe(
            Effect.onInterrupt(() => Effect.sync(() => void stopped.push("response")))
          )
          : Effect.succeed({ status: 202, headers: {}, body: "" })
      )
      const { relay: other } = yield* relayOf(second)
      yield* other.line(lineOf(response))
      yield* until(() => secondPosted.length === 1)
      yield* other.line(lineOf(cancellationOf(7)))
      yield* until(() => secondPosted.some((each) => each.body === cancellationOf(7)))
      yield* Deferred.succeed(again, undefined)
      assert.deepStrictEqual([initialized.result, stopped], [{}, []])
    }))

  it.live("answers an answer past its bound with an error that names the bound", () =>
    Effect.gen(function*() {
      const { exchange } = answering(() => Effect.fail(new McpRelay.AnswerTooLong({ maxBytes: 128 })))
      const { asked } = yield* relayOf(exchange)
      const answer = yield* asked(requestLine(6, "tools/call"), 6)
      assert.strictEqual(answer.error?.code, McpRelay.relayErrorCode)
      assert.include(answer.error?.message ?? "", "longer than the 128 bytes xrio mcp reads of one")
    }))

  it.live("at its end, stops a message still in flight after its wait, writes nothing of it, and ends the session", () =>
    Effect.gen(function*() {
      const release = yield* Deferred.make<void>()
      const { exchange, posted, deleted } = answering((body) =>
        methodOf(body) === "initialize"
          ? Effect.succeed(initializedAs("s-1"))
          : Effect.as(Deferred.await(release), resultFor(body))
      )
      const { relay, asked, written } = yield* relayOf(exchange, { endWaitMs: 50 })
      yield* asked(initializeLine, 1)
      yield* relay.line(lineOf(requestLine(7, "tools/call")))
      yield* until(() => posted.length === 2)
      yield* relay.end
      // Its answer comes after the end: the message was stopped, so nothing of it is written.
      yield* Deferred.succeed(release, undefined)
      yield* Effect.sleep(30)
      assert.strictEqual(posted.length, 2)
      assert.isUndefined(written.map((line) => decodeAnswer(line)).find((answer) => answer.id === 7))
      assert.deepStrictEqual(deleted, [{ "mcp-session-id": "s-1", "mcp-protocol-version": "2025-11-25" }])
    }))

  it.live("holds at most maxInFlight messages in flight, the next waiting until one ends", () =>
    Effect.gen(function*() {
      const release = yield* Deferred.make<void>()
      const held = answering((body) => Effect.as(Deferred.await(release), resultFor(body)))
      const { relay } = yield* relayOf(held.exchange)
      for (let index = 0; index < McpRelay.maxInFlight; index++) {
        yield* relay.line(lineOf(requestLine(10 + index, "ping")))
      }
      yield* until(() => held.posted.length === McpRelay.maxInFlight)
      const next = yield* Effect.forkChild(relay.line(lineOf(requestLine(99, "ping"))))
      // The next is not handed on while every room is held: it waits however long it is given.
      const waited = yield* Fiber.join(next).pipe(Effect.timeoutOption(50))
      const whileHeld = held.posted.length
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(next)
      yield* until(() => held.posted.length === McpRelay.maxInFlight + 1)
      assert.deepStrictEqual([waited._tag, whileHeld], ["None", McpRelay.maxInFlight])
    }))

  it.live("sends no line after its end, one that waited for room among them", () =>
    Effect.gen(function*() {
      const release = yield* Deferred.make<void>()
      const held = answering((body) => Effect.as(Deferred.await(release), resultFor(body)))
      const { relay } = yield* relayOf(held.exchange, { endWaitMs: 50 })
      for (let index = 0; index < McpRelay.maxInFlight; index++) {
        yield* relay.line(lineOf(requestLine(10 + index, "ping")))
      }
      yield* until(() => held.posted.length === McpRelay.maxInFlight)
      // One waits for room as the relay ends, and one comes after its end.
      const waiting = yield* Effect.forkChild(relay.line(lineOf(requestLine(98, "ping"))))
      // Time for it to begin waiting for room before the end.
      yield* Effect.sleep(20)
      yield* relay.end
      yield* Fiber.join(waiting)
      yield* relay.line(lineOf(requestLine(99, "ping")))
      yield* Deferred.succeed(release, undefined)
      // Time for either to be posted, were it sent.
      yield* Effect.sleep(30)
      assert.strictEqual(held.posted.length, McpRelay.maxInFlight)
    }))

  it.live("bounds by the end's wait a line past its bound whose answer standard output holds", () =>
    Effect.gen(function*() {
      const { exchange } = answering(() => Effect.succeed(initializedAs("s-1")))
      const { relay } = yield* relayOf(exchange, { write: () => Effect.never, endWaitMs: 50 })
      // Handed on at once, though its parse error is never written; and the end comes past its wait.
      yield* relay.line({ _tag: "TooLong" }).pipe(Effect.timeout(1_000))
      const ended = yield* relay.end.pipe(Effect.timeoutOption(1_000))
      assert.isTrue(ended._tag === "Some")
    }))

  it.live("answers a line past its bound with JSON-RPC's parse error, with no id, and sends nothing", () =>
    Effect.gen(function*() {
      const { exchange, posted } = answering(() => Effect.succeed(initializedAs("s-1")))
      const { relay, written } = yield* relayOf(exchange)
      yield* relay.line({ _tag: "TooLong" })
      yield* until(() => written.length === 1)
      assert.deepStrictEqual(written, [McpRelay.tooLongLine])
      assert.strictEqual(posted.length, 0)
      assert.strictEqual(decodeAnswer(written[0] ?? "").error?.code, -32700)
    }))

  it.live("ends once standard output cannot be written", () =>
    Effect.gen(function*() {
      const { exchange } = answering(() => Effect.succeed(initializedAs("s-1")))
      const { relay } = yield* relayOf(exchange, {
        write: () => Effect.fail(new McpRelay.OutputClosed({ reason: "EPIPE" }))
      })
      yield* relay.line(lineOf(initializeLine))
      const closed = yield* Effect.flip(relay.closed)
      assert.strictEqual(closed.reason, "EPIPE")
    }))
})

/** `exchange`, as one of two exchanges with the same Engine. */
const onOneEngine = (exchange: McpRelay.Exchange): McpRelay.Exchange => ({
  ...exchange,
  engine: { pid: 1, url: "http://127.0.0.1:1", instance: "i-1" }
})

/**
 * An exchange whose first session, `s-1`, is gone once the client has
 * initialized: a request on it is the transport's `404`, and a reopening
 * gives `s-2`, on which each request is answered.
 */
const endedOnce = () => {
  let initializes = 0
  return answering((body, headers) => {
    if (methodOf(body) === "initialize") return Effect.succeed(initializedAs(`s-${++initializes}`))
    if (headers["mcp-session-id"] === "s-1") return Effect.succeed(mcpSessionGone)
    if (methodOf(body) === "notifications/initialized") return Effect.succeed({ status: 202, headers: {}, body: "" })
    return Effect.succeed(resultFor(body))
  })
}

describe("xrio mcp's relay, when the MCP session is gone", () => {
  it.live("does not send again a call that starts a job, a Batch or a Crawl, which may have run, and answers it saying so", () =>
    Effect.gen(function*() {
      for (
        const [tool, args] of [
          ["batch", { urls: ["https://shop.example/"] }],
          ["crawl", { url: "https://shop.example/" }]
        ] as const
      ) {
        const { exchange, posted } = endedOnce()
        const { asked } = yield* relayOf(exchange)
        yield* asked(initializeLine, 1)
        const call = requestLine(4, "tools/call", { name: tool, arguments: args })
        const answer = yield* asked(call, 4)
        assert.strictEqual(answer.error?.code, McpRelay.relayErrorCode, tool)
        assert.include(answer.error?.message ?? "", `this ${tool} call was sent, so it may have run`)
        assert.include(answer.error?.message ?? "", "look for its job, or call it again")
        assert.strictEqual(posted.filter((each) => each.body === call).length, 1, tool)
      }
    }))

  it.live("finds the Engine again before it opens a session again, so that one that took the address is checked first", () =>
    Effect.gen(function*() {
      let connects = 0
      let replaced = false
      // An Engine on one address, replaced on it by another, which has no session `s-1`, as one restarted.
      const engine = answering((body, headers) =>
        Effect.succeed(
          methodOf(body) === "initialize"
            ? initializedAs("s-1")
            : replaced && headers["mcp-session-id"] === "s-1"
            ? mcpSessionGone
            : resultFor(body)
        )
      )
      // The finding again refuses the replacement, as `xrio mcp`'s refuses one that signs with another secret.
      const refusal = "The running Engine runs with other settings than this command's: webhookSecret"
      const connect = Effect.suspend(() =>
        connects++ < 2
          ? Effect.succeed(engine.exchange)
          : Effect.fail(new McpRelay.EngineRefused({ reason: refusal }))
      )
      const { asked } = yield* relayOf(engine.exchange, { connect })
      yield* asked(initializeLine, 1)
      assert.isDefined((yield* asked(requestLine(2, "ping"), 2)).result)
      replaced = true
      const answer = yield* asked(requestLine(3, "ping"), 3)
      // The client starts over, and then calls a Crawl with a webhook: each finds the Engine again, and is refused.
      const restarted = yield* asked(initializeAs(4), 4)
      const crawl = crawlWithWebhook(5)
      const crawled = yield* asked(crawl, 5)
      for (const refused of [answer, restarted, crawled]) {
        assert.strictEqual(refused.error?.code, McpRelay.relayErrorCode)
        // The refusal reads as its own reason: the Engine was reached, and refused.
        assert.strictEqual(refused.error?.message, refusal)
      }
      assert.strictEqual(connects, 5)
      // No session was opened on the replacement, and the Crawl never reached it.
      assert.strictEqual(engine.posted.filter((each) => methodOf(each.body) === "initialize").length, 1)
      assert.isFalse(engine.posted.some((each) => each.body === crawl))
    }))

  it.live("finds the Engine again before a client's first initialize, so that one that took the address since the relay started is checked first", () =>
    Effect.gen(function*() {
      let connects = 0
      const engine = answering((body) =>
        Effect.succeed(methodOf(body) === "initialize" ? initializedAs("s-1") : resultFor(body))
      )
      // Once the relay has found its Engine, and before the client's first message, a command of a newer release
      // replaces that Engine on its address: the finding again refuses the replacement, as `xrio mcp`'s refuses an
      // Engine of another release it cannot start again.
      const refusal = "The Engine on /tmp/state runs xrio 0.2.0, and this command is xrio 0.1.0"
      const connect = Effect.suspend(() =>
        connects++ === 0
          ? Effect.succeed(engine.exchange)
          : Effect.fail(new McpRelay.EngineRefused({ reason: refusal }))
      )
      const { relay, asked } = yield* relayOf(engine.exchange, { connect })
      const initialized = yield* asked(initializeLine, 1)
      assert.strictEqual(initialized.error?.code, McpRelay.relayErrorCode)
      assert.strictEqual(initialized.error?.message, refusal)
      assert.strictEqual(connects, 2)
      // The replacement got no initialize, nor, at the end, a DELETE.
      yield* relay.end
      assert.deepStrictEqual(engine.posted, [])
      assert.deepStrictEqual(engine.deleted, [])
    }))

  it.live("finds the Engine again before a client's later initialize, though nothing failed since the last finding", () =>
    Effect.gen(function*() {
      let connects = 0
      const engine = answering((body) =>
        Effect.succeed(methodOf(body) === "initialize" ? initializedAs("s-1") : resultFor(body))
      )
      // The Engine was replaced on its address, with no 404 between: its finding refuses it.
      const refusal = "The running Engine runs with other settings than this command's: webhookSecret"
      const connect = Effect.suspend(() =>
        connects++ < 2
          ? Effect.succeed(engine.exchange)
          : Effect.fail(new McpRelay.EngineRefused({ reason: refusal }))
      )
      const { relay, asked } = yield* relayOf(engine.exchange, { connect })
      assert.isDefined((yield* asked(initializeLine, 1)).result)
      // The first initialize found the Engine again, and its check passed.
      assert.strictEqual(connects, 2)
      assert.isDefined((yield* asked(requestLine(2, "ping"), 2)).result)
      const restarted = yield* asked(initializeAs(3), 3)
      // The session of the first initialize is still held; a Crawl on it finds the Engine again, and is refused.
      const crawl = crawlWithWebhook(4)
      const crawled = yield* asked(crawl, 4)
      for (const refused of [restarted, crawled]) {
        assert.strictEqual(refused.error?.code, McpRelay.relayErrorCode)
        assert.strictEqual(refused.error?.message, refusal)
      }
      assert.strictEqual(connects, 4)
      // The refused Engine got neither the initialize nor the Crawl, nor, at the end, the session's DELETE.
      yield* relay.end
      assert.strictEqual(engine.posted.filter((each) => methodOf(each.body) === "initialize").length, 1)
      assert.isFalse(engine.posted.some((each) => each.body === crawl))
      assert.deepStrictEqual(engine.deleted, [])
    }))

  it.live("sends nothing on the exchange it held while the Engine is found again, so that one whose check is pending gets nothing", () =>
    Effect.gen(function*() {
      let connects = 0
      let failed = false
      const verdict = yield* Deferred.make<void>()
      // The Engine stops before the client's first message, and another takes its address, whose check is held.
      const engine = answering((body) => {
        if (methodOf(body) !== "initialize" && !failed) {
          failed = true
          return Effect.fail(new McpRelay.EngineGone({ reason: "connection refused", mayHaveArrived: false }))
        }
        return Effect.succeed(methodOf(body) === "initialize" ? initializedAs("s-1") : resultFor(body))
      })
      const refusal = "The running Engine runs with other settings than this command's: webhookSecret"
      const connect = Effect.suspend(() =>
        connects++ === 0
          ? Effect.succeed(engine.exchange)
          : Effect.andThen(Deferred.await(verdict), Effect.fail(new McpRelay.EngineRefused({ reason: refusal })))
      )
      const { relay, answered } = yield* relayOf(engine.exchange, { connect })
      yield* relay.line(lineOf(requestLine(1, "ping")))
      yield* until(() => connects === 2)
      const crawl = crawlWithWebhook(3)
      yield* relay.line(lineOf(initializeAs(2)))
      yield* relay.line(lineOf(crawl))
      // Time enough for a message sent on the exchange held before to reach the Engine, before the check refuses it.
      yield* Effect.sleep(50)
      yield* Deferred.succeed(verdict, undefined)
      for (const id of [1, 2, 3]) {
        const refused = yield* answered(id)
        assert.strictEqual(refused.error?.code, McpRelay.relayErrorCode)
        assert.strictEqual(refused.error?.message, refusal)
      }
      assert.isFalse(engine.posted.some((each) => methodOf(each.body) === "initialize" || each.body === crawl))
    }))

  it.live("finds the Engine before a client's first initialize when a finding was refused before it", () =>
    Effect.gen(function*() {
      let connects = 0
      let failed = false
      // The Engine stops before the client's first message, and another, which the check refuses, takes its address.
      const engine = answering((body) => {
        if (methodOf(body) !== "initialize" && !failed) {
          failed = true
          return Effect.fail(new McpRelay.EngineGone({ reason: "connection refused", mayHaveArrived: false }))
        }
        return Effect.succeed(methodOf(body) === "initialize" ? initializedAs("s-1") : resultFor(body))
      })
      const refusal = "The running Engine runs with other settings than this command's: webhookSecret"
      const connect = Effect.suspend(() =>
        connects++ === 0
          ? Effect.succeed(engine.exchange)
          : Effect.fail(new McpRelay.EngineRefused({ reason: refusal }))
      )
      const { asked } = yield* relayOf(engine.exchange, { connect })
      const pinged = yield* asked(requestLine(1, "ping"), 1)
      const initialized = yield* asked(initializeAs(2), 2)
      const crawl = crawlWithWebhook(3)
      const crawled = yield* asked(crawl, 3)
      for (const refused of [pinged, initialized, crawled]) {
        assert.strictEqual(refused.error?.code, McpRelay.relayErrorCode)
        assert.strictEqual(refused.error?.message, refusal)
      }
      assert.strictEqual(connects, 4)
      assert.isFalse(engine.posted.some((each) => methodOf(each.body) === "initialize" || each.body === crawl))
    }))

  it.live("holds no Engine once a send to it fails, so that the client's first initialize finds one, though the message may have arrived", () =>
    Effect.gen(function*() {
      // A ping before the client's first initialize fails after its connection opened (one failure, which may have
      // arrived), or cannot be sent, the Engine found again passing its check, and fails again on the one more try
      // (two failures, the second after a finding). Then the Engine is replaced on its address by one the check
      // refuses.
      for (
        const [failures, mayHaveArrived, checked] of [
          [1, true, 1],
          [2, false, 2]
        ] as const
      ) {
        let connects = 0
        let failed = 0
        const engine = answering((body) => {
          if (methodOf(body) !== "initialize" && failed < failures) {
            failed++
            return Effect.fail(new McpRelay.EngineGone({ reason: "connection refused", mayHaveArrived }))
          }
          return Effect.succeed(methodOf(body) === "initialize" ? initializedAs("s-1") : resultFor(body))
        })
        const refusal = "The running Engine runs with other settings than this command's: webhookSecret"
        const connect = Effect.suspend(() =>
          connects++ < checked
            ? Effect.succeed(engine.exchange)
            : Effect.fail(new McpRelay.EngineRefused({ reason: refusal }))
        )
        const { relay, asked } = yield* relayOf(engine.exchange, { connect })
        const pinged = yield* asked(requestLine(1, "ping"), 1)
        assert.strictEqual(pinged.error?.code, McpRelay.relayErrorCode, `${failures}`)
        // The ping was not sent again after a failure that may have arrived, nor a second time after the finding.
        assert.strictEqual(engine.posted.length, failures, `${failures}`)
        const initialized = yield* asked(initializeAs(2), 2)
        const crawl = crawlWithWebhook(3)
        const crawled = yield* asked(crawl, 3)
        for (const refused of [initialized, crawled]) {
          assert.strictEqual(refused.error?.code, McpRelay.relayErrorCode, `${failures}`)
          assert.strictEqual(refused.error?.message, refusal, `${failures}`)
        }
        assert.strictEqual(connects, checked + 2, `${failures}`)
        // No session was opened on the replacement, the Crawl never reached it, nor, at the end, a DELETE.
        yield* relay.end
        assert.isFalse(engine.posted.some((each) => methodOf(each.body) === "initialize" || each.body === crawl))
        assert.deepStrictEqual(engine.deleted, [], `${failures}`)
      }
    }))

  it.live("ends a client's earlier session only on the Engine held, not on one found before it", () =>
    Effect.gen(function*() {
      // The Engine found first stops, and another starts on the same state directory at another address.
      let connects = 0
      const first = answering((body) => Effect.succeed(initializedUnderItsId(body)))
      const second = answering((body) => Effect.succeed(initializedUnderItsId(body)))
      const connect = Effect.sync(() => connects++ < 2 ? first.exchange : second.exchange)
      const { relay, asked } = yield* relayOf(first.exchange, { connect })
      yield* asked(initializeAs(1), 1)
      yield* asked(initializeAs(2), 2)
      yield* relay.end
      // The earlier session's end did not go to the address of the Engine found before; the new one's went to its own.
      assert.deepStrictEqual(first.deleted, [])
      assert.deepStrictEqual(second.deleted.map((each) => each["mcp-session-id"]), ["s-2"])
    }))

  it.live("holds no Engine once it answers with the transport's 404 again, so that the next request finds one first", () =>
    Effect.gen(function*() {
      let connects = 0
      let initializes = 0
      // Every session's requests are the transport's 404, the one the relay opens again among them.
      const engine = answering((body) =>
        Effect.succeed(methodOf(body) === "initialize" ? initializedAs(`s-${++initializes}`) : mcpSessionGone)
      )
      const refusal = "The running Engine runs with other settings than this command's: webhookSecret"
      const connect = Effect.suspend(() =>
        connects++ < 3
          ? Effect.succeed(engine.exchange)
          : Effect.fail(new McpRelay.EngineRefused({ reason: refusal }))
      )
      const { asked } = yield* relayOf(engine.exchange, { connect })
      yield* asked(initializeLine, 1)
      // The ping finds `s-1` gone, the relay finds the Engine again and opens `s-2`, and the ping is a 404 again.
      const pinged = yield* asked(requestLine(2, "ping"), 2)
      assert.strictEqual(pinged.error?.code, McpRelay.relayErrorCode)
      assert.strictEqual(connects, 3)
      const crawl = crawlWithWebhook(3)
      const crawled = yield* asked(crawl, 3)
      assert.strictEqual(crawled.error?.message, refusal)
      assert.isFalse(engine.posted.some((each) => each.body === crawl))
    }))

  it.live("sends a reopening's session no end when its notifications/initialized is the transport's 404", () =>
    Effect.gen(function*() {
      let initializes = 0
      // `s-1` takes the client's notification, and then has gone; the reopening's `s-2` is gone at once.
      const engine = answering((body, headers) => {
        const method = methodOf(body)
        if (method === "initialize") return Effect.succeed(initializedAs(`s-${++initializes}`))
        const accepted = method === "notifications/initialized" && headers["mcp-session-id"] === "s-1"
        return Effect.succeed(accepted ? { status: 202, headers: {}, body: "" } : mcpSessionGone)
      })
      const { relay, asked } = yield* relayOf(engine.exchange)
      yield* asked(initializeLine, 1)
      yield* relay.line(lineOf(initializedLine))
      const pinged = yield* asked(requestLine(2, "ping"), 2)
      assert.strictEqual(pinged.error?.code, McpRelay.relayErrorCode)
      // The reopening's session `s-2` got its notification's 404: the Engine is let go, and nothing more is sent to it.
      assert.deepStrictEqual(engine.deleted, [])
    }))

  it.live("holds no Engine once a message's answer is not one that keeps it, so that the next request finds one first", () =>
    Effect.gen(function*() {
      const ping = requestLine(2, "ping")
      const eventStream = { "content-type": "text/event-stream" }
      // A ping's answer: the Engine, started again with a new key, refuses the old one; or it answers with a status the
      // relay names nowhere; or a `200` that holds no JSON-RPC message; or a `202`, which answers no request, empty or
      // with a body; or a stream of server-sent events, whatever it holds, which the Engine's server answers a request
      // with only when the request was cancelled whole, as its tools send no message before their result, and the
      // empty stream it then gives costs a finding; or a response under another id; or
      // one whose error is null, or with both a result and an error; or one too long to read. And a notification's
      // answer that is no `202` with no body at all.
      const answers: ReadonlyArray<
        readonly [string, string, Effect.Effect<McpRelay.Answer, McpRelay.EngineGone | McpRelay.AnswerTooLong>]
      > = [
        ["401", ping, Effect.succeed(keyRefused)],
        ["a status named nowhere", ping, Effect.succeed(namedNowhere(2))],
        ["200 with no JSON-RPC message", ping, Effect.succeed({ status: 200, headers: {}, body: "{\"ok\":true}" })],
        ["202 with no body, to a request", ping, Effect.succeed({ status: 202, headers: {}, body: "" })],
        ["202 with a body", ping, Effect.succeed({ status: 202, headers: {}, body: "{\"ok\":true}" })],
        [
          "a stream whose data holds no response",
          ping,
          Effect.succeed({ status: 200, headers: eventStream, body: "data: {\"jsonrpc\":\n\n" })
        ],
        [
          "a stream, though its data is the ping's response",
          ping,
          Effect.succeed({ status: 200, headers: eventStream, body: `data: ${resultFor(ping).body}\n\n` })
        ],
        ["a stream that holds nothing", ping, Effect.succeed({ status: 200, headers: eventStream, body: "" })],
        ["a response under another id", ping, Effect.succeed(resultFor(requestLine(9, "ping")))],
        ["a response whose error is null", ping, Effect.succeed(jsonRpcAnswer({ jsonrpc: "2.0", id: 2, error: null }))],
        [
          "a response with both a result and an error",
          ping,
          Effect.succeed(jsonRpcAnswer({ jsonrpc: "2.0", id: 2, result: {}, error: { code: -32000, message: "no" } }))
        ],
        [
          "a request of the server's under the ping's id",
          ping,
          Effect.succeed({ status: 200, headers: eventStream, body: `data: ${requestLine(2, "roots/list")}\n\n` })
        ],
        ["too long", ping, Effect.fail(new McpRelay.AnswerTooLong({ maxBytes: 1 }))],
        ["a notification's 200", initializedLine, Effect.succeed(resultFor(requestLine(9, "ping")))],
        [
          "a notification's 202 whose body is a space",
          initializedLine,
          Effect.succeed({ status: 202, headers: {}, body: " " })
        ]
      ]
      for (const [how, sent, answer] of answers) {
        let connects = 0
        const engine = answering((body) =>
          body === sent
            ? answer
            : methodOf(body) === "initialize"
            ? Effect.succeed(initializedUnderItsId(body))
            : Effect.succeed(resultFor(body))
        )
        const refusal = "The running Engine runs with other settings than this command's: webhookSecret"
        const connect = Effect.suspend(() =>
          connects++ < 2
            ? Effect.succeed(engine.exchange)
            : Effect.fail(new McpRelay.EngineRefused({ reason: refusal }))
        )
        const { relay, asked } = yield* relayOf(engine.exchange, { connect })
        yield* asked(initializeLine, 1)
        yield* relay.line(lineOf(sent))
        yield* until(() => engine.posted.some((each) => each.body === sent))
        const crawl = crawlWithWebhook(3)
        const crawled = yield* asked(crawl, 3)
        assert.strictEqual(crawled.error?.message, refusal, how)
        assert.deepStrictEqual([connects, engine.posted.some((each) => each.body === crawl)], [3, false], how)
      }
    }))

  it.live("keeps the Engine after a request's response or refusal under its id, and a notification's 202", () =>
    Effect.gen(function*() {
      let connects = 0
      const engine = answering((body) =>
        methodOf(body) === "initialize"
          ? Effect.succeed(initializedUnderItsId(body))
          : methodOf(body) === "notifications/initialized"
          ? Effect.succeed({ status: 202, headers: {}, body: "" })
          : methodOf(body) === "ping" && idOf(body) === 5
          ? Effect.succeed(
            jsonRpcAnswer({ jsonrpc: "2.0", id: 5, error: { code: -32601, message: "Method not found" } })
          )
          : Effect.succeed(resultFor(body))
      )
      const connect = Effect.sync(() => {
        connects += 1
        return engine.exchange
      })
      const { relay, asked } = yield* relayOf(engine.exchange, { connect })
      yield* asked(initializeLine, 1)
      yield* relay.line(lineOf(initializedLine))
      yield* asked(requestLine(2, "ping"), 2)
      assert.isDefined((yield* asked(crawlWithWebhook(4), 4)).result)
      // A request refused under its own id, with an error of JSON-RPC's shape, keeps it too.
      assert.isDefined((yield* asked(requestLine(5, "ping"), 5)).error)
      assert.isDefined((yield* asked(requestLine(6, "ping"), 6)).result)
      // The finding at the start, and the one before the initialize, alone: every answer kept the Engine.
      assert.strictEqual(connects, 2)
    }))

  it.live("holds no Engine once a session's end is not answered with the transport's 204, so that the next request finds one first", () =>
    Effect.gen(function*() {
      // The connection is reset while the relay waits for the answer to the earlier session's `DELETE`; or the Engine
      // answers it with the transport's 404 for a session it does not have; or it never answers; or, started again
      // with a new key, it refuses the old one; or it answers with a status the relay names nowhere; or with an answer
      // too long to read. Each ends the session all the same: its `DELETE` is not sent again.
      const ends: ReadonlyArray<
        readonly [string, Effect.Effect<McpRelay.Answer, McpRelay.EngineGone | McpRelay.AnswerTooLong>]
      > = [
        ["reset", Effect.fail(new McpRelay.EngineGone({ reason: "connection reset", mayHaveArrived: true }))],
        ["404", Effect.succeed(mcpSessionGone)],
        ["no answer", Effect.never],
        ["401", Effect.succeed(keyRefused)],
        ["a status named nowhere", Effect.succeed(namedNowhere(1))],
        ["too long", Effect.fail(new McpRelay.AnswerTooLong({ maxBytes: 1 }))]
      ]
      for (const [how, end] of ends) {
        let connects = 0
        const answered = answering((body) =>
          Effect.succeed(methodOf(body) === "initialize" ? initializedUnderItsId(body) : resultFor(body))
        )
        let deletes = 0
        const engine: McpRelay.Exchange = {
          ...answered.exchange,
          delete: () =>
            Effect.suspend(() => {
              deletes += 1
              return end
            })
        }
        const refusal = "The running Engine runs with other settings than this command's: webhookSecret"
        const connect = Effect.suspend(() =>
          connects++ < 3 ? Effect.succeed(engine) : Effect.fail(new McpRelay.EngineRefused({ reason: refusal }))
        )
        const { asked } = yield* relayOf(engine, { connect, deleteWaitMs: 20 })
        yield* asked(initializeAs(1), 1)
        // The client starts over: its `initialize` finds the Engine again, opens `s-2`, and ends `s-1`.
        assert.isDefined((yield* asked(initializeAs(2), 2)).result, how)
        const crawl = crawlWithWebhook(3)
        const crawled = yield* asked(crawl, 3)
        assert.strictEqual(crawled.error?.message, refusal, how)
        assert.deepStrictEqual(
          [connects, deletes, answered.posted.some((each) => each.body === crawl)],
          [4, 1, false],
          how
        )
      }
    }))

  it.live("finds the Engine again for each reopening, one after a reopening the Engine refused too", () =>
    Effect.gen(function*() {
      let connects = 0
      let initializes = 0
      // `s-1` is gone at once; the Engine then refuses a session with every one in use.
      const engine = answering((body) =>
        Effect.succeed(
          methodOf(body) !== "initialize" ? mcpSessionGone : ++initializes === 1 ? initializedAs("s-1") : atCapacity
        )
      )
      const refusal = "The running Engine runs with other settings than this command's: webhookSecret"
      const connect = Effect.suspend(() =>
        connects++ < 3 ? Effect.succeed(engine.exchange) : Effect.fail(new McpRelay.EngineRefused({ reason: refusal }))
      )
      const { asked } = yield* relayOf(engine.exchange, { connect })
      yield* asked(initializeLine, 1)
      // The ping finds `s-1` gone; the reopening finds and checks the Engine, which refuses the session.
      const pinged = yield* asked(requestLine(2, "ping"), 2)
      assert.include(pinged.error?.message ?? "", `The MCP server holds ${McpSessions.maxSessions} sessions`)
      // The next request opens the session again, and finds the Engine first, which the check now refuses.
      const crawl = crawlWithWebhook(3)
      const crawled = yield* asked(crawl, 3)
      assert.strictEqual(crawled.error?.message, refusal)
      assert.deepStrictEqual([connects, initializes, engine.posted.some((each) => each.body === crawl)], [4, 2, false])
    }))

  it.live("says a call that starts work may have run though the new session could not be opened", () =>
    Effect.gen(function*() {
      let initializes = 0
      const { exchange, posted } = answering((body) => {
        if (methodOf(body) !== "initialize") return Effect.succeed(mcpSessionGone)
        return Effect.succeed(++initializes === 1 ? initializedAs("s-1") : atCapacity)
      })
      const { asked } = yield* relayOf(exchange)
      yield* asked(initializeLine, 1)
      const call = requestLine(4, "tools/call", { name: "batch", arguments: { urls: ["https://shop.example/"] } })
      const answer = yield* asked(call, 4)
      assert.strictEqual(answer.error?.code, McpRelay.relayErrorCode)
      assert.include(answer.error?.message ?? "", "may have run")
      assert.include(answer.error?.message ?? "", `The MCP server holds ${McpSessions.maxSessions} sessions`)
      assert.strictEqual(posted.filter((each) => each.body === call).length, 1)
    }))

  it.live("sends a call that starts work again when the session is gone from an Engine found again, which cannot have run it", () =>
    Effect.gen(function*() {
      let connects = 0
      // The first Engine opens the session, then stops before the call reaches it.
      const first = answering((body) =>
        methodOf(body) === "initialize"
          ? Effect.succeed(initializedAs("s-1"))
          : Effect.fail(new McpRelay.EngineGone({ reason: "connection refused", mayHaveArrived: false }))
      )
      // The one found again has no session `s-1`, and answers on the one opened on it.
      const second = answering((body, headers) =>
        Effect.succeed(
          methodOf(body) === "initialize"
            ? initializedAs("s-2")
            : headers["mcp-session-id"] === "s-2"
            ? resultFor(body)
            : mcpSessionGone
        )
      )
      const connect = Effect.sync(() => (connects++ < 2 ? first.exchange : second.exchange))
      const { asked } = yield* relayOf(first.exchange, { connect })
      yield* asked(initializeLine, 1)
      const call = requestLine(4, "tools/call", { name: "batch", arguments: { urls: ["https://shop.example/"] } })
      const answer = yield* asked(call, 4)
      assert.isDefined(answer.result)
      assert.deepStrictEqual(
        second.posted.filter((each) => each.body === call).map((each) => each.headers["mcp-session-id"]),
        ["s-1", "s-2"]
      )
    }))

  it.live("says a call that starts work may have run when another request found the Engine again while it was in flight", () =>
    Effect.gen(function*() {
      let connects = 0
      const held = yield* Deferred.make<void>()
      const call = requestLine(4, "tools/call", { name: "batch", arguments: { urls: ["https://shop.example/"] } })
      // The first Engine opens the session, holds the call, and then answers it with the transport's 404; a ping
      // finds it unreachable meanwhile.
      const first = answering((body) =>
        methodOf(body) === "initialize"
          ? Effect.succeed(initializedAs("s-1"))
          : body === call
          ? Effect.as(Deferred.await(held), mcpSessionGone)
          : Effect.fail(new McpRelay.EngineGone({ reason: "connection refused", mayHaveArrived: false }))
      )
      const second = answering((body, headers) =>
        Effect.succeed(
          methodOf(body) === "initialize"
            ? initializedAs("s-2")
            : headers["mcp-session-id"] === "s-2"
            ? resultFor(body)
            : mcpSessionGone
        )
      )
      const connect = Effect.sync(() => (connects++ < 2 ? first.exchange : second.exchange))
      const { relay, asked, answered } = yield* relayOf(first.exchange, { connect })
      yield* asked(initializeLine, 1)
      yield* relay.line(lineOf(call))
      yield* until(() => first.posted.some((each) => each.body === call))
      yield* asked(requestLine(5, "ping"), 5)
      yield* Deferred.succeed(held, undefined)
      const answer = yield* answered(4)
      assert.include(answer.error?.message ?? "", "may have run")
      assert.strictEqual(second.posted.filter((each) => each.body === call).length, 0)
    }))

  it.live("says a call that starts work may have run when the Engine found again is the one that had the session", () =>
    Effect.gen(function*() {
      let connects = 0
      const call = requestLine(4, "tools/call", { name: "batch", arguments: { urls: ["https://shop.example/"] } })
      // One Engine, reached by a first exchange that fails before the call is sent, then by one made anew.
      const first = answering((body) =>
        methodOf(body) === "initialize"
          ? Effect.succeed(initializedAs("s-1"))
          : Effect.fail(new McpRelay.EngineGone({ reason: "connection reset", mayHaveArrived: false }))
      )
      const again = answering((body) =>
        Effect.succeed(methodOf(body) === "initialize" ? initializedAs("s-2") : mcpSessionGone)
      )
      const connect = Effect.sync(() => onOneEngine(connects++ < 2 ? first.exchange : again.exchange))
      const { asked } = yield* relayOf(first.exchange, { connect })
      yield* asked(initializeLine, 1)
      const answer = yield* asked(call, 4)
      assert.include(answer.error?.message ?? "", "may have run")
      assert.strictEqual(again.posted.filter((each) => each.body === call).length, 1)
    }))

  it.live("keeps the session the client's own initialize opened while a reopening was under way, and ends the reopening's", () =>
    Effect.gen(function*() {
      const gate = yield* Deferred.make<void>()
      let reopenings = 0
      const own = requestLine(9, "initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "xrio-tests", version: "2" }
      })
      const { exchange, posted, deleted } = answering((body, headers) => {
        if (body === own) {
          return Effect.succeed({
            ...initializedAs("s-9"),
            headers: { ...initializedAs("s-9").headers, "mcp-protocol-version": "2025-06-18" },
            body: resultFor(body).body
          })
        }
        if (methodOf(body) === "initialize") {
          return ++reopenings === 1
            ? Effect.succeed(initializedAs("s-1"))
            : Effect.as(Deferred.await(gate), initializedAs("s-r"))
        }
        return Effect.succeed(headers["mcp-session-id"] === "s-9" ? resultFor(body) : mcpSessionGone)
      })
      const { relay, asked, answered } = yield* relayOf(exchange)
      yield* asked(initializeLine, 1)
      // The ping finds `s-1` gone, and its reopening waits; the client initializes again meanwhile.
      yield* relay.line(lineOf(requestLine(2, "ping")))
      yield* until(() => reopenings === 2)
      yield* asked(own, 9)
      yield* Deferred.succeed(gate, undefined)
      const pinged = [yield* answered(2), yield* asked(requestLine(3, "ping"), 3)]
      assert.deepStrictEqual(pinged.map((each) => each.result === undefined), [false, false])
      const pings = posted.filter((each) => methodOf(each.body) === "ping").slice(1)
      assert.deepStrictEqual(pings.map((each) => each.headers["mcp-protocol-version"]), ["2025-06-18", "2025-06-18"])
      assert.deepStrictEqual(deleted.map((each) => each["mcp-session-id"]), ["s-r"])
    }))

  it.live("refuses each request that waited on a reopening whose notifications/initialized was refused, and tries again on the next", () =>
    Effect.gen(function*() {
      const gate = yield* Deferred.make<void>()
      let initializes = 0
      const { exchange, deleted } = answering((body, headers) => {
        if (methodOf(body) === "initialize") return Effect.succeed(initializedAs(`s-${++initializes}`))
        const session = headers["mcp-session-id"]
        const notification = methodOf(body) === "notifications/initialized"
        // `s-2` is gone again by the time its notification comes, which waits on the gate first.
        if (session === "s-2") {
          return notification
            ? Effect.as(Deferred.await(gate), mcpSessionGone)
            : Effect.succeed(mcpSessionGone)
        }
        if (session === "s-1" && initializes > 1) return Effect.succeed(mcpSessionGone)
        if (notification) return Effect.succeed({ status: 202, headers: {}, body: "" })
        return Effect.succeed(session === "s-1" && methodOf(body) === "ping" ? mcpSessionGone : resultFor(body))
      })
      const { relay, asked, answered } = yield* relayOf(exchange)
      yield* asked(initializeLine, 1)
      yield* relay.line(lineOf(initializedLine))
      // The first finds `s-1` gone, and its reopening waits in `s-2`'s notification; the second comes meanwhile.
      yield* relay.line(lineOf(requestLine(2, "ping")))
      yield* until(() => initializes === 2)
      yield* relay.line(lineOf(requestLine(3, "ping")))
      yield* Deferred.succeed(gate, undefined)
      const refusals = [yield* answered(2), yield* answered(3)]
      const later = yield* asked(requestLine(4, "ping"), 4)
      assert.deepStrictEqual(refusals.map((each) => [each.id, each.error?.code]), [[2, McpRelay.relayErrorCode], [
        3,
        McpRelay.relayErrorCode
      ]])
      assert.isDefined(later.result)
      // The 404 to `s-2`'s notification let the Engine go, so `s-2`'s end was not sent to it.
      assert.deepStrictEqual([initializes, deleted], [3, []])
    }))

  it.live("keeps the client's own session when a reopening it overtook has its notifications/initialized refused", () =>
    Effect.gen(function*() {
      const gate = yield* Deferred.make<void>()
      let initializes = 0
      const own = requestLine(9, "initialize", {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "xrio-tests", version: "2" }
      })
      const { exchange, posted, deleted } = answering((body, headers) => {
        if (body === own) return Effect.succeed({ ...initializedAs("s-9"), body: resultFor(body).body })
        if (methodOf(body) === "initialize") return Effect.succeed(initializedAs(`s-${++initializes}`))
        const session = headers["mcp-session-id"]
        const notification = methodOf(body) === "notifications/initialized"
        if (session === "s-2" && notification) return Effect.as(Deferred.await(gate), mcpSessionGone)
        if (session === "s-9") {
          return Effect.succeed(notification ? { status: 202, headers: {}, body: "" } : resultFor(body))
        }
        if (notification) return Effect.succeed({ status: 202, headers: {}, body: "" })
        return Effect.succeed(mcpSessionGone)
      })
      const { relay, asked, answered } = yield* relayOf(exchange)
      yield* asked(initializeLine, 1)
      yield* relay.line(lineOf(initializedLine))
      // The ping's reopening waits in `s-2`'s notification; the client initializes again meanwhile, then the
      // reopening's notification is refused.
      yield* relay.line(lineOf(requestLine(2, "ping")))
      yield* until(() => initializes === 2)
      yield* asked(own, 9)
      yield* Deferred.succeed(gate, undefined)
      const pinged = yield* answered(2)
      assert.isDefined(pinged.result)
      assert.strictEqual(
        posted.filter((each) => methodOf(each.body) === "ping").at(-1)?.headers["mcp-session-id"],
        "s-9"
      )
      // The 404 to `s-2`'s notification let the Engine go, so `s-2`'s end was not sent to it.
      assert.deepStrictEqual(deleted, [])
    }))

  it.live("sends a reopening's session no end when the answer to its notifications/initialized is too long to read, and ends it when the end stops that notification", () =>
    Effect.gen(function*() {
      // The answer to the reopening's notification is too long to read, which lets the Engine go, so that nothing more
      // is sent to it before a finding.
      let initializes = 0
      const tooLong = answering((body, headers) => {
        if (methodOf(body) === "initialize") return Effect.succeed(initializedAs(`s-${++initializes}`))
        if (headers["mcp-session-id"] === "s-2") return Effect.fail(new McpRelay.AnswerTooLong({ maxBytes: 1 }))
        return Effect.succeed(methodOf(body) === "ping" ? mcpSessionGone : { status: 202, headers: {}, body: "" })
      })
      const first = yield* relayOf(tooLong.exchange)
      yield* first.asked(initializeLine, 1)
      yield* first.relay.line(lineOf(initializedLine))
      yield* first.asked(requestLine(2, "ping"), 2)
      // The notification never answered, and the relay ends past its wait.
      let reopenings = 0
      const held = answering((body, headers) => {
        if (methodOf(body) === "initialize") return Effect.succeed(initializedAs(`h-${++reopenings}`))
        if (headers["mcp-session-id"] === "h-2") return Effect.never
        return Effect.succeed(methodOf(body) === "ping" ? mcpSessionGone : { status: 202, headers: {}, body: "" })
      })
      const second = yield* relayOf(held.exchange, { endWaitMs: 50 })
      yield* second.asked(initializeLine, 1)
      yield* second.relay.line(lineOf(initializedLine))
      yield* second.relay.line(lineOf(requestLine(2, "ping")))
      yield* until(() => reopenings === 2)
      yield* second.relay.end
      assert.deepStrictEqual(tooLong.deleted, [])
      // The end's own stop lets nothing go, so the session it stopped the notification of is ended.
      assert.includeDeepMembers(held.deleted.map((each) => each["mcp-session-id"]), ["h-2"])
    }))

  it.live("sends a reopening's session no end when its notifications/initialized finds the Engine gone, and finds one again first", () =>
    Effect.gen(function*() {
      // The connection is reset as the reopening sends its notification: the Engine may have stopped, and another
      // taken its address.
      let connects = 0
      let initializes = 0
      const reset = answering((body, headers) => {
        if (methodOf(body) === "initialize") return Effect.succeed(initializedAs(`s-${++initializes}`))
        if (headers["mcp-session-id"] === "s-2") {
          return Effect.fail(new McpRelay.EngineGone({ reason: "connection reset", mayHaveArrived: true }))
        }
        if (methodOf(body) !== "ping") return Effect.succeed({ status: 202, headers: {}, body: "" })
        return Effect.succeed(headers["mcp-session-id"] === "s-1" ? mcpSessionGone : resultFor(body))
      })
      const connect = Effect.sync(() => {
        connects++
        return reset.exchange
      })
      const { relay, asked } = yield* relayOf(reset.exchange, { connect })
      yield* asked(initializeLine, 1)
      yield* relay.line(lineOf(initializedLine))
      yield* asked(requestLine(2, "ping"), 2)
      assert.deepStrictEqual([connects, reset.deleted], [3, []])
      // The next message finds the Engine again before anything is sent.
      yield* asked(requestLine(3, "ping"), 3)
      assert.strictEqual(connects, 4)
    }))

  it.live("sends the client's notifications/initialized once when it comes after a reopening that failed", () =>
    Effect.gen(function*() {
      let initializes = 0
      const { exchange, posted } = answering((body, headers) => {
        if (methodOf(body) === "initialize") {
          initializes++
          return Effect.succeed(
            initializes === 1 ? initializedAs("s-1") : initializes === 2 ? atCapacity : initializedAs("s-3")
          )
        }
        if (headers["mcp-session-id"] !== "s-3") return Effect.succeed(mcpSessionGone)
        if (methodOf(body) === "notifications/initialized") {
          return Effect.succeed({ status: 202, headers: {}, body: "" })
        }
        return Effect.succeed(resultFor(body))
      })
      const { relay, asked } = yield* relayOf(exchange)
      yield* asked(initializeLine, 1)
      // The ping finds `s-1` gone, and the reopening is refused; the notification then opens `s-3`, and is sent once.
      yield* asked(requestLine(2, "ping"), 2)
      yield* relay.line(lineOf(initializedLine))
      yield* asked(requestLine(3, "ping"), 3)
      const onTheNew = posted.filter((each) =>
        each.body === initializedLine && each.headers["mcp-session-id"] === "s-3"
      )
      assert.strictEqual(onTheNew.length, 1)
    }))

  it.live("sends again, after the Engine that had the session says it is gone, only a call safe to run twice: a search's, a map's, a job's or a fetch with no actions", () =>
    Effect.gen(function*() {
      const calls = [
        { id: 11, name: "fetch", arguments: { url: "https://shop.example/" } },
        { id: 12, name: "job", arguments: { id: "b_1" } },
        {
          id: 13,
          name: "fetch",
          arguments: { url: "https://shop.example/", actions: [{ type: "click", selector: "#buy" }] }
        },
        { id: 14, name: "crawl", arguments: { url: "https://shop.example/" } },
        { id: 15, name: "search", arguments: { query: "running shoes" } },
        { id: 16, name: "map", arguments: { url: "https://shop.example/" } }
      ]
      const outcomes: Array<readonly [string, boolean, number]> = []
      for (const call of calls) {
        const { exchange, posted } = endedOnce()
        const { asked } = yield* relayOf(exchange)
        yield* asked(initializeLine, 1)
        const line = requestLine(call.id, "tools/call", { name: call.name, arguments: call.arguments })
        const answer = yield* asked(line, call.id)
        outcomes.push([call.name, answer.result !== undefined, posted.filter((each) => each.body === line).length])
      }
      assert.deepStrictEqual(outcomes, [
        ["fetch", true, 2],
        ["job", true, 2],
        ["fetch", false, 1],
        ["crawl", false, 1],
        ["search", true, 2],
        ["map", true, 2]
      ])
    }))

  it.live("answers under its id a call whose params are not what a tool takes, when the relay answers it itself", () =>
    Effect.gen(function*() {
      // A refusal with no JSON-RPC message, as of a wrong key, which the relay answers itself under the request's id.
      const { exchange } = answering(() =>
        Effect.succeed({ status: 401, headers: { "content-type": "application/json" }, body: "{\"error\":{}}" })
      )
      const { relay, answered } = yield* relayOf(exchange)
      const calls = [
        "{\"jsonrpc\":\"2.0\",\"id\":7,\"method\":\"tools/call\",\"params\":{\"name\":\"fetch\",\"arguments\":null}}",
        "{\"jsonrpc\":\"2.0\",\"id\":8,\"method\":\"tools/call\",\"params\":[]}",
        "{\"jsonrpc\":\"2.0\",\"id\":9,\"method\":\"tools/call\",\"params\":{\"name\":{\"not\":\"text\"}}}"
      ]
      for (const call of calls) yield* relay.line(lineOf(call))
      const answers = [yield* answered(7), yield* answered(8), yield* answered(9)]
      assert.deepStrictEqual(answers.map((each) => each.error?.code), [
        McpRelay.relayErrorCode,
        McpRelay.relayErrorCode,
        McpRelay.relayErrorCode
      ])
    }))

  it.live("answers a call whose tool's name is not text, when the session is gone, saying it may have run", () =>
    Effect.gen(function*() {
      const { exchange } = endedOnce()
      const { asked } = yield* relayOf(exchange)
      yield* asked(initializeLine, 1)
      const answer = yield* asked(requestLine(4, "tools/call", { name: { not: "text" }, arguments: {} }), 4)
      assert.include(answer.error?.message ?? "", "this tool call was sent, so it may have run")
    }))

  it.live("keeps the client's own session when a reopening it overtook fails, at its notification or its initialize", () =>
    Effect.gen(function*() {
      const outcomes: Array<string | undefined> = []
      for (const failing of ["notification", "initialize"] as const) {
        const gate = yield* Deferred.make<void>()
        let initializes = 0
        const own = requestLine(9, "initialize", {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "xrio-tests", version: "2" }
        })
        const { exchange, posted } = answering((body, headers) => {
          if (body === own) return Effect.succeed({ ...initializedAs("s-9"), body: resultFor(body).body })
          if (methodOf(body) === "initialize") {
            initializes++
            if (initializes === 1) return Effect.succeed(initializedAs("s-1"))
            // The reopening's initialize: held, then refused with every session in use, or answered.
            return failing === "initialize"
              ? Effect.as(Deferred.await(gate), atCapacity)
              : Effect.succeed(initializedAs("s-2"))
          }
          const session = headers["mcp-session-id"]
          const notification = methodOf(body) === "notifications/initialized"
          if (session === "s-2" && notification) {
            return Effect.andThen(
              Deferred.await(gate),
              Effect.fail(new McpRelay.EngineGone({ reason: "connection reset", mayHaveArrived: true }))
            )
          }
          if (session === "s-9") {
            return Effect.succeed(notification ? { status: 202, headers: {}, body: "" } : resultFor(body))
          }
          if (notification) return Effect.succeed({ status: 202, headers: {}, body: "" })
          return Effect.succeed(mcpSessionGone)
        })
        const { relay, asked, answered } = yield* relayOf(exchange)
        yield* asked(initializeLine, 1)
        yield* relay.line(lineOf(initializedLine))
        yield* relay.line(lineOf(requestLine(2, "ping")))
        yield* until(() => initializes === 2)
        yield* asked(own, 9)
        yield* Deferred.succeed(gate, undefined)
        const pinged = yield* answered(2)
        outcomes.push(
          pinged.result === undefined
            ? pinged.error?.message
            : posted.filter((each) => methodOf(each.body) === "ping").at(-1)?.headers["mcp-session-id"]
        )
      }
      assert.deepStrictEqual(outcomes, ["s-9", "s-9"])
    }))

  it.live("sends nothing more once it has begun to end: no reopening's notification, and no request again", () =>
    Effect.gen(function*() {
      const gate = yield* Deferred.make<void>()
      let initializes = 0
      const { exchange, posted, deleted } = answering((body, headers) => {
        if (methodOf(body) === "initialize") {
          initializes++
          return initializes === 1
            ? Effect.succeed(initializedAs("s-1"))
            : Effect.as(Deferred.await(gate), initializedAs("s-2"))
        }
        if (headers["mcp-session-id"] === "s-1" && methodOf(body) === "ping") return Effect.succeed(mcpSessionGone)
        return Effect.succeed(methodOf(body) === "ping" ? resultFor(body) : { status: 202, headers: {}, body: "" })
      })
      const { relay, asked, answered } = yield* relayOf(exchange, { endWaitMs: 2_000 })
      yield* asked(initializeLine, 1)
      yield* relay.line(lineOf(initializedLine))
      // The ping's reopening waits in its initialize as the relay begins to end; it is then answered.
      yield* relay.line(lineOf(requestLine(2, "ping")))
      yield* until(() => initializes === 2)
      const ending = yield* Effect.forkChild(relay.end)
      yield* Effect.sleep(20)
      yield* Deferred.succeed(gate, undefined)
      const pinged = yield* answered(2)
      yield* Fiber.join(ending)
      assert.strictEqual(pinged.error?.code, McpRelay.relayErrorCode)
      assert.deepStrictEqual(posted.filter((each) => each.headers["mcp-session-id"] === "s-2").length, 0)
      assert.includeMembers(deleted.map((each) => each["mcp-session-id"]), ["s-2"])
    }))

  it.live("answers a client's initialize whose finding began before the end, and ends its session, when standard input ends right behind it", () =>
    Effect.gen(function*() {
      const gate = yield* Deferred.make<void>()
      let connects = 0
      const engine = answering((body) =>
        Effect.succeed(methodOf(body) === "initialize" ? initializedAs("s-1") : resultFor(body))
      )
      // The finding before the initialize gives the Engine only once the end has begun, as a script's standard input
      // that holds one line ends while the Engine is checked.
      const connect = Effect.suspend(() =>
        connects++ === 0 ? Effect.succeed(engine.exchange) : Effect.as(Deferred.await(gate), engine.exchange)
      )
      const { relay, answered } = yield* relayOf(engine.exchange, { connect, endWaitMs: 2_000 })
      yield* relay.line(lineOf(initializeLine))
      yield* until(() => connects === 2)
      const ending = yield* Effect.forkChild(relay.end)
      yield* Effect.sleep(20)
      yield* Deferred.succeed(gate, undefined)
      const initialized = yield* answered(1)
      yield* Fiber.join(ending)
      assert.isDefined(initialized.result)
      assert.deepStrictEqual(engine.deleted.map((each) => each["mcp-session-id"]), ["s-1"])
    }))

  it.live("finds no Engine again once it has begun to end", () =>
    Effect.gen(function*() {
      const gate = yield* Deferred.make<void>()
      let connects = 0
      const { exchange } = answering((body) =>
        methodOf(body) === "initialize"
          ? Effect.succeed(initializedAs("s-1"))
          : Effect.andThen(
            Deferred.await(gate),
            Effect.fail(new McpRelay.EngineGone({ reason: "connection refused", mayHaveArrived: false }))
          )
      )
      const connect = Effect.sync(() => {
        connects++
        return exchange
      })
      const { relay, asked, answered } = yield* relayOf(exchange, { connect, endWaitMs: 2_000 })
      yield* asked(initializeLine, 1)
      // The ping's connection is refused once the relay has begun to end.
      yield* relay.line(lineOf(requestLine(2, "ping")))
      const ending = yield* Effect.forkChild(relay.end)
      yield* Effect.sleep(20)
      yield* Deferred.succeed(gate, undefined)
      const pinged = yield* answered(2)
      yield* Fiber.join(ending)
      assert.deepStrictEqual([connects, pinged.error?.code], [2, McpRelay.relayErrorCode])
    }))

  it.live("ends a reopening's session and the client's within one DELETE wait at its end", () =>
    Effect.gen(function*() {
      let initializes = 0
      const own = requestLine(9, "initialize", {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "xrio-tests", version: "2" }
      })
      const { exchange } = answering((body, headers) => {
        if (body === own) return Effect.succeed({ ...initializedAs("s-9"), body: resultFor(body).body })
        if (methodOf(body) === "initialize") return Effect.succeed(initializedAs(`s-${++initializes}`))
        // The reopening's notification is never answered.
        if (headers["mcp-session-id"] === "s-2") return Effect.never
        return Effect.succeed(methodOf(body) === "ping" ? mcpSessionGone : { status: 202, headers: {}, body: "" })
      })
      // Every DELETE is recorded as it begins, then stalls, so that each session's end takes the whole wait.
      const deletes: Array<{ readonly id: string | undefined; readonly at: number }> = []
      const stalled: McpRelay.Exchange = {
        ...exchange,
        delete: (headers) =>
          Effect.andThen(
            Effect.sync(() => void deletes.push({ id: headers["mcp-session-id"], at: Date.now() })),
            Effect.never
          )
      }
      const { relay, asked } = yield* relayOf(stalled, { endWaitMs: 50, deleteWaitMs: 300 })
      yield* asked(initializeLine, 1)
      yield* relay.line(lineOf(initializedLine))
      yield* relay.line(lineOf(requestLine(2, "ping")))
      yield* until(() => initializes === 2)
      yield* asked(own, 9)
      yield* relay.end
      // Both sessions were sent their DELETE, the second begun before the first's wait had passed: one wait, not two.
      const [first, second] = [deletes[0]?.at ?? 0, deletes[1]?.at ?? Number.POSITIVE_INFINITY]
      assert.sameMembers(deletes.map((each) => each.id), ["s-2", "s-9"])
      // Begun together, a few milliseconds apart: one after the other, they would be the whole wait, 300 ms, apart.
      assert.isBelow(second - first, 100)
    }))

  it.live("sends no request again once it has begun to end, when the reopening's notification is answered after the end began", () =>
    Effect.gen(function*() {
      const gate = yield* Deferred.make<void>()
      let initializes = 0
      const { exchange, posted, deleted } = answering((body, headers) => {
        if (methodOf(body) === "initialize") return Effect.succeed(initializedAs(`s-${++initializes}`))
        const session = headers["mcp-session-id"]
        const notification = methodOf(body) === "notifications/initialized"
        // `s-2`'s notification waits on the gate, then is answered.
        if (session === "s-2" && notification) {
          return Effect.as(Deferred.await(gate), { status: 202, headers: {}, body: "" })
        }
        if (notification) return Effect.succeed({ status: 202, headers: {}, body: "" })
        return Effect.succeed(session === "s-1" ? mcpSessionGone : resultFor(body))
      })
      const { relay, asked, answered } = yield* relayOf(exchange, { endWaitMs: 2_000 })
      yield* asked(initializeLine, 1)
      yield* relay.line(lineOf(initializedLine))
      // The first ping's reopening waits in `s-2`'s notification; a second ping waits on that reopening.
      yield* relay.line(lineOf(requestLine(2, "ping")))
      yield* until(() => initializes === 2)
      yield* relay.line(lineOf(requestLine(3, "ping")))
      const ending = yield* Effect.forkChild(relay.end)
      yield* Effect.sleep(20)
      yield* Deferred.succeed(gate, undefined)
      const pings = [yield* answered(2), yield* answered(3)]
      yield* Fiber.join(ending)
      assert.deepStrictEqual(pings.map((each) => each.error?.code), [McpRelay.relayErrorCode, McpRelay.relayErrorCode])
      // Neither ping was posted on the new session, and the new session was ended.
      assert.deepStrictEqual(
        posted.filter((each) => methodOf(each.body) === "ping" && each.headers["mcp-session-id"] === "s-2").length,
        0
      )
      assert.includeMembers(deleted.map((each) => each["mcp-session-id"]), ["s-2"])
    }))

  it.live("sends no request again to an Engine found again once it has begun to end", () =>
    Effect.gen(function*() {
      const gate = yield* Deferred.make<void>()
      let connects = 0
      const first = answering((body) =>
        methodOf(body) === "initialize"
          ? Effect.succeed(initializedAs("s-1"))
          : Effect.fail(new McpRelay.EngineGone({ reason: "connection refused", mayHaveArrived: false }))
      )
      const second = answering((body) => Effect.succeed(resultFor(body)))
      // The Engine is found again only once the gate opens, after the end has begun.
      const connect = Effect.suspend(() =>
        connects++ < 2 ? Effect.succeed(first.exchange) : Effect.as(Deferred.await(gate), second.exchange)
      )
      const { relay, asked, answered } = yield* relayOf(first.exchange, { connect, endWaitMs: 2_000 })
      yield* asked(initializeLine, 1)
      yield* relay.line(lineOf(requestLine(2, "ping")))
      yield* until(() => connects === 3)
      const ending = yield* Effect.forkChild(relay.end)
      yield* Effect.sleep(20)
      yield* Deferred.succeed(gate, undefined)
      const pinged = yield* answered(2)
      yield* Fiber.join(ending)
      assert.deepStrictEqual([pinged.error?.code, second.posted.length], [McpRelay.relayErrorCode, 0])
    }))

  it.live("holds a ping the client sends while its initialize is answered, and sends it on the session", () =>
    Effect.gen(function*() {
      const gate = yield* Deferred.make<void>()
      const { exchange, posted } = answering((body, headers) => {
        if (methodOf(body) === "initialize") return Effect.as(Deferred.await(gate), initializedAs("s-1"))
        return Effect.succeed(
          headers["mcp-session-id"] === "s-1" ? resultFor(body) : { status: 400, headers: {}, body: "" }
        )
      })
      const { relay, answered } = yield* relayOf(exchange)
      yield* relay.line(lineOf(initializeLine))
      yield* relay.line(lineOf(requestLine(2, "ping")))
      yield* Effect.sleep(20)
      yield* Deferred.succeed(gate, undefined)
      const pinged = yield* answered(2)
      assert.isDefined(pinged.result)
      assert.strictEqual(posted.find((each) => methodOf(each.body) === "ping")?.headers["mcp-session-id"], "s-1")
    }))

  it.live("logs no tool's name a caller gave when it answers a call with no id that may have run", () =>
    Effect.gen(function*() {
      const { lines } = yield* logged(
        Effect.gen(function*() {
          const { exchange } = endedOnce()
          const { relay, asked } = yield* relayOf(exchange)
          yield* asked(initializeLine, 1)
          yield* relay.line(lineOf(
            JSON.stringify({ jsonrpc: "2.0", method: "tools/call", params: { name: "caller-text-9f3", arguments: {} } })
          ))
          yield* relay.end
        }).pipe(Effect.scoped)
      )
      assert.isTrue(lines.some((line) => line.message.includes("this tool call was sent, so it may have run")))
      assert.isFalse(lines.some((line) => line.message.includes("caller-text-9f3")))
    }))

  it.live("sends the client's notifications/initialized once when it is what finds the session gone", () =>
    Effect.gen(function*() {
      const { exchange, posted } = endedOnce()
      const { relay, asked } = yield* relayOf(exchange)
      yield* asked(initializeLine, 1)
      // The notification finds `s-1` gone, the reopening sends it again on `s-2`, and the relay sends it no more.
      yield* relay.line(lineOf(initializedLine))
      yield* asked(requestLine(5, "ping"), 5)
      const onTheNew = posted.filter((each) =>
        each.body === initializedLine && each.headers["mcp-session-id"] === "s-2"
      )
      assert.strictEqual(onTheNew.length, 1)
    }))

  it.live("ends the client's earlier MCP session when it initializes again", () =>
    Effect.gen(function*() {
      let initializes = 0
      const { exchange, deleted } = answering((body) =>
        Effect.succeed(
          methodOf(body) === "initialize"
            ? { ...initializedAs(`s-${++initializes}`), body: resultFor(body).body }
            : resultFor(body)
        )
      )
      const { asked } = yield* relayOf(exchange)
      yield* asked(initializeLine, 1)
      yield* asked(initializeLine.replace("\"id\":1", "\"id\":2"), 2)
      assert.deepStrictEqual(deleted, [{ "mcp-session-id": "s-1", "mcp-protocol-version": "2025-11-25" }])
    }))

  it.live("bounds its end's wait for the session's DELETE", () =>
    Effect.gen(function*() {
      const { exchange } = answering(() => Effect.succeed(initializedAs("s-1")))
      const stalled: McpRelay.Exchange = { ...exchange, delete: () => Effect.never }
      const { relay, asked } = yield* relayOf(stalled, { deleteWaitMs: 50 })
      yield* asked(initializeLine, 1)
      const ended = yield* relay.end.pipe(Effect.timeoutOption(1_000))
      assert.isTrue(ended._tag === "Some")
    }))
})

describe("xrio mcp's reading of an answer", () => {
  it("writes each JSON-RPC message of a stream of server-sent events as a line, and nothing that is not one", () => {
    const answer: McpRelay.Answer = {
      status: 200,
      headers: { "content-type": "text/event-stream" },
      body: [
        `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: {} })}`,
        "",
        `data: ${JSON.stringify({ error: { type: "unauthorized" } })}`,
        "",
        `data: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} })}`,
        ""
      ].join("\n")
    }
    assert.deepStrictEqual(McpRelay.messagesOf(answer), [
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: {} }),
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} })
    ])
  })
})

/** `text` as UTF-8, as standard input gives it. */
const encode = (text: string) => new TextEncoder().encode(text)

/** A line of text as a client writes a message: well formed, no line break in it, and a character past ASCII at its end. */
const lineFrom = (drawn: string) => `${drawn.toWellFormed().replaceAll(/[\r\n]/gu, "")}é`

/** What a reader with a bound of 4 bytes reads of `text`, then at the end of standard input. */
const atEnd = (text: string) => {
  const reader = McpRelay.makeLineReader(4)
  return [...reader.push(encode(text)), ...reader.end()]
}

/**
 * What a reader reads of `bytes` handed to it in chunks of the lengths
 * `cuts` gives, the rest in one, then at the end of standard input.
 */
const readInChunks = (bytes: Uint8Array, cuts: ReadonlyArray<number>) => {
  const reader = McpRelay.makeLineReader()
  const read: Array<McpRelay.ReadLine> = []
  let at = 0
  for (const cut of [...cuts, bytes.length]) {
    read.push(...reader.push(bytes.subarray(at, Math.min(bytes.length, at + cut))))
    at = Math.min(bytes.length, at + cut)
    if (at === bytes.length) break
  }
  return [...read, ...reader.end()]
}

/** What a reader with a bound of 4 bytes reads of `text`. */
const bounded = (text: string) => McpRelay.makeLineReader(4).push(encode(text))

describe("xrio mcp's reader of standard input", () => {
  it.prop(
    "reads lines whole however its chunks fall, without their line breaks or a carriage return, skipping blank ones",
    [
      Schema.Array(Schema.String.check(Schema.isMaxLength(40))).check(Schema.isMaxLength(12)),
      Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 7 }))),
      Schema.Boolean
    ],
    ([drawn, cuts, crlf]) => {
      const lines = drawn.map(lineFrom)
      const bytes = encode(lines.map((line) => `${line}${crlf ? "\r\n" : "\n"}`).join("\n"))
      assert.deepStrictEqual(
        readInChunks(bytes, cuts),
        lines.filter((line) => line.trim() !== "").map((line) => ({ _tag: "Line", line }))
      )
    }
  )

  it.prop(
    "gives each line that holds a byte that is not UTF-8 as NotText, however its chunks fall, and reads the others whole",
    [
      Schema.Array(
        Schema.Struct({
          drawn: Schema.String.check(Schema.isMaxLength(40)),
          // Where in the line a byte that is not UTF-8 goes, as a share of its length, or none.
          broken: Schema.optionalKey(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })))
        })
      ).check(Schema.isMaxLength(12)),
      Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 7 })))
    ],
    ([lines, cuts]) => {
      // Each line as bytes: a byte of 0xff, which UTF-8 never holds, put in at its drawn place.
      const made = lines.map(({ drawn, broken }) => {
        const bytes = encode(lineFrom(drawn))
        if (broken === undefined) return { bytes, expected: { _tag: "Line", line: lineFrom(drawn) } as const }
        const at = Math.floor(broken * bytes.length)
        return {
          bytes: Uint8Array.from([...bytes.subarray(0, at), 0xff, ...bytes.subarray(at)]),
          expected: { _tag: "NotText" } as const
        }
      })
      const all = Uint8Array.from(made.flatMap(({ bytes }) => [...bytes, 10]))
      assert.deepStrictEqual(readInChunks(all, cuts), made.map(({ expected }) => expected))
    }
  )

  it("keeps a line of its bound, with a line break or a carriage return and one, and drops one a byte past it", () => {
    assert.deepStrictEqual(bounded("abcd\n"), [{ _tag: "Line", line: "abcd" }])
    assert.deepStrictEqual(bounded("abcd\r\n"), [{ _tag: "Line", line: "abcd" }])
    assert.deepStrictEqual(bounded("abcde\n"), [{ _tag: "TooLong" }])
    assert.deepStrictEqual(bounded("abcde\r\n"), [{ _tag: "TooLong" }])
  })

  it("gives a line that is not UTF-8 as NotText, not read with its bytes replaced, and keeps a byte order mark", () => {
    const reader = McpRelay.makeLineReader()
    const notText = Uint8Array.from([...encode("{\"a\":\""), 0xff, ...encode("\"}\n")])
    assert.deepStrictEqual(reader.push(notText), [{ _tag: "NotText" }])
    // A lone surrogate's bytes, which UTF-8 leaves out, and a sequence cut short at the line's end.
    assert.deepStrictEqual(reader.push(Uint8Array.from([0xed, 0xa0, 0x80, 10])), [{ _tag: "NotText" }])
    assert.deepStrictEqual(reader.push(Uint8Array.from([0x61, 0xc3, 10])), [{ _tag: "NotText" }])
    assert.deepStrictEqual(reader.push(encode("\ufeff{}\n")), [{ _tag: "Line", line: "\ufeff{}" }])
    assert.deepStrictEqual(reader.push(encode("{\"é\":1}\n")), [{ _tag: "Line", line: "{\"é\":1}" }])
  })

  it("counts and keeps a carriage return that ends standard input with no line break after it", () => {
    assert.deepStrictEqual(atEnd("abcd"), [{ _tag: "Line", line: "abcd" }])
    assert.deepStrictEqual(atEnd("abc\r"), [{ _tag: "Line", line: "abc\r" }])
    assert.deepStrictEqual(atEnd("abcd\r"), [{ _tag: "TooLong" }])
    assert.deepStrictEqual(atEnd("abcd\r\n"), [{ _tag: "Line", line: "abcd" }])
  })

  it("drops a line past its bound as it is read, holding no more of it, and reads the next whole", () => {
    const reader = McpRelay.makeLineReader(8)
    const read = [...reader.push(encode("0123456")), ...reader.push(encode("789abc\n{\"ok\":1}\n"))]
    assert.deepStrictEqual(read, [{ _tag: "TooLong" }, { _tag: "Line", line: "{\"ok\":1}" }])
  })
})
