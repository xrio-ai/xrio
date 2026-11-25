// SPDX-License-Identifier: AGPL-3.0-only
import { Clock, Effect } from "effect"

/** Reads the whole milliseconds since its stopwatch started, rounded down. */
export type Elapsed = Effect.Effect<number>

/**
 * Starts a stopwatch on the monotonic clock, and gives what reads it. A step
 * of the system's clock, such as a time sync makes, leaves it as it was,
 * where the difference of two readings of the wall clock would move with the
 * step, even below 0. Time the machine spends asleep counts as far as the
 * runtime's monotonic clock counts it. Rounded down, so that times one after
 * another never add up to more than the time around them.
 *
 * For how long something took. A deadline, or a moment the Engine keeps for
 * itself, is a `Monotonic.Moment`. A moment that another process reads or a
 * caller is told, such as when a result was stored, or when a hold ends as
 * `SiteHeld` reports it, stays on the wall clock, which other processes and
 * other machines share.
 */
export const start: Effect.Effect<Elapsed> = Effect.map(
  Clock.monotonicTimeNanos,
  (startedAt) => Effect.map(Clock.monotonicTimeNanos, (now) => Number((now - startedAt) / 1_000_000n))
)
