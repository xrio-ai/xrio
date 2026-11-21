// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, type Exit } from "effect"

/**
 * Runs `effect` between a record of its start and a record of how it ended,
 * so that every run that recorded its start records its end too, whether
 * `effect` succeeded, failed or was stopped. The start and the installing of
 * the end are one step that cannot be stopped between them, so a run stopped
 * as it starts records both; `effect` itself stays interruptible. Only a
 * process that ends during `effect` leaves a start without an end.
 */
export const recorded = <A, E, R, R1, R2>(
  start: Effect.Effect<void, never, R1>,
  effect: Effect.Effect<A, E, R>,
  end: (exit: Exit.Exit<A, E>) => Effect.Effect<void, never, R2>
): Effect.Effect<A, E, R | R1 | R2> =>
  Effect.uninterruptibleMask((restore) => Effect.andThen(start, restore(effect).pipe(Effect.onExit(end))))

/**
 * Runs `first` and then `then` as one step, which a stop cannot split: a
 * record and the mark that it was made, say, so that a stop never leaves the
 * record made and the mark not, or the other way round.
 */
export const together = <E, R, E1, R1>(
  first: Effect.Effect<void, E, R>,
  then: Effect.Effect<void, E1, R1>
): Effect.Effect<void, E | E1, R | R1> => Effect.uninterruptible(Effect.andThen(first, then))
