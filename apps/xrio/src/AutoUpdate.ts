// SPDX-License-Identifier: AGPL-3.0-only
/**
 * `autoUpdate`: an Engine that `xrio serve` runs, with the setting on and
 * the build this release runs by default as its browser, installs the newer
 * security build its release check hands it (`ReleaseCheck.Update`) in the
 * browser directory, as `xrio browser update` installs one
 * (`BrowserBuilds.install`), and the next Engine that starts runs it. The
 * Engine's own browser, and every Session on it, keep the build they run,
 * which stays on disk: no build is replaced under an open Session. Then,
 * as `xrio browser update` does, it fetches the location database the list
 * gives that build, where no setting names one (`LocationDatabaseStep`), so
 * that the build does not go on running with the database of the build
 * before it: an Engine that opens the database once the fetch has renamed
 * the new one into place loads it, though the step has not ended, whenever
 * it began to start, and one that opens it before then loads the database
 * there before, which a fetch that fails leaves in place. The default file
 * says that `autoUpdate` made the build the default, and when, which
 * `GET /v1/engine` and `xrio status` give while it is the default
 * (`BrowserBuilds.lastAutoUpdate`).
 */
import { type Engine, type ReleaseCheck, ReleaseList, SessionPool, Storage } from "@xrio-dev/engine"
import { Effect, FileSystem, Match, Option, type Path, Result, Schema } from "effect"
import type { ChildProcessSpawner } from "effect/process"
import { createHash } from "node:crypto"
import * as BrowserBuilds from "./BrowserBuilds.ts"
import { joinedAsWritten } from "./Folders.ts"
import * as LocationDatabaseStep from "./LocationDatabaseStep.ts"
import { printableLine } from "./Output.ts"
import { nightlyInstallCommand } from "./PinnedBuild.ts"
import { defaultBuildFile, describeSource, engineBrowserDirectory, type Reads } from "./Settings.ts"

/** The start of the name of each attempt file in the state directory (`begin`). */
const attemptStart = ".auto-update-attempt-"

/**
 * The part of an attempt file's name that names its list: the SHA-256 of
 * the list's key (`ReleaseCheck.Update.listKey`), in hexadecimal, which a
 * file's name can hold whatever the key's text.
 */
const listPart = (listKey: string) => createHash("sha256").update(listKey).digest("hex")

/**
 * The attempt file of `update`: its name holds its list, its claim, its
 * version and its build's identifier, where the list gives one, so that one
 * file is one attempt of one build, a rebuild of a version tried already
 * under the claim among them, and each list's claims are its own.
 */
const attemptName = (update: ReleaseCheck.Update) =>
  `${attemptStart}${listPart(update.listKey)}-${update.claim}-${update.version}`
  + (update.build === undefined ? "" : `-${update.build}`)

/** The list's part and the claim an attempt file's name `name` holds, if it is one (`attemptName`). */
const attemptOf = (name: string): { readonly list: string; readonly claim: number } | undefined => {
  if (!name.startsWith(attemptStart)) return undefined
  const [list = "", claimText = ""] = name.slice(attemptStart.length).split("-")
  const claim = Number(claimText)
  return Number.isSafeInteger(claim) ? { list, claim } : undefined
}

/** The state directory could not record an attempt, as `error` says. */
class AttemptProblem extends Schema.TaggedError<AttemptProblem>()("AttemptProblem", { message: Schema.String }) {}

/**
 * Begins an install of `update` in `stateDirectory`, the state directory as
 * the Engine's Storage opened it, by making its attempt file
 * (`attemptName`), named by its claim, its version and its build, created
 * `wx` and `0600` before anything is downloaded, with no lock: gives true
 * where this Engine made it, and false where it was there, as after an
 * install of this build under this claim, in this Engine or another, so that
 * a build is tried once for each claim, whichever builds were tried between
 * and however many Engines are handed it at once. Any other failure fails,
 * so that nothing is installed. Then the attempt files of earlier claims are
 * removed, as far as the system lets it. Nothing waits on a file a stopped
 * Engine left.
 */
const begin = Effect.fn("AutoUpdate.begin")(function*(stateDirectory: string, update: ReleaseCheck.Update) {
  const fileSystem = yield* FileSystem.FileSystem
  const made = yield* fileSystem.writeFileString(
    joinedAsWritten(stateDirectory, attemptName(update)),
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
  const list = listPart(update.listKey)
  yield* Effect.forEach(
    names.filter((name) => {
      const attempt = attemptOf(name)
      return attempt !== undefined && attempt.list === list && attempt.claim < update.claim
    }),
    (name) => Effect.ignore(fileSystem.remove(joinedAsWritten(stateDirectory, name))),
    { discard: true }
  )
  return made
})

/**
 * Logs what the location database's step did after an install
 * (`LocationDatabaseStep.take`), at the level `xrio` writes, as `xrio
 * browser update` says it: the database it put in place, or kept as new;
 * why it fetched nothing, where the database is not the user's own; or that
 * it failed, with why, the database there before kept and the build
 * installed as it is. `browser` is the setting naming the browser `xrio`
 * runs.
 */
const logDatabaseStep = (step: LocationDatabaseStep.Step, browser: Pick<Reads["browser"], "names" | "source">) =>
  Match.valueTags(step, {
    Skipped: ({ why }) => {
      const words = LocationDatabaseStep.whySkipped(why, browser)
      return words === undefined ? Effect.void : Effect.logWarning(`autoUpdate fetched no location database: ${words}`)
    },
    Failed: ({ file, why }) =>
      Effect.logWarning(`autoUpdate fetched no location database, and ${printableLine(file)} is as it was`).pipe(
        Effect.annotateLogs({ reason: why })
      ),
    Fetched: ({ buildEpoch, file, version }) =>
      Effect.logWarning(
        `autoUpdate installed the location database of Xrio Browser ${version}'s release, built `
          + `${LocationDatabaseStep.dayOf(buildEpoch)}, at ${printableLine(file)}`
      ),
    AsNew: ({ buildEpoch, file, version }) =>
      Effect.logWarning(
        `autoUpdate kept the location database at ${printableLine(file)}, built `
          + `${LocationDatabaseStep.dayOf(buildEpoch)}, as new as the one of Xrio Browser ${version}'s release`
      )
  })

/**
 * Says, where `installed`, which an install stopped by a close of the Engine
 * made the default by its own switch, is still the build this release runs
 * by default in `directory`, that its location database's step did not end,
 * and names the command that takes it; says nothing where another install
 * has made another build the default since, or where the default cannot be
 * read, as no Engine then starts on it.
 */
const stoppedOnceDefault = Effect.fn("AutoUpdate.stoppedOnceDefault")(
  function*(directory: string, runnable: ReleaseList.Runnable, installed: LocationDatabaseStep.Build) {
    const found = yield* BrowserBuilds.current(directory, runnable)
    if (Option.isNone(found) || found.value.version !== installed.version || found.value.build !== installed.build) {
      return
    }
    yield* Effect.logWarning(
      `autoUpdate was stopped once Xrio Browser ${installed.version} was the default, before its location database's `
        + "step ended: xrio browser update fetches the database where the one there is not as new"
    ).pipe(Effect.annotateLogs({ version: installed.version }))
  },
  (effect) => Effect.ignore(effect)
)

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
 * browser, and removes no build. The default file it writes says that
 * `autoUpdate` made the build the default, and when
 * (`BrowserBuilds.InstallOptions.madeDefaultBy`), which
 * `BrowserBuilds.lastAutoUpdate` reads. It says what it installed in
 * a warning, the level `xrio` writes, and so why it installed nothing where
 * the install failed, an attempt that cannot be recorded among them; where
 * a build that stands for it was the default already, or another install
 * made one so meanwhile, it says nothing. Once it has installed the build,
 * it takes the location database's step for that build alone, with the list
 * it was handed, as `xrio browser update` takes it
 * (`LocationDatabaseStep.take`), for the database setting
 * `reads.locationDatabase`, and logs what that did (`logDatabaseStep`): a
 * database that cannot be fetched leaves the build installed, and where
 * another install made another build the default meanwhile, it fetches
 * nothing and says so. Where a close of the Engine stops the install once
 * its switch is made, or the step after it, which no later check takes
 * again, since none hands a build once it is the default, it says so where
 * no setting names the database, and names the command that fetches it
 * (`stoppedOnceDefault`); only where this install made the switch itself
 * (`BrowserBuilds.InstallOptions.whenSwitched`), since another install of
 * the same build leaves the same default, and that install takes the
 * database's step itself. Gives
 * the version of the build it made, or found, the default, where it stands
 * for `update`'s, whoever installed it, or none where it installed nothing.
 */
const install = Effect.fn("AutoUpdate.install")(
  function*(
    directory: string,
    stateDirectory: string,
    update: ReleaseCheck.Update,
    reads: Pick<Reads, "browser" | "locationDatabase">
  ) {
    const { list, listUrl, platform, replaces, version } = update
    const runnable = yield* SessionPool.runnableBuilds()
    const installed = yield* BrowserBuilds.current(directory, runnable)
    // The identifiers of its version's builds, in the list's order, which tell a rebuild from the build it replaces.
    const order = ReleaseList.foundIn(list, listUrl, platform, runnable.personaSchema).builds.get(version)?.inOrder ??
      []
    if (Option.isSome(installed) && ReleaseList.standsFor(runnable, installed.value, update, order)) {
      return installed.value.version
    }
    const usable = ReleaseList.downloadOf(list, listUrl, version, platform, runnable.personaSchema)
    if (Result.isFailure(usable)) {
      return yield* new NotInstallable({ message: `Xrio Browser ${version} cannot be installed: ${usable.failure}` })
    }
    if (!(yield* begin(stateDirectory, update))) {
      return yield* Effect.as(
        Effect.logDebug(`autoUpdate tried Xrio Browser ${version} under this day's claim already`),
        undefined
      )
    }
    const handed: LocationDatabaseStep.Build = { version, build: usable.success.download.build }
    const { locationDatabase } = reads
    // Set by this install's own switch, in the step a stop does not cut, so that a close tells it from another
    // install's switch to the same build.
    let switched = false
    return yield* Effect.gen(function*() {
      const done = yield* BrowserBuilds.install(directory, version, usable.success, listUrl, runnable, {
        madeDefaultBy: "autoUpdate",
        order,
        whenSwitched: Effect.sync(() => {
          switched = true
        })
      })
      if (done.madeCurrentByAnother) return done.current
      // A rebuild of the version it replaces is told from it by its build's identifier, and names the build replaced.
      const { replacesBuild } = update
      const which = replacesBuild === undefined
        ? `, which replaces ${replaces},`
        : `, its build ${update.build}, a rebuild of the one it replaces,`
      yield* Effect.logWarning(
        `autoUpdate installed Xrio Browser ${version}${which} at `
          + `${printableLine(done.executablePath)}: xrio runs it from the next Engine that starts`
      ).pipe(
        Effect.annotateLogs(
          replacesBuild === undefined
            ? { version, replacedVersion: replaces }
            : { version, build: update.build, replacedBuild: replacesBuild }
        )
      )
      yield* LocationDatabaseStep.take({
        setting: locationDatabase,
        directory,
        runnable,
        platform,
        // `withAutoUpdate` gives an install only where no setting names the browser.
        namedBrowser: undefined,
        installed: handed,
        release: Effect.succeed({ list, listUrl })
      }).pipe(
        Effect.flatMap((step) => logDatabaseStep(step, reads.browser)),
        Effect.annotateLogs({ version })
      )
      return done.current
    }).pipe(
      // A close of the Engine can stop the install once its switch is made, which a stop does not cut, as it frees
      // the browser directory, or the database's step after it; and no check hands a build once it is the default,
      // so nothing would take the step again.
      Effect.onInterrupt(() =>
        switched && locationDatabase.source._tag === "Default"
          ? stoppedOnceDefault(directory, runnable, handed)
          : Effect.void
      )
    )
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
 * and the Engine runs the build this release runs by default
 * (`defaultBuildFile`): one installed in the browser directory, where
 * `install` installs the next, with its location database where no setting
 * names one. Where a setting names the browser or the package pins the
 * nightly channel, it warns and gives `options` as they were. The
 * release check is on wherever `autoUpdate` is, as the settings refuse it
 * otherwise.
 */
export const withAutoUpdate = Effect.fn("AutoUpdate.withAutoUpdate")(function*(
  options: Engine.EngineOptions,
  reads: Pick<Reads, "autoUpdate" | "browser" | "locationDatabase">
) {
  const { releaseCheck } = options
  if (!reads.autoUpdate.value || releaseCheck === undefined) return options
  if (reads.browser.channel === "next") {
    yield* Effect.logWarning(
      `autoUpdate skipped for a nightly package. Install the nightly pin with ${nightlyInstallCommand}`
    )
    return options
  }
  const defaultFile = defaultBuildFile(reads)
  if (Option.isNone(defaultFile)) {
    // A setting names the browser; or, where none does, no default build was found, and there is no setting to
    // name, which `xrio serve` refuses to start with.
    const { browser } = reads
    if (browser.source._tag !== "Default") {
      yield* Effect.logWarning(
        `autoUpdate installs nothing for this Engine: ${describeSource(browser.names, browser.source)} names the `
          + "browser it runs, which wins over the build xrio installs"
      )
    }
    return options
  }
  const directory = engineBrowserDirectory(defaultFile.value)
  const services = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
  >()
  // The state directory as the Engine's Storage opened it, which the release check gives.
  const autoUpdate = (update: ReleaseCheck.Update) =>
    Effect.flatMap(
      Storage.StateDirectory,
      ({ path }) => install(directory, path, update, reads).pipe(Effect.provideContext(services))
    )
  return { ...options, releaseCheck: { ...releaseCheck, autoUpdate } }
})
