// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, layer } from "@effect/vitest"
import { SessionPool } from "@xrio-dev/engine"
import { ConfigProvider, Effect, Exit, FileSystem, Option, Schema, Sink, Stdio } from "effect"
import { Command } from "effect/cli"
import { realpathSync } from "node:fs"
import { Place } from "../src/ConfigFile.ts"
import { joinedAsWritten } from "../src/Folders.ts"
import { versionToAskFor, widevineAtStart, widevineCommands } from "../src/WidevineCommand.ts"
import * as WidevineDownload from "../src/WidevineDownload.ts"
import * as WidevineFolder from "../src/WidevineFolder.ts"
import { settingsRead } from "./ReadSettings.ts"
import { archiveOf, browserScript, releases } from "./ServedBuilds.ts"
import { fileOf, updateServer, version } from "./WidevineServer.ts"
import { xrio } from "./Xrio.ts"

/** The versions an update check's body gives. */
const CheckVersions = Schema.fromJsonString(Schema.Struct({
  request: Schema.Struct({ prodversion: Schema.String, updaterversion: Schema.String })
}))

/** The version this release is made for, as its Persona library gives it, and a later patch of it. */
const madeFor = Option.getOrThrow(
  await Effect.runPromise(SessionPool.personaLibraryVersion().pipe(Effect.provide(NodeServices.layer)))
)
const [major = 0, minor = 0, build = 0, patch = 0] = madeFor.split(".").map(Number)
const later = `${major}.${minor}.${build}.${patch + 1}`

/** A sink for standard output or standard error that keeps what is written in `into`. */
const collect = (into: Array<string>) => () =>
  Sink.forEach((chunk: string | Uint8Array) =>
    Effect.sync(() => into.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)))
  )

/**
 * Runs `run` at the home folder `home`, with the variables `env` alone,
 * against a local update server, and gives the versions each update check
 * asked for, what was written on standard output and on standard error,
 * how `run` ended, and the module's folder in the default Widevine folder.
 */
const withUpdateServer = <A, E>(
  home: string,
  env: Readonly<Record<string, string>>,
  run: Effect.Effect<A, E, Stdio.Stdio | FileSystem.FileSystem | ConfigProvider.ConfigProvider>
) =>
  Effect.gen(function*() {
    const { asked, source } = yield* updateServer(fileOf())
    const written = { stdout: [] as Array<string>, stderr: [] as Array<string> }
    const exit = yield* Effect.exit(run.pipe(
      Effect.provideService(WidevineDownload.UpdateSource, source),
      Effect.provideService(Place, { workingDirectory: home, platform: process.platform, home }),
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })),
      Effect.provide(Stdio.layerTest({ stdout: collect(written.stdout), stderr: collect(written.stderr) }))
    ))
    return {
      asked: asked.checks.map(({ body }) => Schema.decodeUnknownSync(CheckVersions)(body).request),
      written: written.stdout.join("") + written.stderr.join(""),
      stderr: written.stderr.join(""),
      exit,
      folder: joinedAsWritten(home, ".cache", "xrio", "widevine", version)
    }
  })

/** `xrio browser widevine` run with `args` at the home folder `home`, as `withUpdateServer` runs it. */
const widevineRun = (home: string, args: ReadonlyArray<string>) => {
  const [widevine] = widevineCommands
  return withUpdateServer(home, {}, Command.runWith(widevine, { version: "test" })(args))
}

/** `xrio browser widevine download` run with `args` at the home folder `home`, as `withUpdateServer` runs it. */
const downloaded = (home: string, args: ReadonlyArray<string>) => widevineRun(home, ["download", ...args])

/**
 * What `xrio serve` does for Widevine as it starts (`widevineAtStart`), with
 * the settings read at the home folder `home` with the variables `env`, as
 * `withUpdateServer` runs it.
 */
const atStart = (home: string, env: Readonly<Record<string, string>>) =>
  Effect.gen(function*() {
    const place = { workingDirectory: home, platform: process.platform, home }
    const reads = Option.getOrThrow(yield* settingsRead(place, [], env))
    return yield* withUpdateServer(home, env, widevineAtStart(reads))
  })

/** A home folder of the test's own, as the system resolves it. */
const homeFolder = Effect.gen(function*() {
  const fileSystem = yield* FileSystem.FileSystem
  return realpathSync(yield* fileSystem.makeTempDirectoryScoped())
})

// The download runs on Linux x64 alone, and the stand-in browsers below are scripts.
describe.skipIf(process.platform !== "linux" || process.arch !== "x64")("xrio browser widevine download", () => {
  layer(NodeServices.layer, { excludeTestServices: true })((it) => {
    it.effect("asks the update server for the version the browser named says, a later patch than this release's", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const home = realpathSync(yield* fileSystem.makeTempDirectoryScoped())
        const browser = joinedAsWritten(home, "chrome")
        yield* fileSystem.writeFileString(browser, "#!/bin/sh\necho 'Chromium 156.0.8078.999'\n", { mode: 0o700 })
        const { asked, folder, written } = yield* downloaded(home, ["--browser", browser])
        // The release's own version is 156.0.8078.80 or the like: the one asked for is the named browser's.
        assert.deepStrictEqual(asked, [{ prodversion: "156.0.8078.999", updaterversion: "156.0.8078.999" }])
        assert.include(written, "for browser version 156.0.8078.999 from Google's update server")
        assert.isTrue(yield* fileSystem.exists(joinedAsWritten(folder, ...WidevineFolder.libraryPath)))
      }))

    it.effect("asks for the version of the build installed as this release's default, a later patch, with no browser named", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const home = realpathSync(yield* fileSystem.makeTempDirectoryScoped())
        // A build of a later patch than this release's, installed as its default by `xrio browser update`.
        const older = joinedAsWritten(home, "chrome-older")
        yield* fileSystem.writeFileString(older, browserScript(`${major}.${minor}.${build - 1}.${patch}`), {
          mode: 0o755
        })
        const directory = joinedAsWritten(home, "browsers")
        const { list } = yield* releases([{ version: later, archive: yield* archiveOf(later) }])
        const updated = yield* xrio(
          ["browser", "update", "--release-list", list, "--browser-directory", directory, "--browser", older],
          { env: { XRIO_BROWSER_PATH: undefined, XRIO_LOCATION_DATABASE: "/nonexistent/xrio/own.mmdb" } }
        )
        assert.strictEqual(updated.code, 0, updated.stderr)
        const { asked, written } = yield* downloaded(home, ["--browser-directory", directory])
        assert.deepStrictEqual(asked, [{ prodversion: later, updaterversion: later }])
        assert.include(written, `for browser version ${later} from Google's update server`)
      }))

    it.effect("asks for the version this release is made for where no browser is named or installed", () =>
      Effect.gen(function*() {
        assert.strictEqual(yield* versionToAskFor(Option.none()), madeFor)
      }))

    it.effect("refuses a browser that does not say its version", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const browser = joinedAsWritten(yield* fileSystem.makeTempDirectoryScoped(), "chrome")
        yield* fileSystem.writeFileString(browser, "#!/bin/sh\necho 'a browser'\n", { mode: 0o700 })
        const failed = yield* Effect.flip(versionToAskFor(Option.some(browser)))
        assert.match(failed.message, /does not say its version/)
      }))

    it.effect("copies the module from the folder --from names, and says where it put it", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const home = yield* homeFolder
        const from = joinedAsWritten(home, "chrome-module")
        const inner = joinedAsWritten(from, ...WidevineFolder.libraryPath.slice(0, -1))
        yield* fileSystem.makeDirectory(inner, { recursive: true })
        for (const at of [from, joinedAsWritten(from, "_platform_specific"), inner]) yield* fileSystem.chmod(at, 0o755)
        const elf = new Uint8Array(64)
        elf.set([0x7f, 0x45, 0x4c, 0x46, 2, 1])
        elf.set([0x3e, 0], 18)
        yield* fileSystem.writeFileString(
          joinedAsWritten(from, "manifest.json"),
          JSON.stringify({ version: "4.10.2830.0" })
        )
        yield* fileSystem.writeFile(joinedAsWritten(from, ...WidevineFolder.libraryPath), elf)
        yield* fileSystem.chmod(joinedAsWritten(from, "manifest.json"), 0o644)
        yield* fileSystem.chmod(joinedAsWritten(from, ...WidevineFolder.libraryPath), 0o644)
        const { asked, exit, written } = yield* widevineRun(home, ["copy", "--from", from])
        assert.isTrue(Exit.isSuccess(exit), written)
        const folder = joinedAsWritten(home, ".cache", "xrio", "widevine", "4.10.2830.0")
        assert.strictEqual(written, `Copied Google's Widevine module 4.10.2830.0 from ${from} to ${folder}\n`)
        assert.deepStrictEqual(yield* fileSystem.readFile(joinedAsWritten(folder, ...WidevineFolder.libraryPath)), elf)
        // A copy asks nothing of the update server.
        assert.deepStrictEqual(asked, [])
        const missing = yield* widevineRun(home, ["copy", "--from", joinedAsWritten(home, "none")])
        assert.isTrue(Exit.isFailure(missing.exit))
        assert.include(missing.stderr, `No module can be copied from ${joinedAsWritten(home, "none")}: it is not there`)
      }))

    it.effect("downloads nothing as xrio serve starts unless XRIO_WIDEVINE_DOWNLOAD is true", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        for (const env of [{}, { XRIO_WIDEVINE_DOWNLOAD: "false" }]) {
          const home = yield* homeFolder
          const { asked, exit, written } = yield* atStart(home, env)
          assert.isTrue(Exit.isSuccess(exit), written)
          assert.deepStrictEqual(asked, [], JSON.stringify(env))
          assert.strictEqual(written, "")
          assert.isFalse(yield* fileSystem.exists(joinedAsWritten(home, ".cache")))
        }
      }))

    it.effect("downloads the module as xrio serve starts where XRIO_WIDEVINE_DOWNLOAD is true, saying so on standard error", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const home = yield* homeFolder
        const { asked, exit, folder, stderr, written } = yield* atStart(home, { XRIO_WIDEVINE_DOWNLOAD: "true" })
        assert.isTrue(Exit.isSuccess(exit), written)
        assert.deepStrictEqual(asked, [{ prodversion: madeFor, updaterversion: madeFor }])
        // Standard output is left to the Engine's address alone.
        assert.strictEqual(written, stderr)
        assert.include(stderr, `Downloaded Google's Widevine module ${version} for browser version ${madeFor}`)
        assert.isTrue(yield* fileSystem.exists(joinedAsWritten(folder, ...WidevineFolder.libraryPath)))
      }))

    it.effect("refuses an XRIO_WIDEVINE_DOWNLOAD it cannot read before it asks anything", () =>
      Effect.gen(function*() {
        const home = yield* homeFolder
        const { asked, exit } = yield* atStart(home, { XRIO_WIDEVINE_DOWNLOAD: "maybe" })
        assert.isTrue(Exit.isFailure(exit))
        const failed = Exit.isFailure(exit) ? String(exit.cause) : ""
        assert.include(failed, "XRIO_WIDEVINE_DOWNLOAD cannot be read")
        assert.deepStrictEqual(asked, [])
      }))
  })
})
