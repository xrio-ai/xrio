// SPDX-License-Identifier: MIT
import { Effect, Schema } from "effect"
import { lstat } from "node:fs/promises"
import { win32 } from "node:path"
import { isFullyQualifiedOn } from "./StateDirectory.ts"

// On Windows, through `node:ffi`, with no program started:
// - an entry's kind, the number of its names, its owner and its access list,
//   read from one handle opened for its security and attributes, and for its
//   data too where a regular file's bytes are asked for, which then come from
//   the same handle (`entryWith`), opened by the name Windows reads the path
//   as, only where that names an entry on a drive or a share (`nameOf`):
//   Windows' own `GetFullPathNameW`, `GetFileType`, `GetFileInformationByHandle`,
//   `GetSecurityInfo`, `GetSecurityDescriptorControl` and `ReadFile`, and the
//   list's entries read from the bytes Windows keeps them in, each one's
//   type, flags, rights and account, with no text read. A condition an entry
//   holds is never read, only its type seen, so nothing can hide inside one,
//   and a read writes nothing;
// - the account a process runs as, read from its token (`tokenAccount`),
//   this process's (`userWith`) or, by a caller that opens it, another's; and
//   a security identifier written as Windows writes it (`sidText`).
// `node:ffi` is given by the caller, as it loaded it (`functionsOf`), since
// how a program loads a module Node marks as experimental is its own to
// choose. Every call is synchronous: it holds the event loop while it runs.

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
const kernelSignatures = {
  GetFullPathNameW: { arguments: ["buffer", "uint32", "buffer", "uint64"], return: "uint32" },
  CompareStringOrdinal: { arguments: ["buffer", "int32", "buffer", "int32", "int32"], return: "int32" },
  CreateFileW: { arguments: ["buffer", "uint32", "uint32", "uint64", "uint32", "uint32", "uint64"], return: "pointer" },
  CloseHandle: { arguments: ["pointer"], return: "int32" },
  LocalFree: { arguments: ["pointer"], return: "pointer" },
  GetFileType: { arguments: ["pointer"], return: "uint32" },
  GetFileInformationByHandle: { arguments: ["pointer", "buffer"], return: "int32" },
  GetFileInformationByHandleEx: { arguments: ["pointer", "int32", "buffer", "uint32"], return: "int32" },
  ReadFile: { arguments: ["pointer", "buffer", "uint32", "buffer", "uint64"], return: "int32" },
  SetFileInformationByHandle: { arguments: ["pointer", "int32", "buffer", "uint32"], return: "int32" },
  GetDriveTypeW: { arguments: ["buffer"], return: "uint32" },
  MoveFileExW: { arguments: ["buffer", "buffer", "uint32"], return: "int32" },
  GetCurrentProcess: { arguments: [], return: "pointer" }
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
const securitySignatures = {
  GetSecurityInfo: {
    arguments: ["pointer", "uint32", "uint32", "buffer", "uint64", "buffer", "uint64", "buffer"],
    return: "uint32"
  },
  GetSecurityDescriptorControl: { arguments: ["pointer", "buffer", "buffer"], return: "int32" },
  GetLengthSid: { arguments: ["pointer"], return: "uint32" },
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
 * The Windows functions the reads here call, as `node:ffi` opens them,
 * `node:ffi`'s ways of reading Windows' memory and where a buffer is, and
 * Node's `lstat`, which tells an entry that could not be opened from one that
 * is not there. Each read takes the part it uses (`EntryFunctions`,
 * `UserFunctions`), for which a test gives stand-ins.
 */
export interface Functions {
  /**
   * From `kernel32.dll`: read the full path Windows reads a path as, compare
   * two names without case as Windows compares them, open an entry, read
   * whether a handle is on a disk's file or folder, or on a pipe or another
   * device, read its attributes and names, read the names a folder holds, as
   * Windows keeps them, and an entry's reparse tag, read a file's bytes from
   * where the handle stands, set what Windows does with a file open as a
   * handle, as removing it once the handle closes, read what kind of drive a
   * root is on, as a network drive, move an entry to another name, give this
   * process's own handle, close a handle, and free what was given.
   */
  readonly kernel: {
    readonly GetFullPathNameW: (path: Buffer, size: number, buffer: Buffer, filePart: bigint) => number
    readonly CompareStringOrdinal: (
      first: Buffer,
      firstLength: number,
      second: Buffer,
      secondLength: number,
      ignoreCase: number
    ) => number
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
    readonly GetFileType: (handle: bigint) => number
    readonly GetFileInformationByHandle: (handle: bigint, information: Buffer) => number
    readonly GetFileInformationByHandleEx: (
      handle: bigint,
      informationClass: number,
      information: Buffer,
      size: number
    ) => number
    readonly ReadFile: (handle: bigint, buffer: Buffer, length: number, read: Buffer, overlapped: bigint) => number
    readonly SetFileInformationByHandle: (
      handle: bigint,
      informationClass: number,
      information: Buffer,
      size: number
    ) => number
    readonly GetDriveTypeW: (root: Buffer) => number
    readonly MoveFileExW: (from: Buffer, to: Buffer, flags: number) => number
    readonly GetCurrentProcess: () => bigint
  }
  /**
   * From `ntdll.dll`: open or make an entry by a name Windows' object
   * manager reads, or by a name relative to a folder open as a handle, and
   * give a handle on the very entry opened or made, with Windows' own status.
   */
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
   * From `advapi32.dll`: read an open entry's owner and list, its
   * descriptor's flags, and an identifier's length; and read the account of a
   * process's token.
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
    | "GetFullPathNameW"
    | "CompareStringOrdinal"
    | "CreateFileW"
    | "CloseHandle"
    | "LocalFree"
    | "GetFileType"
    | "GetFileInformationByHandle"
    | "ReadFile"
  >
  readonly security: Pick<Functions["security"], "GetSecurityInfo" | "GetSecurityDescriptorControl" | "GetLengthSid">
  readonly toBuffer: Functions["toBuffer"]
  readonly lstat: Functions["lstat"]
}

/** What `userWith` calls of the functions, to read this process's account. */
export interface UserFunctions {
  readonly kernel: Pick<Functions["kernel"], "GetCurrentProcess" | "CloseHandle">
  readonly security: TokenFunctions
  readonly getRawPointer: Functions["getRawPointer"]
}

/** The part of `node:ffi` the reads use, which Node 24's types, the ones the packages compile against, do not declare. */
interface Ffi {
  readonly dlopen: {
    (path: string, signatures: typeof kernelSignatures): { readonly functions: Functions["kernel"] }
    (path: string, signatures: typeof ntSignatures): { readonly functions: Functions["nt"] }
    (path: string, signatures: typeof securitySignatures): { readonly functions: Functions["security"] }
  }
  readonly toBuffer: Functions["toBuffer"]
  readonly getRawPointer: Functions["getRawPointer"]
}

/**
 * Whether `module`, `node:ffi` as this Node loads it, holds what the reads
 * use, `dlopen`, `toBuffer` and `getRawPointer`: false where there is none,
 * as on Node 24, or one without them. The Engine's `NodeFfi.offers` asks the
 * same of the functions it names; an MIT package imports nothing of the
 * Engine's, so each keeps its own, and a change to one is made to both.
 */
export const hasFfi = (module: object | undefined): module is Ffi =>
  module !== undefined
  && ["dlopen", "toBuffer", "getRawPointer"].every((name) => typeof Reflect.get(module, name) === "function")

/**
 * The first Node release the packages take whose `node:ffi` holds what the
 * reads use (`hasFfi`), as its users write it: the release a refusal names
 * where a runtime has no such module, the same in the Engine and in a
 * client.
 */
export const firstFfiRelease = "26.12.1"

// From the Windows SDK's `winnt.h`, `fileapi.h` and `accctrl.h`.
const READ_CONTROL = 0x00020000
const FILE_READ_DATA = 0x1
const FILE_READ_ATTRIBUTES = 0x80
const FILE_SHARE_ALL = 0x1 | 0x2 | 0x4
const OPEN_EXISTING = 3
const FILE_FLAG_BACKUP_SEMANTICS = 0x02000000
const FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000
const SECURITY_SQOS_PRESENT = 0x00100000
const SECURITY_ANONYMOUS = 0
const FILE_TYPE_DISK = 1
const FILE_ATTRIBUTE_DIRECTORY = 0x10
const FILE_ATTRIBUTE_REPARSE_POINT = 0x400
const SE_FILE_OBJECT = 1
const OWNER_SECURITY_INFORMATION = 0x1
const DACL_SECURITY_INFORMATION = 0x4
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
 * Whether `cause` is Node's error for an entry that is not there (`ENOENT`),
 * and no other: the Engine's `SystemErrors.isMissing`, which an MIT package
 * does not import, so a change to one is made to both.
 */
const isMissing = (cause: unknown) => cause instanceof Error && "code" in cause && cause.code === "ENOENT"

/**
 * Whether nothing is at `name`, the name `entryWith` opened for `path`, in
 * the extended form, read through `functions`' `lstat`: only where the
 * system says there is no such entry (`ENOENT`, `isMissing`). Any other
 * failure is the read's, with the system's error, since an entry still
 * there would otherwise go unread. Node rewrites a name in the extended form
 * before the system reads it, as its path module reads `.`, `..`, `/` and
 * doubled separators, and does so given its bytes as well, as a hosted
 * runner showed; so where it would read `name` as another, which only a path
 * given in that form with such a part can be, `lstat` would look at another
 * entry than the one opened, and the read is refused, saying so.
 */
const missing = (functions: EntryFunctions, path: string, name: string) => {
  const nodeReads = win32.toNamespacedPath(name)
  if (nodeReads !== name) {
    return Effect.fail(
      new SecurityCallFailed({
        path,
        reason: `it could not be opened to read its owner and access list, and whether it is there cannot be read: `
          + `Node reads its name as ${nodeReads}, another entry, where Windows reads it as written`
      })
    )
  }
  return Effect.tryPromise({
    try: () =>
      functions.lstat(name).then(
        () => false,
        (cause: unknown) => (isMissing(cause) ? true : Promise.reject(cause))
      ),
    catch: (cause) =>
      new SecurityCallFailed({
        path,
        reason: `it could not be opened to read its owner and access list, and whether it is there could not be read: ${
          cause instanceof Error ? cause.message : String(cause)
        }`
      })
  })
}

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
 * The start of a name in Windows' extended form that names a drive, as
 * `\\?\C:\`, or a share, as `\\?\UNC\server\share`, with the share as its
 * group, and the separator after the share where there is one. The server's and
 * the share's names hold no `/`, which the extended form reads as part of a
 * name, so that `\\?\UNC\server\share/file/` is not taken for the root of a
 * share named `share/file/`. A drive's letter is one of ASCII's, and `UNC` is
 * matched letter by letter, with no folding of case, which would take the
 * Kelvin sign for a `K` and the long `ſ` for an `s`, where Windows names no
 * drive so. Any other name in that form starts at a device by its device's
 * name, as a pipe, a console, the null device, a volume or a drive's device
 * itself (`\\?\C:`), whose handle Windows calls a disk's for a volume; it is
 * refused even where it leads to a file or a folder on a disk, as a volume's
 * own name does.
 */
const diskRoot = /^\\\\\?\\(?:[A-Za-z]:\\|[Uu][Nn][Cc]\\[^\\/]+\\([^\\/]+)(?:\\|$))/u

/**
 * The shares through which a server gives its named pipes and mailslots, and
 * the one SMB serves them through, rather than files: a path through
 * `\\server\pipe\` opens a pipe of that server, this machine's among them,
 * and so connects to whatever process serves it.
 */
const pipeShares = ["PIPE", "MAILSLOT", "IPC$"]

/** `CompareStringOrdinal`'s answers that two names differ, the first before or after the second. */
const CSTR_LESS_THAN = 1
const CSTR_GREATER_THAN = 3

/**
 * Whether `share` is one of `pipeShares`, as JavaScript folds case or as
 * Windows compares names without case, by its own table of upper case
 * (`CompareStringOrdinal`, through `kernel`), which may take for one letter a
 * character JavaScript's folding keeps apart, as the dotless `ı` for `I`; and
 * where Windows cannot compare them, so that a share it could not judge is
 * refused rather than opened.
 */
const isPipeShareOf = (kernel: Pick<Functions["kernel"], "CompareStringOrdinal">, share: string) =>
  pipeShares.some((name) => {
    if (share.toUpperCase() === name || share.toLowerCase() === name.toLowerCase()) return true
    const compared = kernel.CompareStringOrdinal(
      Buffer.from(`${share}\0`, "utf16le"),
      -1,
      Buffer.from(`${name}\0`, "utf16le"),
      -1,
      1
    )
    return compared !== CSTR_LESS_THAN && compared !== CSTR_GREATER_THAN
  })

/**
 * The full path Windows reads `path` as, by its own `GetFullPathNameW`
 * through `kernel`, which only rewrites text and opens nothing: what an
 * ordinary open of `path` would reach, with its `.` and `..` parts, its `/`
 * and its doubled separators read, a period or a space at a part's end taken
 * as Windows takes it, and a device's name as the device, as the Windows this
 * runs on reads each; `undefined` where Windows gives none.
 */
const fullPathOf = (kernel: Pick<Functions["kernel"], "GetFullPathNameW">, path: string): string | undefined => {
  const name = Buffer.from(`${path}\0`, "utf16le")
  let size = Math.max(path.length + 1, 260)
  // The answer cannot change between two calls made one after the other on this thread, whatever the path, so a
  // second, at the size the first asked for, is the last; one past it fails closed, as no answer.
  for (let tries = 0; tries < 2; tries++) {
    const buffer = Buffer.alloc(2 * size)
    const length = kernel.GetFullPathNameW(name, size, buffer, 0n)
    if (length === 0) return undefined
    if (length < size) return buffer.subarray(0, 2 * length).toString("utf16le")
    size = length
  }
  return undefined
}

/**
 * The full path Windows reads `path` as, through `kernel`: a path in the
 * extended form, `\\?\` before it, as written, since Windows opens such a path
 * as written and `GetFullPathNameW` would rewrite it, reading a `.`, a `..`
 * or a period at a part's end that Windows' own open of it keeps; any other
 * as `GetFullPathNameW` gives it (`fullPathOf`), a relative one read from
 * this process's current folder; `undefined` where Windows gives none.
 */
const readingOf = (kernel: Pick<Functions["kernel"], "GetFullPathNameW">, path: string): string | undefined =>
  path.startsWith("\\\\?\\") ? path : fullPathOf(kernel, path)

/**
 * What `nameOf` or `folderNameOf` gives for a path: the name, in the extended
 * form, it is opened by or that a name is joined to, with the root of drive
 * or share it starts with and how a refusal names what Windows read; or why
 * it gives none.
 */
export type NameToOpen =
  | { readonly _tag: "Open"; readonly name: string; readonly root: string; readonly read: string }
  | { readonly _tag: "Refused"; readonly reason: string }

/** How Windows reads a path and a share's name, as `nameOf` asks it (`windowsReadingOf`). */
export interface WindowsReading {
  /** The full path Windows reads a path as (`readingOf`), or `undefined` where it gives none. */
  readonly fullPath: (path: string) => string | undefined
  /** Whether Windows reads a share's name as one of the shares of pipes and mailslots (`isPipeShareOf`). */
  readonly isPipeShare: (share: string) => boolean
}

/** How Windows reads a path and a share's name, asked through `kernel`. */
export const windowsReadingOf = (
  kernel: Pick<Functions["kernel"], "GetFullPathNameW" | "CompareStringOrdinal">
): WindowsReading => ({
  fullPath: (path) => readingOf(kernel, path),
  isPipeShare: (share) => isPipeShareOf(kernel, share)
})

/** Why a path that is not fully qualified is refused. */
const notFullyQualified =
  "it is not fully qualified, from a drive's letter and its separator or a share's server and name, so Windows "
  + "would read it from this process's current folder or drive: name it in full"

/** Why `nameOf` opens no name. */
const refused = (reason: string): NameToOpen => ({ _tag: "Refused", reason })

/**
 * The name, in the extended form, of the folder Windows reads `path` as, as
 * `windows` gives it (`windowsReadingOf`), or why it names none: the rule
 * `nameOf` holds a path to, but for a separator at its end, which is a
 * folder's own. So a folder a name is joined to, as a state directory is, is
 * held to the rule before the name is joined: a volume's device given as one,
 * `\\?\C:`, is refused, where the path joined to it, `\\?\C:\engine.key`,
 * would name a file at the drive's root. Refused, before anything is opened:
 * - a path that is not fully qualified (`isFullyQualifiedOn`), which Windows
 *   would read from this process's current folder or drive;
 * - an answer that names no drive and no share (`diskRoot`), as a pipe's, a
 *   device's, the null device's or a volume's does, since opening a pipe's
 *   name connects to whatever process serves it; and one through a share of
 *   pipes and mailslots, as Windows compares a share's name
 *   (`isPipeShareOf`), for the same reason.
 * Otherwise the answer is named in the extended form, `\\?\` before a
 * drive's, `\\?\UNC\` before a share's and in place of a `\\.\` before
 * either, which Windows opens as written, so that nothing is read again
 * between the answer and the open.
 */
export const folderNameOf = (path: string, windows: WindowsReading): NameToOpen => {
  if (!isFullyQualifiedOn("win32", path)) return refused(notFullyQualified)
  const answer = windows.fullPath(path)
  if (answer === undefined) return refused("Windows could not read it as a path")
  const name = /^[A-Za-z]:\\/u.test(answer)
    ? `\\\\?\\${answer}`
    : /^\\\\[?.]\\/u.test(answer)
    ? `\\\\?\\${answer.slice(4)}`
    : answer.startsWith("\\\\")
    ? `\\\\?\\UNC\\${answer.slice(2)}`
    : answer
  const read = answer === path ? "it" : `Windows reads it as ${answer}, which`
  const root = diskRoot.exec(name)
  if (root === null) {
    return refused(
      `${read} names no drive and no share, as a pipe's or another device's name does, and only a file or a folder `
        + "on a drive or a share is read"
    )
  }
  const share = root[1]
  if (share !== undefined && windows.isPipeShare(share)) {
    return refused(
      `${read} is in the share ${
        JSON.stringify(share)
      }, through which a server gives its pipes and mailslots, not files, and only a file or a folder is read`
    )
  }
  return { _tag: "Open", name, root: root[0], read }
}

/** What `readOpened` read of an entry: what was found, or why it is refused. */
type Read = { readonly found: Found } | { readonly failure: string }

/**
 * Reads the entry `handle` was opened on, an open with backup semantics where
 * `backup` holds, and closes it: what was found or why it is refused, or
 * `PlainOnly` for a file opened with backup semantics, of which nothing but
 * its type and attributes is read.
 */
function readOpened(functions: EntryFunctions, handle: bigint, backup: false, limit: number | undefined): Read
function readOpened(
  functions: EntryFunctions,
  handle: bigint,
  backup: true,
  limit: number | undefined
): Read | "PlainOnly"
function readOpened(
  functions: EntryFunctions,
  handle: bigint,
  backup: boolean,
  limit: number | undefined
): Read | "PlainOnly" {
  const { kernel, security, toBuffer } = functions
  try {
    // A pipe or a device has no directory bit either, and would otherwise be read as a file.
    if (kernel.GetFileType(handle) !== FILE_TYPE_DISK) {
      return { failure: "it is no file or folder on a disk, as a pipe or another device is" }
    }
    const information = Buffer.alloc(FILE_INFORMATION_SIZE)
    if (kernel.GetFileInformationByHandle(handle, information) === 0) {
      return { failure: "its attributes could not be read" }
    }
    const attributes = information.readUInt32LE(FILE_ATTRIBUTES_AT)
    const kind = (attributes & FILE_ATTRIBUTE_DIRECTORY) === 0 ? "File" : "Folder"
    // A file is read only through a plain open, which is refused where this user may not read its list; through
    // backup semantics, only its type and attributes are read.
    if (kind === "File" && backup) return "PlainOnly"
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
}

/**
 * The one name `entryWith` opens for `path`, or why it opens none, by how
 * Windows reads `path`, as `windows` gives it (`windowsReadingOf`): the read
 * opens what an ordinary open of `path` would reach, so that the two cannot
 * differ, and its rule is on Windows' answer, not on the spelling. Refused,
 * before anything is opened, what `folderNameOf` refuses, and an answer that
 * ends in a separator, `\` or `/`, but a root's, since through a share
 * Windows opens a file by such a name, though it asks for a folder.
 */
export const nameOf = (path: string, windows: WindowsReading): NameToOpen => {
  const named = folderNameOf(path, windows)
  return named._tag === "Open" && /[\\/]$/u.test(named.name) && named.name !== named.root
    ? refused(
      `${named.read} ends in a separator, which asks for a folder, though through a share Windows opens a file by `
        + "such a name: name it without that end"
    )
    : named
}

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
 * What the entry at `path`, fully qualified, is, read through `functions` from
 * one handle opened for its security and attributes, and for its data where
 * `limit` is given, by any sharing, so that no other process's open is refused
 * meanwhile; with no link or junction at the name followed, so that what is
 * read is the entry's own; and by the one name `nameOf` gives, the full path
 * Windows reads `path` as, in the extended form, which Windows opens as
 * written, so that what is opened is what an ordinary open of `path` would
 * reach. A path not fully qualified, or whose answer names no drive or share,
 * or a share of pipes, or ends in a separator and is no root, is refused before
 * anything is opened (`nameOf`); and a handle that is not on a disk's file or
 * folder, as a pipe's or a device's, which has no directory bit either, is
 * refused before anything else is read of it. The open asks that whatever
 * serves what it reaches may act for this process only as an anonymous account
 * (`SECURITY_ANONYMOUS`), so that a pipe's server reached by a name the rule on
 * Windows' answer lets through can neither act as this user nor read its
 * account by acting as it, though a local pipe's server can still read the
 * client's process and session from its own handle. With no such request, a
 * pipe's server cannot act as a client that wrote nothing, which this read
 * never writes; with one for identification alone, it learns the client's
 * account at once, as a hosted runner showed. A file or a folder on a disk
 * opens as before, through a share too. Its owner and its list come from one
 * `GetSecurityInfo` on that handle, so that they are one entry's. A file is
 * opened as any account opens one, so that a deny of reading its list holds
 * against this user; a folder can only be opened with backup semantics, which
 * for an account whose backup privilege is enabled, as an administrator's
 * elevated process may have, reads its list whatever it says. A file that opens
 * only so is refused, as one whose list this user may not read, or, where its
 * contents were asked for, whose list or contents, as either may be what is
 * denied; nothing of it but its type and attributes is read through that
 * handle. Where `limit` is given, the handle also reads data, and a regular
 * file's bytes come from it (`contentsOf`), so that what is judged of the entry
 * and what is read of it are one file's. `undefined` where nothing is there: an
 * entry that could not be opened and that the system says is not there
 * (`missing`); one that could not be opened and is still there, or of which
 * that cannot be read, is refused.
 *
 * Why an open failed is not read (`unopened`), so an entry placed after it
 * failed, as another process makes one this one was about to read, is found
 * by what comes after. A file placed after the plain open failed is found by
 * the open with backup semantics, as one that opens only so: the plain open
 * is tried once more, and the file read from the handle it gives. An entry
 * placed after both opens missed it is found by `lstat`, as one still there:
 * both opens are tried once more, as above, but a file that opens only with
 * backup semantics is then refused. Each is tried once more and no further,
 * and nothing is read that the first try, made a moment later, would not.
 */
export const entryWith = Effect.fn("EntrySecurity.entryWith")(function*(
  functions: EntryFunctions,
  path: string,
  limit?: number
) {
  const named = yield* Effect.try({
    try: () => nameOf(path, windowsReadingOf(functions.kernel)),
    catch: (cause) =>
      new SecurityCallFailed({ path, reason: `reading the full path Windows reads it as failed: ${String(cause)}` })
  })
  if (named._tag === "Refused") return yield* new SecurityCallFailed({ path, reason: named.reason })
  const name = Buffer.from(`${named.name}\0`, "utf16le")
  const open = (backup: boolean) =>
    functions.kernel.CreateFileW(
      name,
      READ_CONTROL | FILE_READ_ATTRIBUTES | (limit === undefined ? 0 : FILE_READ_DATA),
      FILE_SHARE_ALL,
      0n,
      OPEN_EXISTING,
      FILE_FLAG_OPEN_REPARSE_POINT | SECURITY_SQOS_PRESENT | SECURITY_ANONYMOUS
        | (backup ? FILE_FLAG_BACKUP_SEMANTICS : 0),
      0n
    )
  const failed = (cause: unknown) =>
    new SecurityCallFailed({ path, reason: `reading its security failed: ${String(cause)}` })
  // Where its bytes were asked for, the open asked to read them too, so either may be what is denied.
  const unlisted = limit === undefined
    ? "this user may not read its access list"
    : "this user may not read it, or its access list"
  // Opens it plainly, then with backup semantics where that fails, and reads it from the handle one gave, or
  // `undefined` where neither opens. A file that opens only with backup semantics is refused, but where
  // `plainAgain` holds: then it may have been placed between the two opens, so the plain open is tried once more,
  // and the file read from it where it opens.
  const attempt = (plainAgain: boolean): Read | undefined => {
    const plain = open(false)
    if (valid(plain)) return readOpened(functions, plain, false, limit)
    const backup = open(true)
    if (!valid(backup)) return undefined
    const throughBackup = readOpened(functions, backup, true, limit)
    if (throughBackup !== "PlainOnly") return throughBackup
    const again = plainAgain ? open(false) : undefined
    return again !== undefined && valid(again) ? readOpened(functions, again, false, limit) : { failure: unlisted }
  }
  const first = yield* Effect.try({ try: () => attempt(true), catch: failed })
  if (first === undefined && (yield* missing(functions, path, named.name))) return undefined
  // Neither open gave a handle, yet the entry is there now. It may have been placed after both, and would then open
  // as the first try would have opened it, so both are tried once more, with no further plain open after the backup
  // one's file; an entry there all along fails them again, and is refused.
  const read = first ?? (yield* Effect.try({ try: () => attempt(false), catch: failed }))
  if (read === undefined) return yield* new SecurityCallFailed({ path, reason: unopened(limit !== undefined) })
  return "found" in read ? read.found : yield* new SecurityCallFailed({ path, reason: read.failure })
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
 * The functions the reads call, opened from Windows' libraries through
 * `module`, `node:ffi` as the caller loaded it, with Node's `lstat`; or the
 * failure, for `path`, that they cannot be: `unavailable`, the caller's
 * reason, where `module` is none or lacks what the reads use (`hasFfi`), or
 * a library that could not be opened.
 */
export const functionsOf = Effect.fn("EntrySecurity.functionsOf")(function*(
  path: string,
  module: object | undefined,
  unavailable: string
) {
  if (!hasFfi(module)) return yield* new SecurityCallFailed({ path, reason: unavailable })
  const { dlopen, toBuffer, getRawPointer } = module
  return yield* Effect.try({
    try: (): Functions => ({
      kernel: dlopen("kernel32.dll", kernelSignatures).functions,
      nt: dlopen("ntdll.dll", ntSignatures).functions,
      security: dlopen("advapi32.dll", securitySignatures).functions,
      toBuffer,
      getRawPointer,
      lstat
    }),
    catch: (cause) =>
      new SecurityCallFailed({ path, reason: `Windows' security functions could not be opened: ${String(cause)}` })
  })
})
