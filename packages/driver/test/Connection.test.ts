// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit, Fiber, Scope, Stream } from "effect"
import { TestClock } from "effect/testing"
import * as Connection from "../src/Connection.ts"
import { CdpTargetGone } from "../src/Errors.ts"
import { attach, makeFakeBrowser, targetInfo } from "./FakeBrowser.ts"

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
      assert.strictEqual(error._tag, "CdpConnectionClosed")
      yield* connection.closed
      const later = yield* Effect.flip(connection.send("Browser.getVersion"))
      assert.strictEqual(later._tag, "CdpConnectionClosed")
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
