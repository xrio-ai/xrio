// SPDX-License-Identifier: AGPL-3.0-only
import { Storage } from "@xrio-ai/engine/Settings"
import { Config, Context, Effect, FileSystem, Option, Predicate, Schema } from "effect"
import { Flag } from "effect/cli"
import { homedir } from "node:os"
import { isAbsolute } from "node:path"
import { nameOf } from "xrio-contract/windows"
import { isNode, isScalar, parseDocument, Parser, visit } from "yaml"
import {
  joinedAsWritten,
  readFromCurrentDrive,
  replacementCharacter,
  replacementMeaning,
  type UnusableFolder,
  userConfigFiles
} from "./Folders.ts"
import { valueCut } from "./Output.ts"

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
   * Which file it is: one `--config` or `XRIO_CONFIG` names, the only file
   * read then; the user's own; or one found by itself in the working
   * directory, not the user's own, which is applied over the user's own
   * file and, since someone else may have written it, as in a cloned
   * repository, may set no key of the kinds the settings name (`Kind` in
   * `Settings.ts`).
   */
  readonly role: FileRole
}

/** Which config file a loaded one is (`LoadedFile.role`). */
export type FileRole = "named" | "user" | "folder"

/**
 * How `xrio config show` names a file of each role, in its first lines and
 * in each setting's source column: a named file, `file`; the user's own,
 * `user-file`; and the working directory's, `folder-file`.
 */
export const roleNames: Record<FileRole, string> = { named: "file", user: "user-file", folder: "folder-file" }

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

/**
 * The config files read, the one whose value wins first: the folder's over
 * the user's own, or a named file alone (`load`).
 */
export class ConfigFile extends Context.Service<ConfigFile, ReadonlyArray<LoadedFile>>()("xrio/xrio/ConfigFile") {}

/** The variable that names the config file, as `--config` does. */
const configVariable = "XRIO_CONFIG"

/** The `--config` flag, the config file to read, which must then exist. */
export const configFlag = Flag.String("config").pipe(
  Flag.optional,
  Flag.withDescription(
    "The config file to read settings from, which must exist, and is then the only file read (or XRIO_CONFIG); by "
      + "default the user's own, xrio/xrio.yaml in XDG_CONFIG_HOME or ~/.config, and on macOS in ~/.config and then "
      + "~/Library/Preferences, with ./xrio.yaml over it for the keys such a file may set, when there is one. A flag "
      + "wins over its variable, and a variable over the files. On Windows a path from a drive's current folder, as "
      + "C:xrio.yaml, or from the current drive's root, as \\xrio.yaml, is refused"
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

/** Why a config file whose entry is a link or a junction is refused on Windows (`atWindowsDoor`). */
const linkAtEnd = "it is a link or a junction, which xrio does not follow to a config file on Windows: name the "
  + "file it leads to"

/**
 * On Windows, `platform` as the settings' `Place` gives it, `path`, a
 * config file, held before anything opens or looks at it to how Windows
 * reads a file's path (`Storage.windowsProblemOf` by
 * `nameOf`), which refuses a pipe's or a device's name and a separator at
 * its end, and then refused where its entry is a link or a junction, read
 * with `lstat`, which opens the entry itself: opening a pipe's name connects
 * to whatever process serves it, and an open or a `stat` of a link opens
 * what it leads to. Neither goes through `WindowsEntryCalls`, so a settings
 * read that needs no door of the Engine's makes no call there; on a share
 * that stalls, the `lstat` waits as the read after it would. Elsewhere
 * nothing is refused here, as for every other reading of a path by the
 * place's system.
 */
const atWindowsDoor = Effect.fn("ConfigFile.atWindowsDoor")(function*(path: string, platform: NodeJS.Platform) {
  if (platform !== "win32") return path
  const refused = (reason: string) =>
    new SettingProblem({ message: `The config file ${path} cannot be read: ${reason}` })
  // This refuses a pipe's or a device's name, and a link or a junction, so that xrio does not read one by mistake.
  // A process that can write the folder could swap the entry after the check, but it could as well write the file
  // itself: the folder's writer is trusted as the file's author.
  const problem = yield* Storage.windowsProblemOf(path, nameOf)
  if (problem !== undefined) return yield* refused(problem)
  const entry = yield* (yield* FileSystem.FileSystem).lstat(path).pipe(Effect.option)
  if (Option.isSome(entry) && entry.value.type === "SymbolicLink") return yield* refused(linkAtEnd)
  return path
})

/**
 * The file's text, or none when nothing is at `path`; any other failure to
 * read it, such as a folder there or a file it may not read, is a problem,
 * and so, on Windows, is a path its door refuses (`atWindowsDoor`).
 */
const readIfThere = Effect.fn("ConfigFile.readIfThere")(function*(path: string, platform: NodeJS.Platform) {
  const fileSystem = yield* FileSystem.FileSystem
  return yield* fileSystem.readFileString(yield* atWindowsDoor(path, platform)).pipe(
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
 * text. None when there is no file, or the system gives no inode, and on
 * Windows for a path its door refuses (`atWindowsDoor`), which is not looked
 * at, and whose read then refuses it.
 */
const identityOf = Effect.fn("ConfigFile.identityOf")(function*(path: string, platform: NodeJS.Platform) {
  const fileSystem = yield* FileSystem.FileSystem
  if (Option.isNone(yield* atWindowsDoor(path, platform).pipe(Effect.option))) return Option.none<string>()
  const info = yield* fileSystem.stat(path).pipe(Effect.option)
  return Option.flatMap(info, ({ dev, ino }) => Option.map(ino, (inode) => `${dev}:${inode}`))
})

/**
 * Whether `path` is the user's own file `own`, compared as written and then
 * as the same file on the disk. The user's own file is read by its own path,
 * which only the user can change, and a working directory's entry that is
 * that file is then not read at all, so that no one who can write the
 * working directory can swap in another file between the check and a read.
 */
const isUserFile = Effect.fn("ConfigFile.isUserFile")(function*(path: string, own: string, platform: NodeJS.Platform) {
  if (path === own) return true
  const identity = yield* identityOf(path, platform)
  const ownIdentity = yield* identityOf(own, platform)
  return Option.isSome(identity) && Option.isSome(ownIdentity) && identity.value === ownIdentity.value
})

/** The file at `path` cannot be used, and `why`. */
const unusable = (path: string, why: string) =>
  // The path cut by itself (`valueCut`), so that a URL in it does not take the reason after it; a name with a `#` or a
  // `?` and no scheme before it may still lose the reason to the line's cleaning, a limit of `valueCut` and of the
  // writers' cleaning (`failToStart`, `failWithBody`).
  new SettingProblem({ message: `The config file ${valueCut(path)} cannot be used: ${why}` })

/** The line of `text` that holds its character at `offset`, counted from 1. */
const lineAt = (text: string, offset: number) => text.slice(0, offset).split("\n").length

/**
 * What the refusal of a key adds for a key a file may not hold whose value is
 * read elsewhere: where it is read from.
 */
const movedFromFiles: ReadonlyMap<string, string> = new Map([
  [
    "cdpPort",
    ": the raw CDP endpoint's port comes from xrio serve's --cdp-port or XRIO_CDP_PORT alone, never from a file"
  ]
])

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
      if (!known.has(name)) {
        return yield* unusable(path, `${valueCut(name)} is no setting of xrio's${movedFromFiles.get(name) ?? ""}`)
      }
      // A group with no value is refused here; a setting with none, by the setting that reads it.
      if (value === null && known.get(name) !== undefined) return yield* unusable(path, `${name} has no value`)
      const group = known.get(name)
      if (group === undefined) {
        values.set(name, value)
        continue
      }
      if (!isMapping(value)) return yield* unusable(path, `${name} must be a mapping of its settings to their values`)
      for (const [member, memberValue] of Object.entries(value)) {
        // The caller's key cut by itself (`valueCut`), as the top-level key's is, after the group's name, which is
        // xrio's own, so that the group's name does not change how the key is read.
        if (!group.has(member)) return yield* unusable(path, `${name}.${valueCut(member)} is no setting of xrio's`)
        values.set(keyText([name, member]), memberValue)
      }
    }
    return values
  }
)

/** Why the user's own file cannot be looked for: the folder it is in, `error` says, cannot be used. */
const ownFileUnfound = (error: UnusableFolder) =>
  Effect.fail(
    new SettingProblem({
      message: `The user's own config file cannot be found: ${
        error.advice("name a config file with --config or XRIO_CONFIG")
      }`
    })
  )

/**
 * Why the config file `--config` or `XRIO_CONFIG` names, `path`, read as
 * `read` from the working directory, would be another file than the one
 * meant, if it would: on Windows, one named from a drive's current folder or
 * root, which Windows reads from a folder no setting names
 * (`readFromCurrentDrive`); and one whose path, or the working directory it is
 * read from, holds U+FFFD, which may stand for bytes Node could not read as
 * UTF-8 and has dropped, and cannot be told from U+FFFD named itself
 * (`replacementMeaning`).
 */
const namedProblem = (
  { by, path, read }: { readonly by: string; readonly path: string; readonly read: string },
  platform: NodeJS.Platform
): string | undefined => {
  const fromCurrentDrive = readFromCurrentDrive(path, platform)
  if (fromCurrentDrive !== undefined) return `${by} cannot be used: ${fromCurrentDrive}`
  if (path.includes(replacementCharacter)) {
    return `${by} cannot be used: it holds U+FFFD. ${replacementMeaning}. Name it without U+FFFD`
  }
  if (read.includes(replacementCharacter)) {
    return `${by} cannot be used: it is read from the working directory, whose name holds U+FFFD. `
      + `${replacementMeaning}. Give it as an absolute path`
  }
  return undefined
}

/**
 * Finds and reads the config files, as the project's owner decided: the one
 * `--config` names, `flagged`, or else `XRIO_CONFIG`, either of which must
 * exist, and is then the only file read. Otherwise the user's own, the first
 * in the order `userConfigFiles` gives for `place`'s system and home folder,
 * and over it `xrio.yaml` in `place.workingDirectory`, if there is one and it
 * is not the user's own, for the keys such a file may set (`Kind` in
 * `Settings.ts`). They are given the one whose value wins first. Without
 * either, settings are read from elsewhere. Every key in each must be one of
 * `keys`. A file named, or the working directory's, whose path holds U+FFFD,
 * which may stand for bytes that could not be read as UTF-8, and on Windows a
 * file named from a drive's current folder or root, are refused before they
 * are read or compared with the user's own (`namedProblem`). A `HOME` that is not an
 * absolute path or holds U+FFFD, or an `XDG_CONFIG_HOME` that holds it, from
 * which the user's own file would be made, is refused when no file is named,
 * since the user's own file is then always looked for.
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
    const inWorkingDirectory = joinedAsWritten(workingDirectory, fileName)
    const named = Option.map(
      given,
      ({ by, path }) => ({ by, path, read: fromWorkingDirectory(workingDirectory, path) })
    )
    // Checked before the file is looked at or compared with another.
    const unreadable = Option.isSome(named)
      ? Option.fromNullishOr(namedProblem(named.value, place.platform))
      : inWorkingDirectory.includes(replacementCharacter)
      ? Option.some(
        `The config file in the working directory cannot be looked for: the working directory's name holds U+FFFD. `
          + `${replacementMeaning}. Name a config file by its absolute path with --config or XRIO_CONFIG`
      )
      : Option.none()
    if (Option.isSome(unreadable)) return yield* new SettingProblem({ message: unreadable.value })
    const read = (path: string, role: FileRole) =>
      Effect.gen(function*() {
        const text = yield* readIfThere(path, place.platform)
        if (Option.isNone(text)) return Option.none<LoadedFile>()
        const values = yield* parse(path, text.value, keys)
        return Option.some<LoadedFile>({
          path,
          role,
          lookup: (key) => values.has(keyText(key)) ? Option.some(values.get(keyText(key))) : Option.none()
        })
      })
    // A named file is the only one read, since the user chose it.
    if (Option.isSome(named)) {
      const file = yield* read(named.value.read, "named")
      if (Option.isNone(file)) {
        return yield* new SettingProblem({
          message: `No config file at ${named.value.path}, which ${named.value.by} names`
        })
      }
      return ConfigFile.of([file.value])
    }
    // Otherwise the user's own file is always read, so a HOME or XDG_CONFIG_HOME it cannot be found from is refused.
    const ownFiles = yield* userConfigFiles(place.platform, place.home).pipe(
      Effect.catchTags({ RelativeHome: ownFileUnfound, UnreadableFolder: ownFileUnfound })
    )
    let own = Option.none<LoadedFile>()
    for (const path of ownFiles) {
      own = yield* read(path, "user")
      if (Option.isSome(own)) break
    }
    // The working directory's file is applied over it, unless it is the user's own file read, through a link too.
    const folder = Option.isSome(own) && (yield* isUserFile(inWorkingDirectory, own.value.path, place.platform))
      ? Option.none<LoadedFile>()
      : yield* read(inWorkingDirectory, "folder")
    return ConfigFile.of([...Option.toArray(folder), ...Option.toArray(own)])
  },
  Effect.catchTag(
    "ConfigError",
    (error) => Effect.fail(new SettingProblem({ message: `The config file cannot be found: ${error.message}` }))
  )
)
