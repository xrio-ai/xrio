// SPDX-License-Identifier: AGPL-3.0-only
import { Option } from "effect"
import { Command, CommandSpec } from "effect/cli"
import { configFlag } from "../src/ConfigFile.ts"
import { settingsFlags } from "../src/Settings.ts"

/** A flag's names as typed: `--name`, and `-a` for each short alias. */
export const typed = (flag: CommandSpec.Flag): ReadonlyArray<string> => [
  `--${flag.name}`,
  ...flag.aliases.map((alias) => `-${alias}`)
]

/**
 * The names of the settings' flags, `--config` among them, as every command
 * that reads the settings takes them, without the built-in global flags.
 */
export const settingsFlagNames: ReadonlySet<string> = new Set(
  Option.getOrThrow(
    CommandSpec.resolve(Command.make("settings", { config: configFlag, settings: settingsFlags }), ["settings"], {
      builtIns: []
    })
  ).flags.flatMap(typed)
)

/**
 * Every command of a tree, the root first, by its path below the root, as
 * `CommandSpec` resolves it: every flag the parser takes, one hidden from
 * the help included, and its subcommands.
 */
export const commandsOf = (
  tree: Command.Command.Any
): ReadonlyArray<readonly [ReadonlyArray<string>, CommandSpec.Spec]> => {
  const found: Array<readonly [ReadonlyArray<string>, CommandSpec.Spec]> = []
  const walk = (path: ReadonlyArray<string>) => {
    const spec = Option.getOrThrow(CommandSpec.resolve(tree, [tree.name, ...path]))
    found.push([path, spec])
    for (const subcommand of spec.subcommands) walk([...path, subcommand.name])
  }
  walk([])
  return found
}
