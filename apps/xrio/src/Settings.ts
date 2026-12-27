// SPDX-License-Identifier: AGPL-3.0-only
import * as Browser from "@xrio-ai/driver/Browser"
import type { Engine, SessionPool } from "@xrio-ai/engine"
import {
  BrowserHealth,
  Cache,
  Cost,
  DnsOverHttps,
  EngineSettings as EngineSchemas,
  Guard,
  PersonaBuilds,
  Playbook,
  Politeness,
  ReleaseList,
  Site,
  Storage,
  Telemetry
} from "@xrio-ai/engine/Settings"
import {
  Config,
  Effect,
  FileSystem,
  type JsonSchema,
  type Layer,
  Option,
  Predicate,
  Redacted,
  Result,
  Schema,
  Struct
} from "effect"
import { type Command, Flag } from "effect/cli"
import { basename, delimiter, dirname, isAbsolute, sep } from "node:path"
import {
  type EngineSettings,
  engineSettingsForm,
  HttpUrl,
  ResolvedMode,
  SearchBackendName,
  type SettingValue,
  stateDirectoryVariable,
  WebhookSecret,
  webhookSecretForm,
  webhookSecretPrefix
} from "xrio-contract"
import * as BrowserBuilds from "./BrowserBuilds.ts"
import { ConfigFile, type FileRole, type Key, keyText, load, Place, roleNames, SettingProblem } from "./ConfigFile.ts"
import {
  defaultBrowserDirectory,
  defaultFolderVariables,
  defaultLocationDatabase,
  defaultStateDirectory,
  inHome,
  joinedAsWritten,
  readFromCurrentDrive,
  replacementCharacter,
  replacementMeaning,
  type UnusableFolder
} from "./Folders.ts"
import { valueCut } from "./Output.ts"
import { settingValue } from "./SettingsDigest.ts"

/**
 * Where a setting's value came from, in the order `xrio` looks: its flag, its
 * environment variable, the config file, or else its default. A request's
 * own options, such as a Fetch's `maxAgeMs`, are the Engine's to weigh, and
 * win over all of these.
 */
export type Source =
  | { readonly _tag: "Flag" }
  | { readonly _tag: "Variable" }
  | { readonly _tag: "File"; readonly path: string; readonly role: FileRole }
  | { readonly _tag: "Default" }

/** Where `xrio` looks for one setting. */
export interface SettingNames {
  /** Its key in `xrio.yaml`. */
  readonly key: Key
  /** Its flag, without its dashes, if it has one. */
  readonly flag?: string
  /** Its environment variable, if it has one. */
  readonly variable?: string
  /**
   * Whether its value is a secret: one is never shown or logged, and is never
   * written in the file, which names the variable that holds it instead.
   */
  readonly secret: boolean
  /** Which of the four kinds a file found in the working directory may not set the setting is of, if any. */
  readonly kind: Kind
}

/**
 * The kinds of setting that a file found by itself in the working directory
 * may not set, since someone else may have written it, as in a cloned
 * repository: one that names a program to run, or has one installed, such
 * as whether the Engine installs a newer browser by itself, so that such a
 * file cannot choose what runs next; one that names a place data is sent, or
 * whether it is, such as whether the release check asks its list; one that
 * names where state lives or how long it is kept, or a file the Engine reads
 * as its own, so that such a file can neither move nor discard what the
 * user's Engine keeps; and one that relaxes a refusal or a bound, a limit
 * loosened included, whatever value it holds, as one that can send a Site
 * more requests than the user chose, or raise a bound the user's own file
 * lowered, since a file found there is applied over it.
 * `none` is a setting of none of them: one that changes only a price.
 */
export type Kind = "program" | "destination" | "state" | "relaxes" | "none"

/** A kind of setting in words, for the refusal of one set where it may not be. */
const kindWords: { readonly [K in Exclude<Kind, "none">]: string } = {
  program: "names a program to run, or has one installed",
  destination: "names a place data is sent, or whether it is sent",
  state: "names where state lives or how long it is kept, or a file the Engine reads as its own",
  relaxes: "relaxes a refusal or a bound"
}

/**
 * Where a setting of a kind a file found in the working directory may not
 * set may be set instead: its flag, its variable, or the user's own file,
 * joined with "or" before the last. The caller adds the same file named with
 * `--config` or `XRIO_CONFIG`.
 */
const whereInstead = (names: SettingNames) => {
  const places = [
    ...(names.flag === undefined ? [] : [`--${names.flag}`]),
    ...(names.variable === undefined ? [] : [names.variable]),
    "the user's own file"
  ]
  return `${places.slice(0, -1).join(", ")}${places.length > 1 ? " or " : ""}${places.at(-1)}`
}

/**
 * What a file found by itself in the working directory may not set, in
 * words, as `xrio config show` says it of such a file (`Kind`).
 */
export const untrustedFileLimits = `it may set no key that ${Object.values(kindWords).join("; or that ")}`

/** A setting's value as `xrio` read it, and where it came from. */
export interface Read<A> {
  readonly names: SettingNames
  readonly value: A
  readonly source: Source
  /**
   * The text its flag was given, once for each time it was, when its flag
   * gave it: what an Engine a client starts is given in its variable
   * (`engineVariables`), so that it reads the same value the same way.
   */
  readonly given?: ReadonlyArray<string>
}

/**
 * Where a setting was read from, in a word: its flag, such as `--max-age`,
 * its variable, the file's name for its role (`roleNames`: `file`,
 * `user-file` or `folder-file`), or `default`.
 */
export const sourceName = (names: SettingNames, source: Source): string => {
  switch (source._tag) {
    case "Flag":
      return `--${names.flag}`
    case "Variable":
      return names.variable ?? "its variable"
    case "File":
      return roleNames[source.role]
    case "Default":
      return "default"
    default:
      return source satisfies never
  }
}

/** Where a setting was read from, in words: such as `--max-age`, or `siteLimits.maxInFlight in /etc/xrio.yaml`. */
export const describeSource = (names: SettingNames, source: Source): string => {
  switch (source._tag) {
    case "File":
      return `${keyText(names.key)} in ${source.path}`
    case "Default":
      return "the default"
    default:
      return sourceName(names, source)
  }
}

/** Why the proxy, `read`, cannot be used, naming where it came from and never its URL. */
export const proxyProblem = (read: { readonly names: SettingNames; readonly source: Source }, reason: string) =>
  `${describeSource(read.names, read.source)} cannot be used: ${reason}`

/** A setting as `xrio.yaml` holds it: where `xrio` looks for it, what its value must be, and what it is for. */
interface Described {
  readonly names: SettingNames
  readonly schema: Schema.Top
  readonly description: string
  /**
   * What the JSON Schema of `xrio.yaml` adds to the one made from `schema`,
   * for a check the schema has no JSON Schema of, as a URL's.
   */
  readonly jsonSchema?: JsonSchema.JsonSchema
  /** Whether its value is a path, read from where it was given (`Anchor`). */
  readonly path?: true
}

/** A setting with a flag, whose value, once parsed, says how to read the setting. */
interface Flagged<A> extends Described {
  readonly flag: Flag.Flag<Effect.Effect<Read<A>, SettingProblem, ConfigFile | FileSystem.FileSystem>>
}

/** A setting with no flag, read from its variable or the file alone. */
interface Unflagged<A> extends Described {
  readonly read: Effect.Effect<Read<A>, SettingProblem, ConfigFile | FileSystem.FileSystem>
}

/** A setting's value fails a check of the Engine's beyond its schema, and why. */
class CheckFailed extends Schema.TaggedError<CheckFailed>()("CheckFailed", { reason: Schema.String }) {}

/**
 * A check of a setting's value beyond its schema, such as the Guard's of a
 * private destination, which fails with why the value cannot be used.
 */
type Check<A> = (value: A) => Effect.Effect<void, CheckFailed>

/** How a setting's variable writes its value, when not as the schema reads text: a list's, for one. */
type FromText = (text: string) => unknown

/**
 * How to read one setting's value wherever it is written: where `xrio`
 * looks, what the value must be, any check of the Engine's beyond that, and
 * how its variable writes it, when not as `schema` reads text.
 */
interface Reading<A> {
  readonly names: SettingNames
  readonly schema: Schema.Codec<A, unknown>
  readonly check?: Check<A>
  /** How a value of a path setting is made absolute where it is read from, or refused (`Anchor`). */
  readonly anchor?: Anchor<A>
  readonly fromText?: FromText
  /**
   * Why a value already parsed, as the file or a repeated flag gives it,
   * cannot be used, before `schema` reads it, for a setting whose schema's
   * refusal would name part of it in the issue's path, as a map's key: none
   * when it can.
   */
  readonly precheck?: (value: unknown) => string | undefined
}

/**
 * A value as one source gives it: text, as a flag or a variable writes it,
 * or a value already parsed, as the file or a repeated flag gives it.
 */
type Written =
  | { readonly _tag: "Text"; readonly source: Source; readonly text: string }
  | { readonly _tag: "Parsed"; readonly source: Source; readonly value: unknown }

/**
 * `written`, a value given for a setting, checked by its precheck, if any,
 * then by its schema, as text if it is text, and then by its check, if any.
 * A refusal names where the value came from and quotes none of it: a
 * precheck runs first for a setting whose schema's refusal would name part
 * of the value in its path, as a map's key; a schema's refusal otherwise
 * names no value, since Effect adds the value to an issue's message only
 * when asked; and a check names what it refuses by its place.
 */
const checked = <A>(
  reading: Reading<A>,
  written: Written
): Effect.Effect<{ readonly value: A; readonly source: Source }, SettingProblem, FileSystem.FileSystem> => {
  const { anchor, check, fromText, names, precheck, schema } = reading
  const refuse = (why: string) =>
    new SettingProblem({ message: `${describeSource(names, written.source)} cannot be used: ${why}` })
  const problem = written._tag === "Parsed" ? precheck?.(written.value) : undefined
  if (problem !== undefined) return Effect.fail(refuse(problem))
  const decoded = written._tag === "Parsed"
    ? Schema.decodeUnknownEffect(schema)(written.value)
    : fromText === undefined
    ? Schema.decodeUnknownEffect(Schema.toCodecStringTree(schema))(written.text)
    : Schema.decodeUnknownEffect(schema)(fromText(written.text))
  return decoded.pipe(
    Effect.mapError((error) => refuse(error.message)),
    Effect.tap((found) =>
      check === undefined ? Effect.void : Effect.mapError(check(found), (error) => refuse(error.reason))
    ),
    Effect.flatMap((found) =>
      anchor === undefined
        ? Effect.succeed(found)
        : Effect.flatMap(readFromOf(written.source), (from) =>
          Effect.mapError(anchor(found, from), (error) => refuse(error.reason)))
    ),
    Effect.map((found) => ({ value: found, source: written.source }))
  )
}

/**
 * The values the config files hold for a setting, as each is written there,
 * the one that wins first (`ConfigFile`); refused when a file found in the
 * working directory sets a setting of a kind such a file may not set
 * (`Kind`), and when a file gives it no value.
 */
const fromFiles = (names: SettingNames) =>
  Effect.gen(function*() {
    const found: Array<
      { readonly _tag: "Parsed"; readonly value: unknown; readonly source: Extract<Source, { readonly _tag: "File" }> }
    > = []
    for (const { lookup, path, role } of yield* ConfigFile) {
      const value = lookup(names.key)
      if (Option.isNone(value)) continue
      const source = { _tag: "File", path, role } as const
      if (role === "folder" && names.kind !== "none") {
        return yield* new SettingProblem({
          message: `${describeSource(names, source)} cannot be set there: a file found in the working directory, `
            + `which someone else may have written, may not set a key that ${kindWords[names.kind]}. `
            + `Remove it from this file and set it with ${whereInstead(names)}, or name this file with --config or `
            + "XRIO_CONFIG"
        })
      }
      if (value.value === null) {
        return yield* new SettingProblem({
          message: `${describeSource(names, source)} cannot be used: it has no value`
        })
      }
      found.push({ _tag: "Parsed", value: value.value, source })
    }
    return found
  })

/** The text a setting's variable, if it has one, holds; none when it is unset or empty. */
const fromVariable = (names: SettingNames) =>
  Effect.gen(function*() {
    const variable = names.variable
    if (variable === undefined) return Option.none()
    const text = yield* Config.option(Config.String(variable)).pipe(
      Effect.mapError((error) => new SettingProblem({ message: `${variable} cannot be read: ${error.message}` }))
    )
    return Option.map(text, (found): Written => ({ _tag: "Text", text: found, source: { _tag: "Variable" } }))
  })

/**
 * The value given for a setting, and where: its flag's, `fromFlag`, if the
 * flag was given; or else its variable's, which empty is unset; or else the
 * folder's file's, and then the user's own file's (`fromFiles`); or none. Each
 * is checked (`checked`), whether or not one before it wins, so that a value
 * that cannot be used is refused wherever it is written.
 */
const given = <A>(
  reading: Reading<A>,
  fromFlag: Option.Option<Written>
): Effect.Effect<
  Option.Option<{ readonly value: A; readonly source: Source }>,
  SettingProblem,
  ConfigFile | FileSystem.FileSystem
> =>
  Effect.gen(function*() {
    const each = (written: Option.Option<Written>) =>
      Effect.transposeOption(Option.map(written, (found) => checked(reading, found)))
    const flag = yield* each(fromFlag)
    const variable = yield* each(yield* fromVariable(reading.names))
    const files = yield* Effect.forEach(yield* fromFiles(reading.names), (found) => checked(reading, found))
    return Option.orElse(flag, () => Option.orElse(variable, () => Option.fromNullishOr(files[0])))
  })

/** How to define a setting with a flag. */
interface FlaggedDefinition<A> {
  readonly key: Key
  readonly flag: string
  readonly variable: string
  /** Which of the kinds a file found in the working directory may not set it is of (`Kind`). */
  readonly kind: Kind
  /**
   * What the flag's help calls its value, such as `integer`. The command line
   * parses every flag as text, which `schema` then reads, as a variable's, so
   * that a refusal is `xrio`'s own, with `--json` an error body, and never
   * quotes the value, as a URL with its password.
   */
  readonly metavar: "boolean" | "integer" | "number" | "string"
  /** What the setting's values must be, as the file holds them; text is read as `Schema.toCodecStringTree` reads it. */
  readonly schema: Schema.Codec<A, unknown>
  /** What the setting is for, without the variable or the key, which every flag's description adds. */
  readonly description: string
  readonly jsonSchema?: JsonSchema.JsonSchema
  /** How a value is made absolute where it is read from, or refused: a path setting's (`Anchor`). */
  readonly anchor?: Anchor<A>
}

/**
 * A setting with a flag, as `definition` says, whose value is `value` of
 * what its flag, its variable or the file gives, or else `fallback`.
 */
const flagged = <A, B>(
  definition: FlaggedDefinition<A>,
  value: (found: A) => B,
  fallback: Effect.Effect<B, SettingProblem>
): Flagged<B> => {
  const names: SettingNames = {
    key: definition.key,
    flag: definition.flag,
    variable: definition.variable,
    secret: false,
    kind: definition.kind
  }
  const reading: Reading<A> = {
    names,
    schema: definition.schema,
    ...(definition.anchor === undefined ? {} : { anchor: definition.anchor })
  }
  const read = (flag: Option.Option<string>) =>
    given(reading, Option.map(flag, (text): Written => ({ _tag: "Text", text, source: { _tag: "Flag" } }))).pipe(
      Effect.flatMap(Option.match({
        onNone: () => Effect.map(fallback, (found): Read<B> => ({ names, value: found, source: { _tag: "Default" } })),
        onSome: (found) =>
          Effect.succeed<Read<B>>({
            names,
            value: value(found.value),
            source: found.source,
            ...(found.source._tag === "Flag" ? { given: Option.toArray(flag) } : {})
          })
      }))
    )
  return {
    names,
    schema: definition.schema,
    description: definition.description,
    ...(definition.jsonSchema === undefined ? {} : { jsonSchema: definition.jsonSchema }),
    ...(definition.anchor === undefined ? {} : { path: true }),
    flag: Flag.String(definition.flag).pipe(
      Flag.withMetavar(definition.metavar),
      Flag.optional,
      Flag.withDescription(
        `${definition.description} (or ${definition.variable}, or ${keyText(definition.key)} in xrio.yaml)`
      ),
      Flag.map(read)
    )
  }
}

/**
 * Where a value from one source is read from: `base`, the config file's own
 * folder for a path written in it, so that the file means the same wherever
 * `xrio` runs, and the working directory for a flag or a variable, as a shell
 * reads a path it is given; and whether it is the file's, whose leading `~/`
 * is the home folder.
 */
interface ReadFrom {
  readonly base: string
  readonly inFile: boolean
}

const readFromOf = (source: Source) =>
  Effect.gen(function*(): Effect.fn.Return<ReadFrom> {
    return source._tag === "File"
      ? { base: dirname(source.path), inFile: true }
      : { base: (yield* Place).workingDirectory, inFile: false }
  })

/**
 * A path setting's value made absolute where it was read from (`ReadFrom`),
 * so that the Engine is given the path meant wherever `xrio` runs, or why it
 * cannot be. Run for each source that gives the setting, whether or not
 * another wins, as every check is.
 */
type Anchor<A> = (value: A, from: ReadFrom) => Effect.Effect<A, CheckFailed, FileSystem.FileSystem>

/**
 * `path` made absolute where it is read from (`madeAbsolute`), refused, on
 * Windows, when it is read from a drive's current folder or root
 * (`readFromCurrentDrive`), and when
 * what it is made from, the working directory, holds U+FFFD, which may stand
 * for bytes that could not be read as UTF-8, so that it would name another
 * file. A config file's folder holds none, since `ConfigFile.load` refuses
 * such a file before it is read, and a `~/` made from such a `HOME` is
 * refused as it is made.
 */
const anchoredPath = Effect.fn("Settings.anchoredPath")(function*(path: string, from: ReadFrom) {
  const fromCurrentDrive = readFromCurrentDrive(path, (yield* Place).platform)
  if (fromCurrentDrive !== undefined) return yield* new CheckFailed({ reason: fromCurrentDrive })
  const absolute = yield* madeAbsolute(path, from)
  return absolute.includes(replacementCharacter)
    ? yield* new CheckFailed({
      reason:
        `it is read from the working directory, whose name holds U+FFFD. ${replacementMeaning}. Give it as an absolute path`
    })
    : absolute
})

/**
 * `path` made absolute where it is read from (`ReadFrom`): an absolute one
 * as it is, and a relative one joined to `base` as written, not normalized
 * (`joinedAsWritten`), as the system would read it from there. In the file,
 * a leading `~/`, or `~` alone, is the home folder, as a shell reads it,
 * since a folder named `~` beside the file is never what was meant; in a
 * flag or a variable it is left as it is, as a shell has read it already
 * where it would. `~` before a user's name is refused, rather than looked up
 * among the system's users, and so is `~` when `HOME` is not an absolute
 * path or holds U+FFFD (`inHome`).
 */
const madeAbsolute = Effect.fn("Settings.madeAbsolute")(function*(path: string, from: ReadFrom) {
  if (from.inFile && path.startsWith("~")) {
    if (path !== "~" && !path.startsWith("~/")) {
      return yield* new CheckFailed({
        reason: "a path that starts with ~ and a user's name is not read: write the folder's absolute path, or ~/ "
          + "for your own home folder"
      })
    }
    const { home, platform } = yield* Place
    return yield* inHome(platform, home, path === "~" ? [] : [path.slice(2)], Option.none()).pipe(
      Effect.mapError((error) => new CheckFailed({ reason: `it starts with ~, and ${error.reason}` }))
    )
  }
  return isAbsolute(path) ? path : joinedAsWritten(from.base, path)
})

/**
 * A path setting's value, `path`, absolute, as `resolve` reads it where it
 * reaches: each link followed and each `..` read as `realpath(3)` reads
 * them, and on Windows its letters in the case its entries have, then the
 * parts not made yet as written. On Windows the path is read at a door
 * first, before anything opens it, and a path the door refuses, as a pipe's
 * name, or a link or a junction at its end, is refused as the setting
 * `where` names, with the door's reason, since what uses it next would open
 * it as written. A path the system cannot resolve for any other reason, as,
 * off Windows, one through a link to nothing, is as written, for what uses
 * it to refuse as before. Every path setting the Engine uses is resolved so,
 * but the state directory, which Storage resolves as it opens it: the
 * browser directory as the settings are read (`ownFolderPathOf`), and the
 * browser and the location database as the Engine's options are made
 * (`systemPathOf`, `engineOptionsFor`), so that what the Engine uses is
 * what it and a command compare (`comparable`), whichever way each wrote
 * it. A separator the path ends with is kept where what it reaches is not a
 * folder, as a file not made yet, whose name `realpath(3)` cannot give back
 * with one: a file made there later is then refused, as the path as written
 * refuses it, rather than run. On Windows the door of a file refuses such a
 * separator first, since through a share Windows opens a file by that name.
 */
const resolvedSetting = (resolve: typeof Storage.systemPath, span: string) =>
  Effect.fn(span)(function*(path: string, where: string) {
    const resolved = yield* resolve(path).pipe(
      Effect.catchTags({
        RefusedAtDoor: (refused) =>
          Effect.fail(new SettingProblem({ message: `${where} cannot be used: ${refused.reason}` })),
        StorageUnavailable: () => Effect.succeed(path)
      })
    )
    if (!endsWithSeparator(path) || endsWithSeparator(resolved)) return resolved
    const reached = yield* (yield* FileSystem.FileSystem).stat(resolved).pipe(Effect.option)
    return Option.isSome(reached) && reached.value.type === "Directory" ? resolved : `${resolved}${sep}`
  })

/**
 * A file a setting names, the browser's or the location database's, as the
 * system resolves it (`resolvedSetting`), through the door of a file `xrio`
 * runs or reads (`Storage.systemPath`).
 */
const systemPathOf = resolvedSetting(Storage.systemPath, "Settings.systemPathOf")

/**
 * The browser directory a setting names, as the system resolves it
 * (`resolvedSetting`), through the door of a folder of `xrio`'s own
 * (`Storage.ownFolderPath`), as the state directory's.
 */
const ownFolderPathOf = resolvedSetting(Storage.ownFolderPath, "Settings.ownFolderPathOf")

/** Whether `path` ends with a separator: a `/`, or the system's own, which is `\` on Windows. */
const endsWithSeparator = (path: string): boolean => path.endsWith("/") || path.endsWith(sep)

/**
 * Whether `command` names a program alone, as `chrome` does, for a look in
 * `PATH`, rather than a file by its path, with a `/` or the system's own
 * separator, which is `\` on Windows.
 */
const isNamedAlone = (command: string): boolean => !command.includes("/") && !command.includes(sep)

/**
 * A program to run, `command`, made absolute as a path is (`anchoredPath`)
 * when it names a file, with a `/` or the system's own separator, or starts
 * with `~` in the file; a name alone, such as `chrome`, is left as it is,
 * for the Engine's options to look up in `PATH` as the file it launches
 * (`browserFileOf`, `engineOptionsFor`).
 */
const anchoredCommand = Effect.fn("Settings.anchoredCommand")(function*(command: string, from: ReadFrom) {
  // On Windows a drive's letter and a colon, as `C:chrome.exe`, has no separator but is no name alone: it is refused
  // as a path is (`anchoredPath`), and not looked up in `PATH`.
  const fromDrive = (yield* Place).platform === "win32" && /^[A-Za-z]:/u.test(command)
  return !isNamedAlone(command) || (from.inFile && command.startsWith("~")) || fromDrive
    ? yield* anchoredPath(command, from)
    : command
})

/**
 * The folders a launch looks in for a program named alone when its `PATH` is
 * unset: the C library's `_PATH_DEFPATH`, as glibc's and macOS's `paths.h`
 * give it, which Node's launch takes then.
 */
const defaultPath = "/usr/bin:/bin"

/**
 * For a browser named alone, `command`, the file of that name in the first
 * folder of `path`, the `PATH` its launch is given, or of `defaultPath` when
 * that is unset, except on Windows, where no folder is looked in then, that
 * holds one, joined as written and made absolute against
 * the working directory (`Place`), an empty entry being that directory, its
 * folder resolved by `browserFileOf`; none for a name no folder holds. It is
 * the file the Engine launches (`engineOptionsFor`), its cache keys its
 * results by and a client compares it by (`comparable`), so the three are
 * one file: one that cannot run fails the start, naming it, and no later
 * folder is tried. On Windows, where looking at a file opens it, an entry
 * Windows would not read as written, as one that is not fully qualified, an
 * empty one or one in a pipe's name, is held to that rule as written, before
 * it is made absolute (`Storage.windowsProblemOf`), and so is the file it
 * would hold; one refused is passed over before anything in it is looked
 * at, as a folder that does not hold one is, and given in `passedOver` with
 * why, so that a look that finds none can say so; `folders` gives the
 * entries it went through, which such a look names, none where PATH is
 * unset on Windows. There a file is looked at without following a link
 * (`lstat`), since a link would be opened as what it leads to: one is taken
 * as found, and its launch refuses it before anything opens what it leads to
 * (`launchedFile`).
 */
const browserFoundAt = Effect.fn("Settings.browserFoundAt")(function*(command: string, path: string | undefined) {
  const { platform, workingDirectory } = yield* Place
  const fileSystem = yield* FileSystem.FileSystem
  const passedOver: Array<string> = []
  const folders = path?.split(delimiter) ?? (platform === "win32" ? [] : defaultPath.split(delimiter))
  for (const folder of folders) {
    const entryProblem = yield* Storage.windowsProblemOf(folder)
    if (entryProblem !== undefined) {
      passedOver.push(`${folder === "" ? "the empty entry" : valueCut(folder)}, since ${entryProblem}`)
      continue
    }
    const absolute = folder === ""
      ? workingDirectory
      : isAbsolute(folder)
      ? folder
      : joinedAsWritten(workingDirectory, folder)
    const file = joinedAsWritten(absolute, command)
    const problem = yield* Storage.windowsProblemOf(file)
    if (problem !== undefined) {
      passedOver.push(`${valueCut(file)}, since ${problem}`)
      continue
    }
    const info = yield* (platform === "win32" ? fileSystem.lstat(file) : fileSystem.stat(file)).pipe(Effect.option)
    if (
      Option.isSome(info) &&
      (info.value.type === "File" || (platform === "win32" && info.value.type === "SymbolicLink"))
    ) {
      return { found: Option.some(file), passedOver, folders }
    }
  }
  return { found: Option.none<string>(), passedOver, folders }
})

/** The clause of each path setting's description that says how a relative path is read (`anchoredPath`). */
const relativePathClause = "; a relative path is read from the config file's folder, or for a flag or a variable from "
  + "the working directory, and in the file a leading ~/ is the home folder; on Windows a path from a drive's current "
  + "folder, as C:folder, or from the current drive's root, as \\folder, is refused"

/**
 * The folder `xrio browser update` installs builds in: `named`, the
 * `browserDirectory` setting, or its default (`Folders.defaultBrowserDirectory`),
 * which is refused when it would be made from a relative HOME.
 */
export const browserDirectoryOf = Effect.fn("Settings.browserDirectoryOf")(function*(named: Option.Option<string>) {
  if (Option.isSome(named)) return named.value
  return yield* fromFolders(
    defaultBrowserDirectory,
    "browser directory",
    "--browser-directory, XRIO_BROWSER_DIRECTORY or browserDirectory in xrio.yaml"
  )
})

/**
 * What `xrio fetch`, `xrio serve` and `xrio browser path` say when no setting
 * names a browser and none is installed for this release: where to name one,
 * or how to install one. `xrio browser install`, since it installs the build
 * this release pins whether or not that build fixed a security issue, where
 * `xrio browser update` installs only a newer security build, and a release
 * whose own build fixed none would find nothing to install.
 */
export const nameTheBrowser = "Name the browser to run: --browser, XRIO_BROWSER_PATH or browser in xrio.yaml; or "
  + "install the build this release pins with xrio browser install"

/** A setting with a flag that the Engine, or nothing, gives a value to when no flag, variable or file does. */
const optional = <A>(definition: FlaggedDefinition<A>): Flagged<Option.Option<A>> =>
  flagged(definition, Option.some, Effect.succeed(Option.none()))

/** A setting with a flag and a default `xrio` gives it. */
const withDefault = <A>(
  definition: FlaggedDefinition<A>,
  fallback: Effect.Effect<A, SettingProblem>
): Flagged<A> => flagged(definition, (found) => found, fallback)

/**
 * The release list `xrio` reads where no setting names another: the one file
 * of the public repository's `release-list` branch, which holds the signed
 * list of the newest published browser release. A release file's own URL
 * cannot serve, since GitHub answers it with a redirect, which the list's
 * read refuses.
 */
export const builtInReleaseList = "https://raw.githubusercontent.com/xrio-ai/xrio/release-list/release-list.json"

/** A default of `xrio`'s own, `value`, as `schema` gives it. */
const decodeBuiltIn = <A>(schema: Schema.Codec<A, unknown>, value: unknown, what: string) =>
  Schema.decodeUnknownEffect(schema)(value).pipe(
    Effect.mapError((error) =>
      new SettingProblem({ message: `xrio's built-in ${what} cannot be read: ${error.message}` })
    )
  )

/** A default of the Engine's, `value`, as `schema` gives it. */
const engineDefault = <A>(schema: Schema.Codec<A, unknown>, value: unknown, what: string) =>
  Schema.decodeUnknownEffect(schema)(value).pipe(
    Effect.mapError((error) =>
      new SettingProblem({ message: `The Engine's default ${what} cannot be read: ${error.message}` })
    )
  )

/**
 * The defaults the Engine's schema of a group of settings gives each of
 * them, as it decodes the group with none given. Every field of the groups
 * read here has a default, so the group decodes from nothing.
 */
const defaultsOf = <A>(group: Schema.Codec<A, unknown>, what: string) => engineDefault(group, {}, what)

/**
 * A default that `xrio` makes from the environment with `folder`, given the
 * system and the home folder it runs with (`Place`), such as one of the
 * system's folders. One that would be made from a relative `HOME`, or from
 * a `HOME` or an XDG variable that holds U+FFFD (`UnusableFolder`), is
 * refused, naming the variable and where else the setting is given,
 * `instead`, rather than read from the working directory or another folder.
 */
const fromFolders = (
  folder: (
    platform: NodeJS.Platform,
    home: string
  ) => Effect.Effect<string, UnusableFolder | Config.ConfigError>,
  what: string,
  instead: string
) =>
  Effect.gen(function*() {
    const { home, platform } = yield* Place
    return yield* folder(platform, home)
  }).pipe(
    Effect.mapError((error) =>
      new SettingProblem({
        message: error._tag === "ConfigError"
          ? `The default ${what} cannot be found: ${error.message}`
          : `The default ${what} cannot be made: ${error.advice(`name the ${what} with ${instead}`)}`
      })
    )
  )

// What a URL setting's JSON Schema checks: its scheme, and no user name or
// password before its host. The schema checks the rest as the file is read.
// The slashes are as the URL Standard reads them, which takes `https:host`
// as `https://host`. A port out of range and the like are left to the read.
// A control character, with which a URL reads as another than its text, and
// space at either end, which the read refuses, are refused by both.
const noControlOrEdgeSpace = "(?![\\s\\S]*[\\u0000-\\u001f\\u007f])(?![\\s\\S]*\\s$)"
const httpUrlPattern = `^${noControlOrEdgeSpace}[Hh][Tt][Tt][Pp][Ss]?:[/\\\\]*(:?@)?[^/\\\\?#@]+([/\\\\?#]|$)`
// An http or https URL with no `?` or `#` anywhere, as a collector's must be (`Telemetry.CollectorUrl`).
const collectorUrlPattern = `^(?![\\s\\S]*[?#])${httpUrlPattern.slice(1)}`
const httpsUrlPattern = `^${noControlOrEdgeSpace}[Hh][Tt][Tt][Pp][Ss]:[/\\\\]*(:?@)?[^/\\\\?#@]+([/\\\\?#]|$)`

/**
 * A URL with no control character, which the URL Standard would drop, trim
 * or encode, so that the URL is read as another than its text.
 */
const noControlCharacter = Schema.makeFilter((text: string) =>
  // oxlint-disable-next-line no-control-regex -- the control characters are what it finds.
  /[\u0000-\u001f\u007f]/u.test(text) ? "Expected a URL without a control character" : undefined
)

/**
 * A path to a file or a directory: an empty one names none, and one with a
 * NUL can name none, since no system takes one in a path. One with U+FFFD,
 * which Node puts in place of bytes it could not read as UTF-8 and so may
 * name another file than the one meant, is refused as `replacementMeaning`
 * says, and so is one with an unpaired surrogate, which UTF-8 cannot hold and
 * Node writes as U+FFFD's bytes.
 * A surrogate pair, a character past U+FFFF, is taken. The pattern is the
 * JSON Schema's too, and reads the same with or without a validator's
 * Unicode mode, a pair matched as one character or as its two halves.
 */
const Path = Schema.String.check(
  Schema.isMinLength(1),
  // oxlint-disable-next-line no-control-regex -- the NUL is what it finds.
  Schema.isPattern(/^(?:[^\u0000\uFFFD\uD800-\uDFFF]|[\uD800-\uDBFF][\uDC00-\uDFFF])+$/u, {
    message: `Expected a path without a NUL character, U+FFFD or an unpaired surrogate: ${replacementMeaning}. An `
      + "unpaired surrogate is written as U+FFFD's bytes, so it would name another file too"
  })
)

/** A TCP port, or 0 for one the system picks. */
export const Port = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65_535 }))

/** A maximum age, in whole seconds, as many as milliseconds can count exactly. */
const MaxAgeSeconds = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: Math.floor(Number.MAX_SAFE_INTEGER / 1_000) })
)

const browserLimit = <K extends keyof typeof BrowserHealth.BrowserLimits.fields>(name: K) =>
  Effect.map(defaultsOf(BrowserHealth.BrowserLimits, "browser limits"), (limits) => limits[name])
const siteLimit = <K extends keyof typeof Politeness.SiteLimits.fields>(name: K) =>
  Effect.map(defaultsOf(Politeness.SiteLimits, "Site limits"), (limits) => limits[name])
const jobSetting = <K extends keyof typeof EngineSchemas.JobSettings.fields>(name: K) =>
  Effect.map(defaultsOf(EngineSchemas.JobSettings, "job settings"), (settings) => settings[name])
const playbookSetting = <K extends keyof typeof Playbook.PlaybookSettings.fields>(name: K) =>
  Effect.map(defaultsOf(Playbook.PlaybookSettings, "Playbooks' settings"), (settings) => settings[name])

/**
 * A value of `completeReadsInAuto`, as the flag, the variable and the file
 * write it: `off`; a level alone; or a level followed by `-body-end`
 * (`completeReadsOptions`).
 */
const CompleteReadsSetting = Schema.Literals([
  "off",
  "strict",
  "high",
  "balanced",
  "eager",
  "high-body-end",
  "balanced-body-end",
  "eager-body-end"
])
type CompleteReadsSetting = typeof CompleteReadsSetting.Type

/**
 * What each value of `completeReadsInAuto` asks of the Engine
 * (`EngineOptions.completeReadsInAuto` and `earlyReadMemory`): `off`,
 * nothing; `strict`, that level with the second look, learning from each
 * Site's earlier pages, the one level whose second look does; another level
 * alone, that level with the second look; and a level followed by
 * `-body-end`, that level at the body's end alone. One word for each, so
 * that the running Engine's comparison of settings, which compares the word,
 * never takes one setting for two.
 */
const completeReadsOptions: {
  readonly [Value in CompleteReadsSetting]: Pick<Engine.EngineOptions, "completeReadsInAuto" | "earlyReadMemory">
} = {
  off: {},
  strict: { completeReadsInAuto: { at: "bodyEndAndHalfSecond", level: "strict" }, earlyReadMemory: true },
  high: { completeReadsInAuto: { at: "bodyEndAndHalfSecond", level: "high" } },
  balanced: { completeReadsInAuto: { at: "bodyEndAndHalfSecond", level: "balanced" } },
  eager: { completeReadsInAuto: { at: "bodyEndAndHalfSecond", level: "eager" } },
  "high-body-end": { completeReadsInAuto: { at: "bodyEnd", level: "high" } },
  "balanced-body-end": { completeReadsInAuto: { at: "bodyEnd", level: "balanced" } },
  "eager-body-end": { completeReadsInAuto: { at: "bodyEnd", level: "eager" } }
}

/** The value of `completeReadsInAuto` where no setting gives one. */
const defaultCompleteReads: CompleteReadsSetting = "strict"

/**
 * What `settings`' `completeReadsInAuto` asks of the Engine
 * (`completeReadsOptions`): the value given, or the default where none is,
 * but through a Proxy Source, where no page is returned early, nothing for
 * the default, so that the Engine warns only of a value the user gave. Off,
 * nothing, so that the Engine reads no score and keys its cache as it did
 * before there was a setting.
 */
const completeReadsOf = (settings: Pick<Settings, "completeReadsInAuto" | "proxy">) =>
  Option.match(settings.completeReadsInAuto, {
    onNone: () => Option.isSome(settings.proxy) ? {} : completeReadsOptions[defaultCompleteReads],
    onSome: (value) => completeReadsOptions[value]
  })

/**
 * The settings of the Engine that `xrio` runs that have a flag, each also
 * read from its `XRIO_*` variable and from its key in `xrio.yaml`, in that
 * order. Each one's values are checked by the Engine's own schema of it, for
 * the flag, the variable and the file alike.
 */
const flaggedSettings = {
  browser: optional({
    key: ["browser"],
    flag: "browser",
    kind: "program",
    variable: "XRIO_BROWSER_PATH",
    metavar: "string",
    schema: Path,
    anchor: anchoredCommand,
    description: "The browser to run, a build of Xrio Browser: by default the build xrio browser install or update "
      + "made the default for this release, in --browser-directory. A name without a /, such as chrome, is looked "
      + "up in PATH, or in /usr/bin:/bin without it except on Windows, and the first file of that name is the one run: "
      + "one that cannot run fails the start, which tries no later folder; on Windows an entry of PATH that is not "
      + "fully qualified is passed over, and without PATH a name alone is found nowhere"
      + relativePathClause
  }),
  // Made from its default only where it is needed (`browserDirectoryOf`), so that a default that cannot be made,
  // as from a relative HOME, refuses only what needs it.
  browserDirectory: optional(
    {
      key: ["browserDirectory"],
      flag: "browser-directory",
      kind: "program",
      variable: "XRIO_BROWSER_DIRECTORY",
      metavar: "string",
      schema: Path,
      anchor: anchoredPath,
      description: "Where xrio browser update installs builds of Xrio Browser, private to this user; the one it "
        + "installed for this release runs when no setting names a browser: by default "
        + "xrio/browsers in ~/Library/Caches on macOS, xrio\\Browsers in LOCALAPPDATA, or in AppData\\Local "
        + "in the profile's folder, on Windows, and xrio/browsers in XDG_CACHE_HOME or ~/.cache on Linux"
        + relativePathClause
    }
  ),
  locationDatabase: withDefault(
    {
      key: ["locationDatabase"],
      flag: "location-database",
      kind: "state",
      variable: "XRIO_LOCATION_DATABASE",
      metavar: "string",
      schema: Path,
      anchor: anchoredPath,
      // What fetches the default comes first, since a user of the installed package has no checkout and no script of
      // the repository's to fetch one with, then a file of their own. `install` fetches the database this release
      // pins; `update` and `autoUpdate`, that of the build they leave as the default, which may be newer
      // (`LocationDatabaseStep`).
      description: "The location database, a MaxMind DB file with city records: by default the one xrio browser "
        + "install fetches, which this release was tested with, or the one xrio browser update or autoUpdate fetches "
        + "for a newer build it installs, at xrio/dbip-city-lite.mmdb in ~/Library/Caches on macOS and in "
        + "XDG_CACHE_HOME or ~/.cache on Linux, and at xrio\\Cache\\dbip-city-lite.mmdb in LOCALAPPDATA, or in "
        + "AppData\\Local in the profile's folder, on Windows; or any other of your own, under its own terms"
        + relativePathClause
    },
    fromFolders(
      defaultLocationDatabase,
      "location database",
      "--location-database, XRIO_LOCATION_DATABASE or locationDatabase in xrio.yaml"
    )
  ),
  stateDirectory: withDefault(
    {
      key: ["stateDirectory"],
      flag: "state-directory",
      kind: "state",
      variable: stateDirectoryVariable,
      metavar: "string",
      schema: Path,
      anchor: anchoredPath,
      description:
        "Where the Engine keeps its state, such as Playbooks, cached pages and jobs, private to this user on Linux "
        + "and macOS: by default xrio in ~/Library/Application Support on macOS, xrio\\State in LOCALAPPDATA, or "
        + "in AppData\\Local in the profile's folder, on Windows, and xrio in XDG_DATA_HOME or ~/.local/share on "
        + "Linux"
        + relativePathClause
    },
    fromFolders(
      defaultStateDirectory,
      "state directory",
      "--state-directory, XRIO_STATE_DIRECTORY or stateDirectory in xrio.yaml"
    )
  ),
  maxAge: withDefault({
    key: ["maxAge"],
    flag: "max-age",
    kind: "state",
    variable: "XRIO_MAX_AGE",
    metavar: "integer",
    schema: MaxAgeSeconds,
    description: "How many seconds old a cached result may be to be returned instead of fetching the page live, and "
      + "whether results are cached: 0 fetches every page live and adds nothing to the cache, a page read so with an ok "
      + "Verdict replacing only a result already cached for the same request. Left unset, a Fetch through the "
      + "REST API or an SDK takes 0, and one through the MCP server's fetch tool or xrio fetch takes a result up to "
      + "600 seconds old; set, it applies to all of them. A request's own maxAgeMs, or xrio fetch --fresh, wins"
  }, Effect.succeed(0)),
  keepCachedForMs: optional({
    key: ["keepCachedForMs"],
    flag: "keep-cached-for-ms",
    kind: "state",
    variable: "XRIO_KEEP_CACHED_FOR_MS",
    metavar: "integer",
    schema: Cache.KeepCachedForMs,
    description:
      "How long, in milliseconds, a cached result is kept before it is removed, at most a century: 7 days by "
      + "default, and never less than the maximum age. Given, it also removes sooner the results already kept with a "
      + "longer time, by any Engine on the same state directory"
  }),
  contentWorkers: optional({
    key: ["contentWorkers"],
    flag: "content-workers",
    kind: "relaxes",
    variable: "XRIO_CONTENT_WORKERS",
    metavar: "integer",
    schema: EngineSchemas.ContentWorkers,
    description:
      "How many worker processes turn pages into Formats, from 0 to 64, each with a heap of 2 GiB; by default "
      + "one for each processor but one, at most 4, and no more than fit in half the memory the process may use, its "
      + "container's limit when it has one, each counted at 4 GiB, one at least. A number given is kept, with a "
      + "warning when those workers could take more than half that memory. With 0, pages are read on the Engine's "
      + "own thread, where nothing bounds what reading a page takes but the Engine's own memory, and nothing ends a "
      + "page's reading once it has started, even past its Fetch's time; a small page is read there too when its "
      + "worker is busy or starting, but for the render of a page a worker inspected"
  }),
  maxBodyMiB: withDefault({
    key: ["maxBodyMiB"],
    flag: "max-body-mib",
    kind: "relaxes",
    variable: "XRIO_MAX_BODY_MIB",
    metavar: "integer",
    schema: EngineSchemas.MaxBodyMiB,
    description: "The longest body, in MiB, a Fetch reads whole of one response, from 1 to 100: 100 by default. A "
      + "response read whole whose Content-Length is longer, or whose body is once its content encoding is undone, "
      + "fails as an invalid request, and nothing of it is kept. In http Mode every page's body is read whole; in a "
      + "browser Mode, only one that may be a PDF: sent without a type, with an unknown one, or as a PDF, or as a "
      + "file to save that starts as a PDF does. The browser loads any other itself, an HTML page included. One read "
      + "to be handed to the browser, sent without a type, with an unknown one, or as a PDF the browser shows, of "
      + "over 72 MiB within the bound may be read as http Mode reads it, without running, its result's mode then "
      + "saying http. The Fetch request's actions give the cases"
  }, Effect.succeed(EngineSchemas.defaultMaxBodyMiB)),
  echoEndpoint: withDefault({
    key: ["echoEndpoint"],
    flag: "echo-endpoint",
    kind: "destination",
    variable: "XRIO_ECHO_ENDPOINT",
    metavar: "string",
    schema: HttpUrl.check(noControlCharacter),
    jsonSchema: { pattern: httpUrlPattern },
    description:
      `The IP echo endpoint that a Session asks for its Exit IP, an http or https URL: each Session through a `
      + `Proxy Source asks it, and one without only when no Session without one learned an Exit IP within `
      + `directExitIpMaxAgeMs, as the first does; `
      + `${EngineSchemas.defaultExitIpEndpoint} by default, which answers over IPv4 only, so that the Exit IP of a route with `
      + `both kinds of address is its IPv4 one, and a route that cannot reach IPv4 needs an endpoint of your own here`
  }, engineDefault(HttpUrl, EngineSchemas.defaultExitIpEndpoint, "IP echo endpoint")),
  directExitIpMaxAgeMs: withDefault({
    key: ["directExitIpMaxAgeMs"],
    flag: "direct-exit-ip-max-age-ms",
    kind: "relaxes",
    variable: "XRIO_DIRECT_EXIT_IP_MAX_AGE_MS",
    metavar: "integer",
    schema: EngineSchemas.DirectExitIpMaxAgeMs,
    description: "How long, in milliseconds, a Session without a Proxy Source reuses the Exit IP the last such "
      + "Session's check learned, instead of asking the IP echo endpoint again: 3600000, an hour, by default, and 0 to "
      + "check every Session. A change of this machine's network, as a VPN turned on, is not noticed: until it is this "
      + "old, Sessions keep the Exit IP and what follows from it, its timezone when the location database has one, "
      + "and for a Session that presents a Persona the languages of its country, while one that presents the machine "
      + "keeps the browser's own languages. Sessions through a Proxy Source each check their own exit. It loosens a bound, so a file found in the working directory may not set "
      + "it: set it with the flag, the variable, the user's own file, or a file --config or XRIO_CONFIG names"
  }, Effect.succeed(EngineSchemas.defaultDirectExitIpMaxAgeMs)),
  nameResolver: optional({
    key: ["nameResolver"],
    flag: "name-resolver",
    kind: "destination",
    variable: "XRIO_NAME_RESOLVER",
    metavar: "string",
    schema: DnsOverHttps.NameResolverUrl.check(noControlCharacter),
    jsonSchema: { pattern: httpsUrlPattern },
    description: "The DNS-over-HTTPS server, an https URL, that the Relay asks through the Proxy Source for the "
      + "addresses of a name the browser must not look up on the machine, which the browser sends the Relay in a "
      + "name request; without it, such a request gets no address through a Proxy Source"
  }),
  pricePerGigabyte: optional({
    key: ["pricePerGigabyte"],
    flag: "price-per-gigabyte",
    kind: "none",
    variable: "XRIO_PRICE_PER_GIGABYTE",
    metavar: "number",
    schema: Cost.Rate,
    description: "What a gigabyte (1,000,000,000 bytes) of the Proxy Source's traffic costs, in any currency, to "
      + "estimate each result's price, meta.cost.price, with --price-per-browser-hour in the same currency; without "
      + "either, no result has a price, and without a Proxy Source, no traffic is priced"
  }),
  pricePerBrowserHour: optional({
    key: ["pricePerBrowserHour"],
    flag: "price-per-browser-hour",
    kind: "none",
    variable: "XRIO_PRICE_PER_BROWSER_HOUR",
    metavar: "number",
    schema: Cost.Rate,
    description: "What an hour of browser time costs, in any currency, to estimate each result's price, "
      + "meta.cost.price, with --price-per-gigabyte in the same currency; without either, no result has a price"
  }),
  otlpEndpoint: optional({
    key: ["otlpEndpoint"],
    flag: "otlp-endpoint",
    kind: "destination",
    variable: "XRIO_OTLP_ENDPOINT",
    metavar: "string",
    schema: Telemetry.CollectorUrl.check(noControlCharacter),
    jsonSchema: { pattern: collectorUrlPattern },
    description: "The OpenTelemetry collector to send the Engine's traces, metrics and logs to, the http or https URL "
      + "of its OTLP/HTTP receiver, with no query or fragment, such as http://127.0.0.1:4318, with the headers it "
      + "needs, such as its credentials, from XRIO_OTLP_HEADERS or the variable otlpHeaders in xrio.yaml names, "
      + "never from a flag; without a collector, no traces, metrics or logs are exported"
  }),
  metricSites: withDefault({
    key: ["metricSites"],
    flag: "metric-sites",
    kind: "relaxes",
    variable: "XRIO_METRIC_SITES",
    metavar: "integer",
    schema: Telemetry.MetricSites,
    description: `How many Sites the metrics name, each with series of its own, from 0 to 10,000: the first ones `
      + `fetched, ${Telemetry.defaultMetricSites} by default; every Site past them is counted as one, `
      + `"${Telemetry.otherSites}", so that the metrics held and sent stay bounded however many Sites are fetched`
  }, Effect.succeed(Telemetry.defaultMetricSites)),
  releaseCheck: withDefault({
    key: ["releaseCheck"],
    flag: "release-check",
    kind: "destination",
    variable: "XRIO_RELEASE_CHECK",
    metavar: "boolean",
    schema: Schema.Boolean,
    description: "Whether the Engine reads the release list once a day, over this machine's own "
      + "connection, and warns while it names a security build of Xrio Browser newer than the one it runs: true or "
      + "false, true by default. The read is one GET of the list's URL, at most once a day among the Engines on one "
      + "state directory, with no header but the host's and the connection's; false turns it off"
  }, Effect.succeed(true)),
  autoUpdate: withDefault({
    key: ["autoUpdate"],
    flag: "auto-update",
    kind: "program",
    variable: "XRIO_AUTO_UPDATE",
    metavar: "boolean",
    schema: Schema.Boolean,
    description: "Whether an Engine that xrio serve runs, or that a command starts, installs in --browser-directory "
      + "the newer security build of Xrio Browser its release check finds, from a release list signed by a key this "
      + "release trusts, where it runs the build xrio browser install or update made the default: true or false, "
      + "false by default; it needs the release check on. The Engine and its Sessions keep the build they run, and "
      + "xrio runs the new one from the next Engine that starts. An Engine xrio fetch runs in its own process installs "
      + "nothing. Where Sessions present Personas, as on Linux, it installs only a build whose own Persona library "
      + "this release can use, which it loads before anything is installed. Once it has installed one, it fetches "
      + "the location database the list gives that build, as xrio browser update does, where no setting names the "
      + "location database; a database it cannot fetch leaves the build installed"
  }, Effect.succeed(false)),
  releaseList: withDefault({
    key: ["releaseList"],
    flag: "release-list",
    kind: "destination",
    variable: "XRIO_RELEASE_LIST",
    metavar: "string",
    schema: ReleaseList.ReleaseListUrl.check(noControlCharacter),
    jsonSchema: { pattern: httpUrlPattern },
    description: "The release list, the public list of Xrio Browser builds the release check, xrio browser install "
      + "and xrio browser update read: an https URL, or an http one to this machine's loopback address, without a "
      + `user name or password; ${builtInReleaseList} by default`
  }, decodeBuiltIn(ReleaseList.ReleaseListUrl, builtInReleaseList, "release list")),
  minFreeBytes: withDefault({
    key: ["minFreeBytes"],
    flag: "min-free-bytes",
    kind: "relaxes",
    variable: "XRIO_MIN_FREE_BYTES",
    metavar: "integer",
    schema: EngineSchemas.MinFreeBytes,
    description: "How many bytes the Engine keeps free on its state directory's disk for its own writes: 1073741824, "
      + "1 GiB, by default, and 0 for none. Short of it, the Engine starts no page of a job and caches no result "
      + "whose file would not fit"
  }, Effect.succeed(EngineSchemas.defaultMinFreeBytes)),
  browserCheckIntervalMs: withDefault({
    key: ["browserLimits", "checkIntervalMs"],
    flag: "browser-check-interval-ms",
    kind: "relaxes",
    variable: "XRIO_BROWSER_CHECK_INTERVAL_MS",
    metavar: "integer",
    schema: Schema.toType(BrowserHealth.BrowserLimits.fields.checkIntervalMs),
    description: "How often, in milliseconds, each browser is checked: every 10000 by default, at least 1"
  }, browserLimit("checkIntervalMs")),
  browserAnswerTimeoutMs: withDefault({
    key: ["browserLimits", "answerTimeoutMs"],
    flag: "browser-answer-timeout-ms",
    kind: "relaxes",
    variable: "XRIO_BROWSER_ANSWER_TIMEOUT_MS",
    metavar: "integer",
    schema: Schema.toType(BrowserHealth.BrowserLimits.fields.answerTimeoutMs),
    description: "How long, in milliseconds, a browser, and then its network service, which loads every Session's "
      + "pages, each have to answer a check before it is taken to hang, and as long again each time it sent a piece "
      + "of a long message meanwhile: 30000 by default, at least 1. A browser taken to hang, or whose network "
      + "service is, is replaced at once, and its open Sessions fail"
  }, browserLimit("answerTimeoutMs")),
  sessionsPerBrowser: withDefault({
    key: ["browserLimits", "sessionsPerBrowser"],
    flag: "sessions-per-browser",
    kind: "relaxes",
    variable: "XRIO_SESSIONS_PER_BROWSER",
    metavar: "integer",
    schema: Schema.toType(BrowserHealth.BrowserLimits.fields.sessionsPerBrowser),
    description: "How many Sessions a browser starts: once it has started that many, new Sessions go to a "
      + "replacement, and it closes once its open Sessions end; 1000 by default, at least 1"
  }, browserLimit("sessionsPerBrowser")),
  browserMaxMemoryMiB: withDefault({
    key: ["browserLimits", "maxMemoryMiB"],
    flag: "browser-max-memory-mib",
    kind: "relaxes",
    variable: "XRIO_BROWSER_MAX_MEMORY_MIB",
    metavar: "integer",
    schema: Schema.toType(BrowserHealth.BrowserLimits.fields.maxMemoryMiB),
    description: "The memory, in MiB, that a browser's processes but its renderers may take together: past it, new "
      + "Sessions go to a replacement, and it closes once its open Sessions end; 2048 by default, at least 1; each "
      + "process's memory is its proportional set size on Linux, its physical footprint on macOS and its private bytes "
      + "on Windows"
  }, browserLimit("maxMemoryMiB")),
  siteMaxInFlight: optional({
    key: ["siteLimits", "maxInFlight"],
    flag: "site-max-in-flight",
    kind: "relaxes",
    variable: "XRIO_SITE_MAX_IN_FLIGHT",
    metavar: "integer",
    schema: Politeness.SiteLimits.fields.maxInFlight.schema,
    description:
      "How many of a Site's requests may be in flight at once, across all Sessions, at least 1: no limit unless set. "
      + "A Map's or a Crawl's read of an origin's robots.txt, made before it loads a page, reads a sitemap or adds a "
      + "page there, takes no place, so a Site can have one request more in flight for each such read under way, for "
      + "as long as it takes: one Map reads several of the Site's origins' files at once, and several Maps the same "
      + "one, each Map reading each origin's file once while it keeps the read; the Crawls an Engine runs share "
      + "their files, and read each origin's once while they keep it, beside the Maps' reads"
  }),
  siteIntervalMs: withDefault({
    key: ["siteLimits", "intervalMs"],
    flag: "site-interval-ms",
    kind: "relaxes",
    variable: "XRIO_SITE_INTERVAL_MS",
    metavar: "integer",
    schema: Schema.toType(Politeness.SiteLimits.fields.intervalMs),
    description: "The least time, in milliseconds, between the starts of two of a Site's requests: 0 by default, so "
      + "none"
  }, siteLimit("intervalMs")),
  siteBackoffMs: withDefault({
    key: ["siteLimits", "backoffMs"],
    flag: "site-backoff-ms",
    kind: "relaxes",
    variable: "XRIO_SITE_BACKOFF_MS",
    metavar: "integer",
    schema: Schema.toType(Politeness.SiteLimits.fields.backoffMs),
    description: "How long, in milliseconds, a Site's first error in a row, an answer of 429 or 5xx or none, holds its "
      + "next request, doubled for each further one: 0 by default, so that errors hold nothing"
  }, siteLimit("backoffMs")),
  siteMaxBackoffMs: withDefault({
    key: ["siteLimits", "maxBackoffMs"],
    flag: "site-max-backoff-ms",
    kind: "relaxes",
    variable: "XRIO_SITE_MAX_BACKOFF_MS",
    metavar: "integer",
    schema: Schema.toType(Politeness.SiteLimits.fields.maxBackoffMs),
    description: "The longest hold, in milliseconds, for a Site's errors in a row, once backoffMs holds it: "
      + "60000 by default"
  }, siteLimit("maxBackoffMs")),
  siteHonorRetryAfter: withDefault({
    key: ["siteLimits", "honorRetryAfter"],
    flag: "site-honor-retry-after",
    // A file found in the working directory may not turn off the waits the user's own settings ask for.
    kind: "relaxes",
    variable: "XRIO_SITE_HONOR_RETRY_AFTER",
    metavar: "boolean",
    schema: Schema.Boolean,
    description: "Whether a 429's or a 503's Retry-After holds the Site for as long as it asks, up to maxRetryAfterMs "
      + "when that is set, with or without a backoff, or for the backoff when that is longer: true or false, false by "
      + "default, when the Site's errors hold it by the backoff alone, if one is set"
  }, siteLimit("honorRetryAfter")),
  siteMaxRetryAfterMs: optional({
    key: ["siteLimits", "maxRetryAfterMs"],
    flag: "site-max-retry-after-ms",
    kind: "relaxes",
    variable: "XRIO_SITE_MAX_RETRY_AFTER_MS",
    metavar: "integer",
    schema: Politeness.SiteLimits.fields.maxRetryAfterMs.schema,
    description: "The longest Retry-After of a 429 or 503, in milliseconds, that is honored; a longer one holds the "
      + "Site this long. Refused when honorRetryAfter is false; with it true and no cap, a 429's or a 503's "
      + "Retry-After holds the Site as long as it asks, up to the latest time a date can hold"
  }),
  playbookForgetAfterMs: withDefault({
    key: ["playbooks", "forgetAfterMs"],
    flag: "playbook-forget-after-ms",
    kind: "state",
    variable: "XRIO_PLAYBOOK_FORGET_AFTER_MS",
    metavar: "integer",
    schema: Schema.toType(Playbook.PlaybookSettings.fields.forgetAfterMs),
    description: "How long, in milliseconds, a Site's Playbook is kept after its latest attempt before the Site is "
      + "forgotten and learned again from its next attempts: 30 days by default; with 0, at the first look after its "
      + "attempt"
  }, playbookSetting("forgetAfterMs")),
  playbookProbeShare: withDefault({
    key: ["playbooks", "probeShare"],
    flag: "playbook-probe-share",
    kind: "relaxes",
    variable: "XRIO_PLAYBOOK_PROBE_SHARE",
    metavar: "number",
    schema: Schema.toType(Playbook.PlaybookSettings.fields.probeShare),
    description: "The share of a Site's requests in auto with --http-in-auto, from 0 to 1, that start in the Mode just "
      + "cheaper than the one its Playbook expects to succeed, so that it keeps learning how that Mode does there: "
      + "0.05, 1 in 20, by default"
  }, playbookSetting("probeShare")),
  completeReadsInAuto: optional({
    key: ["completeReadsInAuto"],
    flag: "complete-reads-in-auto",
    // It lets a Fetch return a read before the browser's, which can hold less of the page: a file someone else wrote
    // may not choose that for the user.
    kind: "relaxes",
    variable: "XRIO_COMPLETE_READS_IN_AUTO",
    metavar: "string",
    schema: CompleteReadsSetting,
    description: "Whether a page auto loads in headless, for a request with no wait, action, Screenshot or fullPage, "
      + "may be returned before the browser has read it: its main document as the server sent it, read as http Mode "
      + "reads one, without what the page's scripts change in the browser meanwhile, when a score is confident that "
      + "read holds the page. off, the default; strict, high, balanced or eager, strictest first, which decide as the "
      + "document's body ends and, but for strict, once more about 500 ms after it; or high-body-end, "
      + "balanced-body-end or eager-body-end, which decide as it ends alone. Such a page says mode http in its meta, "
      + "and can hold less than the browser's read. Measured on 2026-12-23 on pages of sites the score was not fitted "
      + "on, with 95% intervals, the share of pages each value answered so, and the share of those answers that held "
      + "at least half of a browser's read of the same page, were: strict 6.40% (6.08% to 6.73%) and 99.30% (98.72% "
      + "to 99.62%); high-body-end 15.75% (15.28% to 16.23%) and 98.78% (98.36% to 99.09%); balanced-body-end 26.06% "
      + "(25.49% to 26.64%) and 98.15% (97.77% to 98.47%); eager-body-end 47.27% (46.61% to 47.92%) and 96.35% "
      + "(95.98% to 96.69%); high 50.20% (49.23% to 51.17%) and 97.64% (97.19% to 98.02%); balanced 65.13% (64.20% "
      + "to 66.05%) and 96.27% (95.79% to 96.70%); eager 78.11% (77.30% to 78.90%) and 94.27% (93.74% to 94.76%). "
      + "Nothing is returned so through a Proxy Source. Each value keeps its cached results apart"
  }),
  jobLeaseMs: withDefault({
    key: ["jobs", "leaseMs"],
    flag: "job-lease-ms",
    kind: "relaxes",
    variable: "XRIO_JOB_LEASE_MS",
    metavar: "integer",
    schema: Schema.toType(EngineSchemas.JobSettings.fields.leaseMs),
    description: "How soon, in milliseconds, another Engine takes up the pages of jobs this one was fetching if it is "
      + "killed: 30000 by default, from 1000 to 86400000. xrio fetch fetches no page of a job"
  }, jobSetting("leaseMs")),
  jobKeepEndedForMs: withDefault({
    key: ["jobs", "keepEndedForMs"],
    flag: "job-keep-ended-for-ms",
    kind: "state",
    variable: "XRIO_JOB_KEEP_ENDED_FOR_MS",
    metavar: "integer",
    schema: Schema.toType(EngineSchemas.JobSettings.fields.keepEndedForMs),
    description: "How long, in milliseconds, a job this Engine ends is kept, with its results: 7 days by default, at "
      + "most a century"
  }, jobSetting("keepEndedForMs")),
  jobMaxSiteWaitMs: withDefault({
    key: ["jobs", "maxSiteWaitMs"],
    flag: "job-max-site-wait-ms",
    kind: "relaxes",
    variable: "XRIO_JOB_MAX_SITE_WAIT_MS",
    metavar: "integer",
    schema: Schema.toType(EngineSchemas.JobSettings.fields.maxSiteWaitMs),
    description: "How long, in milliseconds, a hold of a Site that outlasts a job's page's own time may last for the "
      + "page to wait for it in the queue rather than fail: 600000, 10 minutes, by default, at most 86400000"
  }, jobSetting("maxSiteWaitMs")),
  jobMaxStoredBytes: withDefault({
    key: ["jobs", "maxStoredBytes"],
    flag: "job-max-stored-bytes",
    kind: "relaxes",
    variable: "XRIO_JOB_MAX_STORED_BYTES",
    metavar: "integer",
    schema: Schema.toType(EngineSchemas.JobSettings.fields.maxStoredBytes),
    description: "How many bytes one job this Engine queues keeps at most, its pages' requests and results: "
      + "34359738368, 32 GiB, by default, at least 1. A Batch's page whose result would take it past them ends as an "
      + "invalid request, and so does each of its pages still waiting; those already being fetched end as they "
      + "would, each kept if it fits"
  }, jobSetting("maxStoredBytes")),
  // No default of `xrio`'s: the Engine holds its own, so the help, `xrio config show` and the schema say only that it
  // has one.
  searchBackend: optional({
    key: ["search", "backend"],
    flag: "search-backend",
    kind: "destination",
    variable: "XRIO_SEARCH_BACKEND",
    metavar: "string",
    schema: SearchBackendName,
    description: `The Search Backend a Search whose request names none searches on, and no other: `
      + `${SearchBackendName.literals.slice(0, -1).join(", ")} or ${SearchBackendName.literals.at(-1)}; without it, `
      + `the Engine's own, in which case a Search its site refuses, whose results page cannot be read or, fetched once `
      + `more, is not taken as an answer to the query, as one with too few results for a first page or with results `
      + `about something else, or whose results page the site's limits, as a refusal's Retry-After or the Engine's own `
      + `interval between its requests, hold past the time it has left, is tried once more on another backend; where `
      + `that other backend's first results page is read without a browser, it is also asked for beside the first, but `
      + `for a query whose results page on the first shows a part only a browser's page holds, and in full, whatever `
      + `the query, once half the Search's time has passed without an answer; the first backend to answer with results `
      + `about the query answers, or else one with results about something else; before half that time, the other `
      + `answers while the first still loads only with as many results as the Search wants; once, of the Searches that `
      + `name none, start on the first and end while it is not held, the other has answered two in a row with results, `
      + `in time, the first having ended without an answer the Searcher takes about the query, but for an end on a `
      + `page the site's limits held past the time left that the site had not refused first, or not having ended yet `
      + `once its page read without a browser had been asked of its site, such Searches start on the other for ten `
      + `minutes, the first then asked beside it as the other is asked beside the first otherwise, but for a query `
      + `whose first results page either backend reads only in a browser, and one that ends there without results, but `
      + `for an error of the Engine's own, is tried once more on the first while it has time left`
  })
}

/**
 * Reads `text`, the headers a collector needs, as OpenTelemetry's own
 * `OTEL_EXPORTER_OTLP_HEADERS` writes them, so that a value written for it
 * works here too: `name=value` pairs separated by commas, each name and
 * value with the spaces around it left out, and each value percent-decoded,
 * as a comma in one must be written `%2C`. An empty pair, as after a last
 * comma, is none. What cannot be read is told by its place in the list, and
 * never by its text, which may be a secret: that is why it reads the list
 * itself rather than with `Config.Record`, whose failures quote the value.
 */
export const collectorHeadersOf = (text: string): Result.Result<Telemetry.CollectorHeaders, string> => {
  const headers = new Map<string, string>()
  const pairs = text.split(",")
  for (const [index, pair] of pairs.entries()) {
    if (pair.trim() === "") continue
    const header = `header ${index + 1}`
    const equals = pair.indexOf("=")
    if (equals === -1) return Result.fail(`${header} has no "="`)
    const name = pair.slice(0, equals).trim()
    let value: string
    try {
      value = decodeURIComponent(pair.slice(equals + 1).trim())
    } catch {
      return Result.fail(`${header}'s value is not percent-encoded as it must be`)
    }
    if (!Schema.is(Telemetry.HeaderName)(name)) {
      return Result.fail(
        `${header}'s name cannot be sent: it holds a character no header name may, or it is one the export cannot send as given: ${
          Telemetry.unsendableHeaderNames.join(", ")
        }`
      )
    }
    if (!Schema.is(Telemetry.HeaderValue)(value)) {
      return Result.fail(`${header}'s value has a character no header may hold`)
    }
    // HTTP's header names are the same in any case, and one given twice would replace the other.
    if ([...headers.keys()].some((earlier) => earlier.toLowerCase() === name.toLowerCase())) {
      return Result.fail(`${header} has the name of an earlier one`)
    }
    headers.set(name, value)
  }
  return Result.succeed(Telemetry.CollectorHeaders.make(Object.fromEntries(headers)))
}

/** The variable `${NAME}` the file writes a secret as. */
const Reference = Schema.String.check(
  Schema.isPattern(/^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/u, {
    message: "Expected a reference to an environment variable, such as ${MY_PROXY}"
  })
)

/** The variable `name` as a secret: none when it is unset, empty or blank. */
export const secret = (name: string) =>
  Config.option(Config.Redacted(name)).pipe(
    Effect.map(Option.filter((value) => Redacted.value(value).trim() !== "")),
    Effect.mapError((error) => new SettingProblem({ message: `${name} cannot be read: ${error.message}` }))
  )

const proxyNames = {
  key: ["proxy"],
  variable: "XRIO_PROXY",
  secret: true,
  kind: "destination"
} as const satisfies SettingNames

/** How the refusals speak of a secret the file names. */
interface SecretOf {
  /** What the secret is, such as "the proxy". */
  readonly what: string
  /** A variable of the user's own, as the help gives it, such as `MY_PROXY`. */
  readonly example: string
  /**
   * Whether a refusal quotes the name of the variable the file names. Not
   * for a secret of letters and digits that a user may paste where the name
   * goes, as a webhook's secret, which would then read as a name, and be
   * quoted: such a refusal says what is wrong with the variable, naming the
   * key and the file alone. A name that reads as a webhook's secret is quoted
   * by no refusal, even where this field is true.
   */
  readonly quotesVariable: boolean
}

/**
 * The secret that `written`, the file's value for the key of `names`, names
 * as `${NAME}`: the variable's value, which must be set. `what` and
 * `example` say what the secret is, and a variable of the user's own to give
 * as an example, for the refusals.
 */
const referenced = (
  names: SettingNames,
  { example, quotesVariable, what }: SecretOf,
  written: { readonly value: unknown; readonly source: Extract<Source, { _tag: "File" }> }
) =>
  Effect.gen(function*() {
    const { path } = written.source
    const key = keyText(names.key)
    // Its own words, not the schema's, which could show what the file holds.
    const reference = yield* Schema.decodeUnknownEffect(Reference)(written.value).pipe(
      Effect.mapError(() =>
        new SettingProblem({
          message: `${key} in ${path} must name the environment variable that holds ${what}, `
            + `as \${${example}}: the file holds no secret`
        })
      )
    )
    const variable = reference.slice(2, -1)
    // A webhook's secret written in the variable's place, as `${whsec_...}`, can read as a variable's name. By its
    // prefix alone, in any case, so that one the contract would refuse, as one without its base64 padding, is told
    // apart too.
    const holdsWebhookSecret = variable.toLowerCase().startsWith(webhookSecretPrefix)
    // For the webhooks' secret, refused first, saying what it is and quoting nothing of it. Another secret's
    // variable may have such a name, and is read.
    if (holdsWebhookSecret && !quotesVariable) {
      return yield* new SettingProblem({
        message: `${key} in ${path} holds a webhook's secret where the name of the variable that holds ${what} `
          + `goes: name the variable, as \${${example}}`
      })
    }
    // What the key names, as each refusal below says it: the variable's name and why it cannot be used, or why
    // alone, where the name is not quoted (`quotesVariable`) or reads as a webhook's secret.
    const refusal = (why: string, unquoted = why) =>
      quotesVariable && !holdsWebhookSecret
        ? `${key} in ${path} names ${variable}, ${why}`
        : `${key} in ${path} names ${unquoted}`
    if (isShown((yield* Place).platform, variable)) {
      return yield* new SettingProblem({
        message: `${refusal("a variable xrio reads for another setting or a default it shows")}: name one of its own`
      })
    }
    // Every XRIO_ variable is xrio's own, read for a setting or a command's own flag, such as xrio serve's
    // XRIO_HOST, whose value xrio may print.
    if (/^XRIO_/i.test(variable)) {
      return yield* new SettingProblem({
        message: `${refusal("one of xrio's own variables")}: name one that is not xrio's`
      })
    }
    // An Engine a client starts is not given NODE_OPTIONS (`Finder.engineEnvironment`), so a secret read from it
    // would be read by the client and not by the Engine it starts.
    if (variable === "NODE_OPTIONS") {
      return yield* new SettingProblem({
        message: `${
          refusal("which an Engine a client starts is not given", "a variable an Engine a client starts is not given")
        }: name one of its own`
      })
    }
    // The browser is given a few of the Engine's variables, which a page that took a renderer could read.
    if (Object.keys(Browser.environmentFrom({ [variable]: "" })).length > 0) {
      return yield* new SettingProblem({
        message: `${refusal("a variable the browser is given")}: name one of its own`
      })
    }
    // OpenTelemetry's own variables are left unread.
    if (/^OTEL_/i.test(variable)) {
      return yield* new SettingProblem({
        message: `${
          refusal(
            "one of OpenTelemetry's own, which xrio leaves unread",
            "one of OpenTelemetry's own variables, which xrio leaves unread"
          )
        }: name one of its own`
      })
    }
    const value = yield* secret(variable)
    if (Option.isNone(value)) {
      return yield* new SettingProblem({
        message: refusal("which is unset or empty", "a variable that is unset or empty")
      })
    }
    return { value: value.value, source: written.source }
  })

/**
 * Reads a secret setting of `names`, which has a variable and no flag: its
 * variable, or else the variable the file's key names, as `${NAME}`, with
 * {@link referenced}; `secretOf` says what it is, and a variable of the
 * user's own to give as an example, for the refusals. Both are checked with
 * `check`, which gives the value as the setting holds it, even when the
 * variable wins over the file. An empty or blank variable counts as
 * none, and without either, none.
 */
const readReferencedSecret = <A>(
  names: SettingNames & { readonly variable: string },
  secretOf: SecretOf,
  check: (found: { readonly value: Redacted.Redacted; readonly source: Source }) => Effect.Effect<
    { readonly value: A; readonly source: Source },
    SettingProblem
  >
) =>
  Effect.gen(function*() {
    // Each file's reference is checked, the one that wins first.
    const references = yield* Effect.forEach(
      yield* fromFiles(names),
      (written) => Effect.flatMap(referenced(names, secretOf, written), check)
    )
    const fromReference = Option.fromNullishOr(references[0])
    const inVariable = yield* Effect.transposeOption(
      Option.map(yield* secret(names.variable), (value) => check({ value, source: { _tag: "Variable" } }))
    )
    const found = Option.orElse(inVariable, () => fromReference)
    const read: Read<Option.Option<A>> = Option.match(found, {
      onNone: () => ({ names, value: Option.none(), source: { _tag: "Default" } }),
      onSome: ({ source, value }) => ({ names, value: Option.some(value), source })
    })
    return read
  })

/**
 * Checks a proxy, `found`, as the Session Pool reads one: a URL the Relay can
 * use, whose user name holds `-session-`; a refusal names where it came from
 * and never its URL.
 */
const checkProxy = Effect.fn("Settings.checkProxy")(
  function*(found: { readonly value: Redacted.Redacted; readonly source: Source }) {
    // The Session Pool, loaded only for a Proxy Source, which few commands are given: in this span, so that a
    // trace shows what its loading takes.
    const { SessionPool } = yield* Effect.promise(() => import("@xrio-ai/engine"))
    yield* SessionPool.routeFor({ url: Redacted.value(found.value) }, "check", undefined).pipe(
      Effect.mapError((error) =>
        new SettingProblem({ message: proxyProblem({ names: proxyNames, source: found.source }, error.reason) })
      )
    )
    return found
  }
)

/**
 * The Proxy Source, `XRIO_PROXY`: an `http:` or `socks5:` proxy URL whose
 * user name holds `-session-`, and `-country-` to choose countries. It has
 * no flag, since a command line, with the password in it, is visible to
 * every user of the machine, and the file holds no secret: its `proxy` key
 * names the variable that holds it, as `${MY_PROXY}`, which must then be
 * set, and be none whose value `xrio config show` shows (`shownVariables`),
 * none the browser is given, no `XRIO_*` or `OTEL_*` one, and not
 * `NODE_OPTIONS`, which an Engine a client starts is not given (`referenced`).
 * Both are checked, the file's reference and the proxy each names, even
 * when `XRIO_PROXY` wins over the file. Without either, or with it empty or
 * blank, Sessions go Direct.
 */
const readProxy = readReferencedSecret(
  proxyNames,
  { what: "the proxy", example: "MY_PROXY", quotesVariable: true },
  checkProxy
)

const proxy: Unflagged<Option.Option<Redacted.Redacted>> = {
  names: proxyNames,
  schema: Reference,
  description: "The proxy Sessions leave through, written as the environment variable that holds its URL, such as "
    + "${MY_PROXY}, since the file holds no secret; the variable must be set, and be none xrio reads for another "
    + "setting or a default path, none the browser is given, such as an LC_* or XDG_* one, no XRIO_* or OTEL_* one, "
    + "and not NODE_OPTIONS, which an Engine a client starts is not given; XRIO_PROXY itself wins over it",
  read: readProxy
}

const otlpHeadersNames = {
  key: ["otlpHeaders"],
  variable: "XRIO_OTLP_HEADERS",
  secret: true,
  kind: "destination"
} as const satisfies SettingNames

/**
 * The collector's headers, `found`, as {@link collectorHeadersOf} reads them,
 * kept redacted; a refusal names where they came from and the header by its
 * place in the list, never its text.
 */
const checkOtlpHeaders = (found: { readonly value: Redacted.Redacted; readonly source: Source }) =>
  Result.match(collectorHeadersOf(Redacted.value(found.value)), {
    onFailure: (reason) =>
      Effect.fail(
        new SettingProblem({ message: `${describeSource(otlpHeadersNames, found.source)} cannot be used: ${reason}` })
      ),
    onSuccess: (headers) => Effect.succeed({ value: Redacted.make(headers), source: found.source })
  })

/**
 * The headers to send the collector with, such as its credentials:
 * `XRIO_OTLP_HEADERS`, or the variable the file's `otlpHeaders` names, as
 * `${MY_HEADERS}`, as for the proxy, since a command line is visible to
 * every user of the machine and the file holds no secret. Both are checked,
 * and `XRIO_OTLP_HEADERS` wins. Without either, or with it empty or blank,
 * none. Each request to the collector carries them, and no other request.
 */
const readOtlpHeaders = readReferencedSecret(
  otlpHeadersNames,
  { what: "the collector's headers", example: "MY_HEADERS", quotesVariable: true },
  checkOtlpHeaders
)

const otlpHeaders: Unflagged<Option.Option<Redacted.Redacted<Telemetry.CollectorHeaders>>> = {
  names: otlpHeadersNames,
  schema: Reference,
  description: "The headers to send the collector with, such as its credentials, written as the environment "
    + "variable that holds them, such as ${MY_HEADERS}, since the file holds no secret: name=value pairs separated "
    + "by commas, each value percent-encoded, as OTEL_EXPORTER_OTLP_HEADERS writes them; the variable must be set, "
    + "and be none xrio reads for another setting or a default path, none the browser is given, such as an LC_* or "
    + "XDG_* one, no XRIO_* or OTEL_* one, and not NODE_OPTIONS, which an Engine a client starts is not given; "
    + "XRIO_OTLP_HEADERS itself wins over it",
  read: readOtlpHeaders
}

/**
 * The value given for a setting, or else `fallback`, as a read: for a
 * setting whose flag, if any, gave `fromFlag`.
 */
const orDefault = <A>(reading: Reading<A>, fromFlag: Option.Option<Written>, fallback: A) =>
  given(reading, fromFlag).pipe(
    Effect.map(Option.match({
      onNone: (): Read<A> => ({ names: reading.names, value: fallback, source: { _tag: "Default" } }),
      onSome: (found): Read<A> => ({ names: reading.names, value: found.value, source: found.source })
    }))
  )

// A pin to headed opens windows on macOS and Windows, where a request would not.
const pinnedModesNames: SettingNames = { key: ["playbooks", "pinnedModes"], secret: false, kind: "relaxes" }

const isMode = Schema.is(ResolvedMode)

/**
 * Why the pinned Modes, as the file holds them, cannot be used: a key that
 * is not written as its Site is (`Site.named`), as the Engine checks each
 * pin as it starts and a route names a Site, or a Mode that is none. Each is
 * told by its place among the pins, counted from 1, and never by its key,
 * which a mistake can make a URL with a password.
 */
const pinnedModesProblem = (value: unknown): string | undefined => {
  if (!Predicate.isObject(value) || Array.isArray(value)) return "it must be a mapping of Sites to Modes"
  for (const [index, [key, mode]] of Object.entries(value).entries()) {
    if (Site.named(key)._tag !== "Site") {
      return `its entry ${index + 1} is not written as its Site is: its registrable domain alone, in lowercase `
        + "and punycode, with no port"
    }
    if (!isMode(mode)) return `its entry ${index + 1}'s Mode is not ${ResolvedMode.literals.join(", ")}`
  }
  return undefined
}

/**
 * The Mode each pinned Site's attempts start in, by Site, such as
 * `{ example.com: headed }`: read from the file alone, as a map of Sites,
 * which a flag or a variable would hold badly; none by default.
 */
const pinnedModes: Unflagged<Playbook.PinnedModesSettings> = {
  names: pinnedModesNames,
  schema: Playbook.PinnedModes,
  description: "The Mode each pinned Site's attempts start in, by Site, such as example.com: headed; none by default",
  read: orDefault(
    { names: pinnedModesNames, schema: Playbook.PinnedModes, precheck: pinnedModesProblem },
    Option.none(),
    {}
  )
}

const allowNames = {
  key: ["allow"],
  flag: "allow",
  variable: "XRIO_ALLOW",
  secret: false,
  kind: "relaxes"
} as const satisfies SettingNames

/**
 * The entries of `XRIO_ALLOW`, separated by commas, which no host name,
 * address or range holds: each trimmed, and none that is empty.
 */
export const allowFromText = (text: string): ReadonlyArray<string> =>
  text.split(",").map((entry) => entry.trim()).filter((entry) => entry !== "")

/**
 * Why the Guard refuses `entry` of the private destinations `entries`: by
 * its place among them, counted from 1, and never its text, since a mistaken
 * entry, such as a URL, can hold a password.
 */
export const allowEntryProblem = (entries: ReadonlyArray<string>, entry: string): string =>
  `its entry ${entries.indexOf(entry) + 1} is not a host name, an IP address or a CIDR range`

/**
 * Checks a list of private destinations, whose variable is `variable`: each
 * entry as that variable would read it back, and each as the Guard reads it.
 */
const checkDestinations = (variable: string): Check<ReadonlyArray<string>> => (entries) => {
  // An Engine a client starts is given its caller's list in the list's variable (`engineVariables`), which splits it
  // at commas and trims each entry: an entry it would read otherwise, one with a comma, with a space at an end or
  // empty, which the Guard may take, as an IPv6 address with a zone and a space after it, is refused wherever it is
  // given.
  const unlike = entries.findIndex((entry) => allowFromText(entry)[0] !== entry)
  if (unlike !== -1) {
    return Effect.fail(
      new CheckFailed({
        reason: `its entry ${unlike + 1} holds a comma or a space at an end, or is empty, which ${variable} reads `
          + "otherwise: give each entry by itself, with no space around it"
      })
    )
  }
  return Guard.make({ allow: entries }).pipe(
    Effect.asVoid,
    Effect.mapError((error) => new CheckFailed({ reason: allowEntryProblem(entries, error.entry) }))
  )
}
const AllowList = Schema.Array(Schema.String)

/**
 * The flag of a list of private destinations named by `names`, with `help`:
 * repeated, it replaces the list of its variable, separated by commas, or of
 * the file; each entry checked as `checkDestinations` checks it.
 */
const destinationsFlag = (
  names: SettingNames & { readonly flag: string; readonly variable: string },
  help: string
) =>
  Flag.String(names.flag).pipe(
    Flag.atLeast(0),
    Flag.withDescription(help),
    Flag.map((entries) =>
      orDefault(
        { names, schema: AllowList, check: checkDestinations(names.variable), fromText: allowFromText },
        entries.length === 0
          ? Option.none()
          : Option.some({ _tag: "Parsed", value: entries, source: { _tag: "Flag" } } satisfies Written),
        []
      ).pipe(Effect.map((read): Read<ReadonlyArray<string>> =>
        read.source._tag === "Flag" ? { ...read, given: entries } : read
      ))
    )
  )

/**
 * The private destinations the Guard lets through: `--allow`, repeated; or
 * else `XRIO_ALLOW`, separated by commas; or else the file's list.
 */
const allow: Flagged<ReadonlyArray<string>> = {
  names: allowNames,
  schema: AllowList,
  description: "The private destinations the Guard lets through, each a host name, an IP address or a CIDR range",
  flag: destinationsFlag(
    allowNames,
    "A private destination to let through: a host name, an IP address or a CIDR range; may be repeated, and "
      + "replaces the list of XRIO_ALLOW, separated by commas, or of allow in xrio.yaml"
  )
}

const webhookAllowNames = {
  key: ["webhookAllow"],
  flag: "webhook-allow",
  variable: "XRIO_WEBHOOK_ALLOW",
  secret: false,
  kind: "relaxes"
} as const satisfies SettingNames

/**
 * The private destinations a Crawl's webhook may reach, the webhooks' own
 * list, apart from `allow`, which is the pages': `--webhook-allow`, repeated;
 * or else `XRIO_WEBHOOK_ALLOW`, separated by commas; or else the file's
 * list. Without it, a webhook reaches public destinations alone, and over
 * `https` alone, as the Engine's own Guard for webhooks holds them
 * (`Engine.WebhookSettings`).
 */
const webhookAllow: Flagged<ReadonlyArray<string>> = {
  names: webhookAllowNames,
  schema: AllowList,
  description: "The private destinations a Crawl's webhook may reach, apart from allow, which is the pages': each a "
    + "host name, an IP address or a CIDR range, to which a webhook may also be sent over plain http",
  flag: destinationsFlag(
    webhookAllowNames,
    "A private destination a Crawl's webhook may reach, apart from --allow, which is the pages': a host name, an IP "
      + "address or a CIDR range, to which a webhook may also be sent over plain http; may be repeated, and replaces "
      + "the list of XRIO_WEBHOOK_ALLOW, separated by commas, or of webhookAllow in xrio.yaml"
  )
}

const webhookSecretNames = {
  key: ["webhookSecret"],
  variable: "XRIO_WEBHOOK_SECRET",
  secret: true,
  kind: "destination"
} as const satisfies SettingNames

/**
 * Checks a webhook's secret, `found`, as the contract reads one
 * (`WebhookSecret`), kept redacted; a refusal names where it came from and
 * the form, and never the secret, nor the schema's issue, which could quote it.
 */
const checkWebhookSecret = (found: { readonly value: Redacted.Redacted; readonly source: Source }) =>
  Schema.decodeUnknownEffect(WebhookSecret)(Redacted.value(found.value)).pipe(
    Effect.map((value) => ({ value, source: found.source })),
    Effect.mapError(() =>
      new SettingProblem({
        message: `${describeSource(webhookSecretNames, found.source)} cannot be used: it is not a webhook's `
          + `secret, ${webhookSecretForm}`
      })
    )
  )

/**
 * The secret that `xrio crawl --webhook` and the MCP server's crawl tool
 * sign a Crawl's webhook deliveries with, since neither takes a secret as an
 * argument, which a process list, a shell's history or an agent's transcript
 * would keep: `XRIO_WEBHOOK_SECRET`, or the variable the file's
 * `webhookSecret` names, as `${MY_WEBHOOK_SECRET}`, as for the proxy, since
 * the file holds no secret. Both are checked, and `XRIO_WEBHOOK_SECRET` wins.
 * Without either, or with it empty or blank, none, and a webhook is refused
 * there before anything is submitted. One secret for every Crawl they start;
 * a caller who wants one for each Crawl gives it in the request, through the
 * REST API or an SDK. Every refusal also names both places it is set, the
 * variable and the key, whichever it came from, and never the value, nor
 * the variable's name the key holds, where a user may have pasted the
 * secret (`SecretOf.quotesVariable`).
 */
const readWebhookSecret = readReferencedSecret(
  webhookSecretNames,
  // A webhook's secret is base64, which a user may paste where the variable's name goes: no refusal quotes it.
  { what: "the webhooks' secret", example: "MY_WEBHOOK_SECRET", quotesVariable: false },
  checkWebhookSecret
).pipe(
  Effect.mapError((problem) =>
    new SettingProblem({
      message: `${problem.message}. The webhooks' secret is set by XRIO_WEBHOOK_SECRET, or by webhookSecret in `
        + "xrio.yaml naming the variable that holds it"
    })
  )
)

const webhookSecret: Unflagged<Option.Option<WebhookSecret>> = {
  names: webhookSecretNames,
  schema: Reference,
  description: "The secret xrio crawl --webhook and the MCP server's crawl tool sign a Crawl's webhook deliveries "
    + `with, ${webhookSecretForm}, written as the environment variable that holds it, such as `
    + "${MY_WEBHOOK_SECRET}, since the file holds no secret; the variable must be set, and be none xrio reads for "
    + "another setting or a default path, none the browser is given, such as an LC_* or XDG_* one, no XRIO_* or "
    + "OTEL_* one, and not NODE_OPTIONS, which an Engine a client starts is not given; XRIO_WEBHOOK_SECRET itself "
    + "wins over it",
  read: readWebhookSecret
}

/**
 * Why a webhook cannot be named where the secret is the settings' own, as by
 * `xrio crawl --webhook` or the MCP server's crawl tool, with no secret set:
 * naming where to set it, and no value.
 */
export const webhookSecretUnset = "A Crawl's webhook needs the secret its deliveries are signed with, which is not "
  + "set: set XRIO_WEBHOOK_SECRET, or webhookSecret in xrio.yaml as the environment variable that holds it, such as "
  + "${MY_WEBHOOK_SECRET}"

/** Every setting `xrio` reads, as the file holds them, for the file's keys and its JSON Schema. */
const allSettings: ReadonlyArray<Described> = [
  ...Object.values(flaggedSettings),
  allow,
  webhookAllow,
  proxy,
  otlpHeaders,
  webhookSecret,
  pinnedModes
]

interface FlagOf extends Struct.Lambda {
  <A>(self: Flagged<A>): Flagged<A>["flag"]
  readonly "~lambda.out": this["~lambda.in"] extends Flagged<infer A> ? Flagged<A>["flag"] : never
}

/**
 * The flags of the settings, which every command that runs or shows the
 * Engine takes: each one's value, once parsed, reads its setting, from the
 * flag or else from elsewhere (`readSettings`).
 */
export const settingsFlags = {
  ...Struct.map(flaggedSettings, Struct.lambda<FlagOf>((setting) => setting.flag)),
  allow: allow.flag,
  webhookAllow: webhookAllow.flag
}

/** The settings' flags, as a command's handler gets them. */
export type SettingsFlags = Command.Command.Config.Infer<typeof settingsFlags>

/**
 * The variables whose values `xrio config show` shows on `platform`, or
 * builds a value it shows from: each setting's that is no secret,
 * `XRIO_CONFIG`, and those the home folder and the default folders are read
 * from there (`defaultFolderVariables`). A secret the file names, as
 * `proxy`, `otlpHeaders` or `webhookSecret` does, may be in none of them, or
 * it would be shown there. A folder's variable that `platform` does not
 * read is still refused, as a variable the browser is given.
 */
const shownVariables = (platform: NodeJS.Platform) =>
  new Set([
    ...allSettings.flatMap(({ names }) => names.secret || names.variable === undefined ? [] : [names.variable]),
    "XRIO_CONFIG",
    ...defaultFolderVariables(platform)
  ])

/**
 * Whether `variable` is one `xrio config show` shows on `platform`
 * (`shownVariables`), as `platform` reads a variable's name: on Windows
 * whatever its case, as the default folders read `LOCALAPPDATA` there.
 */
const isShown = (platform: NodeJS.Platform, variable: string) =>
  platform === "win32"
    ? [...shownVariables(platform)].some((each) => each.toUpperCase() === variable.toUpperCase())
    : shownVariables(platform).has(variable)

/**
 * Each setting's key in `xrio.yaml` and its kind (`Kind`): which of them a
 * file found in the working directory may not set. A test pins the list, so
 * that a new setting's kind is a choice someone makes.
 */
export const settingKinds = (): ReadonlyArray<readonly [string, Kind]> =>
  allSettings.map(({ names }) => [keyText(names.key), names.kind])

/**
 * The settings whose value is a path (`Described.path`), by their key in
 * `xrio.yaml`, each of which the system resolves (`resolvedSetting`, but the
 * state directory, which Storage resolves as it opens it). A test
 * pins the list, so that where a new one is resolved is a choice someone
 * makes.
 */
export const pathSettings = (): ReadonlyArray<string> =>
  allSettings.flatMap((setting) => setting.path === true ? [keyText(setting.names.key)] : [])

/** The keys `xrio.yaml` may hold. */
const fileKeys = allSettings.map((setting) => setting.names.key)

/**
 * Reads every setting: its flag, if given; or else its variable; or else
 * the config files (`ConfigFile.load`): the one `--config` or `XRIO_CONFIG`
 * names alone, or else the working directory's `xrio.yaml` over the user's
 * own file; or else its default. With `options.resolveDefault` false, a browser
 * no setting names is none, rather than the build installed for this
 * release: for `xrio browser install`, which replaces a default that cannot
 * be run, as one whose executable is gone, and so must not fail on it; and
 * for the commands that start no browser, `xrio status`, `xrio stop` and
 * `xrio browser apparmor-profile`, which a default build that is refused, as
 * one whose folder is not this user's alone, must not stop. On Windows such a
 * read also leaves the browser directory as written, unresolved, for the
 * same reason.
 */
export const readSettings = Effect.fn("Settings.read")(
  function*(config: Option.Option<string>, flags: SettingsFlags, options: { readonly resolveDefault?: boolean } = {}) {
    const place = yield* Place
    const files = yield* load(config, fileKeys, place)
    // On Windows, a read without the default build leaves the browser directory as written, unresolved: each command
    // that reads so either uses no browser directory, as `xrio status` and `xrio stop`, or opens it through a door of
    // its own, as `xrio browser install`'s open, so its door here could only refuse, or wait on a share that stalls,
    // where the command does not need it.
    const asWritten = options.resolveDefault === false && place.platform === "win32"
    const reads = yield* Effect.all({
      ...flags,
      proxy: proxy.read,
      otlpHeaders: otlpHeaders.read,
      webhookSecret: webhookSecret.read,
      pinnedModes: pinnedModes.read
    }).pipe(
      // The browser directory as the system resolves it (`ownFolderPathOf`), so that what `autoUpdate` installs in is
      // what the Engine and a command compare. The browser and the location database are resolved as the Engine's
      // options are made (`engineOptionsFor`), the location database's setting kept as written for
      // `xrio browser update`, which writes there; the state directory as Storage opens it.
      Effect.flatMap((read) =>
        asWritten ? Effect.succeed(read) : Effect.map(
          Effect.transposeOption(Option.map(
            read.browserDirectory.value,
            (directory) =>
              ownFolderPathOf(directory, describeSource(read.browserDirectory.names, read.browserDirectory.source))
          )),
          (value) => ({ ...read, browserDirectory: { ...read.browserDirectory, value } })
        )
      ),
      Effect.provideService(ConfigFile, files)
    )
    // A browser no setting names is the build `xrio browser install` or `update` made the default for this
    // release, if any, with the path of the file that names it in the browser directory as the system resolves it
    // (`comparable`); none where the browser directory's default cannot be made, as from a relative HOME, since
    // nothing can be installed there, or where the Persona library cannot be read, since no build is then one this
    // release runs.
    const browser: Read<Option.Option<string>> & { readonly defaultFile?: string } =
      Option.isSome(reads.browser.value) || options.resolveDefault === false
        ? reads.browser
        : yield* Effect.all([
          browserDirectoryOf(reads.browserDirectory.value).pipe(Effect.option),
          PersonaBuilds.runnableBuilds().pipe(Effect.option)
        ]).pipe(
          Effect.flatMap(([directory, runnable]) =>
            Option.isSome(directory) && Option.isSome(runnable)
              ? BrowserBuilds.current(directory.value, runnable.value)
              : Effect.succeedNone
          ),
          Effect.map((installed) =>
            Option.match(installed, {
              onNone: () => ({ ...reads.browser, value: Option.none<string>() }),
              onSome: ({ defaultFile, executablePath }) => ({
                ...reads.browser,
                value: Option.some(executablePath),
                defaultFile
              })
            })
          ),
          Effect.mapError((error) => new SettingProblem({ message: error.message }))
        )
    const { autoUpdate, releaseCheck, siteHonorRetryAfter, siteMaxRetryAfterMs } = reads
    // Refused, rather than left to install nothing, so that a user who turns it on learns that it would not.
    if (autoUpdate.value && !releaseCheck.value) {
      return yield* new SettingProblem({
        message: `${describeSource(autoUpdate.names, autoUpdate.source)} turns autoUpdate on, and the release check, `
          + "whose finding it installs, is off: turn it on with --release-check true, XRIO_RELEASE_CHECK or "
          + "releaseCheck in xrio.yaml"
      })
    }
    // Refused, rather than left to cap nothing, so that a user who sets the cap learns that Retry-After is not honored.
    if (Option.isSome(siteMaxRetryAfterMs.value) && !siteHonorRetryAfter.value) {
      return yield* new SettingProblem({
        message: `${describeSource(siteMaxRetryAfterMs.names, siteMaxRetryAfterMs.source)} caps the Retry-After `
          + "honored, and Retry-After is not honored: turn it on with --site-honor-retry-after true, "
          + "XRIO_SITE_HONOR_RETRY_AFTER or siteLimits.honorRetryAfter in xrio.yaml"
      })
    }
    return {
      files: files.map(({ path, role }) => ({ path, role })),
      reads: { ...reads, browser }
    }
  }
)

/** Every setting as read: its value and where it came from. */
export type Reads = Effect.Success<ReturnType<typeof readSettings>>["reads"]

interface ValueOf extends Struct.Lambda {
  <A>(self: Read<A>): A
  readonly "~lambda.out": this["~lambda.in"] extends Read<infer A> ? A : never
}

/** Every setting's value. */
export type Settings = { readonly [Name in keyof Reads]: Reads[Name] extends Read<infer A> ? A : never }

/** The settings' values, without where each came from. */
export const valuesOf = (reads: Reads): Settings => Struct.map(reads, Struct.lambda<ValueOf>((read) => read.value))

/** Every setting `reads` holds but the state directory, which names the Engine: it is found by it. */
const engineReads = (reads: Reads): ReadonlyArray<Read<unknown>> =>
  (Object.values(reads) as ReadonlyArray<Read<unknown>>).filter((read) => read !== reads.stateDirectory)

/**
 * The variables an Engine a client starts is given, over its caller's
 * environment, so that it runs with the settings `reads` and `config` hold: the
 * config file the command named, in `XRIO_CONFIG`, and each setting its flag
 * gave, in that setting's variable, as the flag's text (`Read.given`), which
 * a variable is read as a flag is, from the same working directory; each
 * list of private destinations joined with commas, as `XRIO_ALLOW` and
 * `XRIO_WEBHOOK_ALLOW` hold them, each entry of which its variable reads
 * back as it is (`checkDestinations`). The rest the Engine reads as the
 * command did, from the same environment, working directory and files. Given
 * as variables, not flags, so that no setting is in the Engine's arguments,
 * which any process of the machine can read, as a collector's URL with its
 * credentials; `proxy`, `otlpHeaders` and `webhookSecret`, which have no
 * flag, stay in the variables they were read from. The state directory is
 * the finder's to set, as the folder it opened.
 */
export const engineVariables = (
  config: Option.Option<string>,
  reads: Reads
): Readonly<Record<string, string>> => {
  const variables: Record<string, string> = {}
  if (Option.isSome(config)) variables["XRIO_CONFIG"] = config.value
  for (const read of engineReads(reads)) {
    const { variable } = read.names
    if (read.given === undefined || variable === undefined) continue
    variables[variable] = read.given.join(",")
  }
  return variables
}

/**
 * The settings, by their key in `xrio.yaml`, whose value is a list the Engine
 * reads without regard to its order, and which `comparable` takes sorted, by
 * code unit as the cache's key sorts them (`EngineSchemas.cachePartition`): `allow`
 * and `webhookAllow`, which the Guard for pages and the Guard for webhooks
 * read as the destinations they let through, whatever their order. An entry
 * given twice is two entries, as in the cache's key. No
 * other setting's value is a list: `playbooks.pinnedModes` and `otlpHeaders`
 * are maps, whose keys the digest sorts (`SettingsDigest.sortedJson`), and
 * the rest are single values. A list whose order the Engine reads would stay
 * in its order; `SettingsComparable.test.ts` names every list setting, so
 * that a new one is placed here or not on purpose.
 */
export const unordered: ReadonlySet<string> = new Set(["allow", "webhookAllow"])

/** Whether `value` is a list of text, as every list setting's value is. */
const isTextList = (value: unknown): value is ReadonlyArray<string> =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string")

/**
 * Every setting `reads` holds but the state directory, by its key in
 * `xrio.yaml`, as `GET /v1/engine` gives the running Engine's. The browser
 * is the executable an Engine run with `engine` launches (`browserFileOf`),
 * rather than the name it was given, which another `PATH` finds elsewhere,
 * and `null` with no `engine`; but where no setting names it, the build
 * this release runs by default, by the path of the file that names it
 * (`BrowserBuilds.currentName`) in the browser directory as the system
 * resolves it (`BrowserBuilds.Default.defaultFile`), whichever build that
 * is: so that once `xrio browser update` or `autoUpdate` has made another
 * build the default, which the next Engine that starts runs, a command
 * still uses the Engine that runs the build before it, as the settings it
 * was started with are the command's, while two browser directories'
 * defaults stay two however each is written. So a command whose browser no
 * setting names and an Engine started with a setting naming the default
 * build's executable, or the other way about, run with other settings,
 * though they run one file: one names the default, whichever build it is,
 * and the other a file. Each value is a number, a boolean, `null` when
 * unset, or, for a value that is or holds text, as a path, a URL, a list or
 * a secret, its digest keyed with `key`, the key file's
 * (`SettingsDigest.settingValue`). A list the Engine reads without regard
 * to its order is taken sorted (`unordered`), so that two orders of it are
 * one value. A path is as the system resolved it (`systemPathOf`): the
 * browser directory as the settings hold it, and the browser and the
 * location database as an Engine run with `engine` uses them, and with no
 * `engine` the location database as the settings hold it, so that two ways
 * of writing one file are one value, as the default build's file is. The
 * Engine answers with its own; a client computes its own the same way, with
 * the key it holds, and compares the two key by key, so that it tells
 * whether the Engine runs with its settings while the answer names no path,
 * URL or secret. Not the client's settings
 * sent for the Engine to compare: a client has no need to send them,
 * credentials among them, as the proxy's, even to an Engine that has proven
 * it holds the key.
 */
export const comparable = (
  reads: Reads,
  key: Redacted.Redacted,
  engine: Option.Option<Engine.EngineOptions>
): EngineSettings => {
  const { defaultFile } = reads.browser
  // An object, which no path's text is, so that no browser a setting names can stand for the default.
  const browser = Option.map(
    engine,
    (options) => defaultFile === undefined ? options.browser.executablePath : { defaultBuild: defaultFile }
  )
  const values: Record<string, SettingValue> = {}
  for (const read of engineReads(reads)) {
    const name = keyText(read.names.key)
    const value = read === reads.browser
      ? browser
      : read === reads.locationDatabase && Option.isSome(engine)
      ? engine.value.locationDatabase
      // Unset is its default, which an Engine given the same value by a setting runs with.
      : read === reads.completeReadsInAuto
      ? Option.getOrElse(reads.completeReadsInAuto.value, () => defaultCompleteReads)
      : read.value
    values[name] = settingValue(key, name, unordered.has(name) && isTextList(value) ? value.toSorted() : value)
  }
  return { form: engineSettingsForm, values }
}

/** The Proxy Source the settings name, if any. */
export const proxySourceOf = (settings: Settings): Option.Option<SessionPool.ProxySource> =>
  Option.map(settings.proxy, (url) => ({ url: Redacted.value(url) }))

/** A JSON Schema of an object with `properties`, and no other. */
const objectOf = (properties: Record<string, JsonSchema.JsonSchema>) => ({
  type: "object",
  properties,
  additionalProperties: false
})

/**
 * The JSON Schema of `xrio.yaml`, from the same schemas the settings are
 * read with: each key in its group, each with its description, and no key
 * of any other name. Each value's schema is made on its own, and given its
 * description there, since a schema's own description is lost on the way to
 * JSON Schema for some, such as a URL's.
 */
export const fileJsonSchema = () => {
  const definitions: Record<string, JsonSchema.JsonSchema> = {}
  const top: Record<string, JsonSchema.JsonSchema> = {}
  const groups: Record<string, Record<string, JsonSchema.JsonSchema>> = {}
  for (const setting of allSettings) {
    const document = Schema.toJsonSchemaDocument(setting.schema)
    Object.assign(definitions, document.definitions)
    const value = { ...document.schema, ...setting.jsonSchema, description: setting.description }
    const [name, member] = setting.names.key
    if (member === undefined) top[name] = value
    else groups[name] = { ...groups[name], [member]: value }
  }
  for (const [name, members] of Object.entries(groups)) top[name] = objectOf(members)
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    title: "xrio.yaml",
    description: "The settings of the xrio command",
    ...objectOf(top),
    // An empty file, or one of comments alone, holds no settings.
    type: ["object", "null"],
    ...(Object.keys(definitions).length === 0 ? {} : { $defs: definitions })
  }
}

/**
 * Why `telemetry`'s Layer refused the settings it was given, for a command
 * to end with as an Engine that cannot start. The settings were decoded with
 * the schemas the Layer checks them with, so only a bug can bring it here.
 */
export const telemetryProblem = (error: Telemetry.InvalidTelemetryOptions): string =>
  `The telemetry settings cannot be used: ${error.reason}`

/**
 * The Layer that exports traces, metrics and logs to the collector the
 * settings name, with the headers they give, and exports nothing without a
 * collector; with one or without, it bounds the Sites the metrics name to
 * the settings' number (`Telemetry`).
 */
export const telemetry = (
  settings: Pick<Settings, "otlpEndpoint" | "otlpHeaders" | "metricSites">
): Layer.Layer<never, Telemetry.InvalidTelemetryOptions> =>
  Telemetry.layer({
    collector: Option.getOrUndefined(settings.otlpEndpoint),
    headers: Option.getOrUndefined(settings.otlpHeaders),
    metricSites: settings.metricSites
  })

/** The rates the settings give, each one left out unset. */
const ratesOf = (settings: Settings): Cost.RatesSettings => ({
  ...Option.match(settings.pricePerGigabyte, { onNone: () => ({}), onSome: (perGigabyte) => ({ perGigabyte }) }),
  ...Option.match(settings.pricePerBrowserHour, {
    onNone: () => ({}),
    onSome: (perBrowserHour) => ({ perBrowserHour })
  })
})

/**
 * How to run the Engine for one command, from the settings and the browser
 * to run. A setting the Engine has its own default for, left unset, is left
 * out, so that the Engine applies it; one that `xrio` gives a default of the
 * Engine's own, such as a Site limit, is given as that default.
 */
export const engineOptions = (settings: Settings, executablePath: string): Engine.EngineOptions => ({
  browser: {
    executablePath,
    screen: { width: 1920, height: 1080 },
    environment: Browser.environmentFrom(process.env)
  },
  locationDatabase: settings.locationDatabase,
  stateDirectory: settings.stateDirectory,
  // Only when the check is on: a list named alone asks nothing.
  ...(settings.releaseCheck ? { releaseCheck: { list: settings.releaseList } } : {}),
  maxAgeMs: settings.maxAge * 1_000,
  ...Option.match(settings.keepCachedForMs, {
    onNone: () => ({}),
    onSome: (keepCachedForMs) => ({ keepCachedForMs })
  }),
  ...Option.match(settings.contentWorkers, { onNone: () => ({}), onSome: (contentWorkers) => ({ contentWorkers }) }),
  maxBodyMiB: settings.maxBodyMiB,
  ...Option.match(proxySourceOf(settings), { onNone: () => ({}), onSome: (proxySource) => ({ proxySource }) }),
  echoEndpoint: settings.echoEndpoint,
  directExitIpMaxAgeMs: settings.directExitIpMaxAgeMs,
  ...Option.match(settings.nameResolver, { onNone: () => ({}), onSome: (nameResolver) => ({ nameResolver }) }),
  allow: settings.allow,
  webhooks: { allow: settings.webhookAllow },
  rates: ratesOf(settings),
  minFreeBytes: settings.minFreeBytes,
  browserLimits: {
    checkIntervalMs: settings.browserCheckIntervalMs,
    answerTimeoutMs: settings.browserAnswerTimeoutMs,
    sessionsPerBrowser: settings.sessionsPerBrowser,
    maxMemoryMiB: settings.browserMaxMemoryMiB
  },
  siteLimits: {
    ...Option.match(settings.siteMaxInFlight, { onNone: () => ({}), onSome: (maxInFlight) => ({ maxInFlight }) }),
    intervalMs: settings.siteIntervalMs,
    backoffMs: settings.siteBackoffMs,
    maxBackoffMs: settings.siteMaxBackoffMs,
    honorRetryAfter: settings.siteHonorRetryAfter,
    ...Option.match(settings.siteMaxRetryAfterMs, {
      onNone: () => ({}),
      onSome: (maxRetryAfterMs) => ({ maxRetryAfterMs })
    })
  },
  playbooks: {
    pinnedModes: settings.pinnedModes,
    forgetAfterMs: settings.playbookForgetAfterMs,
    probeShare: settings.playbookProbeShare
  },
  ...completeReadsOf(settings),
  ...Option.match(settings.searchBackend, { onNone: () => ({}), onSome: (backend) => ({ search: { backend } }) }),
  jobs: {
    // A command that answers one Fetch leaves jobs to an Engine that serves them.
    concurrency: 0,
    leaseMs: settings.jobLeaseMs,
    keepEndedForMs: settings.jobKeepEndedForMs,
    maxSiteWaitMs: settings.jobMaxSiteWaitMs,
    maxStoredBytes: settings.jobMaxStoredBytes
  }
})

/**
 * `folders`, the entries the look went through (`browserFoundAt`), for a
 * line: each cut by itself (`valueCut`), an empty entry as the working
 * directory, which it looks in, joined with commas and "and" before the last.
 */
const foldersLookedIn = (folders: ReadonlyArray<string>): string => {
  const named = folders.map((folder) => folder === "" ? "the working directory" : valueCut(folder))
  return named.length > 1 ? `${named.slice(0, -1).join(", ")} and ${named.at(-1)}` : (named[0] ?? "")
}

/**
 * The file a browser named `named` is, as the Engine launches it and
 * `xrio browser update` reads its version: for one named alone, the file
 * `path`, the `PATH` of the browser's environment, holds of that name
 * (`browserFoundAt`), and otherwise the path it was given; in either case
 * as the Engine launches it (`launchedFile`), so that it launches the file
 * a command compares however a link to its folder is moved meanwhile. A
 * name alone that no folder holds is refused, so that nothing looks it up
 * again: a launch given the bare name would search `PATH` once more, and
 * could run a file put there since, under a digest and a cache's key of the
 * name.
 */
export const browserFileOf = (
  named: string,
  path: string | undefined = Browser.searchPathOf(Browser.environmentFrom(process.env), process.platform)
) =>
  Effect.flatMap(
    isNamedAlone(named) ? foundInPath(named, path) : Effect.succeed(named),
    launchedFile
  )

/**
 * `file`, a browser's, as the Engine launches it on the system `xrio` runs
 * on (`Place`): as the system resolves it (`systemPathOf`). Where its own
 * name is a link, macOS reads it apart from Linux: there the
 * link is resolved too, since a Chromium build there loads its framework
 * from beside the path it was started by, so that started by a link outside
 * its app it finds none and ends. Elsewhere the link stays, in its folder as
 * resolved and by its own name, since a program that a link names can read
 * the name it was started by to know what to run, as a snap's does, so that
 * two such names stay two browsers. On Windows the file is resolved as on
 * macOS, and a link at its name is refused before anything reads it, as a
 * link at the end of any file a setting names is there
 * (`Storage.systemPath`), so that nothing opens what it leads to unread. A
 * path the system cannot resolve, as a file written as a folder with a
 * separator after it off Windows, is as written, for its launch to fail as
 * before.
 */
const launchedFile = Effect.fn("Settings.launchedFile")(function*(file: string) {
  const where = `The browser ${valueCut(file)}`
  const { platform } = yield* Place
  if (platform === "darwin" || platform === "win32") return yield* systemPathOf(file, where)
  const link = yield* (yield* FileSystem.FileSystem).readLink(file).pipe(Effect.option)
  return Option.isSome(link)
    ? joinedAsWritten(yield* systemPathOf(dirname(file), where), basename(file))
    : yield* systemPathOf(file, where)
})

/** The file `path` holds of the browser named alone `named` (`browserFoundAt`), or why none. */
const foundInPath = Effect.fn("Settings.foundInPath")(function*(named: string, path: string | undefined) {
  const { found, passedOver, folders } = yield* browserFoundAt(named, path)
  if (Option.isSome(found)) return found.value
  // Each entry or file passed over unread, with why, so that the user can see which folders were not looked in.
  const unread = passedOver.length === 0 ?
    "" :
    `. Passed over, as Windows would not read it as written: ${passedOver.join("; ")}`
  // The name and the folders are a caller's values, each cut by itself (`valueCut`), as a path is.
  // No folder is gone through only where PATH is unset on Windows (`browserFoundAt`).
  const message = folders.length === 0
    ? `The browser ${valueCut(named)} is looked for in no folder, since PATH is unset, and on Windows a name alone is `
      + "looked up in PATH's folders alone. Name it by its path, or set PATH to folders that hold it"
    : path === undefined
    ? `The browser ${valueCut(named)} is in none of the default folders, ${foldersLookedIn(folders)}, which are `
      + `looked in since PATH is unset${unread}. Name it by its path, or set PATH to folders that hold it`
    : `The browser ${valueCut(named)} is in none of PATH's folders, ${foldersLookedIn(folders)}${unread}. Name it by `
      + "its path, or put it in one of them"
  return yield* new SettingProblem({ message })
})

/**
 * The Engine's options for the browser `executablePath` names, as
 * `engineOptions` gives them, with the file the browser is
 * (`browserFileOf`) as the executable it launches: for one named alone, the
 * file its `PATH` holds of that name, which the cache also keys its results
 * by, so that two `PATH`s that find two programs share none, and a client's
 * comparison names the same file; and the location database as the system
 * resolves it (`systemPathOf`), which the Engine opens and a client compares
 * (`comparable`), while its setting stays as written for
 * `xrio browser update`, which writes there, replacing a link rather than
 * the file it leads to. Every command that runs the Engine builds its
 * options here, so that none leaves the look out.
 */
export const engineOptionsFor = Effect.fn("Settings.engineOptionsFor")(function*(
  settings: Settings,
  executablePath: string
) {
  const options: Engine.EngineOptions = {
    ...engineOptions(settings, yield* browserFileOf(executablePath)),
    locationDatabase: yield* systemPathOf(
      settings.locationDatabase,
      `The location database ${valueCut(settings.locationDatabase)}`
    )
  }
  return options
})

/**
 * The default file of the build an Engine run with `reads` starts on, where
 * it runs the build this release runs by default: where no setting names
 * the browser and `readSettings` found the default build by that file, as
 * the system resolved it. This is the one case in which the Engine installs
 * a build (`autoUpdate`) and gives the build `autoUpdate` last made the
 * default, whichever Engine made it (`GET /v1/engine`), so that what is
 * installed and what is reported cannot come apart. None where a setting
 * names the browser, which then wins over the default, and where no
 * default build was found.
 */
export const defaultBuildFile = (reads: Pick<Reads, "browser">): Option.Option<string> =>
  Option.fromNullishOr(reads.browser.defaultFile)

/**
 * The browser directory an Engine started on the default build named by
 * `defaultFile` (`defaultBuildFile`) installs in and reads its last install
 * from: that file's folder, as the system resolved it when the settings
 * were read, which is what the Engine and a command compare (`comparable`),
 * so that a link to it moved while the Engine runs changes neither.
 */
export const engineBrowserDirectory = (defaultFile: string): string => dirname(defaultFile)
