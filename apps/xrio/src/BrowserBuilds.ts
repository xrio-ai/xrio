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
import * as Browser from "@xrio-ai/driver/Browser"
import { AccessList, PersonaBuilds, ReleaseList, Storage, WindowsEntryCalls } from "@xrio-ai/engine/Settings"
import {
  Context,
  DateTime,
  Duration,
  Effect,
  Exit,
  FileSystem,
  Option,
  PlatformError,
  Result,
  Schema,
  Stream
} from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { randomBytes } from "node:crypto"
import { open, realpath } from "node:fs/promises"
import { basename, sep, win32 } from "node:path"
import { type AutoUpdateInstall, joinedAsWrittenOn } from "xrio-contract"
import { joinedAsWritten } from "./Folders.ts"
import { heldPath, type OwnLine, ownLineParts, OwnLineSchema, ownLineText } from "./Output.ts"
import * as OwnFiles from "./OwnFiles.ts"
import * as SteadyClock from "./SteadyClock.ts"
import * as VerifiedDownload from "./VerifiedDownload.ts"
import * as WindowsSystem from "./WindowsSystem.ts"

/**
 * A build cannot be found, read, downloaded, verified or installed, and why:
 * `message`, as every reader takes it, and, where it names a path `xrio`
 * holds, `line`, the same in parts, for `xrio`'s own output to write the
 * path as `heldPath` says.
 */
class BrowserBuildProblem extends Schema.TaggedError<BrowserBuildProblem>()("BrowserBuildProblem", {
  message: Schema.String,
  line: Schema.optional(OwnLineSchema)
}) {}

const problem = (message: string) => new BrowserBuildProblem({ message })

/** A problem whose words, `line`, name a path `xrio` holds. */
const problemNaming = (line: OwnLine) => new BrowserBuildProblem({ message: ownLineText(line), line })

/**
 * A problem that says `before`, then what `error` says, its paths kept as
 * parts where it names one `xrio` holds ({@link saidOf}).
 */
const problemAfter = (before: string, error: { readonly message: string; readonly line?: OwnLine | undefined }) =>
  error.line === undefined
    ? problem(`${before}${error.message}`)
    : problemNaming([before, ...ownLineParts(error.line)])

/**
 * What `install` says of every failure: the build of `version` not installed,
 * the one `xrio` ran kept where `running` says it ran one, and `why`.
 */
const notInstalled = (version: string, why: string, running: boolean) =>
  `Xrio Browser ${version} was not installed${running ? ", and the build xrio ran is kept" : ""}: ${why}`

/**
 * A build was not installed because its archive's Persona library is not one
 * this release can use (`PersonaBuilds.buildLibrary`): a build the list cannot
 * show unusable, which `xrio browser update` passes over for the next it
 * runs, saying `reasonForInstaller` in its own words.
 */
class BuildLibraryRefused extends Schema.TaggedError<BuildLibraryRefused>()("BuildLibraryRefused", {
  /** The build's version. */
  version: Schema.String,
  /** Why its library cannot be used, naming the entry refused, in the Engine's words. */
  reason: Schema.String,
  /** Whether `xrio` ran a browser before, which the install kept (`InstallOptions.running`). */
  running: Schema.Boolean,
  /**
   * What the decoder said of the entry it could not read, which can quote the
   * file's own keys and values (`PersonaLibrary.PersonaLibraryError.content`).
   */
  content: Schema.optional(Schema.String)
}) {
  /**
   * `reason`, then what the decoder said: for the person who installed the
   * build, as `xrio`'s own output to them, since those words are what lets
   * them fix a broken build.
   */
  get reasonForInstaller() {
    return this.content === undefined ? this.reason : `${this.reason}: ${this.content}`
  }

  /**
   * The message without what the decoder said, which can quote the file's
   * keys and values, since a log, and a span that fails with this error, can
   * be kept or exported by whoever runs the Engine.
   */
  override get message() {
    return notInstalled(this.version, this.reason, this.running)
  }

  /** The message with what the decoder said (`reasonForInstaller`), for `xrio`'s own output to the installer. */
  get messageForInstaller() {
    return notInstalled(this.version, this.reasonForInstaller, this.running)
  }
}

/**
 * The error the Persona library this release carries gives where it cannot be
 * read (`PersonaBuilds.runnableBuilds`, `PersonaBuilds.personaLibraryVersion`).
 */
type OwnLibraryError = Parameters<typeof PersonaBuilds.libraryReasonForInstaller>[0]

/** That the Persona library this release carries cannot be read, at the entry `error` names, and `reason`. */
const ownLibraryUnreadableWith = (error: OwnLibraryError, reason: string) =>
  `The Persona library this release of xrio carries cannot be read: ${error.entry}: ${reason}`

/**
 * That the Persona library this release carries cannot be read, and why,
 * then what the decoder said (`PersonaBuilds.libraryReasonForInstaller`): for
 * `xrio`'s own output to the person who installed it, whose files they are.
 */
export const ownLibraryUnreadable = (error: OwnLibraryError) =>
  ownLibraryUnreadableWith(error, PersonaBuilds.libraryReasonForInstaller(error))

/** `ownLibraryUnreadable` without what the decoder said, for a log, as `BuildLibraryRefused`'s message leaves it out. */
export const ownLibraryUnreadableForLog = (error: OwnLibraryError) => ownLibraryUnreadableWith(error, error.reason)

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
 * there already; its executable, within that folder; and, where `autoUpdate`
 * made it the default, that it did and when (`InstallOptions.madeDefaultBy`),
 * which the next switch, whoever makes it, leaves out. A reader of an earlier
 * release ignores the last two.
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
  executable: ReleaseList.Executable,
  madeDefaultBy: Schema.optionalKey(Schema.Literal("autoUpdate")),
  madeDefaultAt: Schema.optionalKey(Schema.DateTimeUtcFromString)
})

/** Who made a build the default, where the default file says so: `autoUpdate`, the one that does. */
type MadeDefaultBy = NonNullable<typeof Current.Type["madeDefaultBy"]>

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
  executable: ReleaseList.Executable,
  // Stable installs can reuse records written without a channel.
  channel: Schema.optionalKey(Schema.Never)
})
type FolderRecord = typeof FolderRecord.Type

const decodeRecord = Schema.decodeUnknownOption(Schema.fromJsonString(FolderRecord))

/**
 * The name of the file in the browser directory that names the build `xrio`
 * runs by default on `platform`, this one's (`ReleaseList.thisPlatform`) by
 * default, for the releases that run the builds `runnable` says
 * (`ReleaseList.runsName`): one for each, so that an update by one release
 * never changes the default of a release of another major version, which runs
 * other builds, or of one on another platform, whose download is another
 * build. Releases of one major version share the file, and each judges
 * whether it reads the library of the build it names (`current`). None for
 * a release made for no version that can be told, which runs no build.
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

/** What the folder of a build is, as `buildFolder` judges it. */
type BuildFolder =
  | { readonly _tag: "Alone" }
  | { readonly _tag: "Missing" }
  | { readonly _tag: "NotFolder" }
  | { readonly _tag: "Shared"; readonly why: OwnLine }
  | { readonly _tag: "Unread"; readonly why: OwnLine }

/**
 * Whether the build folder `build` is this user's alone, as an install
 * leaves each build's, read now, or why not: not there; no folder; shared,
 * with why, naming the folder or the entry that is not and what to do; or
 * not read, with why. On Windows, which keeps no mode, it and each entry
 * within it must hold exactly the access list the browser directory passes
 * on to it, as a folder an install makes there does
 * (`AccessList.heldFolderProblem`, each entry read on a worker thread,
 * `WindowsEntryCalls.readEntry`, as an Engine that runs on the default build
 * reads it for each `GET /v1/engine`): there any account may open a file by its
 * full path through a folder it cannot list, so each of the build's files is
 * only as private as its own list. Elsewhere it must be a folder this user
 * owns that no other user may read, enter or change, mode `0700`: a browser
 * directory others may enter would let them change what a folder open to
 * them holds. While that holds, no other account can put or change anything
 * in it, so a build there is trusted as this user left it. What was done to
 * it while it did not hold, as when its user opened it to others and closed
 * it again, is not known.
 */
const buildFolder = Effect.fn("BrowserBuilds.buildFolder")(function*(build: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const found = yield* fileSystem.stat(build).pipe(
    Effect.map((info): BuildFolder | FileSystem.File.Info => info),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed<BuildFolder>({ _tag: "Missing" })),
    Effect.catch((error) =>
      Effect.succeed<BuildFolder>({ _tag: "Unread", why: [heldPath(build), ` cannot be read: ${error.message}`] })
    )
  )
  if ("_tag" in found) return found
  if (found.type !== "Directory") return { _tag: "NotFolder" } satisfies BuildFolder
  if (process.platform === "win32") {
    const held = yield* AccessList.heldFolderProblem(build, WindowsEntryCalls.readEntry).pipe(
      Effect.map((why): BuildFolder => why === undefined ? { _tag: "Alone" } : { _tag: "Shared", why }),
      Effect.catch((error) => Effect.succeed<BuildFolder>({ _tag: "Unread", why: `${error.path}: ${error.reason}` }))
    )
    return held
  }
  const user = process.geteuid?.()
  const owner = Option.getOrUndefined(found.uid)
  const others = user !== undefined && owner !== undefined && owner !== user
    ? "another user owns it"
    : (found.mode & 0o077) === 0
    ? undefined
    : "other users may read, enter or change it"
  return others === undefined ? { _tag: "Alone" } satisfies BuildFolder : {
    _tag: "Shared",
    why: [
      heldPath(build),
      `, the build's folder, is not this user's alone: ${others}, so what it holds may not be this user's: make it `
      + "this user's, readable, writable and searchable by this user alone (mode 0700), or remove it, and run again"
    ]
  } satisfies BuildFolder
})

/** Whether the build folder `folder` is this user's alone now (`buildFolder`). */
const isOwnPrivateFolder = Effect.fn("BrowserBuilds.isOwnPrivateFolder")(function*(folder: string) {
  return (yield* buildFolder(folder))._tag === "Alone"
})

/**
 * `executable`, a path a release list gives inside a build's archive, with
 * `/` between its names (`ReleaseList.Executable`), in `folder`, joined as
 * written with `platform`'s separator, this process's by default: so that on
 * Windows a nested executable, as `bin/chrome.exe`, is named with
 * backslashes alone, as Windows names a path, and a line naming it can write
 * it whole (`heldPath`).
 */
export const executableIn = (folder: string, executable: string, platform: string = process.platform): string =>
  joinedAsWrittenOn(platform, folder, ...executable.split("/"))

/**
 * `executable`'s path in the build folder `folder`, as the system resolves
 * it, where it is a file inside the folder this user may run, as an install
 * checks it, or why not.
 */
const runnableIn = Effect.fn("BrowserBuilds.runnableIn")(function*(folder: string, executable: string) {
  const path = yield* insideFolder(executableIn(folder, executable), folder, "its executable is missing")
  yield* runnableFile(path, "its executable is not a file")
  return path
})

/** The record an install wrote in the build folder `folder` (`recordName`), where it can be read (`OwnFiles.readOwn`). */
const readRecord = Effect.fn("BrowserBuilds.readRecord")(function*(folder: string) {
  const text = yield* Effect.option(OwnFiles.readOwn(joinedAsWritten(folder, recordName)))
  return Option.flatMap(Option.flatten(text), decodeRecord)
})

/**
 * Whether this release can run the build at `executablePath`, as the system
 * resolves it, of `version` by its Persona library, as the Engine loads it
 * when the browser starts (`PersonaBuilds.buildLibrary`): where Sessions present
 * Personas, only where it loads. The build was checked as it was installed,
 * perhaps by another release of the major version, and its library may have
 * changed since.
 */
const libraryUsable = Effect.fn("BrowserBuilds.libraryUsable")(function*(executablePath: string, version: string) {
  if (!PersonaBuilds.presentsPersonasOn(process.platform)) return true
  return Option.isSome(yield* Effect.option(PersonaBuilds.buildLibrary(executablePath, version)))
})

/**
 * The build installed in `directory` that this release, which runs the
 * builds `runnable` says, runs by default on `platform` (`currentName`),
 * this one by default, if any: what tells it apart (`Installed`), its
 * executable's path, as the system resolves it, the path of the default file
 * that names it, in the directory as the system resolves it, and when
 * `autoUpdate` made it the default, where it did. Its build's identifier and
 * its archive's SHA-256 are known only where its folder's record says the
 * same build as the default file, so that a default file naming one build
 * and the folder of another is never taken for either. None when the folder
 * is missing or names no build for this release, and, where Sessions present
 * Personas, when it names one whose Persona library this release cannot use
 * (`PersonaBuilds.buildLibrary`): releases of one major version share the
 * default file, and another of them may have installed a build only it can
 * run, which this release's update then replaces as it would a missing one.
 * Refused, with what to do, when the browser directory is not this user's
 * own; when the build's folder is not this user's alone, or not there, or no
 * folder, at its look, before anything of it is resolved or run
 * (`buildFolder`); or when what it names cannot be used; on Windows, also
 * when the default file is not one the private folder may hold, judged by
 * the list read with its text, from one handle, before anything of the text
 * is used (`OwnFiles.readOwnFile`, `AccessList.heldEntryJudgment`).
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
  const own = yield* OwnFiles.readOwnFile(file).pipe(
    Effect.mapError((error) => problemNaming([heldPath(file), ` cannot be read: ${error.message}; ${repair}`]))
  )
  if (Option.isNone(own)) return Option.none()
  const entry = own.value.entry
  if (entry !== undefined) {
    // On Windows, the list that came with the text, judged as the walk judges an entry within the private browser
    // directory, before anything of the text is used.
    const held = yield* AccessList.heldEntryJudgment(file, entry, WindowsEntryCalls.readEntry).pipe(
      Effect.mapError((error) => problemNaming([heldPath(file), ` cannot be read: ${error.reason}; ${repair}`]))
    )
    if (held !== undefined) return yield* problem(`The browser directory ${folder.value} cannot be used: ${held}`)
  }
  const found = yield* decodeCurrent(own.value.text).pipe(
    Effect.mapError(() => problemNaming([heldPath(file), ` does not name a build xrio installed: ${repair}`]))
  )
  const build = joinedAsWritten(folder.value, found.folder ?? found.version)
  // Refused, on every system, unless it is this user's alone, before anything of it is resolved or run; one not there,
  // or no folder, at this look is refused too, so that nothing put there after it is used.
  const judged = yield* buildFolder(build)
  if (judged._tag === "Missing") {
    return yield* problemNaming([
      heldPath(file),
      " names a build that cannot be run, as its folder ",
      heldPath(build),
      ` is not there: ${repair}`
    ])
  }
  if (judged._tag === "NotFolder") {
    return yield* problemNaming([
      heldPath(file),
      " names a build that cannot be run, as ",
      heldPath(build),
      ` is not a folder: ${repair}`
    ])
  }
  if (judged._tag !== "Alone") {
    // The browser directory a setting can name is a text of the line's, cleaned as one; the build's folder is held.
    return yield* problemNaming([`The browser directory ${folder.value} cannot be used: `, ...ownLineParts(judged.why)])
  }
  const executablePath = yield* runnableIn(build, found.executable).pipe(
    Effect.mapError((error) =>
      problemNaming([heldPath(file), ` names a build that cannot be run, as ${error.message}: ${repair}`])
    )
  )
  if (!(yield* libraryUsable(executablePath, found.version))) return Option.none()
  const record = yield* readRecord(build)
  const recorded = Option.isSome(record) && record.value.version === found.version
    && record.value.build === found.build && record.value.sha256 === found.sha256
    && record.value.executable === found.executable
  return Option.some({
    version: found.version,
    build: recorded ? found.build : undefined,
    sha256: recorded ? found.sha256 : undefined,
    executablePath,
    defaultFile: file,
    madeDefaultByAutoUpdate: found.madeDefaultBy === "autoUpdate" ? found.madeDefaultAt : undefined
  })
})

/** The build a release runs by default, as `current` reads it. */
export interface Default extends Installed {
  readonly executablePath: string
  /**
   * The default file that names it (`currentName`), in the browser directory
   * as the system resolves it, so that two ways of writing one directory, or
   * a link to it, give one path, and a link moved to another directory gives
   * that one's.
   */
  readonly defaultFile: string
  /** When `autoUpdate` made it the default, where the default file says it did. */
  readonly madeDefaultByAutoUpdate: DateTime.Utc | undefined
}

/**
 * The build `autoUpdate` made the default in `directory`, for the release
 * that runs the builds `runnable` says, while it is the default, as the
 * default file says (`Current.madeDefaultBy`): its version, its build's
 * identifier and when it was made the default. The default file is the
 * switch itself, so nothing is given of a switch that did not happen, and
 * the last switch is the one given. None once another build has been made
 * the default, as by hand, which is then the user's own doing; none either
 * where the default's identifier is not known (`current`), or it cannot be
 * read.
 */
export const lastAutoUpdate = Effect.fn("BrowserBuilds.lastAutoUpdate")(
  function*(directory: string, runnable: ReleaseList.Runnable) {
    const installed = yield* current(directory, runnable)
    return Option.flatMap(
      installed,
      ({ build, madeDefaultByAutoUpdate, version }) =>
        build === undefined || madeDefaultByAutoUpdate === undefined
          ? Option.none<AutoUpdateInstall>()
          : Option.some({ version, build, installedAt: madeDefaultByAutoUpdate })
    )
  },
  Effect.orElseSucceed(() => Option.none<AutoUpdateInstall>())
)

/**
 * How long `GET /v1/engine` waits on Windows for its read of the build
 * `autoUpdate` made the default (`lastAutoUpdateForRequest`): half the
 * 2 seconds a client of `xrio` waits for that answer
 * (`EngineAsked.describeTimeout`), so that a read the file system holds still
 * leaves the Engine time to answer without it. A browser directory on a local
 * disk is read in milliseconds.
 */
const requestReadLimit = Duration.seconds(1)

/**
 * The build `autoUpdate` made the default, as `lastAutoUpdate` reads it, for
 * a request. On Windows the read is made on a worker
 * (`WindowsEntryCalls.Calls`), so it is given up on once `requestReadLimit`
 * has passed, and gives none, as for a default file that cannot be read: the
 * read given up on retires the worker that holds it, which a file system
 * that stalls may hold until it returns, and the request is answered.
 * Elsewhere the read is Node's own, on its pool's threads, and is not cut
 * short: an open given up on there could give its handle after its caller
 * has gone.
 */
export const lastAutoUpdateForRequest = Effect.fn("BrowserBuilds.lastAutoUpdateForRequest")(
  function*(directory: string, runnable: ReleaseList.Runnable) {
    const read = lastAutoUpdate(directory, runnable)
    return yield* process.platform === "win32"
      ? read.pipe(Effect.timeoutOrElse({ duration: requestReadLimit, orElse: () => Effect.succeedNone }))
      : read
  }
)

/** A build found in a folder of the browser directory (`findInstalled`): the folder's name, record and executable. */
export interface Found {
  readonly name: string
  readonly record: FolderRecord
  readonly executablePath: string
}

/**
 * Whether the browser at `executablePath`, of `version`, is a build of Xrio
 * Browser with no Persona library this release can use, where Sessions
 * present Personas: one its Engine refuses as it starts, which
 * `xrio browser update` then judges as a build this release does not run.
 * It is such a build where it carries a library this release cannot use, or
 * none where its archive's file says it is a build (`PersonaBuilds.carriesBuildFile`).
 * A browser with neither a library nor that file, as Chrome, or a build run
 * from its output directory, is judged by its version alone: nothing tells
 * the two apart without starting the browser, which this does not do, and
 * the Engine's refusal of such a build as it starts names the folder it
 * looked in.
 */
export const carriesUnusableLibrary = Effect.fn("BrowserBuilds.carriesUnusableLibrary")(
  function*(executablePath: string, version: string) {
    if (!PersonaBuilds.presentsPersonasOn(process.platform) || (yield* libraryUsable(executablePath, version))) {
      return false
    }
    const fileSystem = yield* FileSystem.FileSystem
    const folder = yield* PersonaBuilds.buildLibraryFolder(executablePath)
    return (yield* fileSystem.exists(folder).pipe(Effect.orElseSucceed(() => false)))
      || (yield* PersonaBuilds.carriesBuildFile(executablePath))
  }
)

/**
 * The record in the build folder `folder`, and its executable's path as the
 * system resolves it, where the folder is this user's alone now
 * (`isOwnPrivateFolder`), so that no other account can change the record or
 * the build while that holds, the record can be read, its executable is a
 * file inside the folder this user may run (`runnableIn`), and its library is
 * one this release can use (`libraryUsable`).
 */
const recordIn = Effect.fn("BrowserBuilds.recordIn")(function*(folder: string) {
  if (!(yield* isOwnPrivateFolder(folder))) return Option.none<Omit<Found, "name">>()
  const record = yield* readRecord(folder)
  if (Option.isNone(record)) return Option.none<Omit<Found, "name">>()
  const executablePath = yield* Effect.option(runnableIn(folder, record.value.executable))
  if (Option.isNone(executablePath) || !(yield* libraryUsable(executablePath.value, record.value.version))) {
    return Option.none<Omit<Found, "name">>()
  }
  return Option.some({ record: record.value, executablePath: executablePath.value })
})

/** Whether two folder records say the same build, field by field. */
const sameRecord = (a: FolderRecord, b: FolderRecord) =>
  a.version === b.version && a.build === b.build && a.sha256 === b.sha256 && a.executable === b.executable

/**
 * A build installed in a folder of `directory`, under a name the default
 * file can give (`isFolderName`), that is this user's alone, whose record
 * `matches`, whose executable can be run and whose Persona library this
 * release can use (`recordIn`), the first by its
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
 * executable must be: `missing` says why where it is no file. On Windows,
 * which keeps no execute bit, and of which Node gives every file's mode
 * without one, a file is enough: who may run it there is what its folder's
 * access list lets through, which is private wherever this is asked: in a
 * build installed, the list the browser directory passes on, as `current`
 * and `findInstalled` check it (`buildFolder`) before this; in an install,
 * the folder the archive is unpacked into, which the install makes private
 * from the call that makes it (`Storage.makePrivateDirectory`).
 */
const runnableFile = Effect.fn("BrowserBuilds.runnableFile")(function*(path: string, missing: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const info = yield* fileSystem.stat(path).pipe(Effect.mapError(() => problem(missing)))
  if (info.type !== "File") return yield* problem(missing)
  return yield* process.platform !== "win32" && (info.mode & 0o100) === 0
    ? Effect.fail(problem("its executable may not be run"))
    : Effect.void
})

/**
 * How long a browser asked for its version on `platform` may take to say it,
 * its file's read and its start included: 10 s, or 30 s on Windows, where
 * reading it starts the browser itself, which a slow machine took past 10 s
 * to do.
 */
export const versionLimitOn = (platform: NodeJS.Platform): Duration.Duration =>
  Duration.seconds(platform === "win32" ? 30 : 10)

/**
 * How long a browser asked for its version may take to say it
 * (`versionOf`): this system's, `versionLimitOn`. Users have no setting for
 * it; a test of what the limit does gives a shorter one, so that a browser
 * of its own can answer on either side of it in a case's time.
 */
export const VersionLimit = Context.Reference<Duration.Duration>("xrio/xrio/BrowserBuilds/VersionLimit", {
  defaultValue: () => versionLimitOn(process.platform)
})

/**
 * How `Browser.launch` starts the browser at `executablePath` as the Engine
 * does: headless, in a fresh temporary profile, with the environment a
 * browser is given and no other, within `startTimeout` to answer.
 */
const launchOptions = (executablePath: string, startTimeout: Duration.Duration): Browser.LaunchOptions => ({
  executablePath,
  headless: true,
  screen: { width: 1920, height: 1080 },
  webRtcPolicy: "disable_non_proxied_udp",
  environment: Browser.environmentFrom(process.env),
  startTimeout
})

/**
 * Starts the browser at `executablePath` (`launchOptions`) for `use`, within
 * `startTimeout` to answer; closed whatever `use` gives.
 */
const launchedFor = Effect.fn("BrowserBuilds.launchedFor")(function*<A, E, R>(
  executablePath: string,
  startTimeout: Duration.Duration,
  use: (browser: Browser.Browser) => Effect.Effect<A, E, R>
) {
  return yield* Effect.scoped(Effect.flatMap(Browser.launch(launchOptions(executablePath, startTimeout)), use))
})

/**
 * The version of the browser at `executablePath`, its four numbers, such as
 * `156.0.8078.80`, with the environment a browser is given
 * (`Browser.environmentFrom`) and no other, since it has yet to show it is
 * one. On Linux and macOS, as it says when asked with `--version`, as
 * `Chromium 156.0.8078.80`, without starting as a browser
 * (`askedVersion`). On Windows, where Chromium answers `--version` only on
 * POSIX systems, and otherwise starts as a browser, with its user's own
 * profile where none is named, as it says over its pipes once started as the
 * Engine starts it, in a fresh temporary profile (`startedVersion`).
 *
 * Said within `VersionLimit`, or refused: a deadline that covers a read of
 * the program's file before it is started, so that a program on a share
 * that stalls is refused without being started, and its start up to its
 * answer, but not its close, which runs after, so that a browser that
 * answers in time and closes slowly is not refused. A share that stalls
 * between that read and the start, which Node makes before it returns, is
 * waited for past the deadline. On Linux, a browser the dynamic loader
 * cannot start, for a shared library this system lacks, is refused with
 * `LibrariesMissing`, naming each it lacks (`missingLibraries`).
 */
export const versionOf = Effect.fn("BrowserBuilds.versionOf")(function*(executablePath: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const nothing: Said = { stdout: "", stderr: "" }
  const limit = yield* VersionLimit
  const said = yield* Effect.scoped(
    Effect.gen(function*() {
      yield* fileSystem.access(executablePath)
      return process.platform === "win32"
        ? { stdout: yield* startedVersion(executablePath), stderr: "" }
        : yield* askedVersion(executablePath)
    }).pipe(Effect.timeoutOption(limit))
  ).pipe(Effect.map(Option.getOrElse(() => nothing)), Effect.orElseSucceed(() => nothing))
  const version = /\b(\d+\.\d+\.\d+\.\d+)\b/u.exec(said.stdout)?.[1]
  if (version === undefined || !Schema.is(ReleaseList.BuildVersion)(version)) {
    const first = process.platform === "linux" ? loaderMissing(said.stderr) : undefined
    if (first !== undefined) {
      return yield* new LibrariesMissing({ executablePath, libraries: yield* missingLibraries(executablePath, first) })
    }
    return yield* problem(`The browser ${executablePath} does not say its version`)
  }
  return version
})

/** What a browser asked for its version wrote: on standard output where it ended 0, and on standard error. */
interface Said {
  readonly stdout: string
  readonly stderr: string
}

/**
 * What the browser at `executablePath` says over its pipes, started
 * (`launchOptions`), open until the scope closes: given no deadline of its
 * own, as `versionOf`'s holds the whole read.
 */
const startedVersion = Effect.fn("BrowserBuilds.startedVersion")(function*(executablePath: string) {
  const browser = yield* Browser.launch(launchOptions(executablePath, Duration.infinity))
  return browser.version.product
})

/**
 * What the browser at `executablePath` writes when asked with `--version`:
 * its standard output once it has ended 0, or nothing, and its standard
 * error, where the system's dynamic loader says why it could not start it.
 */
const askedVersion = Effect.fn("BrowserBuilds.askedVersion")(function*(executablePath: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const handle = yield* spawner.spawn(
    ChildProcess.make(executablePath, ["--version"], {
      stdin: "ignore",
      env: Browser.environmentFrom(process.env),
      extendEnv: false
    })
  )
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [
      handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
      handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
      handle.exitCode
    ],
    { concurrency: 3 }
  )
  return { stdout: exitCode === 0 ? stdout : "", stderr }
})

/**
 * The browser at `executablePath` cannot start because this Linux system
 * lacks shared libraries it links against, `libraries`, as server installs
 * and container images do; desktop systems have them.
 */
class LibrariesMissing extends Schema.TaggedError<LibrariesMissing>()("LibrariesMissing", {
  executablePath: Schema.String,
  libraries: Schema.Array(Schema.String)
}) {
  /** Which libraries are missing, and how to get them, as the end of a line that names the browser before it. */
  get reason() {
    return `this system lacks the shared libraries it needs: ${this.libraries.join(", ")}. Desktop systems have them; `
      + `on Ubuntu 24.04, install them as root with: apt-get update && apt-get install -y --no-install-recommends ${
        browserPackages.join(" ")
      }. Other systems may name some of these packages otherwise. On a server, the Docker image ghcr.io/xrio-ai/xrio `
      + "brings them"
  }

  override get message() {
    return `The browser ${this.executablePath} cannot start: ${this.reason}`
  }
}

/**
 * The Ubuntu 24.04 packages of the shared libraries Xrio Browser for Linux
 * links against that a server or a container image may lack: the ones Xrio's
 * Docker image installs, which a test holds to its Dockerfile.
 */
export const browserPackages = [
  "libasound2t64",
  "libatk-bridge2.0-0t64",
  "libatk1.0-0t64",
  "libatspi2.0-0t64",
  "libcairo2",
  "libcups2t64",
  "libdbus-1-3",
  "libexpat1",
  "libgbm1",
  "libglib2.0-0t64",
  "libnspr4",
  "libnss3",
  "libpango-1.0-0",
  "libx11-6",
  "libxcb1",
  "libxcomposite1",
  "libxdamage1",
  "libxext6",
  "libxfixes3",
  "libxkbcommon0",
  "libxrandr2"
]

/**
 * The library the dynamic loader says, in `stderr`, it could not load as it
 * started a program, as glibc's says it: `error while loading shared
 * libraries: libnss3.so: cannot open shared object file`. It names the first
 * it found missing alone.
 */
export const loaderMissing = (stderr: string) =>
  /error while loading shared libraries: ([^\s:]+): cannot open shared object file/u.exec(stderr)?.[1]

/** The libraries `ldd`'s output, `stdout`, lists as missing, `<name> => not found`, in its order. */
export const lddMissing = (stdout: string) =>
  Array.from(stdout.matchAll(/^\s*(\S+) => not found$/gmu), (match) => match[1]).filter((name) => name !== undefined)

/**
 * Every library the program at `executablePath` links against that this
 * system lacks, `first`, the one the loader named, before the rest, as `ldd`
 * lists them (`name => not found`); `first` alone where `ldd` cannot run or
 * lists none. `ldd` is the one `PATH` finds, given `PATH` alone, as `tar`
 * is (`unpacker`).
 */
const missingLibraries = Effect.fn("BrowserBuilds.missingLibraries")(function*(executablePath: string, first: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const listed = yield* Effect.scoped(Effect.gen(function*() {
    const handle = yield* spawner.spawn(
      ChildProcess.make("ldd", [executablePath], {
        stdin: "ignore",
        stderr: "ignore",
        env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
        extendEnv: false
      })
    )
    const [stdout] = yield* Effect.all([handle.stdout.pipe(Stream.decodeText(), Stream.mkString), handle.exitCode], {
      concurrency: 2
    })
    return lddMissing(stdout)
  })).pipe(
    Effect.timeoutOption(versionLimitOn("linux")),
    Effect.map(Option.getOrElse(() => [])),
    Effect.orElseSucceed(() => [])
  )
  return [...new Set([first, ...listed])]
})

/**
 * The `tar` an install unpacks with, and the environment it is given, so
 * that no variable of the user's, as `TAR_OPTIONS`, changes how it unpacks.
 * On Windows, the system's own, `tar.exe` by its full path in the system
 * folder as Windows gives it (`WindowsSystem.systemFolder`): a `tar` that
 * `PATH` finds first there may be another, as the GNU tar of Git for
 * Windows, which reads the drive letter of an archive's path as a remote
 * host to connect to. It is given no variable of `xrio`'s own; Node's launch
 * there adds those of this process's that a Windows program needs to start,
 * such as `SystemRoot` and `PATH`, where the environment lacks them, and
 * `TAR_OPTIONS` is none of them. Elsewhere, the one `PATH` finds, given
 * `PATH` alone.
 */
const unpacker = Effect.fn("BrowserBuilds.unpacker")(function*() {
  if (process.platform !== "win32") {
    return { command: "tar", env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" } }
  }
  const folder = yield* WindowsSystem.systemFolder().pipe(
    Effect.mapError((error) => problem(`it could not be unpacked: ${error.reason}`))
  )
  return { command: win32.join(folder, "tar.exe"), env: {} }
})

/**
 * Runs `tar` (`unpacker`) to unpack `archive` into `folder`, which tells
 * the archive's compression from its first bytes.
 */
const unpack = Effect.fn("BrowserBuilds.unpack")(function*(archive: string, folder: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const { command, env } = yield* unpacker()
  const failure = yield* Effect.scoped(Effect.gen(function*() {
    const handle = yield* spawner.spawn(
      ChildProcess.make(command, ["-xf", archive, "-C", folder], {
        stdin: "ignore",
        stdout: "ignore",
        env,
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
 * Why an install stops, before it downloads anything, where the `xz` command
 * cannot run on Linux (`xzRuns`).
 */
export const xzMissing = "its archive is unpacked with the xz command, which could not run: install the package "
  + "xz-utils on Debian and Ubuntu, or xz on Fedora and Alpine, and run the command again"

/**
 * An install stopped before it made or downloaded anything, as the `xz`
 * command could not run on Linux (`xzRuns`): its own error, so that
 * `xrio browser update` ends at once, fetching no location database either.
 */
class XzMissing extends Schema.TaggedError<XzMissing>()("XzMissing", {
  /** The version of the build not installed. */
  version: Schema.String,
  /** Whether `xrio` ran a browser before, which the install kept (`InstallOptions.running`). */
  running: Schema.Boolean
}) {
  override get message() {
    return notInstalled(this.version, xzMissing, this.running)
  }
}

/**
 * Whether the `xz` command runs, as `tar` runs it to unpack a build's archive
 * on Linux, where Xrio Browser's archives are xz archives and minimal images,
 * such as Ubuntu's for containers, lack the command: the one `PATH` finds,
 * with the environment `tar` is given (`unpacker`), asked its version.
 * Elsewhere `tar` reads xz itself, and this is not asked.
 */
const xzRuns = Effect.fn("BrowserBuilds.xzRuns")(function*() {
  if (process.platform !== "linux") return true
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const { env } = yield* unpacker()
  return yield* Effect.scoped(Effect.gen(function*() {
    const handle = yield* spawner.spawn(
      ChildProcess.make("xz", ["--version"], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
        env,
        extendEnv: false
      })
    )
    return (yield* handle.exitCode) === 0
  })).pipe(Effect.orElseSucceed(() => false))
})

/**
 * A build's folder of its own, `<version>-<token>`, for a build of a version
 * whose folder is there already, as one an Engine may still run, which is
 * kept.
 */
const besideName = (version: string) => `${version}-${randomBytes(6).toString("hex")}`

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
 * How long an install's change to a file or folder of its own, its folder's
 * rename or a removal, is tried again while Windows refuses it as held, on
 * Windows.
 */
const heldLimit = Duration.seconds(10)

/** The first pause between those tries, which doubles after each, up to `longestPause`. */
const firstPause = Duration.millis(50)

/** The longest pause between those tries. */
const longestPause = Duration.seconds(1)

/** A change Windows refused as held for all of `heldLimit`, with the last refusal's message. */
class HeldPastLimit extends Schema.TaggedError<HeldPastLimit>()("HeldPastLimit", {
  message: Schema.String
}) {}

/**
 * Runs `attempt`, a change to a file or folder of the install's own. On
 * Windows, such a change fails `EPERM`, `EACCES` or `EBUSY` while another
 * program has the file, or a file in the folder, open, as a scanner can for
 * a moment after the build it just unpacked has run. There, an attempt that
 * fails so is tried again after a pause that doubles from `firstPause` to
 * `longestPause`, each cut to the time left, while less than `heldLimit` has
 * passed since the first try, on a clock that only goes forward
 * (`SteadyClock`), read again after each pause, so that no try starts at or
 * past it, however late a pause ends; then it fails with `HeldPastLimit`,
 * which carries the last refusal's message. Any other failure, and any
 * failure elsewhere, fails at once. Each pause runs through `pause`, so that
 * a caller in a step a stop does not cut can let a stop end the wait,
 * between tries; by default, they run as they are.
 */
const whileHeld = Effect.fn("BrowserBuilds.whileHeld")(function*<A, R>(
  attempt: Effect.Effect<A, PlatformError.PlatformError, R>,
  pause: (wait: Effect.Effect<void>) => Effect.Effect<void> = (wait) => wait
) {
  const deadline = (yield* SteadyClock.now) + Duration.toMillis(heldLimit)
  let next = Duration.toMillis(firstPause)
  for (;;) {
    const tried = yield* Effect.result(attempt)
    if (Result.isSuccess(tried)) return tried.success
    const { failure } = tried
    const held = process.platform === "win32"
      && (failure.reason._tag === "PermissionDenied" || failure.reason._tag === "Busy")
    if (!held) return yield* failure
    const timedOut = new HeldPastLimit({ message: failure.message })
    const left = deadline - (yield* SteadyClock.now)
    if (left <= 0) return yield* timedOut
    yield* pause(Effect.sleep(Duration.millis(Math.min(next, left))))
    // Read again, as a pause can end late.
    if ((yield* SteadyClock.now) >= deadline) return yield* timedOut
    next = Math.min(next * 2, Duration.toMillis(longestPause))
  }
})

/**
 * Why the rename of `from`, the install's own `.installing-` folder, failed
 * as Windows held it past the wait, with the system's `reason`: the folder,
 * which `xrio` made, as a path it holds (`heldPath`), on `platform`, this
 * process's by default, and the wait and the reason as texts, cleaned.
 */
export const renameRefused = (from: string, reason: string, platform: NodeJS.Platform = process.platform): OwnLine => [
  "Windows refused to rename ",
  heldPath(from, platform),
  ` for ${Duration.format(heldLimit)}, as it does while another program, such as a scanner, holds a file in it: `
  + reason
]

/**
 * Renames `from`, a folder of the install's own, to `to`, waiting out
 * another program's hold on a file in it on Windows (`whileHeld`). Past the
 * wait, it fails with the last error, saying that Windows refused the rename
 * for that long, as it does while another program holds a file in the
 * folder. Each pause runs through `pause`, so that a caller in a step a stop
 * does not cut can let a stop end the wait, between tries, when nothing has
 * been renamed.
 */
export const renameWhenFree = Effect.fn("BrowserBuilds.renameWhenFree")(function*(
  from: string,
  to: string,
  pause: (wait: Effect.Effect<void>) => Effect.Effect<void>
) {
  const fileSystem = yield* FileSystem.FileSystem
  return yield* whileHeld(fileSystem.rename(from, to), pause).pipe(
    Effect.catchTag("HeldPastLimit", (held) => Effect.fail(problemNaming(renameRefused(from, held.message))))
  )
})

/** What an install says of another that holds the browser directory's lock longer than it waits. */
const busy = "another install is installing a build"

/** How long an install waits for another's to publish its build before it gives up, by default. */
const lockWait = Duration.seconds(30)

/**
 * Starts the browser at `executablePath` as the Engine does (`Browser.launch`),
 * headless, with the environment a browser is given and no other, and closes
 * it once it has answered: it must answer, say it is `version`, and answer
 * the probe the Engine tells Xrio Browser by (`PersonaBuilds.isXrioBrowser`),
 * each within `startTimeout`, so that the next Engine starts with it.
 */
const startsAs = Effect.fn("BrowserBuilds.startsAs")(function*(
  executablePath: string,
  version: string,
  startTimeout: Duration.Duration
) {
  const started = yield* launchedFor(
    executablePath,
    startTimeout,
    (browser) =>
      Effect.map(
        PersonaBuilds.isXrioBrowser(browser.connection, startTimeout),
        (xrio) => ({ says: Browser.versionOfProduct(browser.version.product), xrio })
      )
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
   * one this release runs, and, of its version, not a build that `order`
   * lists after this one (`ReleaseList.standsFor`).
   */
  readonly keeps?: ((installed: Default) => boolean) | undefined
  /**
   * The identifiers the release list gives the build's version, in its
   * order, newest first (`ReleaseList.ListedBuilds.inOrder`), by which the
   * default `keeps` tells a rebuild from the build it replaces: none by
   * default, with which a default of the build's version is kept, whatever
   * its identifier.
   */
  readonly order?: ReadonlyArray<string> | undefined
  /**
   * Who makes it the default, where not a command: `autoUpdate`, which the
   * default file then says, with when, read while the lock is held right
   * before the file is written (`Current.madeDefaultBy`), so that what says
   * it is the switch itself.
   */
  readonly madeDefaultBy?: MadeDefaultBy | undefined
  /**
   * Run right after the default file's rename makes this build the default,
   * in the same step a stop does not cut, and only where this install made
   * that switch: so that a caller stopped after it can tell its own switch
   * from another install's of the same build, which leaves the same default.
   */
  readonly whenSwitched?: Effect.Effect<void> | undefined
  /**
   * Whether `xrio` ran a browser before, a default build or one a setting
   * names, which the install leaves as it is: its failure says it kept that
   * one only where there was one. Yes by default.
   */
  readonly running?: boolean | undefined
}

/**
 * Opens `directory` to hold builds, as the state directory is opened
 * (`Storage.openStateDirectory`): refused when it exists and is not this
 * user's own, or other users may write in it, before its permissions are
 * changed, so that an install never makes what it holds private, and so
 * trusted; then made, with any folder above it that is missing, and, on
 * Linux and macOS, made private. On Windows a folder that was there is
 * never changed, and is refused unless it is private already. Gives its
 * resolved path. What opening it made or changed stays, whatever the
 * install does next: an empty folder, or one made private.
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
 * `select` and `install` then give. A default that cannot be read, or that
 * `current` refuses, is replaced; on Windows one whose folder is not private
 * never reaches here, as the browser directory's open, which walks all it
 * holds, refuses it first.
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
 * the old build or the new one whole, and, where `madeDefaultBy` names
 * `autoUpdate`, that it made it the default and when, the time read right
 * before the file is written. The scratch file is removed whatever ends it.
 */
const pointTo = Effect.fn("BrowserBuilds.pointTo")(function*(
  resolved: string,
  defaultFile: string,
  name: string,
  record: FolderRecord,
  madeDefaultBy?: MadeDefaultBy
) {
  const fileSystem = yield* FileSystem.FileSystem
  const pointer = joinedAsWritten(resolved, OwnFiles.scratchName("current"))
  const { executable, version } = record
  const text = JSON.stringify({
    version,
    build: record.build,
    sha256: record.sha256,
    ...(name === version ? {} : { folder: name }),
    executable,
    ...(madeDefaultBy === undefined
      ? {}
      : { madeDefaultBy, madeDefaultAt: DateTime.formatIso(yield* DateTime.now) })
  })
  yield* Effect.andThen(
    OwnFiles.writeSynced(pointer, new TextEncoder().encode(`${text}\n`)),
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
  /** Whether `xrio` ran a browser before, which a failure keeps and says it kept (`InstallOptions.running`). */
  readonly running?: boolean | undefined
}

/**
 * Makes `found`, a build `findInstalled` found in `directory`, the one this
 * release runs by default, downloading nothing. The directory is opened as an
 * install opens it (`openForBuilds`). While this install alone holds its lock
 * (`OwnFiles.whileLocked`), the default is read again, and one that `options.keeps`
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
  return yield* OwnFiles.whileLocked(
    resolved,
    ".lock",
    options.lockWait ?? lockWait,
    busy,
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
      problemAfter(
        `Xrio Browser ${record.version} was not made the default${
          options.running === false ? "" : ", and the build xrio ran is kept"
        }: `,
        error
      )
    )
  )
})

/** How long a build has to start and answer, as the Engine gives a browser by default. */
const startTimeout = Duration.seconds(30)

/**
 * Installs the build `version` from `usable`, its download and the URL it is
 * at, which the list at `listUrl` named, in `directory`, and makes it the
 * build `xrio` runs by default, only once all of it has been checked:
 *
 * - On Linux, where `tar` unpacks the archive with the `xz` command, an
 *   install where that command cannot run is refused before anything is
 *   made or downloaded (`xzRuns`), naming the package that provides it.
 * - The browser directory is opened as the state directory is
 *   (`openForBuilds`), on one resolution: refused when it exists and is not
 *   this user's own, or other users may write in it, and otherwise made, if
 *   missing, and private, and every later step takes the resolved path.
 * - The archive is saved there, held to the length the list gives and hashed
 *   as it comes. Only an archive whose length and SHA-256 are the list's is
 *   unpacked, into a folder of its own.
 * - Its executable must resolve, links followed, to a file inside that folder
 *   that this user may run, say, asked, the version the list gives
 *   (`versionOf`), off Windows, where asking starts it, carry, where Sessions present Personas, a Persona library
 *   for that version that this release reads and whose entries pass its
 *   checks (`PersonaBuilds.buildLibrary`), and start as the Engine starts a
 *   browser and say it again (`startsAs`). The folder is then made this
 *   user's alone, whatever the archive said of its top, and its record
 *   (`recordName`) written in it.
 * - Then, while this install alone holds the folder's lock
 *   (`OwnFiles.whileLocked`), the build this release runs by default is read
 *   again: one that `options.keeps` keeps, by default a build as new or newer
 *   that this release runs (`runnable`, by `ReleaseList.standsFor`), and, of
 *   this build's version, not one that `options.order` lists after this one,
 *   as another install may have made it, is kept, and this one left; any other
 *   is installed over, its folder kept. Otherwise the folder takes the
 *   build's version as its name, or, where a folder of that version is there
 *   already, a name of its own beside it, and this release's default file
 *   (`currentName`) names it, its build's identifier and its archive's
 *   SHA-256 (`pointTo`), each by a rename, all as one step a stop does not
 *   cut. On Windows, the folder's rename waits out another program, such as
 *   a scanner, that holds a file in it, for up to 10 seconds, and then
 *   fails, saying that Windows refused it (`renameWhenFree`); a stop ends
 *   that wait. The default of a release that runs other builds, or of one on
 *   another platform, is left as it is. So an install that fails or is
 *   stopped leaves `xrio` running the old build or the new one whole, never
 *   part of one. A loss of power soon after can still leave the build's own
 *   files unwritten, as `tar` does not sync them.
 *
 * A build whose library this release cannot use fails with
 * `BuildLibraryRefused`, anything else with a problem that says why. Whatever
 * fails, or stops it, the archive and the unpacked folder are deleted, and so
 * is the folder this install placed if it never became current, while the
 * lock is still held; the build `xrio` ran is kept, which the failure says
 * only where `options.running` says there was one. On Windows, each of these
 * removals waits out another program, such as a scanner, that holds a file
 * in it, for up to 10 seconds, as the rename does (`whileHeld`), but after
 * a stop, where each is tried once, so that the stop ends at once. Of the
 * archive and the unpacked folder, each it cannot show gone, as a folder
 * another program still holds a file in on Windows, or one on a share that
 * stopped answering, a warning names, for the user to delete once no program
 * holds it: no later install can tell it from one that an install still
 * running uses. What opening the browser directory made or changed stays
 * (`openForBuilds`). Every build already installed stays, a build a default
 * file names that cannot be run among them, since an Engine still running may
 * be running one. Gives the executable's path, the version `xrio` now runs,
 * and whether another install made it current meanwhile.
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
  const running = options.running ?? true
  // Before anything is made or downloaded: unpacking needs it.
  if (!(yield* xzRuns())) return yield* new XzMissing({ version, running })
  // Resolved once: refused if others may write in it, before it is made private, or on Windows unless it is.
  const resolved = yield* openForBuilds(directory)
  const archive = joinedAsWritten(resolved, OwnFiles.scratchName("download"))
  const unpacked = joinedAsWritten(resolved, OwnFiles.scratchName("installing"))
  const record: FolderRecord = {
    version,
    build: listed.build,
    sha256: listed.sha256,
    executable: listed.executable
  }
  const folderOf = (name: string) => joinedAsWritten(resolved, name)
  // Each of this install's own, whole, a folder in it unpacked without its user's write permission among them, once
  // the install has ended with `exit`; waiting out another program's hold on a file in it on Windows (`whileHeld`),
  // as a scanner's on the build that just ran, but after a stop, which it does not hold up. Gives whether it is gone:
  // removed, or, where the removal failed, read as not there.
  const removed = (path: string, exit: Exit.Exit<unknown, unknown>) => {
    const remove = fileSystem.remove(path, { recursive: true, force: true })
    const whole = remove.pipe(Effect.catch(() => Effect.andThen(makeRemovable(path), remove)))
    return (Exit.hasInterrupts(exit) ? whole : whileHeld(whole)).pipe(
      Effect.as(true),
      Effect.catch(() => fileSystem.exists(path).pipe(Effect.map((there) => !there), Effect.orElseSucceed(() => false)))
    )
  }
  return yield* Effect.gen(function*() {
    yield* VerifiedDownload.download(url, listUrl, archive, listed, { quiet: options.quietLimit })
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
      executableIn(unpacked, listed.executable),
      top,
      "its archive holds no executable where the list says"
    )
    yield* runnableFile(executable, "its archive holds no executable where the list says")
    // Asked without starting it, off Windows; on Windows, where a build answers `--version` by starting, its
    // version is the one it says started, which `startsAs` checks, from an archive the list's SHA-256 holds.
    if (process.platform !== "win32") {
      const says = yield* versionOf(executable).pipe(
        Effect.mapError((error) =>
          problem(
            error._tag === "LibrariesMissing"
              ? `its browser cannot start: ${error.reason}`
              : "its browser does not say its version"
          )
        )
      )
      if (says !== version) return yield* problem(`its browser says it is ${says}, where the list gives ${version}`)
    }
    // As the Engine loads it when the browser starts, by the resolved path the default gives it (`current`), so
    // that no build is installed whose Sessions could not start.
    if (PersonaBuilds.presentsPersonasOn(process.platform)) {
      yield* PersonaBuilds.buildLibrary(executable, version).pipe(
        Effect.mapError((error) =>
          new BuildLibraryRefused({
            version,
            reason: `its Persona library is not one this release of xrio can use: ${basename(error.entry)}: `
              + error.reason,
            content: error.content,
            running
          })
        )
      )
    }
    yield* startsAs(executable, version, options.startTimeout ?? startTimeout)
    yield* fileSystem.chmod(unpacked, 0o700)
    yield* OwnFiles.writeSynced(
      joinedAsWritten(unpacked, recordName),
      new TextEncoder().encode(`${JSON.stringify(record)}\n`)
    )
    return yield* OwnFiles.whileLocked(
      resolved,
      ".lock",
      options.lockWait ?? lockWait,
      busy,
      Effect.gen(function*() {
        const kept = yield* keptDefault(
          resolved,
          runnable,
          options.keeps ??
            ((installed) =>
              ReleaseList.standsFor(runnable, installed, { version, build: listed.build }, options.order ?? []))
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
        return yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function*() {
            // Its pauses alone may be stopped: no try has renamed anything then.
            yield* renameWhenFree(unpacked, folder, restore)
            placed = true
            yield* pointTo(resolved, defaultFile, name, record, options.madeDefaultBy)
            published = true
            yield* options.whenSwitched ?? Effect.void
            return {
              executablePath: executableIn(folder, listed.executable),
              current: version,
              madeCurrentByAnother: false
            }
          })
        ).pipe(
          // Undone, while the lock is still held, only where this install placed its folder and the switch was not
          // made: the folder is this install's own, which nothing names.
          Effect.onExit((exit) => placed && !published ? Effect.asVoid(removed(folder, exit)) : Effect.void)
        )
      })
    )
  }).pipe(
    Effect.catchTag("PlatformError", (error) => Effect.fail(problem(error.message))),
    Effect.mapError((error) =>
      error._tag === "BuildLibraryRefused" ? error : problemAfter(notInstalled(version, "", running), error)
    ),
    Effect.onExit((exit) =>
      Effect.gen(function*() {
        const scratch = [archive, unpacked]
        const gone = yield* Effect.forEach(scratch, (path) => removed(path, exit))
        const left = scratch.filter((_, index) => !gone[index])
        if (left.length > 0) {
          yield* Effect.logWarning(
            `${left.join(" and ")} could not be shown deleted, as while another program, such as a scanner, holds a `
              + `file in it, or the browser directory cannot be read: delete it once it can be`
          )
        }
      })
    )
  )
})
