// SPDX-License-Identifier: AGPL-3.0-only
import { Duration, Effect, FileSystem, Option, Schedule, Schema } from "effect"
import { connect, createServer, type Server } from "node:net"
import { hostname } from "node:os"
import { basename, dirname, join } from "node:path"

/** How the temporary user data directories that `make` creates are named. */
const prefix = "xrio-browser-"

/**
 * How a directory is renamed before it is removed, by the launcher that made
 * it or by a launch that judged it abandoned: should the removal be cut
 * short, the next scan removes what is left without judging it again. A
 * writer that holds a file open writes into the renamed tree, and one that
 * opens a file by path fails while nothing is under the old path. Only a
 * writer that creates the directories of the file it writes can put them
 * back, and once it has, others' files can follow it there.
 */
const removalPrefix = "xrio-removed-"

/** Where a user data directory goes before it is removed (`removalPrefix`). */
const asideOf = (userDataDir: string) =>
  join(dirname(userDataDir), `${removalPrefix}${basename(userDataDir).slice(prefix.length)}`)

/** The socket the launcher listens on while it holds the directory. */
const launcherSocket = "xrio-launcher"

/** The file that names the host and, once started, the browser using the directory. */
const recordFile = "xrio-browser.json"

/**
 * Whether a launch holds its directory, which needs Unix sockets on a path:
 * on Windows, Node's local sockets are named pipes, outside the directory.
 */
const holdsDirectories = process.platform !== "win32"

/**
 * How long a browser whose launcher has ended gets to end before its
 * directory is left for a later launch. Chrome ended 68 to 79 ms after its
 * launcher was killed, when measured with one BrowserContext open.
 */
const browserExitTimeout = Duration.seconds(5)

/**
 * Who uses a user data directory: the host, by its name and, on Linux, its
 * kernel's boot id, the same in every container on it; and, once started,
 * the browser, by its process id and, on Linux, when it started, in clock
 * ticks since the kernel booted.
 */
const DirectoryRecord = Schema.fromJsonString(Schema.Struct({
  host: Schema.String,
  boot: Schema.optional(Schema.String),
  processId: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  started: Schema.optional(Schema.String)
}))

/** This host, as a record names it. */
const thisHost = Effect.fn("UserDataDir.thisHost")(function*() {
  const boot = yield* (yield* FileSystem.FileSystem).readFileString("/proc/sys/kernel/random/boot_id").pipe(
    Effect.map((text) => text.trim()),
    Effect.option
  )
  return { host: hostname(), ...Option.match(boot, { onNone: () => ({}), onSome: (id) => ({ boot: id }) }) }
})

/**
 * Reads a line of `/proc/<id>/stat` or `/proc/<id>/task/<id>/stat`: whether
 * the thread has ended, as a zombie or dead, and when it started. The
 * fields follow the command's name, in parentheses, which may itself hold
 * spaces and parentheses.
 */
export const parseStat = (text: string): { readonly ended: boolean; readonly started: string } => {
  const fields = text.slice(text.lastIndexOf(")") + 2).split(" ")
  return { ended: ["Z", "X"].includes(fields[0] ?? ""), started: fields[19] ?? "" }
}

/** A thread's `parseStat`, from `/proc/<path>/stat` on Linux; none elsewhere. */
const threadStatus = Effect.fn("UserDataDir.threadStatus")(function*(path: string) {
  const stat = yield* (yield* FileSystem.FileSystem).readFileString(`/proc/${path}/stat`).pipe(Effect.option)
  return Option.map(stat, parseStat)
})

/**
 * Whether a process runs on this host, in this process's PID namespace: one
 * that exists, another user's included. On Linux, a process has ended once
 * all its threads have: its first thread shows as a zombie from when it
 * ends, while the others may still be running, with the process's files
 * open, and the process stays a zombie until its parent collects it, which
 * some parents never do. With `started`, it runs only if it started then,
 * so that an ended process's id given to another does not count; without
 * it, or off Linux, a reused id counts as running.
 */
export const isRunning = Effect.fn("UserDataDir.isRunning")(function*(processId: number, started?: string) {
  const status = yield* threadStatus(`${processId}`)
  if (Option.isSome(status)) {
    if (started !== undefined && status.value.started !== started) return false
    if (!status.value.ended) return true
    const threads = yield* (yield* FileSystem.FileSystem).readDirectory(`/proc/${processId}/task`).pipe(
      Effect.orElseSucceed(() => [])
    )
    for (const thread of threads) {
      const threadState = yield* threadStatus(`${processId}/task/${thread}`)
      if (Option.isSome(threadState) && !threadState.value.ended) return true
    }
    return false
  }
  return yield* Effect.try({
    try: () => process.kill(processId, 0),
    // ESRCH: no such process. EPERM: another user's.
    catch: (error) => error instanceof Error && "code" in error && error.code === "ESRCH"
  }).pipe(Effect.match({ onSuccess: () => true, onFailure: (absent) => !absent }))
})

/** Writes a directory's record in one step, so that no reader finds it half written. */
const writeRecord = Effect.fn("UserDataDir.writeRecord")(function*(
  userDataDir: string,
  record: typeof DirectoryRecord.Type
) {
  const fileSystem = yield* FileSystem.FileSystem
  yield* fileSystem.writeFileString(
    `${userDataDir}/${recordFile}.new`,
    yield* Schema.encodeEffect(DirectoryRecord)(record)
  )
  yield* fileSystem.rename(`${userDataDir}/${recordFile}.new`, `${userDataDir}/${recordFile}`)
})

/**
 * Moves the user data directory `make` created aside (`asideOf`), and says
 * whether it did. It cannot when something already holds that name, such
 * as another user's entry in a shared temporary directory, which is left
 * as it is.
 */
const moveAside = Effect.fn("UserDataDir.moveAside")(function*(userDataDir: string) {
  return yield* (yield* FileSystem.FileSystem).rename(userDataDir, asideOf(userDataDir)).pipe(
    Effect.as(true),
    Effect.catch((error) =>
      Effect.logWarning("Could not move the browser's user data directory aside, so it is removed in place").pipe(
        Effect.annotateLogs({ directory: userDataDir, reason: error.message }),
        Effect.as(false)
      )
    )
  )
})

/**
 * Removes the user data directory `make` created, from where `movedAside`
 * put it, or in place if it could not be moved. A removal that fails is
 * logged; on Linux and macOS, a later launch removes a directory moved aside.
 */
const removeOwn = Effect.fn("UserDataDir.removeOwn")(function*(
  userDataDir: string,
  movedAside: Effect.Effect<boolean, never, FileSystem.FileSystem>
) {
  const path = (yield* movedAside) ? asideOf(userDataDir) : userDataDir
  yield* (yield* FileSystem.FileSystem).remove(path, { recursive: true, force: true }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not remove the browser's user data directory").pipe(
        Effect.annotateLogs({ directory: path, reason: error.message })
      )
    )
  )
})

/**
 * Creates a temporary user data directory in `directory` and holds it until
 * the scope closes, which removes it. It records this host, then holds the
 * directory with a Unix socket in it, which this process listens on. Once
 * it listens, a refused connection means every thread of this process has
 * ended, in whatever PID namespace it ran, which a process id cannot tell.
 * On Linux and macOS only: on Windows, Node's local sockets are named pipes,
 * outside the directory, so it is neither recorded nor held there, and a
 * later launch leaves it. Should the socket not open, for example because
 * the directory's path is too long for one, the directory is still made,
 * with a warning: a later launch will not remove it if this process is
 * killed.
 *
 * Closing the scope moves the directory aside, as `xrio-removed-*`, while
 * the socket still listens, then closes the socket and removes the
 * directory. Closing the socket removes its file, so a directory still in
 * place would have no socket, and a later launch would leave it; moved
 * aside, a later launch removes it, should this process be killed before
 * the removal ends or the removal fail. A directory that cannot be moved is
 * removed in place, with a warning.
 */
export const make = Effect.fn("UserDataDir.make")(function*(directory: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const { movedAside, userDataDir } = yield* Effect.acquireRelease(
    Effect.gen(function*() {
      const created = yield* fileSystem.makeTempDirectory({ directory, prefix })
      // Moved once, by whichever release comes first: the socket's, or the directory's own.
      return { userDataDir: created, movedAside: yield* Effect.cached(moveAside(created)) }
    }),
    (made) => removeOwn(made.userDataDir, made.movedAside)
  )
  if (!holdsDirectories) return userDataDir
  yield* writeRecord(userDataDir, yield* thisHost())
  yield* Effect.acquireRelease(
    Effect.callback<Server, Error>((resume) => {
      // Nothing is read from a connection: that it connects is the answer.
      const server = createServer((socket) => socket.destroy())
      server.once("error", (error) => resume(Effect.fail(error)))
      server.listen(`${userDataDir}/${launcherSocket}`, () => resume(Effect.succeed(server.unref())))
    }),
    (server) =>
      Effect.andThen(movedAside, Effect.callback<void>((resume) => void server.close(() => resume(Effect.void))))
  ).pipe(
    Effect.catch((error) =>
      Effect.logWarning("A later launch cannot remove this user data directory if this process is killed").pipe(
        Effect.annotateLogs({ directory: userDataDir, reason: error.message })
      )
    )
  )
  return userDataDir
})

/**
 * Records the browser using a user data directory, which can outlive the
 * process that launched it: a later launch in the same PID namespace waits
 * for it if that process has ended. Since process ids are reused, on Linux
 * the record also says when the browser started. Written right after the
 * browser starts, so before it answers and any Session can store anything
 * there. Not on Windows, where `make` holds no directory.
 */
export const recordBrowser = Effect.fn("UserDataDir.recordBrowser")(function*(
  userDataDir: string,
  processId: number
) {
  if (!holdsDirectories) return
  const started = Option.getOrUndefined(Option.map(yield* threadStatus(`${processId}`), (status) => status.started))
  yield* writeRecord(userDataDir, { ...yield* thisHost(), processId, ...(started === undefined ? {} : { started }) })
})

/**
 * Whether the launcher that made a directory still holds it: true when its
 * socket answers, false when it refuses, as after the launcher has ended,
 * and undefined when it cannot be told: no socket, as in a directory made
 * before launchers held theirs, or another failure.
 */
const isHeld = Effect.fn("UserDataDir.isHeld")((userDataDir: string) =>
  Effect.callback<boolean | undefined>((resume) => {
    const socket = connect({ path: `${userDataDir}/${launcherSocket}` })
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

/**
 * Whether `path` is a user data directory that outlived its launcher: this
 * user's directory, on this host, whose launcher has ended and whose browser
 * has ended too, or does within `browserExitTimeout`, or runs in another PID
 * namespace, where it cannot be seen. A record without a browser means its
 * launcher ended before the browser started, or as it did, so before any
 * Session could store anything there. Anything that cannot be checked keeps
 * the directory.
 */
const isAbandoned = Effect.fn("UserDataDir.isAbandoned")(function*(path: string) {
  if (!(yield* isOwnDirectory(path)) || (yield* isHeld(path)) !== false) return false
  const fileSystem = yield* FileSystem.FileSystem
  const { boot, host, processId, started } = yield* Schema.decodeUnknownEffect(DirectoryRecord)(
    yield* fileSystem.readFileString(`${path}/${recordFile}`)
  )
  // Process ids on another host mean nothing here, and its socket refuses
  // connections from here. Containers on one kernel share its boot id under
  // other names, and a host booted again keeps its name.
  const here = yield* thisHost()
  if (!(boot !== undefined && boot === here.boot) && host !== here.host) return false
  // Its launcher ended before its browser started, or is starting: between
  // creating the socket's file and listening on it, a connection is
  // refused too, so it is asked again.
  if (processId === undefined) {
    yield* Effect.sleep("100 millis")
    return (yield* isHeld(path)) === false
  }
  return yield* isRunning(processId, started).pipe(
    Effect.repeat({ schedule: Schedule.spaced("100 millis"), until: (running) => !running }),
    Effect.map((running) => !running),
    Effect.timeoutOrElse({ duration: browserExitTimeout, orElse: () => Effect.succeed(false) })
  )
}, Effect.orElseSucceed(() => false))

/** Removes a directory, logging how it went. */
const remove = Effect.fn("UserDataDir.remove")(function*(path: string) {
  // Forced, since another Engine starting, or its own launcher, may be removing it too.
  yield* (yield* FileSystem.FileSystem).remove(path, { recursive: true, force: true }).pipe(
    Effect.andThen(Effect.logInfo("Removed the user data directory of a browser that has ended")),
    Effect.catch((error) =>
      Effect.logWarning("Could not remove the user data directory of a browser that has ended").pipe(
        Effect.annotateLogs("reason", error.message)
      )
    ),
    Effect.annotateLogs("directory", path)
  )
})

/**
 * Removes the user data directories in `directory` that `make` created and
 * that outlived the process that launched their browser, killed without
 * removing them, by SIGKILL, an out-of-memory kill or a power loss: their
 * profiles, the storage of the Sessions they had open and their crash
 * dumps. `Browser.launch` runs it first, so an Engine that starts removes
 * what a killed one left. It also removes the directories moved aside to be
 * removed, `xrio-removed-*`, which another launcher may still be removing,
 * since a launcher removes its own a moment after moving it aside. On Linux
 * and macOS only, where `make` holds its directories.
 *
 * It removes this user's directories, never a link:
 *
 * - one whose launcher's socket refuses connections, whose record names
 *   this host, and whose browser has ended, waiting up to five seconds for
 *   one still closing, or has none;
 * - one renamed `xrio-removed-*` to be removed, by its launcher or by a
 *   launch, whose removal was cut short or failed.
 *
 * It leaves one whose launcher holds it, another Engine's included; one
 * whose browser still runs after that wait; one without a socket, as made
 * before launchers held their directories or when the socket could not
 * open; another host's; and one that cannot be checked. A removal that fails
 * is logged and finished by a later launch.
 *
 * Two limits. A browser in another PID namespace, as in another container
 * on this kernel, cannot be seen from here and counts as ended: its
 * directory is removed once its launcher has ended, and should the browser
 * still be closing, a writer that creates the directories of the file it
 * writes can put part of the directory back under the old path, some of a
 * Session's data included, without a socket, where no launch removes it. In
 * this launch's own PID namespace, a scan waits for the main process of the
 * browser a record names, and measured on Linux, with the launcher killed
 * alone and a Session that had stored data, the browser's other processes
 * wrote nothing after it ended. And hosts that share the directory must
 * have different names: a record is this host's when its kernel's boot id
 * or its host name is this one's.
 */
export const removeAbandoned = Effect.fn("UserDataDir.removeAbandoned")(function*(directory: string) {
  if (!holdsDirectories) return
  const fileSystem = yield* FileSystem.FileSystem
  const names = yield* fileSystem.readDirectory(directory).pipe(Effect.orElseSucceed(() => []))
  for (const name of names) {
    const path = `${directory}/${name}`
    if (name.startsWith(removalPrefix)) {
      if (yield* isOwnDirectory(path).pipe(Effect.orElseSucceed(() => false))) yield* remove(path)
    } else if (name.startsWith(prefix) && (yield* isAbandoned(path))) {
      const removing = asideOf(path)
      // Another Engine starting may have taken it first.
      if (yield* fileSystem.rename(path, removing).pipe(Effect.as(true), Effect.orElseSucceed(() => false))) {
        yield* remove(removing)
      }
    }
  }
})
