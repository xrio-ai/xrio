// SPDX-License-Identifier: AGPL-3.0-only
import { Effect } from "effect"
import { spawn } from "node:child_process"

/**
 * A Node process that holds `mebibytes` of memory it has written, so that
 * every system counts it as the process's own, until the scope closes; its
 * process ID.
 */
export const holding = (mebibytes: number) =>
  Effect.gen(function*() {
    const child = yield* Effect.acquireRelease(
      Effect.sync(() =>
        spawn(process.execPath, [
          "-e",
          `globalThis.held = Buffer.alloc(${mebibytes} * 1024 * 1024, 1); process.stdout.write("ready");`
          + " setInterval(() => {}, 60000)"
        ], { stdio: ["ignore", "pipe", "ignore"] })
      ),
      (started) => Effect.sync(() => started.kill())
    )
    yield* Effect.callback<void>((resume) => {
      child.stdout.once("data", () => resume(Effect.void))
    })
    return child.pid ?? -1
  })
