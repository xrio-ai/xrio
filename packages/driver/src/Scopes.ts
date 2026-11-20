// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Exit, Scope } from "effect"

/**
 * Runs an acquisition in a child of the current scope, and closes that child
 * at once if the acquisition fails or is interrupted. On success, what it
 * acquired lives as long as the current scope; on failure, it is released
 * before the error returns instead of lingering until the current scope
 * closes. Only the acquisition can be interrupted, so the child is never
 * left in the current scope without the step that closes it.
 */
export const releaseOnFailure = <A, E, R>(
  acquisition: Effect.Effect<A, E, R>
): Effect.Effect<A, E, Exclude<R, Scope.Scope> | Scope.Scope> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function*() {
      const scope = yield* Scope.fork(yield* Scope.Scope)
      return yield* restore(acquisition.pipe(Scope.provide(scope))).pipe(
        Effect.onExit((exit) => Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void)
      )
    })
  )
