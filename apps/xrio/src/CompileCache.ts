// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Node's compile cache for `xrio`'s own modules, so that a command after the
 * first does not compile them again: most of a short command's time is
 * otherwise spent compiling and evaluating them. Nothing imported before the
 * cache is on is cached, so in the package's bundle this module loads only
 * Node's own modules and the contract's rules for paths, which import
 * nothing. Run from the source, Node follows the contract's main entry
 * instead, and loads the rest of the contract, Effect among it, before the
 * cache is on.
 *
 * @module
 */
import { enableCompileCache } from "node:module"
import { homedir } from "node:os"
import { isFullyQualifiedOn, joinedAsWrittenOn } from "xrio-contract"

/**
 * The folder Node keeps `xrio`'s compile cache in, in the user's own folder
 * for caches as `xrio` uses it for the location database: on macOS
 * `Library/Caches/xrio/node-compile-cache` in the home folder; on Windows
 * `xrio\NodeCompileCache` in `LOCALAPPDATA`, beside `xrio\Cache`, whose
 * folder `xrio` opens private; elsewhere `xrio/node-compile-cache` in
 * `XDG_CACHE_HOME`, or in `.cache` in the home folder when that is unset,
 * empty or not fully qualified. Each folder it is made from must be fully
 * qualified (`isFullyQualifiedOn`), as `xrio`'s other folders must, so that
 * none is read from the working directory or the current drive: with none
 * so, there is no folder. `home` is asked only when the folder is made from
 * it, and gives none where it cannot be read. Node keeps a folder in it for
 * each of its releases.
 */
export const compileCacheFolder = (
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>>,
  home: () => string | undefined
): string | undefined => {
  const qualified = (folder: string | undefined) =>
    folder !== undefined && isFullyQualifiedOn(platform, folder) ? folder : undefined
  if (platform === "win32") {
    const local = qualified(env["LOCALAPPDATA"])
    return local === undefined ? undefined : joinedAsWrittenOn(platform, local, "xrio", "NodeCompileCache")
  }
  const cache = qualified(env["XDG_CACHE_HOME"])
  if (platform !== "darwin" && cache !== undefined) {
    return joinedAsWrittenOn(platform, cache, "xrio", "node-compile-cache")
  }
  const user = qualified(home())
  if (user === undefined) return undefined
  return platform === "darwin"
    ? joinedAsWrittenOn(platform, user, "Library", "Caches", "xrio", "node-compile-cache")
    : joinedAsWrittenOn(platform, user, ".cache", "xrio", "node-compile-cache")
}

/**
 * Turns Node's compile cache on for the modules this process loads from now
 * on, in `compileCacheFolder`, where there is one, for the environment
 * `env` and the home folder `lookUpHome` gives, which is asked only where
 * the folder is made from it; one it cannot give, as for an account the
 * system names no home for, leaves the cache off. Node writes the cache as
 * the process exits. Where the user set `NODE_COMPILE_CACHE` to a value that
 * is not empty, or set `NODE_DISABLE_COMPILE_CACHE` to anything, even empty,
 * Node has read it as it started,
 * and this does nothing, so that a cache the user turned off, or named a
 * folder for that Node cannot use, is not written here instead. A folder
 * Node cannot make leaves the cache off, and the command runs as it would
 * without it.
 */
export const enable = (
  env: Readonly<Record<string, string | undefined>> = process.env,
  lookUpHome: () => string = homedir
): void => {
  const named = env["NODE_COMPILE_CACHE"]
  if ((named !== undefined && named !== "") || env["NODE_DISABLE_COMPILE_CACHE"] !== undefined) return
  const home = () => {
    try {
      return lookUpHome()
    } catch {
      return undefined
    }
  }
  const folder = compileCacheFolder(process.platform, env, home)
  if (folder !== undefined) enableCompileCache(folder)
}
