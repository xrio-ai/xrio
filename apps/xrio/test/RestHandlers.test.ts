// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Result, Schema, Stream } from "effect"
import { Sse } from "effect/encoding"
import { type BatchEvent, JobServerEvent, NotFound } from "xrio-contract"
import { withRequestId } from "../src/RequestIds.ts"
import {
  answerChunks,
  eventChunks,
  sendingRefused,
  serverEventBytes,
  serverEventsOf,
  watchStall
} from "../src/RestHandlers.ts"
import { logged } from "./Logged.ts"

const ended: BatchEvent = { type: "batchEnded", sequence: 2, status: "completed" }

describe("withRequestId", () => {
  it.effect("answers a defect of the operation with internal under its own id, logged under that id first", () =>
    Effect.gen(function*() {
      let given = ""
      const { lines, result } = yield* logged(
        withRequestId("RestApi.test", (requestId) => {
          given = requestId
          return Effect.die(new Error("a bug"))
        })
      )
      assert.isTrue(Result.isFailure(result))
      const body = Result.isFailure(result) ? result.failure : undefined
      assert.deepStrictEqual([body?.error.type, body?.error.requestId], ["internal", given])
      assert.deepStrictEqual(lines.map(({ message, requestId }) => [message, requestId]), [
        ["The Engine failed to answer a request", given]
      ])
    }))

  it.effect("answers the operation's own error at its type under its own id", () =>
    Effect.gen(function*() {
      let given = ""
      const { result } = yield* logged(
        withRequestId("RestApi.test", (requestId) => {
          given = requestId
          return Effect.fail(new NotFound({ message: "No Batch has the id b" }))
        })
      )
      const body = Result.isFailure(result) ? result.failure : undefined
      assert.deepStrictEqual([body?.error.type, body?.error.requestId], ["not_found", given])
    }))
})

/** The events a stream gives, followed as the request `r1`, each as its encoding reads back, with the lines it logged. */
const followed = (events: Stream.Stream<BatchEvent, NotFound>) =>
  logged(
    Stream.runCollect(
      serverEventsOf(events, "r1").pipe(Stream.map((encoded) => Schema.decodeSync(JobServerEvent)(encoded)))
    )
  )

describe("serverEventsOf", () => {
  it.effect("gives each event as a result under the following request's id", () =>
    Effect.gen(function*() {
      const { result } = yield* followed(Stream.make(ended))
      assert.deepStrictEqual(Result.isSuccess(result) ? result.success : [], [
        { id: "2", event: "batchEnded", data: { data: ended, meta: { requestId: "r1" } } }
      ])
    }))

  it.effect("ends a stream that fails once begun with a failed event of its error, logged under the request's id", () =>
    Effect.gen(function*() {
      const { lines, result } = yield* followed(
        Stream.concat(Stream.make(ended), Stream.fail(new NotFound({ message: "No Batch has the id b" })))
      )
      const events = Result.isSuccess(result) ? result.success : []
      assert.deepStrictEqual(events.map((event) => event.event), ["batchEnded", "failed"])
      const last = events[1]
      assert.deepStrictEqual(last?.event === "failed" ? [last.data.error.type, last.data.error.requestId] : [], [
        "not_found",
        "r1"
      ])
      assert.deepStrictEqual(lines.map(({ requestId }) => requestId), ["r1"])
    }))

  it.effect("ends a stream that dies with a failed event of internal, logged under the request's id", () =>
    Effect.gen(function*() {
      const { lines, result } = yield* followed(Stream.concat(Stream.make(ended), Stream.die(new Error("a bug"))))
      const last = Result.isSuccess(result) ? result.success[1] : undefined
      assert.strictEqual(last?.event === "failed" ? last.data.error.type : undefined, "internal")
      assert.deepStrictEqual(lines.map(({ requestId }) => requestId), ["r1"])
    }))

  it.effect("ends a stream with a failed event of internal at an event its schema refuses, each event it gives one the encoder writes", () =>
    Effect.gen(function*() {
      // The schema takes no negative sequence: an event the Engine made wrongly, which the stream's encoder refuses.
      const wrong: BatchEvent = { type: "batchResumed", sequence: -1 }
      const { lines, result } = yield* followed(Stream.make(ended, wrong))
      const events = Result.isSuccess(result) ? result.success : []
      assert.deepStrictEqual(events.map((event) => event.event), ["batchEnded", "failed"])
      const last = events[1]
      assert.deepStrictEqual(last?.event === "failed" ? [last.data.error.type, last.data.error.requestId] : [], [
        "internal",
        "r1"
      ])
      assert.deepStrictEqual(lines.map(({ requestId }) => requestId), ["r1"])
      // Each event it gives is one the stream's encoder writes.
      for (const event of events) Schema.encodeSync(JobServerEvent)(event)
    }))
})

describe("serverEventBytes", () => {
  it("writes an encoded event as Effect's own stream of server-sent events does, in one buffer of its size", () => {
    const written = Schema.encodeSync(JobServerEvent)({
      id: "2",
      event: "batchEnded",
      data: { data: ended, meta: { requestId: "r1" } }
    })
    // A message of characters beyond ASCII, so that the buffer is sized by its bytes, not its characters.
    const failed = Schema.encodeSync(JobServerEvent)({
      event: "failed",
      data: { error: { type: "not_found", message: "No Batch has the id é€😀", retryable: false, requestId: "r1" } }
    })
    for (const encoded of [written, failed]) {
      const bytes = serverEventBytes(encoded)
      const expected = Sse.encoder.write({
        _tag: "Event",
        id: "id" in encoded ? encoded.id : undefined,
        event: encoded.event,
        data: encoded.data
      })
      assert.strictEqual(Buffer.from(bytes).toString("utf8"), expected)
      assert.strictEqual(bytes.length, Buffer.byteLength(expected, "utf8"))
    }
  })
})

/**
 * What `chunks` writes, run as Effect's Node writer runs a stream: each
 * chunk it is given at once, as its number of slices and their sizes, and
 * each `given` between them, in order.
 */
const writing = <E>(chunks: (given: Effect.Effect<void>) => Stream.Stream<Uint8Array, E>) =>
  Effect.gen(function*() {
    const log: Array<string> = []
    yield* chunks(Effect.sync(() => void log.push("given"))).pipe(
      Stream.runForEachArray((array) => Effect.sync(() => void log.push(array.map((chunk) => chunk.length).join("+"))))
    )
    return log
  })

describe("eventChunks", () => {
  it.effect("writes each event in slices of 64 KiB, one a chunk, and counts a read's event once its last is written", () =>
    Effect.gen(function*() {
      const slice = 64 * 1024
      // An event of three slices, the last one short, then one of a few bytes, and a failed event, which is no read's.
      const events = Stream.fromIterable([
        { ofRead: true, bytes: new Uint8Array(2 * slice + 10) },
        { ofRead: true, bytes: new Uint8Array(20) },
        { ofRead: false, bytes: new Uint8Array(30) }
      ])
      const log = yield* writing((given) => eventChunks(events, Stream.never, given))
      // Counted as the events were mapped, before the merge, both counts came before the first event's second slice.
      assert.deepStrictEqual(log, [String(slice), String(slice), "10", "given", "20", "given", "30"])
    }))
})

describe("answerChunks", () => {
  it.effect("writes a part's answer in slices of 64 KiB, one a chunk, each a view of its bytes", () =>
    Effect.gen(function*() {
      const slice = 64 * 1024
      const bytes = new Uint8Array(3 * slice + 1)
      const chunks: Array<ReadonlyArray<Uint8Array>> = []
      yield* answerChunks(bytes).pipe(Stream.runForEachArray((array) => Effect.sync(() => void chunks.push(array))))
      assert.deepStrictEqual(chunks.map((array) => array.map((chunk) => chunk.length)), [[slice], [slice], [slice], [
        1
      ]])
      // Views of the answer's one buffer, none a copy.
      for (const [chunk] of chunks) assert.strictEqual(chunk?.buffer, bytes.buffer)
    }))
})

/**
 * A socket the system takes `takenBytes` of every `everyMs`, as Node counts
 * it: `bytesWritten` grows by each write as it is made, and `writableLength`
 * holds a write until all of it has been taken. Written as Effect's Node
 * writer writes, the next chunk once the one before has been taken, until
 * `chunks` have all been, or the socket is destroyed: whether it was, and
 * the bytes taken.
 */
const sendThrough = (chunks: ReadonlyArray<number>, takenBytes: number, everyMs: number, stallMs: number) =>
  Effect.promise(() =>
    new Promise<{ readonly destroyed: boolean; readonly sent: number }>((resolve) => {
      let bytesWritten = 0
      let writableLength = 0
      let next = 0
      let destroyed = false
      let sent = 0
      const socket = {
        get bytesWritten() {
          return bytesWritten
        },
        get writableLength() {
          return writableLength
        },
        destroy() {
          destroyed = true
        }
      }
      // The next chunk, written as Node counts a write: in `bytesWritten` at once, and held until it is taken whole.
      const write = () => {
        const chunk = chunks[next++]
        if (chunk === undefined) return
        bytesWritten += chunk
        writableLength = chunk
      }
      // The system's taking of the write in hand, which counts as taken once it is whole.
      let taken = 0
      const stop = watchStall(socket, stallMs)
      write()
      const tick = setInterval(() => {
        if (destroyed || writableLength === 0) {
          clearInterval(tick)
          stop()
          resolve({ destroyed, sent })
          return
        }
        taken += takenBytes
        if (taken >= writableLength) {
          sent += writableLength
          taken = 0
          writableLength = 0
          write()
        }
      }, everyMs)
    })
  )

describe("watchStall", () => {
  it.live("sees a client that takes a slice in each stall time, and ends one whose writes it cannot see taken", () =>
    Effect.gen(function*() {
      const slice = 64 * 1024
      // 64 KiB taken every 25 ms, under a stall time of 100 ms: a slice is taken whole in each, a write of 1 MiB in
      // 400 ms, four stall times.
      const sliced = yield* sendThrough(Array.from({ length: 16 }, () => slice), slice, 25, 100)
      assert.deepStrictEqual(sliced, { destroyed: false, sent: 16 * slice })
      const whole = yield* sendThrough([16 * slice], slice, 25, 100)
      assert.deepStrictEqual(whole, { destroyed: true, sent: 0 })
    }))

  it.live("ends a send that makes no progress, and keeps one with nothing to send", () =>
    Effect.gen(function*() {
      const stalled = yield* sendThrough([1024], 0, 25, 100)
      assert.isTrue(stalled.destroyed)
      // A socket with nothing held, as a follower waiting for its Batch's next event, is never stalled.
      let destroyed = false
      const stop = watchStall({ bytesWritten: 10, writableLength: 0, destroy: () => void (destroyed = true) }, 50)
      yield* Effect.sleep("250 millis")
      stop()
      assert.isFalse(destroyed)
    }))
})

describe("sendingRefused", () => {
  it("takes any whole number of reads at once of at least 1, past 2^53 - 1 too, and a stall time and a keep-alive interval to Node's most", () => {
    for (
      const sending of [
        { atOnce: 1, stallMs: 1_000 },
        // Past the most JavaScript counts exactly: a number of reads at once has no most.
        { atOnce: 2 ** 53, stallMs: 30_000 },
        { atOnce: 4, stallMs: 2_147_483_647 },
        { atOnce: 4, stallMs: 30_000, keepAliveMs: 1 },
        { atOnce: 4, stallMs: 30_000, keepAliveMs: 2_147_483_647 }
      ]
    ) {
      assert.isUndefined(sendingRefused(sending))
    }
  })
})
