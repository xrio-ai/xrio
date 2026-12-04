// SPDX-License-Identifier: AGPL-3.0-only
// How long work holds the calling thread. The content package exports this
// file as `@xrio-dev/content/test/Holds` for the Engine's tests too.
import { Effect } from "effect"

/**
 * The longest time the calling thread went without running a timer while
 * `effect` ran, in milliseconds: how long it was held at a stretch.
 */
export const longestHold = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function*() {
    let last = performance.now()
    let longest = 0
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        setInterval(() => {
          const now = performance.now()
          longest = Math.max(longest, now - last)
          last = now
        }, 5)
      ),
      (timer) => Effect.sync(() => clearInterval(timer))
    )
    const value = yield* effect
    // The stretch still open as it ends counts too: work that never lets the
    // thread go runs no timer at all.
    return { longest: Math.max(longest, performance.now() - last), value }
  }).pipe(Effect.scoped)
