// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, FileSystem } from "effect"
import { realpath } from "node:fs/promises"
import { join } from "node:path"
import * as Storage from "../src/Storage.ts"

/**
 * `path` as the system resolves it, as the Engine opens a state directory
 * (`Storage.openStateDirectory`): Node's `fs.promises.realpath`, since
 * Effect's `realPath` reads a `..` by the path's text, as one in `TMPDIR`
 * after a link would be.
 */
export const systemPath = (path: string) => Effect.promise(() => realpath(path))

/**
 * A state directory not made yet, `state` in a new folder removed when the
 * scope closes, for the Engine to make, private from the call that makes
 * it: on Windows a folder that was already there is used only where it is
 * private already, which a new folder made by Node, taking its list from the
 * user's temporary folder, is not.
 */
export const newStateDirectory = Effect.map(
  Effect.flatMap(FileSystem.FileSystem, (fileSystem) => fileSystem.makeTempDirectoryScoped()),
  (folder) => join(folder, "state")
)

/**
 * A state directory Storage has made, as `newStateDirectory` gives it, and
 * as the system resolves it: for a case that puts something in it before
 * the Engine opens it, which on Windows takes only what a private folder
 * holds.
 */
export const openedStateDirectory = Effect.flatMap(
  newStateDirectory,
  (directory) => Storage.openStateDirectory(directory)
)
