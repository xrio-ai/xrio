// SPDX-License-Identifier: AGPL-3.0-only
// The folder the cases of a browser's start and stop on Windows put their
// stand-in programs in (`programFolder`), removed as the case ends: Windows
// refuses to delete a program's file for a while after its process ends.
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { spawn } from "node:child_process"
import { copyFileSync, existsSync } from "node:fs"
import { win32 } from "node:path"
import { windowsProgram } from "./ServedBuilds.ts"
import { programFolder } from "./WindowsLaunching.ts"

/** Starts the program at `executable`, ends it as `taskkill /F` would, and waits for its exit. */
const startedAndKilled = (executable: string) =>
  Effect.callback<void>((resume) => {
    const child = spawn(executable, [], { stdio: "ignore" })
    child.once("error", (cause) => resume(Effect.die(cause)))
    child.once("spawn", () => child.kill())
    child.once("exit", () => resume(Effect.void))
  })

describe.runIf(process.platform === "win32")("a stand-in program's folder on Windows", () => {
  // On the live clock, as the removal's tries wait on it; long, as each program is a copy of Node.
  it.live(
    "is removed as the scope closes, right after its program has ended, every time",
    () =>
      Effect.gen(function*() {
        const built = win32.join(yield* programFolder, "built.exe")
        yield* windowsProgram(built, "setTimeout(() => {}, 30_000)\n")
        for (let round = 0; round < 10; round++) {
          // A new copy each time, which a scanner may read as a new program, in a folder removed as soon as it ends.
          const removed = yield* Effect.scoped(Effect.gen(function*() {
            const folder = yield* programFolder
            const program = win32.join(folder, "program.exe")
            copyFileSync(built, program)
            yield* startedAndKilled(program)
            return folder
          }))
          assert.isFalse(existsSync(removed), `round ${round}: ${removed} is still there`)
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 300_000 }
  )
})
