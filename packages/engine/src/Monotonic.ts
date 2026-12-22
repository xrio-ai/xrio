// SPDX-License-Identifier: AGPL-3.0-only
import { Brand, Clock, Effect } from "effect"

/**
 * A moment in milliseconds on the monotonic clock, from an origin the
 * runtime chooses: a deadline, or a moment the Engine keeps for itself, such
 * as when a Site's next request may start. A step of the system's clock,
 * such as a time sync makes, moves none of them, where it would move a
 * deadline on the wall clock with it, cutting a wait short or lengthening it.
 *
 * Only the Engine that read them can compare them. A moment that another
 * process or machine reads, such as when a result was stored, or that a
 * caller is told, such as until when a Site is held, stays on the wall
 * clock, in milliseconds since the epoch, as a plain number; `toWallClock`
 * tells one from the two clocks read together.
 *
 * Branded so that the compiler refuses a plain number, a moment of the wall
 * clock among them, where a moment of this clock is due. The other way it
 * cannot help: a `Moment` is a number too, so it passes wherever a moment of
 * the wall clock is due, and each place that hands one to what reads the
 * wall clock must convert it.
 */
export type Moment = Brand.Branded<number, "xrio/engine/Monotonic.Moment">

/** `ms` as a moment on the monotonic clock, for a constant or a moment worked out from one. */
export const at: Brand.Constructor<Moment> = Brand.nominal<Moment>()

/** The moment `ms` after `moment`, on the monotonic clock. */
export const after = (moment: Moment, ms: number): Moment => at(moment + ms)

/** Now on the monotonic clock, rounded down to the millisecond. */
export const now: Effect.Effect<Moment> = Effect.map(
  Clock.monotonicTimeNanos,
  (nanos) => at(Number(nanos / 1_000_000n))
)

/** The clock's nanoseconds as milliseconds and their fraction, the two converted apart, as `nowExact` says. */
const exactly = (nanos: bigint): Moment => at(Number(nanos / 1_000_000n) + Number(nanos % 1_000_000n) / 1_000_000)

/**
 * Now on the monotonic clock, in milliseconds and their fraction, not
 * rounded: for a deadline that must neither come early nor late by `now`'s
 * rounding, as one taken from a start rounded down would come up to a
 * millisecond early. The whole milliseconds and the fraction are converted
 * apart, so that the clock's nanoseconds reach the fraction whole however
 * long the machine has run, as far as a number holds them.
 */
export const nowExact: Effect.Effect<Moment> = Effect.map(Clock.monotonicTimeNanos, (nanos) => exactly(nanos))

/** `now`, read from `clock` in a plain step, so that it can be read in one step with what it decides. */
export const nowOf = (clock: Clock.Clock): Moment => at(Number(clock.monotonicTimeNanosUnsafe() / 1_000_000n))

/** `nowExact`, read from `clock` in a plain step: for a moment set against another clock's to within a millisecond. */
export const nowExactOf = (clock: Clock.Clock): Moment => exactly(clock.monotonicTimeNanosUnsafe())

/** Both clocks, read at one moment: `now` on the monotonic clock, and `wallNow` on the wall clock. */
export interface Readings {
  readonly now: Moment
  /** In milliseconds since the epoch. */
  readonly wallNow: number
}

/** Both clocks, read from `clock` in one plain step. */
export const bothOf = (clock: Clock.Clock): Readings => ({
  now: nowOf(clock),
  wallNow: clock.currentTimeMillisUnsafe()
})

/**
 * `moment` as a moment on the wall clock, in milliseconds since the epoch:
 * as far from the wall clock's reading in `read` as from its monotonic one.
 * A step of the wall clock after `read` moves it, as any moment on the wall
 * clock moves.
 */
export const toWallClock = (moment: Moment, read: Readings): number => read.wallNow + moment - read.now

/**
 * `moment` as a moment on the wall clock (`toWallClock`), from both clocks
 * read now in one step, for what reads the wall clock, such as the driver's
 * deadlines.
 */
export const onWallClock = (moment: Moment): Effect.Effect<number> =>
  Clock.clockWith((clock) => Effect.sync(() => toWallClock(moment, bothOf(clock))))
