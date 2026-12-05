// SPDX-License-Identifier: AGPL-3.0-only
import { Cause, Clock, Duration, Effect, Exit, Fiber, Option, Record, Schedule, Scope } from "effect"

/** What a poll's readings gave: the lines they found, and each distinct reason a reading failed. */
export interface Readings {
  readonly found: ReadonlyArray<string>
  readonly failed: ReadonlyArray<string>
}

/**
 * What a check that something stays absent reads: every line found, and a
 * line for each distinct reason a reading failed, so that the check fails
 * rather than miss what it could not read.
 */
export const asFindings = (readings: Readings): ReadonlyArray<string> => [
  ...readings.found,
  ...readings.failed.map((reason) => `could not read: ${reason}`)
]

/**
 * Reads `read` every 250 milliseconds until `stop`, which gives all the
 * readings; `seen` gives them so far. A reading that fails adds its reason
 * to `failed`, once for each distinct reason, never to `found`. So a
 * control, whose evidence is what was `found`, cannot pass on a reading that
 * saw nothing, and a check that something stays absent still fails on it
 * through `asFindings`.
 */
export const poll = Effect.fn("Poll.poll")(function*<R>(read: Effect.Effect<ReadonlyArray<string>, unknown, R>) {
  const found = new Set<string>()
  const failed = new Set<string>()
  const fiber = yield* read.pipe(
    Effect.tap((lines) => Effect.sync(() => lines.forEach((line) => found.add(line)))),
    Effect.catchCause((cause) => Effect.sync(() => failed.add(Cause.pretty(cause)))),
    Effect.repeat(Schedule.spaced("250 millis")),
    Effect.forkScoped
  )
  const readings = Effect.sync((): Readings => ({ found: [...found], failed: [...failed] }))
  return { seen: readings, stop: Effect.andThen(Fiber.interrupt(fiber), readings) }
})

/**
 * Starts the polls `scopedPolling` was given, each of its reading of
 * `subject`, outside the scope of whoever starts them.
 */
export type StartPolls<S, R> = (subject: S) => Effect.Effect<void, never, R>

/** The readings of a poll that was never started, which fail as a reading that could not be taken does. */
const neverStarted = (name: string): Readings => ({ found: [], failed: [`the poll ${name} was never started`] })

/**
 * Runs `use` in a scope of its own, giving it `startPolls`, which starts a
 * poll as `poll` does of each of `reads`, by its name, of the subject it is
 * given, as a browser's process, but in a scope outside `use`'s, so that
 * each goes on reading while `use`'s scope closes, as a browser `use`
 * started closes its Sessions and exits. Once that scope has closed, stops
 * every poll and gives what `use` gave, with each poll's readings by its
 * name: those of every start, and for a poll never started, a reading that
 * failed, so that a check of what stays absent fails rather than read none.
 */
export const scopedPolling = Effect.fn("Poll.scopedPolling")(function*<Name extends string, S, RR, A, E, R>(
  reads: { readonly [N in Name]: (subject: S) => Effect.Effect<ReadonlyArray<string>, unknown, RR> },
  use: (startPolls: StartPolls<S, RR>) => Effect.Effect<A, E, R>
) {
  const outer = yield* Scope.make()
  const stops = new Map<Name, Array<Effect.Effect<Readings>>>()
  const startPolls: StartPolls<S, RR> = (subject) =>
    Effect.forEach(
      Record.toEntries(reads),
      ([name, read]) =>
        Effect.map(Scope.provide(poll(read(subject)), outer), ({ stop }) => {
          stops.set(name, [...(stops.get(name) ?? []), stop])
        }),
      { discard: true }
    )
  const used = yield* Effect.scoped(use(startPolls)).pipe(
    Effect.onExit((exit) => Exit.isFailure(exit) ? Scope.close(outer, exit) : Effect.void)
  )
  const stopped = new Map<Name, Readings>()
  yield* Effect.forEach(stops, ([name, started]) =>
    Effect.map(Effect.forEach(started, (stop) => stop), (each) => {
      stopped.set(name, {
        found: [...new Set(each.flatMap(({ found }) => found))],
        failed: [...new Set(each.flatMap(({ failed }) => failed))]
      })
    }), { discard: true })
  yield* Scope.close(outer, Exit.void)
  return { used, readings: Record.map(reads, (_, name) => stopped.get(name) ?? neverStarted(name)) }
})

/**
 * Where a wait for something to stay unchanged stands: the last reading,
 * and when it was first read so, in milliseconds.
 */
export interface Unchanged {
  readonly reading: string
  readonly since: number
}

/**
 * The wait `last` after `reading` was read at `now`: as it was while the
 * reading is the same, and from `now` once it has changed.
 */
export const unchangedAfter = (last: Unchanged, reading: string, now: number): Unchanged =>
  reading === last.reading ? last : { reading, since: now }

/**
 * Reads `read` every 250 milliseconds until it has given the same reading
 * for `quiet`, within `bound`: true once it has, false if `bound` passed
 * first.
 */
export const untilUnchanged = Effect.fn("Poll.untilUnchanged")(function*<E, R>(
  read: Effect.Effect<string, E, R>,
  quiet: Duration.Duration,
  bound: Duration.Duration
) {
  let last: Unchanged = { reading: yield* read, since: yield* Clock.currentTimeMillis }
  const settled = yield* Effect.gen(function*() {
    yield* Effect.sleep("250 millis")
    const now = yield* Clock.currentTimeMillis
    last = unchangedAfter(last, yield* read, now)
    return now - last.since >= Duration.toMillis(quiet)
  }).pipe(Effect.repeat({ until: (done) => done }), Effect.timeoutOption(bound))
  return Option.isSome(settled)
})
