// SPDX-License-Identifier: AGPL-3.0-only
import { Cause, Effect, Fiber, Schedule } from "effect"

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
