// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, it } from "@effect/vitest"
import { Effect, FileSystem, Option } from "effect"
import { spawn } from "node:child_process"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

it.live("ends the Formats worker if its parent exits during the held render", () =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const directory = yield* fileSystem.makeTempDirectoryScoped()
    const entered = join(directory, "render-entered")
    const parentScript = fileURLToPath(new URL("./HoldFormatsRenderProcess.ts", import.meta.url))
    const { exited, closed } = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const parent = spawn(process.execPath, [parentScript, entered], { stdio: ["ignore", "pipe", "inherit"] })
        const parentExited = new Promise<number | null>((resolve, reject) => {
          parent.once("exit", resolve)
          parent.once("error", reject)
        })
        // The worker inherited the pipe and can hold it after the parent's exit.
        const workerClosed = new Promise<void>((resolve) => parent.once("close", () => resolve()))
        return { parent, exited: parentExited, closed: workerClosed }
      }),
      ({ parent }) => Effect.sync(() => void parent.kill("SIGKILL"))
    )

    const status = yield* Effect.promise(() => exited)
    assert.strictEqual(status, 0)
    assert.isTrue(yield* fileSystem.exists(entered), "The worker never entered the render")
    const workerExit = yield* Effect.promise(() => closed).pipe(Effect.timeoutOption("10 seconds"))
    assert.isTrue(Option.isSome(workerExit), "The worker still held the pipe after its parent exited")
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), { timeout: 60_000 })
