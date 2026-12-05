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
import { DateTime, Effect, FileSystem, Option, type Path, Result, Schema } from "effect"
import type { ChildProcessSpawner } from "effect/process"
import { randomUUID } from "node:crypto"
import { AutoUpdateInstall } from "xrio-contract"
import * as BrowserBuilds from "./BrowserBuilds.ts"
import { joinedAsWritten } from "./Folders.ts"
import { printableLine } from "./Output.ts"
import * as OwnFiles from "./OwnFiles.ts"
import { browserDirectoryOf, describeSource, type Reads } from "./Settings.ts"

/** The file in the state directory that holds the last install `autoUpdate` made (`lastInstall`). */
const recordName = "auto-update.json"

const RecordText = Schema.fromJsonString(AutoUpdateInstall)
const decodeRecord = Schema.decodeUnknownOption(RecordText)

/**
 * Records `made` as the last install `autoUpdate` made on `stateDirectory`,
 * the state directory as the Engine's Storage opened it: whole to a file of
 * its own, created `0600`, then renamed in place of the record before, so
 * that a reader finds one record whole. The file of its own is removed if
 * the rename does not take it.
 */
const record = Effect.fn("AutoUpdate.record")(function*(stateDirectory: string, made: AutoUpdateInstall) {
  const fileSystem = yield* FileSystem.FileSystem
  const file = joinedAsWritten(stateDirectory, recordName)
  const partial = joinedAsWritten(stateDirectory, `.${recordName}.${randomUUID()}`)
  const text = yield* Schema.encodeEffect(RecordText)(made)
  yield* fileSystem.writeFileString(partial, `${text}\n`, { flag: "wx", mode: Storage.privateFile }).pipe(
    Effect.andThen(fileSystem.chmod(partial, Storage.privateFile)),
    Effect.andThen(fileSystem.rename(partial, file)),
    Effect.ensuring(Effect.ignore(fileSystem.remove(partial, { force: true })))
  )
})

/**
 * The last install `autoUpdate` made on `stateDirectory`, the state
 * directory as the Engine's Storage opened it, as it recorded it
 * (`recordName`), or none where it has made none, or where its record
 * cannot be read (`OwnFiles.readOwn`) or is not one.
 */
export const lastInstall = Effect.fn("AutoUpdate.lastInstall")(
  function*(stateDirectory: string) {
    const text = yield* OwnFiles.readOwn(joinedAsWritten(stateDirectory, recordName))
    return Option.flatMap(text, decodeRecord)
  },
  Effect.orElseSucceed(() => Option.none<AutoUpdateInstall>())
)

/** The list's download of a build handed to install cannot be used, and why. */
class NotInstallable extends Schema.TaggedError<NotInstallable>()("NotInstallable", {
  message: Schema.String
}) {}

/**
 * Installs `update` in `directory` and makes it the build this release runs
 * by default, recording that it did in `stateDirectory` in the same step
 * (`record`, `BrowserBuilds.InstallOptions.madeDefault`), a record that
 * cannot be written warned of: nothing where that build stands for it already
 * (`ReleaseList.standsFor`), as one an earlier day's install, another
 * Engine's or `xrio browser update` installed; otherwise its download, as
 * the list gives it, through `BrowserBuilds.install`, which checks its
 * length and SHA-256 before anything of it is unpacked, and that it starts
 * as the Engine starts a browser, and removes no build. It says what it
 * installed in a warning, the level `xrio` writes, and so why it installed
 * nothing where the install failed; where a build that stands for it was
 * the default already, or another install made one so meanwhile, it says
 * nothing. Gives the version of the build the next Engine that starts runs,
 * where it stands for `update`'s, whoever installed it, or none where the
 * install failed.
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
    const services = yield* Effect.context<FileSystem.FileSystem>()
    const madeDefault = (made: { readonly version: string; readonly build: string }) =>
      Effect.flatMap(DateTime.now, (installedAt) => record(stateDirectory, { ...made, installedAt })).pipe(
        Effect.catch((error) =>
          Effect.logWarning(`autoUpdate installed Xrio Browser ${version}, and could not record it`).pipe(
            Effect.annotateLogs({ reason: error.message })
          )
        ),
        Effect.provideContext(services)
      )
    const done = yield* BrowserBuilds.install(directory, version, usable.success, listUrl, runnable, { madeDefault })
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
