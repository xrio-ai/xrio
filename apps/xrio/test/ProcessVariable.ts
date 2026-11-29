// SPDX-License-Identifier: AGPL-3.0-only
import { Effect } from "effect"

/**
 * `effect` with this process's variable `name` set to `value`, or unset for
 * `undefined`, and put back as it was after, however `effect` ends: for code
 * that reads `process.env` itself, as the browser's look in `PATH` and the
 * finder's check of `XRIO_PORT` do, which a command run in this process with
 * variables of its own does not change.
 */
export const withVariable = <A, E, R>(name: string, value: string | undefined, effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const before = process.env[name]
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
      return before
    }),
    () => effect,
    (before) =>
      Effect.sync(() => {
        if (before === undefined) delete process.env[name]
        else process.env[name] = before
      })
  )
