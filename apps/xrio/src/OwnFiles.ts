// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The small files `xrio` keeps for itself beside what it installs, a build
 * of Xrio Browser or the location database: read so that nothing another
 * account could put in their place holds up a command (`readOwn`), and the
 * lock that lets one command at a time put something in place
 * (`whileLocked`); and the scratch files a command writes there before it
 * puts them in place (`scratchName`, `writeSynced`).
 */
import { AccessList, SystemErrors, WindowsEntryCalls } from "@xrio-ai/engine/Settings"
import { Clock, Duration, Effect, FileSystem, Option, Schema } from "effect"
import { randomBytes } from "node:crypto"
import { constants } from "node:fs"
import { type FileHandle, open } from "node:fs/promises"
import { joinedAsWritten } from "./Folders.ts"
import { heldPath, type OwnLine, OwnLineSchema, ownLineText } from "./Output.ts"
import * as PathNaming from "./PathNaming.ts"

/**
 * One of these files cannot be read or made, or a lock cannot be had, and
 * why: `message`, as every reader takes it, and, where it names a file
 * `xrio` made, `line`, the same in parts, for `xrio`'s own output to write
 * the path as `heldPath` says.
 */
class OwnFileProblem extends Schema.TaggedError<OwnFileProblem>()("OwnFileProblem", {
  message: Schema.String,
  line: Schema.optional(OwnLineSchema)
}) {}

const problem = (message: string) => new OwnFileProblem({ message })

/** A problem whose words, `line`, name a file `xrio` made. */
const problemNaming = (line: OwnLine) => new OwnFileProblem({ message: ownLineText(line), line })

/** The most `readOwn` reads of a file: each one `xrio` writes beside what it installs is a few hundred bytes. */
const ownFileLimit = 64 * 1024

/** Why a call failed, in words. */
const reasonOf = (error: unknown) => error instanceof Error ? error.message : String(error)

/** One of `xrio`'s own small files as `readOwnFile` reads it. */
export interface OwnFile {
  /** Its text. */
  readonly text: string
  /**
   * On Windows, what the file is, its kind, names, owner and access list,
   * read from the very handle its text came from (`AccessList.readFile`), so
   * that a caller judges the list of the file whose text it uses; none
   * elsewhere, where the system's modes are judged by the file's folder.
   */
  readonly entry: AccessList.Read | undefined
}

/**
 * On Windows, `file` read through one handle on the entry at its name,
 * opened as itself, so that a link or a junction there is never followed:
 * its kind, names, owner, access list and bytes, up to one past
 * `ownFileLimit`, all come from that handle (`AccessList.readFile`). None
 * where nothing is there, as only "no such entry" says; a link or a
 * junction, anything but a regular file, or a file past the limit is
 * refused, with why. The read is made on a worker thread
 * (`WindowsEntryCalls.Calls`), so that a file system that stalls holds that
 * thread and not the one an Engine serves requests on, which reads the
 * browser directory's default file for each `GET /v1/engine` where it runs
 * on the default build.
 */
const readOnWindows = Effect.fn("OwnFiles.readOnWindows")(function*(file: string) {
  const calls = yield* WindowsEntryCalls.Calls
  const read = yield* calls.read(file, ownFileLimit).pipe(Effect.mapError((error) => problem(error.reason)))
  if (read === undefined) return Option.none<OwnFile>()
  if (read.reparsePoint) return yield* problem("it is a link")
  const { contents, ...entry } = read
  if (contents === undefined) return yield* problem("it is not a regular file")
  if (contents.byteLength > ownFileLimit) return yield* problem(`it is longer than ${ownFileLimit} bytes`)
  return Option.some<OwnFile>({ text: contents.toString("utf8"), entry })
})

/**
 * `file`, one of the small files `xrio` writes beside what it installs (a
 * default file, a build's record, the location database's record, a lock),
 * with its text, or none where there is none. It is opened without waiting
 * and not through a link, and read only once the open file shows it is a
 * regular one of `ownFileLimit` bytes at most, so that a named pipe, a
 * device, a link or a long file in its place, as another account could make
 * in a folder open to it, or its user by mistake, holds up no command: it is
 * refused, with why. On Windows, which has no `O_NOFOLLOW`, it is read
 * through one handle on the entry itself, which also gives what the file is
 * (`readOnWindows`). Every read of such a file goes through it. A system's
 * error is named, in the refusal and on the read's span, as `reason` names
 * it: by Node's own text, which names `file`, unless a caller whose spans
 * are exported asks for less.
 */
export const readOwnFile = Effect.fn("OwnFiles.readOwnFile")(function*(
  file: string,
  reason: (error: unknown) => string = reasonOf
) {
  if (process.platform === "win32") return yield* readOnWindows(file)
  const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0)
  const opened = yield* Effect.tryPromise({
    try: () =>
      open(file, flags).then(
        Option.some,
        (error: unknown) => SystemErrors.isMissing(error) ? Option.none() : Promise.reject(error)
      ),
    catch: (error) => problem(SystemErrors.codeOf(error) === "ELOOP" ? "it is a link" : reason(error))
  })
  if (Option.isNone(opened)) return Option.none<OwnFile>()
  const handle = opened.value
  return yield* Effect.gen(function*() {
    const info = yield* Effect.tryPromise({ try: () => handle.stat(), catch: (error) => problem(reason(error)) })
    if (!info.isFile()) return yield* problem("it is not a regular file")
    // One byte past the limit, so that a file grown since its size was read is refused too.
    const buffer = Buffer.alloc(ownFileLimit + 1)
    const { bytesRead } = yield* Effect.tryPromise({
      try: () => handle.read(buffer, 0, buffer.length, 0),
      catch: (error) => problem(reason(error))
    })
    if (info.size > ownFileLimit || bytesRead > ownFileLimit) {
      return yield* problem(`it is longer than ${ownFileLimit} bytes`)
    }
    return Option.some<OwnFile>({ text: buffer.subarray(0, bytesRead).toString("utf8"), entry: undefined })
  }).pipe(Effect.ensuring(Effect.ignore(Effect.tryPromise(() => handle.close()))))
})

/**
 * The text of `file`, as `readOwnFile` reads it, a system's error named as
 * `reason` names it, for a caller that judges nothing more of it.
 */
export const readOwn = Effect.fn("OwnFiles.readOwn")(function*(file: string, reason?: (error: unknown) => string) {
  return Option.map(yield* readOwnFile(file, reason), (own) => own.text)
})

/**
 * A name for a file or folder of one command's own, `.<what>-<token>`,
 * beside what it installs: its leading dot keeps it apart from a build's
 * folder and from the location database, which the Engine reads, and its
 * token from another command's.
 */
export const scratchName = (what: string) => `.${what}-${randomBytes(6).toString("hex")}`

/**
 * Writes `bytes` to the new file `handle` holds, syncs it to the disk, and
 * closes it. A file that cannot be closed fails it as a write does, since a
 * disk over a network may report a full quota only then, so that the caller
 * goes on as for any failed write; where the write or the sync failed first,
 * that failure is the one given, as the close's may only follow from it.
 * Through Node's own file handle: Effect's file system turns a failed close
 * into a defect, which no caller's handling of failures sees.
 */
const writeAndClose = (handle: FileHandle, bytes: Uint8Array): Promise<void> =>
  handle.writeFile(bytes).then(() => handle.sync()).then(
    () => handle.close(),
    (error: unknown) => handle.close().then(() => Promise.reject(error), () => Promise.reject(error))
  )

/**
 * Writes `bytes` to `file`, a new file only this user can read, synced to the
 * disk and closed before it returns (`writeAndClose`). A step a stop does not
 * cut: a stop waits until the file is made, written and closed, or has
 * failed, so that a caller that removes its scratch files whatever ends it
 * finds this one there to remove, never one made after. The largest such
 * file is the location database, 125,263,009 bytes for DB-IP Lite City of
 * December 2026: a write and sync of that many bytes took 158 to 175 ms in
 * three runs on a Linux server's ext4 disk, about how long a stop then waits.
 * Its failure, given and recorded on its span, names `file`, and the
 * system's error, as `naming` names them.
 */
export const writeSynced = Effect.fn("OwnFiles.writeSynced")(function*(
  file: string,
  bytes: Uint8Array,
  naming: PathNaming.PathNaming = PathNaming.asWritten
) {
  yield* Effect.uninterruptible(Effect.tryPromise({
    try: async () => writeAndClose(await open(file, "wx", 0o600), bytes),
    catch: (error) =>
      problemNaming([
        // Held only where the path is written as given: a cleaned naming cuts it as the Engine's logs need.
        naming === PathNaming.asWritten ? heldPath(file) : naming.path(file),
        ` could not be written: ${naming.error(error, reasonOf(error))}`
      ])
  }))
})

/**
 * Where a process id in a lock can be looked for (`isRunning`): on Linux,
 * this kernel's boot, as `/proc/sys/kernel/random/boot_id` gives it, and
 * this process's PID namespace, as `/proc/self/ns/pid` names it. Two
 * machines never share a boot's id, nor two containers whose processes
 * cannot see each other a namespace, whatever their hosts' names, which two
 * machines may share. None where that cannot be told, as off Linux: a lock
 * is then never taken over, and the user is told what to remove.
 */
export const lockPlace: Effect.Effect<Option.Option<string>, never, FileSystem.FileSystem> = Effect.gen(function*() {
  const fileSystem = yield* FileSystem.FileSystem
  if (process.platform !== "linux") return Option.none()
  const boot = yield* fileSystem.readFileString("/proc/sys/kernel/random/boot_id").pipe(Effect.option)
  const namespace = yield* fileSystem.readLink("/proc/self/ns/pid").pipe(Effect.option)
  return Option.isSome(boot) && boot.value.trim() !== "" && Option.isSome(namespace) && namespace.value !== ""
    ? Option.some(`${boot.value.trim()} ${namespace.value}`)
    : Option.none()
}).pipe(Effect.withSpan("OwnFiles.lockPlace"))

/** Whether the process `pid` runs, as far as this user can tell. */
const isRunning = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM"
  }
}

/**
 * Makes `file` holding `text` where no file is, or gives false where one
 * is: the step each lock is taken by. A file it made whose text could not
 * all be written, synced and closed (`writeAndClose`), as on a full disk, it
 * removes before it fails, since only a file that holds its marker whole is
 * one its holder lets go of.
 */
const made = Effect.fn("OwnFiles.made")(function*(file: string, text: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const opened = yield* Effect.tryPromise({
    try: () =>
      open(file, "wx", 0o600).then(
        Option.some,
        (error: unknown) => SystemErrors.isThereAlready(error) ? Option.none() : Promise.reject(error)
      ),
    catch: (error) => problemNaming([heldPath(file), ` could not be made: ${reasonOf(error)}`])
  })
  if (Option.isNone(opened)) return false
  // Made by this holder, so removed where its marker is not all written, or its close fails.
  yield* Effect.tryPromise({
    try: () => writeAndClose(opened.value, new TextEncoder().encode(text)),
    catch: (error) => problemNaming([heldPath(file), ` could not be made: ${reasonOf(error)}`])
  }).pipe(Effect.onError(() => Effect.ignore(fileSystem.remove(file, { force: true }))))
  return true
})

/**
 * Why `busy`, a holder of the lock `lock` in `directory`, kept it past the
 * wait, with the advice: the lock and its `takeover` file as paths `xrio`
 * holds ({@link heldPath}), on `platform`, this process's by default; and
 * the folder, which a setting can name, a text of its own, so that its
 * cleaning keeps the advice and the lock's paths after it.
 */
export const busyLine = (
  busy: string,
  directory: string,
  lock: string,
  takeover: string,
  platform: NodeJS.Platform = process.platform
): OwnLine => [
  `${busy} in `,
  directory,
  ": wait for it, or remove ",
  heldPath(lock, platform),
  " and ",
  heldPath(takeover, platform),
  " if none is"
]

/**
 * Runs `publish` while this holder alone holds the lock `name` in
 * `directory`: a file made only where none is, that holds this holder's own
 * marker, the process's id, where it can be looked for (`lockPlace`) and a
 * token of its own, so that two holders in one process never take each
 * other's lock for theirs. Another holder's lock is waited for, for `wait`
 * at most, on Effect's `Clock`, and then refused, saying `busy`, what the
 * other holder is doing, and which files to remove if none is. One written
 * where this holder's process ids are looked for, whose process id names no
 * process, is taken over; never one written under another boot or PID
 * namespace, as by another machine or in a container with a PID namespace
 * of its own, nor any where that cannot be told; and only while this holder
 * holds `<name>.takeover`, made the same way, and only if the lock still
 * holds what it held: so two holders that find one ended lock cannot both
 * take it over, as one could otherwise remove the lock the other had just
 * taken. A takeover file left by a holder that was killed is waited out like
 * a lock, with the advice to remove it.
 *
 * Each lock file's making, and the whole of a takeover, are steps a stop
 * does not cut in two, so that what a stop leaves is a file this holder
 * holds or none. Whatever ends it, a stop among them, this holder then tries
 * to remove each of the two files that holds its marker, so that a holder
 * stopped while it waits, takes a lock over, or publishes leaves no file of
 * its own to block the next, as far as the system lets it: a removal the
 * system refuses leaves the file. A lock left so blocks the next holder
 * until it is taken over or the user removes it, and a takeover file blocks
 * a takeover until the user removes it. Anything `publish` must undo, it
 * tries to undo before then, as far as the system lets it.
 */
export const whileLocked = <A, E, R>(
  directory: string,
  name: string,
  wait: Duration.Duration,
  busy: string,
  publish: Effect.Effect<A, E, R>
) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const lock = joinedAsWritten(directory, name)
    const takeover = joinedAsWritten(directory, `${name}.takeover`)
    // The process's id first, which tells whether its holder still runs, and where it can be looked for, since
    // only there can that be told: a folder may be shared with another machine, or with a container of a PID
    // namespace of its own.
    const place = yield* lockPlace
    const mine = `${process.pid}\n${Option.getOrElse(place, () => "")}\n${randomBytes(8).toString("hex")}\n`
    const holderOf = (file: string) =>
      readOwn(file).pipe(
        Effect.map(Option.map((text) => {
          const [pid = "", by = ""] = text.split("\n")
          return { text, pid: Number.parseInt(pid, 10), lookedUpHere: Option.isSome(place) && by === place.value }
        })),
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined)
      )
    /**
     * Takes over `held`, an ended holder's lock, as one step a stop does not
     * cut, or gives false where another holder takes it over. A lock that
     * cannot be removed ends this holder's wait, rather than being tried at
     * once again past it.
     */
    const takeOver = Effect.fn("OwnFiles.takeOver")(function*(held: string) {
      if (!(yield* made(takeover, mine))) return false
      // Read again while no other holder can take the lock over.
      const removed = (yield* holderOf(lock))?.text === held
        ? yield* Effect.exit(fileSystem.remove(lock, { force: true }))
        : undefined
      yield* fileSystem.remove(takeover, { force: true }).pipe(Effect.ignore)
      if (removed !== undefined && removed._tag === "Failure") {
        return yield* problemNaming([heldPath(lock), ", an ended holder's lock, cannot be removed: remove it"])
      }
      return true
    }, Effect.uninterruptible)
    // Each file this holder made, by what it holds, whatever ends it.
    const letGo = Effect.forEach(
      [takeover, lock],
      (file) =>
        readOwn(file).pipe(
          Effect.flatMap((held) => Option.isSome(held) && held.value === mine ? fileSystem.remove(file) : Effect.void),
          Effect.ignore
        ),
      { discard: true }
    )
    return yield* Effect.ensuring(
      Effect.gen(function*() {
        const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(wait)
        while (!(yield* Effect.uninterruptible(made(lock, mine)))) {
          const holder = yield* holderOf(lock)
          if (
            holder !== undefined && holder.lookedUpHere && Number.isSafeInteger(holder.pid) && !isRunning(holder.pid) &&
            (yield* takeOver(holder.text))
          ) {
            continue
          }
          if ((yield* Clock.currentTimeMillis) >= deadline) {
            return yield* problemNaming(busyLine(busy, directory, lock, takeover))
          }
          yield* Effect.sleep(Duration.millis(100))
        }
        return yield* publish
      }),
      letGo
    )
  }).pipe(Effect.withSpan("OwnFiles.whileLocked"))
