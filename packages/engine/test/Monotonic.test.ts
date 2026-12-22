// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { type Clock, Effect } from "effect"
import { nowExactOf, nowOf } from "../src/Monotonic.ts"

// A clock that stands at one moment, on both its clocks.
const clockAt = (nanos: bigint): Clock.Clock => ({
  currentTimeMillisUnsafe: () => Number(nanos / 1_000_000n),
  currentTimeMillis: Effect.sync(() => Number(nanos / 1_000_000n)),
  currentTimeNanosUnsafe: () => nanos,
  currentTimeNanos: Effect.sync(() => nanos),
  monotonicTimeNanosUnsafe: () => nanos,
  monotonicTimeNanos: Effect.sync(() => nanos),
  sleep: () => Effect.void
})

describe("Monotonic", () => {
  it("reads a moment between two milliseconds with its fraction, where `nowOf` rounds it down", () => {
    const clock = clockAt(5_802_250_000n)
    assert.strictEqual(nowExactOf(clock), 5_802.25)
    assert.strictEqual(nowOf(clock), 5_802)
  })
})
