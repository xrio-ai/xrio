// SPDX-License-Identifier: MIT
import { Effect, PlatformError } from "effect"
import { lstat } from "node:fs/promises"
import { win32 } from "node:path"
import type { Functions } from "./EntrySecurity.ts"

/** Windows' `MoveFileExW`, as `node:ffi` opens it (`Functions`). */
export type MoveFunction = Functions["kernel"]["MoveFileExW"]

/** A failure of the move as the file system's, so that a caller tells a name taken from an entry gone. */
const failure = (tag: "AlreadyExists" | "NotFound" | "Unknown", path: string, description: string) =>
  PlatformError.systemError({
    _tag: tag,
    module: "WindowsMove",
    method: "moveWithoutReplacing",
    pathOrDescriptor: path,
    description
  })

/** `path` as Windows' wide functions take it: in the extended form, which Node opens as written, ended by a NUL. */
const wideName = (path: string) => Buffer.from(`${win32.toNamespacedPath(path)}\0`, "utf16le")

/** Whether an entry is at `path`, absolute, read by its extended form, as Windows does not normalize it. */
const exists = (path: string) => Effect.promise(() => lstat(win32.toNamespacedPath(path)).then(() => true, () => false))

/**
 * Moves the entry at `from` to `to`, absolute paths on one volume, in one
 * step, through `move`, Windows' `MoveFileExW` asked with no flags, which
 * never replaces an entry at `to`, where Node's `rename` asks Windows to
 * replace a file there. Fails with `AlreadyExists` where an entry has the name
 * `to` already, which it leaves as it is, and with `NotFound` where `from` is
 * gone. `node:ffi` gives no way to read Windows' own error, so a failed move
 * is told by what is at the two paths after it. A file moved keeps its access
 * list, which in one folder is the list that folder passes on. How `move` is
 * opened, and what a caller says where it cannot be, is the caller's.
 */
export const moveWithoutReplacing = Effect.fn("WindowsMove.moveWithoutReplacing")(function*(
  move: MoveFunction,
  from: string,
  to: string
) {
  const moved = yield* Effect.try({
    try: () => move(wideName(from), wideName(to), 0),
    catch: (cause) => failure("Unknown", to, `moving ${from} there failed: ${String(cause)}`)
  })
  if (moved !== 0) return undefined
  if (yield* exists(to)) return yield* failure("AlreadyExists", to, "an entry has its name already")
  if (!(yield* exists(from))) return yield* failure("NotFound", from, "it is gone")
  return yield* failure("Unknown", to, `Windows did not move ${from} there`)
})
