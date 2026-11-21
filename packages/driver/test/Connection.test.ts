// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Clock, Duration, Effect, Exit, Fiber, Logger, Scope, Stream } from "effect"
import { TestClock } from "effect/testing"
import * as Connection from "../src/Connection.ts"
import { CdpConnectionClosed, CdpTargetGone, CdpTimeout } from "../src/Errors.ts"
import { attach, makeFakeBrowser, targetInfo } from "./FakeBrowser.ts"
import { steppableWallClock } from "./SteppableClock.ts"

/**
 * A failure's tag and, for a `CdpTimeout`, its fields, which an assertion of
 * deep equality on the error itself, by its name and message alone, would not
 * compare.
 */
const timeoutOf = (failure: { readonly _tag: string }) =>
  failure instanceof CdpTimeout
    ? { _tag: failure._tag, method: failure.method, timeoutMs: failure.timeoutMs, sent: failure.sent }
    : { _tag: failure._tag }

describe("Connection", () => {
  it.effect("sends a command and returns its result", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser()
      const connection = yield* Connection.make(browser.transport)
      const fiber = yield* Effect.forkChild(connection.send("Browser.getVersion"))
      const sent = yield* browser.nextSent
      assert.strictEqual(sent.method, "Browser.getVersion")
      assert.deepStrictEqual(sent.params, {})
      assert.isUndefined(sent.sessionId)
      yield* browser.reply({ id: sent.id, result: { product: "Chrome/156.0.8078.80" } })
      const version = yield* Fiber.join(fiber)
      assert.strictEqual(version.product, "Chrome/156.0.8078.80")
    }))

  it.effect("routes a command to an attached target and matches answers by id", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser()
      const connection = yield* Connection.make(browser.transport)
      const first = yield* Effect.forkChild(
        connection.attached("s1").send("Page.navigate", { url: "https://a.test/" })
      )
      const second = yield* Effect.forkChild(
        connection.attached("s2").send("Page.navigate", { url: "https://b.test/" })
      )
      const sentFirst = yield* browser.nextSent
      const sentSecond = yield* browser.nextSent
      assert.strictEqual(sentFirst.sessionId, "s1")
      assert.strictEqual(sentSecond.sessionId, "s2")
      yield* browser.reply({ id: sentSecond.id, result: { frameId: "b" } })
      yield* browser.reply({ id: sentFirst.id, result: { frameId: "a" } })
      assert.strictEqual((yield* Fiber.join(first)).frameId, "a")
      assert.strictEqual((yield* Fiber.join(second)).frameId, "b")
    }))

  it.effect("fails with the browser's error", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser()
      const connection = yield* Connection.make(browser.transport)
      const fiber = yield* Effect.forkChild(Effect.flip(connection.send("Page.navigate", { url: "x" })))
      const sent = yield* browser.nextSent
      yield* browser.reply({ id: sent.id, error: { code: -32602, message: "Invalid parameters", data: "url" } })
      const error = yield* Fiber.join(fiber)
      assert.strictEqual(error._tag, "CdpProtocolError")
      if (error._tag === "CdpProtocolError") {
        assert.strictEqual(error.method, "Page.navigate")
        assert.strictEqual(error.code, -32602)
        assert.strictEqual(error.data, "url")
      }
    }))

  it.effect("times out when the browser does not answer", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser()
      const connection = yield* Connection.make(browser.transport)
      const fiber = yield* Effect.forkChild(
        Effect.flip(connection.send("Browser.getVersion", {}, { timeout: "5 seconds" }))
      )
      yield* browser.nextSent
      yield* TestClock.adjust("5 seconds")
      const error = yield* Fiber.join(fiber)
      assert.deepStrictEqual([error._tag, error._tag === "CdpTimeout" ? error.timeoutMs : 0], ["CdpTimeout", 5_000])
    }))

  it.effect("fails at once the commands waiting on a target the browser says detached, and no other channel's", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser()
      const connection = yield* Connection.make(browser.transport)
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
      yield* attach(browser, undefined, "S2", targetInfo("P2", "page"))
      const gone = yield* Effect.forkChild(Effect.flip(connection.attached("S1").send("DOM.getDocument")))
      const other = yield* Effect.forkChild(connection.attached("S2").send("DOM.getDocument"))
      const browserWide = yield* Effect.forkChild(connection.send("Browser.getVersion"))
      const sent = yield* Effect.replicateEffect(browser.nextSent, 3)
      yield* browser.emit("Target.detachedFromTarget", { sessionId: "S1", targetId: "P1" })
      // No clock moves: it does not wait for its timeout.
      assert.deepStrictEqual(yield* Fiber.join(gone), new CdpTargetGone({ method: "DOM.getDocument" }))
      for (const command of sent) {
        if (command.sessionId !== "S1") {
          yield* browser.reply({ id: command.id, result: { product: "Chrome", root: {} } })
        }
      }
      yield* Fiber.join(other)
      yield* Fiber.join(browserWide)
    }))

  it.effect("fails at once the commands waiting on the channels attached below a target that detached", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser()
      const connection = yield* Connection.make(browser.transport)
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
      yield* attach(browser, "S1", "S2", targetInfo("F1", "iframe"))
      yield* attach(browser, "S2", "S3", targetInfo("W1", "worker"))
      const frame = yield* Effect.forkChild(Effect.flip(connection.attached("S2").send("DOM.getDocument")))
      const worker = yield* Effect.forkChild(
        Effect.flip(connection.attached("S3").send("Runtime.runIfWaitingForDebugger"))
      )
      yield* Effect.replicateEffect(browser.nextSent, 2)
      // The browser may report the page alone.
      yield* browser.emit("Target.detachedFromTarget", { sessionId: "S1", targetId: "P1" })
      assert.deepStrictEqual(
        [(yield* Fiber.join(frame))._tag, (yield* Fiber.join(worker))._tag],
        ["CdpTargetGone", "CdpTargetGone"]
      )
    }))

  it.effect("fails with CdpTargetGone a command the browser answers as sent to a channel it no longer has", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(() => ({
        error: { code: -32001, message: "Session with given id not found." }
      }))
      const connection = yield* Connection.make(browser.transport)
      const error = yield* Effect.flip(connection.attached("S1").send("DOM.getDocument"))
      assert.deepStrictEqual(error, new CdpTargetGone({ method: "DOM.getDocument" }))
    }))

  it.effect("abandoned, fails the commands waiting and every later one at once, and ends", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser()
      const connection = yield* Connection.make(browser.transport)
      const waiting = yield* Effect.forkChild(Effect.flip(connection.send("Browser.getVersion")))
      yield* browser.nextSent
      yield* connection.abandon("It stopped answering")
      // No clock moves: neither waits for its timeout.
      const errors = [yield* Fiber.join(waiting), yield* Effect.flip(connection.send("Browser.getVersion"))]
      for (const error of errors) {
        assert.deepStrictEqual(
          [error._tag, error._tag === "CdpConnectionClosed" ? error.reason : ""],
          ["CdpConnectionClosed", "It stopped answering"]
        )
      }
      yield* connection.closed
    }))

  it.effect("runs onSent once the transport has taken the command, and never for one refused before", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser()
      const connection = yield* Connection.make(browser.transport)
      const sent: Array<string> = []
      const onSent = Effect.sync(() => sent.push("sent"))
      const fiber = yield* Effect.forkChild(connection.send("Browser.getVersion", undefined, { onSent }))
      const command = yield* browser.nextSent
      yield* browser.reply({ id: command.id, result: { product: "Chrome/156.0.8078.80" } })
      yield* Fiber.join(fiber)
      assert.deepStrictEqual(sent, ["sent"])
      // A transport that refuses the command, on a connection still open: no command was queued, so no hook.
      const other = yield* makeFakeBrowser()
      const refusing = yield* Connection.make({
        ...other.transport,
        send: () => Effect.fail(new CdpConnectionClosed({ reason: "The browser pipe is closed" }))
      })
      const refused = yield* Effect.flip(refusing.send("Browser.getVersion", undefined, { onSent }))
      assert.strictEqual(refused._tag, "CdpConnectionClosed")
      assert.deepStrictEqual(sent, ["sent"])
      // On a closed connection, the command is refused before the transport sees it.
      yield* connection.abandon("It stopped answering")
      const error = yield* Effect.flip(connection.send("Browser.getVersion", undefined, { onSent }))
      assert.strictEqual(error._tag, "CdpConnectionClosed")
      assert.deepStrictEqual(sent, ["sent"])
    }))

  it.effect("writes nothing once a command's deadline has passed, and waits for an answer only until the deadline", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser()
      const connection = yield* Connection.make(browser.transport)
      const now = yield* Clock.currentTimeMillis
      // Past: not written, and marked so.
      const late = yield* Effect.flip(connection.send("Browser.getVersion", {}, { deadline: now }))
      assert.deepStrictEqual(timeoutOf(late), {
        _tag: "CdpTimeout",
        method: "Browser.getVersion",
        timeoutMs: 0,
        sent: false
      })
      // Ahead: written, and waited for until the deadline, before the timeout's 5 seconds, which it reports.
      const fiber = yield* Effect.forkChild(
        Effect.flip(connection.send("Browser.getVersion", {}, { timeout: "5 seconds", deadline: now + 1_000 }))
      )
      const written = yield* browser.nextSent
      assert.strictEqual(written.method, "Browser.getVersion")
      yield* TestClock.adjust("1 second")
      assert.deepStrictEqual(timeoutOf(yield* Fiber.join(fiber)), {
        _tag: "CdpTimeout",
        method: "Browser.getVersion",
        timeoutMs: 1_000,
        sent: undefined
      })
      // A deadline gives a timeout without an end one, which it reports in whole milliseconds.
      const endless = yield* Effect.forkChild(
        Effect.flip(connection.send("Browser.getVersion", {}, { timeout: Duration.infinity, deadline: now + 1_020 }))
      )
      yield* browser.nextSent
      yield* TestClock.adjust("20 millis")
      assert.deepStrictEqual(timeoutOf(yield* Fiber.join(endless)), {
        _tag: "CdpTimeout",
        method: "Browser.getVersion",
        timeoutMs: 20,
        sent: undefined
      })
    }))

  it.effect("takes an answer or a refusal read past the deadline as late, though it beat the timer, but not a detach, and a NaN deadline as passed", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser()
      // The wall clock moves 50 ms past a 20 ms deadline while the timer, the test clock's, has not fired: as when
      // the thread is busy until the answer is read. The connection reads answers by it.
      const { clock, step } = yield* steppableWallClock
      const connection = yield* Connection.make(browser.transport).pipe(Effect.provideService(Clock.Clock, clock))
      const now = clock.currentTimeMillisUnsafe()
      const fiber = yield* Effect.forkChild(
        Effect.flip(connection.send("Browser.getVersion", {}, { timeout: "5 seconds", deadline: now + 20 })).pipe(
          Effect.provideService(Clock.Clock, clock)
        )
      )
      const written = yield* browser.nextSent
      step(50)
      yield* browser.reply({ id: written.id, result: { product: "Chrome" } })
      assert.deepStrictEqual(timeoutOf(yield* Fiber.join(fiber)), {
        _tag: "CdpTimeout",
        method: "Browser.getVersion",
        timeoutMs: 20,
        sent: undefined
      })
      // So is the browser's refusal, read past the deadline.
      const refusedAt = clock.currentTimeMillisUnsafe()
      const refusing = yield* Effect.forkChild(
        Effect.flip(connection.send("Browser.getVersion", {}, { timeout: "5 seconds", deadline: refusedAt + 20 })).pipe(
          Effect.provideService(Clock.Clock, clock)
        )
      )
      const refused = yield* browser.nextSent
      step(50)
      yield* browser.reply({ id: refused.id, error: { code: -32602, message: "Invalid parameters" } })
      assert.deepStrictEqual(timeoutOf(yield* Fiber.join(refusing)), {
        _tag: "CdpTimeout",
        method: "Browser.getVersion",
        timeoutMs: 20,
        sent: undefined
      })
      // And a target's session not found, read past the deadline, is late too; read in time, the target is gone.
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
      const lost = (late: boolean) =>
        Effect.gen(function*() {
          const sentAt = clock.currentTimeMillisUnsafe()
          const sending = yield* Effect.forkChild(
            Effect.flip(connection.attached("S1").send("DOM.getDocument", {}, { deadline: sentAt + 20 })).pipe(
              Effect.provideService(Clock.Clock, clock)
            )
          )
          const command = yield* browser.nextSent
          if (late) step(50)
          yield* browser.reply({
            id: command.id,
            sessionId: "S1",
            error: { code: -32001, message: "Session with given id not found." }
          })
          return (yield* Fiber.join(sending))._tag
        })
      assert.deepStrictEqual([yield* lost(true), yield* lost(false)], ["CdpTimeout", "CdpTargetGone"])
      // A target's detach is no answer: read past the deadline, it is still the target gone.
      const detaching = yield* Effect.forkChild(
        Effect.flip(
          connection.attached("S1").send("DOM.getDocument", {}, {
            timeout: "5 seconds",
            deadline: clock.currentTimeMillisUnsafe() + 20
          })
        ).pipe(Effect.provideService(Clock.Clock, clock))
      )
      yield* browser.nextSent
      step(50)
      yield* browser.emit("Target.detachedFromTarget", { sessionId: "S1", targetId: "P1" })
      assert.strictEqual((yield* Fiber.join(detaching))._tag, "CdpTargetGone")
      const notANumber = yield* Effect.flip(connection.send("Browser.getVersion", {}, { deadline: Number.NaN }))
      assert.deepStrictEqual(timeoutOf(notANumber), {
        _tag: "CdpTimeout",
        method: "Browser.getVersion",
        timeoutMs: 0,
        sent: false
      })
    }))

  it.effect("judges an answer by when it was read, not by when its caller comes to it", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser()
      // Two wall clocks, each giving the next readings asked of it, then the test clock's: the connection's,
      // which reads the answer in time, and its caller's, which resumes past the deadline.
      const base = yield* Clock.Clock
      const readingsOf = (readings: Array<number>): Clock.Clock => {
        const reading = () => readings.shift() ?? base.currentTimeMillisUnsafe()
        return {
          currentTimeMillisUnsafe: reading,
          currentTimeMillis: Effect.sync(reading),
          currentTimeNanosUnsafe: () => base.currentTimeNanosUnsafe(),
          currentTimeNanos: base.currentTimeNanos,
          monotonicTimeNanosUnsafe: () => base.monotonicTimeNanosUnsafe(),
          monotonicTimeNanos: base.monotonicTimeNanos,
          sleep: (duration) => base.sleep(duration)
        }
      }
      const reader: Array<number> = []
      const caller: Array<number> = []
      const connection = yield* Connection.make(browser.transport).pipe(
        Effect.provideService(Clock.Clock, readingsOf(reader))
      )
      const deadline = base.currentTimeMillisUnsafe() + 20
      const fiber = yield* Effect.forkChild(
        connection.send("Browser.getVersion", {}, { timeout: "5 seconds", deadline }).pipe(
          Effect.provideService(Clock.Clock, readingsOf(caller))
        )
      )
      const written = yield* browser.nextSent
      reader.push(deadline - 1)
      caller.push(deadline + 30, deadline + 30)
      yield* browser.reply({ id: written.id, result: { product: "Chrome" } })
      assert.strictEqual((yield* Fiber.join(fiber)).product, "Chrome")
    }))

  it.effect("reports a timeout shorter than a millisecond in whole milliseconds", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser()
      const connection = yield* Connection.make(browser.transport)
      const fiber = yield* Effect.forkChild(
        Effect.flip(connection.send("Browser.getVersion", {}, { timeout: "1500 micros" }))
      )
      yield* browser.nextSent
      yield* TestClock.adjust("2 millis")
      const error = yield* Fiber.join(fiber)
      assert.deepStrictEqual([error._tag, error._tag === "CdpTimeout" ? error.timeoutMs : 0], ["CdpTimeout", 2])
    }))

  it.effect("delivers events for the requested target only", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser()
      const connection = yield* Connection.make(browser.transport)
      const events = yield* connection.attached("s1").listen("Page.loadEventFired")
      const collected = yield* Effect.forkChild(events.pipe(Stream.take(2), Stream.runCollect))
      yield* browser.reply({ method: "Page.loadEventFired", params: { timestamp: 1 }, sessionId: "s2" })
      yield* browser.reply({ method: "Page.loadEventFired", params: { timestamp: 2 }, sessionId: "s1" })
      yield* browser.reply({ method: "Page.domContentEventFired", params: { timestamp: 3 }, sessionId: "s1" })
      yield* browser.reply({ method: "Page.loadEventFired", params: { timestamp: 4 }, sessionId: "s1" })
      const received = yield* Fiber.join(collected)
      assert.deepStrictEqual(received.map((event) => event.timestamp), [2, 4])
    }))

  it.effect("delivers several events in the order they arrived", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser()
      const connection = yield* Connection.make(browser.transport)
      const events = yield* connection.listenAll(["Page.loadEventFired", "Page.domContentEventFired"])
      const collected = yield* Effect.forkChild(events.pipe(Stream.take(3), Stream.runCollect))
      yield* browser.emit("Page.loadEventFired", { timestamp: 1 })
      yield* browser.emit("Page.frameNavigated", { frame: {}, type: "Navigation" })
      yield* browser.emit("Page.domContentEventFired", { timestamp: 2 })
      yield* browser.emit("Page.loadEventFired", { timestamp: 3 })
      const received = yield* Fiber.join(collected)
      assert.deepStrictEqual(received.map((event) => [event.method, event.params.timestamp]), [
        ["Page.loadEventFired", 1],
        ["Page.domContentEventFired", 2],
        ["Page.loadEventFired", 3]
      ])
    }))

  it.effect("observes each event as it is read, before the answer that follows it, and none once its scope closes", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser((command) =>
        command.method === "Browser.getVersion" ? { result: { product: "Chrome/1" } } : undefined
      )
      const connection = yield* Connection.make(browser.transport)
      const seen: Array<number> = []
      const scope = yield* Scope.make()
      yield* connection.observe(["Page.loadEventFired"], (event) => {
        seen.push(event.params.timestamp)
      }).pipe(Scope.provide(scope))
      // Many events ahead of the answer, as a busy page sends them.
      for (let timestamp = 1; timestamp <= 1_000; timestamp++) {
        yield* browser.emit("Page.loadEventFired", { timestamp })
      }
      yield* connection.send("Browser.getVersion")
      assert.strictEqual(seen.length, 1_000)
      assert.strictEqual(seen.at(-1), 1_000)
      yield* Scope.close(scope, Exit.void)
      yield* browser.emit("Page.loadEventFired", { timestamp: 1_001 })
      yield* connection.send("Browser.getVersion")
      assert.strictEqual(seen.length, 1_000)
    }))

  it.effect("closes when an observer fails on an event, so that no command waits for an answer it would not read, as its own defect", () =>
    Effect.gen(function*() {
      // A handler that reads a field the event lacks, as one reading a malformed event would, and one that throws a
      // value with no text, which the connection must not need in order to close.
      const failing: ReadonlyArray<(event: { readonly params: { readonly frame: { readonly id: string } } }) => void> =
        [
          (event) => {
            assert.isString(event.params.frame.id)
          },
          () => {
            // oxlint-disable-next-line no-throw-literal, typescript/only-throw-error -- a thrown value with no text
            throw Object.create(null)
          }
        ]
      for (const handle of failing) {
        const browser = yield* makeFakeBrowser()
        const connection = yield* Connection.make(browser.transport)
        yield* connection.observe(["Page.frameNavigated"], handle)
        const waiting = yield* Effect.forkChild(Effect.flip(connection.send("Browser.getVersion")))
        // The command is in flight before the event comes.
        yield* browser.waitFor("Browser.getVersion")
        yield* browser.emit("Page.frameNavigated", {})
        const error = yield* Fiber.join(waiting)
        // The connection's own defect, not the browser's, and so for a command sent after it too.
        assert.deepStrictEqual([error._tag, error._tag === "CdpConnectionClosed" ? error.defect : undefined], [
          "CdpConnectionClosed",
          true
        ])
        yield* connection.closed
        const later = yield* Effect.flip(connection.send("Browser.getVersion"))
        assert.strictEqual(later._tag === "CdpConnectionClosed" ? later.defect : undefined, true)
      }
    }))

  it.effect("logs why it stopped reading, though its scope closes as soon as it has, and closes though logging fails", () =>
    Effect.gen(function*() {
      const logged: Array<unknown> = []
      // A logger that records, and one that fails.
      const loggers = [
        Logger.make((options) => void logged.push(options.message)),
        Logger.make(() => {
          // oxlint-disable-next-line no-throw-literal, typescript/only-throw-error -- a logger that fails
          throw Object.create(null)
        })
      ]
      for (const logger of loggers) {
        yield* Effect.gen(function*() {
          const browser = yield* makeFakeBrowser()
          const scope = yield* Scope.make()
          const connection = yield* Connection.make(browser.transport).pipe(Scope.provide(scope))
          yield* connection.observe(["Page.frameNavigated"], (event) => {
            assert.isString(event.params.frame.id)
          }).pipe(Scope.provide(scope))
          const waiting = yield* Effect.forkChild(Effect.flip(connection.send("Browser.getVersion")))
          yield* browser.waitFor("Browser.getVersion")
          yield* browser.emit("Page.frameNavigated", {})
          assert.strictEqual((yield* Fiber.join(waiting))._tag, "CdpConnectionClosed")
          yield* connection.closed
          // Closed as soon as the connection has.
          yield* Scope.close(scope, Exit.void)
        }).pipe(Effect.provide(Logger.layer([logger])))
      }
      assert.deepStrictEqual(logged.map((message) => (Array.isArray(message) ? message[0] : message)), [
        "The connection stopped reading the browser's messages"
      ])
    }))

  it.effect("observes in each scope the same observing effect runs in, until that scope alone closes", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser((command) =>
        command.method === "Browser.getVersion" ? { result: { product: "Chrome/1" } } : undefined
      )
      const connection = yield* Connection.make(browser.transport)
      let seen = 0
      const observing = connection.observe(["Page.loadEventFired"], () => {
        seen++
      })
      const first = yield* Scope.make()
      const second = yield* Scope.make()
      yield* observing.pipe(Scope.provide(first))
      yield* observing.pipe(Scope.provide(second))
      yield* browser.emit("Page.loadEventFired", { timestamp: 1 })
      yield* connection.send("Browser.getVersion")
      assert.strictEqual(seen, 2)
      yield* Scope.close(first, Exit.void)
      yield* browser.emit("Page.loadEventFired", { timestamp: 2 })
      yield* connection.send("Browser.getVersion")
      assert.strictEqual(seen, 3)
      yield* Scope.close(second, Exit.void)
    }))

  it.effect("delivers events from every channel, each with the channel it arrived on", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser()
      const connection = yield* Connection.make(browser.transport)
      const events = yield* connection.listenEverywhere(["Target.detachedFromTarget"])
      const collected = yield* Effect.forkChild(events.pipe(Stream.take(3), Stream.runCollect))
      yield* browser.emit("Target.detachedFromTarget", { sessionId: "A" })
      yield* browser.emit("Target.attachedToTarget", { sessionId: "B" }, "P1")
      yield* browser.emit("Target.detachedFromTarget", { sessionId: "B" }, "P1")
      yield* browser.emit("Target.detachedFromTarget", { sessionId: "C" }, "P2")
      const received = yield* Fiber.join(collected)
      assert.deepStrictEqual(received.map((event) => [event.cdpSessionId, event.params.sessionId]), [
        [undefined, "A"],
        ["P1", "B"],
        ["P2", "C"]
      ])
    }))

  it.effect("ignores malformed messages and keeps working", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser()
      const connection = yield* Connection.make(browser.transport)
      const fiber = yield* Effect.forkChild(connection.send("Browser.getVersion"))
      const sent = yield* browser.nextSent
      yield* browser.replyRaw("not json")
      yield* browser.replyRaw("{\"neither\":\"id nor method\"}")
      yield* browser.reply({ id: sent.id, result: { product: "Chrome" } })
      assert.strictEqual((yield* Fiber.join(fiber)).product, "Chrome")
    }))

  it.effect("fails waiting commands, and later ones, when the browser closes the connection", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser()
      const connection = yield* Connection.make(browser.transport)
      const fiber = yield* Effect.forkChild(Effect.flip(connection.send("Browser.getVersion")))
      yield* browser.nextSent
      yield* browser.close
      const error = yield* Fiber.join(fiber)
      // The browser's doing, not a defect of the connection's.
      assert.deepStrictEqual([error._tag, error._tag === "CdpConnectionClosed" ? error.defect : true], [
        "CdpConnectionClosed",
        undefined
      ])
      yield* connection.closed
      const later = yield* Effect.flip(connection.send("Browser.getVersion"))
      assert.deepStrictEqual([later._tag, later._tag === "CdpConnectionClosed" ? later.defect : true], [
        "CdpConnectionClosed",
        undefined
      ])
    }))

  it.effect("reports why the transport failed", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser()
      const connection = yield* Connection.make(browser.transport)
      const fiber = yield* Effect.forkChild(Effect.flip(connection.send("Browser.getVersion")))
      yield* browser.nextSent
      yield* browser.fail("The browser crashed")
      const error = yield* Fiber.join(fiber)
      assert.deepStrictEqual(
        [error._tag, error._tag === "CdpConnectionClosed" ? error.reason : ""],
        ["CdpConnectionClosed", "The browser crashed"]
      )
    }))

  it.effect("ends event streams when the connection closes", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser()
      const connection = yield* Connection.make(browser.transport)
      const events = yield* connection.listen("Page.loadEventFired")
      const collected = yield* Effect.forkChild(Stream.runCollect(events))
      yield* browser.reply({ method: "Page.loadEventFired", params: { timestamp: 1 } })
      yield* browser.close
      assert.deepStrictEqual((yield* Fiber.join(collected)).map((event) => event.timestamp), [1])
    }))

  it.effect("ends a subscription's stream, after the events that came before, when its scope closes", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(() => ({ result: {} }))
      const connection = yield* Connection.make(browser.transport)
      const scope = yield* Scope.make()
      const events = yield* connection.listen("Page.loadEventFired").pipe(Scope.provide(scope))
      yield* browser.emit("Page.loadEventFired", { timestamp: 1 })
      // Answered after the event, so that the event has arrived once the answer has.
      yield* connection.send("Page.enable")
      yield* Scope.close(scope, Exit.void)
      yield* browser.emit("Page.loadEventFired", { timestamp: 2 })
      assert.deepStrictEqual((yield* Stream.runCollect(events)).map((event) => event.timestamp), [1])
    }))

  it.effect("ends at once a listener that subscribes after the connection closed", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser()
      const connection = yield* Connection.make(browser.transport)
      yield* browser.close
      yield* connection.closed
      const events = yield* connection.listen("Page.loadEventFired")
      assert.deepStrictEqual(yield* Stream.runCollect(events), [])
    }))
})
