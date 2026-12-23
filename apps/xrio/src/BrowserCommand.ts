// SPDX-License-Identifier: AGPL-3.0-only
import { ReleaseList, SessionPool, Storage, VerifiedLists } from "@xrio-ai/engine"
import { Effect, FileSystem, Match, Option, Result } from "effect"
import { Command, Flag } from "effect/cli"
import { randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { access } from "node:fs/promises"
import { InvalidRequest } from "xrio-contract"
import * as AppArmorProfile from "./AppArmorProfile.ts"
import * as BrowserBuilds from "./BrowserBuilds.ts"
import { versionCommand } from "./BrowserVersion.ts"
import { configFlag } from "./ConfigFile.ts"
import { storageLine } from "./EngineLines.ts"
import { databaseNotFetched, Exit, notInstalled, notUpdated, usageError } from "./ExitCode.ts"
import * as LocationDatabaseStep from "./LocationDatabaseStep.ts"
import { sayMachineWarning } from "./MachineWarning.ts"
import {
  failWith,
  heldPath,
  jsonLine,
  type OwnLine,
  printableLine,
  saidOf,
  warn,
  writeOutput,
  writeOwnOutput
} from "./Output.ts"
import * as PinnedBuild from "./PinnedBuild.ts"
import {
  browserDirectoryOf,
  browserFileOf,
  describeSource,
  nameTheBrowser,
  type Reads,
  readSettings,
  type SettingsFlags,
  settingsFlags
} from "./Settings.ts"
import { widevineCommands } from "./WidevineCommand.ts"
import { widevineShips } from "./WidevineRelease.ts"

/**
 * A path `xrio` holds, a build's or the location database's in its default
 * place, as a part of a line ({@link heldPath}): where its line is cleaned
 * as one text, escaped as `printableLine` escapes it, as `xrio` wrote it
 * before; where it is written whole, escaped once, by the writer.
 */
const held = (path: string, platform?: NodeJS.Platform) => heldPath(path, platform, printableLine(path))

/** Says `message` on standard error and exits with `code`. */
const stop = (message: OwnLine, code: number) => Effect.andThen(warn(message), Effect.fail(new Exit({ code })))

/** Says why the update installed nothing, keeping the build `xrio` ran, and exits with `notUpdated`. */
const failed = (error: { readonly message: string; readonly line?: OwnLine | undefined }) =>
  stop(saidOf(error), notUpdated)

/**
 * Says why the install made nothing the default, every build and the default
 * as they were and nothing of the download left, and exits with
 * `notInstalled`.
 */
const notDone = (message: OwnLine) => stop(message, notInstalled)

/**
 * The release list at `address`, read as the release check reads it,
 * against the lists the state directory at `stateDirectory` keeps
 * (`VerifiedLists.readNewer`): one earlier than the list this release goes
 * by, issued before it or at once with a lesser signed text, is refused, and
 * one taken is kept there in its turn. Each way it fails is said, in these
 * words, by `fail`, which ends the command: the list cannot be read or is
 * earlier than the one this release goes by, or the state directory cannot
 * read or keep the lists.
 */
const readNewerList = <E, R>(
  address: ReleaseList.ReleaseListUrl,
  stateDirectory: string,
  fail: (message: string) => Effect.Effect<never, E, R>
) =>
  VerifiedLists.readNewer(address).pipe(
    Effect.provide(Storage.layer(stateDirectory)),
    Effect.map(({ list }) => list),
    Effect.catch((error) =>
      fail(
        error._tag === "ReleaseUnavailable"
          ? `The release list cannot be read: ${error.reason}`
          : error._tag === "StorageUnavailable" || error._tag === "MigrationFailed"
          ? storageLine(error, "ReadReleaseLists")
          : `The release lists read before cannot be read or kept: ${Storage.reasonOf(error)}`
      )
    )
  )

/**
 * What `xrio browser install` and `xrio browser update` read first: the
 * settings (`readSettings`), with the build installed as the browser only
 * for the update, which compares the list with it; and the browser
 * directory, each ending the command with code 2 (`usageError`) where it
 * cannot be used.
 */
const readForBuilds = Effect.fn("xrio.browser.readForBuilds")(function*(
  input: { readonly config: Option.Option<string>; readonly settings: SettingsFlags },
  verb: "install" | "update"
) {
  const { reads } = yield* readSettings(input.config, input.settings, { resolveDefault: verb === "update" }).pipe(
    Effect.catch((problem) => stop(problem.message, usageError))
  )
  const directory = yield* browserDirectoryOf(reads.browserDirectory.value).pipe(
    Effect.catch((problem) => stop(problem.message, usageError))
  )
  return { reads, directory }
})

/** The words that say a setting naming the browser still wins over the default, or none where no setting names one. */
const stillWins = (browser: Reads["browser"]) =>
  browser.source._tag === "Default" || Option.isNone(browser.value)
    ? ""
    : `; ${describeSource(browser.names, browser.source)} still names the browser xrio runs, which wins over it`

/**
 * Says what the database's step did (`LocationDatabaseStep.take`), as
 * `xrio browser install` and `update` say it once they have said what they
 * did of the browser: what it put in place, or found as new, on standard
 * output; why it fetched nothing, where the database is not the user's own,
 * on standard error, going on; and why it failed, on standard error, ending
 * the command with `databaseNotFetched`, the database there before kept.
 * The database's path is held (`held`), as on `platform`, this process's
 * by default.
 */
export const sayDatabaseStep = (
  step: LocationDatabaseStep.Step,
  browser: Pick<Reads["browser"], "names" | "source">,
  platform: NodeJS.Platform = process.platform
) =>
  Match.valueTags(step, {
    Skipped: ({ why }) => {
      const words = LocationDatabaseStep.whySkipped(why, browser)
      return words === undefined ? Effect.void : warn(`The location database was not fetched: ${words}`)
    },
    Failed: ({ file, why }) =>
      stop(
        ["The location database was not fetched, and ", held(file, platform), ` is as it was: ${why}`],
        databaseNotFetched
      ),
    Fetched: ({ buildEpoch, file, version }) =>
      writeOwnOutput([
        `Installed the location database of Xrio Browser ${version}'s release, built `
        + `${LocationDatabaseStep.dayOf(buildEpoch)}, at `,
        held(file, platform)
      ]),
    AsNew: ({ buildEpoch, file, version }) =>
      writeOwnOutput([
        "The location database at ",
        held(file, platform),
        `, built ${LocationDatabaseStep.dayOf(buildEpoch)}, is as new as the one of Xrio Browser ${version}'s release`
      ])
  })

/**
 * `xrio browser update`'s handler: installs the build of Xrio Browser that
 * `ReleaseList.nextBuild` chooses from the release list for this platform,
 * the newest newer security build that this release can run
 * (`SessionPool.runnableBuilds`), and makes it the one this release runs by
 * default (`BrowserBuilds.install`). It compares the list with the browser
 * `xrio` runs: the one a setting names, if any, which wins over the build
 * installed, or else the build this release runs by default
 * (`BrowserBuilds.current`). A named browser also stands in for an installed
 * build that cannot be used, which the update then tries to replace where the
 * list gives a build to install for the named browser, and for a browser
 * directory that cannot be used, which `BrowserBuilds.install`, where the
 * update reaches it, refuses before anything is downloaded. With neither, it
 * installs the newest build this release runs, as it does in place of a
 * browser this release is not made for, of any version, since its patches are
 * made for another major version; with none on the list, it says so, and
 * fails. Where the build installed already stands for the one chosen, as new
 * and one this release runs, and not a build of its version that the list
 * puts after it (`ReleaseList.standsFor`), it downloads no build,
 * and says that a setting naming another browser wins over it. Where the list
 * names a newer security build, or, with no browser to compare with, any, but
 * no build this release runs qualifies by its version, the newest of them is
 * refused before any build is downloaded, naming the release of `xrio` it
 * needs, and so is a rebuild of the browser's own version whose Persona
 * library is in a schema this release does not read, the browser kept; a
 * build that qualifies is chosen whatever its download, which may then fail
 * its check. A build whose archive's Persona library this release
 * cannot use, which the list cannot show, is said and passed over, by its
 * identifier, for the next that qualifies, another record of its version
 * among them, and with none left the update fails; a named build of Xrio
 * Browser with no library this release can use is judged as one this
 * release is not made for (`BrowserBuilds.carriesUnusableLibrary`). The list
 * is read as the release check reads it, against the lists the state
 * directory keeps (`readNewerList`). A setting that cannot be used, a named
 * browser that does not say its version among them, or no list to go by,
 * ends it with code 2 (`usageError`). It ends with `notUpdated`, the build
 * `xrio` ran kept, where the Persona library cannot be read, the list cannot
 * be read or is earlier than the one this release goes by, the state
 * directory cannot read or keep the lists, the list names no build this
 * release runs where it needs one, the build the list gives in its place is
 * one this release is not made for, or a build cannot be downloaded, verified
 * or installed for another reason than its Persona library. Once the list is
 * read and the browser's step has said what it did, or why it installed
 * nothing, it fetches the location database the list gives the build this
 * release then runs by default (`LocationDatabaseStep.take`), where no
 * setting names one, and says what that did (`sayDatabaseStep`), so that a
 * build kept is not left without its database; where it installed a build
 * and another install made another build the default meanwhile, it fetches
 * nothing, and says so (`LocationDatabaseStep`'s `Moved`). It ends with
 * `databaseNotFetched` where the fetch fails, and otherwise as the browser's
 * step ended.
 */
const runUpdate = Effect.fn("xrio.browser.update")(function*(input: {
  readonly config: Option.Option<string>
  readonly settings: SettingsFlags
}) {
  const { directory, reads } = yield* readForBuilds(input, "update")
  const address = reads.releaseList.value
  const listUrl = new URL(address)
  const runnable = yield* SessionPool.runnableBuilds().pipe(
    Effect.catch((error) => stop(BrowserBuilds.ownLibraryUnreadable(error), notUpdated))
  )
  const { source } = reads.browser
  // The browser a setting names, which wins over the build installed; the default is the build installed itself.
  const named = source._tag === "Default" ? Option.none<string>() : reads.browser.value
  const installed = yield* BrowserBuilds.current(directory, runnable).pipe(
    // A named browser stands in for an installed build that cannot be used, which this update then tries to
    // replace where the list gives a build to install for it, and for a browser directory that cannot be used,
    // which `BrowserBuilds.install`, where the update reaches it, refuses before anything is downloaded.
    Effect.catch((error) => Option.isSome(named) ? Effect.succeedNone : failed(error))
  )
  // The file the browser a setting names is, as the Engine launches it.
  const namedFile = Option.isSome(named)
    ? yield* browserFileOf(named.value).pipe(Effect.catch((error) => stop(error.message, usageError)))
    : undefined
  // None where no browser is named and none installed for this release: the update then installs its first.
  const said = namedFile !== undefined
    // A setting that cannot be used, as one naming no browser that says its version.
    ? yield* BrowserBuilds.versionOf(namedFile).pipe(Effect.catch((error) => stop(error.message, usageError)))
    : Option.getOrUndefined(Option.map(installed, ({ version }) => version))
  // A named build whose own library this release cannot use is none it runs, as its Engine would refuse it: the
  // update then installs the newest build this release runs, as where none is installed.
  const running = namedFile !== undefined && said !== undefined
      && (yield* BrowserBuilds.carriesUnusableLibrary(namedFile, said))
    ? undefined
    : said
  // Its build's identifier, where it is known, so that a rebuild of its version is told from it: a named browser's
  // from its archive's file, the build installed's from the default file.
  const runningBuild: ReleaseList.KnownBuild | undefined = running === undefined ? undefined : {
    version: running,
    build: namedFile !== undefined
      ? yield* SessionPool.buildIdentifierOf(namedFile)
      : Option.getOrUndefined(Option.map(installed, ({ build }) => build))
  }
  const wins = stillWins(reads.browser)
  const list = yield* readNewerList(address, reads.stateDirectory.value, (message) => stop(message, notUpdated))
  const platform = ReleaseList.thisPlatform()
  /**
   * The database's step (`LocationDatabaseStep.take`), once the browser's
   * has ended, said as `sayDatabaseStep` says it:
   * `madeDefault` says whether this update made a build the default, as it
   * did where another install made one current meanwhile, so that a browser
   * a setting names no longer stands in for the default; `ownBuild` is the
   * build this update installed and made the default, if any, so that the
   * step is for that build alone, as `autoUpdate`'s is, and skipped where
   * another install made another build the default meanwhile.
   */
  const databaseStep = (madeDefault: boolean, ownBuild?: LocationDatabaseStep.Build) =>
    LocationDatabaseStep.take({
      setting: reads.locationDatabase,
      directory,
      runnable,
      platform,
      namedBrowser: madeDefault ? undefined : namedFile,
      installed: ownBuild,
      release: Effect.succeed({ list, listUrl })
    }).pipe(Effect.flatMap((step) => sayDatabaseStep(step, reads.browser)))
  /** Says `line`, what the browser's step did, then takes the database's step (`databaseStep`). */
  const thenDatabase = (line: OwnLine, madeDefault: boolean, ownBuild?: LocationDatabaseStep.Build) =>
    Effect.andThen(writeOwnOutput(line), databaseStep(madeDefault, ownBuild))
  /**
   * Says `message`, why the browser's step installed nothing, then takes the
   * database's step for the build kept, and ends with `notUpdated`.
   */
  const failedThenDatabase = (message: OwnLine) =>
    Effect.andThen(Effect.andThen(warn(message), databaseStep(false)), Effect.fail(new Exit({ code: notUpdated })))
  // The identifiers of the list's builds whose archive's library this release could not use, each passed over for
  // the next (`BuildLibraryRefused`, which `BrowserBuilds.install` fails with): by its build, not its version, so
  // that another record of that version is still taken.
  const passedOver = new Set<string>()
  for (;;) {
    // The list without its downloads of the builds passed over, which every choice below reads.
    const left = ReleaseList.withoutBuilds(list, platform, passedOver)
    const found = ReleaseList.foundIn(left, listUrl, platform, runnable.personaSchema)
    const next = ReleaseList.nextBuild(found, runningBuild, runnable)
    // Once a build is passed over, only another that replaces the browser is tried: none left is a failure.
    if (passedOver.size > 0 && next?._tag !== "Replaces" && next?._tag !== "Rebuild") {
      return yield* failedThenDatabase(
        `No other security build for ${platform} that this release of xrio runs is on the release list`
          + (running === undefined ? "" : ` in place of Xrio Browser ${running}`)
      )
    }
    if (next === undefined) {
      // Never up to date where this release is not made for it: its patches are made for another major version.
      if (running === undefined || !ReleaseList.runs(runnable, running)) {
        return yield* failedThenDatabase(
          (running === undefined
            ? "No build of Xrio Browser is installed for this release of xrio"
            : `Xrio Browser ${running} is not a build this release of xrio is made for`)
            + `, and the release list names no security build for ${platform} that it is made for`
        )
      }
      return yield* thenDatabase(
        `Xrio Browser ${running} is up to date: the release list names no newer security build for ${platform} `
          + "that this release runs",
        false
      )
    }
    if (next._tag === "NeedsRelease") {
      // Refused before any build is downloaded, measured against what this release is made for.
      if (next.reason === "Unknown") {
        return yield* failedThenDatabase(
          `Xrio Browser ${next.version} needs the release of xrio made for it: this release's Persona library is not `
            + "for one version, so no build is one it runs"
        )
      }
      const release = ReleaseList.releaseNeeded(next) === "newer" ? "a newer" : "an earlier"
      if ("personaSchema" in next) {
        // A rebuild of the browser's own version is told by its build, the browser it would replace kept.
        const which = next.rebuild === undefined ? "" : `, its build ${next.rebuild.build},`
        return yield* failedThenDatabase(
          `Xrio Browser ${next.version}${which} needs ${release} release of xrio: its Persona library is in Persona `
            + `schema ${next.personaSchema}, and this release reads schema ${next.reads}`
        )
      }
      return yield* failedThenDatabase(
        `Xrio Browser ${next.version} needs ${release} release of xrio: it is of ${
          release === "a newer" ? "a later" : "an earlier"
        } major version than this release, made for Xrio Browser ${next.madeFor}, runs`
          + (release === "a newer" ? ", and the release made for it carries the patches for it" : "")
      )
    }
    // A build installed already counts only where this release runs it, by its version and, where Sessions present
    // Personas, by its library (`BrowserBuilds.current`), as an Engine would refuse another.
    // The identifiers of its version's builds, in the list's order, which tell a rebuild from the build it replaces.
    const order = found.builds.get(next.version)?.inOrder ?? []
    if (Option.isSome(installed) && ReleaseList.standsFor(runnable, installed.value, next, order)) {
      // Installed already: no build to download.
      return yield* thenDatabase(
        updateLines.installedAlready(installed.value.version, installed.value.executablePath, wins),
        false
      )
    }
    const usable = ReleaseList.downloadOf(left, listUrl, next.version, platform, runnable.personaSchema)
    if (Result.isFailure(usable)) {
      return yield* failedThenDatabase(`Xrio Browser ${next.version} cannot be installed: ${usable.failure}`)
    }
    const outcome = yield* BrowserBuilds.install(directory, next.version, usable.success, listUrl, runnable, {
      order,
      running: Option.isSome(installed) || Option.isSome(named)
    }).pipe(
      Effect.map(Option.some),
      // A library the list could not show unusable: said, and the build passed over for the next this release runs.
      // What the decoder said of it stays in, as this is the installer's own output about the build's files.
      Effect.catchTag(
        "BuildLibraryRefused",
        (refusal) =>
          Effect.as(
            warn(`Xrio Browser ${refusal.version} was passed over: ${refusal.reasonForInstaller}`),
            Option.none()
          )
      ),
      // Stopped before anything was downloaded, as unpacking needs xz: no database is fetched either.
      Effect.catch((error) => error._tag === "XzMissing" ? failed(error) : failedThenDatabase(saidOf(error)))
    )
    if (Option.isNone(outcome)) {
      passedOver.add(usable.success.download.build)
      continue
    }
    const done = outcome.value
    if (done.madeCurrentByAnother) {
      return yield* thenDatabase(updateLines.meanwhile(done.current, done.executablePath, wins), true)
    }
    // A rebuild of the version it replaces is told from it by the builds' identifiers.
    const replaces = next._tag === "Rebuild"
      ? `, its build ${next.build}, which replaces its build ${next.replaces},`
      : runningBuild === undefined
      ? ""
      : `, which replaces ${runningBuild.version},`
    return yield* thenDatabase(
      updateLines.installed(next.version, replaces, done.executablePath, wins),
      true,
      { version: next.version, build: usable.success.download.build }
    )
  }
})

const update = Command.make("update", { config: configFlag, settings: settingsFlags }, runUpdate).pipe(
  Command.withDescription(
    "Install the newest security build of Xrio Browser this release of xrio runs, from a release list signed by a "
      + "key this release trusts, verified by its SHA-256, when the browser xrio runs is older, is one this release is "
      + "not made for, or is none; xrio runs it from the next Engine that starts where no setting names a browser. "
      + "Where no setting names the location database, fetch the one the list gives the build xrio then runs by "
      + "default, verified the same way, unless the one in its default place is as new"
  )
)

/**
 * `xrio browser install`'s handler: makes the build of Xrio Browser this
 * release pins for this platform (`PinnedBuild`) the one this release runs by
 * default, by its version, its build's identifier and its archive's SHA-256
 * (`PinnedBuild.isPinned`). Where the default is that build already, it
 * downloads nothing, and says so. Where a folder of the browser directory
 * holds it, as one installed before and no longer the default, it makes that
 * folder the default (`BrowserBuilds.select`), downloading nothing.
 * Otherwise it installs it from the release list (`BrowserBuilds.install`),
 * read as the release check reads it, against the lists the state directory
 * keeps (`readNewerList`): the list's download of the pinned identifier,
 * taken only where its SHA-256 is the pin's (`PinnedBuild.downloadIn`),
 * verified against that SHA-256 and the list's length before anything of it
 * is used. Any other default, a newer build `xrio browser update` installed
 * among them, is replaced, its folder kept; under the lock, a default
 * another install made the pinned build meanwhile is kept. A setting naming
 * the browser `xrio` runs still wins over the default, and it says so; the
 * default it resolves to is not read, so that one that cannot be run is
 * replaced. A setting that cannot be used, or no list to go by where it
 * downloads the build, ends it with code 2 (`usageError`): a build already
 * installed needs no list for the browser's step, though the database's step
 * below may. Where it cannot make the pinned build the default, it ends
 * with `notInstalled`, every build and the default as they were, and nothing
 * of the download left; the browser directory may be left made, or private
 * (`BrowserBuilds.install`).
 *
 * Once the pinned build is the default and it has said so, it takes the
 * location database's step for that build (`LocationDatabaseStep.take`),
 * where no setting names the database: the database in the setting's
 * default place is judged against the build time the pin gives, its folder
 * refused as the fetch refuses it, and replaced, where it is not as new, by
 * the one the list gives the pinned build, taken only where its SHA-256,
 * length and build time are the pin's (`PinnedBuild.isPinnedDatabase`). Where
 * another install has made another build the default by the time the step
 * reads the default, it fetches nothing, and says so: the database it
 * fetches is the pinned build's alone. A default changed after that read is
 * not seen: the step goes on for the pinned build, keeping a database as
 * new as the pin's, and any database it fetches is the pinned build's, as
 * it would be had the other install run after this one.
 * The list is the one the browser's step read, or, where that read none, is
 * read then, as that step reads it, only where the database needs it. A pin
 * that names no database skips the step, and says so. It says what the step
 * did (`sayDatabaseStep`), and ends with `databaseNotFetched` where it
 * failed, the database there before kept, no list named among it. Where the
 * browser's step fails, the default is not the pinned build, and it takes no
 * database's step: the database is the one of the build the install makes
 * the default.
 */
const runInstall = Effect.fn("xrio.browser.install")(function*(input: {
  readonly config: Option.Option<string>
  readonly settings: SettingsFlags
}) {
  const { directory, reads } = yield* readForBuilds(input, "install")
  const platform = ReleaseList.thisPlatform()
  const pin = yield* PinnedBuild.read().pipe(Effect.catch((error) => notDone(error.message)))
  if (Option.isNone(pin)) {
    return yield* notDone(
      "This release of xrio pins no build of Xrio Browser, as xrio run from a checkout where no build was given a "
        + "release list does not: install the newest build it runs with xrio browser update"
    )
  }
  const { version } = pin.value
  const pinned = PinnedBuild.pinnedFor(pin.value, platform)
  if (pinned === undefined) {
    return yield* notDone(`This release of xrio pins Xrio Browser ${version} with no build for ${platform}`)
  }
  const runnable = yield* SessionPool.runnableBuilds().pipe(
    Effect.catch((error) => notDone(BrowserBuilds.ownLibraryUnreadable(error)))
  )
  if (!ReleaseList.runs(runnable, version)) {
    return yield* notDone(`This release of xrio pins Xrio Browser ${version}, which it is not made to run`)
  }
  const isPinned = (installed: BrowserBuilds.Installed) => PinnedBuild.isPinned(installed, version, pinned)
  const wins = stillWins(reads.browser)
  const ending = wins === "" ? "; xrio runs it from the next Engine that starts" : wins
  /**
   * Says `line`, what the browser's step did, then what Sessions present
   * with the browser `xrio` runs, the one a setting names or else the build
   * at `executablePath`, where this machine is too small for its default
   * (`sayMachineWarning`), a warning that changes nothing of the install;
   * then takes the database's step for the build this release pins, now the
   * default, from the list `release` gives where it needs one, and says what
   * that did.
   */
  const thenDatabase = <R>(
    line: OwnLine,
    executablePath: string,
    release: Effect.Effect<LocationDatabaseStep.Release, LocationDatabaseStep.ReleaseListNotRead, R>
  ) =>
    Effect.andThen(
      Effect.andThen(
        writeOwnOutput(line),
        sayMachineWarning(Effect.succeed(Option.some(
          reads.browser.source._tag === "Default"
            ? executablePath
            : Option.getOrElse(reads.browser.value, () => executablePath)
        )))
      ),
      LocationDatabaseStep.take({
        setting: reads.locationDatabase,
        directory,
        runnable,
        platform,
        // The pinned build is the default now, whatever browser a setting names, which wins only as the Engine runs.
        namedBrowser: undefined,
        pinned: { version, build: pinned.build, database: pin.value.locationDatabase },
        release
      }).pipe(Effect.flatMap((step) => sayDatabaseStep(step, reads.browser)))
    )
  // Read only where the database needs the list, as the browser's step did not: a build already installed needs none.
  const listForDatabase = Effect.gen(function*() {
    const address = reads.releaseList.value
    const list = yield* readNewerList(address, reads.stateDirectory.value, unavailable)
    return { list, listUrl: new URL(address) }
  })
  // A default that cannot be run, or, on Linux and macOS, whose folder is not this user's alone, which `current`
  // refuses, is replaced, and its folder kept. On Windows a build that is not private refuses the install itself: the
  // browser directory's open walks all it holds and refuses it while that build is there.
  const installed = yield* BrowserBuilds.current(directory, runnable).pipe(Effect.orElseSucceed(() => Option.none()))
  if (Option.isSome(installed) && isPinned(installed.value)) {
    return yield* thenDatabase(
      installLines.installedAlready(version, installed.value.executablePath, wins),
      installed.value.executablePath,
      listForDatabase
    )
  }
  // Whether xrio ran a browser before, which a failure keeps, and says so: the default, or one a setting names that is
  // a file it could run, as one removed since is none.
  const named = reads.browser.source._tag === "Default" ? Option.none<string>() : reads.browser.value
  const fileSystem = yield* FileSystem.FileSystem
  const running = Option.isSome(installed) || (Option.isSome(named) && (yield* browserFileOf(named.value).pipe(
    // A file it could run: not a folder, as an unpacked Chrome's, nor, off Windows, one this user may not run, by
    // Node's own access check, as the `FileSystem` service checks reading and writing but not running.
    Effect.flatMap((file) =>
      fileSystem.stat(file).pipe(
        Effect.flatMap((info) =>
          info.type !== "File"
            ? Effect.succeed(false)
            : process.platform === "win32"
            ? Effect.succeed(true)
            : Effect.tryPromise(() => access(file, constants.X_OK)).pipe(Effect.as(true))
        )
      )
    ),
    Effect.orElseSucceed(() => false)
  )))
  const replacing = Option.match(installed, {
    onNone: () => "",
    onSome: (other) => `, in place of ${other.version === version ? "another build of it" : other.version}`
  })
  const onDisk = yield* BrowserBuilds.findInstalled(directory, isPinned).pipe(
    Effect.orElseSucceed(() => Option.none())
  )
  if (Option.isSome(onDisk)) {
    const made = yield* BrowserBuilds.select(directory, onDisk.value, runnable, { keeps: isPinned, running }).pipe(
      Effect.catch((error) => notDone(saidOf(error)))
    )
    return yield* thenDatabase(
      made.madeCurrentByAnother
        ? installLines.meanwhile(version, made.executablePath, wins)
        : installLines.madeDefault(version, made.executablePath, replacing, ending),
      made.executablePath,
      listForDatabase
    )
  }
  // Read only here, so that a build already on disk is made the default without reading the list.
  const address = reads.releaseList.value
  const listUrl = new URL(address)
  const list = yield* readNewerList(address, reads.stateDirectory.value, notDone)
  const usable = yield* PinnedBuild.downloadIn(list, listUrl, version, pinned, platform).pipe(
    Effect.catchTag(
      "PinnedDownloadRefused",
      (error) => notDone(`Xrio Browser ${version} cannot be installed: ${error.reason}`)
    )
  )
  const done = yield* BrowserBuilds.install(directory, version, usable, listUrl, runnable, {
    keeps: isPinned,
    running
  }).pipe(
    // What the decoder said of a refused library stays in, as this is the installer's own output about its files.
    Effect.catch((error) => notDone(error._tag === "BuildLibraryRefused" ? error.messageForInstaller : saidOf(error)))
  )
  return yield* thenDatabase(
    done.madeCurrentByAnother
      ? installLines.meanwhile(version, done.executablePath, wins)
      : installLines.installed(version, done.executablePath, replacing, ending),
    done.executablePath,
    Effect.succeed({ list, listUrl })
  )
})

/** Fails the database's read of the release list (`LocationDatabaseStep.take`), saying why. */
const unavailable = (message: string) => Effect.fail(new LocationDatabaseStep.ReleaseListNotRead({ message }))

/**
 * A line that names a build's executable `xrio` installed or made the
 * default, `before` it and `after` it, the executable a path it holds
 * ({@link held}), on `platform`, this process's by default.
 */
export const atExecutable = (
  before: string,
  executablePath: string,
  after: string,
  platform?: NodeJS.Platform
): OwnLine => [before, held(executablePath, platform), after]

/**
 * What `xrio browser update` says of the build it found installed, of one
 * another install installed meanwhile, and of the one it installed, `wins`
 * after it where a setting names another browser (`stillWins`): each
 * naming its executable as a path `xrio` holds ({@link atExecutable}), on
 * `platform`, this process's by default. The command writes each as it is.
 */
export const updateLines = {
  installedAlready: (version: string, executablePath: string, wins: string, platform?: NodeJS.Platform): OwnLine =>
    atExecutable(`Xrio Browser ${version} is installed already, at `, executablePath, wins, platform),
  meanwhile: (version: string, executablePath: string, wins: string, platform?: NodeJS.Platform): OwnLine =>
    atExecutable(
      `Xrio Browser ${version}, which another install installed meanwhile, is as new, at `,
      executablePath,
      wins,
      platform
    ),
  installed: (
    version: string,
    replaces: string,
    executablePath: string,
    wins: string,
    platform?: NodeJS.Platform
  ): OwnLine =>
    atExecutable(
      `Installed Xrio Browser ${version}${replaces} at `,
      executablePath,
      wins === "" ? "; xrio runs it from the next Engine that starts" : wins,
      platform
    )
}

/**
 * What `xrio browser install` says of the build this release pins: found
 * installed and the default already, made the default meanwhile by another
 * install, made the default from a folder already on disk, and installed,
 * each naming its executable as a path `xrio` holds ({@link atExecutable}),
 * on `platform`, this process's by default. The command writes each as it
 * is.
 */
export const installLines = {
  installedAlready: (version: string, executablePath: string, wins: string, platform?: NodeJS.Platform): OwnLine =>
    atExecutable(
      `Xrio Browser ${version}, the build this release pins, is installed already, at `,
      executablePath,
      wins,
      platform
    ),
  meanwhile: (version: string, executablePath: string, wins: string, platform?: NodeJS.Platform): OwnLine =>
    atExecutable(
      `Xrio Browser ${version}, the build this release pins, which another install made the default meanwhile, is at `,
      executablePath,
      wins,
      platform
    ),
  madeDefault: (
    version: string,
    executablePath: string,
    replacing: string,
    ending: string,
    platform?: NodeJS.Platform
  ): OwnLine =>
    atExecutable(
      `Made Xrio Browser ${version}, the build this release pins, installed already at `,
      executablePath,
      `, the default${replacing}${ending}`,
      platform
    ),
  installed: (
    version: string,
    executablePath: string,
    replacing: string,
    ending: string,
    platform?: NodeJS.Platform
  ): OwnLine =>
    atExecutable(
      `Installed Xrio Browser ${version}, the build this release pins, at `,
      executablePath,
      `${replacing}${ending}`,
      platform
    )
}

const install = Command.make("install", { config: configFlag, settings: settingsFlags }, runInstall).pipe(
  Command.withDescription(
    "Install the build of Xrio Browser this release of xrio pins, from a release list signed by a key this release "
      + "trusts, verified by its SHA-256 and length; xrio runs it from the next Engine that starts where no setting "
      + "names a browser. Where no setting names the location database, fetch the one this release pins for that "
      + "build, verified the same way, unless the one in its default place is as new"
  )
)

/**
 * `xrio browser path`'s handler: writes the file these settings resolve the
 * browser to, the one an Engine started with them launches: the one a
 * setting names, for one named alone the file `PATH` holds of that name
 * (`browserFileOf`), or else the build `xrio browser install` or `update`
 * made the default for this release (`readSettings`). It reads the settings
 * alone: it starts, looks for and asks no Engine. A command uses a running
 * Engine only where it runs with the same settings, the browser among them,
 * where a browser no setting names is the default build, whichever build
 * that is (`Settings.comparable`): so the file is the browser of the next
 * Engine these settings start, and of a running Engine they use only until
 * another build is made the default, as `xrio browser update` or
 * `autoUpdate` makes one, while it runs, which still runs the build before;
 * what a running Engine runs is `xrio status`'s to say. The path is written
 * as it resolved, with nothing cut from it: it is the command's whole
 * answer, the caller's own setting asked for, and a file's name may hold
 * what reads as a URL's query or user info, as
 * `/opt/chrome:stable?beta/chrome`, which a cut would turn into another
 * file's. With `--json` it is JSON's text of it (`jsonLine`), and otherwise
 * one line with its control and format characters escaped and a backslash
 * doubled where an escape's text would otherwise follow it, so that a path
 * such as `C:\Users\x` is written as given (`printableLine`). With no
 * browser named and none
 * installed, or a setting that cannot be used, it ends as an invalid
 * request, code 2, as `xrio fetch` does.
 */
const runPath = Effect.fn("xrio.browser.path")(function*(input: {
  readonly json: boolean
  readonly config: Option.Option<string>
  readonly settings: SettingsFlags
}) {
  const requestId = randomUUID()
  const refuse = (message: string) => failWith(new InvalidRequest({ message }), requestId, input.json)
  const { reads } = yield* readSettings(input.config, input.settings).pipe(
    Effect.catch((problem) => refuse(problem.message))
  )
  if (Option.isNone(reads.browser.value)) return yield* refuse(nameTheBrowser)
  const file = yield* browserFileOf(reads.browser.value.value).pipe(
    Effect.catch((problem) => refuse(problem.message))
  )
  if (input.json) return yield* writeOutput(jsonLine({ data: { path: file }, meta: { requestId } }))
  return yield* writeOutput(printableLine(file))
})

const path = Command.make("path", {
  json: Flag.Boolean("json").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Write the path as JSON, in the envelope, or the error as JSON")
  ),
  config: configFlag,
  settings: settingsFlags
}, runPath).pipe(
  Command.withDescription(
    "Write the path of the browser an Engine started with these settings runs; it reads the settings and asks no "
      + "running Engine; xrio status names the browser a running Engine runs"
  )
)

/**
 * `xrio browser apparmor-profile`'s handler: writes Xrio Browser's AppArmor
 * profile for the browser these settings run, with why it is needed and
 * what it gives, and the two commands an administrator runs to install and
 * load it (`AppArmorProfile.instructions`). It changes nothing itself and
 * asks no Engine. A browser a setting names gets a profile for its one file;
 * with none named, the profile covers each build of the browser directory,
 * the ones `xrio browser update` installs, so that it can install the next,
 * and judges the build this release runs by the file its browser resolves
 * to, naming it where that profile does not cover it
 * (`AppArmorProfile.covers`); it judges no other build, which another release
 * installed and checks with its own command.
 * Each path is read as the system reads it (`Storage.systemPath`), each link
 * followed and each `..` read where the path has reached, since AppArmor
 * attaches a profile to the file a program runs from, as the Engine and
 * `xrio browser update` reach it. Any system but Linux is refused
 * (`AppArmorProfile.refusedOn`), as is a path that cannot be read so or that
 * `AppArmorProfile.unreadablePath` names, each as an invalid request, code 2,
 * as `xrio browser path` refuses.
 */
const runAppArmorProfile = Effect.fn("xrio.browser.apparmorProfile")(function*(input: {
  readonly config: Option.Option<string>
  readonly settings: SettingsFlags
}) {
  const requestId = randomUUID()
  const refuse = (message: string) => failWith(new InvalidRequest({ message }), requestId, false)
  const refused = AppArmorProfile.refusedOn(process.platform)
  if (refused !== undefined) return yield* refuse(refused)
  /** `written` as the system reads it, or the command's refusal, naming it, of one it cannot read so. */
  const systemPath = (written: string) =>
    Storage.systemPath(written).pipe(
      Effect.catch((error) => refuse(`${error.path} cannot be read as the system reads it: ${error.reason}`))
    )
  /** Writes the profile for `attachment`, or refuses a path it cannot name. */
  const write = (attachment: AppArmorProfile.Attachment, installed?: AppArmorProfile.Installed) => {
    const text = AppArmorProfile.instructions(attachment, installed)
    return text === undefined ? refuse(AppArmorProfile.unreadablePath(attachment)) : writeOutput(text)
  }
  // Only whether a setting names a browser is asked, so the default build is not resolved: one refused stops no
  // profile of the browser directory.
  const { reads } = yield* readSettings(input.config, input.settings, { resolveDefault: false }).pipe(
    Effect.catch((problem) => refuse(problem.message))
  )
  // An installed build stands for no setting: its profile is the browser directory's, which covers the next build too.
  const named = reads.browser.source._tag === "Default" ? Option.none() : reads.browser.value
  if (Option.isSome(named)) {
    const file = yield* systemPath(
      yield* browserFileOf(named.value).pipe(Effect.catch((problem) => refuse(problem.message)))
    )
    return yield* write({ _tag: "File", path: file })
  }
  const directory = yield* browserDirectoryOf(reads.browserDirectory.value).pipe(
    Effect.catch((problem) => refuse(problem.message))
  )
  // The build this release runs, looked up here alone, since the settings were read without it: one that is refused,
  // or cannot be read, is left out of the profile's note, and the profile is the browser directory's all the same; no
  // other build is judged, as another release installed it and checks it with its own command.
  const installed = yield* SessionPool.runnableBuilds().pipe(
    Effect.flatMap((runnable) => BrowserBuilds.current(directory, runnable)),
    Effect.map(Option.getOrUndefined),
    Effect.orElseSucceed(() => undefined)
  )
  return yield* write({ _tag: "Builds", directory: yield* systemPath(directory) }, installed)
})

const apparmorProfile = Command.make(
  "apparmor-profile",
  { config: configFlag, settings: settingsFlags },
  runAppArmorProfile
)
  .pipe(
    Command.withDescription(
      "Write the AppArmor profile that lets the browser these settings run have the unprivileged user namespaces its "
        + "sandbox needs, on a Linux host that restricts them, with the two commands an administrator runs to install "
        + "and load it; it changes nothing itself"
    )
  )

/**
 * `xrio browser`: the builds of Xrio Browser that `xrio` runs, and, only
 * where `WidevineRelease.widevineShips` is on, the commands that supply
 * Google's Widevine module, whether `xrio` runs from a package or from its
 * source.
 */
export const browserCommand = Command.make("browser").pipe(
  Command.withDescription("Manage the build of Xrio Browser that xrio runs, and name the browser it runs"),
  Command.withSubcommands([
    install,
    update,
    path,
    versionCommand,
    apparmorProfile,
    ...(widevineShips ? widevineCommands : [])
  ])
)
