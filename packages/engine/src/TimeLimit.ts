// SPDX-License-Identifier: AGPL-3.0-only
import { Clock, Duration, Effect, Fiber, Option } from "effect"
import * as Stopwatch from "./Stopwatch.ts"

/**
 * An operation's time limit, as the operation can read it: a stopwatch
 * started before the operation and its timer, and the stopwatch's reading
 * when the limit ran out, once it has.
 */
export interface TimeLimit {
  readonly since: Stopwatch.Elapsed
  /** The stopwatch's reading as the timer fired, or undefined while it has not. */
  readonly ranOutAfterMs: () => number | undefined
}

/**
 * Runs `operation` within `ms`, as `Effect.timeoutOrElse` does, with the same
 * race: when the time runs out first, the operation is stopped and `orElse`
 * gives the result, and the timer is armed after the operation's first steps,
 * up to the first that waits, as there. The operation is given its limit, so
 * that a step stopped by it can be timed to the moment the timer fired. That
 * moment is read as the timer wakes, not reckoned from when the operation
 * started.
 *
 * When the timer fires, in the step it wakes in, it keeps its moment and tells
 * the operation to stop, then logs "The request's time ran out", with the
 * limit as `limitMs` and the moment as `afterMs`, so that a reader of the log
 * can time what the limit stopped to that moment, not to when the cleanup
 * ended. The line comes after any of the operation's cleanup that runs at once
 * as it is stopped, and before the rest of it ends; `afterMs` is the timer's
 * moment either way. Once the timer has fired, `orElse` gives the result, so
 * no logger can change it or let the operation go on, and a logger that fails
 * is ignored. An operation that ended before the timer fired keeps its exit.
 * `ranOut`, when given, runs in the timer's own step, before the operation is
 * told to stop, so that what it reads is as it was at that moment, not as the
 * operation's cleanup leaves it.
 */
export const within = <A, E, R, E2>(
  ms: number,
  operation: (limit: TimeLimit) => Effect.Effect<A, E, R>,
  orElse: () => Effect.Effect<never, E2>,
  ranOut?: () => void
): Effect.Effect<A, E | E2, R> =>
  Effect.gen(function*() {
    // The stopwatch, on the monotonic clock, read in plain steps too, so that the timer's step can read it.
    const clock = yield* Clock.Clock
    const startedAt = clock.monotonicTimeNanosUnsafe()
    const elapsedMs = () => Number((clock.monotonicTimeNanosUnsafe() - startedAt) / 1_000_000n)
    const since: Stopwatch.Elapsed = Effect.sync(elapsedMs)
    let ranOutAfterMs: number | undefined
    const limit: TimeLimit = { since, ranOutAfterMs: () => ranOutAfterMs }
    // The operation's own fiber, which Effect's race forks for it, so that the timer can stop it in its own step.
    let operationFiber: Fiber.Fiber<unknown, unknown> | undefined
    // The operation's exit, whatever it is, so that the race is won by whichever of the two ended first, and the
    // whole race's exit, so that the operation stopped by the timer leaves the result to the timer.
    const raced = yield* Effect.exit(Effect.raceFirst(
      Effect.withFiber((fiber) => {
        operationFiber = fiber
        return Effect.map(Effect.exit(operation(limit)), Option.some)
      }),
      // Uninterruptible but for the sleep itself, so that once the timer wakes, nothing stops it before its line:
      // an operation whose cleanup ends at once, settling the race and stopping this timer, still leaves the line.
      Effect.uninterruptibleMask((restore) =>
        restore(Effect.sleep(Duration.millis(ms))).pipe(
          // The step the timer wakes in, one plain function: the moment kept, and the operation told to stop at
          // once, so that nothing it does after counts, whatever runs before the caller resumes; then its line.
          Effect.map(() => {
            ranOutAfterMs = elapsedMs()
            ranOut?.()
            operationFiber?.interruptUnsafe()
          }),
          Effect.andThen(Effect.suspend(() =>
            Effect.logInfo("The request's time ran out").pipe(
              Effect.annotateLogs({ limitMs: ms, afterMs: ranOutAfterMs }),
              Effect.catchCause(() => Effect.void)
            )
          )),
          Effect.as(Option.none())
        )
      )
    ))
    if (ranOutAfterMs !== undefined) return yield* orElse()
    const finished = yield* raced
    return Option.isSome(finished) ? yield* finished.value : yield* orElse()
  })
