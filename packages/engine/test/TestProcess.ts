// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { fileURLToPath } from "node:url"

/**
 * Starts this Node on the test program at `script`, a module's
 * `import.meta.url`, with `args`, and gives the lines it prints, as it
 * prints them, and its handle.
 */
export const startProgram = Effect.fn("TestProcess.startProgram")(function*(
  script: string,
  args: ReadonlyArray<string>
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const handle = yield* spawner.spawn(ChildProcess.make(process.execPath, [fileURLToPath(script), ...args]))
  return { handle, lines: handle.stdout.pipe(Stream.decodeText(), Stream.splitLines) }
})
