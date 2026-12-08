// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, layer } from "@effect/vitest"
import { SessionPool } from "@xrio-dev/engine"
import { ConfigProvider, Effect, FileSystem, Option, Schema, Sink, Stdio } from "effect"
import { Command } from "effect/cli"
import { realpathSync } from "node:fs"
import { Place } from "../src/ConfigFile.ts"
import { joinedAsWritten } from "../src/Folders.ts"
import { versionToAskFor, widevineCommands } from "../src/WidevineCommand.ts"
import * as WidevineDownload from "../src/WidevineDownload.ts"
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

/**
 * A home folder of the test's own, as the system resolves it, and
 * `xrio browser widevine download` run there with `args` against a local
 * update server: the versions each update check asked for, what the
 * command wrote, and the module's folder in the default Widevine folder.
 */
const downloaded = (home: string, args: ReadonlyArray<string>) =>
  Effect.gen(function*() {
    const { asked, source } = yield* updateServer(fileOf())
    const written: Array<string> = []
    const collect = () =>
      Sink.forEach((chunk: string | Uint8Array) =>
        Effect.sync(() => written.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)))
      )
    const [widevine] = widevineCommands
    yield* Command.runWith(widevine, { version: "test" })(["download", ...args]).pipe(
      Effect.provideService(WidevineDownload.UpdateSource, source),
      Effect.provideService(Place, { workingDirectory: home, platform: process.platform, home }),
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: {} })),
      Effect.provide(Stdio.layerTest({ stdout: collect, stderr: collect }))
    )
    return {
      asked: asked.checks.map(({ body }) => Schema.decodeUnknownSync(CheckVersions)(body).request),
      written: written.join(""),
      folder: joinedAsWritten(home, ".cache", "xrio", "widevine", version)
    }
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
        assert.isTrue(yield* fileSystem.exists(joinedAsWritten(folder, ...WidevineDownload.libraryPath)))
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
  })
})
