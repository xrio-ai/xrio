// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Schema } from "effect"
import { win32 } from "node:path"
import * as NodeFfi from "./NodeFfi.ts"
import { sidText } from "./SocketCalls.ts"

// On Windows, who owns a file or a folder, read through `node:ffi` from
// Windows' own security functions. An owner may read and change its entry's
// access list whatever the list says, unless an OWNER RIGHTS entry takes
// that away, so a list alone does not say who may change an entry. Windows
// PowerShell, the one program Windows ships that was measured giving the
// owner as a security identifier, took 181 to 280 ms warm on a hosted runner
// to read a folder's and its parent's, against the 100 ms a client command's
// open of the state directory may take; these calls took under 0.1 ms warm
// and 2.8 ms cold. Every call is synchronous: it holds the event loop while
// it runs.

/** The owner of a file or folder could not be read: why, with its path. */
export class OwnerUnreadable extends Schema.TaggedError<OwnerUnreadable>()("OwnerUnreadable", {
  path: Schema.String,
  reason: Schema.String
}) {}

// What `node:ffi` takes for the functions below, in their C order, by the
// library that holds them. A handle or a pointer Windows gives is a bigint;
// a pointer passed as none is the number 0.
const kernelSignatures = {
  CreateFileW: { arguments: ["buffer", "uint32", "uint32", "uint64", "uint32", "uint32", "uint64"], return: "pointer" },
  CloseHandle: { arguments: ["pointer"], return: "int32" },
  LocalFree: { arguments: ["pointer"], return: "pointer" }
} as const
const securitySignatures = {
  GetSecurityInfo: {
    arguments: ["pointer", "uint32", "uint32", "buffer", "uint64", "uint64", "uint64", "buffer"],
    return: "uint32"
  },
  GetLengthSid: { arguments: ["pointer"], return: "uint32" },
  CopySid: { arguments: ["uint32", "buffer", "pointer"], return: "int32" }
} as const

/**
 * The Windows functions that read an entry's owner, as `node:ffi` opens them
 * by the signatures above; a test gives stand-ins for them.
 */
export interface OwnerFunctions {
  /** From `kernel32.dll`: open an entry, close a handle, and free what a security function gave. */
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
  }
  /** From `advapi32.dll`: read an open entry's owner, and copy a security identifier out of what it gave. */
  readonly security: {
    readonly GetSecurityInfo: (
      handle: bigint,
      objectType: number,
      information: number,
      owner: Buffer,
      group: bigint,
      dacl: bigint,
      sacl: bigint,
      descriptor: Buffer
    ) => number
    readonly GetLengthSid: (sid: bigint) => number
    readonly CopySid: (length: number, destination: Buffer, source: bigint) => number
  }
}

/** The part of `node:ffi` used here, which Node 24's types, the ones the packages compile against, do not declare. */
interface Ffi {
  readonly dlopen: {
    (path: string, signatures: typeof kernelSignatures): { readonly functions: OwnerFunctions["kernel"] }
    (path: string, signatures: typeof securitySignatures): { readonly functions: OwnerFunctions["security"] }
  }
}

/** Whether `module`, `node:ffi` as this Node loads it, holds what the owner read uses: none where this Node has none. */
export const hasFfi = (module: object | undefined): module is Ffi =>
  module !== undefined && "dlopen" in module && typeof module.dlopen === "function"

/**
 * Why an owner cannot be read on Node `version`, as `process.versions.node`
 * gives it, which has no `node:ffi`: the reason a refusal gives, naming the
 * release needed, the same whether `xrio` refuses to start or an Engine
 * refuses its state directory.
 */
export const withoutFfi = (version: string) =>
  `on Windows, xrio needs Node ${NodeFfi.firstRelease} or later, and this is Node ${version}: it reads who owns the `
  + "state directory, the browser directory and the folders they are in through Node's node:ffi, which this Node "
  + "does not have, since an owner may change a folder's access list whatever the list says"

/**
 * The owner functions `module`, `node:ffi` as loaded, opens from Windows'
 * libraries, or the failure, for `path`, that it cannot: where this Node has
 * no `node:ffi` (`withoutFfi`), or a library could not be opened.
 */
export const functionsOf = Effect.fn("FolderOwner.functionsOf")(function*(
  path: string,
  module: object | undefined,
  version: string
) {
  if (!hasFfi(module)) return yield* new OwnerUnreadable({ path, reason: withoutFfi(version) })
  const { dlopen } = module
  return yield* Effect.try({
    try: (): OwnerFunctions => ({
      kernel: dlopen("kernel32.dll", kernelSignatures).functions,
      security: dlopen("advapi32.dll", securitySignatures).functions
    }),
    catch: (cause) =>
      new OwnerUnreadable({ path, reason: `Windows' security functions could not be opened: ${String(cause)}` })
  })
})

// From the Windows SDK's `winnt.h`, `fileapi.h` and `accctrl.h`.
const READ_CONTROL = 0x00020000
const FILE_SHARE_ALL = 0x1 | 0x2 | 0x4
const OPEN_EXISTING = 3
const FILE_FLAG_BACKUP_SEMANTICS = 0x02000000
const FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000
const SE_FILE_OBJECT = 1
const OWNER_SECURITY_INFORMATION = 0x1
const INVALID_HANDLE_VALUE = 0xffffffffffffffffn
/** The longest a security identifier can be: eight bytes and fifteen parts of four. */
const SID_MAX_LENGTH = 68

/**
 * The owner of the entry at `path`, as its security identifier written as
 * Windows writes it, `S-1-5-21-...`, read through `functions`. The entry is
 * opened only to read its security, by any sharing, so that no other
 * process's open is refused meanwhile; a folder is opened as one; a link or
 * a junction at `path` is not followed, so that the owner read is the
 * entry's own, not that of where it leads; and `path`, absolute, is given in
 * its extended form, `\\?\` before it, which Windows does not normalize, so
 * that an entry whose name ends in a period or a space is opened as named,
 * not as the entry of that name without it.
 */
export const ownerWith = Effect.fn("FolderOwner.ownerWith")(function*(functions: OwnerFunctions, path: string) {
  const read = yield* Effect.try({
    try: () => {
      const { kernel, security } = functions
      const handle = kernel.CreateFileW(
        Buffer.from(`${win32.toNamespacedPath(path)}\0`, "utf16le"),
        READ_CONTROL,
        FILE_SHARE_ALL,
        0n,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
        0n
      )
      if (handle === 0n || BigInt.asUintN(64, handle) === INVALID_HANDLE_VALUE) {
        return { failure: "it could not be opened to read its owner" }
      }
      try {
        const owner = Buffer.alloc(8)
        const descriptor = Buffer.alloc(8)
        const status = security.GetSecurityInfo(
          handle,
          SE_FILE_OBJECT,
          OWNER_SECURITY_INFORMATION,
          owner,
          0n,
          0n,
          0n,
          descriptor
        )
        if (status !== 0) return { failure: `Windows gave error ${status} reading its owner` }
        // The owner points into the descriptor, which Windows made for this call, so it is copied before that is freed.
        try {
          const sid = owner.readBigUInt64LE(0)
          if (sid === 0n) return { failure: "it has no owner" }
          const length = security.GetLengthSid(sid)
          const copy = Buffer.alloc(length)
          if (length === 0 || length > SID_MAX_LENGTH || security.CopySid(length, copy, sid) === 0) {
            return { failure: "its owner could not be copied" }
          }
          const text = sidText(copy)
          return text === undefined ? { failure: "its owner is no security identifier" } : { owner: text }
        } finally {
          kernel.LocalFree(descriptor.readBigUInt64LE(0))
        }
      } finally {
        kernel.CloseHandle(handle)
      }
    },
    catch: (cause) => new OwnerUnreadable({ path, reason: `reading its owner failed: ${String(cause)}` })
  })
  return "owner" in read ? read.owner : yield* new OwnerUnreadable({ path, reason: read.failure })
})

/** The owner functions, opened once a process. */
let opened: OwnerFunctions | undefined

/**
 * The owner of the file or folder at `path`, by its security identifier
 * (`ownerWith`), through `node:ffi`, which this Node must have
 * (`functionsOf`).
 */
export const ownerOf = Effect.fn("FolderOwner.ownerOf")(function*(path: string) {
  const functions = opened ?? (yield* functionsOf(path, NodeFfi.load(), process.versions.node))
  opened = functions
  return yield* ownerWith(functions, path)
})
