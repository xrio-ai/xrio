// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Exit, Fiber, Schema, Scope } from "effect"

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
 * The most steps of `oneAtATime`'s runners left behind at once in this
 * process, all runners together. Each such step, as a read of a share that
 * stalls, can hold one of the four threads Node has for files unless told
 * otherwise, so two leave the others to the rest of the process's file
 * work, as the removal of a launch's profile.
 */
export const maxLeftBehind = 2

/** A step of a `oneAtATime` runner: its name, and whether it has ended. */
interface Step {
  readonly name: string
  ended: boolean
}

/** The steps of every `oneAtATime` runner of this process that a caller stopped waiting for and that still run. */
const leftBehind = new Set<Step>()

/**
 * A step was asked of a `oneAtATime` runner while `maxLeftBehind` steps were
 * left behind, and was not started: those steps, by their names.
 */
export class StepsLeftBehind extends Schema.TaggedError<StepsLeftBehind>()("StepsLeftBehind", {
  steps: Schema.Array(Schema.String)
}) {}

/**
 * A runner of steps that may never answer, as reads of a share that stalls,
 * by a key, as a file's path. Each step runs on a fiber of its own, which no
 * scope holds, so that a caller that stops waiting, as by a timeout, is not
 * held: an interrupted step would be waited for until it stopped, which a
 * step that cannot be stopped, as an acquisition, never does. The step goes
 * on alone, left behind, and must end by itself. One runs at a time a key:
 * a step asked for while another of its key still runs gives that one's
 * result, rather than starting again. And while `maxLeftBehind` steps of any
 * runner are left behind, a new one is refused at once, as
 * `StepsLeftBehind`, rather than started, so that steps left behind hold no
 * more of Node's threads for files than that, however often and for however
 * many keys they are asked for. A step that answers in time is never
 * counted, so steps that run together and answer are never refused for each
 * other. `name` names the step in that refusal.
 */
export const oneAtATime = <A, E>() => {
  const running = new Map<string, { readonly fiber: Fiber.Fiber<A, E>; readonly step: Step }>()
  // Waits for `step`'s fiber; counts the step as left behind should the caller stop waiting before it ends.
  const join = (fiber: Fiber.Fiber<A, E>, step: Step) =>
    Fiber.join(fiber).pipe(Effect.onInterrupt(() =>
      Effect.sync(() => {
        if (!step.ended) leftBehind.add(step)
      })
    ))
  return Effect.fn("Scopes.oneAtATime")(function*<R>(key: string, name: string, effect: Effect.Effect<A, E, R>) {
    const found = running.get(key)
    if (found !== undefined) return yield* join(found.fiber, found.step)
    if (leftBehind.size >= maxLeftBehind) {
      return yield* new StepsLeftBehind({ steps: Array.from(leftBehind, (step) => step.name) })
    }
    const step: Step = { name, ended: false }
    // Started once it is recorded, so that it is never recorded after it has ended.
    const fiber = yield* Effect.forkDetach(
      Effect.ensuring(
        effect,
        Effect.sync(() => {
          step.ended = true
          leftBehind.delete(step)
          running.delete(key)
        })
      )
    )
    running.set(key, { fiber, step })
    return yield* join(fiber, step)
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
