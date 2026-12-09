// SPDX-License-Identifier: AGPL-3.0-only
// What the launches of the fixture the cases of a browser's stop on Windows
// share reach outside the case.
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Browser } from "@xrio-dev/driver"
import { Effect } from "effect"
import { mkdirSync, statSync, writeFileSync } from "node:fs"
import { win32 } from "node:path"
import { withVariable } from "./ProcessVariable.ts"
import { launchOptions, programFolder, withFfi } from "./WindowsLaunching.ts"

describe.runIf(process.platform === "win32")("withFfi on Windows", () => {
  it.live(
    "sweeps a folder of its own, never the LOCALAPPDATA it runs under",
    () =>
      Effect.gen(function*() {
        // A folder of the case's own as LOCALAPPDATA, with a directory an earlier launch left and let go in its Temp
        // folder, which a sweep there takes.
        const local = yield* programFolder
        const left = win32.join(local, "Temp", "xrio-browser-left")
        mkdirSync(win32.join(left, "user-data"), { recursive: true })
        writeFileSync(win32.join(left, "xrio-launcher"), "")

        // The effect launches too, as the fallback cases do: a program that does not exist, in the fixture's folder.
        const launched = Effect.suspend(() =>
          Effect.flip(Effect.scoped(Browser.launch(launchOptions(
            win32.join(process.env["LOCALAPPDATA"] ?? local, "missing.exe"),
            "5 seconds"
          ))))
        )
        const error = yield* withVariable("LOCALAPPDATA", local, withFfi(undefined, launched))
        assert.include(error.message, "Could not start the browser at", "the effect's launch ran")
        assert.isTrue(statSync(left).isDirectory(), "left as it was, by both launches")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 60_000 }
  )
})
