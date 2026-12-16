// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Node's compile cache for `xrio`'s own modules, so that a command after the
 * first does not compile them again: most of a short command's time is
 * otherwise spent compiling and evaluating them. It reads only Node's own
 * modules, since nothing imported before the cache is on is cached.
 *
 * @module
 */
import { enableCompileCache } from "node:module"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"

/**
 * The folder Node keeps `xrio`'s compile cache in, in the user's own folder
 * for caches as `xrio` uses it for the location database: on macOS
 * `~/Library/Caches/xrio/node-compile-cache`; on Windows
 * `xrio\NodeCompileCache` in `LOCALAPPDATA`, beside `xrio\Cache`, whose
 * folder `xrio` opens private, and none where `LOCALAPPDATA` is not a full
 * path; elsewhere `xrio/node-compile-cache` in `XDG_CACHE_HOME`, or in
 * `~/.cache` when that is unset, empty or relative. Node keeps a folder in
 * it for each of its releases.
 */
export const compileCacheFolder = (
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>>,
  home: string
): string | undefined => {
  if (platform === "darwin") return join(home, "Library", "Caches", "xrio", "node-compile-cache")
  if (platform === "win32") {
    const local = env["LOCALAPPDATA"]
    return local !== undefined && isAbsolute(local) ? join(local, "xrio", "NodeCompileCache") : undefined
  }
  const cache = env["XDG_CACHE_HOME"]
  return join(cache !== undefined && isAbsolute(cache) ? cache : join(home, ".cache"), "xrio", "node-compile-cache")
}

/**
 * Turns Node's compile cache on for the modules this process loads from now
 * on, in `compileCacheFolder`. Node writes it as the process exits. Where
 * the user set `NODE_COMPILE_CACHE`, the cache is already on in that folder,
 * and where `NODE_DISABLE_COMPILE_CACHE`, it stays off: Node says so, and
 * this changes neither. A folder Node cannot make leaves the cache off, and
 * the command runs as it would without it.
 */
export const enable = (): void => {
  const folder = compileCacheFolder(process.platform, process.env, homedir())
  if (folder !== undefined) enableCompileCache(folder)
}
