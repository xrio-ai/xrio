// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, FileSystem } from "effect"

/**
 * Runs `effect` on the file system it is given, Effect's Node one in a test,
 * but for the calls `change` makes otherwise: a file system that is slow to
 * answer, or whose entries change between two calls.
 */
export const onFileSystem = <A, E, R>(
  change: (live: FileSystem.FileSystem) => Partial<FileSystem.FileSystem>,
  effect: Effect.Effect<A, E, R>
) =>
  Effect.flatMap(
    FileSystem.FileSystem,
    (live) => Effect.provideService(effect, FileSystem.FileSystem, { ...live, ...change(live) })
  )
