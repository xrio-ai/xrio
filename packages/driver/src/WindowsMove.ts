// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, PlatformError } from "effect"
import { lstat } from "node:fs/promises"
import { win32 } from "node:path"
import type { Functions } from "xrio-contract/windows"

/** Windows' `MoveFileExW`, as `node:ffi` opens it by the contract's signature (`Functions`). */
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
export const wideName = (path: string) => Buffer.from(`${win32.toNamespacedPath(path)}\0`, "utf16le")

/**
 * Whether a look at `path`, absolute, by its extended form, as Windows does
 * not normalize it, finds an entry: false where the look fails for any
 * reason, a refused one included.
 */
const exists = Effect.fn("WindowsMove.exists")((path: string) =>
  Effect.promise(() => lstat(win32.toNamespacedPath(path)).then(() => true, () => false))
)

/**
 * Moves the entry at `from` to `to`, absolute paths on one volume, in one
 * step, through `move`, Windows' `MoveFileExW` asked with no flags, which
 * never replaces an entry at `to`, where Node's `rename` asks Windows to
 * replace a file there. Fails with `AlreadyExists` where a look finds an
 * entry at `to`, which it leaves as it is; with `NotFound` where a look at
 * `from` finds nothing, or fails, as when it is refused; and with `Unknown`
 * otherwise. `node:ffi` gives no way to read Windows' own error, so a failed
 * move is told by those looks after it. A file moved keeps its access list,
 * which in one folder is the list that folder passes on. How `move` is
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
  if (!(yield* exists(from))) return yield* failure("NotFound", from, "it is gone, or cannot be looked at")
  return yield* failure("Unknown", to, `Windows did not move ${from} there`)
})
