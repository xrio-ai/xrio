// SPDX-License-Identifier: AGPL-3.0-only
import { AccessList, SystemErrors } from "@xrio-dev/engine"
import { Effect, FileSystem, Option, PlatformError, Result } from "effect"
import { constants } from "node:fs"
import { type FileHandle, open } from "node:fs/promises"

/**
 * Reads a file through `readAt`, from its start, until its end or one byte past
 * `max`, whichever comes first, however few bytes each call gives: its bytes,
 * or nothing for a file longer than `max`. `readAt` reads into `buffer` at
 * `offset`, at most `length` bytes from `position` in the file, and gives how
 * many it read, as a file handle's `read` does.
 */
export const readBounded = Effect.fn("PrivateFile.readBounded")(function*<E>(
  readAt: (buffer: Buffer, offset: number, length: number, position: number) => Effect.Effect<number, E>,
  max: number
) {
  const bytes = Buffer.alloc(max + 1)
  let length = 0
  while (length < bytes.length) {
    const bytesRead = yield* readAt(bytes, length, bytes.length - length, length)
    if (bytesRead === 0) break
    length += bytesRead
  }
  return length > max ? undefined : bytes.subarray(0, length)
})

/** A file system entry's device and inode numbers, as two ways of reading them give them. */
export interface EntryNumbers {
  readonly dev: bigint
  readonly ino: bigint | undefined
}

/**
 * Whether two readings of device and inode numbers name one entry. Each is
 * compared as the unsigned 64-bit number it is, since Node gives one at or
 * above 2^63 as negative, from a signed array, and Effect gives it as it is.
 */
export const sameEntry = (a: EntryNumbers, b: EntryNumbers): boolean =>
  unsigned(a.dev) === unsigned(b.dev) && a.ino !== undefined && unsigned(a.ino) === unsigned(b.ino)

/** A device or inode number as the unsigned 64-bit number it is. */
const unsigned = (number: bigint | undefined) => number === undefined ? undefined : BigInt.asUintN(64, number)

/** Each kind of entry that is not a file, in words for its refusal. */
export const kindWords: { readonly [Kind in Exclude<FileSystem.File.Type, "File">]: string } = {
  Directory: "a directory",
  SymbolicLink: "a symbolic link",
  BlockDevice: "a device",
  CharacterDevice: "a device",
  FIFO: "a named pipe",
  Socket: "a socket",
  Unknown: "something else"
}

/**
 * Why a file of the Engine's own, owned by `uid` with `mode`, may not be
 * trusted, or `undefined` when it may: another user's, or one that others may
 * change, or, unless `othersMayRead`, read. `owner` is the user it must
 * belong to: this process's effective user unless given, as a test gives
 * another to see a file taken for another user's; on a system with no uids,
 * none is checked.
 */
export const ownershipProblem = (
  uid: number | undefined,
  mode: number,
  options: { readonly owner?: number | undefined; readonly othersMayRead?: boolean } = {}
): string | undefined => {
  const owner = options.owner ?? process.geteuid?.()
  const modeText = (mode & 0o777).toString(8).padStart(4, "0")
  if (owner !== undefined && uid !== undefined && uid !== owner) return `it belongs to another user (uid ${uid})`
  if (options.othersMayRead !== true && (mode & 0o077) !== 0) {
    return `other users may read or change it (mode ${modeText})`
  }
  if ((mode & 0o022) !== 0) return `others may change it (mode ${modeText})`
  return undefined
}

/** A file's access list on Windows, with the account it is judged for: this process's. */
export interface WindowsAccess {
  readonly list: AccessList.AccessList
  readonly user: string
}

/**
 * Why a file of the Engine's own may not be trusted, as `ownershipProblem`
 * judges its owner `uid` and its `mode`, or on Windows, where neither says
 * who may read or change it, as `AccessList.problemOf` judges its access
 * list, which must also keep an owner `xrio` cannot see out, as what a
 * private folder passes on does. There `othersMayRead`
 * is not taken: any account may open a file by its full path through a
 * folder it cannot list, so a file others may read is read by them, where
 * on Linux the private folder around it keeps them out whatever its mode.
 */
export const accessProblem = (
  access: { readonly uid: number | undefined; readonly mode: number; readonly windows: WindowsAccess | undefined },
  options: { readonly owner?: number | undefined; readonly othersMayRead?: boolean } = {}
): string | undefined =>
  access.windows === undefined
    ? ownershipProblem(access.uid, access.mode, options)
    : AccessList.problemOf(access.windows.list, access.windows.user)

/**
 * The access list of the file at `file`, on Windows, with this process's
 * account (`WindowsAccess`), or none on any other system. It is read by the
 * path, from a handle on the entry at `file` itself, a link there read as
 * itself and not followed (`AccessList.read`). `read` checks that the
 * entry is still the one whose bytes it read; another caller, as the lock's
 * look in `EngineRecord`, which SQLite then opens by its name, does not, and
 * relies on this: only an account that may change the folder can put
 * another entry in its place meanwhile. In a state directory or a browser
 * directory that is this one: one `xrio` made is private from the
 * call that made it; one that was there before is opened only if it is
 * private already with all it holds, as `Storage.openStateDirectory` walks
 * it; and a look, as `xrio serve` takes before it starts an Engine, judges
 * the folder's own list and the folder it is in, and then this file's own
 * list as it is read.
 */
export const windowsAccess = Effect.fn("PrivateFile.windowsAccess")(function*(file: string) {
  if (process.platform !== "win32") return undefined
  return yield* Effect.all({ list: AccessList.read(file), user: AccessList.user }).pipe(
    Effect.mapError(AccessList.asPlatformError("PrivateFile", "windowsAccess"))
  )
})

/** The system's error code of `cause`, a failure of a file system call, when it has one (`SystemErrors.codeOf`). */
export const codeOf = SystemErrors.codeOf

/** Whether `cause` is Node's error with the system's error `code`, as `ENOENT` (`SystemErrors.hasCode`). */
export const hasCode = SystemErrors.hasCode

/** What `read` finds at a file's place. */
export type Found =
  | { readonly kind: Exclude<FileSystem.File.Type, "File"> }
  | { readonly kind: "Replaced" }
  | {
    readonly kind: "File"
    /** Its bytes, or `undefined` when it holds more than the most asked for. */
    readonly bytes: Buffer | undefined
    readonly mode: number
    readonly uid: number
    /** Its access list on Windows, read once its bytes are, of the entry they were read from. */
    readonly windows: WindowsAccess | undefined
  }

/**
 * What is at `file`, read as a private file of the Engine's is read:
 * nothing, when there is no entry; the kind of an entry that is not a
 * regular file, which is neither followed nor read; or the file's bytes, up
 * to one past `max`, with its permissions and owner. The entry's own kind is
 * read first, not that of what a link there names; then the file is opened
 * with no link followed and without waiting, so that a pipe or a device put
 * in its place meanwhile neither holds the open nor is read, and its kind,
 * its permissions and its bytes are read through that one handle. On
 * Windows, where its mode says nothing of who may read it, its access list
 * is read after its bytes, by its path, and the entry is read again after
 * that, so that the list judged is the one of the file read. One that is not
 * the entry first read was replaced as it was read. Where the list cannot be
 * read, the entry is read again too: one gone meanwhile gives nothing, one
 * replaced gives `Replaced`, and the failure stands only for the file read.
 * Node's own `open`, since Effect's has no flag for not waiting. A read that
 * is interrupted, as by a caller's timeout, ends at once: it waits neither
 * for an open still under way, whose handle is closed when it comes, nor for
 * the handle's close (`openFile`).
 */
export const read = Effect.fn("PrivateFile.read")(function*(file: string, max: number) {
  const fileSystem = yield* FileSystem.FileSystem
  return yield* Effect.gen(function*() {
    const entry = yield* fileSystem.lstat(file)
    if (entry.type !== "File") return { kind: entry.type } satisfies Found
    return yield* Effect.acquireUseRelease(
      Effect.interruptible(openFile(file)),
      (handle) =>
        Effect.gen(function*() {
          const info = yield* Effect.tryPromise({
            try: () => handle.stat({ bigint: true }),
            catch: (cause) => systemReason(cause)
          })
          const same = sameEntry(info, { dev: entry.dev, ino: Option.getOrUndefined(entry.ino) })
          if (!info.isFile() || !same) return { kind: "Replaced" } satisfies Found
          const bytes = yield* readBounded(
            (buffer, offset, length, position) =>
              Effect.tryPromise({
                try: async () => (await handle.read(buffer, offset, length, position)).bytesRead,
                catch: (cause) => systemReason(cause)
              }),
            max
          )
          // Read by its path, so the entry is read again after it to show that the list is that of the file read,
          // or, where the list could not be read, whether the file read is still there: one removed meanwhile, as a
          // stopping Engine removes its record, gives no file, by the read's NotFound.
          const listed = yield* Effect.result(windowsAccess(file))
          const windows = Result.isSuccess(listed) ? listed.success : undefined
          if (windows !== undefined || Result.isFailure(listed)) {
            const after = yield* fileSystem.lstat(file)
            if (!sameEntry(info, { dev: after.dev, ino: Option.getOrUndefined(after.ino) })) {
              return { kind: "Replaced" } satisfies Found
            }
            if (Result.isFailure(listed)) return yield* listed.failure
          }
          return {
            kind: "File",
            bytes,
            mode: Number(info.mode) & 0o777,
            uid: Number(info.uid),
            windows
          } satisfies Found
        }),
      (handle) => Effect.sync(() => closeLater(handle))
    )
  }).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)))
})

/** Closes `handle` without waiting for it: a handle only read from has nothing to write back. */
const closeLater = (handle: FileHandle) => {
  handle.close().catch(() => undefined)
}

/**
 * Opens `file` to read it, with no link followed and without waiting for a
 * pipe or a device. Interrupted before the open ends, it gives up at once,
 * and the handle the open gives later is closed, so that no wait on the
 * file system holds the caller and no handle is left open.
 */
const openFile = (file: string) =>
  Effect.callback<FileHandle, PlatformError.PlatformError>((resume) => {
    let abandoned = false
    open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).then(
      (handle) => {
        if (abandoned) closeLater(handle)
        else resume(Effect.succeed(handle))
      },
      (cause: unknown) => {
        if (!abandoned) resume(Effect.fail(systemReason(cause)))
      }
    )
    return Effect.sync(() => {
      abandoned = true
    })
  })

/**
 * A failure of Node's own file system as a `PlatformError`, with Node's error
 * as its cause and its system call: `NotFound` for a file that is gone, which
 * `read` takes for no file, and `Unknown`, with Node's message, for every
 * other.
 */
const systemReason = (cause: unknown) =>
  PlatformError.systemError({
    _tag: hasCode(cause, "ENOENT") ? "NotFound" : "Unknown",
    module: "PrivateFile",
    method: "read",
    ...(cause instanceof Error && "syscall" in cause && typeof cause.syscall === "string"
      ? { syscall: cause.syscall }
      : {}),
    description: cause instanceof Error ? cause.message : String(cause),
    cause
  })
