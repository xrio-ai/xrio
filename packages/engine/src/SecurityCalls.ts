// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Schema } from "effect"
import { lstat } from "node:fs/promises"
import { win32 } from "node:path"
import * as NodeFfi from "./NodeFfi.ts"
import { tokenUserAccount } from "./SocketCalls.ts"
import * as SystemErrors from "./SystemErrors.ts"

// On Windows, the account this process runs as, read from its token, and a
// folder made with an access list in the one call that makes it, through
// `node:ffi`: Windows' own `OpenProcessToken` and `GetTokenInformation`, and
// `ConvertStringSecurityDescriptorToSecurityDescriptorW`, `CreateDirectoryW`
// and `SetNamedSecurityInfoW`. No program is started. Every call is
// synchronous: it holds the event loop while it runs.

/** A call into Windows' security functions failed: why, with the path or the account it was about. */
export class SecurityCallFailed extends Schema.TaggedError<SecurityCallFailed>()("SecurityCallFailed", {
  path: Schema.String,
  reason: Schema.String
}) {}

// What `node:ffi` takes for the functions below, in their C order, by the library that holds them. A handle or a
// pointer Windows gives is a bigint; a pointer passed as none is the number 0.
const kernelSignatures = {
  CreateDirectoryW: { arguments: ["buffer", "buffer"], return: "int32" },
  GetCurrentProcess: { arguments: [], return: "pointer" },
  CloseHandle: { arguments: ["pointer"], return: "int32" },
  LocalFree: { arguments: ["pointer"], return: "pointer" }
} as const
const securitySignatures = {
  ConvertStringSecurityDescriptorToSecurityDescriptorW: {
    arguments: ["buffer", "uint32", "buffer", "uint64"],
    return: "int32"
  },
  GetSecurityDescriptorDacl: { arguments: ["pointer", "buffer", "buffer", "buffer"], return: "int32" },
  SetNamedSecurityInfoW: {
    arguments: ["buffer", "uint32", "uint32", "uint64", "uint64", "pointer", "uint64"],
    return: "uint32"
  },
  OpenProcessToken: { arguments: ["pointer", "uint32", "buffer"], return: "int32" },
  GetTokenInformation: { arguments: ["pointer", "int32", "buffer", "uint32", "buffer"], return: "int32" }
} as const

/**
 * The Windows functions that read this process's account and make a folder,
 * as `node:ffi` opens them; `node:ffi`'s way of reading where a buffer is;
 * and Node's `lstat`, which tells a folder not made because an entry is
 * there from one not made for another reason. A test gives stand-ins for
 * them.
 */
export interface SecurityFunctions {
  /** From `kernel32.dll`: make a folder, give this process's own handle, close a handle, and free what was given. */
  readonly kernel: {
    readonly CreateDirectoryW: (path: Buffer, attributes: Buffer) => number
    readonly GetCurrentProcess: () => bigint
    readonly CloseHandle: (handle: bigint) => number
    readonly LocalFree: (memory: bigint) => bigint
  }
  /**
   * From `advapi32.dll`: make a security descriptor from its text, read its
   * access list, set an entry's access list by its name, and read the account
   * of a process's token.
   */
  readonly security: {
    readonly ConvertStringSecurityDescriptorToSecurityDescriptorW: (
      text: Buffer,
      revision: number,
      descriptor: Buffer,
      size: bigint
    ) => number
    readonly GetSecurityDescriptorDacl: (descriptor: bigint, present: Buffer, dacl: Buffer, defaulted: Buffer) => number
    readonly SetNamedSecurityInfoW: (
      name: Buffer,
      objectType: number,
      information: number,
      owner: bigint,
      group: bigint,
      dacl: bigint,
      sacl: bigint
    ) => number
    readonly OpenProcessToken: (process: bigint, access: number, token: Buffer) => number
    readonly GetTokenInformation: (
      token: bigint,
      informationClass: number,
      information: Buffer,
      size: number,
      returned: Buffer
    ) => number
  }
  /** The address of a buffer's first byte, which does not move while the buffer lives. */
  readonly getRawPointer: (buffer: Buffer) => bigint
  /** Reads the entry at `path` as itself, failing with the system's error code, as `node:fs/promises` does. */
  readonly lstat: (path: string) => Promise<unknown>
}

/** The part of `node:ffi` used here, which Node 24's types, the ones the packages compile against, do not declare. */
interface Ffi {
  readonly dlopen: {
    (path: string, signatures: typeof kernelSignatures): { readonly functions: SecurityFunctions["kernel"] }
    (path: string, signatures: typeof securitySignatures): { readonly functions: SecurityFunctions["security"] }
  }
  readonly getRawPointer: SecurityFunctions["getRawPointer"]
}

/** Whether `module`, `node:ffi` as this Node loads it, holds what the calls use: none where this Node has none. */
const hasFfi = (module: object | undefined): module is Ffi => NodeFfi.offers(module, "getRawPointer")

// From the Windows SDK's `winnt.h`, `sddl.h` and `accctrl.h`.
const TOKEN_QUERY = 0x0008
const TOKEN_USER = 1
const SDDL_REVISION_1 = 1
const SE_FILE_OBJECT = 1
const DACL_SECURITY_INFORMATION = 0x4
const PROTECTED_DACL_SECURITY_INFORMATION = 0x80000000
/** The size of `SECURITY_ATTRIBUTES` on a 64-bit Windows, and where its descriptor's pointer is in it. */
const SECURITY_ATTRIBUTES_SIZE = 24
const DESCRIPTOR_AT = 8
/** A TOKEN_USER: its own 16 bytes, then an identifier of at most 68. */
const TOKEN_USER_SIZE = 128

/**
 * The security identifier of the account this process runs as, as Windows
 * writes one, `S-1-5-21-...`, read through `functions` from its token's
 * `TOKEN_USER` record (`tokenUserAccount`).
 */
export const userWith = Effect.fn("SecurityCalls.userWith")(function*(functions: SecurityFunctions) {
  const account = yield* Effect.try({
    try: () => {
      const { kernel, security, getRawPointer } = functions
      const handle = Buffer.alloc(8)
      if (security.OpenProcessToken(kernel.GetCurrentProcess(), TOKEN_QUERY, handle) === 0) return undefined
      const token = handle.readBigUInt64LE(0)
      try {
        const record = Buffer.alloc(TOKEN_USER_SIZE)
        if (security.GetTokenInformation(token, TOKEN_USER, record, record.byteLength, Buffer.alloc(4)) === 0) {
          return undefined
        }
        return tokenUserAccount(record, getRawPointer(record))
      } finally {
        kernel.CloseHandle(token)
      }
    },
    catch: (cause) =>
      new SecurityCallFailed({ path: "this process", reason: `reading its account failed: ${String(cause)}` })
  })
  return account ?? (yield* new SecurityCallFailed({
    path: "this process",
    reason: "the account it runs as could not be read from its token"
  }))
})

/** Whether an entry is at `path`, absolute, read by its extended form, as Windows does not normalize it. */
const there = (functions: SecurityFunctions, path: string) =>
  Effect.tryPromise({
    try: () =>
      functions.lstat(win32.toNamespacedPath(path)).then(
        () => true,
        (cause: unknown) => (SystemErrors.isMissing(cause) ? false : Promise.reject(cause))
      ),
    catch: (cause) =>
      new SecurityCallFailed({
        path,
        reason: `Windows did not make it, and whether an entry is there could not be read: ${
          cause instanceof Error ? cause.message : String(cause)
        }`
      })
  })

/**
 * Makes the folder `path`, absolute, whose parent is there, through
 * `functions`, with the access list `list`, a protected one in a security
 * descriptor's text as Windows writes it (SDDL), private from the call that
 * makes it: Windows' own reader makes the descriptor from the text, and
 * `CreateDirectoryW` makes the folder with it, by its extended path, which
 * Windows does not normalize, so that the folder is made as named. The same
 * list is then set again by `SetNamedSecurityInfoW`, which changes no entry
 * and marks the list as one Windows passes on automatically, which
 * `CreateDirectoryW` leaves off: without the mark, a later change of the
 * folder's list, as by `icacls`, would turn the entries what it holds took
 * from it into entries of their own, and the folder would no longer be
 * private as `xrio` reads it. Gives `true` once it is made and marked, and
 * `false` where an entry of that name was there already, a folder or a
 * file, which `CreateDirectoryW` leaves as it is. `node:ffi` gives no way to
 * read Windows' own error, so a failed making is told by what is at the path
 * after it: nothing there is a failure, as is any read of it but "no such
 * entry". A failed marking fails with the error Windows gives, leaving the
 * folder private, unmarked and empty.
 */
export const makeFolderWith = Effect.fn("SecurityCalls.makeFolderWith")(function*(
  functions: SecurityFunctions,
  path: string,
  list: string
) {
  const made = yield* Effect.try({
    try: (): { readonly _tag: "Made" | "NotMade" } | { readonly _tag: "Failed"; readonly reason: string } => {
      const { kernel, security } = functions
      const pointer = Buffer.alloc(8)
      const text = Buffer.from(`${list}\0`, "utf16le")
      if (security.ConvertStringSecurityDescriptorToSecurityDescriptorW(text, SDDL_REVISION_1, pointer, 0n) === 0) {
        return { _tag: "Failed", reason: "Windows did not read its access list" }
      }
      const descriptor = pointer.readBigUInt64LE(0)
      try {
        const dacl = Buffer.alloc(8)
        if (security.GetSecurityDescriptorDacl(descriptor, Buffer.alloc(4), dacl, Buffer.alloc(4)) === 0) {
          return { _tag: "Failed", reason: "Windows did not read the access list from its descriptor" }
        }
        const name = Buffer.from(`${win32.toNamespacedPath(path)}\0`, "utf16le")
        const attributes = Buffer.alloc(SECURITY_ATTRIBUTES_SIZE)
        attributes.writeUInt32LE(SECURITY_ATTRIBUTES_SIZE, 0)
        attributes.writeBigUInt64LE(descriptor, DESCRIPTOR_AT)
        if (kernel.CreateDirectoryW(name, attributes) === 0) return { _tag: "NotMade" }
        const status = security.SetNamedSecurityInfoW(
          name,
          SE_FILE_OBJECT,
          (DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION) >>> 0,
          0n,
          0n,
          dacl.readBigUInt64LE(0),
          0n
        )
        return status === 0
          ? { _tag: "Made" }
          : {
            _tag: "Failed",
            reason: `it was made, but Windows gave error ${status} marking its access list as passed on`
          }
      } finally {
        kernel.LocalFree(descriptor)
      }
    },
    catch: (cause) => new SecurityCallFailed({ path, reason: `making it failed: ${String(cause)}` })
  })
  if (made._tag === "Failed") return yield* new SecurityCallFailed({ path, reason: made.reason })
  if (made._tag === "Made") return true
  if (yield* there(functions, path)) return false
  return yield* new SecurityCallFailed({ path, reason: "Windows did not make it, and nothing is there" })
})

/**
 * The functions `module`, `node:ffi` as loaded, opens from Windows'
 * libraries, or the failure, for `path`, that it cannot: where this Node has
 * no `node:ffi` (`NodeFfi.windowsNeeds`), or a library could not be opened.
 */
export const functionsOf = Effect.fn("SecurityCalls.functionsOf")(function*(
  path: string,
  module: object | undefined,
  version: string
) {
  if (!hasFfi(module)) return yield* new SecurityCallFailed({ path, reason: NodeFfi.windowsNeeds(version) })
  const { dlopen, getRawPointer } = module
  return yield* Effect.try({
    try: (): SecurityFunctions => ({
      kernel: dlopen("kernel32.dll", kernelSignatures).functions,
      security: dlopen("advapi32.dll", securitySignatures).functions,
      getRawPointer,
      lstat
    }),
    catch: (cause) =>
      new SecurityCallFailed({ path, reason: `Windows' security functions could not be opened: ${String(cause)}` })
  })
})

/** The functions, opened once a process. */
let opened: SecurityFunctions | undefined

/** The functions, opened for a call about `path` (`functionsOf`), through `node:ffi`, which this Node must have. */
const functions = (path: string) =>
  opened === undefined
    ? Effect.tap(functionsOf(path, NodeFfi.load(), process.versions.node), (loaded) =>
      Effect.sync(() => (opened = loaded)))
    : Effect.succeed(opened)

/** The security identifier of the account this process runs as (`userWith`). */
export const user = Effect.fn("SecurityCalls.user")(function*() {
  return yield* userWith(yield* functions("this process"))
})

/** Makes the folder `path` with the access list `list` from the call that makes it, and marks it (`makeFolderWith`). */
export const makeFolder = Effect.fn("SecurityCalls.makeFolder")(function*(path: string, list: string) {
  return yield* makeFolderWith(yield* functions(path), path, list)
})
