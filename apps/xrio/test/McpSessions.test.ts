// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it, layer } from "@effect/vitest"
import { BatchRequest, maxRequestBodyBytes } from "@xrio/contract"
import { Batcher, Telemetry } from "@xrio/engine"
import { isolated, makeCollector } from "@xrio/engine/test/Collector"
import { Clock, Deferred, Effect, Fiber, Layer, Schema, Stream, Tracer } from "effect"
import { HttpEffect, HttpRouter, HttpServerResponse } from "effect/http"
import { TestClock } from "effect/testing"
import {
  atCapacityCode,
  bounded,
  maxSessions,
  retryAfterSeconds,
  sessionIdleMs,
  sweepEveryMs
} from "../src/McpSessions.ts"
import { restNodeServer } from "../src/Server.ts"
import { idleEngine } from "./IdleEngine.ts"
import { openSession, post, type Send, stateless } from "./McpClient.ts"
import { key, withHandler } from "./RestClient.ts"

type McpClientSession = Awaited<ReturnType<typeof openSession>>

/** The status a ping on `session` is answered with: 200 while the transport has the session, 404 once it has ended. */
const pinged = async (send: Send, session: McpClientSession) =>
  (await post(send, { jsonrpc: "2.0", id: 1_000, method: "ping" }, { headers: session.headers })).status

/**
 * A Batcher that is the Engine's own, but that its reads of a Batch wait
 * until `release` is called before they read it, so that a `job` call is in
 * flight until then; `started` counts the reads that have begun. The `job`
 * tool reads the Batch before it takes the turn to read its pages, so that
 * any number of such calls are in flight at once.
 */
const heldReads = Effect.gen(function*() {
  const real = yield* Batcher.Batcher
  const batch = yield* real.submit(Schema.decodeUnknownSync(BatchRequest)({ urls: ["https://one.example/"] }))
  const { promise: released, resolve: release } = Promise.withResolvers<void>()
  let started = 0
  const held = Batcher.Batcher.of({
    ...real,
    get: (id) =>
      Effect.sync(() => started++).pipe(Effect.andThen(Effect.promise(() => released)), Effect.andThen(real.get(id)))
  })
  return { batch, held, release, started: () => started }
})

/** `answer`, or "waiting" when it has not come within 2 s. */
const within = <A>(answer: Promise<A>) =>
  Promise.race([answer, new Promise<"waiting">((resolve) => setTimeout(() => resolve("waiting"), 2_000))])

/**
 * Sends a POST whose body is `body`, by default one that never ends, with
 * `headers` over a client's own, and gives the status it is answered with,
 * once it is.
 */
const unfinished = (
  send: Send,
  headers: Record<string, string> = {},
  body: ReadableStream<Uint8Array> = new ReadableStream<Uint8Array>({
    start: (controller) => controller.enqueue(new TextEncoder().encode("{\"jsonrpc\":"))
  })
) =>
  send(
    new Request("http://127.0.0.1/mcp", {
      method: "POST",
      body,
      duplex: "half",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers
      }
    })
  ).then((response) => response.status)

/** Waits on the live clock until `ready` holds. */
const until = async (ready: () => boolean) => {
  while (!ready()) await new Promise((resolve) => setTimeout(resolve, 5))
}

/**
 * A stand-in for the transport that keeps sessions as it does: an answer to
 * a POST with no session makes one, of an id of its own, before the answer is
 * written, and a DELETE that names one ends it. With `gatedFirstDelete`, the
 * first DELETE waits until `open` is called; with `streamFrom`, the answer to
 * each `initialize` past that many is a stream that ends once `release` is
 * called; with `holdRequests`, a request of a session is answered only once
 * `release` is called; with `gatedFrom`, the answer to each `initialize` past
 * that many waits, its session made, until `letIn` is called. `peak` is the
 * most it held at once, `held` the ids it holds, `made` how many it has made,
 * `arrived` how many requests of a session it holds back, and `deletes` how
 * many DELETEs it was sent.
 */
const registering = (
  options: {
    readonly gatedFirstDelete?: boolean
    readonly streamFrom?: number
    readonly holdRequests?: boolean
    readonly gatedFrom?: number
  } = {}
) =>
  Effect.gen(function*() {
    const live = new Set<string>()
    const opened = yield* Deferred.make<void>()
    const released = yield* Deferred.make<void>()
    const letIn = yield* Deferred.make<void>()
    if (options.gatedFirstDelete !== true) yield* Deferred.succeed(opened, undefined)
    let made = 0
    let peak = 0
    let deletes = 0
    let arrived = 0
    const routes = Layer.effectDiscard(Effect.gen(function*() {
      const router = yield* HttpRouter.HttpRouter
      yield* router.add("POST", "/mcp", (request) =>
        Effect.gen(function*() {
          const named = request.headers["mcp-session-id"]
          if (named !== undefined) {
            if (options.holdRequests === true) {
              arrived++
              yield* Deferred.await(released)
            }
            return HttpServerResponse.empty({ status: live.has(named) ? 200 : 404 })
          }
          const id = `stand-in-${++made}`
          live.add(id)
          peak = Math.max(peak, live.size)
          // As the transport waits for its answer once it has made the session, so that others can run meanwhile.
          yield* Effect.yieldNow
          if (options.gatedFrom !== undefined && made > options.gatedFrom) yield* Deferred.await(letIn)
          if (options.streamFrom !== undefined && made > options.streamFrom) {
            return HttpServerResponse.stream(
              Stream.concat(
                Stream.make(new TextEncoder().encode("data: first\n\n")),
                Stream.fromEffect(Deferred.await(released)).pipe(Stream.drain)
              ),
              { contentType: "text/event-stream", headers: { "mcp-session-id": id } }
            )
          }
          return HttpServerResponse.empty({ status: 200, headers: { "mcp-session-id": id } })
        }))
      yield* router.add("DELETE", "/mcp", (request) =>
        Effect.gen(function*() {
          if (deletes++ === 0) yield* Deferred.await(opened)
          return HttpServerResponse.empty({ status: live.delete(request.headers["mcp-session-id"] ?? "") ? 204 : 404 })
        }))
    }))
    return {
      routes,
      peak: () => peak,
      held: () => [...live],
      made: () => made,
      arrived: () => arrived,
      deletes: () => deletes,
      open: Deferred.succeed(opened, undefined),
      release: Deferred.succeed(released, undefined),
      letIn: Deferred.succeed(letIn, undefined)
    }
  })

/** Waits `ms` on the live clock, whatever clock the test runs on. */
const liveWait = (ms: number) => Effect.promise(() => new Promise((resolve) => setTimeout(resolve, ms)))

/** Moves the test's clock by `ms`, and lets the sweep it wakes run. */
const advanced = (ms: number) => TestClock.adjust(ms).pipe(Effect.andThen(Effect.sleep(0)))

/**
 * Runs `use` with a handler of what the Engine serves and a way to move the
 * test's clock, which the Engine's sweep of sessions runs on, and to let the
 * sweep it wakes run.
 */
const withClock = <A>(use: (send: Send, advance: (ms: number) => Promise<void>) => Promise<A>) =>
  Effect.gen(function*() {
    const context = yield* Effect.context()
    const advance = (ms: number) => Effect.runPromiseWith(context)(advanced(ms))
    return yield* withHandler((send) => use(send, advance))
  })

layer(idleEngine)("The MCP server's sessions", (it) => {
  it.effect("are ended once idle past sessionIdleMs, and a client then gets 404 and can initialize again", () =>
    withClock(async (send, advance) => {
      const session = await openSession(send)
      await advance(sessionIdleMs - sweepEveryMs)
      const before = await pinged(send, session)
      // Idle from that ping on: one sweep short of the time, and then past it.
      await advance(sessionIdleMs - sweepEveryMs)
      const short = await pinged(send, session)
      await advance(sessionIdleMs + sweepEveryMs)
      const after = await pinged(send, session)
      const again = await openSession(send)
      const listed = await again.request("tools/list", {})
      assert.deepStrictEqual([before, short, after], [200, 200, 404])
      assert.notStrictEqual(again.sessionId, session.sessionId)
      assert.isTrue("result" in listed)
    }))

  it.effect("are never ended with a request in flight, however long it takes, but once idle after it", () =>
    Effect.gen(function*() {
      const { batch, held, release } = yield* heldReads
      const statuses = yield* withClock(async (send, advance) => {
        const busy = await openSession(send)
        const idle = await openSession(send)
        const call = busy.callTool("job", { id: batch })
        await advance(2 * (sessionIdleMs + sweepEveryMs))
        // The idle one ended, so the sweep ran; the busy one has its call still in flight.
        const idleAfter = await pinged(send, idle)
        release()
        const result = await call
        const busyAfter = await pinged(send, busy)
        await advance(sessionIdleMs + sweepEveryMs)
        return [idleAfter, result.isError === true ? "error" : "answered", busyAfter, await pinged(send, busy)]
      }).pipe(Effect.provideService(Batcher.Batcher, held))
      assert.deepStrictEqual(statuses, [404, "answered", 200, 404])
    }))

  it.effect("let the transport refuse an initialize with a foreign Origin, which takes no session and ends none, though every session is held", () =>
    withHandler(async (send) => {
      const held: Array<McpClientSession> = []
      for (let index = 0; index < maxSessions; index++) held.push(await openSession(send))
      // An initialize from a page in a browser, which the transport refuses for its Origin with 403.
      const refused = await post(send, {
        jsonrpc: "2.0",
        id: 9,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "xrio-tests", version: "1" } }
      }, { headers: { origin: "https://page.example" } })
      assert.deepStrictEqual([refused.status, refused.headers.get("mcp-session-id")], [403, null])
      assert.deepStrictEqual(
        await Promise.all(held.map((session) => pinged(send, session))),
        Array.from({ length: maxSessions }, () => 200)
      )
    }))

  it.effect("hold no new client's initialize behind a request of another method that names no session", () =>
    Effect.gen(function*() {
      const { batch, held, release, started } = yield* heldReads
      const opened = yield* withHandler(async (send) => {
        // A 2026-07-28 call of job, which names no session, held in flight, and so past the turn were it to take one.
        const call = stateless(send, "tools/call", { name: "job", arguments: { id: batch } }, { "mcp-name": "job" })
        await until(() => started() === 1)
        const answered = await within(openSession(send).then(() => "opened"))
        release()
        await call
        return answered
      }).pipe(Effect.provideService(Batcher.Batcher, held))
      assert.strictEqual(opened, "opened")
    }))

  it.effect("hold no other client's initialize behind a request whose body has not all come, with a foreign Origin or none", () =>
    withHandler(async (send) => {
      // As from a client whose connection stopped in the middle of its body, and one from a page in a browser.
      void unfinished(send)
      void unfinished(send, { origin: "https://page.example" })
      const opened = await within(openSession(send).then(() => "opened"))
      assert.strictEqual(opened, "opened")
    }))

  it.effect("read a slow body with a foreign Origin to the body's bound before the transport refuses it, holding back no other client meanwhile", () =>
    withHandler(async (send) => {
      // A first mebibyte, then a wait the test ends once another client has opened, then a mebibyte at a time past
      // the bound.
      const chunk = new Uint8Array(2 ** 20).fill(32)
      const { promise: gate, resolve: go } = Promise.withResolvers<void>()
      let sent = 0
      let reading = false
      let settled = false
      const slow = unfinished(
        send,
        { origin: "https://page.example" },
        new ReadableStream<Uint8Array>({
          pull: async (controller) => {
            if (sent > 0) {
              // The second pull: the body is being read, by the middleware once it has the request.
              reading = true
              await gate
            }
            await new Promise((resolve) => setTimeout(resolve, 1))
            sent += chunk.length
            controller.enqueue(chunk)
          }
        })
      ).finally(() => {
        settled = true
      })
      // Or its refusal, were its body not read, which would then come before any read of it.
      await until(() => reading || settled)
      const opened = await within(openSession(send).then(() => "opened"))
      // Its refusal waits for its body: none has come while the other client opened.
      const pendingWhileOpened = !settled
      go()
      // Within 2 s, as the read to the bound takes about 65 ms: past it, as with no bound, "waiting".
      const status = await within(slow)
      assert.deepStrictEqual([opened, pendingWhileOpened], ["opened", true])
      // The transport's refusal, once the read has stopped at the bound, which it reads no further than.
      assert.strictEqual(status, 403)
      assert.isAbove(sent, maxRequestBodyBytes)
      assert.isAtMost(sent, maxRequestBodyBytes + 2 * chunk.length)
    }))

  it("keep, on the REST listener's server, Node's request timeout of 300 s, which ends a request whose body never finishes", () => {
    // A check of the setting, on the server the Engine listens with: no request waits the 300 s here.
    assert.strictEqual(restNodeServer(() => undefined)().requestTimeout, 300_000)
  })

  it.effect("keep a session whose request gets a 404 that is not the transport's for a session it lacks", () =>
    withClock(async (send, advance) => {
      const session = await openSession(send)
      // A request of 2026-07-28's form, which the transport answers without looking the session up: a method it does
      // not serve, 404 with a JSON-RPC error.
      const refused = await stateless(send, "no/such", {}, session.headers)
      await advance(sessionIdleMs + sweepEveryMs)
      // Still counted, so ended once idle, as the sweep ends any.
      assert.strictEqual(refused.status, 404)
      assert.isAbove(refused.text.length, 0)
      assert.strictEqual(await pinged(send, session), 404)
    }))

  it.effect("past maxSessions, an initialize ends the one idle longest, never one with a request in flight", () =>
    Effect.gen(function*() {
      const { batch, held, release } = yield* heldReads
      const statuses = yield* withClock(async (send, advance) => {
        // The first opened, and so idle longest, but with a call in flight.
        const busy = await openSession(send)
        const call = busy.callTool("job", { id: batch })
        const others: Array<McpClientSession> = []
        for (let index = 1; index < maxSessions; index++) {
          others.push(await openSession(send))
          await advance(1)
        }
        const [longest, next] = others
        const newest = await openSession(send)
        const after = [await pinged(send, longest!), await pinged(send, next!), await pinged(send, newest)]
        release()
        await call
        return [...after, await pinged(send, busy)]
      }).pipe(Effect.provideService(Batcher.Batcher, held))
      assert.deepStrictEqual(statuses, [404, 200, 200, 200])
    }))

  it.effect("past maxSessions with every other session in use, an initialize is refused with 503, and none is ended", () =>
    Effect.gen(function*() {
      const { batch, held, release, started } = yield* heldReads
      const answered = yield* withClock(async (send) => {
        const busy: Array<McpClientSession> = []
        for (let index = 0; index < maxSessions; index++) busy.push(await openSession(send))
        const calls = busy.map((session) => session.callTool("job", { id: batch }))
        // Each call in flight, past the middleware that counts it, once its read of the Batch has begun.
        await until(() => started() === maxSessions)
        const refused = await post(send, {
          jsonrpc: "2.0",
          id: 7,
          method: "initialize",
          params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "xrio-tests", version: "1" } }
        })
        const kept = await Promise.all(busy.map((session) => pinged(send, session)))
        release()
        await Promise.all(calls)
        const later = await openSession(send)
        return { refused, kept, later: await pinged(send, later) }
      }).pipe(Effect.provideService(Batcher.Batcher, held))
      const error = Schema.decodeUnknownSync(Schema.Struct({
        id: Schema.Number,
        error: Schema.Struct({ code: Schema.Number, message: Schema.String })
      }))(answered.refused.messages[0])
      assert.strictEqual(answered.refused.status, 503)
      assert.strictEqual(answered.refused.headers.get("retry-after"), String(retryAfterSeconds))
      assert.isNull(answered.refused.headers.get("mcp-session-id"))
      assert.deepStrictEqual([error.id, error.error.code], [7, atCapacityCode])
      assert.include(error.error.message, `holds ${maxSessions} sessions`)
      assert.deepStrictEqual(answered.kept, Array.from({ length: maxSessions }, () => 200))
      assert.strictEqual(answered.later, 200)
    }))
})

/**
 * The test's clock, but that its wall time is ahead of it by what `ahead`
 * gives, as a system's clock set forward is; its monotonic time is the test
 * clock's.
 */
const setForward = (clock: Clock.Clock, ahead: () => number): Clock.Clock => ({
  currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe() + ahead(),
  currentTimeMillis: Effect.sync(() => clock.currentTimeMillisUnsafe() + ahead()),
  currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe() + BigInt(ahead()) * 1_000_000n,
  currentTimeNanos: Effect.sync(() => clock.currentTimeNanosUnsafe() + BigInt(ahead()) * 1_000_000n),
  monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
  monotonicTimeNanos: clock.monotonicTimeNanos,
  sleep: (duration) => clock.sleep(duration)
})

layer(idleEngine)("The MCP server's sessions, on a clock set forward", (it) => {
  it.effect("are not ended early when the system's clock is set forward, their idle time read on monotonic time", () =>
    Effect.gen(function*() {
      const clock = yield* Clock.Clock
      // The test clock moved from the context that holds it, the routes built on the clock set forward.
      const context = yield* Effect.context()
      const advance = (ms: number) => Effect.runPromiseWith(context)(advanced(ms))
      let ahead = 0
      const statuses = yield* withHandler(async (send) => {
        const session = await openSession(send)
        ahead = 2 * sessionIdleMs
        await advance(sweepEveryMs)
        const after = await pinged(send, session)
        return [after]
      }).pipe(Effect.provideService(Clock.Clock, setForward(clock, () => ahead)))
      assert.deepStrictEqual(statuses, [200])
    }))
})

describe("The MCP server's sessions' telemetry", () => {
  it.effect("exports the Engine's end of a session, and no session's id in a log line or a span", () =>
    Effect.gen(function*() {
      const collector = yield* makeCollector()
      const telemetry = Telemetry.layer({
        collector: Schema.decodeUnknownSync(Telemetry.CollectorUrl)(collector.endpoint)
      }).pipe(Layer.orDie)
      const context = yield* Effect.context()
      const { ended, sessionIds } = yield* withHandler(async (send) => {
        const first = await openSession(send)
        const second = await openSession(send)
        await second.request("tools/list", {})
        await Effect.runPromiseWith(context)(advanced(sessionIdleMs + sweepEveryMs))
        return {
          ended: [await pinged(send, first), await pinged(send, second)],
          sessionIds: [first.sessionId, second.sessionId]
        }
      }, telemetry)
      const text = collector.received.map((sent) => sent.body).join("\n")
      assert.deepStrictEqual(ended, [404, 404])
      // The sweep's own span, so that what it exports is seen here.
      assert.include(text, "McpSessions.end")
      for (const id of sessionIds) assert.notInclude(text, id)
    }).pipe(Effect.provide(idleEngine), Effect.scoped, isolated))
})

/**
 * A stand-in for the transport, which `bounded` bounds as it does the
 * transport: an answer to a POST with no session gives the session
 * `stand-in`; one with it, while the session lasts, is a stream that ends once
 * `release` is called, and after it `404` with no body, the transport's answer
 * to a session it does not have; and a DELETE, counted, waits until `open` is
 * called when the stand-in is `gated`, ends the session and is answered `204`,
 * or `404` once it has ended. When `abandoned`, an answer to a POST with no
 * session sets the session's header, as the transport's to an `initialize`
 * does, and then never comes, so that its client can leave before it is
 * written.
 */
const standIn = (options: { readonly gated?: boolean; readonly abandoned?: boolean } = {}) =>
  Effect.gen(function*() {
    const released = yield* Deferred.make<void>()
    const opened = yield* Deferred.make<void>()
    if (options.gated !== true) yield* Deferred.succeed(opened, undefined)
    let deletes = 0
    let alive = true
    const routes = Layer.effectDiscard(Effect.gen(function*() {
      const router = yield* HttpRouter.HttpRouter
      yield* router.add("POST", "/mcp", (request) =>
        options.abandoned === true && request.headers["mcp-session-id"] === undefined
          // As the transport answers an `initialize`: the session made and its header set before the answer is
          // ready, then a wait a client that leaves interrupts.
          ? HttpEffect.appendPreResponseHandler((_request, response) =>
            Effect.succeed(HttpServerResponse.setHeader(response, "mcp-session-id", "stand-in"))
          ).pipe(Effect.andThen(Effect.interruptible(Effect.never)))
          : Effect.sync(() =>
            request.headers["mcp-session-id"] === undefined
              ? HttpServerResponse.empty({ status: 200, headers: { "mcp-session-id": "stand-in" } })
              : alive
              ? HttpServerResponse.stream(
                Stream.concat(
                  Stream.make(new TextEncoder().encode("data: first\n\n")),
                  Stream.fromEffect(Deferred.await(released)).pipe(Stream.drain)
                ),
                { contentType: "text/event-stream" }
              )
              : HttpServerResponse.empty({ status: 404 })
          ))
      yield* router.add("DELETE", "/mcp", () =>
        Effect.gen(function*() {
          deletes++
          yield* Deferred.await(opened)
          const was = alive
          alive = false
          return HttpServerResponse.empty({ status: was ? 204 : 404 })
        }))
    }))
    return {
      routes,
      release: Deferred.succeed(released, undefined),
      open: Deferred.succeed(opened, undefined),
      deletes: () =>
        deletes
    }
  })

/** A handler of the Web's requests of `routes`, bounded as the Engine's transport is, on the test's clock. */
const servedOn = (routes: Layer.Layer<never, never, HttpRouter.HttpRouter>, tracer?: Tracer.Tracer) =>
  Effect.gen(function*() {
    const context = yield* Effect.context()
    const served = bounded(routes, "/mcp", 1_000_000).pipe(Layer.provide(Layer.succeedContext(context)))
    // A tracer the requests' fibers run under, when one is given.
    const { handler, dispose } = HttpRouter.toWebHandler(
      tracer === undefined ? served : served.pipe(Layer.provideMerge(Layer.succeed(Tracer.Tracer, tracer)))
    )
    yield* Effect.addFinalizer(() => Effect.promise(dispose))
    return (
      method: string,
      headers: Record<string, string>,
      options: { readonly signal?: AbortSignal; readonly body?: string } = {}
    ) =>
      Effect.promise(() =>
        handler(
          new Request("http://127.0.0.1/mcp", {
            method,
            // As a client of the transport sends them, which it refuses a request without.
            headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
            ...(options.signal === undefined ? {} : { signal: options.signal }),
            ...(options.body === undefined ? {} : { body: options.body })
          })
        )
      )
  })

const ofStandIn = { "mcp-session-id": "stand-in" }

/** The body of an `initialize`, as a client of a revision with sessions sends one. */
const initializeBody = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "xrio-tests", version: "1" } }
})

describe("The MCP server's sessions, on a stand-in transport", () => {
  it.effect("are never ended while an answer's stream is open, but once idle after it ends", () =>
    Effect.gen(function*() {
      const { routes, release, deletes } = yield* standIn()
      const send = yield* servedOn(routes)
      yield* send("POST", {})
      const streaming = yield* send("POST", ofStandIn)
      const reader = streaming.body!.getReader()
      const first = yield* Effect.promise(() => reader.read())
      yield* advanced(2 * (sessionIdleMs + sweepEveryMs))
      const whileOpen = deletes()
      yield* release
      const rest = yield* Effect.promise(() => reader.read())
      yield* advanced(sessionIdleMs - sweepEveryMs)
      const shortOfIdle = deletes()
      yield* advanced(2 * sweepEveryMs)
      const afterIdle = deletes()
      assert.isFalse(first.done)
      assert.isTrue(rest.done)
      assert.deepStrictEqual([whileOpen, shortOfIdle, afterIdle], [0, 0, 1])
    }).pipe(Effect.scoped))

  it.effect("hold a request that comes while its session is being ended until it has, and it then gets 404", () =>
    Effect.gen(function*() {
      const { routes, open, deletes } = yield* standIn({ gated: true })
      const send = yield* servedOn(routes)
      yield* send("POST", {})
      // The sweep's end of the idle session waits in the stand-in's DELETE.
      yield* advanced(sessionIdleMs + sweepEveryMs)
      let answeredAt: "before" | "after" | undefined
      const answer = Effect.runPromise(send("POST", ofStandIn)).then((response) => {
        answeredAt ??= "before"
        return response
      })
      yield* liveWait(100)
      const before = answeredAt
      answeredAt = "after"
      yield* open
      const response = yield* Effect.promise(() => answer)
      assert.strictEqual(deletes(), 1)
      assert.isUndefined(before)
      assert.strictEqual(response.status, 404)
    }).pipe(Effect.scoped))

  it.effect("end at once a session whose initialize's client left before its answer was written", () =>
    Effect.gen(function*() {
      const { routes, deletes } = yield* standIn({ abandoned: true })
      const send = yield* servedOn(routes)
      const controller = new AbortController()
      const answer = Effect.runPromise(send("POST", {}, { signal: controller.signal, body: initializeBody }))
      yield* liveWait(50)
      controller.abort()
      const status = yield* Effect.promise(() => answer.then((response) => response.status, () => "rejected" as const))
      yield* liveWait(50)
      // Ended through the stand-in's DELETE as its answer was written, before any sweep.
      assert.strictEqual(deletes(), 1, `answered ${status}`)
    }).pipe(Effect.scoped))

  it.effect("let go of the turn of an initialize whose client left while it held it, so that the next is answered", () =>
    Effect.gen(function*() {
      const { routes, made, letIn } = yield* registering({ gatedFrom: 0 })
      const send = yield* servedOn(routes)
      // The first holds the turn, waiting in the transport for its answer, when its client leaves.
      const controller = new AbortController()
      const left = Effect.runPromise(send("POST", {}, { signal: controller.signal, body: initializeBody })).catch(() =>
        "left"
      )
      yield* Effect.promise(() => until(() => made() === 1))
      controller.abort()
      yield* Effect.promise(() => left)
      yield* letIn
      const next = yield* Effect.raceFirst(
        send("POST", {}, { body: initializeBody }).pipe(Effect.map((answer) => answer.status)),
        liveWait(2_000).pipe(Effect.as("waiting"))
      )
      assert.strictEqual(next, 200)
    }).pipe(Effect.scoped))

  it.effect("end the next idle session when the one idle longest has a request in flight as it is reached, rather than refuse", () =>
    Effect.gen(function*() {
      // A tracer that, once armed, acts at the first span of an end: after the candidate is chosen, before `end`
      // checks it, the one place a test can act in between.
      let armed: (() => void) | undefined
      const watching = Tracer.make({
        span: (options) => {
          if (options.name === "McpSessions.end" && armed !== undefined) {
            const act = armed
            armed = undefined
            act()
          }
          return Tracer.nativeTracer.span(options)
        }
      })
      const { routes, held, release } = yield* registering({ holdRequests: true })
      const send = yield* servedOn(routes, watching)
      const ids: Array<string> = []
      for (let index = 0; index < maxSessions; index++) {
        ids.push((yield* send("POST", {}, { body: initializeBody })).headers.get("mcp-session-id") ?? "")
        // So that the first is idle longest, then the second.
        yield* advanced(1)
      }
      const [oldest, next] = [ids[0] ?? "", ids[1] ?? ""]
      // The session idle longest begins a request, which the stand-in holds in flight, as the first end reaches it.
      armed = () => void Effect.runFork(send("POST", { "mcp-session-id": oldest }))
      const answer = yield* send("POST", {}, { body: initializeBody })
      const kept = held()
      yield* release
      assert.strictEqual(answer.status, 200)
      assert.deepStrictEqual([kept.includes(oldest), kept.includes(next), kept.length], [true, false, maxSessions])
    }).pipe(Effect.scoped))

  it.effect("let the transport hold one more than maxSessions at most, however many initialize at once", () =>
    Effect.gen(function*() {
      const { routes, peak, held } = yield* registering()
      const send = yield* servedOn(routes)
      // Half of them with an `Mcp-Method` header too, which the transport reads only of a request of 2026-07-28's.
      const answers = yield* Effect.forEach(
        Array.from(
          { length: 2 * maxSessions + 2 },
          (_, index) => send("POST", index % 2 === 0 ? {} : { "mcp-method": "initialize" }, { body: initializeBody })
        ),
        (posted) => posted,
        { concurrency: "unbounded" }
      )
      assert.isTrue(answers.every((answer) => answer.status === 200))
      assert.deepStrictEqual([peak(), held().length], [maxSessions + 1, maxSessions])
    }).pipe(Effect.scoped))

  it.effect("let no initialize reach the transport while an end is in progress, so that it never holds more than 65", () =>
    Effect.gen(function*() {
      const { routes, peak, made, open } = yield* registering({ gatedFirstDelete: true })
      const send = yield* servedOn(routes)
      for (let index = 0; index < maxSessions; index++) yield* send("POST", {}, { body: initializeBody })
      // The sweep finds them all idle, and waits in the first one's DELETE, the transport still holding it.
      yield* advanced(sessionIdleMs + sweepEveryMs)
      const first = yield* Effect.forkChild(send("POST", {}, { body: initializeBody }))
      const second = yield* Effect.forkChild(send("POST", {}, { body: initializeBody }))
      // A stated weakness: 50 ms on the live clock for both to reach the turn. On a machine loaded enough that
      // neither has by then, the test passes whether or not they wait for the end; it never fails falsely.
      yield* liveWait(50)
      // Neither has reached the transport while the end is in progress.
      const madeWhileEnding = made()
      yield* open
      yield* Fiber.join(first)
      yield* Fiber.join(second)
      assert.deepStrictEqual([madeWhileEnding, peak() <= maxSessions + 1], [maxSessions, true])
    }).pipe(Effect.scoped))

  it.effect("count a session whose end has begun as held until the transport has answered its DELETE, as an initialize is answered", () =>
    Effect.gen(function*() {
      const { routes, held, made, open, letIn } = yield* registering({ gatedFirstDelete: true, gatedFrom: maxSessions })
      const send = yield* servedOn(routes)
      for (let index = 0; index < maxSessions; index++) yield* send("POST", {}, { body: initializeBody })
      // The 65th is made by the transport, and waits there for its answer; the sweep then begins to end the idle
      // ones, and waits in the first one's DELETE, the transport still holding it.
      const answering = yield* Effect.forkChild(
        send("POST", {}, { body: initializeBody }).pipe(Effect.map((answer) => [answer.status, held().length]))
      )
      yield* Effect.promise(() => until(() => made() === maxSessions + 1))
      yield* advanced(sessionIdleMs + sweepEveryMs)
      yield* letIn
      // Its answer waits for that end: while the DELETE waits, the transport still holds 65. A stated weakness:
      // 100 ms on the live clock for an answer that does not wait to come, as for the one above.
      const whileEnding = yield* Effect.raceFirst(
        Fiber.join(answering).pipe(Effect.as("answered")),
        liveWait(100).pipe(Effect.as("waiting"))
      )
      yield* open
      const [status, heldAtAnswer] = yield* Fiber.join(answering)
      assert.strictEqual(whileEnding, "waiting")
      assert.strictEqual(status, 200)
      assert.isAtMost(heldAtAnswer ?? 0, maxSessions)
    }).pipe(Effect.scoped))

  it.effect("let another client initialize while an initialize's answer is still being written", () =>
    Effect.gen(function*() {
      const { routes, release } = yield* registering({ streamFrom: 0 })
      const send = yield* servedOn(routes)
      // The first answer's stream held open, as by a client that has stopped reading it.
      const streaming = yield* send("POST", {}, { body: initializeBody })
      const reader = streaming.body!.getReader()
      yield* Effect.promise(() => reader.read())
      const second = yield* Effect.raceFirst(
        send("POST", {}, { body: initializeBody }).pipe(Effect.map((answer) => answer.status)),
        liveWait(2_000).pipe(Effect.as("waiting"))
      )
      yield* release
      assert.strictEqual(second, 200)
    }).pipe(Effect.scoped))

  it.effect("end no session while its initialize's answer is still being written", () =>
    Effect.gen(function*() {
      const { routes, deletes, release } = yield* registering({ streamFrom: 0 })
      const send = yield* servedOn(routes)
      const streaming = yield* send("POST", {}, { body: initializeBody })
      const reader = streaming.body!.getReader()
      yield* Effect.promise(() => reader.read())
      yield* advanced(2 * (sessionIdleMs + sweepEveryMs))
      const whileOpen = deletes()
      yield* release
      yield* Effect.promise(() => reader.read())
      // Idle from the end of its answer on: kept one sweep short of the idle time, and ended past it.
      yield* advanced(sessionIdleMs - sweepEveryMs)
      const short = deletes()
      yield* advanced(2 * sweepEveryMs)
      assert.deepStrictEqual([whileOpen, short, deletes()], [0, 0, 1])
    }).pipe(Effect.scoped))

  it.effect("refuse an initialize past maxSessions under its own id, though the transport's answer is a stream", () =>
    Effect.gen(function*() {
      const { routes, held, arrived, deletes, release } = yield* registering({
        streamFrom: maxSessions,
        holdRequests: true
      })
      const send = yield* servedOn(routes)
      const ids: Array<string> = []
      for (let index = 0; index < maxSessions; index++) {
        ids.push((yield* send("POST", {}, { body: initializeBody })).headers.get("mcp-session-id") ?? "")
      }
      // Each session with a request held in flight, waited for until the stand-in holds all of them.
      const inFlight = yield* Effect.forEach(ids, (id) => Effect.forkChild(send("POST", { "mcp-session-id": id })))
      yield* Effect.promise(() => until(() => arrived() === maxSessions))
      const refused = yield* send("POST", {}, { body: initializeBody.replace("\"id\":1", "\"id\":7") })
      const body = yield* Effect.promise(() => refused.json())
      // The refused initialize's own session is ended at once: the stand-in holds the 64 in use, and was sent one DELETE.
      const after = [held().length, deletes()]
      yield* release
      yield* Effect.forEach(inFlight, Fiber.join)
      assert.strictEqual(refused.status, 503)
      assert.deepStrictEqual(Schema.decodeUnknownSync(Schema.Struct({ id: Schema.Number }))(body).id, 7)
      assert.deepStrictEqual(after, [maxSessions, 1])
    }).pipe(Effect.scoped))

  it.effect("end a session the sweep found idle only if it is still idle when the sweep reaches it", () =>
    Effect.gen(function*() {
      const { routes, held, open } = yield* registering({ gatedFirstDelete: true })
      const send = yield* servedOn(routes)
      yield* send("POST", {}, { body: initializeBody })
      const second = (yield* send("POST", {}, { body: initializeBody })).headers.get("mcp-session-id") ?? ""
      // The sweep finds both idle, and waits in the first one's DELETE; the second is used meanwhile.
      yield* advanced(sessionIdleMs + sweepEveryMs)
      const used = yield* send("POST", { "mcp-session-id": second })
      yield* open
      yield* Effect.sleep(0)
      assert.strictEqual(used.status, 200)
      assert.deepStrictEqual(held(), [second])
    }).pipe(Effect.scoped))

  it.effect("refuse to be built around a transport that added no route for a DELETE at its path", () =>
    Effect.gen(function*() {
      const postOnly = Layer.effectDiscard(Effect.gen(function*() {
        const router = yield* HttpRouter.HttpRouter
        yield* router.add("POST", "/mcp", () => Effect.succeed(HttpServerResponse.empty({ status: 200 })))
      }))
      const built = yield* Effect.exit(Layer.build(
        bounded(postOnly, "/mcp", 1_000_000).pipe(
          Layer.provide(HttpRouter.layer)
        )
      ))
      assert.isTrue(built._tag === "Failure")
      assert.include(String(built._tag === "Failure" ? built.cause : ""), "added no route for a DELETE at /mcp")
    }).pipe(Effect.scoped))

  it.effect("let go of a session its client ends with a DELETE, which the Engine then ends no more", () =>
    Effect.gen(function*() {
      const { routes, deletes } = yield* standIn()
      const send = yield* servedOn(routes)
      yield* send("POST", {})
      const ended = yield* send("DELETE", ofStandIn)
      yield* advanced(2 * (sessionIdleMs + sweepEveryMs))
      assert.strictEqual(ended.status, 204)
      // The client's alone: no DELETE of the Engine's after it.
      assert.strictEqual(deletes(), 1)
    }).pipe(Effect.scoped))
})
