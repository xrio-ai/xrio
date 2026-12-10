// SPDX-License-Identifier: AGPL-3.0-only
import { AccessList, WindowsEntryCalls } from "@xrio-dev/engine"
import { Effect, FileSystem } from "effect"
import { resolve, sep } from "node:path"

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

/**
 * Runs `effect` with Windows' calls about an entry, the ones it is given,
 * but for those `change` makes otherwise, as `onFileSystem` does for the
 * file system: on Windows, the Engine's and `xrio`'s own files and the
 * folders Storage judges are read through these, not through `lstat` or
 * `stat`.
 */
export const onEntryCalls = <A, E, R>(
  change: (live: WindowsEntryCalls.Calls) => Partial<WindowsEntryCalls.Calls>,
  effect: Effect.Effect<A, E, R>
) =>
  Effect.gen(function*() {
    const live = yield* WindowsEntryCalls.Calls
    const changed = change(live)
    return yield* Effect.provideService(effect, WindowsEntryCalls.Calls, {
      read: changed.read ?? live.read,
      makePrivateFolder: changed.makePrivateFolder ?? live.makePrivateFolder
    })
  })

/** A change to how an entry is read, on every system: to the file system's calls, and to Windows' own. */
export interface EntryReadChange {
  readonly fileSystem: (live: FileSystem.FileSystem) => Partial<FileSystem.FileSystem>
  readonly entryCalls: (live: WindowsEntryCalls.Calls) => Partial<WindowsEntryCalls.Calls>
}

/**
 * `path` as a read of it is compared: resolved, with no `\\?\` before it,
 * which Windows' extended form adds, and on Windows in one letter case, as
 * its file systems read a name.
 */
const comparable = (path: string) => {
  const resolved = resolve(path.startsWith("\\\\?\\") ? path.slice(4) : path)
  return process.platform === "win32" ? resolved.toLowerCase() : resolved
}

/**
 * Each read of the entry at `path` made through `around`, which may run
 * something before it, slow it or give something else: its `lstat`, or its
 * `stat` where `call` says so, and on Windows its read through one handle
 * (`WindowsEntryCalls.Calls`), the one each system makes of it.
 */
export const aroundEntryRead = (
  path: string,
  around: <A, E>(read: Effect.Effect<A, E>) => Effect.Effect<A, E>,
  call: "lstat" | "stat" = "lstat"
): EntryReadChange => {
  const target = comparable(path)
  const isTarget = (given: string) => comparable(given) === target
  return {
    fileSystem: (live) => ({
      [call]: (given: string) => (isTarget(given) ? around(live[call](given)) : live[call](given))
    }),
    entryCalls: (live) => ({
      read: (given, limit) => (isTarget(given) ? around(live.read(given, limit)) : live.read(given, limit))
    })
  }
}

/**
 * The first of Windows' reads through one handle
 * (`WindowsEntryCalls.Calls`) of the entry at `path` or of a folder above
 * it made through `around`, and every other read as given: so that the read
 * `around` changes is whichever of them begins first, as the read of a
 * folder's parent that judging the folder makes before its own.
 */
export const aroundFirstReadOnPath = (
  path: string,
  around: <A, E>(read: Effect.Effect<A, E>) => Effect.Effect<A, E>
) => {
  const target = comparable(path)
  const isOnPath = (given: string) => {
    const read = comparable(given)
    return target === read || target.startsWith(read.endsWith(sep) ? read : `${read}${sep}`)
  }
  let first = true
  return (live: WindowsEntryCalls.Calls): Partial<WindowsEntryCalls.Calls> => ({
    read: (given, limit) => {
      if (!first || !isOnPath(given)) return live.read(given, limit)
      first = false
      return around(live.read(given, limit))
    }
  })
}

/** Runs `effect` with `change` made to how entries are read (`aroundEntryRead`). */
export const onEntryReads = <A, E, R>(change: EntryReadChange, effect: Effect.Effect<A, E, R>) =>
  onFileSystem(change.fileSystem, onEntryCalls(change.entryCalls, effect))

/** Why each read `readsFailing` makes fail fails. */
export const readFailedReason = "this user may not read its access list"

/**
 * Windows' reads of the entry at `path` through one handle
 * (`WindowsEntryCalls.Calls`) failing, as where this user may not read its
 * access list (`readFailedReason`), with `failed` counting each; every other entry
 * read as before. The entry itself stays there: a stand-in for a refusal the
 * runner cannot make, since its elevated process opens a file whose data
 * this user is denied.
 */
export const readsFailing = (path: string, failed: { count: number }) => {
  const target = comparable(path)
  return (live: WindowsEntryCalls.Calls): Partial<WindowsEntryCalls.Calls> => ({
    read: (given, limit) =>
      comparable(given) === target
        ? Effect.suspend(() => {
          failed.count++
          return Effect.fail(new AccessList.AccessListUnavailable({ path: given, reason: readFailedReason }))
        })
        : live.read(given, limit)
  })
}
