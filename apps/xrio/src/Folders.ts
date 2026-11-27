// SPDX-License-Identifier: AGPL-3.0-only
import { Config, Option } from "effect"
import { isAbsolute, join, sep } from "node:path"

/**
 * `base` and `parts` joined as written, not normalized, as the system reads a
 * path, so that `..` after a symbolic link in `base`, as in a variable the
 * user set, goes up from where the link leads; and with no second separator
 * after one `base` ends with, as at the root. An empty `base` gives a path
 * from the root, as a shell reads `~/` with an empty `HOME`.
 */
export const joinedAsWritten = (base: string, ...parts: ReadonlyArray<string>): string =>
  [base.endsWith(sep) ? base.slice(0, -1) : base, ...parts].join(sep)

/**
 * The directory the XDG Base Directory Specification's variable
 * `where.variable` names, or `where.fallback` in the home folder, `home`,
 * when it is unset, empty or relative, which the specification says to
 * ignore.
 */
const xdgFolder = (
  where: { readonly variable: string; readonly fallback: string },
  home: string
): Config.Config<string> =>
  Config.option(Config.String(where.variable)).pipe(
    Config.map((value) =>
      Option.getOrElse(Option.filter(value, isAbsolute), () => joinedAsWritten(home, where.fallback))
    )
  )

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
): Config.Config<string> =>
  platform === "darwin" ? Config.succeed(joinedAsWritten(home, "Library", where.macOS)) : xdgFolder(where, home)

/**
 * Where the location database is by default, in the system's folder for an
 * application's caches, where packages/engine/tools/fetch-location-database.sh
 * saves DB-IP Lite City: `xrio/dbip-city-lite.mmdb` in `~/Library/Caches` on
 * macOS; on Linux, and on any other system until it has its own, in
 * `XDG_CACHE_HOME`, or in `~/.cache` when that is unset, empty or relative.
 * Joined as written (`joinedAsWritten`), as the system reads one file by its
 * path and as the script saves it.
 */
export const defaultLocationDatabase = (platform: NodeJS.Platform, home: string): Config.Config<string> =>
  userFolder(platform, home, { macOS: "Caches", variable: "XDG_CACHE_HOME", fallback: ".cache" }).pipe(
    Config.map((cache) => joinedAsWritten(cache, "xrio", "dbip-city-lite.mmdb"))
  )

/**
 * Where the Engine keeps its state by default, in the system's folder for an
 * application's data: `xrio` in `~/Library/Application Support` on macOS; on
 * Linux, and on any other system until it has its own, such as Windows, in
 * `XDG_DATA_HOME`, or in `~/.local/share` when that is unset, empty or
 * relative. Joined with the platform's join, which normalizes, as the Engine
 * joins the database, its log and the cache inside it: a `..` in the
 * variable is read by its text, so that the Engine opens the files of the
 * folder it made.
 */
export const defaultStateDirectory = (platform: NodeJS.Platform, home: string): Config.Config<string> =>
  userFolder(platform, home, { macOS: "Application Support", variable: "XDG_DATA_HOME", fallback: `.local${sep}share` })
    .pipe(Config.map((data) => join(data, "xrio")))

/**
 * Where the user's own config file may be, in the order it is looked for in,
 * for a user whose home folder is `home`. On macOS: `~/.config/xrio/xrio.yaml`,
 * as for every system, and then `xrio/xrio.yaml` in `~/Library/Preferences`,
 * its own folder for an application's settings; macOS has no XDG variables
 * of its own. Elsewhere: `xrio/xrio.yaml` in the folder that the XDG Base
 * Directory Specification's `XDG_CONFIG_HOME` names, or in `~/.config` when
 * that is unset, empty or relative. Never in the default state directory, so
 * that removing the Engine's state to start over keeps the user's settings.
 */
export const userConfigFiles = (platform: NodeJS.Platform, home: string): Config.Config<ReadonlyArray<string>> =>
  platform === "darwin"
    ? Config.succeed([
      joinedAsWritten(home, ".config", "xrio", "xrio.yaml"),
      joinedAsWritten(home, "Library", "Preferences", "xrio", "xrio.yaml")
    ])
    : xdgFolder({ variable: "XDG_CONFIG_HOME", fallback: ".config" }, home).pipe(
      Config.map((settings) => [joinedAsWritten(settings, "xrio", "xrio.yaml")])
    )
