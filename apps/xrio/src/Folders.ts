// SPDX-License-Identifier: AGPL-3.0-only
import { Config, Effect, Option, Schema } from "effect"
import { isAbsolute, sep } from "node:path"

/**
 * `base` and `parts` joined as written, not normalized, as the system reads a
 * path, so that `..` after a symbolic link in `base`, as in a variable the
 * user set, goes up from where the link leads; and with no second separator
 * after one `base` ends with, as at the root.
 */
export const joinedAsWritten = (base: string, ...parts: ReadonlyArray<string>): string =>
  // With no part to join, `base` as it is, so that the root stays `/`.
  parts.length === 0 ? base : [base.endsWith(sep) ? base.slice(0, -1) : base, ...parts].join(sep)

/**
 * `, and <insteadOf> is unset, empty or relative`, for a folder made from
 * `HOME` in the place of the XDG variable `insteadOf`, if any.
 */
const unsetInstead = (insteadOf: Option.Option<string>) =>
  Option.match(insteadOf, { onNone: () => "", onSome: (variable) => `, and ${variable} is unset, empty or relative` })

/**
 * A folder would be made from `HOME`, which is not an absolute path, so that
 * it would move with the working directory: `insteadOf` names the XDG Base
 * Directory Specification's variable that, set to an absolute path, would
 * have been used instead, on a system that reads it.
 */
class RelativeHome extends Schema.TaggedError<RelativeHome>()("RelativeHome", {
  insteadOf: Schema.Option(Schema.String)
}) {
  /** Why, in words, for a message that says what could not be made from it. */
  get reason(): string {
    return `HOME is not an absolute path${unsetInstead(this.insteadOf)}`
  }

  /** Why, and what to do instead: set `HOME` to an absolute path, or `otherwise`, such as naming the setting. */
  advice(otherwise: string): string {
    return `${this.reason}. Set HOME to an absolute path, or ${otherwise}`
  }
}

/**
 * U+FFFD, the character Node puts in place of bytes it cannot read as UTF-8
 * as it reads a command line, the environment or a file. A path holding it
 * may name another file than the one meant, since the bytes are gone, so it
 * is refused. A file whose real name holds U+FFFD cannot be named: a limit.
 */
export const replacementCharacter = "\uFFFD"

/** What U+FFFD in a path means, in words. */
const meaning = "bytes that could not be read as UTF-8, so it would name another file or folder than the one meant"

/** Why a path holding U+FFFD is refused, as a clause after it: `which stands for ...`. */
export const notUtf8 = `which stands for ${meaning}`

/**
 * A folder would be made from `variable`, `HOME` or an XDG variable, whose
 * value holds U+FFFD, which stands for bytes Node could not read as UTF-8,
 * so that it would name another folder than the one meant. `insteadOf` names
 * the XDG variable that `HOME` stands in for, unset, empty or relative, if
 * any, as `RelativeHome`'s does.
 */
class UnreadableFolder extends Schema.TaggedError<UnreadableFolder>()("UnreadableFolder", {
  variable: Schema.String,
  insteadOf: Schema.Option(Schema.String)
}) {
  /** Why, in words, for a message that says what could not be made from it. */
  get reason(): string {
    return `${this.variable} holds U+FFFD${unsetInstead(this.insteadOf)}: U+FFFD stands for ${meaning}`
  }

  /** Why, and what to do instead, `otherwise`, such as naming the setting. */
  advice(otherwise: string): string {
    return `${this.reason}. Set ${this.variable} so that its bytes are UTF-8, or ${otherwise}`
  }
}

/** Why a folder `xrio` makes from the home folder or an XDG variable cannot be made. */
export type UnusableFolder = RelativeHome | UnreadableFolder

/**
 * `parts` in the home folder, `home`, joined as written; refused when `home`
 * is not an absolute path, as an empty or relative `HOME` is, rather than
 * read from the working directory, and when it holds U+FFFD
 * (`UnreadableFolder`). `variable` is the XDG variable that would have been
 * used instead, if any.
 */
export const inHome = (
  home: string,
  parts: ReadonlyArray<string>,
  variable: Option.Option<string>
): Effect.Effect<string, UnusableFolder> =>
  !isAbsolute(home)
    ? Effect.fail(new RelativeHome({ insteadOf: variable }))
    : home.includes(replacementCharacter)
    ? Effect.fail(new UnreadableFolder({ variable: "HOME", insteadOf: variable }))
    : Effect.succeed(joinedAsWritten(home, ...parts))

/**
 * The directory the XDG Base Directory Specification's variable
 * `where.variable` names, or `where.fallback` in the home folder, `home`,
 * when it is unset, empty or relative, which the specification says to
 * ignore; refused when that would be made from a relative `home`, and when
 * the folder it is made from holds U+FFFD (`UnreadableFolder`).
 */
const xdgFolder = (
  where: { readonly variable: string; readonly fallback: string },
  home: string
): Effect.Effect<string, UnusableFolder | Config.ConfigError> =>
  Effect.gen(function*() {
    const value = Option.filter(yield* Config.option(Config.String(where.variable)), isAbsolute)
    if (Option.isNone(value)) return yield* inHome(home, [where.fallback], Option.some(where.variable))
    // Checked here, where the variable is known, so that the refusal names it.
    if (value.value.includes(replacementCharacter)) {
      return yield* new UnreadableFolder({ variable: where.variable, insteadOf: Option.none() })
    }
    return value.value
  })

/**
 * A per-user folder of the kind each system gives applications, for a user
 * whose home folder is `home`: on macOS, `where.macOS` in `~/Library`; on
 * Linux, and on any other system until it has its own, the directory the XDG
 * Base Directory Specification's variable `where.variable` names, or
 * `where.fallback` in the home folder when it is unset, empty or relative,
 * which the specification says to ignore.
 */
const userFolder = (
  platform: NodeJS.Platform,
  home: string,
  where: { readonly macOS: string; readonly variable: string; readonly fallback: string }
): Effect.Effect<string, UnusableFolder | Config.ConfigError> =>
  platform === "darwin" ? inHome(home, ["Library", where.macOS], Option.none()) : xdgFolder(where, home)

/**
 * The system's folder for an application's caches: `~/Library/Caches` on
 * macOS; on Linux, and on any other system until it has its own,
 * `XDG_CACHE_HOME`, or `~/.cache` when that is unset, empty or relative. The
 * location database's default and the browser directory's are in it.
 */
const cacheFolder = (platform: NodeJS.Platform, home: string) =>
  userFolder(platform, home, { macOS: "Caches", variable: "XDG_CACHE_HOME", fallback: ".cache" })

/**
 * Where the location database is by default, in the system's folder for an
 * application's caches, where packages/engine/tools/fetch-location-database.sh
 * saves DB-IP Lite City: `xrio/dbip-city-lite.mmdb` in `~/Library/Caches` on
 * macOS; on Linux, and on any other system until it has its own, in
 * `XDG_CACHE_HOME`, or in `~/.cache` when that is unset, empty or relative.
 * Joined as written (`joinedAsWritten`), as the system reads one file by its
 * path and as the script saves it. Refused when it would be made from a
 * relative `home` (`RelativeHome`), or one that holds U+FFFD
 * (`UnreadableFolder`).
 */
export const defaultLocationDatabase = (
  platform: NodeJS.Platform,
  home: string
): Effect.Effect<string, UnusableFolder | Config.ConfigError> =>
  cacheFolder(platform, home).pipe(Effect.map((cache) => joinedAsWritten(cache, "xrio", "dbip-city-lite.mmdb")))

/**
 * Where `xrio browser update` installs builds of Xrio Browser by default,
 * beside the location database in the system's folder for an application's
 * caches, as a download that can be made again is: `xrio/browsers` in
 * `~/Library/Caches` on macOS; on Linux, and on any other system until it
 * has its own, in `XDG_CACHE_HOME`, or in `~/.cache` when that is unset,
 * empty or relative. Nothing keeps a state directory from holding it, as
 * where `XDG_CACHE_HOME` and `XDG_DATA_HOME` are one folder, or where a
 * state directory is named in the folder for caches. Removing the Engine's
 * state deletes `engine.db`, its `-wal` and `-shm` files and `cache`, and
 * nothing else, so it keeps a browser directory unless that is `cache` or
 * inside it. Joined as written, as the location database is. Refused as the
 * location database's default is (`UnusableFolder`).
 */
export const defaultBrowserDirectory = (
  platform: NodeJS.Platform,
  home: string
): Effect.Effect<string, UnusableFolder | Config.ConfigError> =>
  cacheFolder(platform, home).pipe(Effect.map((cache) => joinedAsWritten(cache, "xrio", "browsers")))

/**
 * Where the Engine keeps its state by default, in the system's folder for an
 * application's data: `xrio` in `~/Library/Application Support` on macOS; on
 * Linux, and on any other system until it has its own, such as Windows, in
 * `XDG_DATA_HOME`, or in `~/.local/share` when that is unset, empty or
 * relative. Joined as written, as the config file and the location
 * database are, so that a `..` in the variable reaches the Engine, which
 * reads it as the system does, where the path has reached, as it reads one
 * in a state directory a setting names. Refused when it would be made from
 * a relative `home` (`RelativeHome`), or one that holds U+FFFD
 * (`UnreadableFolder`).
 */
export const defaultStateDirectory = (
  platform: NodeJS.Platform,
  home: string
): Effect.Effect<string, UnusableFolder | Config.ConfigError> =>
  userFolder(platform, home, { macOS: "Application Support", variable: "XDG_DATA_HOME", fallback: `.local${sep}share` })
    .pipe(Effect.map((data) => joinedAsWritten(data, "xrio")))

/**
 * Where the user's own config file may be, in the order it is looked for in,
 * for a user whose home folder is `home`. On macOS: `~/.config/xrio/xrio.yaml`,
 * as for every system, and then `xrio/xrio.yaml` in `~/Library/Preferences`,
 * its own folder for an application's settings; macOS has no XDG variables
 * of its own. Elsewhere: `xrio/xrio.yaml` in the folder that the XDG Base
 * Directory Specification's `XDG_CONFIG_HOME` names, or in `~/.config` when
 * that is unset, empty or relative. Never in the default state directory, so
 * that removing the Engine's state to start over keeps the user's settings.
 * Refused when one would be made from a relative `home` (`RelativeHome`),
 * or from a folder that holds U+FFFD (`UnreadableFolder`).
 */
export const userConfigFiles = (
  platform: NodeJS.Platform,
  home: string
): Effect.Effect<ReadonlyArray<string>, UnusableFolder | Config.ConfigError> =>
  platform === "darwin"
    ? Effect.all([
      inHome(home, [".config", "xrio", "xrio.yaml"], Option.none()),
      inHome(home, ["Library", "Preferences", "xrio", "xrio.yaml"], Option.none())
    ])
    : xdgFolder({ variable: "XDG_CONFIG_HOME", fallback: ".config" }, home).pipe(
      Effect.map((settings) => [joinedAsWritten(settings, "xrio", "xrio.yaml")])
    )
