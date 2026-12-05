// SPDX-License-Identifier: AGPL-3.0-only
import { Cause, Effect, Exit, Fiber, Schedule, Scope } from "effect"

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
 * Starts a poll of `read` as `poll` does, outside the scope of whoever asks
 * for it, as `scopedPolling` gives it.
 */
export type PollAcross = <R>(read: Effect.Effect<ReadonlyArray<string>, unknown, R>) => Effect.Effect<void, never, R>

/**
 * Runs `use` in a scope of its own, giving it `pollAcross`, which starts a
 * poll as `poll` does, but in a scope outside `use`'s, so that it goes on
 * reading while `use`'s scope closes, as a browser `use` started closes its
 * Sessions and exits. Once that scope has closed, stops every such poll and
 * gives what `use` gave, with each poll's readings in the order the polls
 * were started.
 */
export const scopedPolling = Effect.fn("Poll.scopedPolling")(function*<A, E, R>(
  use: (pollAcross: PollAcross) => Effect.Effect<A, E, R>
) {
  const outer = yield* Scope.make()
  const polls: Array<Effect.Effect<Readings>> = []
  const pollAcross: PollAcross = (read) =>
    Effect.map(Scope.provide(poll(read), outer), ({ stop }) => {
      polls.push(stop)
    })
  const used = yield* Effect.scoped(use(pollAcross)).pipe(
    Effect.onExit((exit) => Exit.isFailure(exit) ? Scope.close(outer, exit) : Effect.void)
  )
  const readings = yield* Effect.forEach(polls, (stop) => stop)
  yield* Scope.close(outer, Exit.void)
  return { used, readings }
})
