// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Schema } from "effect"
import { spawn } from "node:child_process"

/** The process meant to hold memory did not start, or ended before it held it. */
export class HoldingFailed extends Schema.TaggedError<HoldingFailed>()("HoldingFailed", {
  reason: Schema.String
}) {}

/**
 * A Node process that holds `mebibytes` of memory it has written, so that
 * every system counts it as the process's own, until the scope closes; its
 * process ID. Fails, saying why, when the process does not start, or ends
 * before it holds the memory, as when the allocation fails. `node` is the
 * program started, Node itself unless a test gives another.
 */
export const holding = (mebibytes: number, node = process.execPath) =>
  Effect.gen(function*() {
    const child = yield* Effect.acquireRelease(
      Effect.sync(() =>
        spawn(node, [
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
    yield* Effect.callback<void, HoldingFailed>((resume) => {
      child.stdout.once("data", () => resume(Effect.void))
      child.once("error", (error) => resume(Effect.fail(new HoldingFailed({ reason: String(error) }))))
      child.once("close", (code, signal) =>
        resume(Effect.fail(
          new HoldingFailed({
            reason: `the process holding ${mebibytes} MiB ended first, ${signal ?? `with ${code}`}: ${stderr}`
          })
        )))
    })
    return child.pid ?? -1
  })
