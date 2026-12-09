// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { differBeyond, median } from "./Timings.ts"

describe("median", () => {
  it("takes the middle reading of an odd count, and the mean of the middle two of an even one", () => {
    assert.strictEqual(median([9, 1, 5]), 5)
    assert.strictEqual(median([9, 1, 5, 3]), 4)
    assert.isNaN(median([]))
  })
})

/** Whether `one` and `other` differ by more than 40, checked both ways, since the groups are compared alike. */
const differs = (one: ReadonlyArray<number>, other: ReadonlyArray<number>): boolean => {
  const either = differBeyond(40, one, other)
  assert.strictEqual(differBeyond(40, other, one), either, "the order of the groups changes nothing")
  return either
}

describe("differBeyond", () => {
  it("tells groups apart whose medians lie more than the bound apart", () => {
    assert.isTrue(differs([2, 3, 3, 4], [125, 126, 127, 128]))
    assert.isTrue(differs([2, 3, 3, 4], [44, 44, 44, 44]))
  })

  it("tells groups apart whose medians match where a reading of one lies beyond the bound outside the other's range", () => {
    assert.strictEqual(median([3, 3, 250, 250]), median([125, 126, 127, 128]))
    assert.isTrue(differs([3, 3, 250, 250], [125, 126, 127, 128]))
    assert.isTrue(differs([150, 152, 154, 200], [148, 150, 152, 154]))
  })

  it("leaves groups alike whose medians, and readings against the other's range, lie within the bound", () => {
    assert.isFalse(differs([2, 3, 3, 4], [1, 2, 3, 43]))
    assert.isFalse(differs([156, 158, 159, 166], [125, 127, 155, 165]))
    assert.isFalse(differs([0, 0, 0, 0], [40, 40, 40, 40]))
  })
})
