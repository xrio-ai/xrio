// SPDX-License-Identifier: AGPL-3.0-only
import { Clock, Effect } from "effect"

/**
 * Milliseconds on the monotonic clock, rounded down, from an origin the
 * runtime chooses: for the moments the Engine keeps for itself, such as when
 * it last claimed an item of a Site. A step of the system's clock, such as a
 * time sync makes, moves none of them, where it would move a moment on the
 * wall clock with it, holding back or bringing early what waits a while after
 * it.
 *
 * Only the Engine that read them can compare them. A moment that another
 * process or machine reads, such as when a job's lease runs out, stays on the
 * wall clock.
 */
export const now: Effect.Effect<number> = Effect.map(Clock.monotonicTimeNanos, (nanos) => Number(nanos / 1_000_000n))

/** `now`, read from `clock` in a plain step, so that it can be read in one step with the wall clock. */
export const nowOf = (clock: Clock.Clock): number => Number(clock.monotonicTimeNanosUnsafe() / 1_000_000n)
