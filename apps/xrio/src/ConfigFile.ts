// SPDX-License-Identifier: AGPL-3.0-only
import { Config, Context, Effect, FileSystem, Option, Predicate, Schema } from "effect"
import { Flag } from "effect/cli"
import { homedir } from "node:os"
import { isAbsolute } from "node:path"
import { isNode, isScalar, parseDocument, Parser, visit } from "yaml"
import { joinedAsWritten, notUtf8, replacementCharacter, type UnusableFolder, userConfigFiles } from "./Folders.ts"

/**
 * A setting's key in `xrio.yaml`: a key of the file's own, such as
 * `stateDirectory`, or one of a group's, such as `siteLimits` and its
 * `maxInFlight`.
 */
export type Key = readonly [name: string] | readonly [group: string, name: string]

/** A key as `xrio` writes it, its group and its name joined by a dot, such as `siteLimits.maxInFlight`. */
export const keyText = (key: Key): string => key.join(".")

/**
 * A setting cannot be used, as its flag, its variable or the config file
 * gives it; or the config file cannot be found, read or used.
 */
export class SettingProblem extends Schema.TaggedError<SettingProblem>()("SettingProblem", {
  message: Schema.String
}) {}

/**
 * A config file `xrio` read: its path, and the value it holds for each key,
 * if any. Its values are checked by the settings that read them, so that a
 * value that cannot be used is named with the setting it is for.
 */
export interface LoadedFile {
  readonly path: string
  readonly lookup: (key: Key) => Option.Option<unknown>
  /**
   * Whether the file was found by itself in the working directory, not named
   * by `--config` or `XRIO_CONFIG` nor the user's own: such a file, which
   * someone else may have written, as in a cloned repository, may set no key
   * of the kinds the settings name (`Kind` in `Settings.ts`).
   */
  readonly foundInWorkingDirectory: boolean
}

/**
 * Where `xrio` runs: its folder, the system and the user's home folder, from
 * which it finds its config file and the default state directory and
 * location database.
 */
export interface Whereabouts {
  readonly workingDirectory: string
  readonly platform: NodeJS.Platform
  readonly home: string
}

/**
 * Where `xrio` runs (`Whereabouts`), from which it finds its config file and
 * its default folders: the process's own, unless a test runs `xrio` in
 * another place, as on another system.
 */
export const Place = Context.Reference<Whereabouts>("xrio/xrio/Place", {
  defaultValue: () => ({ workingDirectory: process.cwd(), platform: process.platform, home: homedir() })
})

/** The config file `xrio` reads its settings from, if it found one. */
export class ConfigFile extends Context.Service<ConfigFile, Option.Option<LoadedFile>>()("xrio/xrio/ConfigFile") {}

/** The variable that names the config file, as `--config` does. */
const configVariable = "XRIO_CONFIG"

/** The `--config` flag, the config file to read, which must then exist. */
export const configFlag = Flag.String("config").pipe(
  Flag.optional,
  Flag.withDescription(
    "The config file to read settings from, which must exist (or XRIO_CONFIG); by default ./xrio.yaml, or else "
      + "xrio/xrio.yaml in XDG_CONFIG_HOME or ~/.config, and on macOS in ~/.config and then ~/Library/Preferences, "
      + "when there is one. A flag wins over its variable, and a variable over the file"
  )
)

/** The file's name in the folder it is looked for in. */
const fileName = "xrio.yaml"

/**
 * Whether a value read from YAML is a mapping of names to values: a plain
 * object, not a list, nor a set or a map, which a tag such as `!!set` makes
 * and whose entries no key check would see.
 */
const isMapping = (value: unknown): value is Readonly<Record<string, unknown>> =>
  Predicate.isObject(value) && (Object.getPrototypeOf(value) === Object.prototype)

/**
 * The file's text, or none when nothing is at `path`; any other failure to
 * read it, such as a folder there or a file it may not read, is a problem.
 */
const readIfThere = Effect.fn("ConfigFile.readIfThere")(function*(path: string) {
  const fileSystem = yield* FileSystem.FileSystem
  return yield* fileSystem.readFileString(path).pipe(
    Effect.map(Option.some),
    Effect.catchTag("PlatformError", (error) =>
      error.reason._tag === "NotFound"
        ? Effect.succeed(Option.none())
        : Effect.fail(
          new SettingProblem({
            message: `The config file ${path} cannot be read: ${error.message}`
          })
        ))
  )
})

/**
 * The file `path` names, as the system reads it from `workingDirectory`: an
 * absolute one as it is, and a relative one joined to it as written, not
 * normalized (`joinedAsWritten`).
 */
const fromWorkingDirectory = (workingDirectory: string, path: string) =>
  isAbsolute(path) ? path : joinedAsWritten(workingDirectory, path)

/**
 * Which file `path` is, as the system finds it: its device and its inode,
 * read with `stat`, which follows each symbolic link and `..` as the system
 * does, as the read does; `fs.realpath` would resolve `..` first, by the
 * text. None when there is no file, or the system gives no inode.
 */
const identityOf = Effect.fn("ConfigFile.identityOf")(function*(path: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const info = yield* fileSystem.stat(path).pipe(Effect.option)
  return Option.flatMap(info, ({ dev, ino }) => Option.map(ino, (inode) => `${dev}:${inode}`))
})

/**
 * The one of `paths` that `path` is, compared as written and then as the
 * same file on the disk, or none. The caller reads the file by the path this
 * returns, which only the user can change, rather than by `path`, which
 * whoever can write the working directory can replace after the check.
 */
const matchingUserFile = Effect.fn("ConfigFile.matchingUserFile")(
  function*(path: string, paths: ReadonlyArray<string>) {
    if (paths.includes(path)) return Option.some(path)
    const identity = yield* identityOf(path)
    if (Option.isNone(identity)) return Option.none()
    for (const other of paths) {
      const otherIdentity = yield* identityOf(other)
      if (Option.isSome(otherIdentity) && otherIdentity.value === identity.value) return Option.some(other)
    }
    return Option.none()
  }
)

/** The file at `path` cannot be used, and `why`. */
const unusable = (path: string, why: string) =>
  new SettingProblem({ message: `The config file ${path} cannot be used: ${why}` })

/** The line of `text` that holds its character at `offset`, counted from 1. */
const lineAt = (text: string, offset: number) => text.slice(0, offset).split("\n").length

/**
 * The values of the file at `path`, written as `text`, by their keys: a YAML
 * mapping whose every key is one of `keys`, the groups among them mappings
 * whose every key is one of their own, each group with a value. A setting
 * with no value is held as `null`, for the setting that reads it to refuse.
 * An empty file, or one of comments alone, holds none. A tag, such as
 * `!!set`, an alias, `*name`, and a directive, `%YAML` or `%TAG`, under the
 * first of which, at 1.1, `<<` merges another mapping's keys in, are
 * refused, since each makes a value of the file other than the text it
 * shows; so is a key that is no text, as `true` or `8080`, which converting
 * the document makes text. No value the file holds is quoted in a refusal,
 * since the file may hold a secret by mistake: YAML's own errors are told by
 * their code and their line, never their message, which can quote the text.
 * A key that is no setting's is named on one line, its control characters
 * escaped, line breaks and tabs included, so that the terminal shows it
 * rather than acts on it.
 */
export const parse = Effect.fn("ConfigFile.parse")(
  function*(path: string, text: string, keys: ReadonlyArray<Key>) {
    const document = parseDocument(text, { prettyErrors: false })
    const [error] = [...document.errors, ...document.warnings]
    if (error !== undefined) {
      return yield* unusable(
        path,
        `line ${lineAt(text, error.pos[0])}: ${error.code.toLowerCase().replaceAll("_", " ")}`
      )
    }
    // Found from the parser's own tokens: a %TAG that names `!!` again, as
    // every document has it, leaves no trace in the document's directives.
    if ([...new Parser().parse(text)].some((token) => token.type === "directive")) {
      return yield* unusable(path, "a directive, such as %YAML, which the file may not hold")
    }
    let marked: number | undefined
    visit(document, {
      Alias: (_, node) => {
        marked ??= node.range?.[0] ?? 0
      },
      Node: (_, node) => {
        if (node.tag !== undefined) marked ??= node.range?.[0] ?? 0
      }
    })
    if (marked !== undefined) {
      return yield* unusable(path, `line ${lineAt(text, marked)}: a tag or an alias, which the file may not hold`)
    }
    // A key that is no text, as `true`, `8080` or a mapping, would be made
    // text as the document is converted, where two keys can become one, and
    // a mapping's text would show what it holds.
    let untextual: number | undefined
    visit(document, {
      Pair: (_, pair) => {
        const key = pair.key
        if (!isScalar(key) || typeof key.value !== "string") untextual ??= isNode(key) ? key.range?.[0] ?? 0 : 0
      }
    })
    if (untextual !== undefined) {
      return yield* unusable(
        path,
        `line ${lineAt(text, untextual)}: a key that is no text, which the file may not hold`
      )
    }
    // In its own words, as for YAML's errors: what the parser throws can quote the file.
    const contents: unknown = yield* Effect.try({
      try: () => document.toJS(),
      catch: () => unusable(path, "its values cannot be read")
    })
    if (contents === null) return new Map<string, unknown>()
    if (!isMapping(contents)) return yield* unusable(path, "it must be a mapping of settings to their values")
    const known = new Map<string, ReadonlySet<string> | undefined>()
    for (const key of keys) {
      if (key.length === 1) known.set(key[0], undefined)
      else known.set(key[0], new Set([...(known.get(key[0]) ?? []), key[1]]))
    }
    const values = new Map<string, unknown>()
    for (const [name, value] of Object.entries(contents)) {
      if (!known.has(name)) return yield* unusable(path, `${name} is no setting of xrio's`)
      // A group with no value is refused here; a setting with none, by the setting that reads it.
      if (value === null && known.get(name) !== undefined) return yield* unusable(path, `${name} has no value`)
      const group = known.get(name)
      if (group === undefined) {
        values.set(name, value)
        continue
      }
      if (!isMapping(value)) return yield* unusable(path, `${name} must be a mapping of its settings to their values`)
      for (const [member, memberValue] of Object.entries(value)) {
        if (!group.has(member)) return yield* unusable(path, `${name}.${member} is no setting of xrio's`)
        values.set(keyText([name, member]), memberValue)
      }
    }
    return values
  }
)

/** No user's own file to look for, since the folder it would be in, `error` says, cannot be used. */
const withoutOwnFiles = (error: UnusableFolder) =>
  Effect.succeed({ ownFiles: [] as ReadonlyArray<string>, refused: Option.some(error) })

/**
 * Finds and reads the config file: the one `--config` names, `flagged`, or
 * else `XRIO_CONFIG`, either of which must exist; or else `xrio.yaml` in
 * `place.workingDirectory`; or else the user's own, in the order
 * `userConfigFiles` gives for `place`'s system and home folder. The first
 * found is the only one read. Without any, settings are read from
 * elsewhere. Every key in it must be one of `keys`. A file named, or the
 * working directory's, whose path holds U+FFFD, which stands for bytes that
 * could not be read as UTF-8, is refused before it is read or compared with
 * the user's own. A `HOME` that is not an absolute path or holds U+FFFD, or
 * an `XDG_CONFIG_HOME` that holds it, from which the user's own file would be
 * made, is refused only when that file would be looked for: when neither
 * `--config` nor `XRIO_CONFIG` names one and the working directory holds none.
 */
export const load = Effect.fn("ConfigFile.load")(
  function*(
    flagged: Option.Option<string>,
    keys: ReadonlyArray<Key>,
    place: Whereabouts
  ) {
    const { workingDirectory } = place
    const given = Option.isSome(flagged)
      ? Option.some({ path: flagged.value, by: "--config" })
      : Option.map(yield* Config.option(Config.String(configVariable)), (path) => ({ path, by: configVariable }))
    // A HOME that is relative or holds U+FFFD, or an XDG_CONFIG_HOME that holds it, is refused only where the user's
    // own file would be looked for: after the working directory's, and with no user file to compare that one with.
    const { ownFiles, refused } = Option.isSome(given)
      ? { ownFiles: [], refused: Option.none<UnusableFolder>() }
      : yield* userConfigFiles(place.platform, place.home).pipe(
        Effect.map((files) => ({ ownFiles: files, refused: Option.none<UnusableFolder>() })),
        Effect.catchTags({ RelativeHome: withoutOwnFiles, UnreadableFolder: withoutOwnFiles })
      )
    const inWorkingDirectory = joinedAsWritten(workingDirectory, fileName)
    const named = Option.map(
      given,
      ({ by, path }) => ({ by, path, read: fromWorkingDirectory(workingDirectory, path) })
    )
    // Bytes Node could not read as UTF-8 are gone from a path, so it would read another file than the one meant:
    // checked before the file is looked at or compared with another.
    const unreadable = Option.isSome(named)
      ? named.value.path.includes(replacementCharacter)
        ? Option.some(`${named.value.by} cannot be used: it holds U+FFFD, ${notUtf8}. Name it without U+FFFD`)
        : named.value.read.includes(replacementCharacter)
        ? Option.some(
          `${named.value.by} cannot be used: it is read from the working directory, whose name holds U+FFFD, `
            + `${notUtf8}. Give it as an absolute path`
        )
        : Option.none()
      : inWorkingDirectory.includes(replacementCharacter)
      ? Option.some(
        `The config file in the working directory cannot be looked for: the working directory's name holds U+FFFD, `
          + `${notUtf8}. Name a config file by its absolute path with --config or XRIO_CONFIG`
      )
      : Option.none()
    if (Option.isSome(unreadable)) return yield* new SettingProblem({ message: unreadable.value })
    const candidates = Option.isSome(named)
      ? [{ path: named.value.read, foundInWorkingDirectory: false }]
      : [
        // The user's own file is still theirs when xrio runs in its folder, through a link too, and read by its own path.
        Option.match(yield* matchingUserFile(inWorkingDirectory, ownFiles), {
          onNone: () => ({ path: inWorkingDirectory, foundInWorkingDirectory: true }),
          onSome: (path) => ({ path, foundInWorkingDirectory: false })
        }),
        ...ownFiles.map((path) => ({ path, foundInWorkingDirectory: false }))
      ]
    for (const { foundInWorkingDirectory, path } of candidates) {
      const text = yield* readIfThere(path)
      if (Option.isNone(text)) continue
      const values = yield* parse(path, text.value, keys)
      return ConfigFile.of(Option.some({
        path,
        foundInWorkingDirectory,
        lookup: (key) => values.has(keyText(key)) ? Option.some(values.get(keyText(key))) : Option.none()
      }))
    }
    if (Option.isSome(given)) {
      return yield* new SettingProblem({
        message: `No config file at ${given.value.path}, which ${given.value.by} names`
      })
    }
    if (Option.isSome(refused)) {
      return yield* new SettingProblem({
        message: `The user's own config file cannot be found: ${
          refused.value.advice("name a config file with --config or XRIO_CONFIG")
        }`
      })
    }
    return ConfigFile.of(Option.none())
  },
  Effect.catchTag(
    "ConfigError",
    (error) => Effect.fail(new SettingProblem({ message: `The config file cannot be found: ${error.message}` }))
  )
)
