// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The builds of Xrio Browser that `xrio browser install` and
 * `xrio browser update` install, in the browser directory: each in a folder
 * of its version, or of its own beside one of that version already there,
 * with a record of what was installed there (`recordName`), and for each
 * platform and each name of the builds a release runs
 * (`ReleaseList.runsName`) a file, such as
 * `current-linux-x64-156.0.8078.80.json`, which names the one the releases
 * of that name run there when no setting names a browser (`currentName`). So
 * releases that run other builds, or run on another platform, as two Macs of
 * other processors sharing one home folder, share the folder without
 * changing each other's default.
 */
import { Browser } from "@xrio-dev/driver"
import { ReleaseList, SessionPool, Storage } from "@xrio-dev/engine"
import { Clock, Duration, Effect, FileSystem, Option, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { createHash, randomBytes } from "node:crypto"
import { constants, createWriteStream } from "node:fs"
import { open, realpath } from "node:fs/promises"
import type { IncomingMessage } from "node:http"
import { sep } from "node:path"
import { pipeline } from "node:stream/promises"
import { joinedAsWritten } from "./Folders.ts"

/** A build cannot be found, read, downloaded, verified or installed, and why. */
class BrowserBuildProblem extends Schema.TaggedError<BrowserBuildProblem>()("BrowserBuildProblem", {
  message: Schema.String
}) {}

const problem = (message: string) => new BrowserBuildProblem({ message })

/**
 * Whether `name` may be a build's folder in the browser directory: one part
 * of a path, held to the rule for each part of an executable's
 * (`ReleaseList.executableProblem`), so that the default file can name it.
 */
const isFolderName = (name: string) => !name.includes("/") && ReleaseList.executableProblem(name) === undefined

/**
 * The build `xrio` runs by default: its version; its build's identifier and
 * its archive's SHA-256, which a default file written before they were
 * recorded lacks; the folder it is in, a name in the browser directory
 * (`isFolderName`), which is its version unless a build of that version was
 * there already; and its executable, within that folder.
 */
const Current = Schema.Struct({
  version: ReleaseList.BuildVersion,
  build: Schema.optionalKey(ReleaseList.BuildIdentifier),
  sha256: Schema.optionalKey(ReleaseList.Sha256),
  folder: Schema.optionalKey(
    Schema.String.check(
      Schema.makeFilter((name: string) =>
        isFolderName(name) ? undefined : "Expected the name of a folder in the browser directory"
      )
    )
  ),
  executable: ReleaseList.Executable
})

const decodeCurrent = Schema.decodeUnknownEffect(Schema.fromJsonString(Current))

/**
 * The file each install writes in its build's folder, before the folder
 * takes its place, which says what was installed there (`FolderRecord`), so
 * that a build of the folders can be made the default again without being
 * downloaded (`findInstalled`). A name no build's own file takes, beside
 * Chromium's, at the folder's top.
 */
const recordName = ".xrio-installed.json"

/** What an install put in a build's folder: its version and identifier, its archive's SHA-256, and its executable. */
const FolderRecord = Schema.Struct({
  version: ReleaseList.BuildVersion,
  build: ReleaseList.BuildIdentifier,
  sha256: ReleaseList.Sha256,
  executable: ReleaseList.Executable
})
type FolderRecord = typeof FolderRecord.Type

const decodeRecord = Schema.decodeUnknownOption(Schema.fromJsonString(FolderRecord))

/**
 * The name of the file in the browser directory that names the build `xrio`
 * runs by default on `platform`, this one's (`ReleaseList.thisPlatform`) by
 * default, for the releases that run the builds `runnable` says
 * (`ReleaseList.runsName`): one for each, so that an update by one release
 * never changes the default of another, which may run other builds, or of
 * one on another platform, whose download is another build. None for a
 * release made for no version that can be told, which runs no build.
 */
export const currentName = (
  runnable: ReleaseList.Runnable,
  platform: string = ReleaseList.thisPlatform()
): string | undefined => {
  const name = ReleaseList.runsName(runnable)
  return name === undefined ? undefined : `current-${platform}-${name}.json`
}

/** The browser directory `directory`, as the system resolves it, if it exists, refused unless it is this user's own. */
const ownFolder = (directory: string) =>
  Storage.findOwnFolder(directory).pipe(
    Effect.mapError((error) => problem(`The browser directory ${error.path} cannot be used: ${error.reason}`))
  )

/**
 * `path` as the system resolves it, when it lies inside `folder`, itself
 * resolved: a path whose links lead elsewhere is refused, so that a build
 * runs no program outside its folder. `missing` gives the words for a path
 * that cannot be resolved at all, missing or not, as through a loop of links
 * or a folder this user may not search.
 */
const insideFolder = (path: string, folder: string, missing: string) =>
  Effect.tryPromise({
    try: () => realpath(path),
    catch: () => problem(missing)
  }).pipe(
    Effect.flatMap((resolved) =>
      resolved.startsWith(`${folder}${sep}`)
        ? Effect.succeed(resolved)
        : Effect.fail(problem("its executable leads outside its folder"))
    )
  )

/**
 * What tells one installed build from another: its version, its build's
 * identifier and its archive's SHA-256, the last two unknown where a default
 * file written before they were recorded lacks them, or its folder's record
 * says another build (`current`).
 */
export interface Installed {
  readonly version: string
  readonly build: string | undefined
  readonly sha256: string | undefined
}

/**
 * Whether `folder` is this user's alone: a folder this user owns, where the
 * system gives owners, that no other user may enter, as an install makes
 * each build's. Its permissions are read now: while they hold, no other
 * account can put or change anything in it, so a build there is trusted as
 * this user left it. What was done to it while they did not hold, as when
 * its user opened it to others and closed it again, is not known.
 */
const isOwnPrivateFolder = Effect.fn("BrowserBuilds.isOwnPrivateFolder")(function*(folder: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const info = yield* Effect.option(fileSystem.stat(folder))
  if (Option.isNone(info) || info.value.type !== "Directory" || (info.value.mode & 0o077) !== 0) return false
  const user = process.geteuid?.()
  return user === undefined || Option.isNone(info.value.uid) || info.value.uid.value === user
})

/**
 * `executable`'s path in the build folder `folder`, as the system resolves
 * it, where it is a file inside the folder this user may run, as an install
 * checks it, or why not.
 */
const runnableIn = Effect.fn("BrowserBuilds.runnableIn")(function*(folder: string, executable: string) {
  const path = yield* insideFolder(joinedAsWritten(folder, executable), folder, "its executable is missing")
  yield* runnableFile(path, "its executable is not a file")
  return path
})

/** The most `readOwn` reads of a file: each one `xrio` writes in the browser directory is a few hundred bytes. */
const ownFileLimit = 64 * 1024

/** The error code Node gives a failed call, if any, such as `ENOENT`. */
const codeOf = (error: unknown) =>
  error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined

/** Why a call failed, in words. */
const reasonOf = (error: unknown) => error instanceof Error ? error.message : String(error)

/**
 * The text of `file`, one of the files `xrio` writes in the browser
 * directory (a default file, a build's record, a lock), or none where
 * there is none. It is opened without waiting and not through a link, and
 * read only once the open file shows it is a regular one of
 * `ownFileLimit` bytes at most, so that a named pipe, a device, a link or a
 * long file in its place, as another account could make in a folder open to
 * it, or its user by mistake, holds up no command: it is refused, with why.
 * Every read of a file in the browser directory goes through it.
 */
const readOwn = Effect.fn("BrowserBuilds.readOwn")(function*(file: string) {
  // Undefined where the system has no such flag, as on Windows, which has neither.
  const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0)
  const opened = yield* Effect.tryPromise({
    try: () =>
      open(file, flags).then(
        Option.some,
        (error: unknown) => codeOf(error) === "ENOENT" ? Option.none() : Promise.reject(error)
      ),
    catch: (error) => problem(codeOf(error) === "ELOOP" ? "it is a link" : reasonOf(error))
  })
  if (Option.isNone(opened)) return Option.none<string>()
  const handle = opened.value
  return yield* Effect.gen(function*() {
    const info = yield* Effect.tryPromise({ try: () => handle.stat(), catch: (error) => problem(reasonOf(error)) })
    if (!info.isFile()) return yield* problem("it is not a regular file")
    // One byte past the limit, so that a file grown since its size was read is refused too.
    const buffer = Buffer.alloc(ownFileLimit + 1)
    const { bytesRead } = yield* Effect.tryPromise({
      try: () => handle.read(buffer, 0, buffer.length, 0),
      catch: (error) => problem(reasonOf(error))
    })
    if (info.size > ownFileLimit || bytesRead > ownFileLimit) {
      return yield* problem(`it is longer than ${ownFileLimit} bytes`)
    }
    return Option.some(buffer.subarray(0, bytesRead).toString("utf8"))
  }).pipe(Effect.ensuring(Effect.ignore(Effect.tryPromise(() => handle.close()))))
})

/** The record an install wrote in the build folder `folder` (`recordName`), where it can be read (`readOwn`). */
const readRecord = Effect.fn("BrowserBuilds.readRecord")(function*(folder: string) {
  const text = yield* Effect.option(readOwn(joinedAsWritten(folder, recordName)))
  return Option.flatMap(Option.flatten(text), decodeRecord)
})

/**
 * The build installed in `directory` that this release, which runs the
 * builds `runnable` says, runs by default on `platform` (`currentName`),
 * this one by default, if any: what tells it apart (`Installed`), its
 * executable's path, as the system resolves it, and whether its folder is
 * this user's alone (`isOwnPrivateFolder`). Its build's identifier and its
 * archive's SHA-256 are known only where its folder's record says the same
 * build as the default file, so that a default file naming one build and
 * the folder of another is never taken for either. None when the folder is
 * missing or names no build for this release. Refused when the folder is
 * not this user's own, or when what it names cannot be used, with what to
 * do.
 */
export const current = Effect.fn("BrowserBuilds.current")(function*(
  directory: string,
  runnable: ReleaseList.Runnable,
  platform: string = ReleaseList.thisPlatform()
) {
  const name = currentName(runnable, platform)
  if (name === undefined) return Option.none()
  const folder = yield* ownFolder(directory)
  if (Option.isNone(folder)) return Option.none()
  const file = joinedAsWritten(folder.value, name)
  const repair = "remove it, or name the browser xrio runs with --browser, XRIO_BROWSER_PATH or browser in xrio.yaml"
  const text = yield* readOwn(file).pipe(
    Effect.mapError((error) => problem(`${file} cannot be read: ${error.message}; ${repair}`))
  )
  if (Option.isNone(text)) return Option.none()
  const found = yield* decodeCurrent(text.value).pipe(
    Effect.mapError(() => problem(`${file} does not name a build xrio installed: ${repair}`))
  )
  const build = joinedAsWritten(folder.value, found.folder ?? found.version)
  const executablePath = yield* runnableIn(build, found.executable).pipe(
    Effect.mapError((error) => problem(`${file} names a build that cannot be run, as ${error.message}: ${repair}`))
  )
  const alone = yield* isOwnPrivateFolder(build)
  const record = yield* readRecord(build)
  const recorded = Option.isSome(record) && record.value.version === found.version
    && record.value.build === found.build && record.value.sha256 === found.sha256
    && record.value.executable === found.executable
  return Option.some({
    version: found.version,
    build: recorded ? found.build : undefined,
    sha256: recorded ? found.sha256 : undefined,
    executablePath,
    alone
  })
})

/** The build a release runs by default, as `current` reads it. */
export interface Default extends Installed {
  readonly executablePath: string
  /** Whether its folder is this user's alone (`isOwnPrivateFolder`), so that it may be trusted as installed. */
  readonly alone: boolean
}

/** A build found in a folder of the browser directory (`findInstalled`): the folder's name, record and executable. */
export interface Found {
  readonly name: string
  readonly record: FolderRecord
  readonly executablePath: string
}

/**
 * The record in the build folder `folder`, and its executable's path as the
 * system resolves it, where the folder is this user's alone now
 * (`isOwnPrivateFolder`), so that no other account can change the record or
 * the build while that holds, the record can be read, and its executable is
 * a file inside the folder this user may run (`runnableIn`).
 */
const recordIn = Effect.fn("BrowserBuilds.recordIn")(function*(folder: string) {
  if (!(yield* isOwnPrivateFolder(folder))) return Option.none<Omit<Found, "name">>()
  const record = yield* readRecord(folder)
  if (Option.isNone(record)) return Option.none<Omit<Found, "name">>()
  const executablePath = yield* Effect.option(runnableIn(folder, record.value.executable))
  return Option.map(executablePath, (path) => ({ record: record.value, executablePath: path }))
})

/** Whether two folder records say the same build, field by field. */
const sameRecord = (a: FolderRecord, b: FolderRecord) =>
  a.version === b.version && a.build === b.build && a.sha256 === b.sha256 && a.executable === b.executable

/**
 * A build installed in a folder of `directory`, under a name the default
 * file can give (`isFolderName`), that is this user's alone, whose record
 * `matches` and whose executable can be run (`recordIn`), the first by its
 * folder's name, if any: so that a build installed before, and no longer
 * the default, is made the default again (`select`) without being
 * downloaded. None where the directory is missing; refused where it is not
 * this user's own. A folder with no record, as one installed before records
 * were written, is not found.
 */
export const findInstalled = Effect.fn("BrowserBuilds.findInstalled")(function*(
  directory: string,
  matches: (record: Installed) => boolean
) {
  const fileSystem = yield* FileSystem.FileSystem
  const folder = yield* ownFolder(directory)
  if (Option.isNone(folder)) return Option.none<Found>()
  // A name with a leading dot is an install's own scratch, or the lock.
  const names = (yield* fileSystem.readDirectory(folder.value).pipe(
    Effect.orElseSucceed((): ReadonlyArray<string> => [])
  )).filter((name) => !name.startsWith(".") && isFolderName(name)).toSorted((a, b) => a.localeCompare(b, "en"))
  for (const name of names) {
    const found = yield* recordIn(joinedAsWritten(folder.value, name))
    if (Option.isSome(found) && matches(found.value.record)) return Option.some({ name, ...found.value })
  }
  return Option.none<Found>()
})

/**
 * Refuses `path` unless it is a file this user may run, as a build's
 * executable must be: `missing` says why where it is no file.
 */
const runnableFile = Effect.fn("BrowserBuilds.runnableFile")(function*(path: string, missing: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const info = yield* fileSystem.stat(path).pipe(Effect.mapError(() => problem(missing)))
  if (info.type !== "File") return yield* problem(missing)
  return yield* (info.mode & 0o100) === 0 ? Effect.fail(problem("its executable may not be run")) : Effect.void
})

/** How long a browser asked for its version may take to say it. */
const versionLimit = Duration.seconds(10)

/**
 * The version of the browser at `executablePath`, as it says when asked
 * with `--version`, such as `Chromium 156.0.8078.80`: its four numbers. It
 * runs with the environment a browser is given (`Browser.environmentFrom`)
 * and no other, since it has yet to show it is one, for `versionLimit` at
 * most.
 */
export const versionOf = Effect.fn("BrowserBuilds.versionOf")(function*(executablePath: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const said = yield* Effect.scoped(Effect.gen(function*() {
    const handle = yield* spawner.spawn(
      ChildProcess.make(executablePath, ["--version"], {
        stdin: "ignore",
        stderr: "ignore",
        env: Browser.environmentFrom(process.env),
        extendEnv: false
      })
    )
    const [stdout, exitCode] = yield* Effect.all(
      [handle.stdout.pipe(Stream.decodeText(), Stream.mkString), handle.exitCode],
      { concurrency: 2 }
    )
    return exitCode === 0 ? stdout : ""
  })).pipe(
    Effect.timeoutOption(versionLimit),
    Effect.map(Option.getOrElse(() => "")),
    Effect.orElseSucceed(() => "")
  )
  const version = /\b(\d+\.\d+\.\d+\.\d+)\b/u.exec(said)?.[1]
  if (version === undefined || !Schema.is(ReleaseList.BuildVersion)(version)) {
    return yield* problem(`The browser ${executablePath} does not say its version`)
  }
  return version
})

/** How long a download may send nothing before it is given up, by default. */
const quietLimit = Duration.seconds(60)

/**
 * Writes `response`'s body to `file`, a new file only this user can read,
 * hashing it as it comes, and stops past `size` bytes, the length the list
 * gives, or once it has sent nothing for `quiet`: its length and its SHA-256.
 */
const save = Effect.fn("BrowserBuilds.save")(function*(
  response: IncomingMessage,
  file: string,
  size: number,
  quiet: Duration.Duration
) {
  let bytes = 0
  let tooLong = false
  let silent = false
  const hash = createHash("sha256")
  const saved = yield* Effect.tryPromise({
    try: async (signal) => {
      response.socket.setTimeout(Duration.toMillis(quiet), () => {
        silent = true
        response.destroy()
      })
      await pipeline(
        response,
        async function*(chunks: AsyncIterable<Buffer>) {
          for await (const chunk of chunks) {
            bytes += chunk.length
            if (bytes > size) {
              tooLong = true
              response.destroy()
              return
            }
            hash.update(chunk)
            yield chunk
          }
        },
        // Made already, by `download`, in a step a stop does not cut.
        createWriteStream(file, { flags: "r+" }),
        { signal }
      )
      return { bytes, sha256: hash.digest("hex") }
    },
    catch: (error) =>
      problem(
        tooLong
          ? `it is longer than the ${size} bytes the list gives`
          : silent
          ? `it sent nothing for ${Duration.format(quiet)}`
          : `it could not be saved: ${error instanceof Error ? error.message : String(error)}`
      )
  })
  // A body cut short past its length can end as a whole pipeline does.
  if (tooLong) return yield* problem(`it is longer than the ${size} bytes the list gives`)
  return saved
})

/** What a download must be, as the list gives it: its length in bytes, and its SHA-256. */
export interface Expected {
  readonly size: number
  readonly sha256: string
}

/**
 * Downloads `url`, which the list at `listUrl` named, into `file`, which it
 * makes new and only this user's, and verifies it: the one rule for what a
 * verified download is, for a build's archive and the location database
 * alike. The download is asked for as `ReleaseList.openDownload` asks, saved
 * held to the length `expected` gives and given up once it has sent nothing
 * for `quiet` (`save`), and then its length and SHA-256 must be `expected`'s.
 * Only then does it succeed, `file` holding the bytes verified. Whatever
 * fails, or stops it once `file` is made, `file` is removed; a `file` there
 * already is refused, and left as it is.
 */
export const download = Effect.fn("BrowserBuilds.download")(function*(
  url: URL,
  listUrl: URL,
  file: string,
  expected: Expected,
  quiet: Duration.Duration = quietLimit
) {
  const fileSystem = yield* FileSystem.FileSystem
  const fetched = Effect.gen(function*() {
    const saved = yield* Effect.scoped(
      Effect.flatMap(
        ReleaseList.openDownload(url, listUrl, ReleaseList.defaultMaxWait),
        (response) => save(response, file, expected.size, quiet)
      )
    ).pipe(Effect.catchTag("ReleaseUnavailable", (error) => Effect.fail(problem(error.reason))))
    if (saved.bytes !== expected.size) {
      return yield* problem(`it is ${saved.bytes} bytes long, where the list gives ${expected.size}`)
    }
    return yield* saved.sha256 === expected.sha256
      ? Effect.void
      : Effect.fail(problem("its SHA-256 is not the one the list gives"))
  })
  // The file made, and its removal on any failure set, as one step a stop does not cut, so that a stop leaves no
  // file of its own; the download itself can still be stopped.
  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.andThen(
      fileSystem.writeFile(file, new Uint8Array(), { flag: "wx", mode: 0o600 }),
      restore(fetched).pipe(Effect.onError(() => Effect.ignore(fileSystem.remove(file, { force: true }))))
    )
  ).pipe(Effect.catchTag("PlatformError", (error) => Effect.fail(problem(error.message))))
})

/**
 * Runs `tar` to unpack `archive` into `folder`, which tells the archive's
 * compression from its first bytes. It is given `PATH` alone, so that no
 * variable of the user's, as `TAR_OPTIONS`, changes how it unpacks.
 */
const unpack = Effect.fn("BrowserBuilds.unpack")(function*(archive: string, folder: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const failure = yield* Effect.scoped(Effect.gen(function*() {
    const handle = yield* spawner.spawn(
      ChildProcess.make("tar", ["-xf", archive, "-C", folder], {
        stdin: "ignore",
        stdout: "ignore",
        env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
        extendEnv: false
      })
    )
    const [stderr, exitCode] = yield* Effect.all(
      [handle.stderr.pipe(Stream.decodeText(), Stream.mkString), handle.exitCode],
      { concurrency: 2 }
    )
    return exitCode === 0 ? undefined : stderr.trim() || `tar exited with ${exitCode}`
  })).pipe(
    Effect.catch((error) => Effect.succeed(error.reason._tag === "NotFound" ? "tar is not installed" : error.message))
  )
  return yield* (failure === undefined ? Effect.void : Effect.fail(problem(`it could not be unpacked: ${failure}`)))
})

/**
 * A build's folder of its own, `<version>-<token>`, for a build of a version
 * whose folder is there already, as one an Engine may still run, which is
 * kept.
 */
const besideName = (version: string) => `${version}-${randomBytes(6).toString("hex")}`

/** A name for a file or folder of one install's own, beside the builds, which no build's version takes. */
const scratchName = (what: string) => `.${what}-${randomBytes(6).toString("hex")}`

/** Writes `text` to `file`, a new file only this user can read, and syncs it to the disk before it returns. */
const writeSynced = Effect.fn("BrowserBuilds.writeSynced")(function*(file: string, text: string) {
  return yield* Effect.tryPromise({
    try: async () => {
      const handle = await open(file, "wx", 0o600)
      try {
        await handle.writeFile(text)
        await handle.sync()
      } finally {
        await handle.close()
      }
    },
    catch: (error) => problem(`${file} could not be written: ${error instanceof Error ? error.message : String(error)}`)
  })
})

/** Syncs `folder`'s entries, as a rename in it, to the disk, as far as the system allows: a failure leaves it as it is. */
const syncFolder = Effect.fn("BrowserBuilds.syncFolder")(function*(folder: string) {
  yield* Effect.tryPromise({
    try: async () => {
      const handle = await open(folder, "r")
      try {
        await handle.sync()
      } finally {
        await handle.close()
      }
    },
    catch: (error) =>
      problem(`${folder} could not be synced: ${error instanceof Error ? error.message : String(error)}`)
  }).pipe(Effect.ignore)
})

/**
 * Makes `path`, and each folder within it, readable, writable and searchable
 * by this user, not following links, as far as it can, so that what an
 * archive unpacked without its user's write permission, as a folder of mode
 * 0555, can be removed: an entry of a folder its user may not write in
 * cannot be. Only for a folder of this install's own, which it removes.
 */
const makeRemovable: (path: string) => Effect.Effect<void, never, FileSystem.FileSystem> = Effect.fn(
  "BrowserBuilds.makeRemovable"
)(function*(path: string) {
  const fileSystem = yield* FileSystem.FileSystem
  // Not following a link: `stat` would.
  const info = yield* Effect.option(fileSystem.lstat(path))
  if (Option.isNone(info) || info.value.type !== "Directory") return
  yield* Effect.ignore(fileSystem.chmod(path, 0o700))
  const names = yield* fileSystem.readDirectory(path).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
  yield* Effect.forEach(names, (name) => makeRemovable(joinedAsWritten(path, name)), { discard: true })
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
}).pipe(Effect.withSpan("BrowserBuilds.lockPlace"))

/** How long an install waits for another's to publish its build before it gives up, by default. */
const lockWait = Duration.seconds(30)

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
 * all be written, as on a full disk, it removes before it fails, since only
 * a file that holds its marker whole is one an install lets go of.
 */
const made = Effect.fn("BrowserBuilds.made")(function*(file: string, text: string) {
  const fileSystem = yield* FileSystem.FileSystem
  return yield* Effect.scoped(Effect.gen(function*() {
    const handle = yield* fileSystem.open(file, { flag: "wx", mode: 0o600 })
    // Made by this install, so removed where its marker is not all written. Synced before the scope closes the
    // file, which it does with no typed failure, so that a write the disk refuses only later, as on a full quota
    // over a network, fails here, while the file can still be removed.
    yield* Effect.andThen(handle.writeAll(new TextEncoder().encode(text)), handle.sync).pipe(
      Effect.onError(() => Effect.ignore(fileSystem.remove(file, { force: true })))
    )
    return true
  })).pipe(
    Effect.catchTag("PlatformError", (error) =>
      error.reason._tag === "AlreadyExists"
        ? Effect.succeed(false)
        : Effect.fail(problem(`${file} could not be made: ${error.message}`)))
  )
})

/**
 * Runs `publish` while this install alone holds `directory`'s lock: a file,
 * `.lock`, made only where none is, that holds this install's own marker,
 * the process's id, where it can be looked for (`lockPlace`) and a token of
 * its own, so that two installs in one process never take each other's lock
 * for theirs. Another install's lock is waited for, for `wait` at most, on
 * Effect's `Clock`. One written where this install's process ids are looked
 * for, whose process id names no process, is taken over; never one written
 * under another boot or PID namespace, as by another machine or in a
 * container with a PID namespace of its own, nor any where that cannot be
 * told; and only while this install holds `.lock.takeover`, made the same
 * way, and only if `.lock` still holds what it held: so two installs that
 * find one ended lock cannot both take it over, as one could otherwise
 * remove the lock the other had just taken. A takeover file left by an
 * install that was killed is waited out like a lock, with the advice to
 * remove it.
 *
 * Each lock file's making, and the whole of a takeover, are steps a stop
 * does not cut in two, so that what a stop leaves is a file this install
 * holds or none. Whatever ends it, a stop among them, this install then
 * tries to remove each of the two files that holds its marker, so that an
 * install stopped while it waits, takes a lock over, or publishes leaves no
 * file of its own to block the next, as far as the system lets it: a removal
 * the system refuses leaves the file. A `.lock` left so blocks the next
 * install until it is taken over or the user removes it, and a
 * `.lock.takeover` blocks a takeover until the user removes it. Anything
 * `publish` must undo, it tries to undo before then, as far as the system
 * lets it.
 */
const whileLocked = <A, E, R>(directory: string, wait: Duration.Duration, publish: Effect.Effect<A, E, R>) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const lock = joinedAsWritten(directory, ".lock")
    const takeover = joinedAsWritten(directory, ".lock.takeover")
    // The process's id first, which tells whether its holder still runs, and where it can be looked for, since
    // only there can that be told: a browser directory may be shared with another machine, or with a container
    // of a PID namespace of its own.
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
     * Takes over `held`, an ended install's lock, as one step a stop does not
     * cut, or gives false where another install takes it over. A lock that
     * cannot be removed ends the install, rather than being tried at once
     * again past the wait.
     */
    const takeOver = Effect.fn("BrowserBuilds.takeOver")(function*(held: string) {
      if (!(yield* made(takeover, mine))) return false
      // Read again while no other install can take the lock over.
      const removed = (yield* holderOf(lock))?.text === held
        ? yield* Effect.exit(fileSystem.remove(lock, { force: true }))
        : undefined
      yield* fileSystem.remove(takeover, { force: true }).pipe(Effect.ignore)
      if (removed !== undefined && removed._tag === "Failure") {
        return yield* problem(`${lock}, an ended install's lock, cannot be removed: remove it`)
      }
      return true
    }, Effect.uninterruptible)
    // Each file this install made, by what it holds, whatever ends it.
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
            return yield* problem(
              `another xrio browser install or update is installing a build in ${directory}: wait for it, or `
                + `remove ${lock} and ${takeover} if none is`
            )
          }
          yield* Effect.sleep(Duration.millis(100))
        }
        return yield* publish
      }),
      letGo
    )
  }).pipe(Effect.withSpan("BrowserBuilds.whileLocked"))

/**
 * Starts the browser at `executablePath` as the Engine does (`Browser.launch`),
 * headless, with the environment a browser is given and no other, and closes
 * it once it has answered: it must answer, say it is `version`, and answer
 * the probe the Engine tells Xrio Browser by (`SessionPool.isXrioBrowser`),
 * each within `startTimeout`, so that the next Engine starts with it.
 */
const startsAs = Effect.fn("BrowserBuilds.startsAs")(function*(
  executablePath: string,
  version: string,
  startTimeout: Duration.Duration
) {
  const started = yield* Effect.scoped(
    Effect.gen(function*() {
      const browser = yield* Browser.launch({
        executablePath,
        headless: true,
        screen: { width: 1920, height: 1080 },
        webRtcPolicy: "disable_non_proxied_udp",
        environment: Browser.environmentFrom(process.env),
        startTimeout
      })
      const xrio = yield* SessionPool.isXrioBrowser(browser.connection, startTimeout)
      return { says: Browser.versionOfProduct(browser.version.product), xrio }
    })
  ).pipe(Effect.mapError((error) => problem(`its browser does not start as the Engine starts it: ${error.message}`)))
  if (started.says !== version) {
    return yield* problem(`its browser, started, says it is ${started.says}, where the list gives ${version}`)
  }
  return yield* started.xrio ? Effect.void : Effect.fail(problem("its browser, started, is not Xrio Browser"))
})

/** How an install is held to time, and which build it keeps in place of its own. */
export interface InstallOptions {
  /** How long the download may send nothing before it is given up: 60 seconds by default. */
  readonly quietLimit?: Duration.Duration | undefined
  /** How long another install's lock is waited for: 30 seconds by default. */
  readonly lockWait?: Duration.Duration | undefined
  /** How long the build has to start and to answer each of its checks: 30 seconds by default. */
  readonly startTimeout?: Duration.Duration | undefined
  /**
   * Whether the build this release runs by default, read again while the
   * lock is held, as another install may have made it current, is kept in
   * place of this one: by default where it stands for this build, as new and
   * one this release runs (`ReleaseList.standsFor`).
   */
  readonly keeps?: ((installed: Default) => boolean) | undefined
}

/**
 * Opens `directory` to hold builds, as the state directory is opened
 * (`Storage.openStateDirectory`): refused when it exists and is not this
 * user's own, or other users may write in it, before its permissions are
 * changed, so that an install never makes what it holds private, and so
 * trusted; then made, with any folder above it that is missing, and made
 * private. Gives its resolved path. What opening it made or changed stays,
 * whatever the install does next: an empty folder, or one made private.
 */
const openForBuilds = Effect.fn("BrowserBuilds.openForBuilds")(function*(directory: string) {
  return yield* Storage.openStateDirectory(directory, { refuseShared: true }).pipe(
    Effect.mapError((error) => problem(`The browser directory ${error.path} cannot hold builds: ${error.reason}`))
  )
})

/**
 * The build this release runs by default in `resolved`, read again while an
 * install holds the lock, where `keeps` keeps it in place of the install's
 * own build, as another install may have made it current meanwhile: what
 * `select` and `install` then give. A default that cannot be read is
 * replaced.
 */
const keptDefault = Effect.fn("BrowserBuilds.keptDefault")(function*(
  resolved: string,
  runnable: ReleaseList.Runnable,
  keeps: (installed: Default) => boolean
) {
  const now = yield* current(resolved, runnable).pipe(Effect.orElseSucceed(() => Option.none()))
  return Option.map(
    Option.filter(now, keeps),
    (kept) => ({ executablePath: kept.executablePath, current: kept.version, madeCurrentByAnother: true })
  )
})

/**
 * Makes the build in the folder `name` of `resolved`, which `record` says,
 * the one this release runs by default, by writing `defaultFile` beside it,
 * synced to the disk, and renaming it into place, so that the default names
 * the old build or the new one whole. The scratch file is removed whatever
 * ends it.
 */
const pointTo = Effect.fn("BrowserBuilds.pointTo")(function*(
  resolved: string,
  defaultFile: string,
  name: string,
  record: FolderRecord
) {
  const fileSystem = yield* FileSystem.FileSystem
  const pointer = joinedAsWritten(resolved, scratchName("current"))
  const { executable, version } = record
  const text = JSON.stringify({
    version,
    build: record.build,
    sha256: record.sha256,
    ...(name === version ? {} : { folder: name }),
    executable
  })
  yield* Effect.andThen(
    writeSynced(pointer, `${text}\n`),
    fileSystem.rename(pointer, joinedAsWritten(resolved, defaultFile))
  ).pipe(Effect.ensuring(Effect.ignore(fileSystem.remove(pointer, { force: true }))))
  yield* syncFolder(resolved)
})

/** How a build found installed is made the default: how long the lock is waited for, and what it keeps. */
export interface SelectOptions {
  /** How long another install's lock is waited for: 30 seconds by default. */
  readonly lockWait?: Duration.Duration | undefined
  /** Whether the build this release runs by default, read again while the lock is held, is kept in place of it. */
  readonly keeps: (installed: Default) => boolean
}

/**
 * Makes `found`, a build `findInstalled` found in `directory`, the one this
 * release runs by default, downloading nothing. The directory is opened as an
 * install opens it (`openForBuilds`). While this install alone holds its lock
 * (`whileLocked`), the default is read again, and one that `options.keeps`
 * keeps, as another install may have made it, is kept; and the folder's
 * record is read again, and must still be `found`'s, with its executable a
 * file inside the folder this user may run. Then the default names it
 * (`pointTo`), as one step a stop does not cut. Whatever fails, or stops
 * it, the default is as it was, and so is every build. Gives the
 * executable's path, the version `xrio` now runs, and whether another
 * install made it current meanwhile.
 */
export const select = Effect.fn("BrowserBuilds.select")(function*(
  directory: string,
  found: Found,
  runnable: ReleaseList.Runnable,
  options: SelectOptions
) {
  const { record } = found
  const defaultFile = currentName(runnable)
  if (defaultFile === undefined) {
    return yield* problem(
      `Xrio Browser ${record.version} was not made the default: this release of xrio is made for no version`
    )
  }
  const resolved = yield* openForBuilds(directory)
  return yield* whileLocked(
    resolved,
    options.lockWait ?? lockWait,
    Effect.gen(function*() {
      const kept = yield* keptDefault(resolved, runnable, options.keeps)
      if (Option.isSome(kept)) return kept.value
      const again = yield* recordIn(joinedAsWritten(resolved, found.name))
      if (Option.isNone(again) || !sameRecord(again.value.record, record)) {
        return yield* problem("its folder no longer holds it whole")
      }
      yield* Effect.uninterruptible(pointTo(resolved, defaultFile, found.name, record))
      return { executablePath: again.value.executablePath, current: record.version, madeCurrentByAnother: false }
    })
  ).pipe(
    Effect.catchTag("PlatformError", (error) => Effect.fail(problem(error.message))),
    Effect.mapError((error) =>
      problem(
        `Xrio Browser ${record.version} was not made the default, and the build xrio ran is kept: ${error.message}`
      )
    )
  )
})

/** How long a build has to start and answer, as the Engine gives a browser by default. */
const startTimeout = Duration.seconds(30)

/**
 * Installs the build `version` from `usable`, its download and the URL it
 * is at, which the list at `listUrl` named, in `directory`, and makes it the
 * build `xrio` runs by default, only once all of it has been checked:
 *
 * - The browser directory is opened as the state directory is
 *   (`openForBuilds`), on one resolution: refused when it exists and is not
 *   this user's own, or other users may write in it, and otherwise made, if
 *   missing, and private, and every later step takes the resolved path.
 * - The archive is saved there, held to the length the list gives and
 *   hashed as it comes. Only an archive whose length and SHA-256 are the
 *   list's is unpacked, into a folder of its own.
 * - Its executable must resolve, links followed, to a file inside that
 *   folder that this user may run, say, asked, the version the list gives
 *   (`versionOf`), and start as the Engine starts a browser and say it again
 *   (`startsAs`). The folder is then made this user's alone, whatever the
 *   archive said of its top, and its record (`recordName`) written in it.
 * - Then, while this install alone holds the folder's lock
 *   (`whileLocked`), the build this release runs by default is read again:
 *   one that `options.keeps` keeps, by default a build as new or newer that
 *   this release runs (`runnable`, by `ReleaseList.standsFor`), as another
 *   install may have made it, is kept, and this one left; any other is
 *   installed over, its folder kept. Otherwise the folder takes the build's
 *   version as its name, or, where a folder of that version is there
 *   already, a name of its own beside it, and this release's default file
 *   (`currentName`) names it, its build's identifier and its archive's
 *   SHA-256 (`pointTo`), each by a rename, all as one step a stop does not
 *   cut. The default of a release that runs other builds, or of one on
 *   another platform, is left as it is. So an install that fails or is
 *   stopped leaves `xrio` running the old build or the new one whole, never
 *   part of one. A loss of power soon after can still leave the build's own
 *   files unwritten, as `tar` does not sync them.
 *
 * Whatever fails, or stops it, the archive and the unpacked folder are
 * deleted, and so is the folder this install placed if it never became
 * current, while the lock is still held; the build `xrio` ran is kept. What
 * opening the browser directory made or changed stays (`openForBuilds`).
 * Every build already installed stays, a build a default file names that
 * cannot be run among them, since an Engine still running may be running
 * one. Gives the executable's path, the version `xrio` now runs, and
 * whether another install made it current meanwhile.
 */
export const install = Effect.fn("BrowserBuilds.install")(function*(
  directory: string,
  version: string,
  usable: ReleaseList.Usable,
  listUrl: URL,
  runnable: ReleaseList.Runnable,
  options: InstallOptions = {}
) {
  const fileSystem = yield* FileSystem.FileSystem
  const { download: listed, url } = usable
  const defaultFile = currentName(runnable)
  if (defaultFile === undefined) {
    return yield* problem(`Xrio Browser ${version} was not installed: this release of xrio is made for no version`)
  }
  // Resolved once: refused if others may write in it, before it is made private.
  const resolved = yield* openForBuilds(directory)
  const archive = joinedAsWritten(resolved, scratchName("download"))
  const unpacked = joinedAsWritten(resolved, scratchName("installing"))
  const record: FolderRecord = {
    version,
    build: listed.build,
    sha256: listed.sha256,
    executable: listed.executable
  }
  const folderOf = (name: string) => joinedAsWritten(resolved, name)
  // Each of this install's own, whole, a folder in it unpacked without its user's write permission among them.
  const removed = (path: string) => {
    const remove = fileSystem.remove(path, { recursive: true, force: true })
    return remove.pipe(
      Effect.catch(() => Effect.andThen(makeRemovable(path), remove)),
      Effect.ignore
    )
  }
  return yield* Effect.gen(function*() {
    yield* download(url, listUrl, archive, listed, options.quietLimit)
    // Made in a step a stop does not cut, so that what a stop leaves is a folder the cleanup finds.
    yield* Effect.uninterruptible(Storage.makePrivateDirectory(unpacked)).pipe(
      Effect.mapError((error) => problem(error.message))
    )
    yield* unpack(archive, unpacked)
    const top = yield* Effect.tryPromise({
      try: () => realpath(unpacked),
      catch: (error) => problem(`it could not be unpacked: ${error instanceof Error ? error.message : String(error)}`)
    })
    const executable = yield* insideFolder(
      joinedAsWritten(unpacked, listed.executable),
      top,
      "its archive holds no executable where the list says"
    )
    yield* runnableFile(executable, "its archive holds no executable where the list says")
    const says = yield* versionOf(executable).pipe(
      Effect.mapError(() => problem("its browser does not say its version"))
    )
    if (says !== version) return yield* problem(`its browser says it is ${says}, where the list gives ${version}`)
    yield* startsAs(executable, version, options.startTimeout ?? startTimeout)
    yield* fileSystem.chmod(unpacked, 0o700)
    yield* writeSynced(joinedAsWritten(unpacked, recordName), `${JSON.stringify(record)}\n`)
    return yield* whileLocked(
      resolved,
      options.lockWait ?? lockWait,
      Effect.gen(function*() {
        const kept = yield* keptDefault(
          resolved,
          runnable,
          options.keeps ?? ((installed) => ReleaseList.standsFor(runnable, installed.version, version))
        )
        // Another install made a build that stands for this one current meanwhile.
        if (Option.isSome(kept)) return kept.value
        // A folder of this version already there, as one an Engine may still run, a build a default file names
        // that cannot be run among them, is kept: this build goes to a folder of its own beside it.
        const name = (yield* fileSystem.exists(folderOf(version))) ? besideName(version) : version
        const folder = folderOf(name)
        let placed = false
        let published = false
        // The folder's rename and the switch, as one step a stop does not cut, with the record of how far it
        // went, so that what is undone is exactly what was made.
        return yield* Effect.uninterruptible(Effect.gen(function*() {
          yield* fileSystem.rename(unpacked, folder)
          placed = true
          yield* pointTo(resolved, defaultFile, name, record)
          published = true
          return {
            executablePath: joinedAsWritten(folder, listed.executable),
            current: version,
            madeCurrentByAnother: false
          }
        })).pipe(
          // Undone, while the lock is still held, only where this install placed its folder and the switch was not
          // made: the folder is this install's own, which nothing names.
          Effect.onExit(() => placed && !published ? removed(folder) : Effect.void)
        )
      })
    )
  }).pipe(
    Effect.catchTag("PlatformError", (error) => Effect.fail(problem(error.message))),
    Effect.mapError((error) =>
      problem(`Xrio Browser ${version} was not installed, and the build xrio ran is kept: ${error.message}`)
    ),
    Effect.ensuring(Effect.all([removed(archive), removed(unpacked)], { discard: true }))
  )
})
