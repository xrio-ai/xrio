// SPDX-License-Identifier: AGPL-3.0-only
/**
 * `xrio browser widevine`: Google's Widevine module, which Xrio Browser
 * never carries, supplied by the user, downloaded from Google's update
 * server or copied from Google Chrome; and the download `xrio serve` makes
 * as it starts where `XRIO_WIDEVINE_DOWNLOAD` asks for one, as in the image
 * (`widevineAtStart`). Nothing downloads the module but these, at the
 * user's request. `xrio browser` registers the commands, and `xrio serve`
 * reads the variable, only where `WidevineRelease.widevineShips` says so,
 * and a package's build otherwise puts `NoWidevineCommand.ts` in this
 * module's place.
 */
import type { Engine } from "@xrio-dev/engine"
import { SessionPool } from "@xrio-dev/engine"
import { Config, Effect, Option, Schema } from "effect"
import { Command, Flag } from "effect/cli"
import { startWarningsOf } from "xrio-contract"
import { firstFfiRelease } from "xrio-contract/windows"
import * as BrowserBuilds from "./BrowserBuilds.ts"
import { configFlag, Place } from "./ConfigFile.ts"
import { Exit, usageError, widevineNotSupplied } from "./ExitCode.ts"
import { chromePackageWidevineFolder, chromeUpdatesWidevineFolder, defaultWidevineFolder } from "./Folders.ts"
import { printableLine, warn, writeOwnOutput } from "./Output.ts"
import * as PathNaming from "./PathNaming.ts"
import { browserFileOf, type Reads, readSettings, type SettingsFlags, settingsFlags } from "./Settings.ts"
import * as WidevineCopy from "./WidevineCopy.ts"
import * as WidevineDownload from "./WidevineDownload.ts"
import * as WidevineFolder from "./WidevineFolder.ts"
import { notSupplied } from "./WidevineFolder.ts"

/** Says `message` on standard error and exits with `code`, `widevineNotSupplied` where not given. */
const endWith = (message: string, code = widevineNotSupplied) =>
  Effect.andThen(warn(message), Effect.fail(new Exit({ code })))

/** Refuses anything but Linux x64, the one system whose builds of Xrio Browser load a module the user supplies. */
const onLinuxX64 = Effect.suspend(() =>
  process.platform === "linux" && process.arch === "x64"
    ? Effect.void
    : Effect.fail(notSupplied(
      `Xrio Browser loads Google's Widevine module on Linux x64 alone, not on ${process.platform} ${process.arch}`
    ))
)

/**
 * What the commands' help says of where they run: the system, and the Node
 * release whose `node:ffi` the move into the Widevine folder needs, the one
 * the refusal on an earlier Node names (`firstFfiRelease`).
 */
const runsOn = `Linux x64 alone, on Node ${firstFfiRelease} or later`

/** The default Widevine folder of the home folder `Place` gives (`defaultWidevineFolder`), or why it cannot be made. */
const widevineFolder = Effect.fn("xrio.browser.widevine.widevineFolder")(function*() {
  const { home } = yield* Place
  return yield* defaultWidevineFolder(home).pipe(
    Effect.mapError((error) =>
      notSupplied(
        `The Widevine folder cannot be made: ${
          error._tag === "ConfigError" ? error.message : error.advice("set HOME or XDG_CACHE_HOME")
        }`
      )
    )
  )
})

/**
 * What the commands' help says of when the module is loaded: by the Engine
 * of each `xrio serve` and `xrio fetch` started afterwards, which reads the
 * Widevine folder as it starts (`withWidevineModule`).
 */
const takenAtStart =
  "The newest module in the Widevine folder is loaded by every Session of an Engine started afterwards; an Engine "
  + "already running takes it at its next start"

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
    return yield* BrowserBuilds.versionOf(browserFile.value).pipe(
      Effect.mapError((error) => notSupplied(error.message))
    )
  }
  const madeFor = yield* SessionPool.personaLibraryVersion().pipe(
    Effect.mapError((error) => notSupplied(`The Persona library cannot be read: ${error.message}`))
  )
  return yield* Option.match(madeFor, {
    onNone: () =>
      Effect.fail(notSupplied("No browser is named or installed, and this release is made for no one version")),
    onSome: Effect.succeed
  })
})

/**
 * Downloads the module for the version of the browser `reads` run
 * (`versionToAskFor`), from Google's update server, into the default
 * Widevine folder (`WidevineDownload.download`), and gives the line that
 * says where it put it, or that the module of the version the server offers
 * is there already. Linux x64 alone. Fails with the setting's own problem
 * where the browser it names cannot be used. Each path in the Widevine
 * folder its refusal and its line name, and each step of the download that
 * fails records on its span, is named as `naming` names it: so that
 * `xrio serve`, whose standard error a service's log may keep, writes the
 * module's folder cut too.
 */
const downloadFor = Effect.fn("xrio.browser.widevine.downloadFor")(function*(
  reads: Reads,
  naming: PathNaming.PathNaming = PathNaming.asWritten
) {
  yield* onLinuxX64
  const folder = yield* widevineFolder()
  const browserFile = yield* Effect.transposeOption(Option.map(reads.browser.value, (named) => browserFileOf(named)))
  const browserVersion = yield* versionToAskFor(browserFile)
  const done = yield* WidevineDownload.download(folder, browserVersion, naming)
  const at = printableLine(naming.path(done.folder))
  return done.inPlaceAlready
    ? `Google's Widevine module ${done.version}, the one Google's update server offers for browser version `
      + `${browserVersion}, is at ${at} already`
    : `Downloaded Google's Widevine module ${done.version} for browser version ${browserVersion} from Google's `
      + `update server, verified by Google's signatures, to ${at}`
})

/**
 * `xrio browser widevine download`'s handler: the download `downloadFor`
 * makes, with the line it gives on standard output. A setting that cannot
 * be used ends it with code 2 (`usageError`).
 */
const runDownload = Effect.fn("xrio.browser.widevine.download")(function*(input: {
  readonly config: Option.Option<string>
  readonly settings: SettingsFlags
}) {
  const { reads } = yield* readSettings(input.config, input.settings).pipe(
    Effect.catch((problem) => endWith(problem.message, usageError))
  )
  const line = yield* downloadFor(reads).pipe(
    Effect.catch((error) =>
      error._tag === "WidevineNotSupplied" ? endWith(error.message) : endWith(error.message, usageError)
    )
  )
  return yield* writeOwnOutput(line)
})

const download = Command.make("download", { config: configFlag, settings: settingsFlags }, runDownload).pipe(
  Command.withDescription(
    "Download Google's Widevine module for the version of the browser xrio runs from Google's update server, "
      + `verified by its length, its SHA-256 and Google's signatures, into xrio's Widevine folder; ${runsOn}. `
      + "Nothing else downloads it, but xrio serve where XRIO_WIDEVINE_DOWNLOAD=true asks it to. " + takenAtStart
  )
)

/**
 * Where Google Chrome on Linux keeps its Widevine module, for the home
 * folder `home`: its package's folder, and the folder of its updates,
 * named from `XDG_CONFIG_HOME` only as the copy reads it, where no folder
 * is named, so that a variable of Chrome's own places stops neither a copy
 * that names one nor one from the package's folder.
 */
export const chromePlaces = (home: string): WidevineCopy.ChromePlaces => ({
  installed: chromePackageWidevineFolder,
  updated: chromeUpdatesWidevineFolder(home).pipe(
    Effect.mapError((error) =>
      notSupplied(
        `Google Chrome's folder of updates cannot be named: ${
          error._tag === "ConfigError" ? error.message : error.advice("set HOME or XDG_CONFIG_HOME")
        }`
      )
    )
  )
})

/**
 * `xrio browser widevine copy`'s handler: copies the module from Google
 * Chrome's own, or from the folder `--from` names, into the default
 * Widevine folder (`WidevineCopy.copy`), and says where it put it, or that
 * a module of its version is there already. Linux x64 alone.
 */
const runCopy = Effect.fn("xrio.browser.widevine.copy")(function*(input: { readonly from: Option.Option<string> }) {
  const line = yield* Effect.gen(function*() {
    yield* onLinuxX64
    const folder = yield* widevineFolder()
    const { home } = yield* Place
    const done = yield* WidevineCopy.copy(folder, input.from, chromePlaces(home))
    return done.inPlaceAlready
      ? `Google's Widevine module ${done.version}, the one in ${printableLine(done.from)}, is at `
        + `${printableLine(done.folder)} already`
      : `Copied Google's Widevine module ${done.version} from ${printableLine(done.from)} to `
        + printableLine(done.folder)
  }).pipe(Effect.catch((error) => endWith(error.message)))
  return yield* writeOwnOutput(line)
})

const copy = Command.make("copy", {
  from: Flag.String("from").pipe(
    Flag.optional,
    Flag.withDescription(
      "The folder that holds the module to copy, with its manifest.json, as Google Chrome keeps one. Without it, the "
        + "newest module in Google Chrome's own folders: the one its package installs, /opt/google/chrome/WidevineCdm, "
        + "and those its updates put in its user data directory"
    )
  )
}, runCopy).pipe(
  Command.withDescription(
    `Copy Google's Widevine module from Google Chrome on this machine into xrio's Widevine folder; ${runsOn}. `
      + "It is read only from folders no other account may change, and nothing is downloaded. " + takenAtStart
  )
)

const widevine = Command.make("widevine").pipe(
  Command.withDescription("Supply Google's Widevine module, which Xrio Browser does not carry"),
  Command.withSubcommands([download, copy])
)

/** The commands `xrio browser` takes for Widevine. */
export const widevineCommands = [widevine] as const

/**
 * `XRIO_WIDEVINE_DOWNLOAD`, the opt-in to the download `xrio serve` makes
 * as it starts, as a container of the image is told to: `true` or `false`,
 * written so, and false where unset or empty. Any other value is refused,
 * the `1`, `yes` or `on` that a boolean setting of Effect's takes for true
 * among them, so that nothing but the word asks Google for anything. It is
 * read from its variable alone, as the image's settings are given, never
 * from `xrio.yaml`.
 */
const downloadAtStart = Effect.fn("xrio.serve.widevine.downloadAtStart")(function*() {
  const value = yield* Config.option(Config.String("XRIO_WIDEVINE_DOWNLOAD")).pipe(
    Effect.mapError((error) => notSupplied(`XRIO_WIDEVINE_DOWNLOAD cannot be read: ${error.message}`))
  )
  const given = Schema.decodeUnknownOption(OptIn)(Option.getOrElse(value, () => ""))
  // Its value is never written back, as a token a deployment's settings gave it by mistake could be.
  if (Option.isNone(given)) {
    return yield* notSupplied("XRIO_WIDEVINE_DOWNLOAD takes true or false, written so, and nothing else")
  }
  return given.value === "true"
})

/** The values `XRIO_WIDEVINE_DOWNLOAD` takes: the two words, and none, as unset. */
const OptIn = Schema.Literals(["true", "false", ""])

/**
 * What `xrio serve` does for Widevine before its Engine starts, once every
 * setting it refuses, its listener's among them, has been read: where
 * `XRIO_WIDEVINE_DOWNLOAD` is true, the download `xrio browser widevine
 * download` makes (`downloadFor`), for the browser `reads` run, whose line
 * it writes on standard error, as standard output gives the Engine's
 * address alone; otherwise nothing, and nothing is asked of Google. A
 * download that fails fails the start, so that an Engine never runs
 * without the module the user asked for. The paths its refusal and its
 * line name are cut, and a system's error named by its code
 * (`PathNaming.cleaned`), since each span the download records a failure on
 * is one the Engine's traces export, and a service's log may keep its
 * standard error, as the Engine's start warnings name the Widevine folder.
 */
export const widevineAtStart = Effect.fn("xrio.serve.widevine")(function*(reads: Reads) {
  if (!(yield* downloadAtStart())) return
  yield* warn(yield* downloadFor(reads, PathNaming.cleaned))
})

/**
 * The Engine's options `options`, with the module its browsers load
 * (`LaunchOptions.widevineModule`): the newest whole module in the default
 * Widevine folder, as `WidevineFolder.found` reads it once, as the Engine
 * starts, so that one put there later is taken at the Engine's next start;
 * and the warnings it gives, held to the contract's bounds and logged: one
 * for each module it does not take, and for a Widevine folder
 * that fails its bound, naming why, as
 * the Engine starts without it, so that pages see Widevine as unavailable.
 * A Widevine folder that is not there, or that cannot be named, as where the
 * home folder is relative, gives none, and no warning: no command could
 * have put a module there. Linux x64 alone, the one system whose builds of
 * Xrio Browser load a module; elsewhere nothing is read.
 */
export const withWidevineModule = Effect.fn("xrio.widevine.module")(function*(options: Engine.EngineOptions) {
  if (process.platform !== "linux" || process.arch !== "x64") return { options, warnings: [] }
  const folder = yield* widevineFolder().pipe(Effect.option)
  const looked: WidevineFolder.Looked = Option.isNone(folder)
    ? { module: Option.none(), warnings: [] }
    : yield* WidevineFolder.found(folder.value)
  // Held to the contract's bounds before they are logged, so that the log, its export and `GET /v1/engine` carry the
  // same text: each already names its paths cut and a system's error by its code (`WidevineFolder.found`), so it holds
  // nothing of a path the export would cut again.
  const warnings = startWarningsOf(looked.warnings)
  yield* Effect.forEach(warnings, (warning) => Effect.logWarning(warning), { discard: true })
  const loading: Engine.EngineOptions = Option.match(looked.module, {
    onNone: () => options,
    onSome: (module) => ({ ...options, browser: { ...options.browser, widevineModule: module.folder } })
  })
  return { options: loading, warnings }
})
