// SPDX-License-Identifier: AGPL-3.0-only
import { ReleaseList, SessionPool } from "@xrio-dev/engine"
import { Effect, FileSystem, Option, Result } from "effect"
import { Command, Flag } from "effect/cli"
import { randomUUID } from "node:crypto"
import { basename, dirname, resolve } from "node:path"
import { InvalidRequest } from "xrio-contract"
import * as AppArmorProfile from "./AppArmorProfile.ts"
import * as BrowserBuilds from "./BrowserBuilds.ts"
import { configFlag } from "./ConfigFile.ts"
import { Exit, notUpdated, usageError } from "./ExitCode.ts"
import { joinedAsWritten } from "./Folders.ts"
import { failWith, jsonLine, printableLine, warn, writeOutput, writeOwnOutput } from "./Output.ts"
import {
  browserDirectoryOf,
  browserFileOf,
  describeSource,
  nameTheBrowser,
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

/**
 * `xrio browser path`'s handler: writes the file these settings resolve the
 * browser to, the one an Engine started with them launches: the one a
 * setting names, for one named alone the file `PATH` holds of that name
 * (`browserFileOf`), or else the build `xrio browser update` installed last
 * for this release (`readSettings`). It reads the settings alone: it starts,
 * looks for and asks no Engine. A command uses a running Engine only where
 * it runs with the same settings, the browser's file among them, so the
 * file is the browser of every Engine these settings use or start; what a
 * running Engine was started with is `xrio status`'s to say. The path is
 * written as it resolved, with nothing cut from it: it is the command's whole
 * answer, the caller's own setting asked for, and a file's name may hold what
 * reads as a URL's query or user info, as `/opt/chrome:stable?beta/chrome`,
 * which a cut would turn into another file's. With `--json` it is JSON's text
 * of it (`jsonLine`), and otherwise one line with its backslashes doubled and
 * its control and format characters escaped (`printableLine`). With no browser
 * named and none installed, or a setting that cannot be used, it ends as an
 * invalid request, code 2, as `xrio fetch` does.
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
 * `written` as the system resolves it, where a profile's path must name it: the
 * longest part of it that exists, its links followed, then the rest as
 * written, for a folder or a file not made yet.
 */
const resolvedPath = Effect.fn("xrio.browser.resolvedPath")(function*(written: string) {
  const fileSystem = yield* FileSystem.FileSystem
  let existing = resolve(written)
  const rest: Array<string> = []
  while (true) {
    const real = yield* fileSystem.realPath(existing).pipe(Effect.option)
    if (Option.isSome(real)) return joinedAsWritten(real.value, ...rest)
    const parent = dirname(existing)
    if (parent === existing) return resolve(written)
    rest.unshift(basename(existing))
    existing = parent
  }
})

/**
 * `xrio browser apparmor-profile`'s handler: writes Xrio Browser's AppArmor
 * profile for the browser these settings run, with why it is needed and
 * what it gives, and the two commands an administrator runs to install and
 * load it (`AppArmorProfile.instructions`). It changes nothing itself and
 * asks no Engine. A browser a setting names gets a profile for its one file;
 * with none named, the profile covers each build of the browser directory,
 * the ones `xrio browser update` installs, so that it can install the next.
 * Each path is the one the system resolves, since AppArmor attaches a profile
 * to the file a program runs from, links followed. AppArmor is Linux's, so
 * any other system is refused, as is a path no profile can name, each as an
 * invalid request, code 2, as `xrio browser path` refuses.
 */
const runAppArmorProfile = Effect.fn("xrio.browser.apparmorProfile")(function*(input: {
  readonly config: Option.Option<string>
  readonly settings: SettingsFlags
}) {
  const requestId = randomUUID()
  const refuse = (message: string) => failWith(new InvalidRequest({ message }), requestId, false)
  if (process.platform !== "linux") {
    return yield* refuse("AppArmor is Linux's: the browser needs no profile on this system")
  }
  const { reads } = yield* readSettings(input.config, input.settings).pipe(
    Effect.catch((problem) => refuse(problem.message))
  )
  // An installed build stands for no setting: its profile is the browser directory's, which covers the next build too.
  const named = reads.browser.source._tag === "Default" ? Option.none() : reads.browser.value
  const attachment: AppArmorProfile.Attachment = Option.isSome(named)
    ? {
      _tag: "File",
      path: yield* resolvedPath(
        yield* browserFileOf(named.value).pipe(Effect.catch((problem) => refuse(problem.message)))
      )
    }
    : {
      _tag: "Builds",
      directory: yield* resolvedPath(
        yield* browserDirectoryOf(reads.browserDirectory.value).pipe(Effect.catch((problem) => refuse(problem.message)))
      )
    }
  const text = AppArmorProfile.instructions(attachment)
  if (text === undefined) {
    return yield* refuse(
      `${attachment._tag === "File" ? "The browser's path" : "The browser directory's path"} holds a control `
        + "character, which no AppArmor profile can name"
    )
  }
  return yield* writeOutput(text)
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

/** `xrio browser`: the builds of Xrio Browser that `xrio` runs. */
export const browserCommand = Command.make("browser").pipe(
  Command.withDescription("Manage the build of Xrio Browser that xrio runs, and name the browser it runs"),
  Command.withSubcommands([update, path, apparmorProfile])
)
