// SPDX-License-Identifier: AGPL-3.0-only
import { ConfigProvider, Effect, Option } from "effect"
import { Command } from "effect/cli"
import { Place, type Whereabouts } from "../src/ConfigFile.ts"
import { type Reads, readSettings, settingsFlags } from "../src/Settings.ts"

/**
 * The settings `xrio` reads with the command line `args` and the variables
 * `env`, at `place`, with no `--config`, as every command reads them
 * (`readSettings`): the config files are those `place` holds, if any; none
 * where it refuses them.
 */
export const settingsRead = (
  place: Whereabouts,
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string>> = {}
) =>
  Effect.gen(function*() {
    const found: Array<Reads> = []
    const probe = Command.make(
      "probe",
      { settings: settingsFlags },
      ({ settings: flags }) =>
        Effect.map(readSettings(Option.none(), flags), ({ reads }) => {
          found.push(reads)
        })
    )
    const exit = yield* Effect.exit(Command.runWith(probe, { version: "test" })(args))
    return exit._tag === "Success" ? Option.fromNullishOr(found[0]) : Option.none<Reads>()
  }).pipe(
    Effect.provideService(Place, place),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env }))
  )
