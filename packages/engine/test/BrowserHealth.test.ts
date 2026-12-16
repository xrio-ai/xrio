// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { BrowserMemory, Connection, Framing } from "@xrio-ai/driver"
import { Clock, Deferred, Effect, Exit, Fiber, Queue, Schedule, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import * as BrowserHealth from "../src/BrowserHealth.ts"
import { makeStandIn } from "./StandIn.ts"

/**
 * A connection to a stand-in browser that answers the commands named in
 * `answered` at once, with an empty result, and never answers any other.
 */
const connectionAnswering = (answered: ReadonlyArray<string>) =>
  makeStandIn(({ method }) => Effect.succeed(answered.includes(method) ? { processInfo: [] } : undefined)).pipe(
    Effect.map(({ connection }) => connection)
  )

/** A command as the connection sends it. */
const sentCommand = Schema.fromJsonString(Schema.Struct({ id: Schema.Number, method: Schema.String }))

/** What a check asks the browser's network service, which `fed` answers at once. */
const networkServiceAsk = "Storage.getCookies"

const quickly = Effect.runSync(BrowserHealth.decodeLimits({ answerTimeoutMs: 50 }))

/** A reader that gives each process 1 MiB, so that a check's sum is how many it read. */
const readsOneMiB: BrowserMemory.Reader = { bytesOf: () => Effect.succeed(1024 * 1024) }

/**
 * A connection to a stand-in browser that answers at once, listing as its
 * processes `listed`, each by its type, with ids from 1 in order.
 */
const connectionListing = (listed: ReadonlyArray<string>) =>
  makeStandIn(({ method }) =>
    Effect.succeed(
      method === "SystemInfo.getProcessInfo"
        ? { processInfo: listed.map((type, index) => ({ type, id: index + 1, cpuTime: 0 })) }
        : {}
    )
  ).pipe(Effect.map(({ connection }) => connection))

/**
 * A connection to a stand-in browser whose pipe the test writes (`write`),
 * which gives the ids of the commands sent to it, in order (`nextSent`), and
 * answers one when told (`answer`), but for the network service's, which it
 * answers at once, so that a case sees only the commands it is about. With `readPast`, which waits until the
 * connection has read `bytes` of long messages in all, a test on the test
 * clock orders a long message's pieces, an ask's timeout and an answer as
 * it means to.
 */
const fed = Effect.gen(function*() {
  const encoder = new TextEncoder()
  const messages = yield* Queue.unbounded<Uint8Array>()
  const sent = yield* Queue.unbounded<number>()
  const connection = yield* Connection.make({
    incoming: (limitOf, heard) => Stream.fromQueue(messages).pipe(Framing.decodeMessages(limitOf, heard)),
    send: (message) =>
      Schema.decodeUnknownEffect(sentCommand)(message).pipe(
        Effect.orDie,
        Effect.flatMap(({ id, method }) =>
          method === networkServiceAsk
            ? write(`{"id":${id},"result":{"cookies":[]}}\0`)
            : Queue.offer(sent, id)
        )
      )
  })
  const write = (text: string | Uint8Array) =>
    Queue.offer(messages, typeof text === "string" ? encoder.encode(text) : text)
  const readPast = (bytes: number) =>
    Effect.gen(function*() {
      while (connection.longBytesReceived() < bytes) yield* Effect.yieldNow
    })
  return {
    connection,
    write,
    readPast,
    nextSent: Queue.take(sent),
    answer: (id: number) => write(`{"id":${id},"result":{}}\0`)
  }
})

describe("decodeLimits", () => {
  it.effect("gives each limit left out its default", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(yield* BrowserHealth.decodeLimits(), {
        checkIntervalMs: 10_000,
        answerTimeoutMs: 30_000,
        sessionsPerBrowser: 1_000,
        maxMemoryMiB: 2_048
      })
      assert.deepStrictEqual(yield* BrowserHealth.decodeLimits({ sessionsPerBrowser: 1, answerTimeoutMs: 1 }), {
        checkIntervalMs: 10_000,
        answerTimeoutMs: 1,
        sessionsPerBrowser: 1,
        maxMemoryMiB: 2_048
      })
    }))

  // A limit of none would replace every browser at its first check, or never check it.
  it.effect("refuses a limit below 1 or not a whole number", () =>
    Effect.gen(function*() {
      for (
        const settings of [
          { checkIntervalMs: 0 },
          { answerTimeoutMs: -1 },
          { sessionsPerBrowser: 0 },
          { maxMemoryMiB: 1.5 }
        ]
      ) {
        const error = yield* Effect.flip(BrowserHealth.decodeLimits(settings))
        assert.strictEqual(error._tag, "InvalidBrowserLimits", JSON.stringify(settings))
      }
    }))
})

describe("check", () => {
  it.live("takes a browser that answers no command within its time to hang", () =>
    Effect.gen(function*() {
      const connection = yield* connectionAnswering([])
      assert.deepStrictEqual(yield* BrowserHealth.check(connection, quickly, readsOneMiB), { _tag: "Unanswered" })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("gives an answer a long message held up as long again once the message has ended", () =>
    Effect.gen(function*() {
      const { answer, connection, nextSent, readPast, write } = yield* fed
      const checking = yield* Effect.forkChild(BrowserHealth.check(connection, quickly, undefined))
      const first = yield* nextSent
      // A long event of 40 ms, a piece each 5 ms, which ends just before the check's 50 ms.
      const start = "{\"method\":\"Long.event\",\"params\":{\"a\":\""
      const piece = "a".repeat(16 * 1024)
      yield* write(start)
      for (let tick = 0; tick < 8; tick++) {
        yield* write(piece)
        yield* TestClock.adjust("5 millis")
      }
      yield* write("\"}}\0")
      yield* readPast(start.length + 8 * piece.length + 4)
      // Its first ask times out at 50 ms; its answer then, at 60, no longer counts. Asked again, it answers.
      yield* TestClock.adjust("10 millis")
      const second = yield* nextSent
      yield* TestClock.adjust("10 millis")
      yield* answer(first)
      yield* answer(second)
      assert.deepStrictEqual(yield* Fiber.join(checking), { _tag: "Healthy" })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("gives an answer as long again when a long message begun before the check ends within it", () =>
    Effect.gen(function*() {
      const { answer, connection, nextSent, readPast, write } = yield* fed
      // 96 KiB of a long event before the check, and nothing more of it until its last bytes, with its
      // terminator, at 40 ms, within the check's 50 ms; the first answer comes after them, at 60 ms, too late.
      const start = `{"method":"Long.event","params":{"a":"${"a".repeat(96 * 1024)}`
      yield* write(start)
      yield* readPast(start.length)
      const checking = yield* Effect.forkChild(BrowserHealth.check(connection, quickly, undefined))
      const first = yield* nextSent
      yield* TestClock.adjust("40 millis")
      yield* write("aaaa\"}}\0")
      yield* readPast(start.length + 8)
      yield* TestClock.adjust("10 millis")
      const second = yield* nextSent
      yield* TestClock.adjust("10 millis")
      yield* answer(first)
      yield* answer(second)
      assert.deepStrictEqual(yield* Fiber.join(checking), { _tag: "Healthy" })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("gives an answer a long message holds up for longer than ten of its checks' times, once the message has ended", () =>
    Effect.gen(function*() {
      const encoder = new TextEncoder()
      const scope = yield* Effect.scope
      const messages = yield* Queue.unbounded<Uint8Array>()
      const start = encoder.encode("{\"method\":\"Long.event\",\"params\":{\"a\":\"")
      const piece = encoder.encode("a".repeat(16 * 1024))
      const longEnded = yield* Deferred.make<void>()
      let asked = 0
      const connection = yield* Connection.make({
        incoming: (limitOf, heard) => Stream.fromQueue(messages).pipe(Framing.decodeMessages(limitOf, heard)),
        send: (message) =>
          Effect.gen(function*() {
            const { id } = yield* Schema.decodeUnknownEffect(sentCommand)(message).pipe(Effect.orDie)
            asked++
            const answer = encoder.encode(`{"id":${id},"result":{}}\0`)
            yield* Effect.andThen(Deferred.await(longEnded), Queue.offer(messages, answer)).pipe(Effect.forkIn(scope))
          })
      })
      let written = 0
      /** Writes `pieces` of the long event, and waits until the connection has read all of it written so far. */
      const write = (...pieces: ReadonlyArray<Uint8Array>) =>
        Effect.gen(function*() {
          for (const bytes of pieces) {
            yield* Queue.offer(messages, bytes)
            written += bytes.length
          }
          while (connection.longBytesReceived() < written) yield* Effect.yieldNow
        })
      // A long event, long already as the check begins, with 66 pieces more, one each 10 ms of the test's clock,
      // each read before the time moves on: 660 ms of it, past ten of the check's 50 ms; then its end and the
      // answer after it.
      yield* write(start, piece, piece, piece, piece)
      const checking = yield* Effect.forkChild(BrowserHealth.check(connection, quickly, undefined))
      for (let tick = 0; tick < 66; tick++) {
        yield* write(piece)
        yield* TestClock.adjust("10 millis")
      }
      yield* Queue.offer(messages, encoder.encode("\"}}\0"))
      yield* Deferred.succeed(longEnded, undefined)
      assert.deepStrictEqual(yield* Fiber.join(checking), { _tag: "Healthy" })
      // Asked again after each 50 ms the message held its answer up: more than ten asks in all.
      assert.isAbove(asked, 10)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("waits out a long message that comes slowly for longer than a minute, and answers after it", () =>
    Effect.gen(function*() {
      const encoder = new TextEncoder()
      const scope = yield* Effect.scope
      const messages = yield* Queue.unbounded<Uint8Array>()
      const longEnded = yield* Deferred.make<void>()
      const connection = yield* Connection.make({
        incoming: (limitOf, heard) => Stream.fromQueue(messages).pipe(Framing.decodeMessages(limitOf, heard)),
        send: (message) =>
          Effect.gen(function*() {
            const { id } = yield* Schema.decodeUnknownEffect(sentCommand)(message).pipe(Effect.orDie)
            yield* Effect.andThen(
              Deferred.await(longEnded),
              Queue.offer(messages, encoder.encode(`{"id":${id},"result":{}}\0`))
            ).pipe(
              Effect.forkIn(scope)
            )
          })
      })
      const limits = yield* BrowserHealth.decodeLimits({ answerTimeoutMs: 30_000 })
      const checking = yield* Effect.forkChild(BrowserHealth.check(connection, limits, undefined))
      // 65 seconds of a long event, a piece each second, as a slow pipe would give it, and then its end.
      yield* Queue.offer(messages, encoder.encode("{\"method\":\"Long.event\",\"params\":{\"a\":\""))
      for (let second = 0; second < 65; second++) {
        yield* Queue.offer(messages, encoder.encode("a".repeat(128 * 1024)))
        yield* TestClock.adjust("1 second")
      }
      yield* Queue.offer(messages, encoder.encode("\"}}\0"))
      yield* Deferred.succeed(longEnded, undefined)
      assert.deepStrictEqual(yield* Fiber.join(checking), { _tag: "Healthy" })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("takes a browser that drips one message without end to hang within ten minutes, no ask running past them", () =>
    Effect.gen(function*() {
      // A wall clock that steps back 90 seconds meanwhile, which the ten minutes do not count.
      const base = yield* Clock.Clock
      let offset = 0
      const wall = () => base.currentTimeMillisUnsafe() + offset
      const clock: Clock.Clock = {
        currentTimeMillisUnsafe: wall,
        currentTimeMillis: Effect.sync(wall),
        currentTimeNanosUnsafe: () => BigInt(wall()) * 1_000_000n,
        currentTimeNanos: Effect.sync(() => BigInt(wall()) * 1_000_000n),
        monotonicTimeNanosUnsafe: () => base.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: base.monotonicTimeNanos,
        sleep: (duration) => base.sleep(duration)
      }
      const encoder = new TextEncoder()
      const messages = yield* Queue.unbounded<Uint8Array>()
      const connection = yield* Connection.make({
        incoming: (limitOf, heard) => Stream.fromQueue(messages).pipe(Framing.decodeMessages(limitOf, heard)),
        send: () => Effect.void
      })
      // 35 seconds an ask, which ten minutes do not divide: the last ask is cut short at them.
      const limits = yield* BrowserHealth.decodeLimits({ answerTimeoutMs: 35_000 })
      const checking = yield* Effect.forkChild(
        BrowserHealth.check(connection, limits, undefined).pipe(Effect.provideService(Clock.Clock, clock))
      )
      yield* Queue.offer(messages, encoder.encode(`{"method":"Long.event","params":{"a":"${"a".repeat(128 * 1024)}`))
      for (let second = 0; second < 600; second++) {
        yield* Queue.offer(messages, encoder.encode("a"))
        if (second === 300) offset -= 90_000
        yield* TestClock.adjust("1 second")
      }
      yield* Effect.yieldNow
      assert.deepStrictEqual(checking.pollUnsafe()?.pipe(Exit.map((health) => health._tag)), Exit.succeed("Unanswered"))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("waits out its whole time for a first answer, though that is longer than the ten minutes it asks again for", () =>
    Effect.gen(function*() {
      const messages = yield* Queue.unbounded<Uint8Array>()
      const connection = yield* Connection.make({
        incoming: (limitOf, heard) => Stream.fromQueue(messages).pipe(Framing.decodeMessages(limitOf, heard)),
        send: () => Effect.void
      })
      // Fifteen minutes for an answer, and no message at all meanwhile.
      const limits = yield* BrowserHealth.decodeLimits({ answerTimeoutMs: 15 * 60_000 })
      const checking = yield* Effect.forkChild(BrowserHealth.check(connection, limits, undefined))
      yield* TestClock.adjust("11 minutes")
      assert.isUndefined(checking.pollUnsafe())
      yield* TestClock.adjust("4 minutes")
      yield* Effect.yieldNow
      assert.deepStrictEqual(checking.pollUnsafe()?.pipe(Exit.map((health) => health._tag)), Exit.succeed("Unanswered"))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("gives an answer as long again when a long message's terminator alone comes within the check", () =>
    Effect.gen(function*() {
      const { answer, connection, nextSent, readPast, write } = yield* fed
      // All of a long event but its terminator before the check; the terminator alone at 40 ms; the answer at 60.
      const event = `{"method":"Long.event","params":{"a":"${"a".repeat(96 * 1024)}"}}`
      yield* write(event)
      yield* readPast(event.length)
      const checking = yield* Effect.forkChild(BrowserHealth.check(connection, quickly, undefined))
      const first = yield* nextSent
      yield* TestClock.adjust("40 millis")
      yield* write(new Uint8Array([0]))
      yield* readPast(event.length + 1)
      yield* TestClock.adjust("10 millis")
      const second = yield* nextSent
      yield* TestClock.adjust("10 millis")
      yield* answer(first)
      yield* answer(second)
      assert.deepStrictEqual(yield* Fiber.join(checking), { _tag: "Healthy" })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("gives as its wait the whole of a check that asked again past a long message, and no answer came", () =>
    Effect.gen(function*() {
      const { connection, nextSent, readPast, write } = yield* fed
      const start = `{"method":"Long.event","params":{"a":"${"a".repeat(96 * 1024)}`
      yield* write(start)
      yield* readPast(start.length)
      const checking = yield* Effect.forkChild(BrowserHealth.checkTimed(connection, quickly, undefined))
      yield* nextSent
      // More of the long event within the first ask's 50 ms, so it is asked again, for 50 ms more.
      yield* TestClock.adjust("40 millis")
      yield* write("aaaa")
      yield* readPast(start.length + 4)
      yield* TestClock.adjust("10 millis")
      yield* nextSent
      yield* TestClock.adjust("50 millis")
      const { health, waitedMs } = yield* Fiber.join(checking)
      assert.deepStrictEqual(health, { _tag: "Unanswered" })
      assert.strictEqual(waitedMs, 2 * quickly.answerTimeoutMs)
      assert.strictEqual(BrowserHealth.unansweredReason(waitedMs), "did not answer in the 100 ms its check waited")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("takes a browser that answers nothing to hang, though a short event is split across its check", () =>
    Effect.gen(function*() {
      const encoder = new TextEncoder()
      const connection = yield* Connection.make({
        incoming: (limitOf, heard) =>
          Stream.make(encoder.encode("{\"method\":\"Short."), encoder.encode("event\",\"params\":{}}\0")).pipe(
            Stream.schedule(Schedule.spaced("30 millis")),
            Framing.decodeMessages(limitOf, heard)
          ),
        send: () => Effect.void
      })
      assert.deepStrictEqual(yield* BrowserHealth.check(connection, quickly, undefined), { _tag: "Unanswered" })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("takes a browser whose long message stops coming to hang, by a deadline", () =>
    Effect.gen(function*() {
      const encoder = new TextEncoder()
      const connection = yield* Connection.make({
        // 96 KiB of a long event, and then nothing.
        incoming: (limitOf, heard) =>
          Stream.make(
            encoder.encode("{\"method\":\"Long.event\",\"params\":{\"a\":\""),
            encoder.encode("a".repeat(96 * 1024))
          ).pipe(Stream.concat(Stream.never), Framing.decodeMessages(limitOf, heard)),
        send: () => Effect.void
      })
      assert.deepStrictEqual(yield* BrowserHealth.check(connection, quickly, undefined), { _tag: "Unanswered" })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("takes a browser that sends only whole messages, and no answer, to hang", () =>
    Effect.gen(function*() {
      // Short events every 10 ms, each whole: they say nothing of an answer that does not come.
      const event = new TextEncoder().encode("{\"method\":\"Short.event\",\"params\":{}}\0")
      const connection = yield* Connection.make({
        incoming: (limitOf, heard) =>
          Stream.tick("10 millis").pipe(Stream.map(() => event), Framing.decodeMessages(limitOf, heard)),
        send: () => Effect.void
      })
      assert.deepStrictEqual(yield* BrowserHealth.check(connection, quickly, undefined), { _tag: "Unanswered" })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect(
    "gives the list of processes a long message held up as long again once the message has ended",
    () =>
      Effect.gen(function*() {
        const { answer, connection, nextSent, readPast, write } = yield* fed
        const checking = yield* Effect.forkChild(BrowserHealth.check(connection, quickly, readsOneMiB))
        // Its version, answered at once.
        yield* answer(yield* nextSent)
        // Asked for its processes the first time, it sends a long event of 40 ms, a piece each 5 ms, which ends
        // just before the check's 50 ms.
        yield* nextSent
        const start = "{\"method\":\"Long.event\",\"params\":{\"a\":\""
        const piece = "a".repeat(16 * 1024)
        yield* write(start)
        for (let tick = 0; tick < 8; tick++) {
          yield* write(piece)
          yield* TestClock.adjust("5 millis")
        }
        yield* write("\"}}\0")
        yield* readPast(start.length + 8 * piece.length + 4)
        // Its first ask times out at 50 ms; asked again, it answers after that event.
        yield* TestClock.adjust("10 millis")
        const second = yield* nextSent
        yield* write(`{"id":${second},"result":{"processInfo":[]}}\0`)
        assert.deepStrictEqual(yield* Fiber.join(checking), { _tag: "Healthy" })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.live("asks only whether it and its network service answer when its memory is not to be read", () =>
    Effect.gen(function*() {
      const connection = yield* connectionAnswering(["Browser.getVersion", networkServiceAsk])
      assert.deepStrictEqual(yield* BrowserHealth.check(connection, quickly, undefined), { _tag: "Healthy" })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // The browser's own process answers while its network service, which loads
  // every Session's pages, does not, as when a thread of that service stops
  // serving: the browser answers every other check, and every page waits.
  it.live("takes a browser whose network service does not answer within its time to have a network service that hangs", () =>
    Effect.gen(function*() {
      for (const memory of [undefined, readsOneMiB]) {
        const connection = yield* connectionAnswering(["Browser.getVersion", "SystemInfo.getProcessInfo"])
        assert.deepStrictEqual(yield* BrowserHealth.check(connection, quickly, memory), {
          _tag: "NetworkServiceUnanswered"
        })
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // A hang that began after the first answer is found in the same check,
  // not one interval and timeout later.
  it.live(
    "takes a browser that answers but does not list its processes within its time to hang",
    () =>
      Effect.gen(function*() {
        const connection = yield* connectionAnswering(["Browser.getVersion", networkServiceAsk])
        assert.deepStrictEqual(yield* BrowserHealth.check(connection, quickly, readsOneMiB), { _tag: "Unanswered" })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.live(
    "leaves a browser that lists no process it can read healthy",
    () =>
      Effect.gen(function*() {
        const connection = yield* connectionAnswering([
          "Browser.getVersion",
          networkServiceAsk,
          "SystemInfo.getProcessInfo"
        ])
        assert.deepStrictEqual(yield* BrowserHealth.check(connection, quickly, readsOneMiB), { _tag: "Healthy" })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})

describe("check's memory", () => {
  it.live("takes a browser whose processes but its renderers take more than its limit to have grown", () =>
    Effect.gen(function*() {
      const limits = yield* BrowserHealth.decodeLimits({ answerTimeoutMs: 1_000, maxMemoryMiB: 2 })
      const listed = ["browser", "renderer", "renderer", "renderer", "GPU", "network.mojom.NetworkService"]
      const grown = yield* BrowserHealth.check(yield* connectionListing(listed), limits, readsOneMiB)
      assert.deepStrictEqual(grown, { _tag: "Grown", bytes: 3 * 1024 * 1024 })
      // At its limit, with its renderers' memory left out, it has not.
      const atLimit = yield* BrowserHealth.check(yield* connectionListing(listed.slice(0, 5)), limits, readsOneMiB)
      assert.deepStrictEqual(atLimit, { _tag: "Healthy" })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("leaves a browser whose memory cannot be read healthy, and one that ended out", () =>
    Effect.gen(function*() {
      const limits = yield* BrowserHealth.decodeLimits({ answerTimeoutMs: 1_000, maxMemoryMiB: 1 })
      const listed = ["browser", "GPU", "network.mojom.NetworkService"]
      const refusing: BrowserMemory.Reader = {
        bytesOf: (id) =>
          id === 2 ? Effect.fail(new BrowserMemory.MemoryUnread({ id, reason: "refused" })) : readsOneMiB.bytesOf(id)
      }
      assert.deepStrictEqual(yield* BrowserHealth.check(yield* connectionListing(listed), limits, refusing), {
        _tag: "Healthy"
      })
      const ending: BrowserMemory.Reader = {
        bytesOf: (id) => id === 2 ? Effect.undefined : readsOneMiB.bytesOf(id)
      }
      assert.deepStrictEqual(yield* BrowserHealth.check(yield* connectionListing(listed), limits, ending), {
        _tag: "Grown",
        bytes: 2 * 1024 * 1024
      })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})

describe("counts", () => {
  it("counts every process except the renderers, which hold Sessions' pages", () => {
    assert.deepStrictEqual(
      ["browser", "renderer", "GPU", "network.mojom.NetworkService"].map(BrowserHealth.counts),
      [true, false, true, true]
    )
  })
})
