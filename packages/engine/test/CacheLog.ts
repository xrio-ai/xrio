// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Logger, Queue, References } from "effect"

/**
 * Each removal the cache ends, as it logs it, with how many results and
 * stray files it removed: `logging` gives the cache, as it opens, the
 * logger that sees them, `next` waits for the next removal to end,
 * `warning` for the next warning a removal logs, and `warnedFiles` for the
 * number of files the next one names.
 */
export const removals = Effect.gen(function*() {
  const ended = yield* Queue.unbounded<{ readonly results: unknown; readonly strayFiles: unknown }>()
  const warnings = yield* Queue.unbounded<string>()
  const warnedFiles = yield* Queue.unbounded<unknown>()
  const logger = Logger.make((options) => {
    const message = String(options.message)
    if (message === "The cache removed what it no longer keeps") {
      const { results, strayFiles } = options.fiber.getRef(References.CurrentLogAnnotations)
      Queue.offerUnsafe(ended, { results, strayFiles })
    } else if (message.startsWith("The cache could not remove")) {
      Queue.offerUnsafe(warnings, message)
      Queue.offerUnsafe(warnedFiles, options.fiber.getRef(References.CurrentLogAnnotations)["files"])
    }
  })
  return {
    warning: Queue.take(warnings),
    warnedFiles: Queue.take(warnedFiles),
    logging: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provide(Logger.layer([logger])),
        Effect.provideService(References.MinimumLogLevel, "Debug")
      ),
    next: Queue.take(ended)
  }
})
