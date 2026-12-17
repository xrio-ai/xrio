// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Windows' system folder, as Windows itself gives it, through `node:ffi`:
 * for the programs `xrio` starts from it by their full path, which no
 * variable of the user's can then move. The workspace's patch of Effect's
 * process spawner copies this read, for the `taskkill.exe` it stops a
 * program with (`patchedDependencies` in `pnpm-workspace.yaml`): a change
 * here is made there too.
 */
import { NodeFfi } from "@xrio-ai/engine/Settings"
import { Effect, Schema } from "effect"

/** The system folder could not be read, and why. */
class SystemFolderUnreadable extends Schema.TaggedError<SystemFolderUnreadable>()("SystemFolderUnreadable", {
  reason: Schema.String
}) {}

// What `node:ffi` takes for `GetSystemDirectoryW` of `kernel32.dll`: a buffer
// for the folder as UTF-16, and its length in characters. `kernel32.dll` is
// one of the libraries Windows maps from its own system folder into every
// process, whatever a search would find, so its name alone opens Windows'
// own.
const signatures = { GetSystemDirectoryW: { arguments: ["buffer", "uint32"], return: "uint32" } } as const

/** `GetSystemDirectoryW`, as `node:ffi` opens it by the signature above. */
type SystemDirectoryFunction = (buffer: Buffer, length: number) => number

/** The part of `node:ffi` used here, which Node 24's types, the ones the packages compile against, do not declare. */
interface Ffi {
  readonly dlopen: (
    path: string,
    given: typeof signatures
  ) => { readonly functions: { readonly GetSystemDirectoryW: SystemDirectoryFunction } }
}

const hasFfi = (module: object | undefined): module is Ffi => NodeFfi.offers(module)

/** `GetSystemDirectoryW`, opened once a process. */
let opened: SystemDirectoryFunction | undefined

/** Opens `GetSystemDirectoryW`, or says why it cannot be. */
const open = Effect.fn("WindowsSystem.open")(function*() {
  if (opened !== undefined) return opened
  const module = NodeFfi.load()
  if (!hasFfi(module)) return yield* new SystemFolderUnreadable({ reason: NodeFfi.windowsNeeds(process.versions.node) })
  const { dlopen } = module
  const functions = yield* Effect.try({
    try: () => dlopen("kernel32.dll", signatures).functions,
    catch: (cause) => new SystemFolderUnreadable({ reason: `kernel32.dll could not be opened: ${String(cause)}` })
  })
  opened = functions.GetSystemDirectoryW
  return opened
})

/** Characters of the system folder's path the read leaves room for, past any Windows is installed in. */
const room = 512

/** Whether `path` names a folder by its drive and a path from that drive's root, as `C:\Windows\System32`. */
const onDrive = (path: string) => /^[A-Za-z]:\\[^\\]/u.test(path)

/**
 * Windows' system folder, such as `C:\Windows\System32`, as Windows itself
 * gives it (`GetSystemDirectoryW`), a call that reads what Windows holds in
 * memory, not as `SystemRoot` says, which a user may set for `xrio` alone,
 * so that a program started from it by its full path is the system's own.
 * Refused where Windows gives none, or a path that is not on a drive from
 * its root. For Windows alone.
 */
export const systemFolder = Effect.fn("WindowsSystem.systemFolder")(function*() {
  const getSystemDirectory = yield* open()
  const buffer = Buffer.alloc(room * 2)
  const length = yield* Effect.try({
    try: () => getSystemDirectory(buffer, room),
    catch: (cause) => new SystemFolderUnreadable({ reason: `the system folder could not be read: ${String(cause)}` })
  })
  // Zero where it failed; the length it needs, past the room given, where the path is longer, which it then does not
  // write.
  if (length === 0 || length >= room) {
    return yield* new SystemFolderUnreadable({ reason: "Windows gave no system folder" })
  }
  const folder = buffer.toString("utf16le", 0, length * 2)
  return onDrive(folder) ? folder : yield* new SystemFolderUnreadable({
    reason: `Windows gave ${folder} as its system folder, which is not on a drive from its root`
  })
})
