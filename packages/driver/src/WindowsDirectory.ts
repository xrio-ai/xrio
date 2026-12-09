// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The synchronous calls through `node:ffi` that create, hold, list and
 * remove a launch's directory on Windows, and judge a placeholder at its
 * path: each opens an entry as itself, never through a link or a junction,
 * and works through that handle. They hold the thread that makes them for as
 * long as Windows takes, which a real-time scanner can stretch to seconds,
 * so a launch makes them on a worker of its own (`WindowsDirectoryCalls`).
 * This module imports no more than they need, so that the worker loads
 * little.
 */
import { Effect } from "effect"
import { randomInt } from "node:crypto"
import { win32 } from "node:path"
import { firstFfiRelease, type Functions, functionsOf } from "xrio-contract/windows"
import { wideName } from "./WindowsMove.ts"
import { type EntryKind, holdsLauncherFile, type WalkCalls } from "./WindowsWalk.ts"

/**
 * A directory's identity on Windows: its volume's serial number and its file
 * index, which no other entry on that volume has while it exists.
 */
export interface Identity {
  readonly volume: number
  readonly index: bigint
}

/** Whether two identities (`Identity`) name the same entry. */
export const sameIdentity = (one: Identity, other: Identity) => one.volume === other.volume && one.index === other.index

/** The identity (`Identity`) of the entry open as `handle`, read through `kernel`; undefined where it cannot be read. */
export const identityOf = (kernel: Pick<Functions["kernel"], "GetFileInformationByHandle">, handle: bigint) => {
  const information = Buffer.alloc(FILE_INFORMATION_SIZE)
  if (kernel.GetFileInformationByHandle(handle, information) === 0) return undefined
  return {
    volume: information.readUInt32LE(VOLUME_AT),
    index: (BigInt(information.readUInt32LE(INDEX_HIGH_AT)) << 32n) | BigInt(information.readUInt32LE(INDEX_LOW_AT))
  } satisfies Identity
}

/**
 * How many random names `createDirectory` tries, each further one only
 * where an entry holds the one before: as `mkdtemp` does, of names no
 * launch has a reason to repeat.
 */
const createTries = 100

/** The characters of a launch directory's random name, as `mkdtemp`'s. */
const nameCharacters = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"

/**
 * `path`, absolute, as Windows' object manager names it: its extended form,
 * which Windows does not normalize, with `\??\` in place of that form's
 * `\\?\`; undefined for a path that has no such form.
 */
const ntPath = (path: string) => {
  const extended = win32.toNamespacedPath(path)
  return extended.startsWith("\\\\?\\") ? `\\??\\${extended.slice(4)}` : undefined
}

/**
 * A launch's directory as `createDirectory` made it: its path, its identity
 * (`Identity`), read from the handle that created it, and the handle that
 * holds its launcher's file, created in it relative to that handle.
 */
export interface CreatedDirectory {
  readonly path: string
  readonly identity: Identity
  readonly hold: bigint
}

/**
 * Creates a directory in `directory`, through `calls`, named `prefix` and six
 * random characters, as `mkdtemp` names one, through one `NtCreateFile` call
 * that makes a directory and never opens one, which gives a handle on the
 * very directory made; reads its identity (`Identity`) from that handle; and,
 * while that handle still holds the directory, so that nothing can move it
 * away or take its name, creates its launcher's file, named `marker`, in it,
 * relative to that handle (`createFileIn`), and keeps that file's handle,
 * which shares no removal, as the launcher's hold. So the identity is the
 * directory created, and the launcher's file is in it, whatever is at its
 * path by then. A name an entry already holds is left, and another tried, at
 * most `createTries`. Gives the directory and the hold, or why it could not:
 * Windows' status where a call fails, and where the identity cannot be read
 * or the file cannot be created, whether Windows agreed to remove the
 * directory made, through the same handle.
 */
export const createDirectory = (
  calls: WindowsFunctions,
  directory: string,
  prefix: string,
  marker: string
): CreatedDirectory | { readonly reason: string } => {
  for (let tries = 0; tries < createTries; tries++) {
    const name = Array.from({ length: 6 }, () => nameCharacters[randomInt(nameCharacters.length)]).join("")
    const path = win32.join(directory, `${prefix}${name}`)
    const named = ntPath(path)
    if (named === undefined) return { reason: `${path} has no extended form` }
    const handle = Buffer.alloc(8)
    const status = calls.NtCreateFile(
      handle,
      (DELETE | FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | SYNCHRONIZE) >>> 0,
      objectAttributes(0n, Buffer.from(named, "utf16le"), calls.getRawPointer),
      Buffer.alloc(IO_STATUS_BLOCK_SIZE),
      0n,
      FILE_ATTRIBUTE_NORMAL,
      FILE_SHARE_READ | FILE_SHARE_WRITE,
      FILE_CREATE,
      FILE_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT_OPTION,
      0n,
      0
    )
    if (status === STATUS_OBJECT_NAME_COLLISION) continue
    if (status !== 0) return { reason: `Windows did not create ${path}: ${statusText(status)}` }
    const made = handle.readBigUInt64LE(0)
    try {
      const removal = () =>
        disposed(calls, made)
          ? "Windows agreed to remove it"
          : "Windows refused to remove it, so it is left"
      const identity = identityOf(calls, made)
      if (identity === undefined) return { reason: `the identity of ${path} could not be read, and ${removal()}` }
      const hold = createFileIn(calls, made, Buffer.from(marker, "utf16le"), FILE_READ_ATTRIBUTES)
      if (typeof hold === "number") {
        return { reason: `Windows did not create ${marker} in ${path}: ${statusText(hold)}, and ${removal()}` }
      }
      return { path, identity, hold }
    } finally {
      calls.CloseHandle(made)
    }
  }
  return { reason: `${createTries} names in a row were taken in ${directory}` }
}

/** An `NTSTATUS`, as a reason names it. */
const statusText = (status: number) => `status 0x${(status >>> 0).toString(16).padStart(8, "0")}`

/**
 * Creates a file named `name`, UTF-16 as Windows holds it, in the directory
 * open as `parent`, through `calls`, by `NtCreateFile` relative to that
 * handle, never by a path, so that it goes into that very directory, though
 * another process has since moved it or made it a junction in place, and
 * never opening an entry already at that name; with `access` beside the
 * right to wait on it, sharing no removal, so that while the handle is open
 * no other process can rename or remove it. Gives its handle, or Windows'
 * status where it could not.
 */
const createFileIn = (calls: WindowsFunctions, parent: bigint, name: Buffer, access: number): bigint | number => {
  const handle = Buffer.alloc(8)
  const status = calls.NtCreateFile(
    handle,
    (access | SYNCHRONIZE) >>> 0,
    objectAttributes(parent, name, calls.getRawPointer),
    Buffer.alloc(IO_STATUS_BLOCK_SIZE),
    0n,
    FILE_ATTRIBUTE_NORMAL,
    FILE_SHARE_READ | FILE_SHARE_WRITE,
    FILE_CREATE,
    FILE_NON_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT_OPTION,
    0n,
    0
  )
  return status === 0 ? handle.readBigUInt64LE(0) : status
}

/**
 * Gives the directory open as `parent` its launcher's file, named `marker`,
 * through `calls`, created relative to that handle (`createFileIn`), so that
 * it goes into the directory held, never through a junction another process
 * put at its path or made of it in place, and closes it. Where an entry
 * already holds that name, it is judged as a sweep judges the launcher's
 * file (`WindowsWalk.holdsLauncherFile`): the entry of exactly that name, a
 * file as its own handle shows. Gives why the directory holds no launcher's
 * file, undefined where it does.
 */
export const markIn = (calls: WindowsFunctions, parent: bigint, marker: string): string | undefined => {
  const name = Buffer.from(marker, "utf16le")
  const created = createFileIn(calls, parent, name, FILE_READ_ATTRIBUTES)
  if (typeof created !== "number") {
    calls.CloseHandle(created)
    return undefined
  }
  if (created !== STATUS_OBJECT_NAME_COLLISION) return `Windows did not create it: ${statusText(created)}`
  return holdsLauncherFile(walkCalls(calls), parent, name)
    ? undefined
    : "an entry already holds its name that is no launcher's file, as a folder, a link, or a file of the name in "
      + "another case, or one that could not be judged"
}

/**
 * Whether the entry at `path` is a directory, opened as itself
 * (`openEntry`), that holds its launcher's file, named `marker`, judged
 * through that handle (`WindowsWalk.holdsLauncherFile`): the entry of exactly
 * that name, opened relative to it, a file as its own handle shows.
 */
export const marked = (calls: WindowsFunctions, path: string, marker: string): boolean => {
  const opened = openEntry(calls, Buffer.from(win32.toNamespacedPath(path), "utf16le"))
  if (opened.handle === undefined) return false
  try {
    return opened.kind === "directory" &&
      holdsLauncherFile(walkCalls(calls), opened.handle, Buffer.from(marker, "utf16le"))
  } finally {
    calls.CloseHandle(opened.handle)
  }
}

/**
 * An entry opened as itself (`openEntry`): its handle, to close, undefined
 * where it could not be opened; and what it is, undefined where that could not
 * be read.
 */
export interface OpenedEntry {
  readonly handle: bigint | undefined
  readonly kind: EntryKind | undefined
}

/**
 * Opens the entry at `path`, UTF-16 as Windows holds it, in the extended
 * form, through `kernel`, as itself, never through a link or a junction at
 * that name, to list it, if it is a directory, read it, if a file, and read its
 * attributes, with `access` beside them, sharing no removal, so that while the
 * handle is open no other process can rename, remove or replace it; and reads
 * what it is from that handle (`kindOf`), the handle closed should that read
 * throw. The listing right is what makes the
 * hold on a directory: Windows checks no sharing against an open for
 * attributes alone, so such a handle keeps nothing from moving.
 */
export const openEntry = (
  kernel: Pick<Functions["kernel"], "CreateFileW" | "GetFileInformationByHandleEx" | "CloseHandle">,
  path: Buffer,
  access = 0
): OpenedEntry => {
  const handle = kernel.CreateFileW(
    Buffer.concat([path, WIDE_NUL]),
    access | FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES,
    FILE_SHARE_READ | FILE_SHARE_WRITE,
    0n,
    OPEN_EXISTING,
    FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
    0n
  )
  if (handle === 0n || BigInt.asUintN(64, handle) === INVALID_HANDLE_VALUE) {
    return { handle: undefined, kind: undefined }
  }
  let handedOn = false
  try {
    const opened: OpenedEntry = { handle, kind: kindOf(kernel, handle) }
    handedOn = true
    return opened
  } finally {
    if (!handedOn) kernel.CloseHandle(handle)
  }
}

/**
 * What the entry open as `handle` is, read through `kernel` from that handle
 * (`FileAttributeTagInfo`): a link or a junction, any entry whose reparse tag
 * says it names another entry, which Windows marks so; a directory; or
 * anything else, a file. Undefined where it cannot be read.
 */
const kindOf = (kernel: Pick<Functions["kernel"], "GetFileInformationByHandleEx">, handle: bigint) => {
  const tag = Buffer.alloc(ATTRIBUTE_TAG_SIZE)
  if (kernel.GetFileInformationByHandleEx(handle, FILE_ATTRIBUTE_TAG_INFO, tag, tag.byteLength) === 0) return undefined
  const attributes = tag.readUInt32LE(0)
  const namesAnother = (attributes & FILE_ATTRIBUTE_REPARSE_POINT) !== 0
    && (tag.readUInt32LE(4) & IO_REPARSE_TAG_NAME_SURROGATE) !== 0
  if (namesAnother) return "link" satisfies EntryKind
  return ((attributes & FILE_ATTRIBUTE_DIRECTORY) !== 0 ? "directory" : "file") satisfies EntryKind
}

/** Why an entry opened as itself (`openEntry`) cannot be held as a directory; undefined where it can. */
export const problemOf = (opened: OpenedEntry) => {
  if (opened.handle === undefined) return "it could not be opened"
  if (opened.kind === undefined) return "its attributes could not be read"
  if (opened.kind === "link") return "it is a link or a junction"
  if (opened.kind === "file") return "it is no directory"
  return undefined
}

/**
 * Asks Windows, through `calls`, to remove the entry open as `handle` once
 * the handle closes, a read-only one too; whether it agreed. Where Windows
 * offers it, as it has since Windows 10's 1809 release on NTFS, one call
 * does both (`FileDispositionInfoEx`), and the entry's attributes are never
 * changed. Elsewhere the flag alone does (`FileDispositionInfo`), which
 * refuses a read-only entry, so the read-only attribute is first cleared
 * (`FileBasicInfo`) through a second handle on the same entry, opened for
 * that alone (`reopened`): `handle` asks no right to write attributes, which
 * an entry's access list may deny while it allows the entry's removal. The
 * attribute is set again where Windows still refuses the removal. It is
 * cleared only where the file is shown to have this one name: attributes are
 * the file's, not a name's, so clearing it for a file with another name, as a
 * hard link elsewhere, which outlives this name's removal, would leave that
 * name writable should Windows then refuse to set it again. Such a file is
 * left, with the directory that holds it.
 */
export const disposed = (calls: WindowsFunctions, handle: bigint) => {
  if (calls.SetFileInformationByHandle(handle, FILE_DISPOSITION_INFO_EX, removalFlags(), 4) !== 0) return true
  const removed = () => calls.SetFileInformationByHandle(handle, FILE_DISPOSITION_INFO, Buffer.from([1]), 1) !== 0
  const basic = Buffer.alloc(BASIC_INFO_SIZE)
  if (calls.GetFileInformationByHandleEx(handle, FILE_BASIC_INFO, basic, basic.byteLength) === 0) return removed()
  const attributes = basic.readUInt32LE(BASIC_ATTRIBUTES_AT)
  if ((attributes & FILE_ATTRIBUTE_READONLY) === 0) return removed()
  if (namesOf(calls, handle) !== 1) return false
  const writer = reopened(calls, handle, FILE_WRITE_ATTRIBUTES)
  if (writer === undefined) return false
  try {
    if (!setAttributes(calls, writer, (attributes & ~FILE_ATTRIBUTE_READONLY) >>> 0)) return false
    const gone = removed()
    if (!gone) setAttributes(calls, writer, attributes)
    return gone
  } finally {
    calls.CloseHandle(writer)
  }
}

/** How many names the file open as `handle` has, read through `kernel`; undefined where it cannot be read. */
const namesOf = (kernel: Pick<Functions["kernel"], "GetFileInformationByHandle">, handle: bigint) => {
  const information = Buffer.alloc(FILE_INFORMATION_SIZE)
  if (kernel.GetFileInformationByHandle(handle, information) === 0) return undefined
  return information.readUInt32LE(LINKS_AT)
}

/**
 * A second handle on the entry open as `handle`, through `calls`, with
 * `access` beside the right to wait on it: by `NtCreateFile` relative to
 * that handle with an empty name, which opens the very entry it holds, never
 * by a path; sharing every access, since `handle` itself is open. Undefined
 * where Windows refuses it.
 */
const reopened = (calls: WindowsFunctions, handle: bigint, access: number) => {
  const opened = Buffer.alloc(8)
  const status = calls.NtCreateFile(
    opened,
    (access | SYNCHRONIZE) >>> 0,
    objectAttributes(handle, Buffer.alloc(0), calls.getRawPointer),
    Buffer.alloc(IO_STATUS_BLOCK_SIZE),
    0n,
    0,
    FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
    FILE_OPEN,
    FILE_OPEN_REPARSE_POINT_OPTION | FILE_SYNCHRONOUS_IO_NONALERT,
    0n,
    0
  )
  return status === 0 ? opened.readBigUInt64LE(0) : undefined
}

/**
 * Sets the attributes of the entry open as `handle` to `attributes`, through
 * `kernel`, its times left as they are; whether Windows did. Windows reads
 * attributes of 0 as "leave them", so none is written as
 * `FILE_ATTRIBUTE_NORMAL`, which stands for none.
 */
const setAttributes = (
  kernel: Pick<Functions["kernel"], "SetFileInformationByHandle">,
  handle: bigint,
  attributes: number
) => {
  const basic = Buffer.alloc(BASIC_INFO_SIZE)
  basic.writeUInt32LE(attributes === 0 ? FILE_ATTRIBUTE_NORMAL : attributes, BASIC_ATTRIBUTES_AT)
  return kernel.SetFileInformationByHandle(handle, FILE_BASIC_INFO, basic, basic.byteLength) !== 0
}

/** `FILE_DISPOSITION_INFO_EX`'s record: remove, and remove a read-only entry as any other. */
const removalFlags = () => {
  const flags = Buffer.alloc(4)
  flags.writeUInt32LE(FILE_DISPOSITION_FLAG_DELETE | FILE_DISPOSITION_FLAG_IGNORE_READONLY_ATTRIBUTE, 0)
  return flags
}

/**
 * The `OBJECT_ATTRIBUTES` that names `name`, UTF-16 as Windows' object
 * manager reads it, relative to the directory open as `root`, or, with
 * `root` 0, a whole name, in one buffer that also holds the name's
 * `UNICODE_STRING` and its characters after it, each pointed to by an
 * address `getRawPointer` reads from that buffer. Passed whole to the call,
 * the buffer keeps all three alive until the call returns. The name is read
 * as it is, its case too, where the directory holds names of case of their
 * own.
 */
const objectAttributes = (root: bigint, name: Buffer, getRawPointer: (buffer: Buffer) => bigint) => {
  // A buffer of its own, not a part of one Node shares, so that its address is its own start.
  const attributes = Buffer.alloc(CHARACTERS_FROM + name.byteLength)
  const start = getRawPointer(attributes)
  attributes.writeUInt32LE(OBJECT_ATTRIBUTES_SIZE, 0)
  attributes.writeBigUInt64LE(root, ROOT_DIRECTORY_AT)
  attributes.writeBigUInt64LE(start + BigInt(OBJECT_NAME_FROM), OBJECT_NAME_AT)
  attributes.writeUInt16LE(name.byteLength, OBJECT_NAME_FROM)
  attributes.writeUInt16LE(name.byteLength, OBJECT_NAME_FROM + 2)
  attributes.writeBigUInt64LE(start + BigInt(CHARACTERS_FROM), OBJECT_NAME_FROM + STRING_BUFFER_AT)
  name.copy(attributes, CHARACTERS_FROM)
  return attributes
}

/**
 * Opens the entry named `name`, UTF-16 as Windows holds it, in the directory
 * open as `parent`, through `calls`, by `NtCreateFile` relative to that
 * handle, never by a path, so that no folder above it is read again: a
 * directory changed into a junction in place, once emptied, holds no entries
 * of its own, and nothing it points to is reached. As itself, never through a
 * link or a junction, with the sharing of `openEntry`, the right to remove it
 * and to read its attributes; gives the handle, or undefined where it cannot
 * be opened. A directory is opened with the right to list it too, which makes
 * the hold on it, and a file without it: on a file that right is the one to
 * read its data, which an access list may deny while it allows the file's
 * removal. Each open asks Windows for its kind (`FILE_DIRECTORY_FILE`,
 * `FILE_NON_DIRECTORY_FILE`), so an entry swapped for one of the other kind
 * between the two is refused, not opened with the wrong rights.
 */
const openRelative = (calls: WindowsFunctions, parent: bigint, name: Buffer) => {
  const asDirectory = openRelativeAs(calls, parent, name, FILE_LIST_DIRECTORY, FILE_DIRECTORY_FILE)
  if (asDirectory !== STATUS_NOT_A_DIRECTORY) return typeof asDirectory === "bigint" ? asDirectory : undefined
  const asFile = openRelativeAs(calls, parent, name, 0, FILE_NON_DIRECTORY_FILE)
  return typeof asFile === "bigint" ? asFile : undefined
}

/**
 * One open of `openRelative`'s, with `access` beside the rights to remove
 * the entry and read its attributes, and `kind`, the option that asks
 * Windows for a directory or for anything else; the handle, or the status
 * Windows refused it with.
 */
const openRelativeAs = (calls: WindowsFunctions, parent: bigint, name: Buffer, access: number, kind: number) => {
  const handle = Buffer.alloc(8)
  const status = calls.NtCreateFile(
    handle,
    (DELETE | access | FILE_READ_ATTRIBUTES | SYNCHRONIZE) >>> 0,
    objectAttributes(parent, name, calls.getRawPointer),
    Buffer.alloc(IO_STATUS_BLOCK_SIZE),
    0n,
    0,
    FILE_SHARE_READ | FILE_SHARE_WRITE,
    FILE_OPEN,
    kind | FILE_OPEN_REPARSE_POINT_OPTION | FILE_SYNCHRONOUS_IO_NONALERT,
    0n,
    0
  )
  return status === 0 ? handle.readBigUInt64LE(0) : status
}

/** Windows' own calls, as the walk asks them (`WindowsWalk.WalkCalls`), through `calls`. */
export const walkCalls = (calls: WindowsFunctions): WalkCalls => ({
  open: (parent, name) => openRelative(calls, parent, name),
  kindOf: (handle) => kindOf(calls, handle),
  list: (handle, restart, listing) =>
    calls.GetFileInformationByHandleEx(
      handle,
      restart ? FILE_FULL_DIRECTORY_RESTART_INFO : FILE_FULL_DIRECTORY_INFO,
      listing,
      listing.byteLength
    ) !== 0,
  remove: (handle) => disposed(calls, handle),
  close: (handle) => void calls.CloseHandle(handle),
  create: (parent, name) => {
    const created = createFileIn(calls, parent, name, FILE_READ_ATTRIBUTES)
    if (typeof created === "number") return false
    calls.CloseHandle(created)
    return true
  }
})

/** What a placeholder's expiry calls of the functions `node:ffi` opens (`openFunctions`). */
type PlaceholderFunctions = Pick<
  Functions["kernel"],
  "CreateFileW" | "GetFileInformationByHandle" | "ReadFile" | "SetFileInformationByHandle" | "CloseHandle"
>

/**
 * Whether the file open as `handle` holds `expected` and nothing more, read
 * through `kernel` from its start, up to one byte past it. Each read goes
 * into a buffer of its own, as `node:ffi` gives a buffer's own start to the
 * call.
 */
const holdsOnly = (kernel: PlaceholderFunctions, handle: bigint, expected: Buffer) => {
  const chunks: Array<Buffer> = []
  let total = 0
  const count = Buffer.alloc(4)
  while (total <= expected.byteLength) {
    const chunk = Buffer.alloc(expected.byteLength + 1 - total)
    if (kernel.ReadFile(handle, chunk, chunk.byteLength, count, 0n) === 0) return false
    const read = count.readUInt32LE(0)
    if (read === 0) break
    chunks.push(chunk.subarray(0, read))
    total += read
  }
  return Buffer.concat(chunks).equals(expected)
}

/**
 * Removes the file at `path`, through `kernel`, if it holds `expected` and
 * nothing more and was last written `life` milliseconds or more before
 * `now`, judged and removed through one handle that shares nothing, opened on
 * a file alone, never through a link or a junction; see
 * `UserDataDir.removeIfOldPlaceholder`.
 */
export const expirePlaceholder = (
  kernel: PlaceholderFunctions,
  path: string,
  now: number,
  expected: Buffer,
  life: number
) => {
  const handle = kernel.CreateFileW(
    wideName(path),
    DELETE | FILE_READ_DATA | FILE_READ_ATTRIBUTES,
    0,
    0n,
    OPEN_EXISTING,
    FILE_FLAG_OPEN_REPARSE_POINT,
    0n
  )
  if (handle === 0n || BigInt.asUintN(64, handle) === INVALID_HANDLE_VALUE) return
  try {
    const information = Buffer.alloc(FILE_INFORMATION_SIZE)
    if (kernel.GetFileInformationByHandle(handle, information) === 0) return
    if ((information.readUInt32LE(ATTRIBUTES_AT) & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) !== 0) {
      return
    }
    const written = Number(information.readBigUInt64LE(LAST_WRITE_AT) / 10_000n - FILE_TIME_EPOCH)
    if (now - written < life) return
    if (!holdsOnly(kernel, handle, expected)) return
    kernel.SetFileInformationByHandle(handle, FILE_DISPOSITION_INFO, Buffer.from([1]), 1)
  } finally {
    kernel.CloseHandle(handle)
  }
}

/**
 * What a launch on Windows calls through `node:ffi` (`openFunctions`): the
 * functions of `kernel32.dll` and `ntdll.dll` it uses, and `node:ffi`'s way
 * of reading where a buffer is.
 */
export type WindowsFunctions = Functions["kernel"] & Functions["nt"] & Pick<Functions, "getRawPointer">

/**
 * The functions a launch on Windows calls through `node:ffi`, opened once a
 * thread: to read `LOCALAPPDATA` as Windows reads it
 * (`UserDataDir.launchFolder`), and to create, move, hold and remove a
 * launch's directory and judge a placeholder (`WindowsDirectoryCalls`); or
 * why they cannot be, where this Node has no `node:ffi`, the reason naming
 * the release a launch on Windows needs (`firstFfiRelease`), as the Engine's
 * refusal on Windows names it.
 */
let opened: WindowsFunctions | undefined
export const openFunctions = Effect.fn("WindowsDirectory.openFunctions")(function*() {
  if (opened !== undefined) return opened
  const functions = yield* functionsOf(
    "LOCALAPPDATA",
    process.getBuiltinModule("node:ffi"),
    `on Windows, a launch needs Node ${firstFfiRelease} or later, and this is Node ${process.versions.node}: `
      + "it reads LOCALAPPDATA as Windows reads it, through functions of Node's node:ffi that this Node does not have"
  )
  opened = { ...functions.kernel, ...functions.nt, getRawPointer: functions.getRawPointer }
  return opened
})

// From the Windows SDK's `winnt.h`, `fileapi.h` and `minwinbase.h`, for a placeholder's expiry, a directory's hold
// and the walk that removes one.
export const DELETE = 0x00010000
const FILE_WRITE_ATTRIBUTES = 0x100
const FILE_SHARE_DELETE = 0x4
const FILE_READ_DATA = 0x1
/** `FILE_READ_DATA`'s right for a directory: to list it. */
const FILE_LIST_DIRECTORY = FILE_READ_DATA
const FILE_READ_ATTRIBUTES = 0x80
const OPEN_EXISTING = 3
const FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000
/** Lets `CreateFileW` give a handle on a directory, which it gives on a file alone without it. */
const FILE_FLAG_BACKUP_SEMANTICS = 0x02000000
const FILE_SHARE_READ = 0x1
const FILE_SHARE_WRITE = 0x2
const FILE_ATTRIBUTE_DIRECTORY = 0x10
const FILE_ATTRIBUTE_READONLY = 0x1
const FILE_ATTRIBUTE_REPARSE_POINT = 0x400
/** The bit of a reparse tag that says the entry names another, as a link's and a junction's do. */
const IO_REPARSE_TAG_NAME_SURROGATE = 0x20000000
/** `FileAttributeTagInfo`, whose record holds an entry's attributes, then its reparse tag. */
const FILE_ATTRIBUTE_TAG_INFO = 9
const ATTRIBUTE_TAG_SIZE = 8
/**
 * `FileFullDirectoryRestartInfo` and `FileFullDirectoryInfo`: a directory's
 * entries from its first, then from where the last call stopped, each a
 * `FILE_FULL_DIR_INFO`, with the offset of the next at its start, 0 for the
 * last, and its name's length in bytes, then the name, further in.
 */
const FILE_FULL_DIRECTORY_RESTART_INFO = 15
const FILE_FULL_DIRECTORY_INFO = 14
const WIDE_NUL = Buffer.from("\0", "utf16le")
/** `FileDispositionInfoEx`, whose record holds flags: remove, and remove a read-only entry as any other. */
const FILE_DISPOSITION_INFO_EX = 21
const FILE_DISPOSITION_FLAG_DELETE = 0x1
const FILE_DISPOSITION_FLAG_IGNORE_READONLY_ATTRIBUTE = 0x10
const SYNCHRONIZE = 0x00100000
const FILE_ATTRIBUTE_NORMAL = 0x80
/** `NtCreateFile`'s dispositions and options: open what is there, or make what is not, and how. */
const FILE_OPEN = 1
const FILE_CREATE = 2
const FILE_DIRECTORY_FILE = 0x1
const FILE_NON_DIRECTORY_FILE = 0x40
const FILE_SYNCHRONOUS_IO_NONALERT = 0x20
const FILE_OPEN_REPARSE_POINT_OPTION = 0x00200000
/** `NtCreateFile`'s status where an entry already holds the name it was to make. */
const STATUS_OBJECT_NAME_COLLISION = 0xc0000035
/** `NtCreateFile`'s status where an open asks for a directory and the entry is none. */
const STATUS_NOT_A_DIRECTORY = 0xc0000103
/**
 * The sizes of `OBJECT_ATTRIBUTES`, `UNICODE_STRING` and `IO_STATUS_BLOCK`
 * on a 64-bit Windows, where the fields set here are in them, and where
 * `objectAttributes` puts the name's `UNICODE_STRING`, and its characters, in
 * the one buffer it gives.
 */
const OBJECT_ATTRIBUTES_SIZE = 48
const ROOT_DIRECTORY_AT = 8
const OBJECT_NAME_AT = 16
const UNICODE_STRING_SIZE = 16
const STRING_BUFFER_AT = 8
const IO_STATUS_BLOCK_SIZE = 16
const OBJECT_NAME_FROM = OBJECT_ATTRIBUTES_SIZE
const CHARACTERS_FROM = OBJECT_NAME_FROM + UNICODE_STRING_SIZE
/** `FileDispositionInfo`, whose record, one byte, asks Windows to remove a file once its handle closes. */
const FILE_DISPOSITION_INFO = 4
/**
 * `FileBasicInfo`, whose record, `FILE_BASIC_INFO`, holds an entry's four
 * times, then its attributes; a time of 0 written leaves it as it is.
 */
const FILE_BASIC_INFO = 0
const BASIC_INFO_SIZE = 40
const BASIC_ATTRIBUTES_AT = 32
const INVALID_HANDLE_VALUE = 0xffffffffffffffffn
/**
 * The size of `BY_HANDLE_FILE_INFORMATION`, and where its attributes, its
 * last write's time, its volume's serial number, its count of names and its
 * file index, in two halves, the high one first, are in it.
 */
const FILE_INFORMATION_SIZE = 52
const ATTRIBUTES_AT = 0
const LAST_WRITE_AT = 20
const VOLUME_AT = 28
const LINKS_AT = 40
const INDEX_HIGH_AT = 44
const INDEX_LOW_AT = 48
/** Windows counts a file's times in 100 ns from 1601, this many milliseconds before 1970. */
const FILE_TIME_EPOCH = 11_644_473_600_000n
