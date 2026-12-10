// SPDX-License-Identifier: MIT
import { Config, ConfigProvider, Effect, Option, Result, Schema } from "effect"

/**
 * The key file's name in an Engine's state directory: `xrio serve` writes it
 * as it starts, when it is missing, and keeps it from one start to the next.
 * It holds the key that a local client reads to send with each request. An
 * Engine may also take a server's key, which no key file holds, or, on
 * loopback alone, no key.
 */
export const keyFileName = "engine.key"

/**
 * The most bytes a key file may hold and be taken, the whole file, a line
 * break or other white space around the key included. A reader reads at
 * most one byte more, to tell a longer file, which holds no key, from one
 * of this length, and refuses it without reading the rest.
 */
export const maxKeyFileBytes = 1_024

/**
 * The environment variable that names a state directory, which `xrio serve`
 * takes beside `--state-directory` and `stateDirectory` in `xrio.yaml`, and
 * a client reads when it is given no state directory. Which of them comes
 * first is each reader's own: the Engine's settings, and each SDK.
 */
export const stateDirectoryVariable = "XRIO_STATE_DIRECTORY"

/** The XDG Base Directory Specification's variable the default state directory is made from, on a system that reads it. */
export const dataHomeVariable = "XDG_DATA_HOME"

/**
 * The environment variable that names Windows' folder for an application's
 * data kept on this machine alone, `AppData\Local` in the home folder by
 * default, which a roaming profile does not copy to other machines. Windows
 * keeps the default state directory and the folder for caches in it.
 */
export const localAppDataVariable = "LOCALAPPDATA"

/**
 * The environment variable a home folder is read from on `platform`, as
 * Node's `os.homedir` reads it there: `USERPROFILE` on Windows, `HOME`
 * elsewhere.
 */
export const homeVariableOf = (platform: string): "HOME" | "USERPROFILE" =>
  platform === "win32" ? "USERPROFILE" : "HOME"

/**
 * U+FFFD, the character Node puts in place of bytes it cannot read as UTF-8
 * as it reads a command line, the environment or a file. A path holding it
 * may name another file than the one meant, since the bytes are gone, and
 * cannot be told from a path that names the character itself, so either is
 * refused.
 */
export const replacementCharacter = "\uFFFD"

/**
 * Why a path holding U+FFFD is refused, in words, as a sentence or a clause
 * after a colon: true of a path whose bytes were not UTF-8 and of one that names U+FFFD
 * itself, which read the same.
 */
export const replacementMeaning = "U+FFFD may stand for bytes that could not be read as UTF-8, so that the path "
  + "would name another file or folder than the one meant, and xrio cannot tell such a path from one that names "
  + "U+FFFD itself, so it refuses both"

/**
 * `, and <insteadOf> is unset, empty or relative`, for a folder made from
 * the home folder in the place of the variable `insteadOf`, if any; for
 * `LOCALAPPDATA`, `not fully qualified` in the place of `relative`, as
 * Windows' paths are read (`isFullyQualifiedOn`).
 */
const unsetInstead = (insteadOf: Option.Option<string>) =>
  Option.match(insteadOf, {
    onNone: () => "",
    onSome: (variable) =>
      `, and ${variable} is unset, empty or ${variable === localAppDataVariable ? "not fully qualified" : "relative"}`
  })

/**
 * What a home folder that `variable` gives must be: on Windows, where
 * `USERPROFILE` gives it, a fully qualified path, since a path from the
 * current drive's root is absolute there too; elsewhere an absolute one.
 */
const usableHome = (variable: string) =>
  variable === "USERPROFILE" ? "a fully qualified path, with a drive or a share" : "an absolute path"

/**
 * A folder would be made from the home folder, which `variable` gives,
 * `HOME` or, on Windows, `USERPROFILE` (`homeVariableOf`), and which is not
 * an absolute path, or on Windows not a fully qualified one
 * (`isFullyQualifiedOn`), so that it would move with the working directory
 * or the current drive: `insteadOf` names the variable that, set to such a
 * path, would have been used instead, an XDG Base Directory Specification's
 * on a system that reads them, or `LOCALAPPDATA` on Windows.
 */
export class RelativeHome extends Schema.TaggedError<RelativeHome>()("RelativeHome", {
  variable: Schema.String,
  insteadOf: Schema.Option(Schema.String)
}) {
  /** Why, in words, for a message that says what could not be made from it. */
  get reason(): string {
    return `${this.variable} is not ${usableHome(this.variable)}${unsetInstead(this.insteadOf)}`
  }

  /**
   * Why, and what to do instead: set the home's variable to a path it can
   * be, or `otherwise`, such as naming the setting.
   */
  advice(otherwise: string): string {
    return `${this.reason}. Set ${this.variable} to ${usableHome(this.variable)}, or ${otherwise}`
  }
}

/**
 * A folder would be made from `variable`, the home's (`homeVariableOf`), an
 * XDG variable or `LOCALAPPDATA`, whose value holds U+FFFD, which may stand
 * for bytes that could not be read as UTF-8, so that it would name another
 * folder than the one meant, and is refused as `replacementMeaning` says.
 * `insteadOf` names the variable that the home folder stands in for, unset,
 * empty or not a usable path, if any, as `RelativeHome`'s does.
 */
export class UnreadableFolder extends Schema.TaggedError<UnreadableFolder>()("UnreadableFolder", {
  variable: Schema.String,
  insteadOf: Schema.Option(Schema.String)
}) {
  /** Why, in words, for a message that says what could not be made from it. */
  get reason(): string {
    return `${this.variable} holds U+FFFD${unsetInstead(this.insteadOf)}: ${replacementMeaning}`
  }

  /** Why, and what to do instead, `otherwise`, such as naming the setting. */
  advice(otherwise: string): string {
    return `${this.reason}. Set ${this.variable} so that it holds no U+FFFD and its bytes are UTF-8, or ${otherwise}`
  }
}

/** Why a folder made from the home folder, an XDG variable or `LOCALAPPDATA` cannot be made. */
export type UnusableFolder = RelativeHome | UnreadableFolder

/** What the default state directory is made from: where a program runs, as its caller reads it. */
export interface StateDirectoryPlace {
  /** The system, as `process.platform` names it. */
  readonly platform: string
  /** The user's home folder. */
  readonly home: string
  /** `XDG_DATA_HOME` as the environment gives it, `undefined` when it is not set; read where XDG's are read alone. */
  readonly dataHome: string | undefined
  /** `LOCALAPPDATA` as the environment gives it, `undefined` when it is not set; read on Windows alone. */
  readonly localAppData: string | undefined
}

/** A folder, and the variable it was made from: the home's (`homeVariableOf`), `XDG_DATA_HOME` or `LOCALAPPDATA`. */
export interface FolderMade {
  readonly path: string
  readonly madeFrom: "HOME" | "USERPROFILE" | typeof dataHomeVariable | typeof localAppDataVariable
}

/** The default state directory, and the variable whose folder it was made from. */
export type StateDirectoryMade = FolderMade

/** A path's separator on `platform`: `\` on Windows, `/` elsewhere. */
export const separatorOf = (platform: string): string => platform === "win32" ? "\\" : "/"

/**
 * Whether `path` is absolute on `platform`, as Node's `path` reads it there:
 * on Windows, one that starts with a separator, `\` or `/`, or with a drive's
 * letter, a colon and a separator; elsewhere, one that starts with `/`.
 */
export const isAbsoluteOn = (platform: string, path: string): boolean =>
  platform === "win32"
    ? /^[\\/]/.test(path) || /^[A-Za-z]:[\\/]/.test(path)
    : path.startsWith("/")

/**
 * A path from a drive's root, or from a share's server and name after two
 * separators, as `\\server\share` and a device's `\\?\C:\` are; a
 * share's device path, `\\?\UNC\`, of extended length, or `\\.\UNC\`, with
 * its server and name after `UNC`.
 */
const fullyQualifiedOnWindows =
  /^(?:[A-Za-z]:[\\/]|[\\/]{2}[?.][\\/][Uu][Nn][Cc][\\/]+[^\\/]+[\\/]+[^\\/]+|[\\/]{2}(?![?.][\\/][Uu][Nn][Cc](?:[\\/]|$))[^\\/]+[\\/]+[^\\/]+)/

/**
 * Whether `path` names one place on `platform` whatever the working
 * directory and the current drive: on Windows, one that starts with a
 * drive's letter, a colon and a separator, or with a share's server and
 * name, after two separators as in `\\server\share`, or after
 * `\\?\UNC\` or `\\.\UNC\` in a device path, so that a name joined to it
 * is a folder in it and not the share's own name, or with a device's name,
 * as `\\?\C:\`; elsewhere, an absolute one. So on Windows `\folder`,
 * from the current drive's root, `C:folder`, from the drive's own working
 * directory, `\\server` alone and `\\?\UNC\server` alone are not,
 * though Node's `path` takes all but the second as absolute.
 */
export const isFullyQualifiedOn = (platform: string, path: string): boolean =>
  platform === "win32" ? fullyQualifiedOnWindows.test(path) : path.startsWith("/")

/**
 * `base` and `parts` joined with `platform`'s separator as written, not
 * normalized, so that the system reads the path as it reads any other: on
 * Linux and macOS a `..` after a symbolic link in `base` goes up from where
 * the link leads, where Windows reads a `..` by the path's text alone. With
 * no second separator after one `base` ends with, and with no part to join,
 * `base` as it is, so that the root stays the root.
 */
export const joinedAsWrittenOn = (platform: string, base: string, ...parts: ReadonlyArray<string>): string => {
  const separator = separatorOf(platform)
  return parts.length === 0
    ? base
    : [base.endsWith(separator) ? base.slice(0, -separator.length) : base, ...parts].join(separator)
}

/**
 * The variable the default state directory's folder is read from on
 * `platform`, beside the home folder: none on macOS, `LOCALAPPDATA` on
 * Windows, and `XDG_DATA_HOME` on any other system.
 */
export const dataVariableOf = (platform: string): string | undefined =>
  platform === "darwin" ? undefined : platform === "win32" ? localAppDataVariable : dataHomeVariable

/** The variable `key`, by its name as written, or `undefined` when it is not set or empty. */
const read = (key: string) => Effect.map(Config.option(Config.String(key)), Option.getOrUndefined)

/**
 * The environment variable `name` as `platform` reads it, through the
 * program's `ConfigProvider`, or `undefined` when it is not set or empty:
 * by its name as written, and on Windows, for a name without `_` such as
 * `LOCALAPPDATA`, in any case of it when the name as written is not set, as
 * Windows, Node's `process.env` and Python read one there, so that
 * `LocalAppData` is read as `LOCALAPPDATA`, where the provider's copy of
 * the environment keeps each name's case. A name with `_` is read as
 * written alone, since the provider lists the names at its root split on
 * `_`.
 */
export const environmentVariable = Effect.fn("StateDirectory.environmentVariable")(
  function*(platform: string, name: string) {
    const written = yield* read(name)
    if (platform !== "win32" || written !== undefined || name.includes("_")) return written
    const provider = yield* ConfigProvider.ConfigProvider
    const root = yield* provider.load([]).pipe(Effect.mapError((error) => new Config.ConfigError(error)))
    // A key at the root may be only the start of longer names, as `LocalAppData` of `LocalAppData_OVERRIDE`,
    // with no value of its own: each other case of the name is read in turn, until one holds a value.
    const others = root?._tag === "Record"
      ? [...root.keys].filter((each) => each !== name && each.toUpperCase() === name.toUpperCase())
      : []
    for (const key of others) {
      const value = yield* read(key)
      if (value !== undefined) return value
    }
    return undefined
  }
)

/**
 * Windows' folder for an application's data kept on this machine alone:
 * the one `LOCALAPPDATA` names when it holds a fully qualified path
 * (`isFullyQualifiedOn`), or `AppData\Local` in the home folder when it is
 * unset, empty or not fully qualified, as a drive-relative `C:folder` or
 * `\folder` is not, so that the folder does not move with the current
 * drive. Refused when it would be made from a home folder that is not fully
 * qualified (`RelativeHome`), or from a folder that holds U+FFFD
 * (`UnreadableFolder`). A pure function of what its caller passes in, as
 * `defaultStateDirectory` is: the Engine's folder for caches is made in it
 * too.
 */
export const localAppDataFolder = (
  place: Pick<StateDirectoryPlace, "home" | "localAppData">
): Result.Result<FolderMade, UnusableFolder> => {
  const { home, localAppData } = place
  if (localAppData !== undefined && isFullyQualifiedOn("win32", localAppData)) {
    return localAppData.includes(replacementCharacter)
      ? Result.fail(new UnreadableFolder({ variable: localAppDataVariable, insteadOf: Option.none() }))
      : Result.succeed({ path: localAppData, madeFrom: localAppDataVariable })
  }
  const insteadOf = Option.some(localAppDataVariable)
  if (!isFullyQualifiedOn("win32", home)) return Result.fail(new RelativeHome({ variable: "USERPROFILE", insteadOf }))
  if (home.includes(replacementCharacter)) {
    return Result.fail(new UnreadableFolder({ variable: "USERPROFILE", insteadOf }))
  }
  return Result.succeed({ path: joinedAsWrittenOn("win32", home, "AppData", "Local"), madeFrom: "USERPROFILE" })
}

/**
 * Where an Engine keeps its state by default, in the system's folder for an
 * application's data: `xrio` in `~/Library/Application Support` on macOS;
 * `xrio\State` in Windows' folder for data kept on this machine
 * (`localAppDataFolder`), beside `xrio\Cache`, the Engine's folder for
 * caches there, which removing the Engine's state keeps; on Linux, and on
 * any other system until it has its own, `xrio` in `XDG_DATA_HOME`, or in
 * `~/.local/share` when that is unset, empty or relative. Joined as
 * written, not normalized, with the variable it was made from. Refused when
 * it would be made from a home folder that is not an absolute path, on
 * Windows one that is not fully qualified (`RelativeHome`), or from a
 * folder that holds U+FFFD (`UnreadableFolder`).
 *
 * A pure function of what its caller passes in: it reads no environment and
 * no system of its own, so that the Engine, each SDK and their tests make it
 * the same way from the same place.
 */
export const defaultStateDirectory = (
  place: StateDirectoryPlace
): Result.Result<StateDirectoryMade, UnusableFolder> => {
  const { platform, home, dataHome } = place
  if (platform === "win32") {
    return Result.map(localAppDataFolder(place), (folder) => ({
      path: joinedAsWrittenOn(platform, folder.path, "xrio", "State"),
      madeFrom: folder.madeFrom
    }))
  }
  if (platform !== "darwin" && dataHome !== undefined && isAbsoluteOn(platform, dataHome)) {
    return dataHome.includes(replacementCharacter)
      ? Result.fail(new UnreadableFolder({ variable: dataHomeVariable, insteadOf: Option.none() }))
      : Result.succeed({ path: joinedAsWrittenOn(platform, dataHome, "xrio"), madeFrom: dataHomeVariable })
  }
  const insteadOf = platform === "darwin" ? Option.none() : Option.some(dataHomeVariable)
  if (!isAbsoluteOn(platform, home)) return Result.fail(new RelativeHome({ variable: "HOME", insteadOf }))
  if (home.includes(replacementCharacter)) return Result.fail(new UnreadableFolder({ variable: "HOME", insteadOf }))
  const path = platform === "darwin"
    ? joinedAsWrittenOn(platform, home, "Library", "Application Support", "xrio")
    : joinedAsWrittenOn(platform, home, ".local", "share", "xrio")
  return Result.succeed({ path, madeFrom: "HOME" })
}
