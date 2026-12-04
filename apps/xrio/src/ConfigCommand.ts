// SPDX-License-Identifier: AGPL-3.0-only
import { Cache, Engine } from "@xrio-dev/engine"
import { Effect, Option, Redacted, Struct } from "effect"
import { Command } from "effect/cli"
import { defaultCacheRetentionMs } from "xrio-contract"
import { configFlag, type FileRole, keyText, roleNames } from "./ConfigFile.ts"
import { Exit, usageError } from "./ExitCode.ts"
import { jsonLine, settingUrlsCut, valueCut, warn, writeOutput } from "./Output.ts"
import {
  fileJsonSchema,
  type Read,
  readSettings,
  type Settings,
  settingsFlags,
  sourceName,
  untrustedFileLimits,
  valuesOf
} from "./Settings.ts"

/**
 * A setting's value as `xrio` read it, as JSON on one line (`jsonLine`),
 * which a program reads back as that value: text in quotes, a list or a map
 * as JSON, an empty one `[]` or `{}`. A secret, anything redacted, and a
 * setting with no value are words in brackets, which no JSON value is:
 * `(set, not shown)` and `(unset)`. But a URL in a value, alone or inside a
 * path, is written without its query, fragment, user name and password,
 * with the mark that says so (`settingUrlsCut`), as everything `xrio` writes
 * is: such a value reads back as the cut text, not as the value.
 */
const shown = (value: unknown): string => {
  if (Redacted.isRedacted(value)) return "(set, not shown)"
  if (Option.isOption(value)) return Option.match(value, { onNone: () => "(unset)", onSome: shown })
  return jsonLine(settingUrlsCut(value))
}

/** A read setting's value in words, a secret's never shown whatever its type. */
const valueOf = (read: Read<unknown>): string =>
  read.names.secret && !(Option.isOption(read.value) && Option.isNone(read.value))
    ? "(set, not shown)"
    : shown(read.value)

/**
 * What is in effect, where the Engine makes it of the settings rather than
 * taking one as it is: how long a cached result is kept, at least the
 * maximum age, 7 days unless given; and how many Content workers run, the
 * Engine's own number for this machine unless given.
 */
const inEffect = (settings: Settings): Partial<Record<keyof Settings, number>> => {
  const keptForMs = Cache.retentionOf(
    Option.getOrElse(settings.keepCachedForMs, () => defaultCacheRetentionMs),
    settings.maxAge * 1_000
  )
  const workers = Engine.contentWorkersFor(Option.getOrUndefined(settings.contentWorkers), Engine.thisMachine()).size
  return { keepCachedForMs: keptForMs, contentWorkers: workers }
}

/**
 * A read setting's value in words, and, as a column of its own after it,
 * what is in effect when that is another number (`inEffect`), so that the
 * value reads as JSON alone. The numbers are compared, not their text, so
 * that `-0` and `0`, one number to the Engine, are not told apart.
 */
const shownWith = (read: Read<unknown>, effective: number | undefined): string => {
  const value = valueOf(read)
  const given = Option.isOption(read.value) ? Option.getOrUndefined(read.value) : read.value
  return effective === undefined || given === effective ? value : `${value}  (in effect: ${jsonLine(effective)})`
}

/**
 * A config file read, on a line of its own, with the name its settings'
 * source column gives it (`roleNames`): a named file; the user's own; and
 * the working directory's, applied over the user's own when that is read
 * too (`withOwn`), with what it may not set. Its path is written as a
 * caller's value is (`valueCut`), so that a URL in it is cut.
 */
const fileLine = ({ path, role }: { readonly path: string; readonly role: FileRole }, withOwn: boolean): string => {
  switch (role) {
    case "named":
      return `Config file: ${jsonLine(valueCut(path))}`
    case "user":
      return `User's own file (${roleNames.user}): ${jsonLine(valueCut(path))}`
    case "folder":
      return `Working directory's file (${roleNames.folder})${withOwn ? ", applied over the user's own" : ""}: `
        + `${jsonLine(valueCut(path))}: ${untrustedFileLimits}`
    default:
      return role satisfies never
  }
}

/**
 * `xrio config show`: the settings in effect for the flags given, the
 * environment and the config file, each with its key in `xrio.yaml`, where
 * it came from, and its value as JSON (`shown`), which reads back as the
 * value; a secret's only as set or unset, and a URL in a value, alone or
 * inside a path, without its query, fragment, user name and password, which
 * reads back as the cut text. What the Engine makes of a setting is shown
 * in a column beside it where it differs (`inEffect`). Each config file read
 * is named on a line of its own first, its path JSON too, a URL in it cut the
 * same way (`fileLine`). A setting that cannot be used ends it with code
 * 2, as for `xrio fetch`.
 */
const show = Command.make("show", { config: configFlag, settings: settingsFlags }, (input) =>
  Effect.gen(function*() {
    const { files, reads } = yield* readSettings(input.config, input.settings).pipe(
      Effect.catch((problem) => Effect.andThen(warn(problem.message), Effect.fail(new Exit({ code: usageError }))))
    )
    const effective = inEffect(valuesOf(reads))
    const rows: ReadonlyArray<readonly [string, string, string]> = Struct.keys(reads).map((name) => {
      const read: Read<unknown> = reads[name]
      return [
        keyText(read.names.key),
        sourceName(read.names, read.source),
        // JSON, on one line: a line break or a tab in a value would make a row of its own, or move the columns.
        shownWith(read, effective[name])
      ]
    })
    const keyWidth = Math.max(...rows.map(([key]) => key.length))
    const sourceWidth = Math.max(...rows.map(([, source]) => source.length))
    yield* writeOutput(
      [
        ...(files.length === 0
          ? ["Config file: none"]
          : files.map((file) => fileLine(file, files.some(({ role }) => role === "user")))),
        ...rows.map(([key, source, value]) => `${key.padEnd(keyWidth)}  ${source.padEnd(sourceWidth)}  ${value}`)
      ].join("\n")
    )
  })).pipe(
    Command.withDescription(
      "Show the settings in effect, with the flags given: each one's key in xrio.yaml, where it came from, its flag, "
        + "its variable, the named file, the user's own or the working directory's, or the default, and its value; a "
        + "secret only as set or not"
    )
  )

/** `xrio config schema`: the JSON Schema of `xrio.yaml`, for an editor to check the file with. */
const schema = Command.make("schema", {}, () => writeOutput(JSON.stringify(fileJsonSchema(), null, 2))).pipe(
  Command.withDescription("Write the JSON Schema of xrio.yaml, the config file, to standard output")
)

/** `xrio config`: what the settings are, and what the config file may hold. */
export const configCommand = Command.make("config").pipe(
  Command.withDescription("Show the settings in effect, or the JSON Schema of the config file, xrio.yaml"),
  Command.withSubcommands([show, schema])
)
