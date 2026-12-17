// SPDX-License-Identifier: AGPL-3.0-only
/**
 * What the Session Pool reads of the browser builds it can run, without
 * running one: the Persona library's version and the builds it was made
 * for, a build's own library and the file that names it. Kept apart from the
 * Session Pool, which re-exports them, so that `xrio` finds the default
 * browser without loading the pool's runtime.
 */
import type { CdpBrowserError } from "@xrio-ai/driver"
import * as Browser from "@xrio-ai/driver/Browser"
import type * as Connection from "@xrio-ai/driver/Connection"
import { Context, type Duration, Effect, Option, Schema } from "effect"
import { constants } from "node:fs"
import { open, realpath } from "node:fs/promises"
import { BuildIdentifier, BuildVersion } from "xrio-contract"
import { besideBuild, buildFileName, buildLibraryName, personaLibraryFolder } from "./Files.ts"
import * as PersonaLibrary from "./PersonaLibrary.ts"
import type { Runnable } from "./ReleaseList.ts"

/**
 * Whether Xrio Browser presents Personas on `platform`, and so runs with the
 * Persona library its build carries (`buildLibrary`): on Linux.
 */
export const presentsPersonasOn = (platform: NodeJS.Platform): boolean => platform === "linux"

/**
 * Why a build's Persona library was refused, then what the decoder said of
 * the entry it could not read, where it said anything: for the person who
 * installed the build, whose files they are, and not for a client of the
 * Engine, whose refusal leaves it out (`libraryRefusal`).
 */
export const libraryReasonForInstaller = (error: PersonaLibrary.PersonaLibraryError): string =>
  error.content === undefined ? error.reason : `${error.reason}: ${error.content}`

/** The one value `values` hold, if they hold one alone. */
const onlyOf = <A>(values: ReadonlyArray<A>): Option.Option<A> => {
  const distinct = new Set(values)
  const [only] = distinct
  return distinct.size === 1 && only !== undefined ? Option.some(only) : Option.none()
}

/**
 * The folder of the Persona library this release carries
 * (`Files.personaLibraryFolder`), which tells what builds it runs and probes
 * a browser with, unless a test gives another, as one that cannot be read.
 */
export const OwnLibraryFolder = Context.Reference<string>("xrio/engine/SessionPool/OwnLibraryFolder", {
  defaultValue: () => personaLibraryFolder
})

/**
 * The one browser version the Engine's own Persona library is for, if its
 * devices share one: the version of Xrio Browser this release is made for,
 * whose major version it runs (`runnableBuilds`). None when its devices
 * differ, as no version can then be told.
 */
export const personaLibraryVersion = Effect.fn("SessionPool.personaLibraryVersion")(function*() {
  return onlyOf((yield* PersonaLibrary.read(yield* OwnLibraryFolder)).map(([, entry]) => entry.device.browserVersion))
})

/**
 * Which builds of Xrio Browser this release of `xrio` runs
 * (`ReleaseList.Runnable`): any of the major version its own Persona library
 * is for, which its patches are made for, whose library is in the Persona
 * schema its own library is in, which the release list says of each build
 * (`ReleaseList.runsBuild`). Where Sessions present Personas
 * (`presentsPersonasOn`), the build's library must also pass this release's
 * checks (`buildLibrary`), which only its archive shows: `xrio browser
 * update` loads it before it installs the build, and the Engine as the
 * browser starts. When the Engine's library's devices differ in either, it
 * is made for no version or schema that can be told, and no build is taken
 * as one it runs. The release check and `xrio browser update` both ask it,
 * so that they agree on what this release runs.
 */
export const runnableBuilds = Effect.fn("SessionPool.runnableBuilds")(function*() {
  const devices = (yield* PersonaLibrary.read(yield* OwnLibraryFolder)).map(([, entry]) => entry.device)
  const runnable: Runnable = {
    madeFor: Option.getOrUndefined(onlyOf(devices.map((device) => device.browserVersion))),
    personaSchema: Option.getOrUndefined(onlyOf(devices.map((device) => device.schemaVersion)))
  }
  return runnable
})

/**
 * Where `name`, a file or folder at the top of a build's archive, is for the
 * build of Xrio Browser at `executablePath`, and whether it is there, at the
 * top of the archive as `Files.besideBuild` finds it, beside the executable
 * or, for a macOS build, beside its app bundle: the one for the path as
 * named, where it is there, so that a folder of links to a build's files can
 * give it another library, as CI gives a stage the library of the commit it
 * tests; else the one for the file the path resolves to, so that a link to a
 * build, as one a user puts on `PATH`, finds that build's own. The first is
 * given as the system resolves it, and the second for the executable as the
 * system resolves it, so that no later join of a folder's entries' names
 * reads a `..` after a link as text. Where neither is there, the second,
 * which a refusal then names.
 */
const foundBesideBuild = Effect.fn("SessionPool.foundBesideBuild")(function*(executablePath: string, name: string) {
  const named = yield* resolvedBySystem(besideBuild(executablePath, name))
  if (Option.isSome(named)) return { path: named.value, found: true }
  const path = besideBuild(Option.getOrElse(yield* resolvedBySystem(executablePath), () => executablePath), name)
  return { path, found: Option.isSome(yield* resolvedBySystem(path)) }
})

/**
 * The folder of the Persona library of the build of Xrio Browser at
 * `executablePath` (`foundBesideBuild`), there or not.
 */
export const buildLibraryFolder = Effect.fn("SessionPool.buildLibraryFolder")(function*(executablePath: string) {
  return (yield* foundBesideBuild(executablePath, buildLibraryName)).path
})

/**
 * Whether the browser at `executablePath` is a build of Xrio Browser unpacked
 * from its archive, which has the file that names its build
 * (`Files.buildFileName`) where it has its library (`foundBesideBuild`), as
 * Chrome has not. Only that the file is there is read, not what it holds,
 * and nothing is started.
 */
export const carriesBuildFile = Effect.fn("SessionPool.carriesBuildFile")(function*(executablePath: string) {
  return (yield* foundBesideBuild(executablePath, buildFileName)).found
})

const decodeBuildIdentifier = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ build: BuildIdentifier }))
)

/** The most `buildIdentifierOf` reads of a build's file, which the packer writes in a few hundred bytes. */
const buildFileLimit = 64 * 1024

/**
 * The text of `path` where it is a regular file of `limit` bytes at most, or
 * none. It is opened without waiting and read only once the open file shows
 * it is a regular one, so that a named pipe, a device or a long file in its
 * place holds up nothing: Node's `open` takes the flag that does this, which
 * the platform's `FileSystem` does not.
 */
const smallFileText = Effect.fn("SessionPool.smallFileText")((path: string, limit: number) =>
  Effect.acquireUseRelease(
    // Undefined where the system has no such flag, as on Windows.
    Effect.tryPromise(() => open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))),
    (handle) =>
      Effect.gen(function*() {
        const info = yield* Effect.tryPromise(() => handle.stat())
        if (!info.isFile() || info.size > limit) return Option.none<string>()
        // One byte past the limit, so that a file grown since its size was read is refused too.
        const buffer = Buffer.alloc(limit + 1)
        const { bytesRead } = yield* Effect.tryPromise(() => handle.read(buffer, 0, buffer.length, 0))
        return bytesRead > limit ? Option.none() : Option.some(buffer.subarray(0, bytesRead).toString("utf8"))
      }),
    (handle) => Effect.ignore(Effect.tryPromise(() => handle.close()))
  ).pipe(Effect.orElseSucceed(() => Option.none<string>()))
)

/**
 * The identifier of the build of Xrio Browser at `executablePath`, as the
 * file that names its build gives it (`Files.buildFileName`, found as
 * `foundBesideBuild` finds it, on its own), or none where that file is not
 * there, is not a regular file of `buildFileLimit` bytes at most, or gives
 * none, as for Chrome or a build run from its output directory. Only the
 * file is read, without waiting on anything in its place, and nothing is
 * started, so that no page of the browser can read it.
 */
export const buildIdentifierOf = Effect.fn("SessionPool.buildIdentifierOf")(function*(executablePath: string) {
  return Option.getOrUndefined(
    Option.map(Option.flatMap(yield* buildFileText(executablePath), decodeBuildIdentifier), ({ build }) => build)
  )
})

/** The text of the file that names the build of Xrio Browser at `executablePath`, read as `buildIdentifierOf` reads it. */
const buildFileText = Effect.fn("SessionPool.buildFileText")(function*(executablePath: string) {
  const { path } = yield* foundBesideBuild(executablePath, buildFileName)
  return yield* smallFileText(path, buildFileLimit)
})

const decodeBuiltAs = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ version: BuildVersion, build: Schema.optionalKey(BuildIdentifier) }))
)

/**
 * The version of the build of Xrio Browser at `executablePath`, and its
 * identifier where it gives one, as the file that names its build gives
 * them, read as `buildIdentifierOf` reads it; or none where that file gives
 * no version, as for Chrome. A build packed with its library alone writes the
 * version and no identifier. So `xrio browser version` names a browser a
 * setting names without starting it.
 */
export const builtAs = Effect.fn("SessionPool.builtAs")(function*(executablePath: string) {
  return Option.getOrUndefined(
    Option.map(
      Option.flatMap(yield* buildFileText(executablePath), decodeBuiltAs),
      ({ build, version }) => ({ version, build })
    )
  )
})

/**
 * `path` as the system resolves it, links followed, or none where it cannot:
 * by the system's own call, as `fs.promises.realpath` makes it, since the
 * callback form, which `FileSystem.realPath` uses, reads a `..` after a link
 * as text.
 */
export const resolvedBySystem = (path: string): Effect.Effect<Option.Option<string>> =>
  Effect.option(Effect.tryPromise(() => realpath(path)))

/**
 * The Persona library of the build of Xrio Browser at `executablePath`
 * (`buildLibraryFolder`), of `browserVersion`, held to this release's checks
 * (`libraryIn`).
 */
export const buildLibrary = Effect.fn("SessionPool.buildLibrary")(
  function*(executablePath: string, browserVersion: string) {
    return yield* libraryIn(yield* buildLibraryFolder(executablePath), browserVersion)
  }
)

/** How a pool reads the build's own files beside the browser it starts (`SessionPoolOptions.buildReads`). */
export interface BuildReads {
  readonly identifierOf: typeof buildIdentifierOf
  readonly library: typeof buildLibrary
}

/**
 * The Persona library a build of `browserVersion` carries in `folder`, held
 * to this release's checks (`PersonaLibrary.load`), as the Engine holds the
 * library of each build it starts: refused where the folder is missing, holds
 * no entry, with which its Sessions would present no Persona, or holds one
 * this release cannot read or one with a device for another version.
 */
export const libraryIn = Effect.fn("SessionPool.libraryIn")(function*(folder: string, browserVersion: string) {
  const entries = yield* PersonaLibrary.load(folder, browserVersion)
  if (entries.length === 0) {
    return yield* new PersonaLibrary.PersonaLibraryError({ entry: folder, reason: "it holds no entries" })
  }
  return entries
})

// JSON-RPC's code for a method the browser does not know.
const methodNotFound = -32601

/**
 * Whether a probe's command is known: any answer but that the method was not
 * found, a refusal of its parameters included, says the browser knows it.
 * The connection's failures fail the browser's start.
 */
export const knowsCommand = (probe: Effect.Effect<boolean, CdpBrowserError>) =>
  probe.pipe(
    Effect.catchTag("CdpProtocolError", (error) => Effect.succeed(error.code !== methodNotFound)),
    Effect.catchTags({
      CdpConnectionClosed: (error) =>
        Effect.fail(new Browser.BrowserLaunchError({ message: error.reason, stderr: "", cause: error })),
      CdpTimeout: (error) =>
        Effect.fail(
          new Browser.BrowserLaunchError({
            message: `The browser did not answer ${error.method}`,
            stderr: "",
            cause: error
          })
        ),
      CdpMessageTooLarge: (error) =>
        Effect.fail(
          new Browser.BrowserLaunchError({
            message: `The browser's answer to ${error.method} was too long to read`,
            stderr: "",
            cause: error
          })
        )
    })
  )

/**
 * Whether the browser is Xrio Browser. Xrio Browser refuses a Persona for
 * another browser version and creates nothing, where any other Chrome does
 * not know the command, so a probe with such a Persona tells them apart. The
 * Engine asks it as its browser starts, and `xrio browser update` of a build
 * before it becomes the one `xrio` runs; `timeout`, if given, bounds the
 * probe's answer.
 */
export const isXrioBrowser = Effect.fn("SessionPool.isXrioBrowser")(
  function*(connection: Connection.Connection, timeout?: Duration.Input) {
    const probe = PersonaLibrary.complete(yield* PersonaLibrary.anyDevice(yield* OwnLibraryFolder), "en-US", "light", {
      unloadBucket: 0,
      unloadRolloutPercent: 80
    })
    if (probe === undefined) return false
    return yield* connection.send("Xrio.createSessionContext", {
      persona: { ...probe, browserVersion: "1.0.0.0" }
    }, timeout === undefined ? undefined : { timeout }).pipe(
      Effect.flatMap(({ browserContextId }) =>
        Effect.as(Effect.ignore(connection.send("Target.disposeBrowserContext", { browserContextId })), true)
      ),
      knowsCommand
    )
  }
)
