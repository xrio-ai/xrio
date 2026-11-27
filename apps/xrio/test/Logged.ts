// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Logger, References } from "effect"

/** A log line as a test reads it: its message and the request id it was annotated with. */
interface Line {
  readonly message: string
  readonly requestId: unknown
}

/** Runs `effect`, keeping every line it logs with its request id, and gives its result with them. */
export const logged = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function*() {
    const lines: Array<Line> = []
    const logger = Logger.make(({ fiber, message }) => {
      const text = Array.isArray(message) ? message.map(String).join(" ") : String(message)
      lines.push({ message: text, requestId: fiber.getRef(References.CurrentLogAnnotations)["requestId"] })
    })
    const result = yield* Effect.result(effect.pipe(Effect.provide(Logger.layer([logger]))))
    return { result, lines }
  })
