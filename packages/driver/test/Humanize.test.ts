// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Random } from "effect"
import * as Humanize from "../src/Humanize.ts"

/** `count` draws of `effect`, seeded, so that each run draws the same. */
const draws = <A>(effect: Effect.Effect<A>, count: number, seed = "humanize") =>
  Effect.forEach(Array.from({ length: count }), () => effect).pipe(Random.withSeed(seed))

const median = (values: ReadonlyArray<number>) => values.toSorted((first, second) => first - second)[values.length >> 1]

describe("Humanize.draw", () => {
  it.effect("keeps every draw within its range, about its median, and skewed toward the long ones", () =>
    Effect.gen(function*() {
      for (const span of [Humanize.beforeAction, Humanize.keyHeld, Humanize.keyGap(200), Humanize.dialogPause]) {
        const drawn = yield* draws(Humanize.draw(span), 2_000)
        for (const value of drawn) {
          assert.isTrue(value >= span.min && value <= span.max, `${value} in ${span.min}..${span.max}`)
        }
        const middle = median(drawn) ?? 0
        assert.isTrue(Math.abs(middle - span.median) <= span.median * 0.1, `${middle} about ${span.median}`)
        // Log-normal: the mean lies above the median.
        assert.isAbove(drawn.reduce((sum, value) => sum + value, 0) / drawn.length, middle)
      }
    }))

  it.effect("draws again what a seed drew, and otherwise differs from one draw to the next", () =>
    Effect.gen(function*() {
      const first = yield* draws(Humanize.draw(Humanize.keyHeld), 20, "one")
      assert.deepStrictEqual(yield* draws(Humanize.draw(Humanize.keyHeld), 20, "one"), first)
      assert.isAbove(new Set(first).size, 15)
    }))
})

describe("Humanize.dialogWaits", () => {
  it.effect("makes a Session's first 3 dialogs wait, no more than 5 seconds in all, and the rest none", () =>
    Effect.gen(function*() {
      for (const seed of ["a", "b", "c", "d", "e", "f", "g", "h"]) {
        const waits = yield* Effect.gen(function*() {
          const next = yield* Humanize.dialogWaits()
          return yield* Effect.forEach(Array.from({ length: 6 }), () => next)
        }).pipe(Random.withSeed(seed))
        const [first, second, third, ...rest] = waits
        assert.isAtLeast(first ?? 0, Humanize.dialogPause.min)
        assert.isAtLeast(second ?? 0, Humanize.dialogPause.min)
        assert.isAtLeast(third ?? 0, 0)
        assert.isAtMost(waits.reduce((sum, ms) => sum + ms, 0), Humanize.dialogWaitMs)
        assert.deepStrictEqual(rest, [0, 0, 0])
      }
    }))

  it.effect("keeps each Session's count apart", () =>
    Effect.gen(function*() {
      const one = yield* Humanize.dialogWaits()
      for (let dialog = 0; dialog < 4; dialog++) yield* one
      const other = yield* Humanize.dialogWaits()
      assert.isAtLeast(yield* other, Humanize.dialogPause.min)
    }).pipe(Random.withSeed("sessions")))
})

/** One draw of the travel time over `distance` to a target `width` across. */
const travelling = (distance: number, width: number) => draws(Humanize.travelMs(distance, width), 1, "fitts")

const mean = (values: ReadonlyArray<number>) => values.reduce((sum, value) => sum + value, 0) / values.length

describe("Humanize.travelMs", () => {
  it.effect("takes longer the farther and the smaller the target, as Fitts' law has it, and never under 100 ms", () =>
    Effect.gen(function*() {
      const [near] = yield* travelling(100, 50)
      const [far] = yield* travelling(800, 50)
      const [small] = yield* travelling(800, 5)
      const [none] = yield* travelling(1, 500)
      assert.isTrue((near ?? 0) < (far ?? 0) && (far ?? 0) < (small ?? 0), `${near} < ${far} < ${small}`)
      // 800 px to a 50 px target: log2(17) bits, about 805 ms, spread by 15 percent.
      assert.isTrue((far ?? 0) >= 805 * 0.85 && (far ?? 0) <= 805 * 1.15, `${far}`)
      assert.isAtLeast(none ?? 0, 100)
    }))
})

describe("Humanize.pathFrom", () => {
  it.effect("starts and ends where asked, strays from the line by at most a twentieth, and is slow at each end", () =>
    Effect.gen(function*() {
      const from = { x: 100, y: 100 }
      const to = { x: 500, y: 400 }
      const distance = 500
      for (const at of yield* draws(Humanize.pathFrom(from, to), 50)) {
        assert.deepStrictEqual(at(0), from)
        assert.deepStrictEqual(at(1), to)
        for (let step = 0; step <= 100; step++) {
          const point = at(step / 100)
          // Its distance from the straight line through `from` and `to`.
          const off = Math.abs((to.x - from.x) * (from.y - point.y) - (from.x - point.x) * (to.y - from.y)) / distance
          assert.isAtMost(off, distance / 20 + 1e-9)
        }
        const covered = (start: number, end: number) => Math.hypot(at(end).x - at(start).x, at(end).y - at(start).y)
        // The first and last tenths of its time cover less ground than the middle one.
        assert.isBelow(covered(0, 0.1), covered(0.45, 0.55))
        assert.isBelow(covered(0.9, 1), covered(0.45, 0.55))
      }
    }))
})

describe("Humanize.landingOn", () => {
  it.effect("lands inside the polygon, about its center, spread by about a quarter of each side", () =>
    Effect.gen(function*() {
      const box = [{ x: 100, y: 200 }, { x: 300, y: 200 }, { x: 300, y: 240 }, { x: 100, y: 240 }]
      const center = { x: 200, y: 220 }
      const landed = yield* draws(Humanize.landingOn(box, center), 2_000)
      for (const { x, y } of landed) assert.isTrue(x >= 100 && x <= 300 && y >= 200 && y <= 240, `${x}, ${y}`)
      const deviation = (values: ReadonlyArray<number>) =>
        Math.sqrt(mean(values.map((value) => (value - mean(values)) ** 2)))
      assert.approximately(mean(landed.map(({ x }) => x)), 200, 5)
      assert.approximately(mean(landed.map(({ y }) => y)), 220, 2)
      // 200 / 4.133 and 40 / 4.133, a little less once draws outside are drawn again.
      assert.approximately(deviation(landed.map(({ x }) => x)), 48, 6)
      assert.approximately(deviation(landed.map(({ y }) => y)), 9.7, 1.5)
      assert.isAbove(new Set(landed.map(({ x }) => x)).size, 1_900)
    }))
})
