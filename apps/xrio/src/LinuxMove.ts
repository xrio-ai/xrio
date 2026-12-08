// SPDX-License-Identifier: AGPL-3.0-only
import { NodeFfi } from "@xrio-dev/engine"
import { Context, Effect, PlatformError } from "effect"
import { lstat } from "node:fs/promises"
import * as PathNaming from "./PathNaming.ts"

// On Linux, a folder renamed to a name only where nothing has that name yet,
// in one step, through `node:ffi`: Node's `rename` replaces an empty folder
// there, and Node has no call that refuses one. The C library's `renameat2`
// with `RENAME_NOREPLACE` does, where the kernel and the file system support
// it; where they do not, it fails, and nothing falls back to a rename that
// could replace.

/** `AT_FDCWD`: a path is read from the working directory, as a whole path is anyway. */
const atWorkingDirectory = -100

/** `RENAME_NOREPLACE`: fail where the new name is taken. */
const noReplace = 1

// What `node:ffi` takes for `renameat2`: each folder's descriptor, each path as
// bytes ending in a zero, and its flags.
const signatures = {
  renameat2: { arguments: ["int32", "buffer", "int32", "buffer", "uint32"], return: "int32" }
} as const

/** `renameat2`, as `node:ffi` opens it by the signature above. */
type RenameFunction = (fromFolder: number, from: Buffer, toFolder: number, to: Buffer, flags: number) => number

/** The part of `node:ffi` used here, which Node 24's types, the ones the packages compile against, do not declare. */
interface Ffi {
  readonly dlopen: (
    path: string,
    given: typeof signatures
  ) => { readonly functions: { readonly renameat2: RenameFunction } }
}

const hasFfi = (module: object | undefined): module is Ffi => NodeFfi.offers(module)

/**
 * The C library `renameat2` is opened from: glibc's, which every Linux x64
 * system Xrio Browser runs on has. Tests name one that is not there, to see
 * the move refused.
 */
export const CLibrary = Context.Reference<string>("xrio/xrio/LinuxMove/CLibrary", { defaultValue: () => "libc.so.6" })

/** `renameat2`, opened once a process for each library. */
const opened = new Map<string, RenameFunction>()

/** A failure of the move as the file system's, so that a caller tells a name taken from any other failure. */
const failure = (tag: "AlreadyExists" | "Unknown", path: string, description: string) =>
  PlatformError.systemError({
    _tag: tag,
    module: "LinuxMove",
    method: "renameWithoutReplacing",
    pathOrDescriptor: path,
    description
  })

/** Whether an entry, a link included, is at `path`. */
const exists = (path: string) => Effect.promise(() => lstat(path).then(() => true, () => false))

/**
 * Renames the entry at `from` to `to`, whole paths in one file system, in
 * one step, failing with `AlreadyExists` where an entry has the name `to`
 * already, which it leaves as it is, and with `Unknown` on any other
 * failure, as where the kernel or the file system does not support the
 * call, or the C library has none: `renameat2` with `RENAME_NOREPLACE`. Node
 * gives no way to read the C library's `errno` through `node:ffi`, so a
 * failed rename is told by what is at `to` after it. `node:ffi` is loaded
 * through the Engine's `NodeFfi.load`, which holds back the warning Node
 * prints as it first loads it, as `WindowsMove` loads it; a Node without
 * `node:ffi` fails, naming the release needed. Its failure, given and
 * recorded on its span, names `from` and `to` as `naming` names them. For
 * Linux alone.
 */
export const renameWithoutReplacing = Effect.fn("LinuxMove.renameWithoutReplacing")(function*(
  from: string,
  to: string,
  naming: PathNaming.PathNaming = PathNaming.asWritten
) {
  return yield* renamed(from, to, naming).pipe(
    Effect.mapError((error) => naming.platformError(naming.platformError(error, to), from))
  )
})

/** The rename `renameWithoutReplacing` makes, in its span, whose failure it names as its `naming` does. */
const renamed = Effect.fnUntraced(function*(from: string, to: string, naming: PathNaming.PathNaming) {
  // `to` names only the failure of a C library that cannot be opened, on a span of its own.
  const call = yield* renameFunction(naming.path(to))
  const result = yield* Effect.try({
    try: () =>
      call(atWorkingDirectory, Buffer.from(`${from}\0`), atWorkingDirectory, Buffer.from(`${to}\0`), noReplace),
    catch: (cause) => failure("Unknown", to, `renaming ${from} there failed: ${String(cause)}`)
  })
  if (result === 0) return undefined
  if (yield* exists(to)) return yield* failure("AlreadyExists", to, "an entry has its name already")
  return yield* failure("Unknown", to, `the system did not rename ${from} there without replacing what is there`)
})

/**
 * Checks that `renameWithoutReplacing` can be made on this Node and this C
 * library, as before anything is read or written for it, and fails as it
 * would where it cannot: so that a caller refuses on a Node without
 * `node:ffi`, as Node 24, before it has done any of its work.
 */
export const ready = Effect.fn("LinuxMove.ready")(function*() {
  yield* renameFunction("")
})

/**
 * `renameat2` of the C library `CLibrary` names, opened once a process, or
 * the failure of a rename to `to` where it cannot be: a Node without
 * `node:ffi`, or a C library that cannot be opened or has none.
 */
const renameFunction = Effect.fn("LinuxMove.renameFunction")(function*(to: string) {
  const library = yield* CLibrary
  let rename = opened.get(library)
  if (rename === undefined) {
    const module = NodeFfi.load()
    if (!hasFfi(module)) {
      return yield* failure(
        "Unknown",
        to,
        NodeFfi.needed(
          "On Linux, xrio",
          process.versions.node,
          "it puts a folder in place without replacing one through Node's node:ffi, which this Node does not have"
        )
      )
    }
    const { dlopen } = module
    rename = yield* Effect.try({
      try: () => dlopen(library, signatures).functions.renameat2,
      catch: (cause) => failure("Unknown", to, `the C library's renameat2 could not be opened: ${String(cause)}`)
    })
    opened.set(library, rename)
  }
  return rename
})
