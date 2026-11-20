// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Clock, Duration, Effect } from "effect"
import { TestClock } from "effect/testing"
import * as Stopwatch from "../src/Stopwatch.ts"
import { hour, stepWallClockBack } from "./WallClock.ts"

describe("Stopwatch", () => {
  it.effect("reads the milliseconds since it started", () =>
    Effect.gen(function*() {
      const elapsed = yield* Stopwatch.start
      assert.strictEqual(yield* elapsed, 0)
      yield* TestClock.adjust("250 millis")
      assert.strictEqual(yield* elapsed, 250)
      yield* TestClock.adjust("1 second")
      assert.strictEqual(yield* elapsed, 1_250)
    }))

  it.effect("rounds down to whole milliseconds", () =>
    Effect.gen(function*() {
      const elapsed = yield* Stopwatch.start
      yield* TestClock.adjust(Duration.nanos(1_999_999n))
      assert.strictEqual(yield* elapsed, 1)
    }))

  it.effect("keeps its time when the wall clock steps back, where the wall clock's difference goes below 0", () =>
    Effect.gen(function*() {
      const elapsed = yield* Stopwatch.start
      const wallStart = yield* Clock.currentTimeMillis
      yield* TestClock.adjust("400 millis")
      yield* stepWallClockBack
      assert.strictEqual(yield* elapsed, 400)
      assert.strictEqual((yield* Clock.currentTimeMillis) - wallStart, 400 - hour)
    }))
})
