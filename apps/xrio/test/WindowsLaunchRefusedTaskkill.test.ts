// SPDX-License-Identifier: AGPL-3.0-only
// How the patched process spawner stops a browser on Windows where Windows
// refuses to start the taskkill.exe of the system folder: a file of its own,
// since the spawner keeps the folder it reads, here a stand-in's, for the
// rest of this process.
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Browser } from "@xrio-dev/driver"
import { systemPath } from "@xrio-dev/engine/test/Paths"
import { Effect, FileSystem } from "effect"
import { mkdirSync, writeFileSync } from "node:fs"
import { win32 } from "node:path"
import { ffiGivingSystemFolder, launchOptions, running, silent, withFfi } from "./WindowsLaunching.ts"

describe.runIf(process.platform === "win32")("a browser's stop on Windows where taskkill cannot start", () => {
  // On the live clock, as the browser's start is waited for on it; long, as the stand-ins are copies of Node.
  it.live(
    "stops a browser that never answers by Node's own kill where Windows refuses to start taskkill.exe",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const parent = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
        // A system folder, as a stand-in for node:ffi gives it, whose taskkill.exe is text, which Node's start refuses
        // at once, by a throw rather than an event.
        const folder = win32.join(parent, "System32")
        mkdirSync(folder)
        writeFileSync(win32.join(folder, "taskkill.exe"), "not a program\n")
        const { browser, started } = yield* silent(parent)
        const error = yield* withFfi(
          ffiGivingSystemFolder(folder),
          Effect.flip(Effect.scoped(Browser.launch(launchOptions(browser, "5 seconds"))))
        )
        assert.include(error.message, "did not answer after starting")
        const id = started()
        assert.isDefined(id, "the browser did not write its id")
        assert.isFalse(running(id), "the browser still runs")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 120_000 }
  )
})
