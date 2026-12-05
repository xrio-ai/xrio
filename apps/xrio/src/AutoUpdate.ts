// SPDX-License-Identifier: AGPL-3.0-only
/**
 * `autoUpdate`: an Engine that `xrio serve` runs, with the setting on and
 * the build this release runs by default as its browser, installs the newer
 * security build its release check hands it (`ReleaseCheck.Update`) in the
 * browser directory, as `xrio browser update` installs one
 * (`BrowserBuilds.install`), and the next Engine that starts runs it. The
 * Engine's own browser, and every Session on it, keep the build they run,
 * which stays on disk: no build is replaced under an open Session. The last
 * install it made is recorded in the state directory (`lastInstall`), which
 * `GET /v1/engine` and `xrio status` give.
 */
import { type Engine, type ReleaseCheck, ReleaseList, SessionPool, Storage } from "@xrio-dev/engine"
import { DateTime, Duration, Effect, FileSystem, Option, type Path, Result, Schema } from "effect"
import type { ChildProcessSpawner } from "effect/process"
import { randomUUID } from "node:crypto"
import { AutoUpdateInstall } from "xrio-contract"
import * as BrowserBuilds from "./BrowserBuilds.ts"
import { joinedAsWritten } from "./Folders.ts"
import { printableLine } from "./Output.ts"
import * as OwnFiles from "./OwnFiles.ts"
import { browserDirectoryOf, describeSource, type Reads } from "./Settings.ts"

/**
 * The file in the state directory where `autoUpdate` keeps what it did
 * (`Kept`): read by `lastInstall`, and written only while the state
 * directory's record lock is held (`whileRecording`).
 */
const recordName = "auto-update.json"

/** The record lock, a file of `OwnFiles.whileLocked`'s in the state directory. */
const recordLock = ".auto-update.lock"

/** The start of the name of each scratch file a write of the record makes beside it (`ready`). */
const scratchStart = `.${recordName}.`

/** How long another Engine's hold of the record lock is waited for. */
const recordLockWait = Duration.seconds(30)

/**
 * What `autoUpdate` keeps in the state directory, in one file: the last
 * install it began, by the claim of the day's read it was handed under and
 * the build's version, so that a build is tried once for each claim
 * whichever Engine, and however many, are handed it under that claim; and
 * the last install it made (`AutoUpdateInstall`), which `GET /v1/engine`
 * gives.
 */
const Kept = Schema.Struct({
  attempt: Schema.optionalKey(Schema.Struct({ claim: Schema.Int, version: ReleaseList.BuildVersion })),
  install: Schema.optionalKey(AutoUpdateInstall)
})
type Kept = typeof Kept.Type

const KeptText = Schema.fromJsonString(Kept)
const decodeKept = Schema.decodeUnknownOption(KeptText)

/** The record in the state directory cannot be read, written or locked, and why. */
class RecordProblem extends Schema.TaggedError<RecordProblem>()("RecordProblem", { message: Schema.String }) {}

/** The state directory could not record an install, as `error` says. */
const unrecorded = (error: { readonly message: string }) =>
  new RecordProblem({ message: `the state directory cannot record it: ${error.message}` })

/**
 * What `stateDirectory`, the state directory as the Engine's Storage opened
 * it, keeps of `autoUpdate` (`Kept`): nothing where there is no record, or
 * where it cannot be read (`OwnFiles.readOwn`) or is not one, which the next
 * write replaces.
 */
const readKept = Effect.fn("AutoUpdate.readKept")(
  function*(stateDirectory: string) {
    const text = yield* OwnFiles.readOwn(joinedAsWritten(stateDirectory, recordName))
    return Option.getOrElse(Option.flatMap(text, decodeKept), (): Kept => ({}))
  },
  Effect.orElseSucceed((): Kept => ({}))
)

/**
 * Writes `kept` whole to a scratch file of its own in `stateDirectory`,
 * created `0600`, and gives that file's path and the step that renames it in
 * place of the record, so that a reader finds one record whole. A scratch
 * file whose write failed is removed.
 */
const ready = Effect.fn("AutoUpdate.ready")(function*(stateDirectory: string, kept: Kept) {
  const fileSystem = yield* FileSystem.FileSystem
  const scratch = joinedAsWritten(stateDirectory, `${scratchStart}${randomUUID()}`)
  const text = yield* Schema.encodeEffect(KeptText)(kept)
  yield* fileSystem.writeFileString(scratch, `${text}\n`, { flag: "wx", mode: Storage.privateFile }).pipe(
    Effect.andThen(fileSystem.chmod(scratch, Storage.privateFile)),
    Effect.onError(() => Effect.ignore(fileSystem.remove(scratch, { force: true })))
  )
  return { scratch, put: fileSystem.rename(scratch, joinedAsWritten(stateDirectory, recordName)) }
})

/**
 * Runs `effect` while this Engine alone holds the record lock of
 * `stateDirectory` (`OwnFiles.whileLocked`), once every scratch file a write
 * of the record left there is removed: every write is made under the lock,
 * so one found while it is held was left by an Engine stopped in between.
 */
const whileRecording = <A, E, R>(stateDirectory: string, effect: Effect.Effect<A, E, R>) =>
  OwnFiles.whileLocked(
    stateDirectory,
    recordLock,
    recordLockWait,
    "another Engine's autoUpdate is writing its record",
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const names = yield* fileSystem.readDirectory(stateDirectory).pipe(
        Effect.orElseSucceed((): ReadonlyArray<string> => [])
      )
      yield* Effect.forEach(
        names.filter((name) => name.startsWith(scratchStart)),
        (name) => Effect.ignore(fileSystem.remove(joinedAsWritten(stateDirectory, name), { force: true })),
        { discard: true }
      )
      return yield* effect
    })
  )

/**
 * The last install `autoUpdate` made on `stateDirectory`, the state
 * directory as the Engine's Storage opened it, as it recorded it
 * (`Kept.install`), or none where it has made none, or where its record
 * cannot be read or is not one.
 */
export const lastInstall = Effect.fn("AutoUpdate.lastInstall")(function*(stateDirectory: string) {
  return Option.fromNullishOr((yield* readKept(stateDirectory)).install)
})

/**
 * Records in `stateDirectory` that an install of `update` begins under its
 * claim (`Kept.attempt`), keeping the last install recorded, unless the
 * record names this build under this claim already, as after an install of
 * it that failed in this Engine or another: gives whether it begins.
 */
const begin = Effect.fn("AutoUpdate.begin")(function*(stateDirectory: string, update: ReleaseCheck.Update) {
  return yield* whileRecording(
    stateDirectory,
    Effect.gen(function*() {
      const kept = yield* readKept(stateDirectory)
      if (kept.attempt?.claim === update.claim && kept.attempt.version === update.version) return false
      const { put } = yield* ready(stateDirectory, {
        ...kept,
        attempt: { claim: update.claim, version: update.version }
      })
      yield* put
      return true
    })
  )
})

/** The list's download of a build handed to install cannot be used, and why. */
class NotInstallable extends Schema.TaggedError<NotInstallable>()("NotInstallable", {
  message: Schema.String
}) {}

/**
 * Installs `update` in `directory` and makes it the build this release runs
 * by default: nothing where that build stands for it already
 * (`ReleaseList.standsFor`), as one an earlier day's install, another
 * Engine's or `xrio browser update` installed; nothing either where the
 * record in `stateDirectory` names this build under this claim, as begun
 * already (`begin`), so that a build that fails is downloaded once for each
 * claim, however many Engines start under it; otherwise its download, as the
 * list gives it, through `BrowserBuilds.install`, which checks its length
 * and SHA-256 before anything of it is unpacked, and that it starts as the
 * Engine starts a browser, and removes no build. The attempt is recorded
 * before anything is downloaded, and a record that cannot be written ends
 * the install there. While the browser directory's lock is held, the record
 * of the install is written whole to a scratch file before the switch, a
 * write that fails ending the install with the default as it was, and put
 * in place after it (`BrowserBuilds.InstallOptions.recordDefault`), which
 * can then fail only by its rename, which is warned of. It says what it
 * installed in a warning, the level `xrio` writes, and so why it installed
 * nothing where the install failed; where a build that stands for it was
 * the default already, or another install made one so meanwhile, it says
 * nothing. Gives the version of the build it made, or found, the default,
 * where it stands for `update`'s, whoever installed it, or none where it
 * installed nothing.
 */
const install = Effect.fn("AutoUpdate.install")(
  function*(directory: string, stateDirectory: string, update: ReleaseCheck.Update) {
    const { list, listUrl, platform, replaces, version } = update
    const runnable = yield* SessionPool.runnableBuilds(process.platform)
    const installed = yield* BrowserBuilds.current(directory, runnable)
    if (Option.isSome(installed) && ReleaseList.standsFor(runnable, installed.value.version, version)) {
      return installed.value.version
    }
    const usable = ReleaseList.downloadOf(list, listUrl, version, platform)
    if (Result.isFailure(usable)) {
      return yield* new NotInstallable({ message: `Xrio Browser ${version} cannot be installed: ${usable.failure}` })
    }
    const fileSystem = yield* FileSystem.FileSystem
    const begun = yield* begin(stateDirectory, update).pipe(Effect.mapError(unrecorded))
    if (!begun) {
      return yield* Effect.as(
        Effect.logDebug(`autoUpdate tried Xrio Browser ${version} under this day's claim already`),
        undefined
      )
    }
    // Readied before the switch, whose failure ends the install, and put in place after it.
    const recordDefault = <A, E, R>(
      made: { readonly version: string; readonly build: string },
      publish: Effect.Effect<A, E, R>
    ) =>
      whileRecording(
        stateDirectory,
        Effect.gen(function*() {
          const kept = yield* readKept(stateDirectory)
          const installedAt = yield* DateTime.now
          const { put, scratch } = yield* ready(stateDirectory, { ...kept, install: { ...made, installedAt } }).pipe(
            Effect.mapError(unrecorded)
          )
          const published = yield* publish.pipe(
            Effect.onError(() => Effect.ignore(fileSystem.remove(scratch, { force: true })))
          )
          yield* put.pipe(
            Effect.catch((error) =>
              Effect.logWarning(`autoUpdate installed Xrio Browser ${version}, and could not record it`).pipe(
                Effect.annotateLogs({ reason: error.message })
              )
            )
          )
          return published
        }).pipe(Effect.uninterruptible)
      ).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem))
    const done = yield* BrowserBuilds.install(directory, version, usable.success, listUrl, runnable, {
      recordDefault
    })
    if (done.madeCurrentByAnother) return done.current
    yield* Effect.logWarning(
      `autoUpdate installed Xrio Browser ${version}, which replaces ${replaces}, at `
        + `${printableLine(done.executablePath)}: xrio runs it from the next Engine that starts`
    ).pipe(Effect.annotateLogs({ version, replacedVersion: replaces }))
    return done.current
  },
  (effect, _directory, _stateDirectory, update) =>
    Effect.catch(
      effect,
      (error) =>
        Effect.as(
          Effect.logWarning("autoUpdate installed nothing, and the build xrio ran is kept").pipe(
            Effect.annotateLogs({ version: update.version, reason: error.message })
          ),
          undefined
        )
    )
)

/**
 * The Engine's options `options`, of an Engine that `xrio serve` runs with
 * the settings `reads`, with `autoUpdate` given to its release check
 * (`ReleaseCheck.ReleaseCheckOptions.autoUpdate`) where the setting is on
 * and no setting names the browser it runs, which is then the build this
 * release runs by default: one installed in the browser directory, where
 * `install` installs the next. Where a setting names the browser, it says
 * in a warning that this Engine installs nothing, and gives `options` as
 * they were. The release check is on wherever `autoUpdate` is, as the
 * settings refuse it otherwise.
 */
export const withAutoUpdate = Effect.fn("AutoUpdate.withAutoUpdate")(function*(
  options: Engine.EngineOptions,
  reads: Pick<Reads, "autoUpdate" | "browser" | "browserDirectory">
) {
  const { releaseCheck } = options
  if (!reads.autoUpdate.value || releaseCheck === undefined) return options
  const { browser } = reads
  if (browser.source._tag !== "Default") {
    yield* Effect.logWarning(
      `autoUpdate installs nothing for this Engine: ${describeSource(browser.names, browser.source)} names the `
        + "browser it runs, which wins over the build xrio installs"
    )
    return options
  }
  const directory = yield* browserDirectoryOf(reads.browserDirectory.value)
  const services = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
  >()
  // The state directory as the Engine's Storage opened it, which the release check gives.
  const autoUpdate = (update: ReleaseCheck.Update) =>
    Effect.flatMap(
      Storage.StateDirectory,
      ({ path }) => install(directory, path, update).pipe(Effect.provideContext(services))
    )
  return { ...options, releaseCheck: { ...releaseCheck, autoUpdate } }
})
