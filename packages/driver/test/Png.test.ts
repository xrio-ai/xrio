// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import * as Png from "../src/Png.ts"

const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

/** The start of a PNG of this size: its signature and its header chunk, without the chunk's checksum. */
const pngStart = (width: number, height: number) => {
  const header = Buffer.alloc(25)
  Buffer.from(signature).copy(header, 0)
  header.writeUInt32BE(13, 8)
  header.write("IHDR", 12, "latin1")
  header.writeUInt32BE(width, 16)
  header.writeUInt32BE(height, 20)
  header.writeUInt8(8, 24)
  return header
}

// A whole PNG of one pixel.
const onePixel = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64"
)

const Side = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2 ** 31 - 1 }))

describe("Png.size", () => {
  it("reads a whole PNG's size", () => {
    assert.deepStrictEqual(Png.size(onePixel), { width: 1, height: 1 })
  })

  it.prop("reads the size its header gives, of any PNG", [Side, Side], ([width, height]) => {
    assert.deepStrictEqual(Png.size(pngStart(width, height)), { width, height })
  })

  it.prop("reads no size from bytes cut before the header's height ends", [
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 23 }))
  ], ([length]) => {
    assert.isUndefined(Png.size(pngStart(10, 20).subarray(0, length)))
  })

  it("reads no size from what is no PNG, or a PNG of no pixels", () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...Array.from({ length: 30 }, () => 0)])
    const otherChunk = pngStart(10, 20)
    otherChunk.write("IDAT", 12, "latin1")
    for (const bytes of [jpeg, otherChunk, pngStart(0, 20), pngStart(10, 0)]) assert.isUndefined(Png.size(bytes))
  })
})

describe("Png.sizeOfBase64", () => {
  it.prop("reads the size from a PNG's base64 as from its bytes", [Side, Side], ([width, height]) => {
    const image = Buffer.concat([pngStart(width, height), Buffer.alloc(1_000)])
    assert.deepStrictEqual(Png.sizeOfBase64(image.toString("base64")), { width, height })
  })

  it("reads no size from base64 that is no PNG", () => {
    assert.isUndefined(Png.sizeOfBase64(Buffer.from("not an image at all, not one").toString("base64")))
  })
})
