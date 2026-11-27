// SPDX-License-Identifier: AGPL-3.0-only
import { Effect } from "effect"
import { realpath } from "node:fs/promises"

/**
 * `path` as the system resolves it, as the Engine opens a state directory
 * (`Storage.openStateDirectory`): Node's `fs.promises.realpath`, since
 * Effect's `realPath` reads a `..` by the path's text, as one in `TMPDIR`
 * after a link would be.
 */
export const systemPath = (path: string) => Effect.promise(() => realpath(path))
