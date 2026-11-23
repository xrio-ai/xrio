// SPDX-License-Identifier: AGPL-3.0-only
import { Clock, Duration, Effect } from "effect"

/**
 * The time, in milliseconds, on Effect's monotonic clock, which setting the
 * system's clock does not move, for the hand's schedules.
 */
export const nowMs = Effect.map(Clock.monotonicTimeNanos, (nanos) => Number(nanos) / 1_000_000)

/**
 * Sleeps until `at` on `nowMs`'s clock, sleeping again should the timer
 * wake before it. Each sleep is the time left rounded up to a whole
 * nanosecond, the clock's grain, so that no sleep is of no time.
 */
export const sleepUntil = Effect.fn("HandClock.sleepUntil")(function*(at: number) {
  let wait = at - (yield* nowMs)
  while (wait > 0) {
    yield* Effect.sleep(Duration.nanos(BigInt(Math.ceil(wait * 1_000_000))))
    wait = at - (yield* nowMs)
  }
})
