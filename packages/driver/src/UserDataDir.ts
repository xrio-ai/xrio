// SPDX-License-Identifier: AGPL-3.0-only
import { Clock, Duration, Effect, FileSystem, Option, PlatformError, Result, Schedule, Schema } from "effect"
import { connect, createServer, type Server } from "node:net"
import { hostname, tmpdir } from "node:os"
import { basename, dirname, join, sep, win32 } from "node:path"
import { folderNameOf, type Functions, windowsReadingOf } from "xrio-contract/windows"
import { decimal, statusField } from "./ProcStatus.ts"
import { DELETE, type Identity, openFunctions, problemOf, sameIdentity } from "./WindowsDirectory.ts"
import { Calls, type Operations, type WindowsCallFailed } from "./WindowsDirectoryCalls.ts"

/**
 * How the temporary directories that `make` creates, one per launch, are
 * named. Each holds the browser's user data directory, `user-data`, its
 * temporary directory on Linux and macOS, `tmp`, and beside them what the
 * launch alone uses: what holds the directory, its record and, for
 * a browser with windows on Linux, the X server's cookie. Beside the user data
 * directory, they are out of reach of the browser's network service, which on
 * Linux may open any file under it: its sandbox's broker allows it everything
 * there.
 */
const prefix = "xrio-browser-"

/** The browser's user data directory, in a launch's directory. */
const userDataName = "user-data"

/** The browser's temporary directory, in a launch's directory. */
const temporaryName = "tmp"

/**
 * How a directory is renamed before it is removed, by the launcher that made
 * it or by a launch that judged it abandoned: should the removal be cut
 * short, the next scan removes what is left: on Linux and macOS without
 * judging it again, and on Windows while it still holds its launcher's file
 * (`launcherHold`), which a removal takes last (`removeTree`). A
 * writer that holds a file open writes into the renamed tree, and one that
 * opens a file by path fails while nothing is under the old path. Only a
 * writer that creates the directories of the file it writes can put them
 * back, and once it has, others' files can follow it there.
 */
const removalPrefix = "xrio-removed-"

/**
 * Where a launch's directory goes before it is removed (`removalPrefix`): in
 * its parent as its path spells it, never normalized (`entryIn`), so that a
 * path through a link and `..` keeps both names in the folder the link
 * reaches.
 */
const asideOf = (launchDirectory: string) =>
  entryIn(dirname(launchDirectory), `${removalPrefix}${basename(launchDirectory).slice(prefix.length)}`)

/**
 * What holds the directory while its launcher runs: on Linux and macOS, a
 * socket the launcher listens on; on Windows, a file the launcher keeps open
 * (`holdsDirectories`).
 */
const launcherHold = "xrio-launcher"

/** The file that names the host and, once started, the browser using the directory. */
const recordFile = "xrio-browser.json"

/**
 * Whether a launch holds its directory with a socket, which needs Unix
 * sockets on a path: on Windows, Node's local sockets are named pipes,
 * outside the directory. There it holds it with a file it keeps open in it
 * instead, created with it so that it exists only once held: Windows refuses
 * to rename a directory in which a process keeps a file open, as its
 * launcher keeps that one and its browser its profile's, the test a later
 * launch makes (`removeIfReleased`).
 */
const holdsDirectories = process.platform !== "win32"

/**
 * Who uses a launch's directory: the host, by its name and, on Linux, its
 * kernel's boot id, the same in every container on it; on Linux, the PID
 * namespace its launcher, and so its browser, runs in; and, once started,
 * the browser, by its process id and, on Linux, when it started, in clock
 * ticks since the kernel booted.
 */
const DirectoryRecord = Schema.fromJsonString(Schema.Struct({
  host: Schema.String,
  boot: Schema.optional(Schema.String),
  processNamespace: Schema.optional(Schema.String),
  processId: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  started: Schema.optional(Schema.String)
}))

/**
 * Where this process runs, as a record names it: its host, and on Linux its
 * PID namespace, as `/proc/self/ns/pid` names it. Process ids mean the same
 * only within one.
 */
const here = Effect.fn("UserDataDir.here")(function*() {
  const fileSystem = yield* FileSystem.FileSystem
  const boot = yield* fileSystem.readFileString("/proc/sys/kernel/random/boot_id").pipe(
    Effect.map((text) => text.trim()),
    Effect.option
  )
  const processNamespace = yield* fileSystem.readLink("/proc/self/ns/pid").pipe(Effect.option)
  return {
    host: hostname(),
    ...Option.match(boot, { onNone: () => ({}), onSome: (id) => ({ boot: id }) }),
    ...Option.match(processNamespace, { onNone: () => ({}), onSome: (namespace) => ({ processNamespace: namespace }) })
  }
})

/**
 * Reads a line of `/proc/<id>/stat`: whether the process's first thread has
 * ended, as a zombie or dead, when the process started, and its process
 * group. The fields follow the command's name, in parentheses,
 * which may itself hold spaces and parentheses.
 */
export const parseStat = (
  text: string
): { readonly ended: boolean; readonly started: string; readonly processGroup: string } => {
  const fields = text.slice(text.lastIndexOf(")") + 2).split(" ")
  return { ended: ["Z", "X"].includes(fields[0] ?? ""), started: fields[19] ?? "", processGroup: fields[2] ?? "" }
}

/** The count of threads in a status file, of the digits Linux writes. */
const decodeThreadCount = Schema.decodeUnknownOption(decimal(/^[0-9]+$/))

/**
 * How many threads `/proc/<id>/status` counts for a process: its first,
 * ended or not, and each other one not yet gone. A thread leaves the count
 * only once it has finished, its files closed, so a process whose first
 * thread has ended has ended once the count is 1.
 */
export const parseThreadCount = (text: string): number | undefined =>
  Option.getOrUndefined(decodeThreadCount(statusField(text, "Threads")))

/** A process's `parseStat`, from `/proc/<id>/stat` on Linux; none elsewhere. */
const processStat = Effect.fn("UserDataDir.processStat")(function*(processId: number) {
  const stat = yield* (yield* FileSystem.FileSystem).readFileString(`/proc/${processId}/stat`).pipe(Effect.option)
  return Option.map(stat, parseStat)
})

/**
 * Whether a process runs on this host, in this process's PID namespace: one
 * that exists, another user's included. On Linux, a process has ended once
 * all its threads have: its first thread shows as a zombie from when it
 * ends, while the others may still be running, with the process's files
 * open, and the process stays a zombie until its parent collects it, which
 * some parents never do. So its other threads are counted from
 * `/proc/<id>/status`: listing `/proc/<id>/task` while threads exit can miss
 * one that still runs. With `started`, it runs only if it started then,
 * so that an ended process's id given to another does not count; without
 * it, or off Linux, a reused id counts as running.
 */
export const isRunning = Effect.fn("UserDataDir.isRunning")(function*(processId: number, started?: string) {
  const status = yield* processStat(processId)
  if (Option.isSome(status)) {
    if (started !== undefined && status.value.started !== started) return false
    if (!status.value.ended) return true
    // Unreadable once the process is gone, as its stat would be.
    const threads = yield* (yield* FileSystem.FileSystem).readFileString(`/proc/${processId}/status`).pipe(
      Effect.map(parseThreadCount),
      Effect.orElseSucceed(() => undefined)
    )
    return threads !== undefined && threads > 1
  }
  return yield* Effect.try({
    try: () => process.kill(processId, 0),
    // ESRCH: no such process. EPERM: another user's.
    catch: (error) => error instanceof Error && "code" in error && error.code === "ESRCH"
  }).pipe(Effect.match({ onSuccess: () => true, onFailure: (absent) => !absent }))
})

/** Writes a directory's record in one step, so that no reader finds it half written. */
const writeRecord = Effect.fn("UserDataDir.writeRecord")(function*(
  launchDirectory: string,
  record: typeof DirectoryRecord.Type
) {
  const fileSystem = yield* FileSystem.FileSystem
  yield* fileSystem.writeFileString(
    `${launchDirectory}/${recordFile}.new`,
    yield* Schema.encodeEffect(DirectoryRecord)(record)
  )
  yield* fileSystem.rename(`${launchDirectory}/${recordFile}.new`, `${launchDirectory}/${recordFile}`)
})

/**
 * Moves the entry at `from` to `to`, a name in the same folder. On Windows,
 * it fails, with `AlreadyExists`, where an entry already holds `to`, which
 * stays as it was (`WindowsMove.moveWithoutReplacing`), where Node's
 * `rename` asks Windows to replace a file there. On Linux and macOS it is
 * `rename`, which replaces a file at `to`, since Node has no move there that
 * refuses one. In a temporary folder with the sticky bit, as `/tmp` is, no
 * other account can rename or replace this user's entries, so only this
 * user's own program can put files at both names. In a `TMPDIR` that other
 * accounts can write in without the sticky bit, nothing a launch makes there
 * is kept from them, at this name or any other.
 */
const moveToFreeName = Effect.fn("UserDataDir.moveToFreeName")(function*(from: string, to: string) {
  if (holdsDirectories) return yield* (yield* FileSystem.FileSystem).rename(from, to)
  return yield* (yield* Calls).move(from, to).pipe(
    Effect.catchTag("WindowsCallFailed", (error) => Effect.fail(asPlatformError("moveToFreeName", from, error)))
  )
})

/**
 * `calls`, each failing as the file system's, with its reason, naming `path`
 * and `method`, for the removal that makes them.
 */
const asFileSystemCalls = (calls: Operations, method: string, path: string) => {
  const mapped = <A>(effect: Effect.Effect<A, WindowsCallFailed>) =>
    Effect.mapError(effect, (error) => asPlatformError(method, path, error))
  return {
    open: (at: string, access: number) => mapped(calls.open(at, access)),
    close: (handle: bigint) => mapped(calls.close(handle)),
    identity: (handle: bigint) => mapped(calls.identity(handle)),
    dispose: (handle: bigint) => mapped(calls.dispose(handle)),
    remove: (handle: bigint, marker: string) => mapped(calls.remove(handle, marker))
  }
}

/** A failure of a call about `path` on Windows (`WindowsDirectoryCalls`) as the file system's, with its reason. */
const asPlatformError = (method: string, path: string, error: WindowsCallFailed) =>
  PlatformError.systemError({
    _tag: "Unknown",
    module: "UserDataDir",
    method,
    pathOrDescriptor: path,
    description: error.reason
  })

/**
 * Moves the directory `make` created aside (`asideOf`), and says whether it
 * did. On Windows it cannot where an entry already holds that name, which is
 * left as it is (`moveToFreeName`). On Linux and macOS a file there is
 * replaced, and it cannot where a folder there holds anything or another
 * user's entry holds the name in a temporary folder with the sticky bit.
 */
const moveAside = Effect.fn("UserDataDir.moveAside")(function*(launchDirectory: string) {
  return yield* moveToFreeName(launchDirectory, asideOf(launchDirectory)).pipe(
    Effect.as(true),
    Effect.catch((error) =>
      Effect.logWarning("Could not move the launch's directory aside, so it is removed in place").pipe(
        Effect.annotateLogs({ directory: launchDirectory, reason: error.message }),
        Effect.as(false)
      )
    )
  )
})

/**
 * `name`, an entry `directory`'s listing gave, by the path the listing read:
 * joined with the system's separator, as given, never normalized, so that a
 * path through a link and `..`, and one in Windows' extended form, which
 * takes no `/`, name the entry listed.
 */
const entryIn = (directory: string, name: string) =>
  directory.endsWith(sep) ? `${directory}${name}` : `${directory}${sep}${name}`

/**
 * Removes the directory at `path` and all it holds. A link or a junction at
 * `path` is removed as itself, never read through, since what it points to is
 * not the launch's; a file there, which no launch's directory is, as one
 * another process put at a launch's path or where its directory was moved, is
 * left, with a warning. Says whether it removed what was at `path`: false
 * only for such a file. Nothing at `path` counts as removed; a look at it that
 * fails otherwise, as when it is refused, fails the removal.
 *
 * On Linux and macOS, a directory goes by a forced recursive removal, which
 * follows no link and reads every name as its bytes. It lists each directory
 * by its path, after its own look at it: a file or a link that this user's
 * own program puts at `path` after the look is removed as itself, and a link
 * it puts at a folder within it after Node's own look at that folder is
 * listed through, and what it points to removed. In a temporary folder with
 * the sticky bit, only this user's own program can put one there.
 *
 * On Windows, what is at `path` is looked at and removed through one handle,
 * and a directory entry by entry, each opened relative to its parent's handle
 * and removed through a handle of its own (`removeHeld`), where `own`, the
 * identity of the directory `make` created, read from the handle that created
 * it, lets the close remove that directory without its launcher's file.
 */
const removeTree = Effect.fn("UserDataDir.removeTree")(function*(path: string, own?: Identity) {
  if (!holdsDirectories) return yield* removeHeld(path, own)
  const fileSystem = yield* FileSystem.FileSystem
  const info = yield* fileSystem.lstat(path).pipe(
    Effect.map(Option.some),
    Effect.catchIf((error) => error.reason._tag === "NotFound", () => Effect.succeedNone)
  )
  if (Option.isNone(info)) return true
  if (info.value.type === "File") {
    yield* leftFile(path)
    return false
  }
  yield* fileSystem.remove(path, info.value.type === "Directory" ? { recursive: true, force: true } : { force: true })
  return true
})

/** Warns that `removeTree` left a file at `path`, which no launch's directory is. */
const leftFile = (path: string) =>
  Effect.logWarning("Left a file at the path of a launch's directory being removed, which is no launch's").pipe(
    Effect.annotateLogs({ path })
  )

/**
 * Removes what is at `path`, on Windows, through one handle opened on it as
 * itself (`openEntry`), sharing no removal, so that no other process can move
 * it away or put anything at its path while it is held: what the handle shows
 * decides what it is. Nothing there counts as removed. A link or a junction
 * is removed through its handle, never followed; a file is left, with a
 * warning, and gives false.
 *
 * A directory goes in one step on the driver's worker
 * (`WindowsWalk.removedLaunchDirectory`), which no interruption cuts short
 * once asked: its launcher's file (`launcherHold`), the entry of exactly that
 * name, a file as its handle shows, opened relative to the directory's handle
 * and held; every other entry, each opened by its name as Windows holds it,
 * relative to its parent's held handle, never by a path, and removed through
 * its own handle, a read-only one too where Windows removes one in one call,
 * and otherwise left, with the directory, which the close's warning names
 * (`WindowsDirectory.disposed`); then that file; then the directory
 * itself, only once empty, so that an entry put in it after it was listed, as
 * by a writer that finishes late, is never removed unread, and where Windows
 * refuses that, the launcher's file created again in it, relative to its
 * handle. A removal refused for an entry some process still holds keeps the
 * file, by which a later launch knows the directory as a launch's and
 * finishes it (`removeAbandoned`). Each call is made on the worker
 * (`WindowsDirectoryCalls`), so that a call Windows holds for long holds no
 * other work of the launch's.
 *
 * A directory that holds no launcher's file, as one put at a launch's path
 * by another process, is left as it is, nothing in it touched; but where
 * `own` names it, the close's own directory by the identity read from the
 * handle that created it, it is removed where it is empty already. A sweep
 * gives no `own`.
 */
const removeHeld = Effect.fn("UserDataDir.removeHeld")(function*(path: string, own?: Identity) {
  const fileSystem = yield* FileSystem.FileSystem
  const calls = asFileSystemCalls(yield* Calls, "removeHeld", path)
  const opened = yield* Effect.acquireRelease(
    calls.open(path, DELETE),
    ({ handle }) => handle === undefined ? Effect.void : Effect.ignore(calls.close(handle))
  )
  if (opened.handle === undefined) {
    const there = yield* fileSystem.lstat(path).pipe(
      Effect.as(true),
      Effect.catchIf((error) => error.reason._tag === "NotFound", () => Effect.succeed(false))
    )
    if (!there) return true
  }
  if (opened.handle === undefined || opened.kind === undefined) {
    return yield* new NotHeldDirectory({ directory: path, reason: problemOf(opened) ?? "it could not be opened" })
  }
  const refused = (reason: string) =>
    PlatformError.systemError({
      _tag: "Unknown",
      module: "UserDataDir",
      method: "removeHeld",
      pathOrDescriptor: path,
      description: reason
    })
  if (opened.kind === "file") {
    yield* leftFile(path)
    return false
  }
  if (opened.kind === "link") {
    if (yield* calls.dispose(opened.handle)) return true
    return yield* refused("Windows refused the removal of the link or junction there")
  }
  const removal = yield* calls.remove(opened.handle, launcherHold)
  if (removal === "removed") return true
  if (removal === "unmarked") {
    const identity = yield* calls.identity(opened.handle)
    if (own === undefined || identity === undefined || !sameIdentity(own, identity)) {
      return yield* new NotHeldDirectory({
        directory: path,
        reason: "it holds no launcher's file, and is not the directory this launch created"
      })
    }
    if (yield* calls.dispose(opened.handle)) return true
    return yield* new NotHeldDirectory({ directory: path, reason: "Windows refused its removal" })
  }
  if (removal === "notEmptied") {
    return yield* refused("Windows refused the removal of an entry in it, or its listing ended early")
  }
  if (removal === "refusedUnmarked") {
    yield* Effect.logWarning("Could not create the launcher's file again in a launch's directory that is not empty")
      .pipe(Effect.annotateLogs({ directory: path }))
  }
  return yield* refused("Windows refused its removal")
}, Effect.scoped)

/**
 * Creates a launch's directory in `directory`, on Windows, through one call
 * that makes a directory and gives a handle on the very directory made,
 * reads its identity from that handle, and creates its launcher's file
 * (`launcherHold`) in it relative to that handle while it still holds the
 * directory (`WindowsDirectory.createDirectory`), on the driver's worker
 * (`WindowsDirectoryCalls`): so the identity is the directory this launch
 * created, and the file is in it, whatever is at its path by then. Gives
 * them, with the file's handle, which holds the directory until it is
 * closed. Fails, with Windows' reason, where it could not, having asked
 * Windows to remove the directory it made.
 */
const createLaunchDirectory = Effect.fn("UserDataDir.createLaunchDirectory")(function*(directory: string) {
  const created = yield* (yield* Calls).create(directory, prefix, launcherHold).pipe(
    Effect.mapError((error) => asPlatformError("createLaunchDirectory", directory, error))
  )
  if ("reason" in created) {
    return yield* new PlatformError.PlatformError(
      PlatformError.systemError({
        _tag: "Unknown",
        module: "UserDataDir",
        method: "createLaunchDirectory",
        pathOrDescriptor: directory,
        description: created.reason
      }).reason
    )
  }
  return created
})

/**
 * What a file a launch leaves at a removed directory's path on Windows holds
 * (`leavePlaceholder`, `removeBehindFile`): by it, and by nothing else, a
 * later launch knows the file as such a placeholder, and not as a user's own
 * file of the same name (`removeIfOldPlaceholder`).
 */
export const placeholderText = "Xrio: where a launch's directory was, kept from being made again\n"

/**
 * How long a placeholder (`placeholderText`) stays before a later launch
 * removes it (`removeIfOldPlaceholder`): long past any write a browser's
 * process that outlived its close could still make there.
 */
const placeholderLife = Duration.days(1)

/**
 * On Windows, leaves a placeholder (`placeholderText`) at `path`, where a
 * launch's directory was, so that a process of its browser that outlived
 * the browser's close and writes late, creating the directories of its
 * file, can put nothing back there: a directory put back would hold none of
 * its launcher's file, and no launch would remove it. A later launch removes
 * the file once it is a day old (`placeholderLife`). Should such a writer
 * have put the directory back first, the directory is given its launcher's
 * file instead (`markPutBack`), so that a later launch removes it.
 */
const leavePlaceholder = Effect.fn("UserDataDir.leavePlaceholder")(function*(path: string) {
  if (holdsDirectories) return
  const fileSystem = yield* FileSystem.FileSystem
  if (yield* succeeded(fileSystem.writeFileString(path, placeholderText, { flag: "wx" }))) return
  const there = yield* fileSystem.lstat(path).pipe(Effect.option)
  if (Option.isSome(there) && there.value.type === "Directory") yield* markPutBack(path)
})

/**
 * Removes the directory `make` created, from where `movedAside` put it, or
 * in place if it could not be moved. A removal that fails is logged, and a
 * later launch removes a directory moved aside. The browser's close waits
 * for its child processes before this, but only for those it listed
 * (`Browser.launch`): on Windows, a child started after the first list, as
 * a network service started again, that still holds a file once the
 * connection is lost can make the removal fail, and a later launch removes
 * what it left. On Windows, a placeholder (`placeholderText`) then takes its
 * path (`leavePlaceholder`): at once where the directory was moved aside, and
 * once it is removed where it was not. What the move moved is looked at
 * first, and only a directory goes on: anything else, as a file another
 * process put at the launch's path before the move, is no launch's, and is
 * put back (`putBack`) and left, with a warning, and no placeholder; what is
 * gone, as when another launch's look for what earlier launches left
 * (`removeAbandoned`) removed it first, needs only its placeholder; and what
 * cannot be looked at is left where it was moved, with a warning that names
 * both paths, and no placeholder either. On Windows, `own`, the directory's
 * identity as `make` read it, lets it remove that directory though it holds
 * no launcher's file, as where the launcher could not create it
 * (`removeHeld`).
 */
const removeOwn = Effect.fn("UserDataDir.removeOwn")(function*(
  launchDirectory: string,
  movedAside: Effect.Effect<boolean, never, FileSystem.FileSystem>,
  own: Identity | undefined
) {
  const moved = yield* movedAside
  const path = moved ? asideOf(launchDirectory) : launchDirectory
  if (moved) {
    const what = yield* Effect.result((yield* FileSystem.FileSystem).lstat(path))
    if (Result.isFailure(what)) {
      // Another launch's look for what earlier launches left (`removeAbandoned`) removes a directory moved aside, and
      // can reach it first.
      if (what.failure.reason._tag === "NotFound") {
        yield* leavePlaceholder(launchDirectory)
        return
      }
      yield* Effect.logWarning("Could not look at what a launch's close moved aside, which is left where it was moved")
        .pipe(Effect.annotateLogs({ path: launchDirectory, moved: path }))
      return
    }
    if (what.success.type !== "Directory") {
      yield* Effect.logWarning("Left an entry another process put at the path of a launch's directory as it closed")
        .pipe(Effect.annotateLogs({ path: launchDirectory }))
      yield* putBack(path, launchDirectory)
      return
    }
    yield* leavePlaceholder(launchDirectory)
  }
  const removed = yield* removeTree(path, own).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not remove the launch's directory").pipe(
        Effect.annotateLogs({ directory: path, reason: error.message }),
        Effect.as(false)
      )
    )
  )
  if (!moved && removed) yield* leavePlaceholder(launchDirectory)
})

/**
 * What `make` creates: a launch's directory, and the browser's user data
 * and temporary directories in it.
 */
interface Directories {
  /**
   * The launch's directory, `xrio-browser-*`, which the launch holds and
   * removes as a whole. Beside the user data directory, it keeps what the
   * browser's network service must not reach, such as the X server's cookie.
   */
  readonly launchDirectory: string
  /** The browser's user data directory, in `launchDirectory`. */
  readonly userDataDir: string
  /**
   * The browser's temporary directory on Linux and macOS
   * (`Browser.temporaryEnvironment`), in `launchDirectory`: Chromium's own
   * temporary files, which go with the launch. Elsewhere, and where its path
   * is too long for Chromium, it stays empty.
   */
  readonly temporaryDirectory: string
}

/** Warns that a launch's directory could not be held with its socket, so that a later launch leaves it. */
const unheld = (launchDirectory: string) => (error: Error) =>
  Effect.logWarning("A later launch cannot remove this launch's directory if this process is killed").pipe(
    Effect.annotateLogs({ directory: launchDirectory, reason: error.message })
  )

/**
 * Creates a launch's temporary directory in `directory`, with the browser's
 * user data and temporary directories in it, and holds it until the scope
 * closes, which removes it. It records this host, then holds the directory with
 * a Unix socket in it, which this process listens on. Once it listens, a
 * refused connection means every thread of this process has ended, in whatever
 * PID namespace it ran, which a process id cannot tell. On Windows, where
 * Node's local sockets are named pipes, outside the directory, it records
 * nothing and holds the directory with a file it creates in it and keeps
 * open instead, which keeps a later launch from renaming the directory, the
 * test of an abandoned one there (`removeAbandoned`). Should the socket not
 * open, for example because the directory's path is too long for a socket,
 * the directory is still made, with a warning: a later launch will not
 * remove it if this process is killed. Should the file not be created, as
 * when an entry is already at its name, the launch fails, having asked
 * Windows to remove the directory it made, since a later launch would take
 * that entry for the file and could remove the directory while this one
 * starts.
 *
 * Closing the scope moves the directory aside, as `xrio-removed-*`, while
 * the socket still listens, then closes the socket and removes the
 * directory. Closing the socket removes its file, so a directory still in
 * place would have no socket, and a later launch would leave it; moved
 * aside, a later launch removes it, should this process be killed before
 * the removal ends or the removal fail. On Windows it closes the file first,
 * since the directory cannot be moved while it is open. A directory that
 * cannot be moved is removed in place, with a warning. On Windows, `make`
 * creates the directory and its file through the handle that created it
 * (`createLaunchDirectory`), so that the file is in that very directory, and
 * reads its identity from that handle, so that the close removes that
 * directory, and no other put at its name, should it hold no launcher's file
 * (`removeHeld`).
 */
export const make = Effect.fn("UserDataDir.make")(function*(directory: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const { launchDirectory, movedAside } = yield* Effect.acquireRelease(
    Effect.gen(function*() {
      const { path: created, identity: own, hold } = holdsDirectories
        ? { path: yield* fileSystem.makeTempDirectory({ directory, prefix }), identity: undefined, hold: undefined }
        : yield* createLaunchDirectory(directory)
      // Moved once, by whichever release comes first: the socket's, or the directory's own.
      return { launchDirectory: created, movedAside: yield* Effect.cached(moveAside(created)), own, hold }
    }),
    // On Windows, the launcher's file is closed first, since the directory cannot be moved while it is open.
    (made) => Effect.andThen(closeHold(made.hold), removeOwn(made.launchDirectory, made.movedAside, made.own))
  )
  if (holdsDirectories) {
    yield* writeRecord(launchDirectory, yield* here())
    yield* Effect.acquireRelease(
      Effect.callback<Server, Error>((resume) => {
        // Nothing is read from a connection: that it connects is the answer.
        const server = createServer((socket) => socket.destroy())
        server.once("error", (error) => resume(Effect.fail(error)))
        server.listen(`${launchDirectory}/${launcherHold}`, () => resume(Effect.succeed(server.unref())))
      }),
      (server) =>
        Effect.andThen(movedAside, Effect.callback<void>((resume) => void server.close(() => resume(Effect.void))))
    ).pipe(Effect.catch(unheld(launchDirectory)))
  }
  const directories: Directories = {
    launchDirectory,
    userDataDir: join(launchDirectory, userDataName),
    temporaryDirectory: join(launchDirectory, temporaryName)
  }
  yield* fileSystem.makeDirectory(directories.userDataDir)
  yield* fileSystem.makeDirectory(directories.temporaryDirectory)
  return directories
})

/** Closes the handle that holds a launch's launcher's file on Windows (`createLaunchDirectory`), if there is one. */
const closeHold = Effect.fn("UserDataDir.closeHold")(function*(hold: bigint | undefined) {
  if (hold !== undefined) yield* Effect.ignore((yield* Calls).close(hold))
})

/**
 * Records the browser using a launch's directory, which can outlive the
 * process that launched it: should that process end first, a later launch
 * in the same PID namespace, which the record names on Linux, removes the
 * directory once the browser has ended too, and one in another removes it
 * at once, behind an empty file. Since process ids are reused, on Linux the
 * record also says when the browser started. Written right after the
 * browser starts, so before it answers and any Session can store anything
 * there. Not on Windows, where `make` writes no record.
 */
export const recordBrowser = Effect.fn("UserDataDir.recordBrowser")(function*(
  launchDirectory: string,
  processId: number
) {
  if (!holdsDirectories) return
  const started = Option.getOrUndefined(Option.map(yield* processStat(processId), (status) => status.started))
  yield* writeRecord(launchDirectory, { ...yield* here(), processId, ...(started === undefined ? {} : { started }) })
})

/**
 * Whether the launcher that made a directory still holds it: true when its
 * socket answers, false when it refuses, as after the launcher has ended,
 * and undefined when it cannot be told: no socket, as in a directory made
 * before launchers held theirs, or another failure.
 */
const isHeld = Effect.fn("UserDataDir.isHeld")((launchDirectory: string) =>
  Effect.callback<boolean | undefined>((resume) => {
    const socket = connect({ path: `${launchDirectory}/${launcherHold}` })
    socket.once("connect", () => {
      socket.destroy()
      resume(Effect.succeed(true))
    })
    socket.once("error", (error) => {
      const refused = "code" in error && error.code === "ECONNREFUSED"
      resume(Effect.succeed(refused ? false : undefined))
    })
    return Effect.sync(() => void socket.destroy())
  }).pipe(Effect.timeoutOrElse({ duration: "1 second", orElse: () => Effect.succeed(undefined) }))
)

/** Whether `path` is a directory of this user's, not a link to one. */
const isOwnDirectory = Effect.fn("UserDataDir.isOwnDirectory")(function*(path: string) {
  const fileSystem = yield* FileSystem.FileSystem
  // Reading a link succeeds only on a link, which another user may own.
  if (yield* fileSystem.readLink(path).pipe(Effect.as(true), Effect.orElseSucceed(() => false))) return false
  const info = yield* fileSystem.stat(path)
  const user = process.getuid?.()
  return info.type === "Directory" && (user === undefined || Option.getOrUndefined(info.uid) === user)
})

/** Removes a directory, logging how it went: removed, or not, where `removeTree` left a file, which it logs. */
const remove = Effect.fn("UserDataDir.remove")(function*(path: string) {
  // Forced, since another Engine starting, or its own launcher, may be removing it too.
  yield* removeTree(path).pipe(
    Effect.flatMap((removed) =>
      removed ? Effect.logInfo("Removed a launch's directory that its launcher no longer holds") : Effect.void
    ),
    Effect.catch((error) =>
      Effect.logWarning("Could not remove a launch's directory that its launcher no longer holds").pipe(
        Effect.annotateLogs("reason", error.message)
      )
    ),
    Effect.annotateLogs("directory", path)
  )
})

/** Whether a file operation succeeded. */
const succeeded = <E, R>(operation: Effect.Effect<void, E, R>) =>
  operation.pipe(Effect.as(true), Effect.orElseSucceed(() => false))

/**
 * Puts back at `path` the entry that a removal moved to `moved` and found
 * not to be what it removes, never replacing an entry at `path`. On Windows,
 * by one move that refuses an occupied name (`moveToFreeName`), so that
 * nothing is removed. On Linux and macOS, where a move would replace a file,
 * by a link made at `path`, which never replaces an entry there, then the
 * removal of the name `moved`, which removes an entry put at `moved` between
 * the two, as only this user's own program can in a temporary folder with
 * the sticky bit (`moveToFreeName`). Where it cannot, as when the file system
 * refuses or an entry has come to `path` meanwhile, the entry stays at
 * `moved`, never removed, and a warning names both paths.
 */
const putBack = Effect.fn("UserDataDir.putBack")(function*(moved: string, path: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const restored = holdsDirectories
    ? fileSystem.link(moved, path).pipe(Effect.andThen(fileSystem.remove(moved)))
    : moveToFreeName(moved, path)
  yield* restored.pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not put back an entry moved from a launch's path, which stays where it was moved")
        .pipe(Effect.annotateLogs({ path, moved, reason: error.message }))
    )
  )
})

/**
 * How many names a move aside tries (`moveDirectoryAside`), each further one
 * only where an entry holds the one before: enough for what only this user's
 * own program can put there, and few enough that a sweep never loops on it.
 */
const asideTries = 8

/** The `index`th name a directory at `path` is moved aside to: `asideOf(path)`, then with `-1`, `-2` and on. */
const asideAt = (path: string, index: number) => index === 0 ? asideOf(path) : `${asideOf(path)}-${index}`

/** How a move aside went (`moveDirectoryAside`), with the index of the next name a later move tries (`asideAt`). */
type MovedAside =
  | { readonly outcome: "moved" | "unknown"; readonly aside: string; readonly next: number }
  | { readonly outcome: "refused" | "notDirectory"; readonly next: number }

/**
 * Moves the directory at `path` aside, to the first name from the `first`th
 * (`asideAt`) that no entry holds, and says how it went: `moved`, with the
 * name; `refused`, where the move fails, as when another Engine starting has
 * taken it first or a process keeps a file in it open, or where `asideTries`
 * names in a row are held; or `notDirectory`, where what the move moved is no
 * directory, as a file another process put at `path` after it was judged,
 * which is put back (`putBack`) and never removed. A name another entry
 * holds, which fails the move on Windows (`moveToFreeName`), is left as it
 * is, and the next one tried. What it moved but cannot look at is `unknown`,
 * with the name: it stays where it was moved, never put back or removed, with
 * a warning naming both paths, and the sweep goes no further for `path`.
 */
const moveDirectoryAside = Effect.fn("UserDataDir.moveDirectoryAside")(function*(path: string, first: number) {
  const fileSystem = yield* FileSystem.FileSystem
  for (let index = first; index < first + asideTries; index++) {
    const aside = asideAt(path, index)
    const failure = yield* moveToFreeName(path, aside).pipe(Effect.flip, Effect.option)
    if (Option.isSome(failure) && failure.value.reason._tag === "AlreadyExists") continue
    if (Option.isSome(failure)) return { outcome: "refused", next: index + 1 } satisfies MovedAside
    const moved = yield* fileSystem.lstat(aside).pipe(Effect.option)
    if (Option.isNone(moved)) {
      yield* Effect.logWarning("Could not look at what a sweep moved aside from a launch's path, which is left there")
        .pipe(Effect.annotateLogs({ path, moved: aside }))
      return { outcome: "unknown", aside, next: index + 1 } satisfies MovedAside
    }
    if (moved.value.type === "Directory") return { outcome: "moved", aside, next: index + 1 } satisfies MovedAside
    yield* putBack(aside, path)
    return { outcome: "notDirectory", next: index + 1 } satisfies MovedAside
  }
  return { outcome: "refused", next: first + asideTries } satisfies MovedAside
})

/** Moves a directory aside (`moveDirectoryAside`) and removes it, unless another Engine starting has taken it first. */
const removeAside = Effect.fn("UserDataDir.removeAside")(function*(path: string) {
  const moved: MovedAside = yield* moveDirectoryAside(path, 0)
  if (moved.outcome === "moved") yield* remove(moved.aside)
})

/**
 * Removes a directory whose browser may still be writing in it, and leaves
 * a file at its path, as Xrio Browser does with an ended Session's
 * directory. A writer that finishes late creates the directories of the file
 * it writes, so it would put the directory back, with some of the
 * browser's data, and nothing by which a later launch knows it as a
 * launch's, where no launch removes it; under a file, nothing can be
 * created. The directory is moved aside first, so that the
 * file is in place however long the removal takes. A writer can create the
 * directory again before the file is there, so moving repeats until it is.
 * Only a directory is moved on: anything else that has come to `path`
 * meanwhile, as another process's file, is put back and left, with no file
 * left for it, and what cannot be looked at once moved is left where it was
 * moved, with no file at `path` either (`moveDirectoryAside`).
 * On Linux and macOS the file holds nothing, and stays. On Windows it is a
 * placeholder (`placeholderText`), which a later launch removes once a day
 * old (`removeIfOldPlaceholder`); and, where a directory that a process
 * keeps a file open in cannot be moved, one put back and held so is given
 * its launcher's file (`launcherHold`), so that a later launch removes it
 * once let go (`removeIfReleased`).
 */
const removeBehindFile = Effect.fn("UserDataDir.removeBehindFile")(function*(path: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const moved: Array<string> = []
  const text = holdsDirectories ? "" : placeholderText
  let next = 0
  while (!(yield* succeeded(fileSystem.writeFileString(path, text, { flag: "wx" })))) {
    const aside: MovedAside = yield* moveDirectoryAside(path, next)
    next = aside.next
    if (aside.outcome !== "moved") {
      // Another Engine starting may have taken it first, or a directory put back is held; what is no directory, or
      // cannot be looked at, is left.
      if (aside.outcome === "refused" && !holdsDirectories && moved.length > 0) yield* markPutBack(path)
      break
    }
    if (!holdsDirectories && moved.length > 0) yield* markPutBack(aside.aside)
    moved.push(aside.aside)
  }
  for (const aside of moved) yield* remove(aside)
})

/**
 * Runs `use` with a handle that holds `directory` (`openEntry`), if it is a
 * directory and no link or junction, and closes the handle after; fails,
 * naming the directory and why, otherwise.
 */
const heldDirectory = Effect.fn("UserDataDir.heldDirectory")(function*<E>(
  directory: string,
  use: (handle: bigint) => Effect.Effect<void, E>
) {
  const calls = yield* Calls
  const opened = yield* Effect.acquireRelease(
    calls.open(directory, 0),
    ({ handle }) => handle === undefined ? Effect.void : Effect.ignore(calls.close(handle))
  )
  const problem = problemOf(opened)
  if (opened.handle === undefined || problem !== undefined) {
    return yield* new NotHeldDirectory({ directory, reason: problem ?? "it could not be opened" })
  }
  return yield* use(opened.handle)
}, Effect.scoped)

/**
 * A path that was to be held as a launch's directory (`heldDirectory`,
 * `removeHeld`) cannot be, or cannot be removed as one, and why.
 */
class NotHeldDirectory extends Schema.TaggedError<NotHeldDirectory>()("NotHeldDirectory", {
  directory: Schema.String,
  reason: Schema.String
}) {
  override get message() {
    return `${this.directory} could not be held as a launch's directory: ${this.reason}`
  }
}

/**
 * Gives a directory a writer put back at a launch's path while it was
 * removed its launcher's file (`launcherHold`), on Windows, so that a later
 * launch removes it: where it is still at that path, held, and where it was
 * moved aside, should its removal fail or be cut short. The file is created
 * relative to a handle that holds the directory (`heldDirectory`,
 * `WindowsDirectory.markIn`), never by a path, so that it goes into the
 * directory looked at, never through a junction another process put at its
 * path or made of it in place once it is empty. An entry already at its name
 * is left as it is. A failure to create the file, or to hold the directory,
 * is logged, naming the directory.
 */
const markPutBack = Effect.fn("UserDataDir.markPutBack")(function*(directory: string) {
  const calls = yield* Calls
  const mark = (handle: bigint) =>
    Effect.flatMap(
      calls.mark(handle, launcherHold),
      (reason) => reason === undefined ? Effect.void : Effect.fail(new NotHeldDirectory({ directory, reason }))
    )
  yield* heldDirectory(directory, mark).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not give a directory put back at a launch's path its launcher's file").pipe(
        Effect.annotateLogs({ directory, reason: error.message })
      )
    )
  )
})

/** Removes a directory once its browser has ended (`isRunning`), however long that takes. */
const removeOnceEnded = Effect.fn("UserDataDir.removeOnceEnded")(function*(
  path: string,
  processId: number,
  started?: string
) {
  yield* isRunning(processId, started).pipe(
    Effect.repeat({ schedule: Schedule.spaced("100 millis"), until: (running) => !running })
  )
  yield* removeAside(path)
})

/**
 * Removes `path` if it is a launch's directory that outlived its launcher:
 * this user's directory, on this host, whose launcher's socket refuses
 * connections. How depends on what this process can see of its browser:
 *
 * - None recorded: its launcher ended before the browser started, or as it
 *   did, so before any Session could store anything there. Removed at once.
 * - Ended, in this PID namespace: removed at once.
 * - Running in this PID namespace, as it does while it closes after its
 *   launcher has gone: removed once it has ended, however long its shutdown
 *   takes, by a fiber of the current scope, so that nothing waits for it.
 *   Should the scope close first, a later launch removes it.
 * - In another PID namespace, as in another container on this kernel, where
 *   it cannot be seen and may still be closing: removed at once, behind an
 *   empty file (`removeBehindFile`). So is one whose record names no PID
 *   namespace while this process has one, as written before records named
 *   it, and one of a container started again, which keeps its temporary
 *   directory but runs in a new PID namespace.
 *
 * Anything that cannot be checked keeps the directory.
 */
const removeIfAbandoned = Effect.fn("UserDataDir.removeIfAbandoned")(function*(path: string) {
  if (!(yield* isOwnDirectory(path)) || (yield* isHeld(path)) !== false) return
  const fileSystem = yield* FileSystem.FileSystem
  const { boot, host, processId, processNamespace, started } = yield* Schema.decodeUnknownEffect(DirectoryRecord)(
    yield* fileSystem.readFileString(`${path}/${recordFile}`)
  )
  // Process ids on another host mean nothing here, and its socket refuses
  // connections from here. Containers on one kernel share its boot id under
  // other names, and a host booted again keeps its name.
  const where = yield* here()
  if (!(boot !== undefined && boot === where.boot) && host !== where.host) return
  if (processId === undefined) {
    // Or its launcher is starting: between creating the socket's file and
    // listening on it, a connection is refused too, so it is asked again.
    yield* Effect.sleep("100 millis")
    if ((yield* isHeld(path)) === false) yield* removeAside(path)
  } else if (processNamespace !== where.processNamespace) {
    yield* removeBehindFile(path)
  } else if (yield* isRunning(processId, started)) {
    yield* Effect.forkScoped(removeOnceEnded(path, processId, started))
  } else {
    yield* removeAside(path)
  }
}, (effect) => Effect.ignore(effect))

/**
 * Whether the directory at `path` holds its launcher's file (`launcherHold`),
 * which a launcher on Windows creates as it holds its directory and which a
 * launch's removal takes last (`removeTree`): what shows it a launch's there.
 * It is judged as the removal judges it, through handles
 * (`WindowsDirectory.marked`): only the entry of exactly that name counts,
 * not one of the same name but its case, and only a file, as its own handle
 * shows, not a folder or a link at its name, which no launcher creates.
 */
const holdsMarker = Effect.fn("UserDataDir.holdsMarker")(function*(path: string) {
  return yield* (yield* Calls).marked(path, launcherHold).pipe(Effect.orElseSucceed(() => false))
})

/** Whether `path` is this user's directory, not a link (`isOwnDirectory`); one that cannot be read, as one another launch has just removed, is not. */
const ownOrNot = (path: string) => isOwnDirectory(path).pipe(Effect.orElseSucceed(() => false))

/**
 * Removes `path`, on Windows, if it is a launch's directory that nothing
 * holds: a directory, not a link, that holds its launcher's file
 * (`launcherHold`) and can be renamed aside. The launcher creates that file
 * as it opens it, so a directory that holds it was held once; and Windows
 * refuses, with `EPERM`, to rename a directory that holds a file some process
 * keeps open, as its launcher keeps that one (`make`) and its browser keeps
 * its profile's while it runs, so a rename that succeeds shows that no
 * process held a file in it open at that moment, the launcher's hold
 * released and the profile's files closed, and moves the directory out of
 * reach of their paths. It does not show that the browser has ended: one
 * that has closed its profile's files but still runs lets it go too, and a
 * writer of its that finishes late could create the profile again at the
 * old path, without the file. So the directory is removed behind a
 * placeholder at its path (`removeBehindFile`), which a later launch removes
 * once a day old. A directory without the launcher's file is left however old:
 * one whose launcher has not yet created it, or one that is no launch's.
 */
const removeIfReleased = Effect.fn("UserDataDir.removeIfReleased")(function*(path: string) {
  if (!(yield* ownOrNot(path)) || !(yield* holdsMarker(path))) return
  yield* removeBehindFile(path)
}, (effect) => Effect.ignore(effect))

/**
 * Removes `path`, on Windows, if it is a placeholder a launch left at its
 * directory's path (`placeholderText`) a day or more ago (`placeholderLife`),
 * as its last write's time says. It is judged and removed through one handle,
 * opened through `node:ffi` with no sharing, so that no other process can
 * open, rename, replace or remove it while it is held, and removed through
 * that handle, Windows removing it as the handle closes: what is removed is
 * the file that was read, and nothing is ever moved. The open takes a file
 * only, not following a link or a junction at the name, so a folder fails it
 * and is left, as is a link, a file that holds anything else, an empty one
 * included, and one another process holds open, which a later sweep tries
 * again, as it does one whose removal failed.
 */
const removeIfOldPlaceholder = Effect.fn("UserDataDir.removeIfOldPlaceholder")(function*(path: string) {
  const now = yield* Clock.currentTimeMillis
  yield* (yield* Calls).expire(path, now, placeholderText, Duration.toMillis(placeholderLife))
}, (effect) => Effect.ignore(effect))

/**
 * Removes the directories in `directory` that `make` created and that outlived
 * the process that launched their browser, killed without removing them, by
 * SIGKILL, an out-of-memory kill or a power loss: their profiles, their
 * browsers' temporary files on Linux and macOS, the storage of the Sessions
 * they had open, their crash databases and their X servers' cookies. `Browser.launch` runs it first,
 * so an Engine that starts removes what a killed one left. It also removes the
 * directories moved aside to be removed, `xrio-removed-*`, which another
 * launcher may still be removing, since a launcher removes its own a moment
 * after moving it aside.
 *
 * On Linux and macOS, it removes this user's directories, never a link:
 *
 * - one whose launcher's socket refuses connections and whose record names
 *   this host. Its browser closes once its launcher has gone, which can take
 *   seconds when the disk is busy. The directory is removed however long
 *   that takes, and nothing waits for it: at once if the browser has ended,
 *   or never started; once it ends, by a fiber of the current scope, if it
 *   still runs in this PID namespace; and at once if it runs in another PID
 *   namespace, where it cannot be seen, leaving an empty file in its place,
 *   which stays, so that the browser's late writers can create nothing there.
 *   A container started again runs in a new PID namespace, so each directory
 *   its killed Engine left with a browser recorded leaves such a file.
 * - one renamed `xrio-removed-*` to be removed, by its launcher or by a
 *   launch, whose removal was cut short or failed.
 *
 * It leaves one whose launcher holds it, another Engine's included; one
 * without a socket, as made before launchers held their directories or when
 * the socket could not open; another host's; and one that cannot be
 * checked. A removal that fails is logged and finished by a later launch, as
 * is one whose browser was still running when the scope closed.
 *
 * Two limits. In this launch's own PID namespace, a directory is removed
 * once the main process of its browser has ended, while its other
 * processes may still be ending. Measured on Linux, with a Session that had
 * stored data, they wrote nothing after it, and a test checks that nothing
 * is back at the directory's path, or left where it was moved, once every
 * process in the browser's process group has ended. And hosts
 * that share the directory must have different names: a record is this
 * host's when its kernel's boot id or its host name is this one's.
 *
 * On Windows, where no record says who uses a directory, in this user's own
 * temporary folder (`launchFolder`), it removes directories, never a
 * link, that hold their launcher's file and that Windows lets it rename,
 * each behind a placeholder at its path (`placeholderText`): one whose launcher
 * still holds it, or in which any process, its browser among them, keeps a
 * file open, it leaves, and so it does one without that file, however old
 * (`removeIfReleased`). It also removes the placeholders launches left at
 * their directories' paths once a day old (`removeIfOldPlaceholder`). A launcher's browser seldom
 * outlives it there: Node puts a child it does not detach, as the spawner
 * does not detach the browser on Windows, in a job that Windows ends with
 * its parent. A directory moved aside, `xrio-removed-*`, it removes only
 * while it holds its launcher's file, which a launch's removal takes last
 * (`removeTree`).
 */
export const removeAbandoned = Effect.fn("UserDataDir.removeAbandoned")(function*(directory: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const names = yield* fileSystem.readDirectory(directory).pipe(Effect.orElseSucceed(() => []))
  for (const name of names) {
    const path = entryIn(directory, name)
    if (name.startsWith(removalPrefix)) {
      if ((yield* ownOrNot(path)) && (holdsDirectories || (yield* holdsMarker(path)))) yield* remove(path)
    } else if (name.startsWith(prefix)) {
      if (holdsDirectories) yield* removeIfAbandoned(path)
      else {
        yield* removeIfOldPlaceholder(path)
        yield* removeIfReleased(path)
      }
    }
  }
})

/**
 * Why a launch on Windows has no folder to make its directory in
 * (`launchFolder`), in words that name `LOCALAPPDATA`.
 */
class LaunchFolderRefused extends Schema.TaggedError<LaunchFolderRefused>()("LaunchFolderRefused", {
  reason: Schema.String
}) {}

/** What `GetDriveTypeW` answers for a root on a network drive, a letter mapped to a share among them. */
const DRIVE_REMOTE = 4

/**
 * Why the folder `folderNameOf` read as `named`, by its root, is on a
 * share, which a launch's folder may not be (`launchFolder`): a share's root,
 * `\\?\UNC\server\share\`, or a drive's, `\\?\C:\`, that Windows reads as a
 * network drive (`GetDriveTypeW`, asked of `C:\`), as a letter mapped to a
 * share; undefined for any other.
 */
const shareProblem = (
  kernel: Pick<Functions["kernel"], "GetDriveTypeW">,
  named: { readonly root: string; readonly read: string }
): string | undefined => {
  const root = named.root.slice("\\\\?\\".length)
  if (root.toUpperCase().startsWith("UNC\\")) return `${named.read} is on a share`
  return kernel.GetDriveTypeW(Buffer.from(`${root}\0`, "utf16le")) === DRIVE_REMOTE
    ? `${named.read} is on ${root}, which Windows reads as a network drive`
    : undefined
}

/**
 * The folder a launch makes its directory in (`make`), and so where it looks
 * for what earlier launches left (`removeAbandoned`): on Linux and macOS, the
 * system's temporary folder, where each directory's record and its socket
 * tell whose it is; on Windows, this user's own temporary folder,
 * `%LOCALAPPDATA%\Temp`, resolved through links and junctions, whatever
 * `TEMP` says. Windows makes that folder private to the user, the system and
 * the administrators, and what is made in it takes that list, so no other
 * account can write in a launch's directory, rename it or put an entry in its
 * place. A `TEMP` set elsewhere can be a folder other accounts may change, as
 * one made at a drive's root is, whose folders let every signed-in account
 * change what they hold.
 *
 * On Windows, `LOCALAPPDATA` is read as Windows reads it, by the contract's
 * rule for a folder (`folderNameOf`), and `Temp` is joined to the name that
 * rule gives, in the extended form, which Node opens as written. Refused,
 * with the reason, before anything is looked up: `LOCALAPPDATA` not set; a
 * path the rule refuses, as an empty or a relative one, which would be read
 * from the working folder, a server's name alone, a device, or a share of
 * pipes or mailslots, `IPC$` among them, through which opening a name
 * connects to whatever process serves it; and a path in the extended form
 * that Node would read otherwise than as written, as one with a `..` part,
 * since Node's file calls read such a path by its text, where Windows opens
 * it as written, so the two would reach different folders; and a path on a
 * share, by its name or as a network drive (`shareProblem`). Refused once
 * its `Temp` folder is resolved, before anything is looked up there: one that
 * leads, through a link, to a path the rule refuses or to a share. Refused
 * after the look: a path that names no folder with a `Temp` folder in it.
 * The folder must be on a local drive since a launch makes its Windows calls
 * about its directory, the walk, the moves aside and the creation, and its
 * sweep every judgment of a placeholder (`removeIfOldPlaceholder`), on the
 * driver's one worker
 * (`WindowsDirectoryCalls`), each a synchronous `node:ffi` call that holds
 * that worker while it runs: on a local drive, an open tried for each
 * `xrio-browser-*` entry, which a folder fails at once, and a short read of a
 * file a day old, where a share that stalls would hold the worker, and every
 * launch's calls waiting behind it, for as long as it stalls. These checks
 * themselves run where they are called: the drive's type read through
 * `node:ffi`, and the folder resolved and looked at through the file system.
 */
export const launchFolder = Effect.fn("UserDataDir.launchFolder")(function*() {
  if (holdsDirectories) return tmpdir()
  const localAppData = process.env["LOCALAPPDATA"]
  if (localAppData === undefined) return yield* new LaunchFolderRefused({ reason: "LOCALAPPDATA is not set" })
  const refused = (reason: string) => new LaunchFolderRefused({ reason: `LOCALAPPDATA, ${localAppData}: ${reason}` })
  const opens = win32.toNamespacedPath(localAppData)
  if (localAppData.startsWith("\\\\?\\") && opens !== localAppData && opens !== localAppData.replace(/[\\/]$/u, "")) {
    return yield* refused(
      `Node, which opens it, reads it as ${opens}, where Windows opens a path in the extended form as written, so `
        + "that the two would reach different folders: name it in the ordinary form, as C:\\folder"
    )
  }
  const kernel = yield* openFunctions().pipe(Effect.mapError((error) => refused(error.reason)))
  const folder = folderNameOf(localAppData, windowsReadingOf(kernel))
  if (folder._tag === "Refused") return yield* refused(folder.reason)
  const local = "a launch keeps its directory on a local drive, since its calls about it hold the driver's one worker, "
    + "and every launch's calls waiting behind it, while they run"
  const named = shareProblem(kernel, folder)
  if (named !== undefined) return yield* refused(`${named}, and ${local}`)
  const fileSystem = yield* FileSystem.FileSystem
  const own = yield* fileSystem.realPath(`${folder.name.replace(/\\+$/u, "")}\\Temp`).pipe(Effect.option)
  if (Option.isNone(own)) return yield* refused("it names no folder with a Temp folder in it")
  const reached = folderNameOf(own.value, windowsReadingOf(kernel))
  if (reached._tag === "Refused") return yield* refused(`its Temp folder leads to ${own.value}: ${reached.reason}`)
  const remote = shareProblem(kernel, reached)
  if (remote !== undefined) return yield* refused(`its Temp folder leads to ${own.value}: ${remote}, and ${local}`)
  const info = yield* fileSystem.stat(own.value).pipe(Effect.option)
  if (Option.isNone(info) || info.value.type !== "Directory") {
    return yield* refused("it names no folder with a Temp folder in it")
  }
  return own.value
})
