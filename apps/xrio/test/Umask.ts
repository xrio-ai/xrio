// SPDX-License-Identifier: AGPL-3.0-only
import { Effect } from "effect"

/** Runs `effect` with the umask at `mask`, as loose or as tight as a user may set it, and puts it back after. */
export const underUmask = <A, E, R>(mask: number, effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => process.umask(mask)),
    () => effect,
    (was) => Effect.sync(() => process.umask(was))
  )
