// SPDX-License-Identifier: AGPL-3.0-only
// How `xrio` starts a browser on Windows, through the Engine's launch
// (`Browser.launch`), which Effect's process spawner, as the workspace patches
// it, starts and stops: the driver's own tests do not run on Windows.
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Browser } from "@xrio-dev/driver"
import { systemPath } from "@xrio-dev/engine/test/Paths"
import { Duration, Effect, FileSystem } from "effect"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { win32 } from "node:path"
import * as BrowserBuilds from "../src/BrowserBuilds.ts"
import { withVariable } from "./ProcessVariable.ts"
import { windowsProgram } from "./ServedBuilds.ts"

/** A headless launch of the browser at `executablePath`, as `xrio` makes one, within `startTimeout` to answer. */
const launchOptions = (executablePath: string, startTimeout: Duration.Input): Browser.LaunchOptions => ({
  executablePath,
  headless: true,
  screen: { width: 1920, height: 1080 },
  webRtcPolicy: "disable_non_proxied_udp",
  environment: Browser.environmentFrom(process.env),
  startTimeout
})

describe.runIf(process.platform === "win32")("a browser's start on Windows", () => {
  it.effect("refuses a file that is no program as a launch error, not a defect, naming its path", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const parent = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
      // Text named as a program, which Node's spawn refuses at once on Windows, by a throw rather than an event.
      const plain = win32.join(parent, "plain.exe")
      writeFileSync(plain, "not a program\n")
      const error = yield* Effect.flip(Effect.scoped(Browser.launch(launchOptions(plain, "10 seconds"))))
      assert.strictEqual(error._tag, "BrowserLaunchError")
      assert.match(error.message, /^Could not start the browser at .*plain\.exe: \w+$/u)
      // And so `xrio` says the file gives no version, where it ended on the defect before.
      assert.include((yield* Effect.flip(BrowserBuilds.versionOf(plain))).message, "does not say its version")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // On the live clock, as the browser's start is waited for on it; long, as the stand-ins are copies of Node.
  it.live(
    "stops a browser that never answers by the system's own taskkill, never one PATH finds first",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const parent = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
        // First on PATH, a taskkill.exe that records its start and stops nothing.
        const decoys = win32.join(parent, "path")
        mkdirSync(decoys)
        const marker = win32.join(decoys, "started")
        yield* windowsProgram(
          win32.join(decoys, "taskkill.exe"),
          `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "")\nprocess.exit(1)\n`
        )
        // A program that starts and never answers, which the launch stops once its limit has passed.
        const silent = win32.join(parent, "silent.exe")
        yield* windowsProgram(silent, "setInterval(() => {}, 1_000)\n")
        const error = yield* withVariable(
          "PATH",
          `${decoys};${process.env["PATH"] ?? ""}`,
          Effect.flip(Effect.scoped(Browser.launch(launchOptions(silent, "2 seconds"))))
        )
        assert.include(error.message, "did not answer after starting")
        assert.isFalse(existsSync(marker), "the taskkill.exe PATH finds first was started")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 120_000 }
  )
})
