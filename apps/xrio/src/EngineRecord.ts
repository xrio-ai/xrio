// SPDX-License-Identifier: AGPL-3.0-only
import { Storage, SystemErrors } from "@xrio-ai/engine/Settings"
import { Duration, Effect, FileSystem, Option, Path, Schema, type Scope } from "effect"
import { randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { open } from "node:fs/promises"
import { DatabaseSync } from "node:sqlite"
import { isLoopback } from "./Loopback.ts"
import * as PrivateFile from "./PrivateFile.ts"
import * as SteadyClock from "./SteadyClock.ts"

/**
 * The lock an Engine holds on its state directory for its whole life: a
 * SQLite database whose file lock the Engine's connection keeps, exclusive,
 * until it closes. The system drops the lock with the process, so an Engine
 * stopped by SIGKILL leaves no lock behind for the next to clear.
 */
export const lockFileName = "engine.lock"

/** The record of the running Engine: where it listens and its process. */
export const recordFileName = "engine.json"

/**
 * Whether `text` is a URL an Engine listens at, as `xrio serve` writes it:
 * `http:`, on a loopback address, with no user, path, query or fragment. A
 * client sends the key there, so it takes no other.
 */
export const isEngineUrl = (text: string): boolean => URL.canParse(text) && isEngineUrlOf(new URL(text))

/** Whether `url`, parsed, is a URL an Engine listens at (`isEngineUrl`). */
const isEngineUrlOf = (url: URL): boolean =>
  url.protocol === "http:" && url.username === "" && url.password === "" && url.pathname === "/"
  && url.search === "" && url.hash === "" && isLoopback(hostOf(url))

/** The host of `url`, an IPv6 address without its brackets. */
const hostOf = (url: URL): string => url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname

/**
 * The URL an Engine that listens at `listened` writes in its record: that URL
 * on a loopback address; on every address of a family, `0.0.0.0`, as itself
 * or as IPv6 maps it, or `::`, that family's loopback address, `127.0.0.1` or
 * `::1`, on the same port, which reaches it (`loopbackFor`); and none on one
 * address off loopback, in server mode, which no loopback address reaches, or
 * for a URL that does not parse. So a client on this machine, which sends the
 * key file's key to the record's URL, never sends it off loopback.
 */
export const recordUrl = (listened: string): string | undefined => {
  if (!URL.canParse(listened)) return undefined
  const url = new URL(listened)
  if (isEngineUrlOf(url)) return listened
  const loopback = loopbackFor(hostOf(url))
  if (loopback === undefined) return undefined
  url.hostname = loopback
  return isEngineUrlOf(url) ? url.origin : undefined
}

/**
 * The loopback address that reaches a listener on every address of a
 * family, `host`: `127.0.0.1` for IPv4's, `0.0.0.0`, written as itself or as
 * IPv6 maps it, `::ffff:0:0`; `[::1]` for IPv6's, `::`; and none for any
 * other address.
 */
const loopbackFor = (host: string): string | undefined =>
  host === "0.0.0.0" || host === "::ffff:0:0" ? "127.0.0.1" : host === "::" ? "[::1]" : undefined

/** What the record of the running Engine holds. */
export const EngineRecord = Schema.Struct({
  /** The Engine's process: a process id, never 0 or below, which `kill` reads as a group of processes. */
  pid: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  /**
   * The loopback URL a client on this machine reaches it at, as `xrio serve`
   * writes it (`recordUrl`, `isEngineUrl`): none for an Engine in server mode
   * on one address off loopback.
   */
  url: Schema.optional(
    Schema.String.check(
      Schema.makeFilter((url: string) =>
        isEngineUrl(url) ? undefined : "Expected an http URL on a loopback address, with no path"
      )
    )
  ),
  /**
   * When its process started, on Linux, as `ProcessState.startOf` gives it,
   * so that a client can tell that process from another given its id once it
   * ended: none elsewhere.
   */
  started: Schema.optional(Schema.String),
  /**
   * Which boot of the system its process started in, on Linux, as
   * `ProcessState.currentBoot` gives it, since `started` counts from the boot and
   * a record outlives one: none elsewhere.
   */
  boot: Schema.optional(Schema.String),
  /**
   * The process-id namespace its process runs in, on Linux, as
   * `ProcessState.currentPidNamespace` gives it, so that a client in another,
   * whose process ids name other processes, takes nothing it reads of its id
   * for the Engine's: none elsewhere. A record with none, as one written before
   * records named it, names no process a client on Linux can watch.
   */
  pidNamespace: Schema.optional(Schema.String),
  /**
   * The time namespace its process runs in, on Linux 5.6 and later, as
   * `ProcessState.currentTimeNamespace` gives it, since the kernel gives a
   * process's start with its reader's boottime offset: a client in another
   * compares no start with `started`. `none` (`ProcessState.noTimeNamespaces`)
   * on a kernel with no time namespaces, which a process with no `/proc` of
   * its own also gives, harmlessly, since it then names no process-id
   * namespace either; absent elsewhere, or where the link could not be read,
   * which no client takes for a match.
   */
  timeNamespace: Schema.optional(Schema.String),
  /**
   * The id of this instance of the Engine, 32 random bytes `xrio serve` makes
   * once as it starts (`EngineProof.newInstance`), which its proof and a
   * request to stop it cover: so that a client takes no other instance for
   * the one the record names, one that took its port and process id among
   * them, on every system, and none written by an Engine before it. A record
   * with none is taken as giving the empty one, which no Engine proves.
   */
  instance: Schema.optional(Schema.String)
})
export type EngineRecord = typeof EngineRecord.Type

/**
 * Another Engine holds the state directory: with its record when it has
 * written one that can be read, or why the one there cannot be.
 */
export class EngineRunning extends Schema.TaggedError<EngineRunning>()("EngineRunning", {
  stateDirectory: Schema.String,
  record: Schema.optional(EngineRecord),
  unreadable: Schema.optional(Schema.Struct({ path: Schema.String, reason: Schema.String })),
  /**
   * When the start that found it must have named it, on `SteadyClock`'s
   * clock: `nameWait`, or the `nameWait` its caller gave, from the moment its
   * lock was found held.
   */
  nameBy: Schema.Number
}) {}

/**
 * How long a start that finds another Engine holding the lock has to name
 * it, from the moment it finds it (`EngineRunning.nameBy`): the read of its
 * record and the look at its URL both come within it.
 */
const nameWait = Duration.seconds(3)

/** A lock file was there already when a start went to make one: no failure, since what is there is checked. */
class LockFileExists extends Schema.TaggedError<LockFileExists>()("LockFileExists", {}) {}

/** The lock or the record of the running Engine cannot be read or written. */
export class EngineRecordUnavailable extends Schema.TaggedError<EngineRecordUnavailable>()(
  "EngineRecordUnavailable",
  {
    path: Schema.String,
    reason: Schema.String,
    /** Set for a lock file that is there but SQLite cannot open, as one this user may not read. */
    unreadableLock: Schema.optional(Schema.Boolean)
  }
) {}

/**
 * How long an Engine's start waits for the lock: far longer than a client's
 * look holds it, which lets it go at once, and far shorter than an Engine
 * holds it, so that a start beside a look takes the lock. A second Engine
 * knows another holds the lock within that second; `xrio serve` may then
 * take up to 3 s more to name it (`ServeCommand`).
 */
const holdWait = Duration.seconds(1)

/** The most bytes a record may take: well over what an Engine writes, so that a damaged one is not read whole. */
const maxRecordBytes = 4_096

/** SQLite's result code for a database another connection holds locked. */
const sqliteBusy = 5

/** SQLite's result code for a database file it cannot open, as one this user may not read. */
const sqliteCannotOpen = 14

/** Whether `cause` is SQLite's error with `code`. */
const isSqlite = (cause: unknown, code: number) =>
  cause instanceof Error && "errcode" in cause && cause.errcode === code

const reasonOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

/**
 * Opens the lock at `file` and takes it, waiting up to `holdWait` for another
 * connection to let it go: the connection that holds it, word that another
 * connection does, or what failed. Exclusive locking mode keeps the lock the
 * first write takes until the connection closes, and the journal is kept in
 * memory, so that no file of it is left beside the lock.
 */
const lockAt = (
  file: string
): { readonly held: DatabaseSync } | { readonly busy: true } | { readonly failed: string } => {
  let database: DatabaseSync | undefined
  try {
    database = new DatabaseSync(file, { timeout: Duration.toMillis(holdWait) })
    database.exec("PRAGMA locking_mode = EXCLUSIVE")
    database.exec("PRAGMA journal_mode = MEMORY")
    database.exec("BEGIN EXCLUSIVE")
    database.exec("COMMIT")
    return { held: database }
  } catch (cause) {
    database?.close()
    return isSqlite(cause, sqliteBusy) ? { busy: true } : { failed: reasonOf(cause) }
  }
}

/** How a look or a hold checks the lock file and the record. */
export interface RecordOptions {
  /**
   * The user, by uid, the lock file and the record must belong to: this
   * process's effective user unless given, as a test gives another to see a
   * file taken for another user's.
   */
  readonly owner?: number
  /**
   * How long a start that finds another Engine holding the lock has to name
   * it, its record's read included: `nameWait` unless given, as a test gives
   * less. A look takes no notice of it.
   */
  readonly nameWait?: Duration.Duration
}

/** What a user is told to do with a lock file or a record that is refused. */
const remedy = "remove it with every Engine stopped"

/**
 * Why a client or an Engine may not trust an entry, as `lstat` reads it, at
 * the lock's place, or `undefined` when it may: it must be a regular file,
 * not a link, which SQLite would follow, nor a pipe or a device, which an
 * open would wait on; and this user's, and not writable by others
 * (`PrivateFile.accessProblem`), since the lock and the record decide
 * where the key is sent and which process is signaled.
 */
const untrusted = (
  info: FileSystem.File.Info,
  windows: PrivateFile.WindowsAccess | undefined,
  options: RecordOptions
): string | undefined => {
  if (info.type !== "File") return `it is ${PrivateFile.kindWords[info.type]}, not a file: ${remedy}`
  const access: PrivateFile.Access = windows === undefined
    ? { uid: Option.getOrUndefined(info.uid), mode: info.mode }
    : { windows }
  const problem = PrivateFile.accessProblem(access, { owner: options.owner, othersMayRead: true })
  return problem === undefined ? undefined : `${problem}: ${remedy}`
}

/**
 * Why the entry `info` at `file` may not be trusted (`untrusted`), its
 * access list read on Windows, where its mode does not say who may change
 * it. The list is read by the path, after `info`: only this user can put
 * another file in its place meanwhile, since the state directory is private
 * to this user.
 */
const trustProblem = (file: string, info: FileSystem.File.Info, options: RecordOptions) =>
  info.type === "File"
    ? Effect.map(PrivateFile.windowsAccess(file), (windows) => untrusted(info, windows, options))
    : Effect.succeed(untrusted(info, undefined, options))

/** The entry at `file`, as `lstat` reads it, or `Option.none()` when there is none. */
const entryAt = (file: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fileSystem) => fileSystem.lstat(file)).pipe(
    Effect.map(Option.some),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(Option.none<FileSystem.File.Info>()))
  )

/** An entry's device and inode numbers. */
const numbersOf = (info: FileSystem.File.Info): PrivateFile.EntryNumbers => ({
  dev: info.dev,
  ino: Option.getOrUndefined(info.ino)
})

/**
 * Opens the lock at `file` read-only and reads it, and closes it again,
 * whatever happens: `free`, `held` when another connection's exclusive lock
 * refuses the read, or what SQLite threw. Plain code, with no effect in it,
 * so that its `finally` always runs.
 */
const readLock = (file: string): "free" | "held" | { readonly cause: unknown } => {
  let database: DatabaseSync | undefined
  try {
    database = new DatabaseSync(file, { readOnly: true, timeout: 0 })
    database.prepare("SELECT count(*) FROM sqlite_master").get()
    return "free"
  } catch (cause) {
    return isSqlite(cause, sqliteBusy) ? "held" : { cause }
  } finally {
    database?.close()
  }
}

/**
 * Whether another connection holds the lock at `file`, read without writing
 * anything. A lock file that is not there is one no Engine holds, since an
 * Engine makes it before it locks it. One that is there is first checked as
 * `untrusted` says, so that a pipe or a link is neither opened nor followed;
 * then it is opened read-only, which neither creates it nor changes it, and
 * read, which takes the lock a reader takes and which another connection's
 * exclusive lock refuses at once. One SQLite cannot open, or whose access
 * list cannot be read on Windows, is free when it is no longer there, as when
 * a user cleared the state directory in that moment, and otherwise a lock
 * that cannot be looked at, as one this user may not read. SQLite
 * has no open that does not wait, so a pipe put in the file's place between
 * its check and SQLite's open would still be waited on. SQLite opens and
 * reads the file synchronously, so no timer, a look's bound among them,
 * fires until it returns (`Finder.look`).
 */
const lockState = Effect.fnUntraced(function*(file: string, options: RecordOptions) {
  const unavailable = (reason: string) => new EngineRecordUnavailable({ path: file, reason })
  const entry = yield* entryAt(file).pipe(Effect.mapError((error) => unavailable(error.message)))
  if (Option.isNone(entry)) return "free" as const
  // On Windows the access list is read by the path after the check: a lock file removed in between, as by a user
  // clearing the state directory in that moment, is one no Engine holds, as one removed before SQLite's open is below.
  const trust = yield* trustProblem(file, entry.value, options).pipe(
    Effect.map((problem) => ({ problem })),
    Effect.catch((error) =>
      Effect.flatMap(
        entryAt(file).pipe(Effect.orElseSucceed(() => entry)),
        (now) => (Option.isNone(now) ? Effect.succeed(undefined) : Effect.fail(unavailable(error.message)))
      )
    )
  )
  if (trust === undefined) return "free" as const
  if (trust.problem !== undefined) return yield* unavailable(trust.problem)
  const read = readLock(file)
  if (read === "free" || read === "held") return read
  // A lock file removed between its check and SQLite's open, as by a user clearing the state directory in that
  // moment, is one no Engine holds, not one that cannot be read; only a file SQLite cannot open is looked at again.
  const cannotOpen = isSqlite(read.cause, sqliteCannotOpen)
  if (cannotOpen && Option.isNone(yield* entryAt(file).pipe(Effect.orElseSucceed(() => entry)))) {
    return "free" as const
  }
  return yield* new EngineRecordUnavailable({
    path: file,
    reason: `it cannot be read: ${reasonOf(read.cause)}`,
    ...(cannotOpen ? { unreadableLock: true } : {})
  })
})

/**
 * Whether another connection holds the lock of `stateDirectory`, a state
 * directory as Storage resolves it, read without writing anything
 * (`lockState`): the first half of a look (`look`).
 */
export const isHeld = Effect.fn("EngineRecord.isHeld")(function*(stateDirectory: string, options: RecordOptions = {}) {
  const path = yield* Path.Path
  return (yield* lockState(path.join(stateDirectory, lockFileName), options)) === "held"
})

/**
 * Takes the lock of `stateDirectory`, a state directory already opened
 * (`Storage.openStateDirectory`), if no other connection holds it within
 * `holdWait`, until the scope closes: the lock file it holds, by device and
 * inode, or `undefined` when another holds it. A missing lock file is made
 * with `O_EXCL`, which follows no link and opens nothing already there, and
 * its mode set to `0600` through the handle that made it before that handle
 * is closed: so a start that goes on never leaves the file without its
 * owner's read and write, and a file this start made never has its mode set
 * by its path. Under a umask that takes the owner's read away, the file lacks
 * it from the create until that `chmod`. Whatever is at the lock's place then
 * is checked as `untrusted` says, and its mode set to `0600` through a handle
 * opened on it with no link followed and without waiting, and found to be the
 * entry checked, so that nothing put in its place meanwhile is changed. One
 * whose owner may not read it has its mode set by its path, whether a start
 * killed in that moment left it or a start beside this one has just made it
 * and not yet set its mode: a link put in its place in that moment would be
 * followed, which only this user can do, since the state directory is this
 * user's and private to it, unless another user can write the folder it is in
 * and so put another folder in its place, as `xrio serve` states, and which
 * changes only a file this user owns. The lock file is the same entry before
 * SQLite opens it and once SQLite holds it, or the lock is let go and
 * refused, so that the file held is the one in the folder. A process takes
 * the lock once: closing a handle of a file lets go every lock the process
 * holds on it.
 */
const takeLock = Effect.fnUntraced(function*(stateDirectory: string, options: RecordOptions) {
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = path.join(stateDirectory, lockFileName)
  const unavailable = (reason: string) => new EngineRecordUnavailable({ path: file, reason })
  const failed = (error: { readonly message: string }) => unavailable(error.message)
  const replaced = unavailable("it was replaced as it was locked: start again")
  // Checks what is at the lock's place, giving it, or why it is refused.
  const checked = Effect.gen(function*() {
    const entry = yield* entryAt(file).pipe(Effect.mapError(failed))
    if (Option.isNone(entry)) return yield* unavailable("it was removed as it was locked: start again")
    const problem = yield* trustProblem(file, entry.value, options).pipe(Effect.mapError(failed))
    if (problem !== undefined) return yield* unavailable(problem)
    return entry.value
  })
  // A lock file this start makes has its mode set through the handle that made it, before that handle is closed, so
  // that a start that goes on never leaves it without its owner's read, whatever the umask took away at the create.
  yield* Effect.acquireUseRelease(
    Effect.tryPromise({
      try: () =>
        open(
          file,
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
          Storage.privateFile
        ).then((handle) => ({ handle })),
      // A lock file already there is no failure: it is checked below, as any is.
      catch: (cause) =>
        SystemErrors.isThereAlready(cause)
          ? new LockFileExists()
          : unavailable(reasonOf(cause))
    }).pipe(Effect.catchTag("LockFileExists", () => Effect.succeed(undefined))),
    (made) =>
      made === undefined
        ? Effect.void
        : Effect.tryPromise({
          try: () => made.handle.chmod(Storage.privateFile),
          catch: (cause) => unavailable(reasonOf(cause))
        }),
    (made) => (made === undefined ? Effect.void : Effect.promise(() => made.handle.close()))
  )
  const entry = yield* checked
  if ((entry.mode & 0o400) === 0) {
    yield* fileSystem.chmod(file, Storage.privateFile).pipe(Effect.mapError(failed))
  } else {
    yield* Effect.acquireUseRelease(
      Effect.tryPromise({
        try: () => open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK),
        catch: (cause) => unavailable(reasonOf(cause))
      }),
      (handle) =>
        Effect.gen(function*() {
          const info = yield* Effect.tryPromise({
            try: () => handle.stat({ bigint: true }),
            catch: (cause) => unavailable(reasonOf(cause))
          })
          if (!info.isFile() || !PrivateFile.sameEntry(numbersOf(entry), info)) return yield* replaced
          return yield* Effect.tryPromise({
            try: () => handle.chmod(Storage.privateFile),
            catch: (cause) => unavailable(reasonOf(cause))
          })
        }),
      (handle) => Effect.promise(() => handle.close())
    )
  }
  const before = yield* checked
  if (!PrivateFile.sameEntry(numbersOf(entry), numbersOf(before))) return yield* replaced
  const attempt = yield* Effect.acquireRelease(
    Effect.sync(() => lockAt(file)),
    (taken) => Effect.sync(() => "held" in taken && taken.held.close())
  )
  if ("failed" in attempt) return yield* unavailable(attempt.failed)
  if (!("held" in attempt)) return undefined
  const after = yield* entryAt(file).pipe(Effect.mapError(failed))
  if (Option.isNone(after) || !PrivateFile.sameEntry(numbersOf(before), numbersOf(after.value))) {
    return yield* replaced
  }
  return numbersOf(after.value)
})

/**
 * Whether the lock file in `stateDirectory` is the one `lock` names: so that
 * an Engine that holds a state directory's lock finds that the folder its
 * Storage opened, at the same path, is the one it holds, and not one moved
 * into its place since.
 */
export const holdsLockIn = Effect.fn("EngineRecord.holdsLockIn")(
  function*(stateDirectory: string, lock: PrivateFile.EntryNumbers) {
    const path = yield* Path.Path
    const found = yield* entryAt(path.join(stateDirectory, lockFileName)).pipe(
      Effect.orElseSucceed(() => Option.none())
    )
    return Option.match(found, {
      onNone: () => false,
      onSome: (entry) => entry.type === "File" && PrivateFile.sameEntry(lock, numbersOf(entry))
    })
  }
)

/**
 * The record of the running Engine in `stateDirectory`, if one is there,
 * read as `PrivateFile.read` reads a file: a named pipe, a device or a link
 * at its place is refused unread, and so is a record another user owns or
 * others may change, as `untrusted` says of the lock file, since it decides
 * where the key is sent and which process is signaled, and one that does
 * not read as one, naming why. One replaced as it was read is none, for
 * this read alone. To be read only once another connection is
 * found holding the lock (`isHeld`): a record read without that may be a
 * stopped Engine's, as `look` says.
 */
export const readRecord = Effect.fn("EngineRecord.readRecord")(function*(
  stateDirectory: string,
  options: RecordOptions = {}
) {
  const path = yield* Path.Path
  const file = path.join(stateDirectory, recordFileName)
  const refuse = (reason: string) => new EngineRecordUnavailable({ path: file, reason })
  const found = yield* PrivateFile.read(file, maxRecordBytes).pipe(Effect.mapError((error) => refuse(error.message)))
  if (found === undefined) return Option.none<EngineRecord>()
  // A record replaced as it was read, as when a new Engine renamed its own into place between this read's
  // `lstat` and its open, is none for this read: the next look reads the one now there.
  if (found.kind === "Replaced") return Option.none<EngineRecord>()
  if (found.kind !== "File") return yield* refuse(`it is ${PrivateFile.kindWords[found.kind]}, not a file: ${remedy}`)
  const problem = PrivateFile.accessProblem(found, { owner: options.owner, othersMayRead: true })
  if (problem !== undefined) return yield* refuse(`${problem}: ${remedy}`)
  const decoded = Option.flatMap(
    Option.fromNullishOr(found.bytes?.toString("utf8")),
    Schema.decodeUnknownOption(Schema.fromJsonString(EngineRecord))
  )
  if (Option.isNone(decoded)) return yield* refuse("it does not read as the record of an Engine")
  return decoded
})

/**
 * Removes the record of the running Engine in `stateDirectory`, if it is
 * there, or says why it cannot, as `what` it is.
 */
const removeRecord = Effect.fnUntraced(function*(stateDirectory: string, what: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = path.join(stateDirectory, recordFileName)
  yield* fileSystem.remove(file, { force: true }).pipe(
    Effect.mapError((error) =>
      new EngineRecordUnavailable({ path: file, reason: `it is ${what}, and cannot be removed: ${error.message}` })
    )
  )
})

/**
 * The Engine that holds `stateDirectory` as `EngineRunning`, once its lock is
 * found held: with its record, when it has written one that can be read and
 * trusted, or why the one there cannot be, one not read within
 * the wait it has to name it in among them, so that the read leaves the
 * rest of that wait to the look at its URL (`EngineRunning.nameBy`).
 */
const runningOn = Effect.fnUntraced(function*(stateDirectory: string, options: RecordOptions) {
  const wait = options.nameWait ?? nameWait
  const nameBy = (yield* SteadyClock.now) + Duration.toMillis(wait)
  const path = yield* Path.Path
  const slow = new EngineRecordUnavailable({
    path: path.join(stateDirectory, recordFileName),
    reason: `it could not be read within ${Duration.format(wait)}`
  })
  const record = yield* readRecord(stateDirectory, options).pipe(
    Effect.timeoutOrElse({ duration: wait, orElse: () => Effect.fail(slow) }),
    Effect.result
  )
  return new EngineRunning({
    stateDirectory,
    nameBy,
    ...(record._tag === "Failure"
      ? { unreadable: { path: record.failure.path, reason: record.failure.reason } }
      : Option.match(record.success, { onNone: () => ({}), onSome: (found) => ({ record: found }) }))
  })
})

/**
 * The Engine that holds `stateDirectory`, a state directory as Storage
 * resolves it, as `EngineRunning`, or `undefined` when none does: read
 * without writing anything (`lockState`), as a start that will not take the
 * lock, such as one refused for its settings, names the Engine first.
 */
export const holder = Effect.fn("EngineRecord.holder")(function*(stateDirectory: string, options: RecordOptions = {}) {
  const path = yield* Path.Path
  if ((yield* lockState(path.join(stateDirectory, lockFileName), options)) === "free") return undefined
  return yield* runningOn(stateDirectory, options)
})

/**
 * Holds `stateDirectory`, a state directory already opened, for this
 * process's Engine until the scope closes: one Engine per state directory.
 * It waits up to `holdWait` for the lock, which a client's look holds for a
 * moment. Another Engine that holds it is refused with its record
 * (`EngineRunning`), or why its record cannot be read. A record a stopped
 * Engine left, by SIGKILL as by anything else, is removed once the lock is
 * taken, since no Engine wrote it that still runs, and one that cannot be
 * removed is refused, naming it. Gives the lock file it holds, by device and
 * inode (`holdsLockIn`). Closing the scope removes this Engine's record, if
 * the folder at the path still holds its lock file, and then lets the lock
 * go.
 *
 * A stated limit: one Engine per state directory holds while the state
 * directory's files are left to `xrio`. Removing `engine.lock`, or another
 * file of the Engine's, while it runs is outside that: a file its owner can
 * remove cannot be a lock its owner cannot break.
 */
export const hold = Effect.fn("EngineRecord.hold")(function*(stateDirectory: string, options: RecordOptions = {}) {
  const lock = yield* takeLock(stateDirectory, options)
  if (lock === undefined) return yield* Effect.flatMap(runningOn(stateDirectory, options), Effect.fail)
  // A record a stopped Engine left must go before this Engine listens, or a client could take it for this one's.
  yield* removeRecord(stateDirectory, "a record a stopped Engine left")
  yield* Effect.addFinalizer(() =>
    Effect.gen(function*() {
      if (yield* holdsLockIn(stateDirectory, lock)) {
        yield* removeRecord(stateDirectory, "this Engine's record").pipe(Effect.ignore)
      }
    })
  )
  return lock
}) satisfies (stateDirectory: string, options?: RecordOptions) => Effect.Effect<
  PrivateFile.EntryNumbers,
  EngineRunning | EngineRecordUnavailable,
  FileSystem.FileSystem | Path.Path | Scope.Scope
>

/**
 * Writes `record` as the record of the Engine that holds `stateDirectory`:
 * whole to a file of its own, created `0600`, then renamed into place, so
 * that a reader finds the record whole or not at all. The file of its own is
 * removed if the rename does not take it.
 */
export const publish = Effect.fn("EngineRecord.publish")(function*(stateDirectory: string, record: EngineRecord) {
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = path.join(stateDirectory, recordFileName)
  const partial = path.join(stateDirectory, `${recordFileName}.${randomUUID()}`)
  const unavailable = (reason: string) => new EngineRecordUnavailable({ path: file, reason })
  const text = yield* Schema.encodeEffect(Schema.fromJsonString(EngineRecord))(record).pipe(
    Effect.mapError((error) => unavailable(error.message))
  )
  yield* fileSystem.writeFileString(partial, `${text}\n`, { flag: "wx", mode: Storage.privateFile }).pipe(
    Effect.andThen(fileSystem.chmod(partial, Storage.privateFile)),
    Effect.andThen(fileSystem.rename(partial, file)),
    Effect.mapError((error) => unavailable(error.message)),
    Effect.ensuring(fileSystem.remove(partial, { force: true }).pipe(Effect.ignore))
  )
})

/** What `look` finds in a state directory. */
export type Found =
  | { readonly _tag: "None" }
  | { readonly _tag: "Starting" }
  | { readonly _tag: "Running"; readonly record: EngineRecord }

/**
 * Whether an Engine holds `stateDirectory`, read without writing anything
 * there (`lockState`): none, when the lock is free or there is no lock file;
 * one still starting, when another holds the lock and has written no record,
 * or its record was replaced as it was read; or one running, with the record
 * there, which names no URL for an Engine in server mode on one address off
 * loopback. A record is read only while another holds the lock, so a record a
 * stopped Engine left is never taken for one that runs once a new Engine has
 * removed it; for a moment as a new Engine takes the lock, it may still be
 * there, which is why a client acts on a record only once what listens at its
 * URL has answered (`Finder.look`).
 */
export const look = Effect.fn("EngineRecord.look")(function*(stateDirectory: string, options: RecordOptions = {}) {
  if (!(yield* isHeld(stateDirectory, options))) return { _tag: "None" } satisfies Found
  const record = yield* readRecord(stateDirectory, options)
  return Option.match(record, {
    onNone: (): Found => ({ _tag: "Starting" }),
    onSome: (found): Found => ({ _tag: "Running", record: found })
  })
})
