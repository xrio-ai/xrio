// SPDX-License-Identifier: AGPL-3.0-only
import * as WindowsMove from "@xrio-ai/driver/WindowsMove"
import { NodeFfi } from "@xrio-ai/engine/Settings"
import { Effect, PlatformError } from "effect"

// On Windows, a file moved to a name in the same folder only where nothing
// has that name yet, in one step, through `node:ffi`: Node's `rename`
// replaces what is there, and a hard link gives the file a second name until
// the first is removed, which Windows' private folders refuse, since a file's
// names share one access list.

// What `node:ffi` takes for `MoveFileExW` of `kernel32.dll`: the two paths, as
// UTF-16 ending in a zero, and its flags.
const signatures = { MoveFileExW: { arguments: ["buffer", "buffer", "uint32"], return: "int32" } } as const

/** The part of `node:ffi` used here, which Node 24's types, the ones the packages compile against, do not declare. */
interface Ffi {
  readonly dlopen: (
    path: string,
    given: typeof signatures
  ) => { readonly functions: { readonly MoveFileExW: WindowsMove.MoveFunction } }
}

const hasFfi = (module: object | undefined): module is Ffi => NodeFfi.offers(module)

/** `MoveFileExW`, opened once a process. */
let opened: WindowsMove.MoveFunction | undefined

/** Why `MoveFileExW` could not be opened, as the move's own failure. */
const unopened = (to: string, description: string) =>
  PlatformError.systemError({
    _tag: "Unknown",
    module: "WindowsMove",
    method: "moveWithoutReplacing",
    pathOrDescriptor: to,
    description
  })

/**
 * Moves the file at `from` to `to`, absolute paths on one volume, in one
 * step, failing with `AlreadyExists` where an entry has the name `to`
 * already, which it leaves as it is, and with `NotFound` where `from` is
 * gone or a look at it fails (the driver's
 * `WindowsMove.moveWithoutReplacing`), so that a reader of `to` finds the
 * whole file or none, and the file never has two names. For Windows alone;
 * a Node without `node:ffi` fails, naming the release needed.
 */
export const moveWithoutReplacing = Effect.fn("WindowsMove.moveWithoutReplacing")(function*(from: string, to: string) {
  if (opened === undefined) {
    const module = NodeFfi.load()
    if (!hasFfi(module)) {
      return yield* unopened(
        to,
        NodeFfi.needed(
          "on Windows, xrio",
          process.versions.node,
          "it places the key file through Node's node:ffi, which this Node does not have"
        )
      )
    }
    const { dlopen } = module
    opened = yield* Effect.try({
      try: () => dlopen("kernel32.dll", signatures).functions.MoveFileExW,
      catch: (cause) => unopened(to, `Windows' file functions could not be opened: ${String(cause)}`)
    })
  }
  return yield* WindowsMove.moveWithoutReplacing(opened, from, to)
})
