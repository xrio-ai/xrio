// SPDX-License-Identifier: AGPL-3.0-only
import { Clock, Duration, Effect, Fiber, Option, type Scope } from "effect"
import type * as Monotonic from "./Monotonic.ts"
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
  /**
   * Whether the limit is over: none of it left on the monotonic clock, or its
   * timer fired, so that what the operation does from then on, before the
   * timer stops it, can be kept from changing the result.
   */
  readonly isOver: () => boolean
}

/**
 * The line that says a limit of `limitMs` ran out `afterMs` into it, which no logger's failure stops. The limit is
 * logged in whole milliseconds and never below 0, as `afterMs` is: a deadline's limit is what was left of it as the
 * stopwatch started, a fraction, or less than none when the thread was held past the deadline before it started.
 */
const logRanOut = (limitMs: number, afterMs: number) =>
  Effect.logInfo("The request's time ran out").pipe(
    Effect.annotateLogs({ limitMs: Math.max(0, Math.round(limitMs)), afterMs }),
    Effect.catchCause(() => Effect.void)
  )

/**
 * Runs `operation` within `ms`, counted from the call: when the time runs out
 * first, the operation is stopped and `orElse` gives the result at once, so
 * the caller is answered when the limit runs out, however long the
 * operation's cleanup then waits. The operation runs in `owner` from its
 * start, so that its cleanup, such as closing what it opened, goes on there
 * once the caller has been answered, and `owner`'s close stops it and waits
 * for that cleanup. The timer is armed for what is left of `ms` on the
 * monotonic clock, and runs out only once none is left there, read again as
 * it wakes. An operation that starts with none of its limit left, as when
 * the thread was held between the call and its start, does nothing: what is
 * left is read in the step before the operation's first. Effect can still
 * yield between those two steps, as between any two of the operation's, and
 * the thread be held there, so the operation can still do a few steps with
 * none of its limit left, before the timer stops it. Its limit's `isOver`
 * lets it keep what it does then from changing its result, as any exit it
 * makes then is the limit's (below). The operation is given its limit, so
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
 * moment either way. Once the timer has fired, `orElse` gives the result,
 * given the limit in milliseconds, as the line logs it but not rounded, so
 * no logger can change it or let the operation go on, and a logger that fails
 * is ignored. An operation that ended within `ms`, read on the monotonic
 * clock as it ended, keeps its exit: a timer that wakes before that exit
 * reaches the caller does not fire, and waits for it. One that ended past
 * it, as in first steps that took longer, or in a step that ran while the
 * Engine's thread kept the timer from firing, gives `orElse`'s result as the
 * timer would have, and the line is logged with the moment it ended as
 * `afterMs`, whichever of the timer and the exit then comes first. An
 * operation ends as its fiber gives its exit, once the fibers it started and
 * left running have been stopped and their cleanup has ended, as Effect stops
 * them as a fiber ends, so the timer can fire while that cleanup goes on. A
 * caller stopped from outside before the timer has fired, however late the
 * timer is, stops the operation and waits for its cleanup, as for any effect
 * it runs. Once the timer has fired, the cleanup is `owner`'s alone: a caller
 * stopped then, as the timer logs its line or while `orElse` gives the
 * result, does not wait for it. The two are ordered by the steps that handle
 * them, not by the clock, which no step can read for a stop as it came.
 * `ranOut`, when given, runs in the timer's own step, before the operation is
 * told to stop, so that what it reads is as it was at that moment, not as the
 * operation's cleanup leaves it; for an exit judged past `ms`, it runs once,
 * as that exit is judged.
 */
export const within = Effect.fn("TimeLimit.within")(function*<A, E, R, E2>(
  ms: number,
  owner: Scope.Scope,
  operation: (limit: TimeLimit) => Effect.Effect<A, E, R>,
  orElse: (limitMs: number) => Effect.Effect<never, E2>,
  ranOut?: () => void
) {
  return yield* held(() => ms, owner, operation, orElse, ranOut)
})

/**
 * Runs `operation` as `within` does, within the limit that ends at
 * `deadline` on the monotonic clock: what is left of it is read in the step
 * that starts the stopwatch, and that is the limit from then on. A caller
 * that read the clock itself before, to work out the time left, could be
 * held between that reading and the call, and so give the operation time
 * past `deadline`; held to `deadline`, the operation is not. The stopwatch,
 * the line and the operation's `TimeLimit` count from that step, as
 * `within`'s count from the call.
 */
export const until = Effect.fn("TimeLimit.until")(function*<A, E, R, E2>(
  deadline: Monotonic.Moment,
  owner: Scope.Scope,
  operation: (limit: TimeLimit) => Effect.Effect<A, E, R>,
  orElse: (limitMs: number) => Effect.Effect<never, E2>,
  ranOut?: () => void
) {
  return yield* held((startedAtMs) => deadline - startedAtMs, owner, operation, orElse, ranOut)
})

/**
 * Runs `operation` as `within` does, within `ms` or until `deadline`,
 * whichever ends first: what is left until `deadline` is read in the step
 * that starts the stopwatch, as `until` reads it, so that a caller held
 * between reading the clock and the call gives the operation no time past
 * `deadline`.
 */
export const withinUntil = Effect.fn("TimeLimit.withinUntil")(function*<A, E, R, E2>(
  ms: number,
  deadline: Monotonic.Moment,
  owner: Scope.Scope,
  operation: (limit: TimeLimit) => Effect.Effect<A, E, R>,
  orElse: (limitMs: number) => Effect.Effect<never, E2>,
  ranOut?: () => void
) {
  return yield* held((startedAtMs) => Math.min(ms, deadline - startedAtMs), owner, operation, orElse, ranOut)
})

/**
 * `within`'s and `until`'s one body: a limit of the milliseconds `limitMs`
 * gives of the moment the stopwatch starts, read on the monotonic clock in
 * milliseconds, not rounded.
 */
const held = <A, E, R, E2>(
  limitMs: (startedAtMs: number) => number,
  owner: Scope.Scope,
  operation: (limit: TimeLimit) => Effect.Effect<A, E, R>,
  orElse: (limitMs: number) => Effect.Effect<never, E2>,
  ranOut?: () => void
) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function*() {
      // The stopwatch, on the monotonic clock, read in plain steps too, so that the timer's step can read it.
      const clock = yield* Clock.Clock
      const startedAt = clock.monotonicTimeNanosUnsafe()
      const ms = limitMs(Number(startedAt / 1_000n) / 1_000)
      const elapsedMs = () => Number((clock.monotonicTimeNanosUnsafe() - startedAt) / 1_000_000n)
      const since: Stopwatch.Elapsed = Effect.sync(elapsedMs)
      // The stopwatch's reading in milliseconds, not rounded, and what it leaves of the limit.
      const elapsedExactMs = () => Number(clock.monotonicTimeNanosUnsafe() - startedAt) / 1_000_000
      const leftMs = () => ms - elapsedExactMs()
      // Slept until none of the limit is left, read on the monotonic clock as each sleep ends, since a timer can wake
      // before the time it was given, as Node rounds it.
      const untilRunOut: Effect.Effect<void> = Effect.suspend(() => {
        const left = leftMs()
        return left > 0 ? Effect.andThen(Effect.sleep(Duration.millis(Math.ceil(left))), untilRunOut) : Effect.void
      })
      // Whether the operation ended within the limit or past it, read as its fiber gave its exit, so that the
      // reading, and not the race with the timer, judges the exit: one made with none of the limit left counts as
      // the limit's, and is logged at that moment, and one made within it is kept, though the timer wakes before
      // it is delivered.
      let endedInTime = false
      let endedLateAfterMs: number | undefined
      let ranOutAfterMs: number | undefined
      const limit: TimeLimit = {
        since,
        ranOutAfterMs: () => ranOutAfterMs,
        isOver: () => ranOutAfterMs !== undefined || leftMs() <= 0
      }
      // One reading, both to judge the exit and to log it, taken once: by the fiber's own observer as it gives its
      // exit, or, should another observer of that exit run first, by the step that receives it.
      let judged = false
      const judge = () => {
        if (judged) return
        judged = true
        const endedAfterMs = elapsedExactMs()
        if (endedAfterMs >= ms) {
          endedLateAfterMs = Math.floor(endedAfterMs)
          // Unless the timer has fired, and read it already: its stop can end the operation within its own step.
          if (ranOutAfterMs === undefined) ranOut?.()
        } else {
          endedInTime = true
        }
      }
      // In `owner`, so that the caller need not wait for its cleanup once the time has run out. The fiber's first
      // step has it call `judge` as it gives its exit, once Effect has stopped the fibers the operation started and
      // left running and their cleanup has ended, so that the timer can fire while that cleanup goes on. Its next
      // reads what is left of the limit, in the step that starts the operation: an operation that starts with none
      // left, as when the thread was held between the call and its start, does nothing, and the timer, due, ends
      // it.
      const operationFiber = yield* Effect.forkIn(
        Effect.withFiber<A, E, R>((fiber) => {
          fiber.addObserver(judge)
          return leftMs() > 0 ? restore(operation(limit)) : Effect.never
        }),
        owner
      )
      // The operation's exit, whatever it is, so that the race is won by whichever of the two ended first.
      const raced = yield* restore(Effect.raceFirst(
        Effect.map(Fiber.await(operationFiber), (exit) => {
          judge()
          return Option.some(exit)
        }),
        // Uninterruptible but for the sleep itself, so that once the timer wakes, nothing stops it before its
        // line: an operation whose cleanup ends at once, settling the race and stopping this timer, still leaves
        // the line.
        Effect.uninterruptibleMask((restoreSleep) =>
          // For what is left of the limit, which counts from the call, read again as each sleep ends.
          restoreSleep(untilRunOut).pipe(
            // The step the timer wakes in, one plain function: the moment kept, and the operation told to stop at
            // once, so that nothing it does after counts, whatever runs before the caller resumes; then its line.
            // An operation already judged to have ended within the limit is not stopped: its exit, on its way to
            // the caller, is waited for and kept.
            Effect.flatMap(() => {
              if (endedInTime) {
                return Effect.map(Fiber.await(operationFiber), Option.some)
              }
              // An exit already judged to have come past the limit is logged at its own moment, as when it is
              // delivered first; it is read before the operation is told to stop, since an operation stopped
              // while it waits can end, and give its exit, in that same call.
              const endedLate = endedLateAfterMs
              ranOutAfterMs = elapsedMs()
              if (endedLate === undefined) ranOut?.()
              operationFiber.interruptUnsafe()
              return logRanOut(ms, endedLate ?? ranOutAfterMs).pipe(Effect.as(Option.none()))
            })
          )
        )
      )).pipe(
        // Stopped from outside before the timer's step: the operation is stopped too, and its cleanup waited for.
        // Once the timer's step has run, the operation has been told to stop, and its cleanup is `owner`'s alone.
        // Both are steps of this thread, so one of the two comes first, whenever the scheduler runs either: a
        // rule on the clock would depend on when the stop is handled rather than when it came.
        Effect.onInterrupt(() => ranOutAfterMs === undefined ? Fiber.interrupt(operationFiber) : Effect.void)
      )
      if (ranOutAfterMs !== undefined || Option.isNone(raced)) return yield* restore(orElse(ms))
      if (endedLateAfterMs !== undefined) {
        yield* logRanOut(ms, endedLateAfterMs)
        return yield* restore(orElse(ms))
      }
      return yield* raced.value
    })
  )
