// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { BrowserMemory, type CdpConnectionClosed, Connection } from "@xrio/driver"
import { type Cause, Effect, Queue, Schema, Stream } from "effect"
import * as BrowserHealth from "../src/BrowserHealth.ts"

const Command = Schema.fromJsonString(Schema.Struct({ id: Schema.Int, method: Schema.String }))
const decodeCommand = Schema.decodeUnknownSync(Command)

/**
 * A connection to a stand-in browser that answers the commands named in
 * `answered` at once, with an empty result, and never answers any other.
 */
const connectionAnswering = (answered: ReadonlyArray<string>) =>
  Effect.gen(function*() {
    const incoming = yield* Queue.unbounded<string, CdpConnectionClosed | Cause.Done>()
    const transport: Connection.Transport = {
      incoming: Stream.fromQueue(incoming),
      send: (message) => {
        const { id, method } = decodeCommand(message)
        return answered.includes(method)
          ? Effect.asVoid(Queue.offer(incoming, JSON.stringify({ id, result: { processInfo: [] } })))
          : Effect.void
      }
    }
    return yield* Connection.make(transport)
  })

const quickly = Effect.runSync(BrowserHealth.decodeLimits({ answerTimeoutMs: 50 }))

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
      assert.deepStrictEqual(yield* BrowserHealth.check(connection, quickly, true), { _tag: "Unanswered" })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("asks only whether it answers when its memory is not to be read", () =>
    Effect.gen(function*() {
      const connection = yield* connectionAnswering(["Browser.getVersion"])
      assert.deepStrictEqual(yield* BrowserHealth.check(connection, quickly, false), { _tag: "Healthy" })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // A hang that began after the first answer is found in the same check,
  // not one interval and timeout later.
  it.live.skipIf(!BrowserMemory.measurable)(
    "takes a browser that answers but does not list its processes within its time to hang",
    () =>
      Effect.gen(function*() {
        const connection = yield* connectionAnswering(["Browser.getVersion"])
        assert.deepStrictEqual(yield* BrowserHealth.check(connection, quickly, true), { _tag: "Unanswered" })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.live.skipIf(!BrowserMemory.measurable)(
    "leaves a browser that lists no process it can read healthy",
    () =>
      Effect.gen(function*() {
        const connection = yield* connectionAnswering(["Browser.getVersion", "SystemInfo.getProcessInfo"])
        assert.deepStrictEqual(yield* BrowserHealth.check(connection, quickly, true), { _tag: "Healthy" })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})

describe("counts", () => {
  it("counts every process except the renderers, which hold Sessions' pages", () => {
    assert.deepStrictEqual(
      ["browser", "renderer", "GPU", "network.mojom.NetworkService"].map(BrowserHealth.counts),
      [true, false, true, true]
    )
  })
})
