// SPDX-License-Identifier: AGPL-3.0-only
import { Effect } from "effect"
import { win32 } from "node:path"
import {
  entryWith,
  folderNameOf,
  type Functions as ReadFunctions,
  functionsOf as readFunctionsOf,
  hasFfi as hasReadFfi,
  SecurityCallFailed,
  userWith,
  windowsReadingOf
} from "xrio-contract/windows"
import * as NodeFfi from "./NodeFfi.ts"

// The Engine's calls into Windows' security functions, through `node:ffi` as
// the Engine loads it (`NodeFfi.load`), with no program started:
// - an entry's kind, names, owner, access list and bytes, from one handle on
//   it, and the account this process runs as, read as the contract reads
//   them (`entryWith`, `userWith`, of `xrio-contract/windows`), so that the
//   Engine and a client read a file alike;
// - how Windows reads a folder's path, held to the contract's rule
//   (`folderNameOf`), which only reads text and opens nothing;
// - a folder made with an access list in the one call that makes it:
//   `ConvertStringSecurityDescriptorToSecurityDescriptorW`, `NtCreateFile`
//   and `SetSecurityInfo`.
// Every call is synchronous: it holds the event loop while it runs.

// What `node:ffi` takes for the functions that make a folder, in their C order, by the library that holds them. A
// handle or a pointer Windows gives is a bigint; a pointer passed as none is the number 0.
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
const folderSignatures = {
  ConvertStringSecurityDescriptorToSecurityDescriptorW: {
    arguments: ["buffer", "uint32", "buffer", "uint64"],
    return: "int32"
  },
  GetSecurityDescriptorDacl: { arguments: ["pointer", "buffer", "buffer", "buffer"], return: "int32" },
  SetSecurityInfo: {
    arguments: ["pointer", "uint32", "uint32", "uint64", "uint64", "pointer", "uint64"],
    return: "uint32"
  }
} as const

/** What `makeFolderWith` calls, to make a folder, for which a test gives stand-ins. */
export interface FolderFunctions {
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
  /** From `kernel32.dll`: close a handle, and free what was given. */
  readonly kernel: Pick<ReadFunctions["kernel"], "CloseHandle" | "LocalFree">
  /**
   * From `advapi32.dll`: make a security descriptor from its text, read its
   * access list, and set an open entry's access list.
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
  }
  /** The address of a buffer's first byte, which does not move while the buffer lives. */
  readonly getRawPointer: ReadFunctions["getRawPointer"]
}

/** The Windows functions the calls here make: those the contract's reads call, and those that make a folder. */
export interface Functions {
  readonly read: ReadFunctions
  readonly folder: FolderFunctions
}

/** The part of `node:ffi` that opens the functions that make a folder, which Node 24's types do not declare. */
interface FolderFfi {
  readonly dlopen: {
    (path: string, signatures: typeof ntSignatures): { readonly functions: FolderFunctions["nt"] }
    (path: string, signatures: typeof folderSignatures): { readonly functions: FolderFunctions["security"] }
  }
  readonly getRawPointer: FolderFunctions["getRawPointer"]
}

/** Whether `module`, `node:ffi` as this Node loads it, holds what the calls here use, as the reads' (`hasFfi`). */
const hasFfi = (module: object | undefined): module is FolderFfi => hasReadFfi(module)

// From the Windows SDK's `winnt.h`, `fileapi.h`, `sddl.h`, `accctrl.h`, `winternl.h` and `ntstatus.h`.
const READ_CONTROL = 0x00020000
const WRITE_DAC = 0x00040000
const SYNCHRONIZE = 0x00100000
const FILE_LIST_DIRECTORY = 0x1
const FILE_SHARE_ALL = 0x1 | 0x2 | 0x4
const FILE_CREATE = 2
const FILE_DIRECTORY_FILE = 0x1
const FILE_SYNCHRONOUS_IO_NONALERT = 0x20
const FILE_ATTRIBUTE_NORMAL = 0x80
const OBJ_CASE_INSENSITIVE = 0x40
const STATUS_OBJECT_NAME_COLLISION = 0xc0000035
const SDDL_REVISION_1 = 1
const SE_FILE_OBJECT = 1
const DACL_SECURITY_INFORMATION = 0x4
const PROTECTED_DACL_SECURITY_INFORMATION = 0x80000000
/**
 * The sizes of `OBJECT_ATTRIBUTES`, `UNICODE_STRING` and `IO_STATUS_BLOCK`
 * on a 64-bit Windows, and where the fields set here are in them.
 */
const OBJECT_ATTRIBUTES_SIZE = 48
const OBJECT_NAME_AT = 16
const OBJECT_FLAGS_AT = 24
const SECURITY_DESCRIPTOR_AT = 32
const UNICODE_STRING_SIZE = 16
const STRING_BUFFER_AT = 8
const IO_STATUS_BLOCK_SIZE = 16
/** Where `objectAttributes` puts the name's `UNICODE_STRING`, and its characters, in the one buffer it gives. */
const OBJECT_NAME_FROM = OBJECT_ATTRIBUTES_SIZE
const CHARACTERS_FROM = OBJECT_NAME_FROM + UNICODE_STRING_SIZE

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
  attributes.writeUInt32LE(OBJ_CASE_INSENSITIVE, OBJECT_FLAGS_AT)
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
export const makeFolderWith = Effect.fn("WindowsSecurity.makeFolderWith")(function*(
  functions: FolderFunctions,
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
 * The functions the calls here make, opened from Windows' libraries through
 * `module`, `node:ffi` as loaded, or the failure, for `path`, that they
 * cannot be: where this Node has no `node:ffi` (`NodeFfi.windowsNeeds`), or a
 * library could not be opened.
 */
export const functionsOf = Effect.fn("WindowsSecurity.functionsOf")(function*(
  path: string,
  module: object | undefined,
  version: string
) {
  const unavailable = NodeFfi.windowsNeeds(version)
  if (!hasFfi(module)) return yield* new SecurityCallFailed({ path, reason: unavailable })
  const read = yield* readFunctionsOf(path, module, unavailable)
  const { dlopen, getRawPointer } = module
  const folder = yield* Effect.try({
    try: (): FolderFunctions => ({
      nt: dlopen("ntdll.dll", ntSignatures).functions,
      kernel: read.kernel,
      security: dlopen("advapi32.dll", folderSignatures).functions,
      getRawPointer
    }),
    catch: (cause) =>
      new SecurityCallFailed({ path, reason: `Windows' security functions could not be opened: ${String(cause)}` })
  })
  return { read, folder } satisfies Functions
})

/** The functions, opened once a process. */
let opened: Functions | undefined

/** The functions, opened for a call about `path` (`functionsOf`), through `node:ffi`, which this Node must have. */
const functions = (path: string) =>
  opened === undefined
    ? Effect.tap(functionsOf(path, NodeFfi.load(), process.versions.node), (loaded) =>
      Effect.sync(() => (opened = loaded)))
    : Effect.succeed(opened)

/**
 * What the entry at `path`, absolute, is, with a regular file's bytes up
 * to one past `limit` where it is given, or `undefined` where nothing is
 * there (`entryWith`), through `node:ffi`, which this Node must
 * have (`functionsOf`).
 */
export const entryOf = Effect.fn("WindowsSecurity.entryOf")(function*(path: string, limit?: number) {
  return yield* entryWith((yield* functions(path)).read, path, limit)
})

/**
 * The name, in the extended form, of the folder Windows reads `path` as, or
 * why it names none, by the contract's rule on Windows' answer
 * (`folderNameOf`): a path not fully qualified, or one Windows reads as naming
 * no drive and no share, as a pipe's or another device's name does, or as in
 * a share of pipes, is refused. Windows is asked through `node:ffi`, which
 * this Node must have (`functionsOf`), by calls that read text and open
 * nothing.
 */
export const folderName = Effect.fn("WindowsSecurity.folderName")(function*(path: string) {
  const { kernel } = (yield* functions(path)).read
  return yield* Effect.try({
    try: () => folderNameOf(path, windowsReadingOf(kernel)),
    catch: (cause) =>
      new SecurityCallFailed({ path, reason: `reading the full path Windows reads it as failed: ${String(cause)}` })
  })
})

/** The security identifier of the account this process runs as (`userWith`). */
export const user = Effect.fn("WindowsSecurity.user")(function*() {
  return yield* userWith((yield* functions("this process")).read)
})

/** Makes the folder `path` with the access list `list` from the call that makes it, and marks it (`makeFolderWith`). */
export const makeFolder = Effect.fn("WindowsSecurity.makeFolder")(function*(path: string, list: string) {
  return yield* makeFolderWith((yield* functions(path)).folder, path, list)
})
