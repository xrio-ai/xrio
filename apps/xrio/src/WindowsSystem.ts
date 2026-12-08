// SPDX-License-Identifier: AGPL-3.0-only
/**
 * What `xrio` reads of Windows itself through `node:ffi`, for the programs
 * it starts and the files it checks there: the system folder, which no
 * variable of the user's can move, and an executable's version as its
 * version resource gives it, read without starting it.
 */
import { NodeFfi } from "@xrio-dev/engine"
import { Effect, Schema } from "effect"
import { win32 } from "node:path"

/** Something of Windows could not be read, and why. */
class WindowsUnreadable extends Schema.TaggedError<WindowsUnreadable>()("WindowsUnreadable", {
  reason: Schema.String
}) {}

// What `node:ffi` takes for the functions used here: `GetSystemDirectoryW` of
// `kernel32.dll`, a buffer for the folder as UTF-16 and its length in
// characters; and `GetFileVersionInfoSizeW` and `GetFileVersionInfoW` of
// `version.dll`, a path as UTF-16 ending in a zero, a buffer for a value
// Windows writes and ignores, and the buffer the resource is copied to.
const kernelSignatures = { GetSystemDirectoryW: { arguments: ["buffer", "uint32"], return: "uint32" } } as const
const versionSignatures = {
  GetFileVersionInfoSizeW: { arguments: ["buffer", "buffer"], return: "uint32" },
  GetFileVersionInfoW: { arguments: ["buffer", "uint32", "uint32", "buffer"], return: "int32" }
} as const

interface KernelFunctions {
  readonly GetSystemDirectoryW: (buffer: Buffer, length: number) => number
}

interface VersionFunctions {
  readonly GetFileVersionInfoSizeW: (path: Buffer, ignored: Buffer) => number
  readonly GetFileVersionInfoW: (path: Buffer, ignored: number, length: number, data: Buffer) => number
}

/** The part of `node:ffi` used here, which Node 24's types, the ones the packages compile against, do not declare. */
interface Ffi {
  readonly dlopen: {
    (path: "kernel32.dll", given: typeof kernelSignatures): { readonly functions: KernelFunctions }
    (path: "version.dll", given: typeof versionSignatures): { readonly functions: VersionFunctions }
  }
}

const hasFfi = (module: object | undefined): module is Ffi => NodeFfi.offers(module)

/** `library`'s functions, opened once a process by `open`, or why they could not be. */
const opener = <A>(library: string, open: (ffi: Ffi) => A) => {
  let opened: A | undefined
  return Effect.gen(function*() {
    if (opened !== undefined) return opened
    const module = NodeFfi.load()
    if (!hasFfi(module)) {
      return yield* new WindowsUnreadable({ reason: NodeFfi.windowsNeeds(process.versions.node) })
    }
    const functions = yield* Effect.try({
      try: () => open(module),
      catch: (cause) => new WindowsUnreadable({ reason: `${library} could not be opened: ${String(cause)}` })
    })
    opened = functions
    return functions
  })
}

const kernel = opener("kernel32.dll", (ffi) => ffi.dlopen("kernel32.dll", kernelSignatures).functions)
const version = opener("version.dll", (ffi) => ffi.dlopen("version.dll", versionSignatures).functions)

/** Characters of the system folder's path the first read leaves room for, past any Windows is installed in. */
const systemFolderRoom = 512

/**
 * Windows' system folder, such as `C:\Windows\System32`, as Windows itself
 * gives it (`GetSystemDirectoryW`), not as `SystemRoot` says, which a user
 * may set for `xrio` alone, so that a program started from it by its full
 * path is the system's own. For Windows alone.
 */
export const systemFolder = Effect.fn("WindowsSystem.systemFolder")(function*() {
  const { GetSystemDirectoryW } = yield* kernel
  const buffer = Buffer.alloc(systemFolderRoom * 2)
  const length = yield* Effect.try({
    try: () => GetSystemDirectoryW(buffer, systemFolderRoom),
    catch: (cause) => new WindowsUnreadable({ reason: `the system folder could not be read: ${String(cause)}` })
  })
  // Zero where it failed; past the room given where the path is longer, which Windows then does not write.
  if (length === 0 || length >= systemFolderRoom) {
    return yield* new WindowsUnreadable({ reason: "Windows gave no system folder" })
  }
  const folder = buffer.toString("utf16le", 0, length * 2)
  return win32.isAbsolute(folder) && !folder.startsWith("\\\\")
    ? folder
    : yield* new WindowsUnreadable({ reason: `Windows gave ${folder} as its system folder, which is no full path` })
})

/** The signature that starts the fixed part of a version resource (`VS_FIXEDFILEINFO`). */
const fixedInfoSignature = 0xfeef04bd

/**
 * The file version that the version resource of the executable at `path`
 * gives, as its four numbers, such as `156.0.8078.80`, read without starting
 * it: the fixed part of the resource (`VS_FIXEDFILEINFO`), whose file
 * version is two 32-bit values of two 16-bit numbers each, most significant
 * first. None where the file has no version resource. For Windows alone.
 */
export const fileVersion = Effect.fn("WindowsSystem.fileVersion")(function*(path: string) {
  const { GetFileVersionInfoSizeW, GetFileVersionInfoW } = yield* version
  const wide = Buffer.from(`${win32.toNamespacedPath(path)}\0`, "utf16le")
  const unread = (cause: unknown) =>
    new WindowsUnreadable({ reason: `the version of ${path} could not be read: ${String(cause)}` })
  const size = yield* Effect.try({ try: () => GetFileVersionInfoSizeW(wide, Buffer.alloc(4)), catch: unread })
  if (size === 0) return undefined
  const data = Buffer.alloc(size)
  const read = yield* Effect.try({ try: () => GetFileVersionInfoW(wide, 0, size, data), catch: unread })
  if (read === 0) return undefined
  // The fixed part follows the resource's header and its key, aligned to four bytes.
  for (let at = 0; at + 16 <= data.length; at += 4) {
    if (data.readUInt32LE(at) !== fixedInfoSignature) continue
    const most = data.readUInt32LE(at + 8)
    const least = data.readUInt32LE(at + 12)
    return `${most >>> 16}.${most & 0xffff}.${least >>> 16}.${least & 0xffff}`
  }
  return undefined
})
