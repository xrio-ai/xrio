// SPDX-License-Identifier: AGPL-3.0-only
/**
 * `autoUpdate`: an Engine that `xrio serve` runs, with the setting on and
 * the build this release runs by default as its browser, installs the newer
 * security build its release check hands it (`ReleaseCheck.Update`) in the
 * browser directory, as `xrio browser update` installs one
 * (`BrowserBuilds.install`), and the next Engine that starts runs it. The
 * Engine's own browser, and every Session on it, keep the build they run,
 * which stays on disk: no build is replaced under an open Session. The
 * build's folder records that `autoUpdate` installed it
 * (`BrowserBuilds.lastAutoUpdate`),
 * which `GET /v1/engine` and `xrio status` give.
 */
import { type Engine, type ReleaseCheck, ReleaseList, SessionPool, Storage } from "@xrio-dev/engine"
import { Effect, FileSystem, Option, type Path, Result, Schema } from "effect"
import type { ChildProcessSpawner } from "effect/process"
import * as BrowserBuilds from "./BrowserBuilds.ts"
import { joinedAsWritten } from "./Folders.ts"
import { printableLine } from "./Output.ts"
import { browserDirectoryOf, describeSource, type Reads } from "./Settings.ts"

/** The start of the name of each attempt file in the state directory (`begin`). */
const attemptStart = ".auto-update-attempt-"

/** The attempt file of `version` under `claim`: its name holds both, so that one file is one attempt. */
const attemptName = (claim: number, version: string) => `${attemptStart}${claim}-${version}`

/** The claim an attempt file's name `name` holds, if it is one (`attemptName`). */
const claimOf = (name: string): number | undefined => {
  if (!name.startsWith(attemptStart)) return undefined
  const claim = Number(name.slice(attemptStart.length).split("-")[0])
  return Number.isSafeInteger(claim) ? claim : undefined
}

/** The state directory could not record an attempt, as `error` says. */
class AttemptProblem extends Schema.TaggedError<AttemptProblem>()("AttemptProblem", { message: Schema.String }) {}

/**
 * Begins an install of `update` in `stateDirectory`, the state directory as
 * the Engine's Storage opened it, by making its attempt file
 * (`attemptName`), named by its claim and its version, created `wx` and
 * `0600` before anything is downloaded, with no lock: gives true where this
 * Engine made it, and false where it was there, as after an install of this
 * build under this claim, in this Engine or another, so that a build is
 * tried once for each claim, whichever builds were tried between and
 * however many Engines are handed it at once. Any other failure fails, so
 * that nothing is installed. Then the attempt files of earlier claims are
 * removed, as far as the system lets it. Nothing waits on a file a stopped
 * Engine left.
 */
const begin = Effect.fn("AutoUpdate.begin")(function*(stateDirectory: string, update: ReleaseCheck.Update) {
  const fileSystem = yield* FileSystem.FileSystem
  const made = yield* fileSystem.writeFileString(
    joinedAsWritten(stateDirectory, attemptName(update.claim, update.version)),
    "",
    { flag: "wx", mode: Storage.privateFile }
  ).pipe(
    Effect.as(true),
    Effect.catchReason("PlatformError", "AlreadyExists", () => Effect.succeed(false)),
    Effect.mapError((error) =>
      new AttemptProblem({ message: `the state directory cannot record its attempt: ${error.message}` })
    )
  )
  const names = yield* fileSystem.readDirectory(stateDirectory).pipe(
    Effect.orElseSucceed((): ReadonlyArray<string> => [])
  )
  yield* Effect.forEach(
    names.filter((name) => {
      const claim = claimOf(name)
      return claim !== undefined && claim < update.claim
    }),
    (name) => Effect.ignore(fileSystem.remove(joinedAsWritten(stateDirectory, name))),
    { discard: true }
  )
  return made
})

/** The list's download of a build handed to install cannot be used, and why. */
class NotInstallable extends Schema.TaggedError<NotInstallable>()("NotInstallable", {
  message: Schema.String
}) {}

/**
 * Installs `update` in `directory` and makes it the build this release runs
 * by default: nothing where that build stands for it already
 * (`ReleaseList.standsFor`), as one an earlier day's install, another
 * Engine's or `xrio browser update` installed; nothing either where an
 * install of it under this claim has begun already, in this Engine or
 * another (`begin`), so that a build that fails is downloaded once for each
 * claim; otherwise its download, as the list gives it, through
 * `BrowserBuilds.install`, which checks its length and SHA-256 before
 * anything of it is unpacked, and that it starts as the Engine starts a
 * browser, and removes no build. Its folder's record says that `autoUpdate`
 * installed it, and when (`BrowserBuilds.InstallOptions.installedBy`),
 * which `BrowserBuilds.lastAutoUpdate` reads. It says what it installed in a warning, the
 * level `xrio` writes, and so why it installed nothing where the install
 * failed, an attempt that cannot be recorded among them; where a build that
 * stands for it was the default already, or another install made one so
 * meanwhile, it says nothing. Gives the version of the build it made, or
 * found, the default, where it stands for `update`'s, whoever installed it,
 * or none where it installed nothing.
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
    if (!(yield* begin(stateDirectory, update))) {
      return yield* Effect.as(
        Effect.logDebug(`autoUpdate tried Xrio Browser ${version} under this day's claim already`),
        undefined
      )
    }
    const done = yield* BrowserBuilds.install(directory, version, usable.success, listUrl, runnable, {
      installedBy: "autoUpdate"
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
