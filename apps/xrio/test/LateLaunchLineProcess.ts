// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import { Effect } from "effect"
import { spawn } from "node:child_process"
import { closeSync } from "node:fs"
import { fileURLToPath } from "node:url"

/** This file, which a test runs as a process of its own in place of `xrio mcp`. */
export const path = fileURLToPath(import.meta.url)

/**
 * The process this one starts: 300 ms after it starts, it writes the line
 * `xrio mcp` writes as it starts an Engine, naming itself, on the standard
 * error it shares with the process that started it. It then closes its own
 * standard error, which Node's `destroy` would not, and runs on 30 s as an
 * Engine would, until the test's cleanup ends it.
 */
const late = Effect.gen(function*() {
  yield* Effect.sleep(300)
  yield* Effect.callback<void>((resume) => {
    process.stderr.write(
      `xrio: Started an Engine in the background on ${process.cwd()}: process ${process.pid}\n`,
      () => resume(Effect.void)
    )
  })
  yield* Effect.sync(() => closeSync(2))
  yield* Effect.sleep(30_000)
})

/**
 * Run as a process of its own, as `xrio mcp` is run: it starts `late`, which
 * holds its standard error, and exits at once with 3, so that `late`'s line
 * reaches the test after this process has exited, and only a test that
 * waits for its standard error to close reads it.
 */
const program = Effect.sync(() => {
  const started = spawn(process.execPath, [path, "late"], { detached: true, stdio: ["ignore", "ignore", "inherit"] })
  started.unref()
  process.exit(3)
})

if (import.meta.main) NodeRuntime.runMain(process.argv[2] === "late" ? late : program)
