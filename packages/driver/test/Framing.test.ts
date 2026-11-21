// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Fiber, Queue, Schema, Stream } from "effect"
import { checkedFrom, decodeMessages, encodeMessage, last, type LimitOf } from "../src/Framing.ts"

const concat = (chunks: ReadonlyArray<Uint8Array>): Uint8Array => {
  const bytes = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0))
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.length
  }
  return bytes
}

/** Splits bytes at the given cut points, which may fall inside a character. */
const split = (bytes: Uint8Array, cuts: ReadonlyArray<number>): Array<Uint8Array> => {
  const points = [...new Set(cuts.map((cut) => cut % (bytes.length + 1)))].toSorted((a, b) => a - b)
  const chunks: Array<Uint8Array> = []
  let start = 0
  for (const point of [...points, bytes.length]) {
    chunks.push(bytes.slice(start, point))
    start = point
  }
  return chunks
}

/** A recheck for a reader that has not handed one yet. */
const noRecheck = () => {}

const decode = (chunks: ReadonlyArray<Uint8Array>, limitOf: LimitOf = () => Number.POSITIVE_INFINITY) =>
  Stream.fromIterable(chunks).pipe(decodeMessages(limitOf), Stream.runCollect)

/** A long event, its index in it. */
const longEvent = (index: number) =>
  encodeMessage(`{"method":"Long.event","params":{"i":${index},"a":"${"a".repeat(96 * 1024)}"}}`)

/** How many bytes of long messages the framing counts in `chunks`. */
const counted = (chunks: ReadonlyArray<Uint8Array>) =>
  Effect.gen(function*() {
    let total = 0
    yield* Stream.fromIterable(chunks).pipe(
      decodeMessages(() => Number.POSITIVE_INFINITY, (long) => void (total += long)),
      Stream.runDrain
    )
    return total
  })

describe("decodeMessages", () => {
  it.effect("splits messages at their terminators", () =>
    Effect.gen(function*() {
      const bytes = concat(["{\"id\":1}", "{\"id\":2}"].map(encodeMessage))
      assert.deepStrictEqual(yield* decode([bytes]), ["{\"id\":1}", "{\"id\":2}"])
    }))

  it.effect("joins a message spread over many chunks", () =>
    Effect.gen(function*() {
      const message = JSON.stringify({ result: "x".repeat(100_000) })
      const bytes = encodeMessage(message)
      const chunks = Array.from({ length: Math.ceil(bytes.length / 4096) }, (_, index) =>
        bytes.slice(index * 4096, (index + 1) * 4096))
      assert.deepStrictEqual(yield* decode(chunks), [message])
    }))

  it.effect("keeps characters intact when a chunk ends inside one", () =>
    Effect.gen(function*() {
      const message = "{\"text\":\"Grüße, 世界, 🙂\"}"
      const bytes = encodeMessage(message)
      const chunks = Array.from(bytes, (byte) => Uint8Array.of(byte))
      assert.deepStrictEqual(yield* decode(chunks), [message])
    }))

  it.effect("drops empty messages and holds back an unterminated one", () =>
    Effect.gen(function*() {
      const bytes = new TextEncoder().encode("\0{\"id\":1}\0\0{\"id\":2")
      assert.deepStrictEqual(yield* decode([bytes]), ["{\"id\":1}"])
    }))

  it.effect.prop(
    "decodes the same messages however the bytes are chunked",
    [Schema.Array(Schema.String), Schema.Array(Schema.Int)],
    ([texts, cuts]) =>
      Effect.gen(function*() {
        // Messages are JSON text, which never contains a raw NUL.
        const messages = texts.map((text) => JSON.stringify(text.replaceAll("\0", "")))
        const bytes = concat(messages.map(encodeMessage))
        assert.deepStrictEqual(yield* decode(split(bytes, cuts.map(Math.abs))), messages)
      })
  )

  it.effect("keeps of a message past its limit only its length, start and end, and reads the next", () =>
    Effect.gen(function*() {
      const long = `{"id":7,"result":{"outerHTML":"${"a".repeat(3 * checkedFrom)}"},"sessionId":"${"F".repeat(32)}"}`
      const bytes = concat([long, "{\"id\":8,\"result\":{}}"].map(encodeMessage))
      // In pieces of a kilobyte, so that each message spans many of them.
      const chunks = split(bytes, Array.from({ length: Math.ceil(bytes.length / 1024) }, (_, index) => index * 1024))
      const asked: Array<string> = []
      const frames = yield* decode(chunks, (head) => {
        asked.push(head)
        return 2 * checkedFrom
      })
      assert.deepStrictEqual(frames, [
        {
          _tag: "TooLong",
          bytes: new TextEncoder().encode(long).length,
          limit: 2 * checkedFrom,
          head: long.slice(0, 256),
          tail: long.slice(-256)
        },
        "{\"id\":8,\"result\":{}}"
      ])
      // With each piece from when the long message reached the size limits are asked from until it passed its
      // limit, each time from its start; never for the short one.
      assert.isAbove(asked.length, 1)
      assert.deepStrictEqual(new Set(asked), new Set([long.slice(0, 256)]))
    }))

  it.effect("applies a limit that falls while a message comes to the rest of it", () =>
    Effect.gen(function*() {
      // A limit of 1 MiB when first asked, as the message reaches 64 KiB, and of 64 KiB after, as when its command
      // stops waiting: the rest of the message comes under the lower one.
      const bytes = encodeMessage(`{"id":3,"result":"${"a".repeat(192 * 1024)}"}`)
      let asked = 0
      const received = yield* decode([bytes.subarray(0, 96 * 1024), bytes.subarray(96 * 1024)], () =>
        asked++ === 0 ? 1024 * 1024 : checkedFrom)
      assert.deepInclude(received[0], { _tag: "TooLong", limit: checkedFrom })
    }))

  it.effect("asks the limit of the message being read again when told, at once, though no more of it comes", () =>
    Effect.gen(function*() {
      const pieces = yield* Queue.unbounded<Uint8Array>()
      let limit = Number.POSITIVE_INFINITY
      const asked: Array<number> = []
      let recheck: () => void = noRecheck
      const reading = yield* Effect.forkChild(
        Stream.fromQueue(pieces).pipe(
          decodeMessages(
            (_head, length) => {
              asked.push(length)
              return limit
            },
            undefined,
            (given) => {
              recheck = given
            }
          ),
          Stream.take(1),
          Stream.runCollect
        )
      )
      yield* Queue.offer(pieces, new TextEncoder().encode(`{"id":1,"result":"${"a".repeat(2 * checkedFrom)}`))
      for (let turn = 0; turn < 100 && asked.length === 0; turn++) yield* Effect.yieldNow
      const before = asked.length
      // The limit falls, as when the command stops waiting; asked again now, with the length read so far.
      limit = checkedFrom
      recheck()
      assert.deepStrictEqual(asked.slice(before), [asked[before - 1]])
      // The limit back as it was before its end comes: what was let go stays gone.
      limit = Number.POSITIVE_INFINITY
      yield* Queue.offer(pieces, new TextEncoder().encode("\"}\0"))
      const [frame] = yield* Fiber.join(reading)
      assert.deepInclude(frame, { _tag: "TooLong", limit: checkedFrom })
    }))

  it.effect("gives a message past a last limit at once, after those before it, and reads nothing after", () =>
    Effect.gen(function*() {
      const encoder = new TextEncoder()
      const heardBytes: Array<number> = []
      const long = `{"method":"Long","params":{"a":"${"a".repeat(checkedFrom)}`
      const received = yield* Stream.make(
        encoder.encode(`{"id":1,"result":{}}\0${long}`),
        encoder.encode(`"}}\0{"id":2,"result":{}}\0`)
      ).pipe(
        decodeMessages((head) => head.startsWith("{\"method\"") ? last(checkedFrom) : checkedFrom, (bytes) => {
          heardBytes.push(bytes)
        }),
        Stream.runCollect
      )
      assert.deepStrictEqual(received.map((frame) => typeof frame === "string" ? frame : frame._tag), [
        "{\"id\":1,\"result\":{}}",
        "TooLong"
      ])
      assert.deepInclude(received[1], { bytes: encoder.encode(long).length, limit: checkedFrom })
      // The long message's bytes up to where it passed its limit, and none of the read after.
      assert.deepStrictEqual(heardBytes, [encoder.encode(long).length])
    }))

  it.effect("applies a last limit with a piece of the pipe only, not a recheck, as it can give nothing then", () =>
    Effect.gen(function*() {
      const encoder = new TextEncoder()
      const pieces = yield* Queue.unbounded<Uint8Array>()
      let limit = 4 * checkedFrom
      let recheck: () => void = noRecheck
      const reading = yield* Effect.forkChild(
        Stream.fromQueue(pieces).pipe(
          decodeMessages(() => last(limit), undefined, (given) => {
            recheck = given
          }),
          Stream.take(1),
          Stream.runCollect
        )
      )
      const event = `{"method":"Long","params":{"a":"${"a".repeat(2 * checkedFrom)}`
      yield* Queue.offer(pieces, encoder.encode(event))
      for (let turn = 0; turn < 100; turn++) yield* Effect.yieldNow
      // Past the limit while it is low, but a recheck leaves the message as it is.
      limit = checkedFrom
      recheck()
      limit = 4 * checkedFrom
      // Its end comes within the limit, which a piece asks: the message is read whole.
      yield* Queue.offer(pieces, encoder.encode("\"}}\0"))
      assert.deepStrictEqual([...(yield* Fiber.join(reading))], [`${event}"}}`])
    }))

  it.effect("ends with a message past a last limit given once it is already past a number one", () =>
    Effect.gen(function*() {
      const encoder = new TextEncoder()
      const long = `{"method":"Long","params":{"a":"${"a".repeat(checkedFrom)}`
      let asked = 0
      // 64 KiB when first asked, which the message passes, and then a last limit of 64 KiB.
      const received = yield* Stream.make(
        encoder.encode(long),
        encoder.encode("aaaa"),
        encoder.encode(`"}}\0{"id":2,"result":{}}\0`)
      ).pipe(
        decodeMessages(() => asked++ === 0 ? checkedFrom : last(checkedFrom)),
        Stream.runCollect
      )
      assert.deepStrictEqual(received.map((frame) => typeof frame === "string" ? frame : frame._tag), ["TooLong"])
      assert.deepInclude(received[0], { bytes: encoder.encode(long).length + 4, limit: checkedFrom })
    }))

  it.effect("counts the terminator of a message past a last limit that comes in the same read", () =>
    Effect.gen(function*() {
      const encoder = new TextEncoder()
      const long = `{"method":"Long","params":{"a":"${"a".repeat(checkedFrom)}"}}`
      const heardBytes: Array<number> = []
      yield* Stream.make(encoder.encode(`${long}\0`)).pipe(
        decodeMessages(() => last(checkedFrom), (bytes) => {
          heardBytes.push(bytes)
        }),
        Stream.runDrain
      )
      assert.deepStrictEqual(heardBytes, [encoder.encode(long).length + 1])
    }))

  it.effect("lets go of the message being read once the reading ends", () =>
    Effect.gen(function*() {
      let recheck: () => void = noRecheck
      let asked = 0
      yield* Stream.make(new TextEncoder().encode(`{"id":1,"result":"${"a".repeat(2 * checkedFrom)}`)).pipe(
        decodeMessages(
          () => {
            asked++
            return Number.POSITIVE_INFINITY
          },
          undefined,
          (given) => {
            recheck = given
          }
        ),
        Stream.runDrain
      )
      assert.strictEqual(asked, 1)
      // Nothing is left to ask a limit of: what was read of it is gone.
      recheck()
      assert.strictEqual(asked, 1)
    }))

  it.effect("asks the limit again when a message's terminator comes alone, after the limit fell", () =>
    Effect.gen(function*() {
      // 96 KiB of an answer under a limit of 1 MiB, and its terminator alone once the limit is 64 KiB, as when its
      // command stopped waiting for it meanwhile.
      const bytes = encodeMessage(`{"id":3,"result":"${"a".repeat(96 * 1024)}"}`)
      let asked = 0
      const received = yield* decode(
        [bytes.subarray(0, -1), bytes.subarray(-1)],
        () => asked++ === 0 ? 1024 * 1024 : checkedFrom
      )
      assert.deepInclude(received[0], { _tag: "TooLong", limit: checkedFrom })
    }))

  it.effect("hears a long message's last piece as one of it, though the message ends in that piece", () =>
    Effect.gen(function*() {
      const bytes = encodeMessage(`{"method":"Long.event","params":{"a":"${"a".repeat(96 * 1024)}"}}`)
      const heard: Array<number> = []
      yield* Stream.fromIterable([bytes.subarray(0, 80 * 1024), bytes.subarray(80 * 1024)]).pipe(
        decodeMessages(() => Number.POSITIVE_INFINITY, (longest) => void heard.push(longest)),
        Stream.runCollect
      )
      // Each read's bytes of it: the first, all of it so far, once it is long; the second, the rest.
      // The second's count includes the terminator, a byte of the message.
      assert.deepStrictEqual(heard, [80 * 1024, bytes.length - 80 * 1024])
    }))

  it.effect.prop(
    "counts the same bytes of long messages however the pipe's bytes are cut",
    [Schema.Array(Schema.Int)],
    ([cuts]) =>
      Effect.gen(function*() {
        // Two long events of the same length, and a short one between them.
        const bytes = concat([longEvent(0), encodeMessage("{\"id\":1,\"result\":{}}"), longEvent(1)])
        assert.strictEqual(yield* counted(split(bytes, cuts.map(Math.abs))), yield* counted([bytes]))
      })
  )

  it.effect("asks no limit of a message shorter than the size limits are asked from, and keeps one as long as its limit", () =>
    Effect.gen(function*() {
      const short = JSON.stringify({ result: "x".repeat(checkedFrom - 100) })
      const atLimit = JSON.stringify({ result: "y".repeat(2 * checkedFrom - 14) })
      let asked = 0
      const frames = yield* decode([concat([short, atLimit].map(encodeMessage))], () => {
        asked++
        return new TextEncoder().encode(atLimit).length
      })
      assert.deepStrictEqual([frames, asked], [[short, atLimit], 1])
    }))

  it.effect.prop(
    "gives the same messages, and the same too long, however the bytes are chunked",
    [Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 }))), Schema.Array(Schema.Int)],
    ([sizes, cuts]) =>
      Effect.gen(function*() {
        // Messages of up to four times the size limits are asked from, some of them past the limit.
        const messages = sizes.map((size, index) =>
          JSON.stringify({ id: index, result: "z".repeat(size * checkedFrom) })
        )
        const limit = 2 * checkedFrom
        const bytes = concat(messages.map(encodeMessage))
        const whole = yield* decode([bytes], () => limit)
        assert.deepStrictEqual(yield* decode(split(bytes, cuts.map(Math.abs)), () => limit), whole)
        assert.deepStrictEqual(
          whole.map((frame) => typeof frame === "string"),
          messages.map((message) => message.length <= limit)
        )
      })
  )
})
