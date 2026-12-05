// SPDX-License-Identifier: AGPL-3.0-only
import { NodeFfi } from "@xrio-dev/engine"
import { Effect, PlatformError } from "effect"
import { lstat } from "node:fs/promises"
import { win32 } from "node:path"

// On Windows, a file moved to a name in the same folder only where nothing
// has that name yet, in one step, through `node:ffi`: Node's `rename`
// replaces what is there, and a hard link gives the file a second name until
// the first is removed, which Windows' private folders refuse, since a file's
// names share one access list.

// What `node:ffi` takes for `MoveFileExW` of `kernel32.dll`: the two paths, as
// UTF-16 ending in a zero, and its flags.
const signatures = { MoveFileExW: { arguments: ["buffer", "buffer", "uint32"], return: "int32" } } as const

/** `MoveFileExW`, as `node:ffi` opens it by the signature above. */
type MoveFunction = (from: Buffer, to: Buffer, flags: number) => number

/** The part of `node:ffi` used here, which Node 24's types, the ones the packages compile against, do not declare. */
interface Ffi {
  readonly dlopen: (
    path: string,
    given: typeof signatures
  ) => { readonly functions: { readonly MoveFileExW: MoveFunction } }
}

const hasFfi = (module: object | undefined): module is Ffi =>
  module !== undefined && "dlopen" in module && typeof module.dlopen === "function"

/** `MoveFileExW`, opened once a process. */
let opened: MoveFunction | undefined

/** A failure of the move as the file system's, so that a caller tells a name taken from a file gone. */
const failure = (tag: "AlreadyExists" | "NotFound" | "Unknown", path: string, description: string) =>
  PlatformError.systemError({
    _tag: tag,
    module: "WindowsMove",
    method: "moveWithoutReplacing",
    pathOrDescriptor: path,
    description
  })

/** Whether an entry is at `path`, absolute, read by its extended form, as Windows does not normalize it. */
const exists = (path: string) => Effect.promise(() => lstat(win32.toNamespacedPath(path)).then(() => true, () => false))

/**
 * Moves the file at `from` to `to`, absolute paths on one volume, in one
 * step, failing with `AlreadyExists` where an entry has the name `to`
 * already, which it leaves as it is, and with `NotFound` where `from` is
 * gone: Windows' `MoveFileExW` without `MOVEFILE_REPLACE_EXISTING`, which
 * renames the file, so that a reader of `to` finds the whole file or none,
 * and the file never has two names. `node:ffi` gives no way to read Windows'
 * own error, so a failed move is told by what is at the two paths after it.
 * The file keeps its access list, which in one folder is the list that
 * folder passes on. For Windows alone; a Node without `node:ffi` fails,
 * naming the release needed.
 */
export const moveWithoutReplacing = Effect.fn("WindowsMove.moveWithoutReplacing")(function*(from: string, to: string) {
  if (opened === undefined) {
    const module = NodeFfi.load()
    if (!hasFfi(module)) {
      return yield* failure(
        "Unknown",
        to,
        `on Windows, xrio needs Node ${NodeFfi.firstRelease} or later, and this is Node ${process.versions.node}: it `
          + "places the key file through Node's node:ffi, which this Node does not have"
      )
    }
    const { dlopen } = module
    opened = yield* Effect.try({
      try: () => dlopen("kernel32.dll", signatures).functions.MoveFileExW,
      catch: (cause) => failure("Unknown", to, `Windows' file functions could not be opened: ${String(cause)}`)
    })
  }
  const move = opened
  const moved = yield* Effect.try({
    try: () =>
      move(
        Buffer.from(`${win32.toNamespacedPath(from)}\0`, "utf16le"),
        Buffer.from(`${win32.toNamespacedPath(to)}\0`, "utf16le"),
        0
      ),
    catch: (cause) => failure("Unknown", to, `moving ${from} there failed: ${String(cause)}`)
  })
  if (moved !== 0) return undefined
  if (yield* exists(to)) return yield* failure("AlreadyExists", to, "an entry has its name already")
  if (!(yield* exists(from))) return yield* failure("NotFound", from, "it is gone")
  return yield* failure("Unknown", to, `Windows did not move ${from} there`)
})
