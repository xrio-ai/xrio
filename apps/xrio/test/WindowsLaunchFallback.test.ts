// SPDX-License-Identifier: AGPL-3.0-only
// How the patched process spawner stops a browser on Windows where it cannot
// read the system folder: a file of its own, so that no stop before it in this
// process has read the folder, which the spawner keeps once read.
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Browser } from "@xrio-dev/driver"
import { systemPath } from "@xrio-dev/engine/test/Paths"
import { Effect, FileSystem } from "effect"
import { win32 } from "node:path"
import { withVariable } from "./ProcessVariable.ts"
import { decoyTaskkill, launchOptions, running, silent, withFfi } from "./WindowsLaunching.ts"

describe.runIf(process.platform === "win32")("a browser's stop on Windows without the system folder", () => {
  // On the live clock, as the browser's start is waited for on it; long, as the stand-ins are copies of Node.
  it.live(
    "stops a browser that never answers by Node's own kill, never by a taskkill PATH finds",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const parent = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
        const decoys = win32.join(parent, "path")
        const decoyStarted = yield* decoyTaskkill(decoys)
        const { browser, started } = yield* silent(parent)
        // As on a Node with no node:ffi.
        const error = yield* withVariable(
          "PATH",
          `${decoys};${process.env["PATH"] ?? ""}`,
          withFfi(undefined, Effect.flip(Effect.scoped(Browser.launch(launchOptions(browser, "5 seconds")))))
        )
        assert.include(error.message, "did not answer after starting")
        const id = started()
        assert.isDefined(id, "the browser did not write its id")
        assert.isFalse(running(id), "the browser still runs")
        assert.isFalse(decoyStarted(), "the taskkill.exe PATH finds first was started")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 120_000 }
  )
})
