// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Browser } from "@xrio-dev/driver"
import { Duration, Effect, FileSystem, Schema } from "effect"
import { openRegularPage } from "../RegularPage.ts"
import { browserEventBound, closeBrowser, launch } from "./Launch.ts"
import { concurrentTests } from "./Scheduling.ts"
import { serveBlankPage } from "./Server.ts"

/**
 * What a page asks for: Widevine, with the codecs and the robustness levels
 * Chrome on Linux grants. The answer is the configuration granted, or the
 * error's name.
 */
const askForWidevine = `(async () => {
  try {
    const access = await navigator.requestMediaKeySystemAccess("com.widevine.alpha", [{
      initDataTypes: ["cenc"],
      audioCapabilities: [{ contentType: 'audio/mp4; codecs="mp4a.40.2"', robustness: "SW_SECURE_CRYPTO" }],
      videoCapabilities: [{ contentType: 'video/mp4; codecs="avc1.42E01E"', robustness: "SW_SECURE_DECODE" }]
    }])
    const configuration = access.getConfiguration()
    return "granted " + configuration.videoCapabilities.map((capability) => capability.robustness).join(",")
  } catch (error) {
    return error.name
  }
})()`

/**
 * A module's manifest as Widevine's own gives it, in the versions of the
 * content decryption module interface this Chromium supports. The browser
 * reads what the module can do from it alone until a page creates
 * `MediaKeys`, which no case here does.
 */
const manifest = {
  name: "WidevineCdm",
  version: "4.10.0.0",
  "x-cdm-module-versions": "4",
  "x-cdm-interface-versions": "10",
  "x-cdm-host-versions": "10",
  "x-cdm-codecs": "vp8,vp09,avc1,av01",
  "x-cdm-persistent-license-support": false,
  "x-cdm-supported-encryption-schemes": ["cenc", "cbcs"]
}

/**
 * Puts a stand-in for the module's library at `path`. On Linux, a link to
 * the C library this process has loaded: the browser loads the library
 * named in the folder before its zygote starts, and calls into it only once
 * a page creates `MediaKeys`. Elsewhere an empty file, which a browser with no
 * Widevine support never reads. The folder is the test's, and Google's
 * module is never fetched for it.
 */
const placeLibraryStandIn = Effect.fn("Widevine.placeLibraryStandIn")(function*(path: string) {
  const fileSystem = yield* FileSystem.FileSystem
  if (process.platform === "linux") {
    const maps = yield* fileSystem.readFileString("/proc/self/maps")
    const library = maps.split("\n").map((line) => line.split(/\s+/)[5] ?? "").find((loaded) =>
      loaded.endsWith("/libc.so.6")
    )
    assert.isDefined(library, "this process has the C library loaded")
    yield* fileSystem.symlink(library, path)
  } else {
    yield* fileSystem.writeFileString(path, "")
  }
})

/**
 * A user data directory, prepared as the driver prepares one, whose
 * component hint file names a folder laid out as Widevine's module is, with
 * the stand-in library.
 */
const profileNamingModule = Effect.fn("Widevine.profileNamingModule")(function*() {
  const fileSystem = yield* FileSystem.FileSystem
  const userDataDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-parity-widevine-profile-" })
  const module = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-parity-widevine-module-" })
  yield* Browser.prepareUserDataDir(userDataDir)
  yield* fileSystem.writeFileString(`${module}/manifest.json`, JSON.stringify(manifest))
  yield* fileSystem.makeDirectory(`${module}/_platform_specific/linux_x64`, { recursive: true })
  yield* placeLibraryStandIn(`${module}/_platform_specific/linux_x64/libwidevinecdm.so`)
  yield* fileSystem.makeDirectory(`${userDataDir}/WidevineCdm`)
  yield* fileSystem.writeFileString(
    `${userDataDir}/WidevineCdm/latest-component-updated-widevine-cdm`,
    JSON.stringify({ Path: module })
  )
  return userDataDir
})

/** What a page answers when it asks for Widevine, in a browser started on `userDataDir`. */
const answer = Effect.fn("Widevine.answer")(function*(userDataDir: string | undefined) {
  const browser = yield* launch([], userDataDir)
  const page = yield* openRegularPage(browser, yield* serveBlankPage())
  const reading = yield* page.send(
    "Runtime.evaluate",
    { expression: askForWidevine, awaitPromise: true, returnByValue: true },
    { timeout: Duration.toMillis(browserEventBound) }
  )
  yield* closeBrowser(browser)
  return yield* Schema.decodeUnknownEffect(Schema.String)(reading.result.value)
}, Effect.scoped)

layer(NodeServices.layer, { excludeTestServices: true, concurrent: concurrentTests })("Widevine", (it) => {
  it.effect("with no module, a page sees Widevine as unavailable", () =>
    Effect.gen(function*() {
      assert.strictEqual(yield* answer(undefined), "NotSupportedError")
    }))
  it.effect("a module folder the hint file names gives a page Widevine on Linux x64 alone", () =>
    Effect.gen(function*() {
      // Only a build for Linux on x64 has Widevine support, and reads the hint file.
      assert.strictEqual(
        yield* answer(yield* profileNamingModule()),
        process.platform === "linux" && process.arch === "x64" ? "granted SW_SECURE_DECODE" : "NotSupportedError"
      )
    }))
})
