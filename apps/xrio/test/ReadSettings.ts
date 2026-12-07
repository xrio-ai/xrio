// SPDX-License-Identifier: AGPL-3.0-only
import { ConfigProvider, Effect, Option } from "effect"
import { Command } from "effect/cli"
import { Place, type SettingProblem, type Whereabouts } from "../src/ConfigFile.ts"
import { type Reads, readSettings, settingsFlags } from "../src/Settings.ts"

/**
 * The settings `xrio` reads with the command line `args` and the variables
 * `env`, at `place`, with no `--config`, as every command reads them
 * (`readSettings`), with `options` as a command gives them, or the problem
 * they are refused with, if that is how they end: the config files are those
 * `place` holds, if any.
 */
export const settingsReadOrProblem = (
  place: Whereabouts,
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string>> = {},
  options: { readonly resolveDefault?: boolean } = {}
) =>
  Effect.gen(function*() {
    const found: Array<Reads> = []
    const problems: Array<SettingProblem> = []
    const probe = Command.make(
      "probe",
      { settings: settingsFlags },
      ({ settings: flags }) =>
        readSettings(Option.none(), flags, options).pipe(
          Effect.tap(({ reads }) => Effect.sync(() => found.push(reads))),
          Effect.tapError((problem) => Effect.sync(() => problems.push(problem)))
        )
    )
    const exit = yield* Effect.exit(Command.runWith(probe, { version: "test" })(args))
    return {
      reads: exit._tag === "Success" ? Option.fromNullishOr(found[0]) : Option.none<Reads>(),
      problem: Option.fromNullishOr(problems[0])
    }
  }).pipe(
    Effect.provideService(Place, place),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env }))
  )

/**
 * The settings `xrio` reads with the command line `args` and the variables
 * `env`, at `place`, as `settingsReadOrProblem` reads them; none where they
 * are refused.
 */
export const settingsRead = (
  place: Whereabouts,
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string>> = {}
) => Effect.map(settingsReadOrProblem(place, args, env), ({ reads }) => reads)
