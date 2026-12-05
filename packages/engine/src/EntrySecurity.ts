// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Schema } from "effect"
import { lstat } from "node:fs/promises"
import { win32 } from "node:path"
import * as NodeFfi from "./NodeFfi.ts"

// On Windows, an entry's kind, the number of its names and its access list,
// read through `node:ffi` from one handle opened for its security alone:
// Windows' own `GetFileInformationByHandle`, `GetSecurityInfo` and
// `ConvertSecurityDescriptorToStringSecurityDescriptorW`, which writes the
// list in the Security Descriptor Definition Language as UTF-16. Nothing is
// read through a program's output, so a name or a condition in the list is
// read as Windows holds it, whatever the console's code page can write, and
// no program is started. On a hosted runner a folder of 267 entries took
// about 20 ms to read whole. Every call is synchronous: it holds the event
// loop while it runs.

/** An entry's security could not be read: why, with its path. */
export class EntryUnreadable extends Schema.TaggedError<EntryUnreadable>()("EntryUnreadable", {
  path: Schema.String,
  reason: Schema.String
}) {}

/** What an entry is, read from one handle on it. */
export interface Found {
  /** A file or a folder, by its attributes. */
  readonly kind: "File" | "Folder"
  /** Whether it is a link or a junction (a reparse point), opened as itself, not followed. */
  readonly reparsePoint: boolean
  /** How many names the file has: more than one for a hard link. */
  readonly links: number
  /** Its access list, as the Security Descriptor Definition Language writes it, `D:` and what follows. */
  readonly list: string
}

// What `node:ffi` takes for the functions below, in their C order, by the library that holds them. A handle or a
// pointer Windows gives is a bigint; a pointer passed as none is the number 0.
const kernelSignatures = {
  CreateFileW: { arguments: ["buffer", "uint32", "uint32", "uint64", "uint32", "uint32", "uint64"], return: "pointer" },
  CloseHandle: { arguments: ["pointer"], return: "int32" },
  LocalFree: { arguments: ["pointer"], return: "pointer" },
  GetFileInformationByHandle: { arguments: ["pointer", "buffer"], return: "int32" }
} as const
const securitySignatures = {
  GetSecurityInfo: {
    arguments: ["pointer", "uint32", "uint32", "uint64", "uint64", "uint64", "uint64", "buffer"],
    return: "uint32"
  },
  ConvertSecurityDescriptorToStringSecurityDescriptorW: {
    arguments: ["pointer", "uint32", "uint32", "buffer", "buffer"],
    return: "int32"
  }
} as const

/** The Windows functions that read an entry's security, as `node:ffi` opens them; a test gives stand-ins for them. */
export interface SecurityFunctions {
  /** From `kernel32.dll`: open an entry, read its attributes and names, close a handle, and free what was given. */
  readonly kernel: {
    readonly CreateFileW: (
      path: Buffer,
      access: number,
      share: number,
      security: bigint,
      disposition: number,
      flags: number,
      template: bigint
    ) => bigint
    readonly CloseHandle: (handle: bigint) => number
    readonly LocalFree: (memory: bigint) => bigint
    readonly GetFileInformationByHandle: (handle: bigint, information: Buffer) => number
  }
  /** From `advapi32.dll`: read an open entry's list, and write it as text. */
  readonly security: {
    readonly GetSecurityInfo: (
      handle: bigint,
      objectType: number,
      information: number,
      owner: bigint,
      group: bigint,
      dacl: bigint,
      sacl: bigint,
      descriptor: Buffer
    ) => number
    readonly ConvertSecurityDescriptorToStringSecurityDescriptorW: (
      descriptor: bigint,
      revision: number,
      information: number,
      text: Buffer,
      length: Buffer
    ) => number
  }
  /** Copies `length` bytes from the memory at `pointer`, as `node:ffi` reads it. */
  readonly toBuffer: (pointer: bigint, length: number) => Buffer
}

/** The part of `node:ffi` used here, which Node 24's types, the ones the packages compile against, do not declare. */
interface Ffi {
  readonly dlopen: {
    (path: string, signatures: typeof kernelSignatures): { readonly functions: SecurityFunctions["kernel"] }
    (path: string, signatures: typeof securitySignatures): { readonly functions: SecurityFunctions["security"] }
  }
  readonly toBuffer: SecurityFunctions["toBuffer"]
}

const hasFfi = (module: object | undefined): module is Ffi => NodeFfi.offers(module, "toBuffer")

// From the Windows SDK's `winnt.h`, `fileapi.h` and `accctrl.h`.
const READ_CONTROL = 0x00020000
const FILE_READ_ATTRIBUTES = 0x80
const FILE_SHARE_ALL = 0x1 | 0x2 | 0x4
const OPEN_EXISTING = 3
const FILE_FLAG_BACKUP_SEMANTICS = 0x02000000
const FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000
const FILE_ATTRIBUTE_DIRECTORY = 0x10
const FILE_ATTRIBUTE_REPARSE_POINT = 0x400
const SE_FILE_OBJECT = 1
const DACL_SECURITY_INFORMATION = 0x4
const SDDL_REVISION_1 = 1
const INVALID_HANDLE_VALUE = 0xffffffffffffffffn
/** Whether `handle`, as `CreateFileW` gave it, is one: neither none nor `INVALID_HANDLE_VALUE`. */
const valid = (handle: bigint) => handle !== 0n && BigInt.asUintN(64, handle) !== INVALID_HANDLE_VALUE

/** The size of `BY_HANDLE_FILE_INFORMATION`, and where its attributes and its count of names are in it. */
const FILE_INFORMATION_SIZE = 52
const ATTRIBUTES_AT = 0
const LINKS_AT = 40

/**
 * What the entry at `path`, absolute, is, read through `functions` from one
 * handle opened for its security and attributes alone, by any sharing, so
 * that no other process's open is refused meanwhile; with no link or junction
 * at `path` followed, so that what is read is the entry's own; and by its
 * extended path, `\\?\` before it, which Windows does not normalize, so that
 * a name that ends in a period or a space is opened as named. A file is
 * opened as any account opens one, so that its list holds against this user;
 * a folder can only be opened with backup semantics, which for an account
 * whose backup privilege is enabled, as an administrator's elevated process
 * may have, reads its list whatever it says. A file that opens only so is
 * refused, as one whose list this user may not read. `undefined` where the
 * entry could not be opened, which the caller tells from one gone.
 */
export const entryWith = Effect.fn("EntrySecurity.entryWith")(function*(functions: SecurityFunctions, path: string) {
  const read = yield* Effect.try({
    try: (): { readonly found: Found } | { readonly failure: string } | undefined => {
      const { kernel, security, toBuffer } = functions
      const name = Buffer.from(`${win32.toNamespacedPath(path)}\0`, "utf16le")
      const open = (backup: boolean) =>
        kernel.CreateFileW(
          name,
          READ_CONTROL | FILE_READ_ATTRIBUTES,
          FILE_SHARE_ALL,
          0n,
          OPEN_EXISTING,
          FILE_FLAG_OPEN_REPARSE_POINT | (backup ? FILE_FLAG_BACKUP_SEMANTICS : 0),
          0n
        )
      const plain = open(false)
      const backup = valid(plain) ? undefined : open(true)
      const handle = backup ?? plain
      if (!valid(handle)) return undefined
      try {
        const information = Buffer.alloc(FILE_INFORMATION_SIZE)
        if (kernel.GetFileInformationByHandle(handle, information) === 0) {
          return { failure: "its attributes could not be read" }
        }
        const attributes = information.readUInt32LE(ATTRIBUTES_AT)
        const kind = (attributes & FILE_ATTRIBUTE_DIRECTORY) === 0 ? "File" : "Folder"
        if (kind === "File" && backup !== undefined) {
          return { failure: "this user may not read its access list" }
        }
        const descriptor = Buffer.alloc(8)
        const status = security.GetSecurityInfo(
          handle,
          SE_FILE_OBJECT,
          DACL_SECURITY_INFORMATION,
          0n,
          0n,
          0n,
          0n,
          descriptor
        )
        if (status !== 0) return { failure: `Windows gave error ${status} reading its access list` }
        const pointer = descriptor.readBigUInt64LE(0)
        try {
          const text = Buffer.alloc(8)
          const length = Buffer.alloc(4)
          const written = security.ConvertSecurityDescriptorToStringSecurityDescriptorW(
            pointer,
            SDDL_REVISION_1,
            DACL_SECURITY_INFORMATION,
            text,
            length
          )
          if (written === 0) return { failure: "its access list could not be written as text" }
          const textPointer = text.readBigUInt64LE(0)
          try {
            // The count of characters, which may hold the ending zero.
            const list = toBuffer(textPointer, length.readUInt32LE(0) * 2).toString("utf16le").replace(/\0+$/u, "")
            return {
              found: {
                kind,
                reparsePoint: (attributes & FILE_ATTRIBUTE_REPARSE_POINT) !== 0,
                links: information.readUInt32LE(LINKS_AT),
                list
              }
            }
          } finally {
            kernel.LocalFree(textPointer)
          }
        } finally {
          kernel.LocalFree(pointer)
        }
      } finally {
        kernel.CloseHandle(handle)
      }
    },
    catch: (cause) => new EntryUnreadable({ path, reason: `reading its security failed: ${String(cause)}` })
  })
  if (read === undefined) return undefined
  return "found" in read ? read.found : yield* new EntryUnreadable({ path, reason: read.failure })
})

/**
 * Why the security functions cannot be read on Node `version`, which has no
 * `node:ffi`: the reason a refusal gives, naming the release needed.
 */
const withoutFfi = (version: string) =>
  NodeFfi.needed(
    "on Windows, xrio",
    version,
    "it reads the access lists of the state directory, the browser directory and all they hold through Node's "
      + "node:ffi, which this Node does not have"
  )

/** The security functions, opened once a process. */
let opened: SecurityFunctions | undefined

/** The security functions `node:ffi` opens from Windows' libraries, or the failure, for `path`, that it cannot. */
const functionsFor = Effect.fn("EntrySecurity.functionsFor")(function*(path: string) {
  if (opened !== undefined) return opened
  const module = NodeFfi.load()
  if (!hasFfi(module)) return yield* new EntryUnreadable({ path, reason: withoutFfi(process.versions.node) })
  const { dlopen, toBuffer } = module
  const functions = yield* Effect.try({
    try: (): SecurityFunctions => ({
      kernel: dlopen("kernel32.dll", kernelSignatures).functions,
      security: dlopen("advapi32.dll", securitySignatures).functions,
      toBuffer
    }),
    catch: (cause) =>
      new EntryUnreadable({ path, reason: `Windows' security functions could not be opened: ${String(cause)}` })
  })
  opened = functions
  return functions
})

/** Whether an entry is at `path`, absolute, read by its extended form, as Windows does not normalize it. */
const exists = (path: string) => Effect.promise(() => lstat(win32.toNamespacedPath(path)).then(() => true, () => false))

/**
 * What the entry at `path`, absolute, is (`entryWith`), through `node:ffi`,
 * or `undefined` where nothing is there: an entry that could not be opened
 * and is gone. One that could not be opened and is still there is refused.
 */
export const entryOf = Effect.fn("EntrySecurity.entryOf")(function*(path: string) {
  const found = yield* entryWith(yield* functionsFor(path), path)
  if (found !== undefined) return found
  if (!(yield* exists(path))) return undefined
  return yield* new EntryUnreadable({ path, reason: "it could not be opened to read its access list" })
})
