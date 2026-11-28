// SPDX-License-Identifier: AGPL-3.0-only
import { EngineKey, makeEngineKey } from "@xrio/contract"
import { Storage } from "@xrio/engine"
import { Clock, Duration, Effect, FileSystem, Option, Path, PlatformError, Redacted, Schema } from "effect"
import { randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { open } from "node:fs/promises"

/**
 * The key file's name in the state directory. It holds the key every client
 * of the Engine that serves the state directory sends with each request, as
 * `Authorization: Bearer <key>`: whoever can read the file can use the Engine,
 * so it is readable and writable by the Engine's user only, as the state
 * directory is.
 */
export const fileName = "engine.key"

/** A key as the key file holds it: an Engine's key, in the contract's one form (`EngineKey`). */
export const Key = EngineKey

const isKey = Schema.is(Key)

/**
 * The most bytes a key file may hold: well over a key's 43 and its line
 * break, so that whitespace around it is taken, and one longer is refused
 * without being read whole.
 */
export const maxKeyFileBytes = 1_024

/**
 * Reads a file through `read`, from its start, until its end or one byte past
 * `max`, whichever comes first, however few bytes each call gives: its bytes,
 * or nothing for a file longer than `max`. `read` reads into `buffer` at
 * `offset`, at most `length` bytes from `position` in the file, and gives how
 * many it read, as a file handle's `read` does.
 */
export const readBounded = Effect.fn("KeyFile.readBounded")(function*<E>(
  read: (buffer: Buffer, offset: number, length: number, position: number) => Effect.Effect<number, E>,
  max: number
) {
  const bytes = Buffer.alloc(max + 1)
  let length = 0
  while (length < bytes.length) {
    const bytesRead = yield* read(bytes, length, bytes.length - length, length)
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
const kindWords: { readonly [Kind in Exclude<FileSystem.File.Type, "File">]: string } = {
  Directory: "a directory",
  SymbolicLink: "a symbolic link",
  BlockDevice: "a device",
  CharacterDevice: "a device",
  FIFO: "a named pipe",
  Socket: "a socket",
  Unknown: "something else"
}

/**
 * How old a key being written, `engine.key.<id>`, must be to be taken for one
 * a stopped Engine left behind and removed: far longer than writing 44 bytes
 * takes, so that an Engine starting beside another is unlikely to remove the
 * other's. One that does, as when the other was held past it between writing
 * its key and linking it, makes the other write its key again (`ensure`).
 */
const strayAfter = Duration.minutes(1)

/**
 * How many times a start writes its key when each is removed before it is
 * linked: each removal needs another start's sweep to find that key a minute
 * old, so a third in a row means something else removes them.
 */
const placeAttempts = 3

/** How `ensure` checks a key file. */
export interface EnsureOptions {
  /**
   * The user, by uid, the key file must belong to: this process's effective
   * user unless given, as a test gives another to see a file taken for
   * another user's. On a system with no uids, none is checked.
   */
  readonly owner?: number
}

/** The key file cannot be read or written, or holds what no Engine should take. */
export class KeyFileUnavailable extends Schema.TaggedError<KeyFileUnavailable>()("KeyFileUnavailable", {
  path: Schema.String,
  reason: Schema.String
}) {}

/**
 * The key in the key file of `stateDirectory`, made when the file is
 * missing, and kept from one start of the Engine to the next, so that a
 * client that read it keeps working across a restart. `stateDirectory` is a
 * state directory already opened, as the Engine's Storage opens it
 * (`Storage.openStateDirectory`, `Storage.StateDirectory`), and so private
 * to this user, which this neither creates nor changes, so that the key file
 * is in the one folder the database is. A new key is written whole to a file
 * of its own, created `0600`, and then linked into place, which fails if a
 * key is there already, so that a client never reads half of one and Engines
 * starting at once on one state directory end with the key of the first to
 * link it.
 *
 * A key file that other users may read or change, that belongs to another
 * user, or that holds no key, is refused rather than replaced: its key may
 * have been read, and replacing it while another Engine starts could leave
 * that Engine with a key the file no longer holds. So is anything at its
 * place that is not a regular file, such as a directory, a named pipe, a
 * device or a symbolic link, which is neither read nor followed: a pipe or a
 * device would hold a read until another process wrote to it, and a link
 * could name a file outside the private state directory. The file is opened
 * without following a link and without waiting on a pipe, and its kind, its
 * permissions and its key are read through the one handle, so that what is
 * checked is what is read: a pipe or a device put in its place between the
 * check and the open is refused unread, and a file longer than
 * `maxKeyFileBytes` is refused without being read whole. Removing the file
 * with every Engine stopped makes a new key at the next start. Keys a
 * stopped Engine left half written are removed.
 */
export const ensure = Effect.fn("KeyFile.ensure")(function*(
  stateDirectory: string,
  options: EnsureOptions = {}
) {
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = path.join(stateDirectory, fileName)
  const owner = options.owner ?? process.geteuid?.()
  const refuse = (reason: string) => new KeyFileUnavailable({ path: file, reason })
  const unavailable = (error: { readonly message: string }) => refuse(error.message)
  yield* removeStrays(stateDirectory)

  // The entry's own kind first, not that of what a link there names; then the
  // file, opened with no link followed and without waiting, so that a pipe or
  // a device put in its place meanwhile neither holds the open nor is read,
  // and its kind, its permissions and its key read through that one handle.
  // Node's own `open`, since Effect's has no flag for not waiting.
  const read = Effect.gen(function*() {
    const entry = yield* fileSystem.lstat(file)
    if (entry.type !== "File") return { kind: entry.type }
    return yield* Effect.acquireUseRelease(
      Effect.tryPromise({
        try: () => open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK),
        catch: (cause) => systemReason(cause)
      }),
      (handle) =>
        Effect.gen(function*() {
          const info = yield* Effect.tryPromise({
            try: () => handle.stat({ bigint: true }),
            catch: (cause) => systemReason(cause)
          })
          const same = sameEntry(info, { dev: entry.dev, ino: Option.getOrUndefined(entry.ino) })
          if (!info.isFile() || !same) return { kind: "Replaced" as const }
          const bytes = yield* readBounded(
            (buffer, offset, length, position) =>
              Effect.tryPromise({
                try: async () => (await handle.read(buffer, offset, length, position)).bytesRead,
                catch: (cause) => systemReason(cause)
              }),
            maxKeyFileBytes
          )
          const text = bytes === undefined ? "" : bytes.toString("utf8").trim()
          return { kind: "File" as const, text, mode: Number(info.mode) & 0o777, uid: Number(info.uid) }
        }),
      (handle) => Effect.promise(() => handle.close())
    )
  }).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)))

  // A key written whole beside the key file, then linked into its place,
  // which fails if a key is there already: that one is the key. One removed
  // before it is linked, by a start that took it for a stopped Engine's, as
  // when this one was held past `strayAfter`, is written again.
  const place = Effect.gen(function*() {
    const partial = path.join(stateDirectory, `${fileName}.${randomUUID()}`)
    yield* Effect.gen(function*() {
      // A new file, so its mode is its permissions, but for what the umask takes away.
      yield* fileSystem.writeFileString(partial, `${Redacted.value(makeEngineKey())}\n`, {
        flag: "wx",
        mode: Storage.privateFile
      })
      yield* Effect.andThen(fileSystem.chmod(partial, Storage.privateFile), fileSystem.link(partial, file)).pipe(
        // Removed by another start's sweep since it was written.
        Effect.catchReason("PlatformError", "NotFound", () => Effect.void)
      )
    }).pipe(
      Effect.catchReason("PlatformError", "AlreadyExists", () => Effect.void),
      Effect.ensuring(fileSystem.remove(partial, { force: true }).pipe(Effect.ignore))
    )
  })

  let found = yield* read.pipe(Effect.mapError(unavailable))
  for (let attempt = 0; found === undefined && attempt < placeAttempts; attempt++) {
    yield* place.pipe(Effect.mapError(unavailable))
    found = yield* read.pipe(Effect.mapError(unavailable))
  }
  const remedy = "remove it with every Engine on the state directory stopped, and the next start makes a new key"
  if (found === undefined) return yield* refuse("it was removed each time it was made")
  if (found.kind === "Replaced") {
    return yield* refuse("it was replaced as it was read: start again, and what is there then is read")
  }
  if (found.kind !== "File") {
    return yield* refuse(
      `it is ${kindWords[found.kind]}, not a file: remove it, and the next start makes a key file there`
    )
  }
  if (owner !== undefined && found.uid !== owner) {
    return yield* refuse(`it belongs to another user (uid ${found.uid}), so its key may be known: ${remedy}`)
  }
  if ((found.mode & 0o077) !== 0) {
    return yield* refuse(
      `other users may read or change it (mode ${found.mode.toString(8).padStart(4, "0")}), so its key may be `
        + `known: ${remedy}`
    )
  }
  if (!isKey(found.text)) return yield* refuse(`it holds no key: ${remedy}`)
  return Redacted.make(found.text)
})

/**
 * A failure of Node's own file system as a `PlatformError`, with Node's error
 * as its cause and its system call: `NotFound` for a file that is gone, which
 * `ensure` takes for no key file, and `Unknown`, with Node's message, for
 * every other.
 */
const systemReason = (cause: unknown) =>
  PlatformError.systemError({
    _tag: cause instanceof Error && "code" in cause && cause.code === "ENOENT" ? "NotFound" : "Unknown",
    module: "KeyFile",
    method: "read",
    ...(cause instanceof Error && "syscall" in cause && typeof cause.syscall === "string"
      ? { syscall: cause.syscall }
      : {}),
    description: cause instanceof Error ? cause.message : String(cause),
    cause
  })

/** The name of a key being written: the key file's, a dot and a UUID, as `ensure` names it, and no other. */
const isPartial = (name: string) =>
  name.startsWith(`${fileName}.`)
  && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(name.slice(fileName.length + 1))

/**
 * Removes the keys being written in `stateDirectory` that are older than
 * `strayAfter`, which a stopped Engine left: only the names `ensure` writes,
 * so that a file a user keeps beside the key file, such as a copy, stays. A
 * stray that cannot be removed, or a folder that cannot be listed, is no
 * reason not to start: it is logged as a warning, by path, and left.
 */
const removeStrays = Effect.fn("KeyFile.removeStrays")(function*(stateDirectory: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const now = yield* Clock.currentTimeMillis
  const names = yield* fileSystem.readDirectory(stateDirectory).pipe(
    Effect.tapError((error) =>
      Effect.logWarning("The keys a stopped Engine left half written cannot be looked for").pipe(
        Effect.annotateLogs({ directory: stateDirectory, reason: error.message })
      )
    ),
    Effect.orElseSucceed((): ReadonlyArray<string> => [])
  )
  for (const name of names.filter(isPartial)) {
    const stray = path.join(stateDirectory, name)
    yield* Effect.gen(function*() {
      const info = yield* fileSystem.stat(stray)
      const written = Option.getOrUndefined(info.mtime)
      if (written !== undefined && now - written.getTime() > Duration.toMillis(strayAfter)) {
        yield* fileSystem.remove(stray, { force: true })
      }
    }).pipe(
      // Removed by another start meanwhile.
      Effect.catchReason("PlatformError", "NotFound", () => Effect.void),
      Effect.catch((error) =>
        Effect.logWarning("A key a stopped Engine left half written cannot be removed").pipe(
          Effect.annotateLogs({ file: stray, reason: error.message })
        )
      )
    )
  }
})
