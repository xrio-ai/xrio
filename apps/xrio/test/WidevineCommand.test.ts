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
import { fileOf, updateServer, version } from "./WidevineServer.ts"

/** The versions an update check's body gives. */
const CheckVersions = Schema.fromJsonString(Schema.Struct({
  request: Schema.Struct({ prodversion: Schema.String, updaterversion: Schema.String })
}))

// The download runs on Linux x64 alone, and the stand-in browser below is a shell script.
describe.skipIf(process.platform !== "linux" || process.arch !== "x64")("xrio browser widevine download", () => {
  layer(NodeServices.layer, { excludeTestServices: true })((it) => {
    it.effect("asks the update server for the version the browser named says, a later patch than this release's", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const home = realpathSync(yield* fileSystem.makeTempDirectoryScoped())
        const browser = joinedAsWritten(home, "chrome")
        yield* fileSystem.writeFileString(browser, "#!/bin/sh\necho 'Chromium 156.0.8078.999'\n", { mode: 0o700 })
        const { asked, source } = yield* updateServer(fileOf())
        const written: Array<string> = []
        const collect = () =>
          Sink.forEach((chunk: string | Uint8Array) =>
            Effect.sync(() => written.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)))
          )
        const [widevine] = widevineCommands
        yield* Command.runWith(widevine, { version: "test" })(["download", "--browser", browser]).pipe(
          Effect.provideService(WidevineDownload.UpdateSource, source),
          Effect.provideService(Place, { workingDirectory: home, platform: process.platform, home }),
          Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: {} })),
          Effect.provide(Stdio.layerTest({ stdout: collect, stderr: collect }))
        )
        // The release's own version is 156.0.8078.80 or the like: the one asked for is the named browser's.
        assert.deepStrictEqual(
          asked.checks.map(({ body }) => Schema.decodeUnknownSync(CheckVersions)(body).request),
          [{ prodversion: "156.0.8078.999", updaterversion: "156.0.8078.999" }]
        )
        const folder = joinedAsWritten(home, ".cache", "xrio", "widevine", version)
        assert.include(written.join(""), "for browser version 156.0.8078.999 from Google's update server")
        assert.isTrue(yield* fileSystem.exists(joinedAsWritten(folder, ...WidevineDownload.libraryPath)))
      }))

    it.effect("asks for the version this release is made for where no browser is named or installed", () =>
      Effect.gen(function*() {
        const madeFor = yield* SessionPool.personaLibraryVersion()
        assert.isTrue(Option.isSome(madeFor))
        assert.strictEqual(yield* versionToAskFor(Option.none()), Option.getOrUndefined(madeFor))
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
