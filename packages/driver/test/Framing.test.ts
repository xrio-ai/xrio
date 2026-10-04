// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema, Stream } from "effect"
import { decodeMessages, encodeMessage } from "../src/Framing.ts"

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

const decode = (chunks: ReadonlyArray<Uint8Array>) =>
  Stream.fromIterable(chunks).pipe(decodeMessages, Stream.runCollect)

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
})
