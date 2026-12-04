// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Framing } from "@xrio-dev/driver"
import { Effect, Schema, Stream } from "effect"
import { pipeMessages } from "./PipeMessages.ts"

const encoder = new TextEncoder()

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
  const points = [...new Set(cuts.map((cut) => Math.abs(cut) % (bytes.length + 1)))].toSorted((a, b) => a - b)
  const chunks: Array<Uint8Array> = []
  let start = 0
  for (const point of [...points, bytes.length]) {
    chunks.push(bytes.slice(start, point))
    start = point
  }
  return chunks
}

/** What `pipeMessages` gives for the chunks fed in order. */
const relayed = (chunks: ReadonlyArray<Uint8Array>) => {
  const messages: Array<{ readonly raw: Uint8Array; readonly text: string }> = []
  const feed = pipeMessages((raw, text) => messages.push({ raw, text }))
  for (const chunk of chunks) feed(chunk)
  return messages
}

describe("pipeMessages", () => {
  it("gives each message's own bytes, an empty one's too, and drops a byte order mark only where the pipe begins", () => {
    const bytes = encoder.encode("\uFEFF{\"id\":1}\0\0\uFEFF{\"id\":2}\0{\"id\":3")
    const messages = relayed([bytes])
    assert.deepStrictEqual(messages.map((message) => message.text), ["{\"id\":1}", "", "\uFEFF{\"id\":2}"])
    assert.deepStrictEqual(concat(messages.map((message) => message.raw)), bytes.slice(0, bytes.lastIndexOf(0) + 1))
  })

  it.effect.prop(
    "passes on the pipe's bytes unchanged, with the driver's messages, however the bytes are chunked",
    [Schema.Array(Schema.String), Schema.Array(Schema.Int), Schema.Array(Schema.Int)],
    ([texts, noise, cuts]) =>
      Effect.gen(function*() {
        // Messages, every other one after a byte order mark, then bytes of any
        // value, which may be no UTF-8 and may hold NULs.
        const bytes = concat([
          ...texts.map((text, index) => encoder.encode(`${index % 2 === 0 ? "\uFEFF" : ""}${text}\0`)),
          Uint8Array.from(noise, (value) => value & 255)
        ])
        const chunks = split(bytes, cuts)
        const messages = relayed(chunks)
        // Every message is its bytes through one NUL, and together they are
        // the pipe's bytes up to its last NUL.
        for (const { raw } of messages) {
          assert.strictEqual(raw.at(-1), 0)
          assert.strictEqual(raw.indexOf(0), raw.length - 1)
        }
        assert.deepStrictEqual(concat(messages.map((message) => message.raw)), bytes.slice(0, bytes.lastIndexOf(0) + 1))
        // The texts the relay reads are the driver's messages from the same chunks.
        const driver = yield* Stream.fromIterable(chunks).pipe(
          Framing.decodeMessages(() => Number.POSITIVE_INFINITY),
          Stream.runCollect
        )
        assert.deepStrictEqual(messages.map((message) => message.text).filter((text) => text !== ""), [...driver])
      })
  )
})
