// SPDX-License-Identifier: AGPL-3.0-only
/**
 * `xrio browser widevine`: Google's Widevine module, which Xrio Browser
 * never carries, supplied by the user. Nothing downloads it but this command,
 * run by the user. A package built from this checkout carries it only where
 * `WidevineRelease.widevineShips` says so: otherwise the package's build puts
 * `NoWidevineCommand.ts` in its place, and the command is not there.
 */
import { SessionPool } from "@xrio-dev/engine"
import { Effect, Option } from "effect"
import { Command } from "effect/cli"
import { Place } from "./ConfigFile.ts"
import { Exit, widevineNotDownloaded } from "./ExitCode.ts"
import { defaultWidevineFolder } from "./Folders.ts"
import { printableLine, warn, writeOwnOutput } from "./Output.ts"
import * as WidevineDownload from "./WidevineDownload.ts"

/** Says `message` on standard error and exits with `widevineNotDownloaded`. */
const notDownloaded = (message: string) =>
  Effect.andThen(warn(message), Effect.fail(new Exit({ code: widevineNotDownloaded })))

/**
 * `xrio browser widevine download`'s handler: downloads the module for the
 * version of Xrio Browser this release is made for, from Google's update
 * server, into the default Widevine folder (`WidevineDownload.download`),
 * and says where it put it, or that the module of the version the server
 * offers is there already. Linux x64 alone: Xrio Browser loads a module the
 * user supplies there and nowhere else.
 */
const runDownload = Effect.fn("xrio.browser.widevine.download")(function*() {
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
  const browserVersion = yield* SessionPool.personaLibraryVersion().pipe(
    Effect.catch((error) => notDownloaded(`The Persona library cannot be read: ${error.message}`))
  )
  if (Option.isNone(browserVersion)) {
    return yield* notDownloaded(
      "This release of xrio is made for no one version of Xrio Browser to download a module for"
    )
  }
  const done = yield* WidevineDownload.download(folder, browserVersion.value).pipe(
    Effect.catch((error) => notDownloaded(error.message))
  )
  return yield* writeOwnOutput(
    done.inPlaceAlready
      ? `Google's Widevine module ${done.version}, the one Google's update server offers for Xrio Browser `
        + `${browserVersion.value}, is at ${printableLine(done.folder)} already`
      : `Downloaded Google's Widevine module ${done.version} for Xrio Browser ${browserVersion.value} from Google's `
        + `update server, verified by Google's signatures, to ${printableLine(done.folder)}`
  )
})

const download = Command.make("download", {}, runDownload).pipe(
  Command.withDescription(
    "Download Google's Widevine module for the version of Xrio Browser this release runs from Google's update "
      + "server, verified by its length, its SHA-256 and Google's signatures, into xrio's Widevine folder; Linux x64 "
      + "alone. Nothing else downloads it"
  )
)

const widevine = Command.make("widevine").pipe(
  Command.withDescription("Supply Google's Widevine module, which Xrio Browser does not carry"),
  Command.withSubcommands([download])
)

/** The commands `xrio browser` takes for Widevine. */
export const widevineCommands = [widevine] as const
