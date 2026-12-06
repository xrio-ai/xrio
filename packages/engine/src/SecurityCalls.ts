// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Schema } from "effect"
import { win32 } from "node:path"
import * as NodeFfi from "./NodeFfi.ts"
import { tokenUserAccount } from "./SocketCalls.ts"

// On Windows, the account this process runs as, read from its token, and a
// folder made with an access list in the one call that makes it, through
// `node:ffi`: Windows' own `OpenProcessToken` and `GetTokenInformation`, and
// `ConvertStringSecurityDescriptorToSecurityDescriptorW`, `NtCreateFile` and
// `SetSecurityInfo`. No program is started. Every call is synchronous: it
// holds the event loop while it runs.

/** A call into Windows' security functions failed: why, with the path or the account it was about. */
export class SecurityCallFailed extends Schema.TaggedError<SecurityCallFailed>()("SecurityCallFailed", {
  path: Schema.String,
  reason: Schema.String
}) {}

// What `node:ffi` takes for the functions below, in their C order, by the library that holds them. A handle or a
// pointer Windows gives is a bigint; a pointer passed as none is the number 0.
const ntSignatures = {
  NtCreateFile: {
    arguments: [
      "buffer",
      "uint32",
      "buffer",
      "buffer",
      "uint64",
      "uint32",
      "uint32",
      "uint32",
      "uint32",
      "uint64",
      "uint32"
    ],
    return: "uint32"
  }
} as const
const kernelSignatures = {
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
  SetSecurityInfo: {
    arguments: ["pointer", "uint32", "uint32", "uint64", "uint64", "pointer", "uint64"],
    return: "uint32"
  },
  OpenProcessToken: { arguments: ["pointer", "uint32", "buffer"], return: "int32" },
  GetTokenInformation: { arguments: ["pointer", "int32", "buffer", "uint32", "buffer"], return: "int32" }
} as const

/**
 * The Windows functions that read this process's account and make a folder,
 * as `node:ffi` opens them, and `node:ffi`'s way of reading where a buffer
 * is. A test gives stand-ins for them.
 */
export interface SecurityFunctions {
  /** From `ntdll.dll`: make a folder, and give a handle on the very folder made. */
  readonly nt: {
    readonly NtCreateFile: (
      handle: Buffer,
      access: number,
      objectAttributes: Buffer,
      ioStatus: Buffer,
      allocationSize: bigint,
      fileAttributes: number,
      share: number,
      disposition: number,
      options: number,
      extendedAttributes: bigint,
      extendedAttributesLength: number
    ) => number
  }
  /** From `kernel32.dll`: give this process's own handle, close a handle, and free what was given. */
  readonly kernel: {
    readonly GetCurrentProcess: () => bigint
    readonly CloseHandle: (handle: bigint) => number
    readonly LocalFree: (memory: bigint) => bigint
  }
  /**
   * From `advapi32.dll`: make a security descriptor from its text, read its
   * access list, set an open entry's access list, and read the account of a
   * process's token.
   */
  readonly security: {
    readonly ConvertStringSecurityDescriptorToSecurityDescriptorW: (
      text: Buffer,
      revision: number,
      descriptor: Buffer,
      size: bigint
    ) => number
    readonly GetSecurityDescriptorDacl: (descriptor: bigint, present: Buffer, dacl: Buffer, defaulted: Buffer) => number
    readonly SetSecurityInfo: (
      handle: bigint,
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
}

/** The part of `node:ffi` used here, which Node 24's types, the ones the packages compile against, do not declare. */
interface Ffi {
  readonly dlopen: {
    (path: string, signatures: typeof ntSignatures): { readonly functions: SecurityFunctions["nt"] }
    (path: string, signatures: typeof kernelSignatures): { readonly functions: SecurityFunctions["kernel"] }
    (path: string, signatures: typeof securitySignatures): { readonly functions: SecurityFunctions["security"] }
  }
  readonly getRawPointer: SecurityFunctions["getRawPointer"]
}

/** Whether `module`, `node:ffi` as this Node loads it, holds what the calls use: none where this Node has none. */
const hasFfi = (module: object | undefined): module is Ffi => NodeFfi.offers(module, "getRawPointer")

// From the Windows SDK's `winnt.h`, `sddl.h`, `accctrl.h`, `winternl.h` and `ntstatus.h`.
const TOKEN_QUERY = 0x0008
const TOKEN_USER = 1
const SDDL_REVISION_1 = 1
const SE_FILE_OBJECT = 1
const DACL_SECURITY_INFORMATION = 0x4
const PROTECTED_DACL_SECURITY_INFORMATION = 0x80000000
const FILE_LIST_DIRECTORY = 0x1
const READ_CONTROL = 0x00020000
const WRITE_DAC = 0x00040000
const SYNCHRONIZE = 0x00100000
const FILE_ATTRIBUTE_NORMAL = 0x80
const FILE_SHARE_ALL = 0x1 | 0x2 | 0x4
const FILE_CREATE = 2
const FILE_DIRECTORY_FILE = 0x1
const FILE_SYNCHRONOUS_IO_NONALERT = 0x20
const OBJ_CASE_INSENSITIVE = 0x40
const STATUS_OBJECT_NAME_COLLISION = 0xc0000035
/**
 * The sizes of `OBJECT_ATTRIBUTES`, `UNICODE_STRING` and `IO_STATUS_BLOCK`
 * on a 64-bit Windows, and where the fields set here are in them.
 */
const OBJECT_ATTRIBUTES_SIZE = 48
const OBJECT_NAME_AT = 16
const ATTRIBUTES_AT = 24
const SECURITY_DESCRIPTOR_AT = 32
const UNICODE_STRING_SIZE = 16
const STRING_BUFFER_AT = 8
const IO_STATUS_BLOCK_SIZE = 16
/** Where `objectAttributes` puts the name's `UNICODE_STRING`, and its characters, in the one buffer it gives. */
const OBJECT_NAME_FROM = OBJECT_ATTRIBUTES_SIZE
const CHARACTERS_FROM = OBJECT_NAME_FROM + UNICODE_STRING_SIZE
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

/**
 * `path`, absolute, as Windows' own object manager names it: its extended
 * form, which Windows does not normalize, so that the folder is made as
 * named, with `\??\` in place of that form's `\\?\` or `\\.\`; `undefined`
 * for a path that has no such form.
 */
const ntPath = (path: string) => {
  const extended = win32.toNamespacedPath(path)
  return /^\\\\[?.]\\/u.test(extended) ? `\\??\\${extended.slice(4)}` : undefined
}

/**
 * The `OBJECT_ATTRIBUTES` that names `name`, an object manager's name, case
 * aside, with the security descriptor at `descriptor`, in one buffer that
 * also holds the name's `UNICODE_STRING` and its characters after it, each
 * pointed to by an address `getRawPointer` reads from that buffer. Passed
 * whole to the call, the buffer keeps all three alive until the call
 * returns: a buffer reached only by an address written into another is not
 * kept alive by it, and could be collected before Windows reads it. No test
 * can make a collection fall between the two on cue; the stand-in case holds
 * that the two addresses that lead to the name point inside the buffer
 * passed. The descriptor's address is Windows' own, freed after the calls.
 */
const objectAttributes = (name: string, descriptor: bigint, getRawPointer: (buffer: Buffer) => bigint) => {
  const length = Buffer.byteLength(name, "utf16le")
  // A buffer of its own, not a part of one Node shares, so that its address is its own start.
  const attributes = Buffer.alloc(CHARACTERS_FROM + length)
  const start = getRawPointer(attributes)
  attributes.writeUInt32LE(OBJECT_ATTRIBUTES_SIZE, 0)
  attributes.writeBigUInt64LE(start + BigInt(OBJECT_NAME_FROM), OBJECT_NAME_AT)
  attributes.writeUInt32LE(OBJ_CASE_INSENSITIVE, ATTRIBUTES_AT)
  attributes.writeBigUInt64LE(descriptor, SECURITY_DESCRIPTOR_AT)
  attributes.writeUInt16LE(length, OBJECT_NAME_FROM)
  attributes.writeUInt16LE(length, OBJECT_NAME_FROM + 2)
  attributes.writeBigUInt64LE(start + BigInt(CHARACTERS_FROM), OBJECT_NAME_FROM + STRING_BUFFER_AT)
  attributes.write(name, CHARACTERS_FROM, "utf16le")
  return attributes
}

/** The result of `makeFolderWith`'s calls: made and marked, an entry there already, or a failure with its reason. */
type Making = { readonly _tag: "Made" | "There" } | { readonly _tag: "Failed"; readonly reason: string }

/**
 * Makes the folder `path`, absolute, whose parent is there, through
 * `functions`, with the access list `list`, a protected one in a security
 * descriptor's text as Windows writes it (SDDL), private from the call that
 * makes it: Windows' own reader makes the descriptor from the text, and
 * `NtCreateFile`, asked to make a folder and never to open one, makes it with
 * that descriptor, by its extended path, and gives a handle on the very
 * folder made. Through that handle, and never by its name again, so that an
 * entry put in its place meanwhile is never reached, the same list is set
 * again by `SetSecurityInfo`, which changes no entry and marks the list as
 * one Windows passes on automatically, which the making leaves off: without
 * the mark, a later change of the folder's list, as by `icacls`, would turn
 * the entries what it holds took from it into entries of their own, and the
 * folder would no longer be private as `xrio` reads it. Gives `true` once
 * it is made and marked, and `false` where Windows says an entry of that
 * name is there already, a folder or a file, which it leaves as it is. Any
 * other failure of the making fails with Windows' own status, and a failed
 * marking with Windows' error, leaving the folder private, unmarked and
 * empty. A descriptor whose text gives no access list, which would leave the
 * folder open to every account, makes nothing.
 */
export const makeFolderWith = Effect.fn("SecurityCalls.makeFolderWith")(function*(
  functions: SecurityFunctions,
  path: string,
  list: string
) {
  const made = yield* Effect.try({
    try: (): Making => {
      const { nt, kernel, security, getRawPointer } = functions
      const name = ntPath(path)
      if (name === undefined) return { _tag: "Failed", reason: "it is not a path Windows can make a folder at" }
      const pointer = Buffer.alloc(8)
      const text = Buffer.from(`${list}\0`, "utf16le")
      if (security.ConvertStringSecurityDescriptorToSecurityDescriptorW(text, SDDL_REVISION_1, pointer, 0n) === 0) {
        return { _tag: "Failed", reason: "Windows did not read its access list" }
      }
      const descriptor = pointer.readBigUInt64LE(0)
      try {
        const present = Buffer.alloc(4)
        const dacl = Buffer.alloc(8)
        if (
          security.GetSecurityDescriptorDacl(descriptor, present, dacl, Buffer.alloc(4)) === 0
          || present.readUInt32LE(0) === 0 || dacl.readBigUInt64LE(0) === 0n
        ) {
          return { _tag: "Failed", reason: "Windows gave no access list from its descriptor" }
        }
        const handle = Buffer.alloc(8)
        const status = nt.NtCreateFile(
          handle,
          (FILE_LIST_DIRECTORY | READ_CONTROL | WRITE_DAC | SYNCHRONIZE) >>> 0,
          objectAttributes(name, descriptor, getRawPointer),
          Buffer.alloc(IO_STATUS_BLOCK_SIZE),
          0n,
          FILE_ATTRIBUTE_NORMAL,
          FILE_SHARE_ALL,
          FILE_CREATE,
          FILE_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT,
          0n,
          0
        )
        if (status === STATUS_OBJECT_NAME_COLLISION) return { _tag: "There" }
        if (status !== 0) {
          return { _tag: "Failed", reason: `Windows did not make it: status 0x${status.toString(16).padStart(8, "0")}` }
        }
        const folder = handle.readBigUInt64LE(0)
        try {
          const marked = security.SetSecurityInfo(
            folder,
            SE_FILE_OBJECT,
            (DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION) >>> 0,
            0n,
            0n,
            dacl.readBigUInt64LE(0),
            0n
          )
          return marked === 0
            ? { _tag: "Made" }
            : {
              _tag: "Failed",
              reason: `it was made, but Windows gave error ${marked} marking its access list as passed on`
            }
        } finally {
          kernel.CloseHandle(folder)
        }
      } finally {
        kernel.LocalFree(descriptor)
      }
    },
    catch: (cause) => new SecurityCallFailed({ path, reason: `making it failed: ${String(cause)}` })
  })
  if (made._tag === "Failed") return yield* new SecurityCallFailed({ path, reason: made.reason })
  return made._tag === "Made"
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
      nt: dlopen("ntdll.dll", ntSignatures).functions,
      kernel: dlopen("kernel32.dll", kernelSignatures).functions,
      security: dlopen("advapi32.dll", securitySignatures).functions,
      getRawPointer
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
