// SPDX-License-Identifier: AGPL-3.0-only
import { Duration, Effect, Option } from "effect"
import * as Monotonic from "./Monotonic.ts"

/**
 * Whether a read of a page failed only because the browser held it past a
 * command's usual 30 seconds, as it holds every read it passes to the page
 * while the page runs a long task, or while a navigation to another document
 * is under way. The page is taking its time, which the request bounds, so
 * such a read is made again rather than failing as the Engine's own error. A
 * browser that has stopped answering holds every read too; the Session
 * Pool's health check replaces it and fails its Sessions (`BrowserHealth`).
 */
const heldPastItsLimit = (error: { readonly _tag: string }): boolean => error._tag === "CdpTimeout"

/**
 * `read` by `deadline`, in milliseconds on the monotonic clock (`Monotonic`),
 * made again while the browser holds it past a command's limit ({@link
 * heldPastItsLimit}): none when no time is left for it, or when no read has
 * answered by then.
 */
export const by = Effect.fn("HeldRead.by")(function*<A, E extends { readonly _tag: string }, R>(
  read: Effect.Effect<A, E, R>,
  deadline: Monotonic.Moment
) {
  const left = deadline - (yield* Monotonic.now)
  if (left <= 0) return Option.none<A>()
  return yield* read.pipe(Effect.retry({ while: heldPastItsLimit }), Effect.timeoutOption(Duration.millis(left)))
})

/**
 * `read`, made again while the browser holds it past a command's limit
 * ({@link heldPastItsLimit}), with no bound of its own: only its caller's
 * time ends it.
 */
export const untilAnswered = <A, E extends { readonly _tag: string }, R>(
  read: Effect.Effect<A, E, R>
): Effect.Effect<A, E, R> => read.pipe(Effect.retry({ while: heldPastItsLimit }))
