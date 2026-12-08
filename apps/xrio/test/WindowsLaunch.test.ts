// SPDX-License-Identifier: AGPL-3.0-only
// How `xrio` starts and stops a browser on Windows, through the Engine's
// launch (`Browser.launch`), which Effect's process spawner, as the workspace
// patches it, starts and stops: the driver's own tests do not run on Windows.
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Browser } from "@xrio-dev/driver"
import { systemPath } from "@xrio-dev/engine/test/Paths"
import { Effect, FileSystem } from "effect"
import { writeFileSync } from "node:fs"
import { win32 } from "node:path"
import * as BrowserBuilds from "../src/BrowserBuilds.ts"
import { withVariable } from "./ProcessVariable.ts"
import { decoyTaskkill, launchOptions, running, silentWithChild } from "./WindowsLaunching.ts"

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
    "stops a browser that never answers, and its child, by the system's own taskkill, never one PATH finds first",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const parent = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
        const decoys = win32.join(parent, "path")
        const decoyStarted = yield* decoyTaskkill(decoys)
        const { browser, started } = yield* silentWithChild(parent)
        const error = yield* withVariable(
          "PATH",
          `${decoys};${process.env["PATH"] ?? ""}`,
          Effect.flip(Effect.scoped(Browser.launch(launchOptions(browser, "5 seconds"))))
        )
        assert.include(error.message, "did not answer after starting")
        assert.isFalse(decoyStarted(), "the taskkill.exe PATH finds first was started")
        // Both started and wrote their ids, and both ended: the child too, which only a kill of the browser's process
        // tree ends.
        const ids = started()
        assert.isDefined(ids, "the browser and its child did not both write their ids")
        assert.isFalse(running(ids.browser), "the browser still runs")
        assert.isFalse(running(ids.child), "the browser's child still runs")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 120_000 }
  )
})
