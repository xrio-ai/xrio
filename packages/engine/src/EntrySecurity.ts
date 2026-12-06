// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Schema } from "effect"
import { lstat } from "node:fs/promises"
import { win32 } from "node:path"
import * as NodeFfi from "./NodeFfi.ts"
import * as SystemErrors from "./SystemErrors.ts"

// On Windows, through `node:ffi`, with no program started:
// - an entry's kind, the number of its names, its owner and its access list,
//   read from one handle opened for its security and attributes, and for its
//   data too where a regular file's bytes are asked for, which then come from
//   the same handle (`entryWith`): Windows' own `GetFileInformationByHandle`,
//   `GetSecurityInfo`, `GetSecurityDescriptorControl` and `ReadFile`, and the
//   list's entries read from the bytes Windows keeps them in, each one's
//   type, flags, rights and account, with no text read. A condition an entry
//   holds is never read, only its type seen, so nothing can hide inside one,
//   and a read writes nothing;
// - a folder made with an access list in the one call that makes it:
//   `ConvertStringSecurityDescriptorToSecurityDescriptorW`, `NtCreateFile`
//   and `SetSecurityInfo`;
// - the account a process runs as, read from its token (`tokenAccount`),
//   for this process here and for another in `SocketCalls`; and a security
//   identifier written as Windows writes it (`sidText`).
// Every call is synchronous: it holds the event loop while it runs.

/** A call into Windows' security functions failed: why, with the path or the account it was about. */
export class SecurityCallFailed extends Schema.TaggedError<SecurityCallFailed>()("SecurityCallFailed", {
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
/** What `node:ffi` takes for the functions of `advapi32.dll` that read a process's token, in their C order. */
export const tokenSignatures = {
  OpenProcessToken: { arguments: ["pointer", "uint32", "buffer"], return: "int32" },
  GetTokenInformation: { arguments: ["pointer", "int32", "buffer", "uint32", "buffer"], return: "int32" }
} as const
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
  CreateFileW: { arguments: ["buffer", "uint32", "uint32", "uint64", "uint32", "uint32", "uint64"], return: "pointer" },
  CloseHandle: { arguments: ["pointer"], return: "int32" },
  LocalFree: { arguments: ["pointer"], return: "pointer" },
  GetFileInformationByHandle: { arguments: ["pointer", "buffer"], return: "int32" },
  ReadFile: { arguments: ["pointer", "buffer", "uint32", "buffer", "uint64"], return: "int32" },
  GetCurrentProcess: { arguments: [], return: "pointer" }
} as const
const securitySignatures = {
  GetSecurityInfo: {
    arguments: ["pointer", "uint32", "uint32", "buffer", "uint64", "buffer", "uint64", "buffer"],
    return: "uint32"
  },
  GetSecurityDescriptorControl: { arguments: ["pointer", "buffer", "buffer"], return: "int32" },
  GetLengthSid: { arguments: ["pointer"], return: "uint32" },
  ConvertStringSecurityDescriptorToSecurityDescriptorW: {
    arguments: ["buffer", "uint32", "buffer", "uint64"],
    return: "int32"
  },
  GetSecurityDescriptorDacl: { arguments: ["pointer", "buffer", "buffer", "buffer"], return: "int32" },
  SetSecurityInfo: {
    arguments: ["pointer", "uint32", "uint32", "uint64", "uint64", "pointer", "uint64"],
    return: "uint32"
  },
  ...tokenSignatures
} as const

/** The functions of `advapi32.dll` that read the account a process runs as, as `node:ffi` calls them by `tokenSignatures`. */
export interface TokenFunctions {
  readonly OpenProcessToken: (process: bigint, access: number, token: Buffer) => number
  readonly GetTokenInformation: (
    token: bigint,
    informationClass: number,
    information: Buffer,
    size: number,
    returned: Buffer
  ) => number
}

/**
 * The Windows functions the calls here make, as `node:ffi` opens them,
 * `node:ffi`'s ways of reading Windows' memory and where a buffer is, and
 * Node's `lstat`, which tells an entry that could not be opened from one that
 * is not there. Each call takes the part it uses (`EntryFunctions`,
 * `FolderFunctions`, `UserFunctions`), for which a test gives stand-ins.
 */
export interface Functions {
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
  /**
   * From `kernel32.dll`: open an entry, read its attributes and names, read a
   * file's bytes from where the handle stands, give this process's own
   * handle, close a handle, and free what was given.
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
    readonly GetCurrentProcess: () => bigint
  }
  /**
   * From `advapi32.dll`: read an open entry's owner and list, its
   * descriptor's flags, and an identifier's length; make a security
   * descriptor from its text, read its access list, and set an open entry's
   * access list; and read the account of a process's token.
   */
  readonly security: TokenFunctions & {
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
  /** Copies `length` bytes from the memory at `pointer`, as `node:ffi` reads it. */
  readonly toBuffer: (pointer: bigint, length: number) => Buffer
  /** The address of a buffer's first byte, which does not move while the buffer lives. */
  readonly getRawPointer: (buffer: Buffer) => bigint
  /** Reads the entry at `path` as itself, failing with the system's error code, as `node:fs/promises` does. */
  readonly lstat: (path: string) => Promise<unknown>
}

/** What `entryWith` calls of the functions, to read an entry. */
export interface EntryFunctions {
  readonly kernel: Pick<
    Functions["kernel"],
    "CreateFileW" | "CloseHandle" | "LocalFree" | "GetFileInformationByHandle" | "ReadFile"
  >
  readonly security: Pick<Functions["security"], "GetSecurityInfo" | "GetSecurityDescriptorControl" | "GetLengthSid">
  readonly toBuffer: Functions["toBuffer"]
  readonly lstat: Functions["lstat"]
}

/** What `makeFolderWith` calls of the functions, to make a folder. */
export interface FolderFunctions {
  readonly nt: Functions["nt"]
  readonly kernel: Pick<Functions["kernel"], "CloseHandle" | "LocalFree">
  readonly security: Pick<
    Functions["security"],
    "ConvertStringSecurityDescriptorToSecurityDescriptorW" | "GetSecurityDescriptorDacl" | "SetSecurityInfo"
  >
  readonly getRawPointer: Functions["getRawPointer"]
}

/** What `userWith` calls of the functions, to read this process's account. */
export interface UserFunctions {
  readonly kernel: Pick<Functions["kernel"], "GetCurrentProcess" | "CloseHandle">
  readonly security: TokenFunctions
  readonly getRawPointer: Functions["getRawPointer"]
}

/** The part of `node:ffi` used here, which Node 24's types, the ones the packages compile against, do not declare. */
interface Ffi {
  readonly dlopen: {
    (path: string, signatures: typeof ntSignatures): { readonly functions: Functions["nt"] }
    (path: string, signatures: typeof kernelSignatures): { readonly functions: Functions["kernel"] }
    (path: string, signatures: typeof securitySignatures): { readonly functions: Functions["security"] }
  }
  readonly toBuffer: Functions["toBuffer"]
  readonly getRawPointer: Functions["getRawPointer"]
}

/** Whether `module`, `node:ffi` as this Node loads it, holds what the calls use: none where this Node has none. */
export const hasFfi = (module: object | undefined): module is Ffi => NodeFfi.offers(module, "toBuffer", "getRawPointer")

// From the Windows SDK's `winnt.h`, `fileapi.h`, `sddl.h`, `accctrl.h`, `winternl.h` and `ntstatus.h`.
const READ_CONTROL = 0x00020000
const WRITE_DAC = 0x00040000
const SYNCHRONIZE = 0x00100000
const FILE_READ_DATA = 0x1
const FILE_LIST_DIRECTORY = 0x1
const FILE_READ_ATTRIBUTES = 0x80
const FILE_SHARE_ALL = 0x1 | 0x2 | 0x4
const OPEN_EXISTING = 3
const FILE_CREATE = 2
const FILE_DIRECTORY_FILE = 0x1
const FILE_SYNCHRONOUS_IO_NONALERT = 0x20
const FILE_FLAG_BACKUP_SEMANTICS = 0x02000000
const FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000
const FILE_ATTRIBUTE_NORMAL = 0x80
const FILE_ATTRIBUTE_DIRECTORY = 0x10
const FILE_ATTRIBUTE_REPARSE_POINT = 0x400
const OBJ_CASE_INSENSITIVE = 0x40
const STATUS_OBJECT_NAME_COLLISION = 0xc0000035
const SDDL_REVISION_1 = 1
const SE_FILE_OBJECT = 1
const OWNER_SECURITY_INFORMATION = 0x1
const DACL_SECURITY_INFORMATION = 0x4
const PROTECTED_DACL_SECURITY_INFORMATION = 0x80000000
const TOKEN_QUERY = 0x0008
const TOKEN_USER = 1
/** The room a TOKEN_USER record needs: its own 16 bytes, then an identifier of at most 68. */
export const tokenUserSize = 128
const SE_DACL_PRESENT = 0x0004
const SE_DACL_PROTECTED = 0x1000
const ACCESS_ALLOWED_ACE_TYPE = 0
const ACCESS_DENIED_ACE_TYPE = 1
const INVALID_HANDLE_VALUE = 0xffffffffffffffffn
/** The longest a security identifier can be: eight bytes and fifteen parts of four. */
const SID_MAX_LENGTH = 68
/** The size of `BY_HANDLE_FILE_INFORMATION`, and where its attributes and its count of names are in it. */
const FILE_INFORMATION_SIZE = 52
const FILE_ATTRIBUTES_AT = 0
const LINKS_AT = 40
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
/** The size of an access list's header, and of an entry's header and mask, before what is about whom. */
const ACL_HEADER_SIZE = 8
const ACE_FIXED_SIZE = 8

/** Whether `handle`, as `CreateFileW` gave it, is one: neither none nor `INVALID_HANDLE_VALUE`. */
const valid = (handle: bigint) => handle !== 0n && BigInt.asUintN(64, handle) !== INVALID_HANDLE_VALUE

/**
 * A security identifier's bytes written as Windows writes it, as
 * `S-1-5-21-...`: its revision, its authority, in hex past 32 bits, and its
 * parts; undefined for bytes that hold none.
 */
export const sidText = (sid: Uint8Array): string | undefined => {
  const parts = sid[1] ?? 0
  if (sid[0] !== 1 || parts > 15 || sid.byteLength < 8 + 4 * parts) return undefined
  const view = new DataView(sid.buffer, sid.byteOffset, sid.byteLength)
  const authority = (BigInt(view.getUint16(2)) << 32n) | BigInt(view.getUint32(4))
  return [
    "S-1",
    authority < 2n ** 32n ? authority.toString() : `0x${authority.toString(16).toUpperCase().padStart(12, "0")}`,
    ...Array.from({ length: parts }, (_, index) => view.getUint32(8 + 4 * index, true).toString())
  ].join("-")
}

/**
 * The account a TOKEN_USER record names, as `GetTokenInformation` writes it
 * at `address`: a pointer to the account's identifier, which it writes in
 * the same record, after its own fields. Undefined when the pointer leads
 * into those fields or past the record's end, or to bytes that hold no
 * identifier.
 */
export const tokenUserAccount = (record: Uint8Array, address: bigint): string | undefined => {
  if (record.byteLength < 16) return undefined
  // An address past the record's start, counted as the machine counts them, modulo 2 to the 64.
  const at = BigInt.asUintN(
    64,
    new DataView(record.buffer, record.byteOffset, record.byteLength).getBigUint64(0, true) - address
  )
  return at < 16n || at >= BigInt(record.byteLength) ? undefined : sidText(record.subarray(Number(at)))
}

/** What a read of a process's token gives: the account it runs as, or why it was not read. */
export type TokenRead =
  | { readonly _tag: "Read"; readonly account: string }
  | { readonly _tag: "Failed"; readonly reason: string }

/**
 * The account the token of `process`, a handle on a process, runs as, read
 * through `kernel` and `security` into `record`, whose address is `address`
 * (`tokenUserAccount`), with the token it opens closed; or which step
 * failed: the token not opened, not read, or its record holding no account
 * identifier where its pointer leads. `node:ffi` leaves Windows' own error
 * unread, so the step is all a failure can name.
 */
export const tokenAccount = (
  kernel: Pick<Functions["kernel"], "CloseHandle">,
  security: TokenFunctions,
  process: bigint,
  record: Buffer,
  address: bigint
): TokenRead => {
  const handle = Buffer.alloc(8)
  if (security.OpenProcessToken(process, TOKEN_QUERY, handle) === 0) {
    return { _tag: "Failed", reason: "its token could not be opened" }
  }
  const token = handle.readBigUInt64LE(0)
  try {
    if (security.GetTokenInformation(token, TOKEN_USER, record, record.byteLength, Buffer.alloc(4)) === 0) {
      return { _tag: "Failed", reason: "its token's account could not be read" }
    }
    const account = tokenUserAccount(record, address)
    return account === undefined
      ? { _tag: "Failed", reason: "its token's record holds no valid account identifier" }
      : { _tag: "Read", account }
  } finally {
    kernel.CloseHandle(token)
  }
}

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
const missing = (functions: EntryFunctions, path: string) =>
  Effect.tryPromise({
    try: () =>
      functions.lstat(win32.toNamespacedPath(path)).then(
        () => false,
        (cause: unknown) => (SystemErrors.isMissing(cause) ? true : Promise.reject(cause))
      ),
    catch: (cause) =>
      new SecurityCallFailed({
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
const contentsOf = (kernel: EntryFunctions["kernel"], handle: bigint, limit: number): Buffer | "unread" => {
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
  functions: EntryFunctions,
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
        const attributes = information.readUInt32LE(FILE_ATTRIBUTES_AT)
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
    catch: (cause) => new SecurityCallFailed({ path, reason: `reading its security failed: ${String(cause)}` })
  })
  if (read === undefined) {
    if (yield* missing(functions, path)) return undefined
    return yield* new SecurityCallFailed({ path, reason: unopened(limit !== undefined) })
  }
  return "found" in read ? read.found : yield* new SecurityCallFailed({ path, reason: read.failure })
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
export const makeFolderWith = Effect.fn("EntrySecurity.makeFolderWith")(function*(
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
 * The security identifier of the account this process runs as, as Windows
 * writes one, `S-1-5-21-...`, read through `functions` from its token
 * (`tokenAccount`), or the failure that names the step of the
 * read that failed.
 */
export const userWith = Effect.fn("EntrySecurity.userWith")(function*(functions: UserFunctions) {
  const { kernel, security, getRawPointer } = functions
  const read = yield* Effect.try({
    try: () => {
      const record = Buffer.alloc(tokenUserSize)
      return tokenAccount(kernel, security, kernel.GetCurrentProcess(), record, getRawPointer(record))
    },
    catch: (cause) =>
      new SecurityCallFailed({ path: "this process", reason: `reading its account failed: ${String(cause)}` })
  })
  if (read._tag === "Failed") {
    return yield* new SecurityCallFailed({
      path: "this process",
      reason: `the account it runs as could not be read: ${read.reason}`
    })
  }
  return read.account
})

/**
 * The functions `module`, `node:ffi` as loaded, opens from Windows'
 * libraries, or the failure, for `path`, that it cannot: where this Node has
 * no `node:ffi` (`NodeFfi.windowsNeeds`), or a library could not be opened.
 */
export const functionsOf = Effect.fn("EntrySecurity.functionsOf")(function*(
  path: string,
  module: object | undefined,
  version: string
) {
  if (!hasFfi(module)) return yield* new SecurityCallFailed({ path, reason: NodeFfi.windowsNeeds(version) })
  const { dlopen, toBuffer, getRawPointer } = module
  return yield* Effect.try({
    try: (): Functions => ({
      nt: dlopen("ntdll.dll", ntSignatures).functions,
      kernel: dlopen("kernel32.dll", kernelSignatures).functions,
      security: dlopen("advapi32.dll", securitySignatures).functions,
      toBuffer,
      getRawPointer,
      lstat
    }),
    catch: (cause) =>
      new SecurityCallFailed({ path, reason: `Windows' security functions could not be opened: ${String(cause)}` })
  })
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
 * there (`entryWith`), through `node:ffi`, which this Node must have
 * (`functionsOf`).
 */
export const entryOf = Effect.fn("EntrySecurity.entryOf")(function*(path: string, limit?: number) {
  return yield* entryWith(yield* functions(path), path, limit)
})

/** The security identifier of the account this process runs as (`userWith`). */
export const user = Effect.fn("EntrySecurity.user")(function*() {
  return yield* userWith(yield* functions("this process"))
})

/** Makes the folder `path` with the access list `list` from the call that makes it, and marks it (`makeFolderWith`). */
export const makeFolder = Effect.fn("EntrySecurity.makeFolder")(function*(path: string, list: string) {
  return yield* makeFolderWith(yield* functions(path), path, list)
})
