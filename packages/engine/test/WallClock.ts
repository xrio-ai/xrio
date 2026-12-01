// SPDX-License-Identifier: AGPL-3.0-only
import { Clock, Effect } from "effect"
import { TestClock } from "effect/testing"

/** An hour, in milliseconds. */
export const hour = 60 * 60 * 1_000

/**
 * Steps the test clock's wall time back by an hour, as a time sync can, which
 * leaves its monotonic time as it was: the test clock moves its monotonic
 * time only forward.
 */
export const stepWallClockBack = Effect.flatMap(Clock.currentTimeMillis, (now) => TestClock.setTime(now - hour))

/** `base`, but for its wall time, which `wall` gives in milliseconds; its monotonic time and its sleeps are `base`'s. */
export const withWallTime = (base: Clock.Clock, wall: () => number): Clock.Clock => ({
  currentTimeMillisUnsafe: wall,
  currentTimeMillis: Effect.sync(wall),
  currentTimeNanosUnsafe: () => BigInt(wall()) * 1_000_000n,
  currentTimeNanos: Effect.sync(() => BigInt(wall()) * 1_000_000n),
  monotonicTimeNanosUnsafe: () => base.monotonicTimeNanosUnsafe(),
  monotonicTimeNanos: base.monotonicTimeNanos,
  sleep: (duration) => base.sleep(duration)
})

/** `base`, but for its monotonic time, which `nanos` gives; its wall time and its sleeps are `base`'s. */
export const withMonotonicTime = (base: Clock.Clock, nanos: () => bigint): Clock.Clock => ({
  currentTimeMillisUnsafe: () => base.currentTimeMillisUnsafe(),
  currentTimeMillis: base.currentTimeMillis,
  currentTimeNanosUnsafe: () => base.currentTimeNanosUnsafe(),
  currentTimeNanos: base.currentTimeNanos,
  monotonicTimeNanosUnsafe: nanos,
  monotonicTimeNanos: Effect.sync(nanos),
  sleep: (duration) => base.sleep(duration)
})

/**
 * `live`, but for its wall time, which steps by `stepMs`, as a time sync or a
 * wake from sleep can, once `step` has run; its monotonic time and its sleeps
 * are `live`'s.
 */
export const steppedBy = (live: Clock.Clock, stepMs: number) => {
  let offset = 0
  return {
    clock: withWallTime(live, () => live.currentTimeMillisUnsafe() + offset),
    step: () => {
      offset = stepMs
    }
  }
}

/**
 * `live`, but for its wall time, which steps by `stepMs`, as a time sync or a
 * wake from sleep can, at its first reading once `when` holds, and stays
 * stepped; its monotonic time goes on as it was.
 *
 * One step, not one every so often: the waits that compare the wall clock
 * with a moment, such as when the page's network went quiet, would not end
 * before the Fetch's own timer under a clock that kept stepping back.
 */
export const steppingBy = (live: Clock.Clock, stepMs: number, when: () => boolean): Clock.Clock => {
  let stepped = false
  return withWallTime(live, () => {
    stepped ||= when()
    return live.currentTimeMillisUnsafe() + (stepped ? stepMs : 0)
  })
}

/**
 * `live`, but for its wall time, which steps back an hour at its first
 * reading once `when` holds (`steppingBy`). A difference of two readings of
 * its wall time across the step is below 0.
 */
export const steppingBack = (live: Clock.Clock, when: () => boolean): Clock.Clock => steppingBy(live, -hour, when)

/** Whether `ms` have passed on `live`'s monotonic clock since it was asked for. */
export const afterMs = (live: Clock.Clock, ms: number): () => boolean => {
  const startedAt = live.monotonicTimeNanosUnsafe()
  return () => live.monotonicTimeNanosUnsafe() - startedAt >= BigInt(ms) * 1_000_000n
}
