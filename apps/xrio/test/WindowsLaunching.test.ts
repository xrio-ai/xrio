// SPDX-License-Identifier: AGPL-3.0-only
// What the launches of the fixture the cases of a browser's stop on Windows
// share reach outside the case.
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { mkdirSync, statSync, writeFileSync } from "node:fs"
import { win32 } from "node:path"
import { withVariable } from "./ProcessVariable.ts"
import { programFolder, withFfi } from "./WindowsLaunching.ts"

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

        yield* withVariable("LOCALAPPDATA", local, withFfi(undefined, Effect.void))
        assert.isTrue(statSync(left).isDirectory(), "left as it was")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 60_000 }
  )
})
