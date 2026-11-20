// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import type * as Png from "../src/Png.ts"
import * as WholePage from "../src/WholePage.ts"

const cut = { maxWidth: 4_096, maxHeight: 16_384 }

/** An image of `clip` as the browser draws it at `ratio`: each side rounded to a whole pixel. */
const draw = (clip: Png.Size, ratio: number): Png.Size => ({
  width: Math.max(1, Math.round(clip.width * ratio)),
  height: Math.max(1, Math.round(clip.height * ratio))
})

/**
 * The last image of a whole page, as `Page.screenshot` takes it on a layout
 * that holds: at most three captures, the first by the ratio read from a
 * viewport `viewportWidth` CSS pixels wide in whole device pixels.
 */
const capture = (content: Png.Size, ratio: number, viewportWidth: number) => {
  let read = WholePage.both(Math.round(viewportWidth * ratio) / viewportWidth)
  let image = { width: 0, height: 0 }
  for (let shot = 0; shot < 3; shot++) {
    const clip = WholePage.clip(content, cut, read)
    image = draw(clip, ratio)
    const again = WholePage.ratiosToCutAgain(content, cut, clip, image, read)
    if (again === undefined) return { image, shots: shot + 1 }
    read = again
  }
  return { image, shots: 3 }
}

const Ratio = Schema.Literals([1, 1.1, 1.25, 1.5, 1.75, 2, 2.25, 2.5, 3])
const Css = (maximum: number) => Schema.Int.check(Schema.isBetween({ minimum: 1, maximum }))

describe("WholePage", () => {
  it.prop(
    "keeps a whole page within the cut, and short of the page or the cut by a pixel at most, in two captures",
    [Css(12_000), Css(60_000), Ratio, Css(3_000)],
    ([width, height, ratio, viewportWidth]) => {
      const { image, shots } = capture({ width, height }, ratio, viewportWidth)
      const whole = draw({ width, height }, ratio)
      assert.isAtMost(image.width, cut.maxWidth)
      assert.isAtMost(image.height, cut.maxHeight)
      assert.isAtLeast(image.width, Math.min(whole.width, cut.maxWidth - 1))
      assert.isAtLeast(image.height, Math.min(whole.height, cut.maxHeight - 1))
      assert.isAtMost(shots, 2)
    }
  )

  it("cuts again a page just over the cut that a low reading of the ratio left uncut", () => {
    // 1,901 device pixels over 1,521 CSS pixels reads 1.24984 for 1.25.
    const read = WholePage.both(1_901 / 1_521)
    const content = { width: 1_521, height: 13_108 }
    const clip = WholePage.clip(content, cut, read)
    assert.strictEqual(clip.height, 13_108)
    const image = draw(clip, 1.25)
    assert.strictEqual(image.height, 16_385)
    const again = WholePage.ratiosToCutAgain(content, cut, clip, image, read)
    assert.isDefined(again)
    assert.isAtMost(draw(WholePage.clip(content, cut, again ?? WholePage.both(1)), 1.25).height, cut.maxHeight)
  })

  it("keeps the ratio of a side that fit whole while it cuts the other again", () => {
    // Only the width is past the cut at first; taking its ratio for the
    // height would cut the height four pixels short.
    const { image, shots } = capture({ width: 4_128, height: 13_107 }, 1.25, 1_521)
    assert.strictEqual(image.height, 16_384)
    // The width, cut again, is the cut's or a pixel short.
    assert.include([4_095, 4_096], image.width)
    assert.strictEqual(shots, 2)
  })

  it("captures once a page within the cut, and one cut exactly at a whole ratio", () => {
    for (const content of [{ width: 1_920, height: 3_000 }, { width: 1_920, height: 40_000 }]) {
      const clip = WholePage.clip(content, cut, WholePage.both(1))
      assert.isUndefined(WholePage.ratiosToCutAgain(content, cut, clip, draw(clip, 1), WholePage.both(1)))
    }
  })
})
