// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import * as PrivateFile from "../src/PrivateFile.ts"

/** The most bytes a read here takes: a limit of the test's own, near those its users give. */
const max = 1_024

/** Gives `content` to each call in pieces of at most `piece` bytes, as a read may come back short. */
const pieces =
  (content: Uint8Array, piece: number) => (buffer: Buffer, offset: number, length: number, position: number) =>
    Effect.sync(() => {
      const bytesRead = Math.max(0, Math.min(piece, length, content.length - position))
      buffer.set(content.subarray(position, position + bytesRead), offset)
      return bytesRead
    })

describe("PrivateFile.readBounded", () => {
  it.effect.prop(
    "reads a file whole up to the bound, however short each read comes back, and nothing of one longer",
    [
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2_100 })),
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1_100 }))
    ],
    ([size, piece]) =>
      Effect.gen(function*() {
        const content = Uint8Array.from({ length: size }, (_, index) => index % 251)
        const read = yield* PrivateFile.readBounded(pieces(content, piece), max)
        if (size > max) assert.isUndefined(read)
        else assert.deepStrictEqual(read === undefined ? undefined : Uint8Array.from(read), content)
      })
  )
})

describe("PrivateFile.sameEntry", () => {
  it("takes one entry's numbers as one, whether they are given signed or unsigned", () => {
    const top = 2n ** 64n - 1n
    assert.isTrue(PrivateFile.sameEntry({ dev: -1n, ino: -5n }, { dev: top, ino: top - 4n }))
    assert.isTrue(
      PrivateFile.sameEntry({ dev: 66_311n, ino: 2n ** 63n + 5n }, { dev: 66_311n, ino: -(2n ** 63n) + 5n })
    )
    assert.isFalse(PrivateFile.sameEntry({ dev: 66_311n, ino: 12n }, { dev: 66_311n, ino: 13n }))
    assert.isFalse(PrivateFile.sameEntry({ dev: 1n, ino: 12n }, { dev: 2n, ino: 12n }))
    assert.isFalse(PrivateFile.sameEntry({ dev: 1n, ino: undefined }, { dev: 1n, ino: undefined }))
  })
})

describe("PrivateFile.ownershipProblem", () => {
  it("refuses another user's file, and one others may change, or read unless that is allowed", () => {
    const owner = 1_000
    assert.strictEqual(PrivateFile.ownershipProblem(1_001, 0o600, { owner }), "it belongs to another user (uid 1001)")
    assert.strictEqual(
      PrivateFile.ownershipProblem(1_000, 0o644, { owner }),
      "the group or other users have rights to it (mode 0644)"
    )
    assert.isUndefined(PrivateFile.ownershipProblem(1_000, 0o644, { owner, othersMayRead: true }))
    assert.strictEqual(
      PrivateFile.ownershipProblem(1_000, 0o664, { owner, othersMayRead: true }),
      "others may change it (mode 0664)"
    )
    assert.isUndefined(PrivateFile.ownershipProblem(1_000, 0o600, { owner }))
    // With no uid known, as on a system with none, the owner is not checked.
    assert.isUndefined(PrivateFile.ownershipProblem(undefined, 0o600, { owner }))
  })
})
