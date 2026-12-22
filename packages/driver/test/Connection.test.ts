// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import {
  Cause,
  Clock,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Logger,
  Queue,
  References,
  Scheduler,
  Schema,
  Scope,
  Stream
} from "effect"
import { TestClock } from "effect/testing"
import { constants } from "node:buffer"
import * as Connection from "../src/Connection.ts"
import { CdpConnectionClosed, CdpTargetGone, CdpTimeout } from "../src/Errors.ts"
import * as Frames from "../src/Frames.ts"
import { checkedFrom, decodeMessages, type LimitOf } from "../src/Framing.ts"
import { exportedSpans } from "./ExportedSpans.ts"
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

/** An answer to `DOM.getOuterHTML` of `length` characters. */
const outerHTML = (length: number) => ({ outerHTML: "a".repeat(length) })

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

  it.effect("sends a command only when its sendIf answers true as the transport takes it", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser((command) => ({ result: { product: String(command.id) } }))
      const connection = yield* Connection.make(browser.transport)
      const refused = yield* Effect.flip(connection.send("Browser.getVersion", {}, { sendIf: () => false }))
      assert.deepStrictEqual(timeoutOf(refused), {
        _tag: "CdpTimeout",
        method: "Browser.getVersion",
        timeoutMs: 0,
        sent: false
      })
      const sent = yield* connection.send("Browser.getVersion", {}, { sendIf: () => true })
      // Only the second went: the first never reached the browser.
      assert.strictEqual((yield* browser.nextSent).id, Number(sent.product))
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

  it.effect("tells of a malformed message by its length, quoting none of it", () => {
    const logged: Array<string> = []
    return Effect.gen(function*() {
      const browser = yield* makeFakeBrowser()
      const connection = yield* Connection.make(browser.transport)
      // The connection reads messages one at a time, so once the answer after it is read, the warning is logged.
      const fiber = yield* Effect.forkChild(connection.send("Browser.getVersion"))
      const sent = yield* browser.nextSent
      yield* browser.replyRaw("not json, https://reader:PASSWORDSECRET6161@shop.example/p")
      yield* browser.reply({ id: sent.id, result: { product: "Chrome" } })
      yield* Fiber.join(fiber)
      const warning = logged.find((line) => line.includes("Ignored a malformed message")) ?? ""
      assert.include(warning, "\"length\":58")
      assert.notInclude(warning, "PASSWORDSECRET6161")
      assert.notInclude(warning, "reader")
    }).pipe(Effect.provide(Logger.layer([Logger.map(Logger.formatJson, (line) => void logged.push(line))])))
  })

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

  it.effect("closes with its transport's reason once the transport refuses a command as closed, though the browser's messages still come", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser()
      // As when the browser's command pipe has closed before its event pipe: writes are refused, reading goes on.
      let refused = 0
      const connection = yield* Connection.make({
        ...browser.transport,
        send: (message, deadline) =>
          refused === 0 && message.includes(`"Browser.getVersion"`)
            ? browser.transport.send(message, deadline)
            : Effect.suspend(() => {
              refused += 1
              return Effect.fail(new CdpConnectionClosed({ reason: "The browser pipe is closed" }))
            })
      })
      const waiting = yield* Effect.forkChild(Effect.flip(connection.send("Browser.getVersion")))
      yield* browser.nextSent
      const first = yield* Effect.flip(connection.send("SystemInfo.getInfo"))
      // In the step the write was refused, so that whatever decides next takes the connection for ended.
      assert.isTrue(connection.hasEnded())
      yield* connection.closed
      const later = yield* Effect.flip(connection.send("Browser.getVersion"))
      for (const error of [first, yield* Fiber.join(waiting), later]) {
        assert.deepStrictEqual(
          [error._tag, error._tag === "CdpConnectionClosed" ? error.reason : ""],
          ["CdpConnectionClosed", "The browser pipe is closed"]
        )
      }
      // The later command was refused by the connection, not handed to the transport.
      assert.strictEqual(refused, 1)
    }))

  it.effect("traces the close on a write its transport refuses, and nothing more for a write it takes", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(() => ({ result: {} }))
      let refusing = false
      const connection = yield* Connection.make({
        ...browser.transport,
        send: (message, deadline) =>
          refusing
            ? Effect.fail(new CdpConnectionClosed({ reason: "The browser pipe is closed" }))
            : browser.transport.send(message, deadline)
      })
      const taken = yield* exportedSpans(connection.send("SystemInfo.getInfo"))
      assert.notInclude(taken.texts.split("\n"), "Connection.closeOnRefusedWrite")
      refusing = true
      const refused = yield* exportedSpans(connection.send("SystemInfo.getInfo"))
      assert.include(refused.texts.split("\n"), "Connection.closeOnRefusedWrite")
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

  it.effect("ends a target's event streams, after the events that came before, once the browser says it detached, with those of the channels below it, and no other channel's nor every channel's", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(() => ({ result: {} }))
      const connection = yield* Connection.make(browser.transport)
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
      yield* attach(browser, "S1", "S2", targetInfo("F1", "iframe"))
      yield* attach(browser, undefined, "S3", targetInfo("P2", "page"))
      const page = yield* connection.attached("S1").listenAll(["Page.lifecycleEvent", "Page.loadEventFired"])
      const frame = yield* connection.attached("S2").listen("Page.loadEventFired")
      const other = yield* connection.attached("S3").listen("Page.loadEventFired")
      const browserWide = yield* connection.listen("Target.targetDestroyed")
      // Target following reads every channel through one subscription, which must outlive every target.
      const everywhere = yield* connection.listenEverywhere(["Page.loadEventFired"])
      yield* browser.emit("Page.loadEventFired", { timestamp: 1 }, "S1")
      yield* browser.emit("Page.loadEventFired", { timestamp: 2 }, "S2")
      // The browser may report the page alone.
      yield* browser.emit("Target.detachedFromTarget", { sessionId: "S1", targetId: "P1" })
      yield* browser.emit("Page.loadEventFired", { timestamp: 3 }, "S3")
      yield* browser.emit("Target.targetDestroyed", { targetId: "P1" })
      // Answered after the events, so that they have all arrived once the answer has.
      yield* connection.send("Browser.getVersion")
      assert.deepStrictEqual((yield* Stream.runCollect(page)).map(({ params }) => params), [{ timestamp: 1 }])
      assert.deepStrictEqual(yield* Stream.runCollect(frame), [{ timestamp: 2 }])
      // The others go on: each gives what came, and nothing has ended it.
      assert.deepStrictEqual(yield* Stream.runCollect(Stream.take(other, 1)), [{ timestamp: 3 }])
      assert.deepStrictEqual(yield* Stream.runCollect(Stream.take(browserWide, 1)), [{ targetId: "P1" }])
      assert.deepStrictEqual(
        (yield* Stream.runCollect(Stream.take(everywhere, 3))).map(({ cdpSessionId }) => cdpSessionId),
        ["S1", "S2", "S3"]
      )
    }))

  it.effect("tells a target's channel ended, as its detach or the connection's close, without asking the browser, and keeps the detach", () =>
    Effect.gen(function*() {
      // A browser that answers only the marker, so that an end known only by asking would not come.
      const browser = yield* makeFakeBrowser((command) =>
        command.method === "Browser.getVersion" ? { result: {} } : undefined
      )
      const connection = yield* Connection.make(browser.transport)
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
      yield* attach(browser, "S1", "S2", targetInfo("F1", "iframe"))
      yield* attach(browser, undefined, "S3", targetInfo("P2", "page"))
      // Answered after the attachments, so that the connection has read them before the channels are made, which
      // then keep them.
      yield* connection.send("Browser.getVersion")
      const page = connection.attached("S1")
      const pageEnded = yield* Effect.forkChild(Effect.flip(page.ended("Page.navigate")))
      const frameEnded = yield* Effect.forkChild(Effect.flip(connection.attached("S2").ended("DOM.getDocument")))
      const otherEnded = yield* Effect.forkChild(Effect.flip(connection.attached("S3").ended("Page.navigate")))
      const browserEnded = yield* Effect.forkChild(Effect.flip(connection.ended()))
      yield* connection.send("Browser.getVersion")
      // None has ended before the browser says so.
      assert.deepStrictEqual(
        [pageEnded, frameEnded, otherEnded, browserEnded].map((fiber) => fiber.pollUnsafe()),
        [undefined, undefined, undefined, undefined]
      )
      yield* browser.emit("Target.detachedFromTarget", { sessionId: "S1", targetId: "P1" })
      assert.deepStrictEqual(
        [yield* Fiber.join(pageEnded), yield* Fiber.join(frameEnded)],
        [new CdpTargetGone({ method: "Page.navigate" }), new CdpTargetGone({ method: "DOM.getDocument" })]
      )
      assert.isUndefined(otherEnded.pollUnsafe())
      assert.isUndefined(browserEnded.pollUnsafe())
      yield* browser.close
      yield* connection.closed
      const closing = new CdpConnectionClosed({ reason: "The browser closed the connection" })
      assert.deepStrictEqual(
        [
          // The close, for the channels it found attached, and the browser's own.
          yield* Fiber.join(otherEnded),
          yield* Fiber.join(browserEnded),
          // The detach, for the page's channel, which kept it, though the connection has closed since.
          yield* Effect.flip(page.ended("Page.navigate")),
          // The close, for a channel made after both, which never found the page attached.
          yield* Effect.flip(connection.attached("S1").ended("Page.navigate"))
        ],
        [closing, closing, new CdpTargetGone({ method: "Page.navigate" }), closing]
      )
    }))

  it.effect("tells a target's channel has ended in the step the connection reads its detach, before anything after it", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(() => ({ result: {} }))
      const connection = yield* Connection.make(browser.transport)
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
      // Answered after the attachment, so that the connection has read it.
      yield* connection.send("Browser.getVersion")
      const page = connection.attached("S1")
      // What the channel says as the connection reads the detach, in that same step: no later message is read yet.
      const seen: Array<boolean> = []
      yield* connection.observe(["Target.detachedFromTarget"], () => seen.push(page.hasEnded()))
      const read = yield* connection.listen("Target.detachedFromTarget")
      assert.isFalse(page.hasEnded())
      yield* browser.emit("Target.detachedFromTarget", { sessionId: "S1", targetId: "P1" })
      yield* Stream.runHead(read)
      assert.deepStrictEqual(seen, [true])
      yield* browser.close
      yield* connection.closed
      assert.isTrue(connection.hasEnded())
    }))

  it.effect("records every channel below a detached target as ended, and takes their commands, before it wakes anything", () =>
    Effect.gen(function*() {
      // A browser that answers only the marker, so that the page's command stays pending.
      const browser = yield* makeFakeBrowser((command) =>
        command.method === "Browser.getVersion" ? { result: {} } : undefined
      )
      const connection = yield* Connection.make(browser.transport)
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
      yield* attach(browser, "S1", "S2", targetInfo("F1", "iframe"))
      // Answered after the attachments, so that the connection has read them.
      yield* connection.send("Browser.getVersion")
      const page = connection.attached("S1")
      const frame = connection.attached("S2")
      const command = yield* Effect.forkChild(Effect.flip(page.send("DOM.getDocument")), { startImmediately: true })
      // A waiter on the page's end that, woken, reads its frame's end and closes the connection at once.
      const frameEnded: Array<boolean> = []
      const waiter = yield* Effect.forkChild(
        Effect.flip(page.ended("Page.navigate")).pipe(
          Effect.tap(() => Effect.sync(() => frameEnded.push(frame.hasEnded()))),
          Effect.tap(() => connection.abandon("The waiter closed it"))
        ),
        { startImmediately: true }
      )
      yield* browser.waitFor("DOM.getDocument")
      // The browser may report the page alone.
      yield* browser.emit("Target.detachedFromTarget", { sessionId: "S1", targetId: "P1" })
      yield* Fiber.join(waiter)
      // Before, a waiter woken in the middle could find the frame live, and a close it made took the page's command.
      assert.deepStrictEqual([frameEnded, yield* Fiber.join(command)], [
        [true],
        new CdpTargetGone({ method: "DOM.getDocument" })
      ])
    }))

  it.effect("keeps the reason a target's channel ended for, though the connection closes after", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(() => ({ result: {} }))
      const connection = yield* Connection.make(browser.transport)
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
      // Answered after the attachment, so that the connection has read it.
      yield* connection.send("Browser.getVersion")
      const page = connection.attached("S1")
      // The waiter yielding after every step, so that the connection reads the close before it runs again.
      const waiting = yield* Effect.forkChild(
        Effect.flip(page.ended("Page.navigate")).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1)),
        { startImmediately: true }
      )
      // Until it waits on the channel's end.
      for (let yielded = 0; yielded < 50; yielded++) yield* Effect.yieldNow
      // Read one after the other.
      yield* browser.emit("Target.detachedFromTarget", { sessionId: "S1", targetId: "P1" })
      yield* browser.close
      yield* connection.closed
      // Before, the waiter read why only once it ran again, and took the connection's close for its end.
      assert.deepStrictEqual(yield* Fiber.join(waiting), new CdpTargetGone({ method: "Page.navigate" }))
    }))

  it.effect("gives a channel made after its target ended as ended at once", () =>
    Effect.gen(function*() {
      // A browser that answers nothing, so that an end known only by asking would not come.
      const browser = yield* makeFakeBrowser()
      const connection = yield* Connection.make(browser.transport)
      // An event after the attachment and its end, so that the connection has read both once it is delivered:
      // as target following's reader can come to an attachment after the connection has read its end.
      const read = yield* connection.listen("Page.loadEventFired")
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
      yield* browser.emit("Target.detachedFromTarget", { sessionId: "S1", targetId: "P1" })
      yield* browser.emit("Page.loadEventFired", { timestamp: 1 })
      yield* Stream.runHead(read)
      assert.deepStrictEqual(
        yield* Effect.flip(connection.attached("S1").ended("Page.navigate")),
        new CdpTargetGone({ method: "Page.navigate" })
      )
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

  it.effect("fails a command whose answer is past its own limit or the connection's, and goes on", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser()
      const connection = yield* Connection.make(browser.transport, {
        maxMessageBytes: Connection.MessageBytes.make(4 * checkedFrom)
      })
      const page = connection.attached("s1")
      // Its own, and the connection's, each passed by a byte or more.
      const own = yield* Effect.forkChild(
        page.send("DOM.getOuterHTML", {}, { maxBytes: Connection.MessageBytes.make(2 * checkedFrom) })
      )
      const sentOwn = yield* browser.nextSent
      yield* browser.reply({ id: sentOwn.id, result: outerHTML(2 * checkedFrom), sessionId: "s1" })
      const connections = yield* Effect.forkChild(page.send("DOM.getOuterHTML", {}))
      const sentConnections = yield* browser.nextSent
      yield* browser.reply({ id: sentConnections.id, result: outerHTML(4 * checkedFrom), sessionId: "s1" })
      for (const [fiber, maxBytes] of [[own, 2 * checkedFrom], [connections, 4 * checkedFrom]] as const) {
        const error = yield* Effect.flip(Fiber.join(fiber))
        assert.deepInclude(error, { _tag: "CdpMessageTooLarge", method: "DOM.getOuterHTML", maxBytes })
        assert.isAbove(error._tag === "CdpMessageTooLarge" ? error.bytes : 0, maxBytes)
      }
      // The same channel, and the connection, go on.
      const next = yield* Effect.forkChild(
        page.send("DOM.getOuterHTML", {}, { maxBytes: Connection.MessageBytes.make(2 * checkedFrom) })
      )
      const sentNext = yield* browser.nextSent
      yield* browser.reply({ id: sentNext.id, result: outerHTML(10), sessionId: "s1" })
      assert.strictEqual((yield* Fiber.join(next)).outerHTML, "a".repeat(10))
    }))

  it.effect("reads no more than 64 KiB of an answer whose command has stopped waiting", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser()
      let limitOf: LimitOf | undefined
      const connection = yield* Connection.make({
        ...browser.transport,
        incoming: (given, heard) => {
          limitOf = given
          return browser.transport.incoming(given, heard)
        }
      })
      const waiting = yield* Effect.forkChild(connection.send("Browser.getVersion", {}, { timeout: "1 second" }))
      const sent = yield* browser.nextSent
      const head = `{"id":${sent.id},"result":{"product":"`
      assert.strictEqual(limitOf?.(head, checkedFrom), Connection.defaultMaxMessageBytes)
      yield* TestClock.adjust("1 second")
      yield* Effect.flip(Fiber.join(waiting))
      assert.strictEqual(limitOf?.(head, checkedFrom), checkedFrom)
    }))

  it.effect(
    "fails a command whose answer is past V8's longest string by default, and answers the next",
    () =>
      Effect.gen(function*() {
        assert.isBelow(Connection.defaultMaxMessageBytes, constants.MAX_STRING_LENGTH)
        // An answer of 520 MiB, longer than V8's longest string, each piece a view of the same mebibyte.
        const encoder = new TextEncoder()
        const mebibyte = encoder.encode("a".repeat(1024 * 1024))
        const go = yield* Deferred.make<void>()
        const pieces = [
          encoder.encode(`{"id":1,"result":{"data":"`),
          ...Array.from({ length: 520 }, () => mebibyte),
          encoder.encode(`"}}\0{"id":2,"result":{}}\0`)
        ]
        const connection = yield* Connection.make({
          incoming: (limitOf, heard) =>
            Stream.unwrap(Effect.as(Deferred.await(go), Stream.fromIterable(pieces))).pipe(
              decodeMessages(limitOf, heard)
            ),
          send: () => Effect.void
        })
        const first = yield* Effect.forkChild(connection.send("Browser.getVersion", {}))
        const second = yield* Effect.forkChild(connection.send("Browser.getVersion", {}))
        yield* Effect.yieldNow
        yield* Deferred.succeed(go, undefined)
        const error = yield* Effect.flip(Fiber.join(first))
        assert.deepInclude(error, { _tag: "CdpMessageTooLarge", maxBytes: Connection.defaultMaxMessageBytes })
        assert.isDefined(yield* Fiber.join(second))
      }),
    { timeout: 60_000 }
  )

  it.effect("decodes a limit of a whole number of bytes from 1, and refuses any other, as Infinity is", () =>
    Effect.gen(function*() {
      for (const bytes of [1, checkedFrom, Number.MAX_SAFE_INTEGER]) {
        assert.strictEqual(yield* Schema.decodeUnknownEffect(Connection.MessageBytes)(bytes), bytes)
      }
      for (const bytes of [Number.POSITIVE_INFINITY, Number.NaN, 0, -1, 1.5]) {
        assert.isTrue(
          Exit.isFailure(yield* Effect.exit(Schema.decodeUnknownEffect(Connection.MessageBytes)(bytes))),
          String(bytes)
        )
      }
    }))

  it.effect("takes a limit under 64 KiB as 64 KiB, and reports the limit applied", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser()
      const connection = yield* Connection.make(browser.transport, { maxMessageBytes: Connection.MessageBytes.make(1) })
      const page = connection.attached("s1")
      // Within 64 KiB, read; past it, too large, at the 64 KiB applied.
      const short = yield* Effect.forkChild(
        page.send("DOM.getOuterHTML", {}, { maxBytes: Connection.MessageBytes.make(1) })
      )
      yield* browser.reply({ id: (yield* browser.nextSent).id, result: outerHTML(2048), sessionId: "s1" })
      assert.strictEqual((yield* Fiber.join(short)).outerHTML, "a".repeat(2048))
      const long = yield* Effect.forkChild(
        page.send("DOM.getOuterHTML", {}, { maxBytes: Connection.MessageBytes.make(1) })
      )
      yield* browser.reply({ id: (yield* browser.nextSent).id, result: outerHTML(2 * checkedFrom), sessionId: "s1" })
      assert.deepInclude(yield* Effect.flip(Fiber.join(long)), { _tag: "CdpMessageTooLarge", maxBytes: checkedFrom })
    }))

  it.effect("ends the connection at once, with a reason that says so, for an event too long to read", () =>
    Effect.gen(function*() {
      const logged: Array<string> = []
      const annotated: Array<Record<string, unknown>> = []
      const logger = Logger.make((options) => {
        const message = Array.isArray(options.message) ? options.message[0] : options.message
        logged.push(`${options.logLevel}: ${String(message)}`)
        if (String(message).includes("too long")) annotated.push(options.fiber.getRef(References.CurrentLogAnnotations))
      })
      yield* Effect.gen(function*() {
        for (const channel of ["s1", undefined]) {
          const browser = yield* makeFakeBrowser()
          const connection = yield* Connection.make(browser.transport, {
            maxMessageBytes: Connection.MessageBytes.make(checkedFrom)
          })
          const page = connection.attached("s1")
          const events = yield* page.listen("Page.frameNavigated")
          const waiting = yield* Effect.forkChild(Effect.flip(page.send("Page.getFrameTree")))
          const browsers = yield* Effect.forkChild(Effect.flip(connection.send("Browser.getVersion")))
          yield* browser.nextSent
          yield* browser.nextSent
          const long = { frame: { id: "F", loaderId: "L", url: `https://a.test/#${"a".repeat(checkedFrom)}` } }
          yield* browser.emit("Page.frameNavigated", long, channel)
          // Every command waiting fails for it, at once, and says why; so does the next, and the events end.
          for (const error of [yield* Fiber.join(waiting), yield* Fiber.join(browsers)]) {
            assert.strictEqual(error._tag, "CdpConnectionClosed")
            assert.match(
              error._tag === "CdpConnectionClosed" ? error.reason : "",
              /event \(Page\.frameNavigated\) longer than the 65536 bytes the connection reads of one/
            )
          }
          yield* connection.closed
          assert.strictEqual((yield* Effect.flip(connection.send("Browser.getVersion")))._tag, "CdpConnectionClosed")
          assert.deepStrictEqual([...(yield* Stream.runCollect(events))], [])
        }
      }).pipe(Effect.provide(Logger.layer([logger])), Effect.scoped)
      assert.deepStrictEqual(
        logged.filter((line) => line.includes("too long")),
        [0, 1].map(() => "Error: Closed the connection for an event from the browser too long to read")
      )
      // With the event's method, the limit, and the bytes read of it: the whole event here, read in one piece.
      const long = { frame: { id: "F", loaderId: "L", url: `https://a.test/#${"a".repeat(checkedFrom)}` } }
      const lengths = [{ sessionId: "s1" }, {}].map((channel) =>
        new TextEncoder().encode(JSON.stringify({ method: "Page.frameNavigated", params: long, ...channel })).length
      )
      assert.deepStrictEqual(
        annotated,
        lengths.map((bytesRead) => ({ bytesRead, maxBytes: checkedFrom, method: "Page.frameNavigated" }))
      )
    }))
  it.effect("ends the connection as soon as an event passes its limit, before its end comes, and reads nothing after", () =>
    Effect.gen(function*() {
      const encoder = new TextEncoder()
      const pieces = yield* Queue.unbounded<Uint8Array>()
      const connection = yield* Connection.make({
        incoming: (limitOf, heard) => Stream.fromQueue(pieces).pipe(decodeMessages(limitOf, heard)),
        send: () => Effect.void
      }, { maxMessageBytes: Connection.MessageBytes.make(checkedFrom) })
      const waiting = yield* Effect.forkChild(Effect.flip(connection.send("Browser.getVersion")))
      // An event past the limit, whose end has not come.
      yield* Queue.offer(
        pieces,
        encoder.encode(`{"method":"Page.frameNavigated","params":{"a":"${"a".repeat(checkedFrom)}`)
      )
      yield* connection.closed
      const error = yield* Fiber.join(waiting)
      assert.match(
        error._tag === "CdpConnectionClosed" ? error.reason : "",
        /^The browser sent an event \(Page\.frameNavigated\) longer than the 65536 bytes the connection reads of one/
      )
      // Nothing more is read: neither the rest of it nor another long message counts.
      const read = connection.longBytesReceived()
      yield* Queue.offer(
        pieces,
        encoder.encode(`${"a".repeat(checkedFrom)}"}}\0{"method":"Long","params":{"a":"${"b".repeat(checkedFrom)}"}}\0`)
      )
      for (let turn = 0; turn < 100; turn++) yield* Effect.yieldNow
      assert.strictEqual(connection.longBytesReceived(), read)
    }))

  it.effect("closes for an event too long with its reason though the log of it fails", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser()
      const logger = Logger.make(() => {
        // oxlint-disable-next-line no-throw-literal, typescript/only-throw-error -- a logger that fails
        throw Object.create(null)
      })
      const reason = yield* Effect.gen(function*() {
        const connection = yield* Connection.make(browser.transport, {
          maxMessageBytes: Connection.MessageBytes.make(checkedFrom)
        })
        const waiting = yield* Effect.forkChild(Effect.flip(connection.send("Browser.getVersion")))
        yield* browser.nextSent
        const long = { frame: { id: "F", loaderId: "L", url: `https://a.test/#${"a".repeat(checkedFrom)}` } }
        yield* browser.emit("Page.frameNavigated", long)
        const error = yield* Fiber.join(waiting)
        return error._tag === "CdpConnectionClosed" ? error.reason : ""
      }).pipe(Effect.provide(Logger.layer([logger])), Effect.scoped)
      assert.match(reason, /^The browser sent an event \(Page\.frameNavigated\) longer than the 65536 bytes/)
    }))

  it.effect("ends at once a subscription to no events", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser()
      const connection = yield* Connection.make(browser.transport)
      assert.deepStrictEqual([...(yield* Stream.runCollect(yield* connection.listenEverywhere([])))], [])
    }).pipe(Effect.scoped))

  it.effect("fails only the command whose answer is too long, and answers another target's channel", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser()
      const connection = yield* Connection.make(browser.transport, {
        maxMessageBytes: Connection.MessageBytes.make(4 * checkedFrom)
      })
      const first = yield* Effect.forkChild(Effect.flip(connection.attached("s1").send("DOM.getOuterHTML", {})))
      const sentFirst = yield* browser.nextSent
      const second = yield* Effect.forkChild(connection.attached("s2").send("DOM.getOuterHTML", {}))
      const sentSecond = yield* browser.nextSent
      yield* browser.reply({ id: sentFirst.id, result: outerHTML(4 * checkedFrom), sessionId: "s1" })
      assert.strictEqual((yield* Fiber.join(first))._tag, "CdpMessageTooLarge")
      // The other target's command, sent before, is answered as it comes.
      yield* browser.reply({ id: sentSecond.id, result: outerHTML(10), sessionId: "s2" })
      assert.strictEqual((yield* Fiber.join(second)).outerHTML, "a".repeat(10))
    }))

  it.effect("gives the command that asks the first bytes of its answer past its bound, and no other", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser()
      const connection = yield* Connection.make(browser.transport)
      const maxBytes = Connection.MessageBytes.make(checkedFrom)
      const heads: Array<string> = []
      const asking = yield* Effect.forkChild(Effect.flip(
        connection.attached("s1").send("DOM.getOuterHTML", {}, { maxBytes, onTooLarge: (head) => heads.push(head) })
      ))
      const sentAsking = yield* browser.nextSent
      const within = yield* Effect.forkChild(
        connection.attached("s1").send("DOM.getOuterHTML", {}, { onTooLarge: (head) => heads.push(head) })
      )
      const sentWithin = yield* browser.nextSent
      yield* browser.reply({ id: sentAsking.id, result: outerHTML(2 * checkedFrom), sessionId: "s1" })
      assert.strictEqual((yield* Fiber.join(asking))._tag, "CdpMessageTooLarge")
      yield* browser.reply({ id: sentWithin.id, result: outerHTML(10), sessionId: "s1" })
      assert.strictEqual((yield* Fiber.join(within)).outerHTML, "a".repeat(10))
      // Its first 256 bytes, the answer's id and the start of its result.
      assert.lengthOf(heads, 1)
      assert.lengthOf(heads[0] ?? "", 256)
      assert.match(heads[0] ?? "", new RegExp(`^\\{"id":${sentAsking.id},.*"outerHTML":"a+$`))
    }))

  it.effect("fails only its own command when its onTooLarge throws, and the connection goes on", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser()
      const connection = yield* Connection.make(browser.transport)
      const maxBytes = Connection.MessageBytes.make(checkedFrom)
      const throwing = yield* Effect.forkChild(Effect.exit(
        connection.attached("s1").send("DOM.getOuterHTML", {}, {
          maxBytes,
          onTooLarge: () => {
            throw new Error("the caller's own")
          }
        })
      ))
      const sentThrowing = yield* browser.nextSent
      const other = yield* Effect.forkChild(connection.attached("s2").send("DOM.getOuterHTML", {}))
      const sentOther = yield* browser.nextSent
      yield* browser.reply({ id: sentThrowing.id, result: outerHTML(2 * checkedFrom), sessionId: "s1" })
      const ended = yield* Fiber.join(throwing)
      assert.isTrue(Exit.isFailure(ended) && Cause.hasDies(ended.cause))
      // The other command, on another target, is answered as it comes.
      yield* browser.reply({ id: sentOther.id, result: outerHTML(10), sessionId: "s2" })
      assert.strictEqual((yield* Fiber.join(other)).outerHTML, "a".repeat(10))
    }))

  it.effect("gives onTooLarge nothing when the too-long answer came past the command's deadline", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser()
      // The wall clock moves past the deadline while the timer has not fired, as in the late answers above.
      const { clock, step } = yield* steppableWallClock
      const connection = yield* Connection.make(browser.transport).pipe(Effect.provideService(Clock.Clock, clock))
      const heads: Array<string> = []
      const fiber = yield* Effect.forkChild(
        Effect.flip(
          connection.attached("s1").send("DOM.getOuterHTML", {}, {
            timeout: "5 seconds",
            deadline: clock.currentTimeMillisUnsafe() + 20,
            maxBytes: Connection.MessageBytes.make(checkedFrom),
            onTooLarge: (head) => {
              heads.push(head)
              throw new Error("the caller's own")
            }
          })
        ).pipe(Effect.provideService(Clock.Clock, clock))
      )
      const written = yield* browser.nextSent
      step(50)
      yield* browser.reply({ id: written.id, result: outerHTML(2 * checkedFrom), sessionId: "s1" })
      assert.strictEqual((yield* Fiber.join(fiber))._tag, "CdpTimeout")
      assert.deepStrictEqual(heads, [])
    }))

  it.effect("lets go of a reply past 64 KiB as its command stops waiting, though no more of it comes", () =>
    Effect.gen(function*() {
      const encoder = new TextEncoder()
      const pieces = yield* Queue.unbounded<Uint8Array>()
      // Each limit the framing asked, with the length it asked it for.
      const asked: Array<readonly [number, ReturnType<LimitOf>]> = []
      const connection = yield* Connection.make({
        incoming: (limitOf, heard, recheckWith) =>
          Stream.fromQueue(pieces).pipe(decodeMessages(
            (head, length) => {
              const limit = limitOf(head, length)
              asked.push([length, limit])
              return limit
            },
            heard,
            recheckWith
          )),
        send: () => Effect.void
      })
      const waiting = yield* Effect.forkChild(connection.send("Browser.getVersion", {}, { timeout: "1 second" }))
      yield* Effect.yieldNow
      // 128 KiB of its answer, the first command's, and no more.
      const partial = encoder.encode(`{"id":1,"result":{"product":"${"a".repeat(2 * checkedFrom)}`)
      yield* Queue.offer(pieces, partial)
      for (let turn = 0; turn < 100 && asked.length === 0; turn++) yield* Effect.yieldNow
      assert.deepStrictEqual(asked, [[partial.length, Connection.defaultMaxMessageBytes]])
      yield* TestClock.adjust("1 second")
      assert.strictEqual((yield* Effect.flip(Fiber.join(waiting)))._tag, "CdpTimeout")
      // Asked again as the command stopped waiting, with no more bytes come: 64 KiB, which 128 KiB is past.
      assert.deepStrictEqual(asked.slice(1), [[partial.length, checkedFrom]])
    }))

  it.effect("reads the messages before an event too long in the same read, in order, and none after it", () =>
    Effect.gen(function*() {
      const encoder = new TextEncoder()
      const pieces = yield* Queue.unbounded<Uint8Array>()
      const connection = yield* Connection.make({
        incoming: (limitOf, heard) => Stream.fromQueue(pieces).pipe(decodeMessages(limitOf, heard)),
        send: () => Effect.void
      }, { maxMessageBytes: Connection.MessageBytes.make(checkedFrom) })
      const answered = yield* Effect.forkChild(connection.send("Browser.getVersion"))
      const tooLong = yield* Effect.forkChild(Effect.flip(connection.send("DOM.getOuterHTML")))
      const unanswered = yield* Effect.forkChild(Effect.flip(connection.send("Browser.getVersion")))
      yield* Effect.yieldNow
      // One read: the first command's answer, the second's too long, an event too long, and the third's answer.
      yield* Queue.offer(
        pieces,
        encoder.encode(
          `{"id":1,"result":{"product":"P"}}\0{"id":2,"result":{"outerHTML":"${"a".repeat(checkedFrom)}"}}\0`
            + `{"method":"Page.frameNavigated","params":{"a":"${"a".repeat(checkedFrom)}"}}\0`
            + `{"id":3,"result":{"product":"P"}}\0{"method":"Long","params":{"a":"${"b".repeat(checkedFrom)}"}}\0`
        )
      )
      assert.deepInclude(yield* Fiber.join(answered), { product: "P" })
      assert.strictEqual((yield* Fiber.join(tooLong))._tag, "CdpMessageTooLarge")
      const error = yield* Fiber.join(unanswered)
      assert.match(
        error._tag === "CdpConnectionClosed" ? error.reason : "",
        /^The browser sent an event \(Page\.frameNavigated\) longer than/
      )
      yield* connection.closed
      // Counted up to where the event passed its limit, and nothing of what came after it.
      assert.isBelow(connection.longBytesReceived(), 2 * checkedFrom + 2 * 1024)
    }))

  it.effect.prop(
    "fails the command a reply too long names, however JSON writes its id, as a reply within its limit reads it",
    [Schema.Int, Schema.Int, Schema.Boolean],
    ([which, form, spaced]) =>
      Effect.gen(function*() {
        const id = Math.abs(which % 5) + 1
        // The same whole number, as JSON can write it.
        const forms = [`${id}`, `${id}.0`, `${id}e0`, `${id}0e-1`, `${id}E+0`, `${id * 100}e-2`, `0.${id}e1`]
        const written = forms[Math.abs(form % forms.length)]!
        const start = spaced ? `{ "id" : ${written} ,` : `{"id":${written},`
        // As a reply within its limit is read.
        assert.deepInclude(Frames.readFrame(`${start}"result":{}}`), { response: { id, result: {} } })
        const encoder = new TextEncoder()
        const pieces = yield* Queue.unbounded<Uint8Array>()
        const connection = yield* Connection.make({
          incoming: (limitOf, heard) => Stream.fromQueue(pieces).pipe(decodeMessages(limitOf, heard)),
          send: () => Effect.void
        }, { maxMessageBytes: Connection.MessageBytes.make(checkedFrom) })
        const commands = yield* Effect.forEach(
          Array.from({ length: 5 }),
          () => Effect.forkChild(Effect.flip(connection.send("DOM.getOuterHTML", {}, { timeout: "1 second" })))
        )
        yield* Effect.yieldNow
        yield* Queue.offer(pieces, encoder.encode(`${start}"result":{"outerHTML":"${"a".repeat(checkedFrom)}"}}\0`))
        assert.strictEqual((yield* Fiber.join(commands[id - 1]!))._tag, "CdpMessageTooLarge")
        yield* TestClock.adjust("1 second")
        for (const [index, command] of commands.entries()) {
          if (index !== id - 1) assert.strictEqual((yield* Fiber.join(command))._tag, "CdpTimeout")
        }
      }).pipe(Effect.scoped)
  )

  it.effect("fails the command a reply too long names, its id read whole as JSON reads it", () =>
    Effect.gen(function*() {
      const encoder = new TextEncoder()
      const pieces = yield* Queue.unbounded<Uint8Array>()
      const connection = yield* Connection.make({
        incoming: (limitOf, heard) => Stream.fromQueue(pieces).pipe(decodeMessages(limitOf, heard)),
        send: () => Effect.void
      }, { maxMessageBytes: Connection.MessageBytes.make(checkedFrom) })
      const commands = yield* Effect.forEach(
        Array.from({ length: 10 }),
        () => Effect.forkChild(Effect.flip(connection.send("DOM.getOuterHTML", {}, { timeout: "1 second" })))
      )
      yield* Effect.yieldNow
      // The tenth command's answer, its id written `1e1`.
      yield* Queue.offer(pieces, encoder.encode(`{"id":1e1,"result":{"outerHTML":"${"a".repeat(checkedFrom)}"}}\0`))
      assert.strictEqual((yield* Fiber.join(commands[9]!))._tag, "CdpMessageTooLarge")
      yield* TestClock.adjust("1 second")
      assert.strictEqual((yield* Fiber.join(commands[0]!))._tag, "CdpTimeout")
    }))
})

// A browser that answers `SystemInfo.getInfo` alone, which a test sends once it has sent its messages: its answer
// comes once the connection has read every message before it.
const browserAnswering = () =>
  makeFakeBrowser((command) => command.method === "SystemInfo.getInfo" ? { result: {} } : undefined)
const settled = (connection: Connection.Connection) => connection.send("SystemInfo.getInfo")

/** A forwarded command's answers, and the events observed on every channel, in the order they reached the client. */
const recorded = () => {
  const seen: Array<string> = []
  return {
    seen,
    answered: (label: string) => (answer: Connection.ForwardedAnswer) =>
      seen.push(`${label} ${JSON.stringify(answer)}`),
    handle: (event: Connection.ForwardedEvent) => seen.push(`${event.cdpSessionId ?? "browser"} ${event.method}`),
    lost: (event: Connection.LostEvent) => seen.push(`lost ${event.cdpSessionId} ${event.method ?? "unknown"}`)
  }
}

describe("Connection.forward", () => {
  it.effect("passes a command on as the client wrote it but for its id, and gives the browser's answer as it wrote it", () =>
    Effect.gen(function*() {
      const browser = yield* browserAnswering()
      const connection = yield* Connection.make(browser.transport)
      const client = recorded()
      yield* connection.forward(
        { method: "Page.navigate", params: { url: "https://a.test/", unknownField: [1] }, cdpSessionId: "s1" },
        client.answered("navigate")
      )
      const sent = yield* browser.nextSent
      assert.deepStrictEqual(
        { method: sent.method, params: sent.params, sessionId: sent.sessionId },
        { method: "Page.navigate", params: { url: "https://a.test/", unknownField: [1] }, sessionId: "s1" }
      )
      yield* connection.forward({ method: "Browser.getVersion" }, client.answered("version"))
      const unnamed = yield* browser.nextSent
      assert.deepStrictEqual(unnamed.params, {})
      assert.isUndefined(unnamed.sessionId)
      yield* browser.reply({ id: unnamed.id, error: { code: -32602, message: "Invalid", data: "url" } })
      yield* browser.reply({ id: sent.id, result: { frameId: "F" }, sessionId: "s1" })
      yield* settled(connection)
      assert.deepStrictEqual(client.seen, [
        `version {"error":{"code":-32602,"message":"Invalid","data":"url"}}`,
        `navigate {"result":{"frameId":"F"}}`
      ])
    }))

  it.effect("gives its answers and the events observed in the order the browser sent them", () =>
    Effect.gen(function*() {
      const browser = yield* browserAnswering()
      const connection = yield* Connection.make(browser.transport)
      const client = recorded()
      yield* connection.observeEvery((channel) => channel === "s1", client.handle, client.lost)
      yield* connection.forward({ method: "Runtime.evaluate", cdpSessionId: "s1" }, client.answered("evaluate"))
      const sent = yield* browser.nextSent
      yield* browser.emit("Runtime.executionContextCreated", {}, "s1")
      // Another channel's, which this observer does not take.
      yield* browser.emit("Runtime.executionContextCreated", {}, "s2")
      yield* browser.reply({ id: sent.id, result: {}, sessionId: "s1" })
      yield* browser.emit("Runtime.consoleAPICalled", {}, "s1")
      yield* settled(connection)
      assert.deepStrictEqual(client.seen, [
        "s1 Runtime.executionContextCreated",
        `evaluate {"result":{}}`,
        "s1 Runtime.consoleAPICalled"
      ])
    }))

  it.effect("takes for the next event a channel its observer learned of from the one before", () =>
    Effect.gen(function*() {
      const browser = yield* browserAnswering()
      const connection = yield* Connection.make(browser.transport)
      const client = recorded()
      const channels = new Set(["s1"])
      yield* connection.observeEvery((channel) => channel !== undefined && channels.has(channel), (event) => {
        client.handle(event)
        if (event.method === "Target.attachedToTarget") channels.add("s2")
      }, client.lost)
      yield* attach(browser, "s1", "s2", targetInfo("F", "iframe"))
      yield* browser.emit("Page.frameNavigated", {}, "s2")
      yield* settled(connection)
      assert.deepStrictEqual(client.seen, ["s1 Target.attachedToTarget", "s2 Page.frameNavigated"])
    }))

  it.effect("answers a command on a channel that has gone as the browser refuses one it no longer has", () =>
    Effect.gen(function*() {
      const browser = yield* browserAnswering()
      const connection = yield* Connection.make(browser.transport)
      const client = recorded()
      yield* attach(browser, undefined, "s1", targetInfo("P", "page"))
      yield* attach(browser, "s1", "s2", targetInfo("F", "iframe"))
      yield* settled(connection)
      yield* connection.forward({ method: "DOM.getDocument", cdpSessionId: "s2" }, client.answered("below"))
      yield* browser.waitFor("DOM.getDocument")
      // Its page detaches, and the frame's channel below it with it.
      yield* browser.emit("Target.detachedFromTarget", { sessionId: "s1" })
      yield* connection.forward({ method: "DOM.getDocument", cdpSessionId: "s3" }, client.answered("refused"))
      const refused = yield* browser.waitFor("DOM.getDocument")
      yield* browser.reply({
        id: refused.id,
        error: { code: -32001, message: "Session with given id not found." },
        sessionId: "s3"
      })
      yield* settled(connection)
      const gone = `{"error":{"code":-32001,"message":"Session with given id not found."}}`
      assert.deepStrictEqual(client.seen, [`below ${gone}`, `refused ${gone}`])
    }))

  it.effect("refuses an answer too long to read as the browser refuses a command it cannot carry out", () =>
    Effect.gen(function*() {
      const browser = yield* browserAnswering()
      const connection = yield* Connection.make(browser.transport, {
        maxMessageBytes: Connection.MessageBytes.make(checkedFrom)
      })
      const client = recorded()
      yield* connection.forward({ method: "DOM.getOuterHTML" }, client.answered("long"))
      const sent = yield* browser.nextSent
      yield* browser.reply({ id: sent.id, result: outerHTML(2 * checkedFrom) })
      yield* settled(connection)
      assert.lengthOf(client.seen, 1)
      assert.match(client.seen[0] ?? "", /^long \{"error":\{"code":-32000,"message":"The answer is \d+ bytes long/)
    }))

  it.effect("fails once the connection has closed, and gives a command still waiting no answer", () =>
    Effect.gen(function*() {
      const browser = yield* browserAnswering()
      const connection = yield* Connection.make(browser.transport)
      const client = recorded()
      yield* connection.observeEvery(() => true, client.handle, client.lost)
      yield* connection.forward({ method: "Runtime.evaluate" }, client.answered("waiting"))
      yield* browser.nextSent
      yield* browser.close
      yield* connection.closed
      const refused = yield* Effect.flip(connection.forward({ method: "Runtime.evaluate" }, client.answered("late")))
      assert.strictEqual(refused._tag, "CdpConnectionClosed")
      assert.deepStrictEqual(client.seen, [])
    }))

  it.effect("closes the connection with the transport's reason once the transport refuses the command as closed", () =>
    Effect.gen(function*() {
      const browser = yield* browserAnswering()
      const connection = yield* Connection.make({
        ...browser.transport,
        send: () => Effect.fail(new CdpConnectionClosed({ reason: "The browser pipe is closed" }))
      })
      const client = recorded()
      const refused = yield* Effect.flip(connection.forward({ method: "Runtime.evaluate" }, client.answered("refused")))
      assert.isTrue(connection.hasEnded())
      yield* connection.closed
      const later = yield* Effect.flip(connection.send("Browser.getVersion"))
      for (const error of [refused, later]) {
        assert.deepStrictEqual(
          [error._tag, error._tag === "CdpConnectionClosed" ? error.reason : ""],
          ["CdpConnectionClosed", "The browser pipe is closed"]
        )
      }
      assert.deepStrictEqual(client.seen, [])
    }))

  it.effect("lets go of an event too long to read on a channel a client observes, tells it, and goes on", () =>
    Effect.gen(function*() {
      const browser = yield* browserAnswering()
      const connection = yield* Connection.make(browser.transport, {
        maxMessageBytes: Connection.MessageBytes.make(checkedFrom)
      })
      const client = recorded()
      yield* connection.observeEvery((channel) => channel === "s1", client.handle, client.lost)
      yield* browser.emit("Runtime.consoleAPICalled", { text: "a".repeat(2 * checkedFrom) }, "s1")
      yield* browser.emit("Runtime.executionContextCreated", {}, "s1")
      yield* settled(connection)
      assert.deepStrictEqual(client.seen, ["lost s1 Runtime.consoleAPICalled", "s1 Runtime.executionContextCreated"])
    }))

  it.effect("closes once an event too long to read comes on a channel no client observes, as it reads to its end", () =>
    Effect.gen(function*() {
      const browser = yield* browserAnswering()
      const connection = yield* Connection.make(browser.transport, {
        maxMessageBytes: Connection.MessageBytes.make(checkedFrom)
      })
      const client = recorded()
      yield* connection.observeEvery((channel) => channel === "s1", client.handle, client.lost)
      yield* browser.emit("Runtime.consoleAPICalled", { text: "a".repeat(2 * checkedFrom) }, "s2")
      const closed = yield* Effect.flip(connection.ended())
      assert.include(closed.reason, "Runtime.consoleAPICalled")
      assert.deepStrictEqual(client.seen, [])
    }))
})
