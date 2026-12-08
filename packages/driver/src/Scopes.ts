// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Exit, Fiber, Scope } from "effect"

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

/**
 * A runner of steps that may never answer, as reads of a share that stalls,
 * by a key, as a file's path. Each step runs on a fiber of its own, which no
 * scope holds, so that a caller that stops waiting, as by a timeout, is not
 * held: an interrupted step would be waited for until it stopped, which a
 * step that cannot be stopped, as an acquisition, never does. The step goes
 * on alone, and must end by itself. And one runs at a time a key: a step
 * asked for while another of its key still runs gives that one's result,
 * rather than starting again, so that steps left behind, each holding one of
 * Node's few threads for files until the share answers, hold no more than
 * one a key, however often they are asked for, and leave the others to the
 * rest of the process's file work.
 */
export const oneAtATime = <A, E>() => {
  const running = new Map<string, Fiber.Fiber<A, E>>()
  return Effect.fn("Scopes.oneAtATime")(function*<R>(key: string, effect: Effect.Effect<A, E, R>) {
    const found = running.get(key)
    if (found !== undefined) return yield* Fiber.join(found)
    // Started once it is recorded, so that it is never recorded after it has ended.
    const fiber = yield* Effect.forkDetach(
      Effect.ensuring(effect, Effect.sync(() => running.delete(key)))
    )
    running.set(key, fiber)
    return yield* Fiber.join(fiber)
  })
}

// Runs `effect` on a fiber of its own, which no scope holds, started at once.
const inBackground = (effect: Effect.Effect<void>) =>
  Effect.asVoid(Effect.forkDetach(effect, { startImmediately: true }))

/**
 * Acquires what lives as long as the current scope, as `Effect.acquireRelease`
 * does, but without ever waiting on its acquisition or its release past the
 * moment the caller stops waiting: for what a browser makes and disposes of,
 * whose answer can come late.
 *
 * The acquisition runs on a fiber of its own. A caller interrupted while it
 * runs, as when its time runs out, stops waiting at once; the acquisition
 * goes on, and what it acquires is released as soon as it has it. Closing the
 * scope starts the release on a fiber of its own too, so that the scope's
 * close is not held by it.
 *
 * Neither fiber belongs to a scope: each ends with its own steps, so they
 * must end by themselves. A browser command does once answered, past its
 * timeout if it has one, or at once when its connection closes.
 */
export const acquireReleaseDetached = <A, E, R>(
  acquire: Effect.Effect<A, E, R>,
  release: (acquired: A) => Effect.Effect<void>
): Effect.Effect<A, E, R | Scope.Scope> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function*() {
      const scope = yield* Scope.Scope
      const acquiring = yield* Effect.forkDetach(acquire, { startImmediately: true })
      const acquired = yield* restore(Fiber.join(acquiring)).pipe(
        Effect.onInterrupt(() =>
          inBackground(
            Effect.flatMap(Fiber.await(acquiring), (exit) => Exit.isSuccess(exit) ? release(exit.value) : Effect.void)
          )
        )
      )
      yield* Scope.addFinalizer(scope, inBackground(release(acquired)))
      return acquired
    })
  )
