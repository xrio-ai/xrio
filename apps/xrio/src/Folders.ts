// SPDX-License-Identifier: AGPL-3.0-only
import { Config, Effect, Option, Result } from "effect"
import {
  dataVariableOf,
  defaultStateDirectory as defaultStateDirectoryOf,
  environmentVariable,
  homeVariableOf,
  isFullyQualifiedOn,
  joinedAsWrittenOn,
  localAppDataFolder,
  localAppDataVariable,
  RelativeHome,
  replacementCharacter,
  replacementMeaning,
  UnreadableFolder,
  type UnusableFolder
} from "xrio-contract"

/**
 * `base` and `parts` joined as written, not normalized, as the system reads a
 * path, so that `..` after a symbolic link in `base`, as in a variable the
 * user set, goes up from where the link leads; and with no second separator
 * after one `base` ends with, as at the root.
 */
export const joinedAsWritten = (base: string, ...parts: ReadonlyArray<string>): string =>
  joinedAsWrittenOn(process.platform, base, ...parts)

/**
 * U+FFFD, the character Node puts in place of bytes it cannot read as UTF-8,
 * as the contract defines it with the two refusals of a folder that holds it
 * or is made from a relative home (`RelativeHome`, `UnreadableFolder`). A
 * file whose real name holds U+FFFD cannot be named: a limit.
 */
export { replacementCharacter }

/** Why a path holding U+FFFD is refused, as a clause after it: `which stands for ...`. */
export const notUtf8 = `which stands for ${replacementMeaning}`

/**
 * On `platform`, why `path`, as a setting or `--config` writes it, is read
 * from a folder no setting names: on Windows, one from a drive's own current
 * folder, as `C:folder`, or from the current drive's root, as `\folder`,
 * which Windows reads from what this process happens to keep for that drive,
 * so that no folder it is made absolute from would be the one meant;
 * `undefined` for any other path, and on every other system. It is asked of
 * the path as written, never of what it is made absolute as or found as by
 * its name alone, either of which would hide its form.
 */
export const readFromCurrentDrive = (path: string, platform: NodeJS.Platform): string | undefined =>
  platform === "win32" && (/^[A-Za-z]:(?![\\/])/u.test(path) || /^[\\/](?![\\/])/u.test(path))
    ? "it is not fully qualified, so Windows would read it from this process's current folder on that drive, or "
      + "from the root of its current drive: name it in full, as C:\\folder"
    : undefined

/**
 * Why a folder `xrio` makes from the home folder, an XDG variable or
 * `LOCALAPPDATA` cannot be made, as the contract defines it.
 */
export type { UnusableFolder }

/**
 * `parts` in the home folder, `home`, on `platform`, joined as written;
 * refused when `home` is not an absolute path, as an empty or relative one
 * is, or on Windows one that is not fully qualified (`isFullyQualifiedOn`),
 * rather than read from the working directory or the current drive, and
 * when it holds U+FFFD (`UnreadableFolder`), either naming the home's
 * variable (`homeVariableOf`). `variable` is the variable that would have
 * been used instead, if any.
 */
export const inHome = (
  platform: NodeJS.Platform,
  home: string,
  parts: ReadonlyArray<string>,
  variable: Option.Option<string>
): Effect.Effect<string, UnusableFolder> =>
  !isFullyQualifiedOn(platform, home)
    ? Effect.fail(new RelativeHome({ variable: homeVariableOf(platform), insteadOf: variable }))
    : home.includes(replacementCharacter)
    ? Effect.fail(new UnreadableFolder({ variable: homeVariableOf(platform), insteadOf: variable }))
    : Effect.succeed(joinedAsWrittenOn(platform, home, ...parts))

/**
 * The directory the XDG Base Directory Specification's variable
 * `where.variable` names, or `where.fallback` in the home folder, `home`,
 * when it is unset, empty or relative, which the specification says to
 * ignore; refused when that would be made from a relative `home`, and when
 * the folder it is made from holds U+FFFD (`UnreadableFolder`).
 */
const xdgFolder = (
  where: { readonly variable: string; readonly fallback: string },
  platform: NodeJS.Platform,
  home: string
): Effect.Effect<string, UnusableFolder | Config.ConfigError> =>
  Effect.gen(function*() {
    const value = Option.filter(
      yield* Config.option(Config.String(where.variable)),
      (folder) => isFullyQualifiedOn(platform, folder)
    )
    if (Option.isNone(value)) return yield* inHome(platform, home, [where.fallback], Option.some(where.variable))
    // Checked here, where the variable is known, so that the refusal names it.
    if (value.value.includes(replacementCharacter)) {
      return yield* new UnreadableFolder({ variable: where.variable, insteadOf: Option.none() })
    }
    return value.value
  })

/**
 * Windows' folder for an application's data kept on this machine alone, as
 * the contract makes it (`localAppDataFolder` of `xrio-contract`): the one
 * `LOCALAPPDATA` names when it is fully qualified, or `AppData\Local` in
 * the home folder.
 */
const localAppData = (home: string): Effect.Effect<string, UnusableFolder | Config.ConfigError> =>
  Effect.gen(function*() {
    const made = localAppDataFolder({ home, localAppData: yield* environmentVariable("win32", localAppDataVariable) })
    return Result.isSuccess(made) ? made.success.path : yield* made.failure
  })

/**
 * `xrio`'s own folder for caches, for a user whose home folder is `home`:
 * `xrio` in `~/Library/Caches` on macOS; `xrio\Cache` in Windows' folder
 * for data kept on this machine (`localAppData`), beside the default state
 * directory, `xrio\State`, so that removing the Engine's state keeps it;
 * on Linux, and on any other system until it has its own, `xrio` in
 * `XDG_CACHE_HOME`, or in `~/.cache` when that is unset, empty or relative,
 * which the XDG Base Directory Specification says to ignore. The location
 * database's default is in it, and on Linux and macOS the browser
 * directory's.
 */
const cacheFolder = (
  platform: NodeJS.Platform,
  home: string
): Effect.Effect<string, UnusableFolder | Config.ConfigError> =>
  platform === "darwin"
    ? inHome(platform, home, ["Library", "Caches", "xrio"], Option.none())
    : platform === "win32"
    ? Effect.map(localAppData(home), (folder) => joinedAsWrittenOn(platform, folder, "xrio", "Cache"))
    : Effect.map(
      xdgFolder({ variable: "XDG_CACHE_HOME", fallback: ".cache" }, platform, home),
      (folder) => joinedAsWrittenOn(platform, folder, "xrio")
    )

/**
 * Where the location database is by default, `dbip-city-lite.mmdb` in
 * `xrio`'s folder for caches (`cacheFolder`), where
 * packages/engine/tools/fetch-location-database.sh saves DB-IP Lite City on
 * macOS and Linux: `xrio/dbip-city-lite.mmdb` in `~/Library/Caches` on
 * macOS; `xrio\Cache\dbip-city-lite.mmdb` in `LOCALAPPDATA` on Windows;
 * on Linux, and on any other system until it has its own, in
 * `XDG_CACHE_HOME`, or in `~/.cache` when that is unset, empty or relative.
 * Joined as written (`joinedAsWritten`), as the system reads one file by its
 * path and as the script saves it. Refused when it would be made from a
 * relative `home`, on Windows one that is not fully qualified
 * (`RelativeHome`), or from a home, an XDG variable or `LOCALAPPDATA` that
 * holds U+FFFD (`UnreadableFolder`).
 */
export const defaultLocationDatabase = (
  platform: NodeJS.Platform,
  home: string
): Effect.Effect<string, UnusableFolder | Config.ConfigError> =>
  cacheFolder(platform, home).pipe(Effect.map((cache) => joinedAsWrittenOn(platform, cache, "dbip-city-lite.mmdb")))

/**
 * Where `xrio browser update` installs builds of Xrio Browser by default,
 * as a download that can be made again is: `browsers` beside the location
 * database in `xrio`'s folder for caches (`cacheFolder`), `xrio/browsers`
 * in `~/Library/Caches` on macOS, and on Linux, and on any other system
 * until it has its own, in `XDG_CACHE_HOME`, or in `~/.cache` when that is
 * unset, empty or relative; on Windows `xrio\Browsers` in `LOCALAPPDATA`,
 * beside the folder for caches, `xrio\Cache`, and not in it: there a folder
 * `xrio` opens private may hold nothing with an access list of its own, and
 * the browser directory and the location database's folder are each opened
 * so, so neither may hold the other. On Linux and macOS nothing keeps a
 * state directory from holding it, as where `XDG_CACHE_HOME` and
 * `XDG_DATA_HOME` are one folder, or where a state directory is named in
 * the folder for caches; on Windows a state directory that holds it is
 * refused at its next open, since the browser directory has an access list
 * of its own. Removing the Engine's state deletes `engine.db`, its `-wal`
 * and `-shm` files and `cache`, and nothing else, so it keeps a browser
 * directory unless that is `cache` or inside it. Joined as written, as the
 * location database is. Refused as the location database's default is
 * (`UnusableFolder`).
 */
export const defaultBrowserDirectory = (
  platform: NodeJS.Platform,
  home: string
): Effect.Effect<string, UnusableFolder | Config.ConfigError> =>
  platform === "win32"
    ? Effect.map(localAppData(home), (folder) => joinedAsWrittenOn(platform, folder, "xrio", "Browsers"))
    : cacheFolder(platform, home).pipe(Effect.map((cache) => joinedAsWrittenOn(platform, cache, "browsers")))

/**
 * Where `xrio browser widevine download` puts Google's Widevine module, as a
 * download that can be made again is: `widevine` beside the browser
 * directory's default in `xrio`'s folder for caches (`cacheFolder`), in
 * `XDG_CACHE_HOME`, or in `~/.cache` when that is unset, empty or relative.
 * Linux alone, the one system whose builds of Xrio Browser load a module
 * the user supplies. Refused as the location database's default is
 * (`UnusableFolder`).
 */
export const defaultWidevineFolder = (home: string): Effect.Effect<string, UnusableFolder | Config.ConfigError> =>
  cacheFolder("linux", home).pipe(Effect.map((cache) => joinedAsWrittenOn("linux", cache, "widevine")))

/**
 * The folder Google Chrome's package on Linux puts its Widevine module in,
 * beside the browser, which `xrio browser widevine copy` copies from.
 */
export const chromePackageWidevineFolder = "/opt/google/chrome/WidevineCdm"

/**
 * The folder of Google Chrome's own updates of its Widevine module on
 * Linux, which holds a folder for each version, and which `xrio browser
 * widevine copy` copies from: `WidevineCdm` in its user data directory,
 * `google-chrome` in the folder the XDG Base Directory Specification's
 * `XDG_CONFIG_HOME` names, or in `~/.config` when that is unset, empty or
 * relative.
 */
export const chromeUpdatesWidevineFolder = Effect.fn("Folders.chromeUpdatesWidevineFolder")(function*(home: string) {
  const settings = yield* xdgFolder({ variable: "XDG_CONFIG_HOME", fallback: ".config" }, "linux", home)
  return joinedAsWrittenOn("linux", settings, "google-chrome", "WidevineCdm")
})

/**
 * Where the Engine keeps its state by default, in the system's folder for an
 * application's data, as the contract defines it once for the Engine and
 * its clients (`defaultStateDirectory` of `xrio-contract`): `xrio` in
 * `~/Library/Application Support` on macOS; `xrio\State` in `LOCALAPPDATA`
 * on Windows, read here on Windows alone, or in `AppData\Local` in the home
 * folder when that is unset, empty or not fully qualified; on Linux, and on
 * any other system until it has its own, in `XDG_DATA_HOME`, read here on
 * such a system alone, or in `~/.local/share` when that is unset, empty or
 * relative. Joined as written, as the config file and the location
 * database are, so that a `..` in the variable reaches the Engine, which
 * reads it as the system does, where the path has reached, as it reads one
 * in a state directory a setting names. Refused when it would be made from
 * a relative `home` (`RelativeHome`), or one that holds U+FFFD
 * (`UnreadableFolder`).
 */
export const defaultStateDirectory: (
  platform: NodeJS.Platform,
  home: string
) => Effect.Effect<string, UnusableFolder | Config.ConfigError> = Effect.fn("Folders.defaultStateDirectory")(
  function*(platform: NodeJS.Platform, home: string) {
    // Each system's own variable alone, so that one it does not read cannot fail the read.
    const variable = dataVariableOf(platform)
    const value = variable === undefined ? undefined : yield* environmentVariable(platform, variable)
    const made = defaultStateDirectoryOf({
      platform,
      home,
      dataHome: platform === "win32" ? undefined : value,
      localAppData: platform === "win32" ? value : undefined
    })
    return Result.isSuccess(made) ? made.success.path : yield* made.failure
  }
)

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
      inHome(platform, home, [".config", "xrio", "xrio.yaml"], Option.none()),
      inHome(platform, home, ["Library", "Preferences", "xrio", "xrio.yaml"], Option.none())
    ])
    : xdgFolder({ variable: "XDG_CONFIG_HOME", fallback: ".config" }, platform, home).pipe(
      Effect.map((settings) => [joinedAsWrittenOn(platform, settings, "xrio", "xrio.yaml")])
    )

/**
 * The variables the home folder and the default folders above are read
 * from on `platform`: the home folder's (`homeVariableOf`), and those the
 * folders are read from. macOS reads none of the latter, since its folders
 * are all in the home folder. Windows reads `LOCALAPPDATA` for the
 * state directory and the folder for caches, and `XDG_CONFIG_HOME` for the
 * config file. Any other system reads `XDG_DATA_HOME`, `XDG_CACHE_HOME`
 * and `XDG_CONFIG_HOME`.
 */
export const defaultFolderVariables = (platform: NodeJS.Platform): ReadonlyArray<string> => [
  homeVariableOf(platform),
  ...(platform === "darwin"
    ? []
    : platform === "win32"
    ? [localAppDataVariable, "XDG_CONFIG_HOME"]
    : ["XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"])
]
