// SPDX-License-Identifier: AGPL-3.0-only
import { Clock, Effect } from "effect"

/**
 * The time now, in milliseconds, on a clock that only goes forward: Effect's
 * `Clock.monotonicTimeNanos`, which on Node reads `process.hrtime`. Effect's
 * `Clock.currentTimeMillis` and `Date.now()` read the system's clock, which
 * a user or time synchronization can set back, and a deadline on it would
 * then be pushed out by as much. The deadline of each wait in the finder,
 * `xrio serve`, `xrio status` and `xrio stop` is read on this clock.
 */
export const now = Effect.map(Clock.monotonicTimeNanos, (nanos) => Number(nanos) / 1_000_000)
