// SPDX-License-Identifier: AGPL-3.0-only
import { type Cause, Context, Effect, Layer, Logger, Queue, References } from "effect"
import * as Playbook from "../src/Playbook.ts"
import * as Storage from "../src/Storage.ts"

/** The Playbooks, with `settings`, on `storage`, under `floor` if given, until the scope closes. */
export const openPlaybooks = (
  storage: Storage.Storage["Service"],
  settings: Playbook.PlaybookSettingsInput = {},
  floor?: Storage.Floor
) =>
  Playbook.layer(settings, floor).pipe(
    Layer.provide(Layer.succeed(Storage.Storage, storage)),
    Layer.build,
    Effect.map(Context.get(Playbook.Playbooks))
  )

/** The message of a log line: its first part, when it was given several. */
export const messageOf = (logged: unknown): unknown => Array.isArray(logged) ? logged[0] : logged

/**
 * A logger of the warnings that a Site's Playbook could not learn from an
 * attempt, as a Fetch logs them, as a Layer; the reasons they gave, in
 * order, and the cause each was logged with; and `next`, which waits for the
 * next one, for a warning logged after the effect that leads to it returns.
 */
export const unlearned = Effect.gen(function*() {
  const reasons: Array<unknown> = []
  const causes: Array<Cause.Cause<unknown>> = []
  const logged = yield* Queue.unbounded<unknown>()
  const logger = Logger.make(({ cause, fiber, logLevel, message }) => {
    if (logLevel === "Warn" && messageOf(message) === "The Site's Playbook could not learn from the attempt") {
      const reason = fiber.getRef(References.CurrentLogAnnotations)["reason"]
      reasons.push(reason)
      causes.push(cause)
      Queue.offerUnsafe(logged, reason)
    }
  })
  return {
    layer: Logger.layer([logger]),
    reasons: Effect.sync(() => [...reasons]),
    causes: Effect.sync(() => [...causes]),
    next: Queue.take(logged)
  }
})
