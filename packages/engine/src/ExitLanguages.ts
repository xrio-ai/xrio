// SPDX-License-Identifier: AGPL-3.0-only
import { Effect } from "effect"
import * as Monotonic from "./Monotonic.ts"

/**
 * What one check of a Direct Session's exit learned: the languages a Session
 * there presents, or none when it presents the machine, whose languages are
 * the browser's own; or nothing, when the check could not learn the Exit IP,
 * as after a network error.
 */
export type Learned =
  | { readonly _tag: "Learned"; readonly languages: ReadonlyArray<string> | undefined }
  | { readonly _tag: "Unlearned" }

/**
 * How long what a check learned is used before a Search asks for another:
 * a Direct exit moves only when the machine's network does, which a
 * network error also tells.
 */
export const maxAgeMs = 5 * 60_000

/** The languages a Direct Session presents, as checks made in the background learn them. */
export interface ExitLanguages {
  /**
   * The languages the last check learned, at once: none before a check has
   * learned them, or for a Session that presents the machine. Starts a check
   * in the background, and waits for none, when none has learned them yet or
   * the last learned them `maxAgeMs` ago or more; what it learns serves the
   * Searches after.
   */
  readonly current: () => Effect.Effect<ReadonlyArray<string> | undefined>
  /** Starts a check in the background, as after a network error that may have moved the exit. */
  readonly recheck: () => Effect.Effect<void>
}

/**
 * The languages of a Direct Session's exit, each check made by `learn` in
 * the scope's background, one at a time. A check that learns nothing keeps
 * what the one before learned, so that a Search after it asks once more.
 */
export const make = Effect.fn("ExitLanguages.make")(function*(learn: Effect.Effect<Learned>) {
  const scope = yield* Effect.scope
  let kept: { readonly languages: ReadonlyArray<string> | undefined; readonly at: Monotonic.Moment } | undefined
  let checking = false

  const recheck = Effect.fn("ExitLanguages.recheck")(function*() {
    if (checking) return
    checking = true
    yield* learn.pipe(
      Effect.flatMap((learned) =>
        learned._tag === "Unlearned"
          ? Effect.void
          : Effect.map(Monotonic.now, (at) => {
            kept = { languages: learned.languages, at }
          })
      ),
      Effect.ensuring(Effect.sync(() => {
        checking = false
      })),
      Effect.forkIn(scope, { startImmediately: true })
    )
  })

  const current = Effect.fn("ExitLanguages.current")(function*() {
    const now = yield* Monotonic.now
    if (kept === undefined || now - kept.at >= maxAgeMs) yield* recheck()
    return kept?.languages
  })

  const languages: ExitLanguages = { current, recheck }
  return languages
})
