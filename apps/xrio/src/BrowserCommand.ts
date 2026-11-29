// SPDX-License-Identifier: AGPL-3.0-only
import { ReleaseList, SessionPool } from "@xrio/engine"
import { Effect, Option, Result } from "effect"
import { Command } from "effect/cli"
import * as BrowserBuilds from "./BrowserBuilds.ts"
import { configFlag } from "./ConfigFile.ts"
import { Exit, notUpdated, usageError } from "./ExitCode.ts"
import { printableLine, warn, writeOwnOutput } from "./Output.ts"
import {
  browserDirectoryOf,
  browserFileOf,
  describeSource,
  readSettings,
  type SettingsFlags,
  settingsFlags
} from "./Settings.ts"

/** Says `message` on standard error and exits with `code`. */
const stop = (message: string, code: number) => Effect.andThen(warn(message), Effect.fail(new Exit({ code })))

/** Says why the update installed nothing, keeping the build `xrio` ran, and exits with `notUpdated`. */
const failed = (error: { readonly message: string }) => stop(error.message, notUpdated)

/**
 * `xrio browser update`'s handler: installs the build of Xrio Browser that
 * `ReleaseList.nextBuild` chooses from the release list for this platform,
 * the newest newer security build that this release can run
 * (`SessionPool.runnableBuilds`), and makes it the one this release runs by
 * default (`BrowserBuilds.install`). It compares the list with the browser
 * `xrio` runs: the one a setting names, if any, which wins over the build
 * installed, or else the build this release runs by default
 * (`BrowserBuilds.current`). A named browser also stands in for an installed
 * build that cannot be used, which the update then tries to replace where
 * the list gives a build to install for the named browser, and for a browser
 * directory that cannot be used, which `BrowserBuilds.install`, where the
 * update reaches it, refuses before anything is downloaded. With neither, it
 * installs the newest build this release runs, as it does in place of a
 * browser this release is not made for, of any version, since an Engine of
 * this release refuses such a browser where Sessions present Personas, and
 * elsewhere its patches are made for another major version; with none on the
 * list, it says so, and fails. Where the build installed already stands for
 * the one chosen, as new and one this release runs
 * (`ReleaseList.standsFor`), it downloads nothing, and says that a setting
 * naming another browser wins over it. Where the list names a newer security
 * build, or, with no browser to compare with, any, but no build this release
 * runs qualifies by its version, the newest of them is refused before
 * anything is downloaded, naming the release of `xrio` it needs; a build
 * that qualifies is chosen whatever its download, which may then fail its
 * check. A setting that cannot be used, a named browser that does not say
 * its version among them, or no list to go by, ends it with code 2
 * (`usageError`). It ends with `notUpdated`, the build `xrio` ran kept,
 * where the Persona library cannot be read, the list cannot be read, the
 * list names no build this release runs where it needs one, the build the
 * list gives in its place is one this release is not made for, or a build
 * cannot be downloaded, verified or installed.
 */
const runUpdate = Effect.fn("xrio.browser.update")(function*(input: {
  readonly config: Option.Option<string>
  readonly settings: SettingsFlags
}) {
  const { reads } = yield* readSettings(input.config, input.settings).pipe(
    Effect.catch((problem) => stop(problem.message, usageError))
  )
  const directory = yield* browserDirectoryOf(reads.browserDirectory.value).pipe(
    Effect.catch((problem) => stop(problem.message, usageError))
  )
  if (Option.isNone(reads.releaseList.value)) {
    return yield* stop(
      "Name the release list to update from: --release-list, XRIO_RELEASE_LIST or releaseList in xrio.yaml",
      usageError
    )
  }
  const listUrl = new URL(reads.releaseList.value.value)
  const runnable = yield* SessionPool.runnableBuilds(process.platform).pipe(Effect.catch(failed))
  const { names, source } = reads.browser
  // The browser a setting names, which wins over the build installed; the default is the build installed itself.
  const named = source._tag === "Default" ? Option.none<string>() : reads.browser.value
  const installed = yield* BrowserBuilds.current(directory, runnable).pipe(
    // A named browser stands in for an installed build that cannot be used, which this update then tries to
    // replace where the list gives a build to install for it, and for a browser directory that cannot be used,
    // which `BrowserBuilds.install`, where the update reaches it, refuses before anything is downloaded.
    Effect.catch((error) => Option.isSome(named) ? Effect.succeedNone : failed(error))
  )
  // None where no browser is named and none installed for this release: the update then installs its first.
  const running = Option.isSome(named)
    // A setting that cannot be used, as one naming no browser that says its version.
    ? yield* browserFileOf(named.value).pipe(
      Effect.flatMap(BrowserBuilds.versionOf),
      Effect.catch((error) => stop(error.message, usageError))
    )
    : Option.getOrUndefined(Option.map(installed, ({ version }) => version))
  const wins = Option.isSome(named)
    ? `; ${describeSource(names, source)} still names the browser xrio runs, which wins over it`
    : ""
  const list = yield* ReleaseList.read(reads.releaseList.value.value).pipe(
    Effect.catch((error) => stop(`The release list cannot be read: ${error.reason}`, notUpdated))
  )
  const platform = ReleaseList.thisPlatform()
  const next = ReleaseList.nextBuild(ReleaseList.foundIn(list, listUrl, platform), running, runnable)
  if (next === undefined) {
    // Never up to date where this release is not made for it: an Engine of this release refuses it where Sessions
    // present Personas, and elsewhere its patches are made for another major version.
    if (running === undefined || !ReleaseList.runs(runnable, running)) {
      return yield* stop(
        (running === undefined
          ? "No build of Xrio Browser is installed for this release of xrio"
          : `Xrio Browser ${running} is not a build this release of xrio is made for`)
          + `, and the release list names no security build for ${platform} that it is made for`,
        notUpdated
      )
    }
    return yield* writeOwnOutput(
      `Xrio Browser ${running} is up to date: the release list names no newer security build for ${platform} `
        + "that this release runs"
    )
  }
  if (next._tag === "NeedsRelease") {
    // Refused before anything is downloaded, measured against what this release is made for.
    if (next.reason === "Unknown") {
      return yield* stop(
        `Xrio Browser ${next.version} needs the release of xrio made for it: this release's Persona library is not `
          + "for one version, so no build is one it runs",
        notUpdated
      )
    }
    const { madeFor } = next
    const why = next.reason === "LaterMajor"
      ? `it is of a later major version than this release, made for Xrio Browser ${madeFor}, runs, and the release `
        + "made for it carries the patches and the Persona library for it"
      : next.reason === "EarlierMajor"
      ? `it is of an earlier major version than this release, made for Xrio Browser ${madeFor}, runs`
      : `this release runs Xrio Browser ${madeFor} alone, where its Sessions present Personas, and the release made `
        + `for ${next.version} carries the Persona library for it`
    return yield* stop(
      `Xrio Browser ${next.version} needs ${next.release === "earlier" ? "an earlier" : "a newer"} release of xrio: `
        + why,
      notUpdated
    )
  }
  // A build installed already counts only where this release runs it, as an Engine would refuse another.
  if (Option.isSome(installed) && ReleaseList.standsFor(runnable, installed.value.version, next.version)) {
    // Installed already: nothing to download.
    return yield* writeOwnOutput(
      `Xrio Browser ${installed.value.version} is installed already, at `
        + `${printableLine(installed.value.executablePath)}${wins}`
    )
  }
  const usable = ReleaseList.downloadOf(list, listUrl, next.version, platform)
  if (Result.isFailure(usable)) {
    return yield* stop(`Xrio Browser ${next.version} cannot be installed: ${usable.failure}`, notUpdated)
  }
  const done = yield* BrowserBuilds.install(directory, next.version, usable.success, listUrl, runnable).pipe(
    Effect.catch(failed)
  )
  if (done.madeCurrentByAnother) {
    return yield* writeOwnOutput(
      `Xrio Browser ${done.current}, which another xrio browser update installed meanwhile, is as new, at `
        + `${printableLine(done.executablePath)}${wins}`
    )
  }
  return yield* writeOwnOutput(
    `Installed Xrio Browser ${next.version}${running === undefined ? "" : `, which replaces ${running},`} at `
      + printableLine(done.executablePath)
      + (wins === "" ? "; xrio runs it from the next Engine that starts" : wins)
  )
})

const update = Command.make("update", { config: configFlag, settings: settingsFlags }, runUpdate).pipe(
  Command.withDescription(
    "Install the newest security build of Xrio Browser on the release list that this release of xrio runs, "
      + "verified by its SHA-256, when the browser xrio runs is older, is one this release is not made for, or is "
      + "none; xrio runs it from the next Engine that starts where no setting names a browser"
  )
)

/** `xrio browser`: the builds of Xrio Browser that `xrio` runs. */
export const browserCommand = Command.make("browser").pipe(
  Command.withDescription("Manage the build of Xrio Browser that xrio runs"),
  Command.withSubcommands([update])
)
