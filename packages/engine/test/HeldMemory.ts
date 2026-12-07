// SPDX-License-Identifier: AGPL-3.0-only
import { Effect } from "effect"
import { spawn } from "node:child_process"

/**
 * A Node process that holds `mebibytes` of memory it has written, so that
 * every system counts it as the process's own, until the scope closes; its
 * process ID. Fails, saying why, when the process does not start, or ends
 * before it holds the memory, as when the allocation fails.
 */
export const holding = (mebibytes: number) =>
  Effect.gen(function*() {
    const child = yield* Effect.acquireRelease(
      Effect.sync(() =>
        spawn(process.execPath, [
          "-e",
          `globalThis.held = Buffer.alloc(${mebibytes} * 1024 * 1024, 1); process.stdout.write("ready");`
          + " setInterval(() => {}, 60000)"
        ], { stdio: ["ignore", "pipe", "pipe"] })
      ),
      (started) => Effect.sync(() => started.kill())
    )
    let stderr = ""
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk)
    })
    yield* Effect.callback<void, Error>((resume) => {
      child.stdout.once("data", () => resume(Effect.void))
      child.once("error", (error) => resume(Effect.fail(error)))
      child.once("close", (code, signal) =>
        resume(Effect.fail(
          new Error(`the process holding ${mebibytes} MiB ended first, ${signal ?? `with ${code}`}: ${stderr}`)
        )))
    })
    return child.pid ?? -1
  })
