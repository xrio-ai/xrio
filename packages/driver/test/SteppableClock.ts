// SPDX-License-Identifier: AGPL-3.0-only
import { Clock, Effect } from "effect"

/** An hour, in milliseconds. */
export const hour = 60 * 60 * 1_000

/**
 * The current clock, usually the test clock, but for its wall time, which
 * `step` moves by any number of milliseconds, either way, as a time sync can.
 * Its monotonic time and its timers stay the current clock's, which a step
 * leaves as they were: the test clock's own `setTime` would move its pending
 * timers with its wall time.
 */
export const steppableWallClock = Effect.map(Clock.Clock, (base) => {
  let offset = 0
  const wall = () => base.currentTimeMillisUnsafe() + offset
  const wallNanos = () => base.currentTimeNanosUnsafe() + BigInt(Math.round(offset * 1_000_000))
  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: wall,
    currentTimeMillis: Effect.sync(wall),
    currentTimeNanosUnsafe: wallNanos,
    currentTimeNanos: Effect.sync(wallNanos),
    monotonicTimeNanosUnsafe: () => base.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: base.monotonicTimeNanos,
    sleep: (duration) => base.sleep(duration)
  }
  return {
    clock,
    step: (ms: number) => {
      offset += ms
    }
  }
})
