// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Schema } from "effect"
import { lstat } from "node:fs/promises"
import { win32 } from "node:path"
import * as NodeFfi from "./NodeFfi.ts"
import { sidText } from "./SocketCalls.ts"
import * as SystemErrors from "./SystemErrors.ts"

// On Windows, an entry's kind, the number of its names, its owner and its
// access list, read through `node:ffi` from one handle opened for its
// security alone: Windows' own `GetFileInformationByHandle`,
// `GetSecurityInfo` and `GetSecurityDescriptorControl`, and the list's
// entries read from the bytes Windows keeps them in, each one's type, flags,
// rights and account, with no text read. A condition an entry holds is never
// read, only its type seen, so nothing can hide inside one; no program is
// started and nothing is written. Every call is synchronous: it holds the
// event loop while it runs.

/** An entry's security could not be read: why, with its path. */
export class EntryUnreadable extends Schema.TaggedError<EntryUnreadable>()("EntryUnreadable", {
  path: Schema.String,
  reason: Schema.String
}) {}

/** One entry of an access list, as Windows keeps it. */
export interface ListEntry {
  /** Its type: 0 for a plain grant, 1 for a plain deny; any other is one with a condition, or for an object, or else. */
  readonly type: number
  /** Its flags: how it is passed on, and whether it was taken from the folder above. */
  readonly flags: number
  /** The rights it gives or takes, as a mask. */
  readonly rights: number
  /** For a plain grant or deny, whom it is about, as Windows writes a security identifier; for any other, none. */
  readonly account: string | undefined
}

/** An access list as Windows keeps it. */
export interface List {
  /** Its entries, in their order, or `undefined` for an entry with no list at all, which lets anyone do anything. */
  readonly entries: ReadonlyArray<ListEntry> | undefined
  /** Whether it takes nothing from the folder above its entry (`SE_DACL_PROTECTED`). */
  readonly protected: boolean
}

/** What an entry is, read from one handle on it. */
export interface Found {
  /** A file or a folder, by its attributes. */
  readonly kind: "File" | "Folder"
  /** Whether it is a link or a junction (a reparse point), opened as itself, not followed. */
  readonly reparsePoint: boolean
  /** How many names the file has: more than one for a hard link. */
  readonly links: number
  /** Its owner, as Windows writes a security identifier, `S-1-5-21-...`. */
  readonly owner: string
  /** Its access list. */
  readonly list: List
  /**
   * Its bytes, read from the same handle where they were asked for (`entryWith`'s `limit`) and it is a regular file
   * that is no link or junction, up to one byte past that limit; none otherwise.
   */
  readonly contents?: Buffer
}

// What `node:ffi` takes for the functions below, in their C order, by the library that holds them. A handle or a
// pointer Windows gives is a bigint; a pointer passed as none is the number 0.
const kernelSignatures = {
  CreateFileW: { arguments: ["buffer", "uint32", "uint32", "uint64", "uint32", "uint32", "uint64"], return: "pointer" },
  CloseHandle: { arguments: ["pointer"], return: "int32" },
  LocalFree: { arguments: ["pointer"], return: "pointer" },
  GetFileInformationByHandle: { arguments: ["pointer", "buffer"], return: "int32" },
  ReadFile: { arguments: ["pointer", "buffer", "uint32", "buffer", "uint64"], return: "int32" }
} as const
const securitySignatures = {
  GetSecurityInfo: {
    arguments: ["pointer", "uint32", "uint32", "buffer", "uint64", "buffer", "uint64", "buffer"],
    return: "uint32"
  },
  GetSecurityDescriptorControl: { arguments: ["pointer", "buffer", "buffer"], return: "int32" },
  GetLengthSid: { arguments: ["pointer"], return: "uint32" }
} as const

/**
 * The Windows functions that read an entry's security, as `node:ffi` opens
 * them, and Node's `lstat`, which tells an entry that could not be opened
 * from one that is not there; a test gives stand-ins for them.
 */
export interface SecurityFunctions {
  /**
   * From `kernel32.dll`: open an entry, read its attributes and names, read a
   * file's bytes from where the handle stands, close a handle, and free what
   * was given.
   */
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
    readonly ReadFile: (handle: bigint, buffer: Buffer, length: number, read: Buffer, overlapped: bigint) => number
  }
  /** From `advapi32.dll`: read an open entry's owner and list, its descriptor's flags, and an identifier's length. */
  readonly security: {
    readonly GetSecurityInfo: (
      handle: bigint,
      objectType: number,
      information: number,
      owner: Buffer,
      group: bigint,
      dacl: Buffer,
      sacl: bigint,
      descriptor: Buffer
    ) => number
    readonly GetSecurityDescriptorControl: (descriptor: bigint, control: Buffer, revision: Buffer) => number
    readonly GetLengthSid: (sid: bigint) => number
  }
  /** Copies `length` bytes from the memory at `pointer`, as `node:ffi` reads it. */
  readonly toBuffer: (pointer: bigint, length: number) => Buffer
  /** Reads the entry at `path` as itself, failing with the system's error code, as `node:fs/promises` does. */
  readonly lstat: (path: string) => Promise<unknown>
}

/** The part of `node:ffi` used here, which Node 24's types, the ones the packages compile against, do not declare. */
interface Ffi {
  readonly dlopen: {
    (path: string, signatures: typeof kernelSignatures): { readonly functions: SecurityFunctions["kernel"] }
    (path: string, signatures: typeof securitySignatures): { readonly functions: SecurityFunctions["security"] }
  }
  readonly toBuffer: SecurityFunctions["toBuffer"]
}

/** Whether `module`, `node:ffi` as this Node loads it, holds what the reads use: none where this Node has none. */
export const hasFfi = (module: object | undefined): module is Ffi => NodeFfi.offers(module, "toBuffer")

// From the Windows SDK's `winnt.h`, `fileapi.h` and `accctrl.h`.
const READ_CONTROL = 0x00020000
const FILE_READ_DATA = 0x1
const FILE_READ_ATTRIBUTES = 0x80
const FILE_SHARE_ALL = 0x1 | 0x2 | 0x4
const OPEN_EXISTING = 3
const FILE_FLAG_BACKUP_SEMANTICS = 0x02000000
const FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000
const FILE_ATTRIBUTE_DIRECTORY = 0x10
const FILE_ATTRIBUTE_REPARSE_POINT = 0x400
const SE_FILE_OBJECT = 1
const OWNER_SECURITY_INFORMATION = 0x1
const DACL_SECURITY_INFORMATION = 0x4
const SE_DACL_PRESENT = 0x0004
const SE_DACL_PROTECTED = 0x1000
const ACCESS_ALLOWED_ACE_TYPE = 0
const ACCESS_DENIED_ACE_TYPE = 1
const INVALID_HANDLE_VALUE = 0xffffffffffffffffn
/** The longest a security identifier can be: eight bytes and fifteen parts of four. */
const SID_MAX_LENGTH = 68
/** The size of `BY_HANDLE_FILE_INFORMATION`, and where its attributes and its count of names are in it. */
const FILE_INFORMATION_SIZE = 52
const ATTRIBUTES_AT = 0
const LINKS_AT = 40
/** The size of an access list's header, and of an entry's header and mask, before what is about whom. */
const ACL_HEADER_SIZE = 8
const ACE_FIXED_SIZE = 8

/** Whether `handle`, as `CreateFileW` gave it, is one: neither none nor `INVALID_HANDLE_VALUE`. */
const valid = (handle: bigint) => handle !== 0n && BigInt.asUintN(64, handle) !== INVALID_HANDLE_VALUE

/**
 * The entries of the access list `acl` holds, the bytes of Windows' `ACL`, or
 * `undefined` where they are not an access list read whole: a revision but 2
 * or 4, an entry past the list's end or shorter than its header and mask, or
 * a plain grant's or deny's account that is no security identifier. For a
 * plain grant or deny, its account follows its mask; any other type is seen
 * by its type, flags and mask alone, and nothing after them read.
 */
const entriesOf = (acl: Buffer): ReadonlyArray<ListEntry> | undefined => {
  if (acl.byteLength < ACL_HEADER_SIZE) return undefined
  const revision = acl.readUInt8(0)
  const size = acl.readUInt16LE(2)
  const count = acl.readUInt16LE(4)
  if ((revision !== 2 && revision !== 4) || size > acl.byteLength) return undefined
  const entries: Array<ListEntry> = []
  let offset = ACL_HEADER_SIZE
  for (let index = 0; index < count; index++) {
    if (offset + ACE_FIXED_SIZE > size) return undefined
    const type = acl.readUInt8(offset)
    const entrySize = acl.readUInt16LE(offset + 2)
    if (entrySize < ACE_FIXED_SIZE || offset + entrySize > size) return undefined
    const plain = type === ACCESS_ALLOWED_ACE_TYPE || type === ACCESS_DENIED_ACE_TYPE
    const account = plain ? sidText(acl.subarray(offset + ACE_FIXED_SIZE, offset + entrySize)) : undefined
    if (plain && account === undefined) return undefined
    entries.push({ type, flags: acl.readUInt8(offset + 1), rights: acl.readUInt32LE(offset + 4), account })
    offset += entrySize
  }
  return entries
}

/**
 * Whether nothing is at `path`, absolute, read through `functions`' `lstat`
 * by its extended form, as Windows does not normalize it: only where the
 * system says there is no such entry (`ENOENT`, `SystemErrors.isMissing`).
 * Any other failure is the read's, with the system's error, since an entry
 * still there would otherwise go unread.
 */
const missing = (functions: SecurityFunctions, path: string) =>
  Effect.tryPromise({
    try: () =>
      functions.lstat(win32.toNamespacedPath(path)).then(
        () => false,
        (cause: unknown) => (SystemErrors.isMissing(cause) ? true : Promise.reject(cause))
      ),
    catch: (cause) =>
      new EntryUnreadable({
        path,
        reason: `it could not be opened to read its owner and access list, and whether it is there could not be read: ${
          cause instanceof Error ? cause.message : String(cause)
        }`
      })
  })

/**
 * Why an entry still there is refused when neither open gave a handle: that
 * it is there and could not be opened, plainly or with backup semantics, to
 * read its owner and list, and its `contents` where they were asked for,
 * since the open then asks to read them too and either may be what is
 * denied. Windows' own error is not read: the opens leave it for
 * `GetLastError`, which `node:ffi` does not keep from the runtime's own calls
 * between. Reading the entry's security by its name, which gives its error
 * as its result, was tried: on a hosted runner it read the security of a
 * file whose list was denied to this user, as the runner's elevated process
 * reaches such a file, so no case of an entry neither open reaches could be
 * made there, and the read was dropped.
 */
const unopened = (contents: boolean) =>
  `it is there, but it could not be opened to read its ${
    contents ? "owner, access list and contents" : "owner and access list"
  }, plainly or with backup semantics`

/**
 * The bytes of the file open as `handle`, read through `kernel` from where
 * the handle stands, its start for a handle just opened, up to one byte past
 * `limit`, so that a longer file is known to be one; `"unread"` where a read
 * fails. Each read goes into a buffer of its own, as `node:ffi` gives a
 * buffer's own start to the call.
 */
const contentsOf = (kernel: SecurityFunctions["kernel"], handle: bigint, limit: number): Buffer | "unread" => {
  const chunks: Array<Buffer> = []
  let total = 0
  const count = Buffer.alloc(4)
  while (total <= limit) {
    const chunk = Buffer.alloc(limit + 1 - total)
    if (kernel.ReadFile(handle, chunk, chunk.byteLength, count, 0n) === 0) return "unread"
    const read = count.readUInt32LE(0)
    if (read === 0) break
    chunks.push(chunk.subarray(0, read))
    total += read
  }
  return Buffer.concat(chunks)
}

/**
 * What the entry at `path`, absolute, is, read through `functions` from one
 * handle opened for its security and attributes, and for its data where
 * `limit` is given, by any sharing, so that no other process's open is
 * refused meanwhile; with no link or junction at `path` followed, so that
 * what is read is the entry's own; and by its extended path, `\\?\` before
 * it, which Windows does not normalize, so that a name that ends in a period
 * or a space is opened as named. Its owner and its list come from one
 * `GetSecurityInfo` on that handle, so that they are one entry's. A file is
 * opened as any account opens one, so that a deny of reading its list holds
 * against this user; a folder can only be opened with backup semantics,
 * which for an account whose backup privilege is enabled, as an
 * administrator's elevated process may have, reads its list whatever it
 * says. A file that opens only so is refused, as one whose list this user
 * may not read, or, where its contents were asked for, whose list or
 * contents, as either may be what is denied. Where `limit` is given, the
 * handle also reads data, and a regular file's bytes come from it
 * (`contentsOf`), so that what is judged of the entry and what is read of it
 * are one file's. `undefined` where nothing is there: an entry that could
 * not be opened and that the system says is not there (`missing`); one that
 * could not be opened and is still there, or of which that cannot be read,
 * is refused.
 */
export const entryWith = Effect.fn("EntrySecurity.entryWith")(function*(
  functions: SecurityFunctions,
  path: string,
  limit?: number
) {
  const read = yield* Effect.try({
    try: (): { readonly found: Found } | { readonly failure: string } | undefined => {
      const { kernel, security, toBuffer } = functions
      const name = Buffer.from(`${win32.toNamespacedPath(path)}\0`, "utf16le")
      const open = (backup: boolean) =>
        kernel.CreateFileW(
          name,
          READ_CONTROL | FILE_READ_ATTRIBUTES | (limit === undefined ? 0 : FILE_READ_DATA),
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
          // Where its bytes were asked for, the open asked to read them too, so either may be what is denied.
          return {
            failure: limit === undefined
              ? "this user may not read its access list"
              : "this user may not read it, or its access list"
          }
        }
        const reparsePoint = (attributes & FILE_ATTRIBUTE_REPARSE_POINT) !== 0
        const contents = limit === undefined || kind !== "File" || reparsePoint
          ? undefined
          : contentsOf(kernel, handle, limit)
        if (contents === "unread") return { failure: "its contents could not be read" }
        const owner = Buffer.alloc(8)
        const dacl = Buffer.alloc(8)
        const descriptor = Buffer.alloc(8)
        const status = security.GetSecurityInfo(
          handle,
          SE_FILE_OBJECT,
          OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
          owner,
          0n,
          dacl,
          0n,
          descriptor
        )
        if (status !== 0) return { failure: `Windows gave error ${status} reading its owner and access list` }
        // The owner and the list point into the descriptor, which Windows made for this call, so they are read
        // before it is freed.
        const descriptorPointer = descriptor.readBigUInt64LE(0)
        try {
          const control = Buffer.alloc(2)
          if (security.GetSecurityDescriptorControl(descriptorPointer, control, Buffer.alloc(4)) === 0) {
            return { failure: "its access list's flags could not be read" }
          }
          const ownerPointer = owner.readBigUInt64LE(0)
          const ownerLength = ownerPointer === 0n ? 0 : security.GetLengthSid(ownerPointer)
          if (ownerLength === 0 || ownerLength > SID_MAX_LENGTH) return { failure: "its owner could not be read" }
          const ownerSid = sidText(toBuffer(ownerPointer, ownerLength))
          if (ownerSid === undefined) return { failure: "its owner is no security identifier" }
          const flags = control.readUInt16LE(0)
          const aclPointer = dacl.readBigUInt64LE(0)
          const present = (flags & SE_DACL_PRESENT) !== 0 && aclPointer !== 0n
          const entries = present
            ? entriesOf(toBuffer(aclPointer, toBuffer(aclPointer, ACL_HEADER_SIZE).readUInt16LE(2)))
            : undefined
          if (present && entries === undefined) return { failure: "its access list could not be read whole" }
          return {
            found: {
              kind,
              reparsePoint,
              links: information.readUInt32LE(LINKS_AT),
              owner: ownerSid,
              list: { entries, protected: (flags & SE_DACL_PROTECTED) !== 0 },
              ...(contents === undefined ? {} : { contents })
            }
          }
        } finally {
          kernel.LocalFree(descriptorPointer)
        }
      } finally {
        kernel.CloseHandle(handle)
      }
    },
    catch: (cause) => new EntryUnreadable({ path, reason: `reading its security failed: ${String(cause)}` })
  })
  if (read === undefined) {
    if (yield* missing(functions, path)) return undefined
    return yield* new EntryUnreadable({ path, reason: unopened(limit !== undefined) })
  }
  return "found" in read ? read.found : yield* new EntryUnreadable({ path, reason: read.failure })
})

/**
 * The security functions `module`, `node:ffi` as loaded, opens from Windows'
 * libraries, or the failure, for `path`, that it cannot: where this Node has
 * no `node:ffi` (`NodeFfi.windowsNeeds`), or a library could not be opened.
 */
export const functionsOf = Effect.fn("EntrySecurity.functionsOf")(function*(
  path: string,
  module: object | undefined,
  version: string
) {
  if (!hasFfi(module)) return yield* new EntryUnreadable({ path, reason: NodeFfi.windowsNeeds(version) })
  const { dlopen, toBuffer } = module
  return yield* Effect.try({
    try: (): SecurityFunctions => ({
      kernel: dlopen("kernel32.dll", kernelSignatures).functions,
      security: dlopen("advapi32.dll", securitySignatures).functions,
      toBuffer,
      lstat
    }),
    catch: (cause) =>
      new EntryUnreadable({ path, reason: `Windows' security functions could not be opened: ${String(cause)}` })
  })
})

/** The security functions, opened once a process. */
let opened: SecurityFunctions | undefined

/**
 * What the entry at `path`, absolute, is, with a regular file's bytes up
 * to one past `limit` where it is given, or `undefined` where nothing is
 * there (`entryWith`), through `node:ffi`, which this Node must have
 * (`functionsOf`).
 */
export const entryOf = Effect.fn("EntrySecurity.entryOf")(function*(path: string, limit?: number) {
  const functions = opened ?? (yield* functionsOf(path, NodeFfi.load(), process.versions.node))
  opened = functions
  return yield* entryWith(functions, path, limit)
})
