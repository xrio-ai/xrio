// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, layer } from "@effect/vitest"
import { SessionPool } from "@xrio-dev/engine"
import { Effect, FileSystem, Option } from "effect"
import { joinedAsWritten } from "../src/Folders.ts"
import { versionToAskFor } from "../src/WidevineCommand.ts"

// The download runs on Linux alone, and the stand-in browser below is a shell script.
describe.skipIf(process.platform !== "linux")("xrio browser widevine download", () => {
  layer(NodeServices.layer, { excludeTestServices: true })((it) => {
    it.effect("asks for the version the browser xrio runs says, a later patch than this release's among them", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const browser = joinedAsWritten(yield* fileSystem.makeTempDirectoryScoped(), "chrome")
        yield* fileSystem.writeFileString(browser, "#!/bin/sh\necho 'Chromium 156.0.8078.999'\n", { mode: 0o700 })
        assert.strictEqual(yield* versionToAskFor(Option.some(browser)), "156.0.8078.999")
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
