// SPDX-License-Identifier: AGPL-3.0-only
/**
 * `xrio browser widevine`: Google's Widevine module, which Xrio Browser
 * never carries, supplied by the user. Nothing downloads it but this command,
 * run by the user. `xrio browser` registers it only where
 * `WidevineRelease.widevineShips` says so, and a package's build otherwise
 * puts `NoWidevineCommand.ts` in its place.
 */
import { SessionPool } from "@xrio-dev/engine"
import { Effect, Option } from "effect"
import { Command } from "effect/cli"
import * as BrowserBuilds from "./BrowserBuilds.ts"
import { configFlag, Place } from "./ConfigFile.ts"
import { Exit, usageError, widevineNotDownloaded } from "./ExitCode.ts"
import { defaultWidevineFolder } from "./Folders.ts"
import { printableLine, warn, writeOwnOutput } from "./Output.ts"
import { browserFileOf, readSettings, type SettingsFlags, settingsFlags } from "./Settings.ts"
import * as WidevineDownload from "./WidevineDownload.ts"

/** Says `message` on standard error and exits with `code`, `widevineNotDownloaded` where not given. */
const notDownloaded = (message: string, code = widevineNotDownloaded) =>
  Effect.andThen(warn(message), Effect.fail(new Exit({ code })))

/** Why no version can be asked for. */
const refused = (message: string) => new WidevineDownload.WidevineNotDownloaded({ message })

/**
 * The version an update check asks a module for: that of the browser
 * `browserFile`, the one these settings run, as it says when asked
 * (`BrowserBuilds.versionOf`), so that a build `xrio browser update`
 * installed, of a later build or patch than this release was made for, is
 * asked for as itself; or, where no setting names a browser and none is
 * installed, the version this release is made for, as its Persona library
 * gives it (`SessionPool.personaLibraryVersion`).
 */
export const versionToAskFor = Effect.fn("xrio.browser.widevine.versionToAskFor")(function*(
  browserFile: Option.Option<string>
) {
  if (Option.isSome(browserFile)) {
    return yield* BrowserBuilds.versionOf(browserFile.value).pipe(Effect.mapError((error) => refused(error.message)))
  }
  const madeFor = yield* SessionPool.personaLibraryVersion().pipe(
    Effect.mapError((error) => refused(`The Persona library cannot be read: ${error.message}`))
  )
  return yield* Option.match(madeFor, {
    onNone: () => Effect.fail(refused("No browser is named or installed, and this release is made for no one version")),
    onSome: Effect.succeed
  })
})

/**
 * `xrio browser widevine download`'s handler: downloads the module for the
 * version of the browser these settings run (`versionToAskFor`), from
 * Google's update server, into the default Widevine folder
 * (`WidevineDownload.download`), and says where it put it, or that the
 * module of the version the server offers is there already. Linux x64
 * alone, the one system whose builds of Xrio Browser load a module the user
 * supplies. A setting that cannot be used ends it with code 2
 * (`usageError`).
 */
const runDownload = Effect.fn("xrio.browser.widevine.download")(function*(input: {
  readonly config: Option.Option<string>
  readonly settings: SettingsFlags
}) {
  if (process.platform !== "linux" || process.arch !== "x64") {
    return yield* notDownloaded(
      `Xrio Browser loads Google's Widevine module on Linux x64 alone, not on ${process.platform} ${process.arch}`
    )
  }
  const { home } = yield* Place
  const folder = yield* defaultWidevineFolder(home).pipe(
    Effect.catch((error) =>
      notDownloaded(
        `The Widevine folder cannot be made: ${
          error._tag === "ConfigError" ? error.message : error.advice("set HOME or XDG_CACHE_HOME")
        }`
      )
    )
  )
  const { reads } = yield* readSettings(input.config, input.settings).pipe(
    Effect.catch((problem) => notDownloaded(problem.message, usageError))
  )
  const browserFile = yield* Effect.transposeOption(
    Option.map(
      reads.browser.value,
      (named) => browserFileOf(named).pipe(Effect.catch((problem) => notDownloaded(problem.message, usageError)))
    )
  )
  const browserVersion = yield* versionToAskFor(browserFile).pipe(Effect.catch((error) => notDownloaded(error.message)))
  const done = yield* WidevineDownload.download(folder, browserVersion).pipe(
    Effect.catch((error) => notDownloaded(error.message))
  )
  return yield* writeOwnOutput(
    done.inPlaceAlready
      ? `Google's Widevine module ${done.version}, the one Google's update server offers for browser version `
        + `${browserVersion}, is at ${printableLine(done.folder)} already`
      : `Downloaded Google's Widevine module ${done.version} for browser version ${browserVersion} from Google's `
        + `update server, verified by Google's signatures, to ${printableLine(done.folder)}`
  )
})

const download = Command.make("download", { config: configFlag, settings: settingsFlags }, runDownload).pipe(
  Command.withDescription(
    "Download Google's Widevine module for the version of the browser xrio runs from Google's update server, "
      + "verified by its length, its SHA-256 and Google's signatures, into xrio's Widevine folder; Linux x64 alone. "
      + "Nothing else downloads it"
  )
)

const widevine = Command.make("widevine").pipe(
  Command.withDescription("Supply Google's Widevine module, which Xrio Browser does not carry"),
  Command.withSubcommands([download])
)

/** The commands `xrio browser` takes for Widevine. */
export const widevineCommands = [widevine] as const
