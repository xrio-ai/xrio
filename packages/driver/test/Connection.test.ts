// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Cause, Effect, Fiber, Queue, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import * as Connection from "../src/Connection.ts"
import { CdpConnectionClosed } from "../src/Errors.ts"

const SentMessage = Schema.Struct({
  id: Schema.Int,
  method: Schema.String,
  params: Schema.Unknown,
  sessionId: Schema.optionalKey(Schema.String)
})
type SentMessage = typeof SentMessage.Type
const decodeSent = Schema.decodeUnknownSync(Schema.fromJsonString(SentMessage))

/** An in-memory browser: records what is sent and replies on demand. */
const makeFakeBrowser = Effect.gen(function*() {
  const toClient = yield* Queue.unbounded<string, CdpConnectionClosed | Cause.Done>()
  const sent = yield* Queue.unbounded<SentMessage>()
  const transport: Connection.Transport = {
    incoming: Stream.fromQueue(toClient),
    send: (message) => Queue.offer(sent, decodeSent(message)).pipe(Effect.asVoid)
  }
  return {
    transport,
    nextSent: Queue.take(sent),
    reply: (message: object) => Queue.offer(toClient, JSON.stringify(message)),
    replyRaw: (message: string) => Queue.offer(toClient, message),
    close: Queue.end(toClient),
    fail: (reason: string) => Queue.fail(toClient, new CdpConnectionClosed({ reason }))
  }
})

describe("Connection", () => {
  it.effect("sends a command and returns its result", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser
      const connection = yield* Connection.make(browser.transport)
      const fiber = yield* Effect.forkChild(connection.send("Browser.getVersion"))
      const sent = yield* browser.nextSent
      assert.strictEqual(sent.method, "Browser.getVersion")
      assert.deepStrictEqual(sent.params, {})
      assert.isUndefined(sent.sessionId)
      yield* browser.reply({ id: sent.id, result: { product: "Chrome/154.0.8037.97" } })
      const version = yield* Fiber.join(fiber)
      assert.strictEqual(version.product, "Chrome/154.0.8037.97")
    }))

  it.effect("routes a command to a session and matches answers by id", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser
      const connection = yield* Connection.make(browser.transport)
      const first = yield* Effect.forkChild(
        connection.send("Page.navigate", { url: "https://a.test/" }, { sessionId: "s1" })
      )
      const second = yield* Effect.forkChild(
        connection.send("Page.navigate", { url: "https://b.test/" }, { sessionId: "s2" })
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
      const browser = yield* makeFakeBrowser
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
      const browser = yield* makeFakeBrowser
      const connection = yield* Connection.make(browser.transport)
      const fiber = yield* Effect.forkChild(
        Effect.flip(connection.send("Browser.getVersion", {}, { timeout: "5 seconds" }))
      )
      yield* browser.nextSent
      yield* TestClock.adjust("5 seconds")
      const error = yield* Fiber.join(fiber)
      assert.deepStrictEqual([error._tag, error._tag === "CdpTimeout" ? error.timeoutMs : 0], ["CdpTimeout", 5_000])
    }))

  it.effect("reports a timeout shorter than a millisecond in whole milliseconds", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser
      const connection = yield* Connection.make(browser.transport)
      const fiber = yield* Effect.forkChild(
        Effect.flip(connection.send("Browser.getVersion", {}, { timeout: "1500 micros" }))
      )
      yield* browser.nextSent
      yield* TestClock.adjust("2 millis")
      const error = yield* Fiber.join(fiber)
      assert.deepStrictEqual([error._tag, error._tag === "CdpTimeout" ? error.timeoutMs : 0], ["CdpTimeout", 2])
    }))

  it.effect("delivers events for the requested session only", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser
      const connection = yield* Connection.make(browser.transport)
      const events = yield* connection.listen("Page.loadEventFired", "s1")
      const collected = yield* Effect.forkChild(events.pipe(Stream.take(2), Stream.runCollect))
      yield* browser.reply({ method: "Page.loadEventFired", params: { timestamp: 1 }, sessionId: "s2" })
      yield* browser.reply({ method: "Page.loadEventFired", params: { timestamp: 2 }, sessionId: "s1" })
      yield* browser.reply({ method: "Page.domContentEventFired", params: { timestamp: 3 }, sessionId: "s1" })
      yield* browser.reply({ method: "Page.loadEventFired", params: { timestamp: 4 }, sessionId: "s1" })
      const received = yield* Fiber.join(collected)
      assert.deepStrictEqual(received.map((event) => event.timestamp), [2, 4])
    }))

  it.effect("ignores malformed messages and keeps working", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser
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
      const browser = yield* makeFakeBrowser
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
      const browser = yield* makeFakeBrowser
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
      const browser = yield* makeFakeBrowser
      const connection = yield* Connection.make(browser.transport)
      const events = yield* connection.listen("Page.loadEventFired")
      const collected = yield* Effect.forkChild(Stream.runCollect(events))
      yield* browser.reply({ method: "Page.loadEventFired", params: { timestamp: 1 } })
      yield* browser.close
      assert.deepStrictEqual((yield* Fiber.join(collected)).map((event) => event.timestamp), [1])
    }))

  it.effect("ends at once a listener that subscribes after the connection closed", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser
      const connection = yield* Connection.make(browser.transport)
      yield* browser.close
      yield* connection.closed
      const events = yield* connection.listen("Page.loadEventFired")
      assert.deepStrictEqual(yield* Stream.runCollect(events), [])
    }))
})
