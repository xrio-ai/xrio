// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import { Effect, Exit } from "effect"
import { fileURLToPath } from "node:url"
import { endOutput, makeLineWriter } from "../src/McpCommand.ts"

/**
 * Run as a process of its own, with standard output a pipe its reader holds
 * open and does not read: it writes a line longer than the pipe holds, as
 * `xrio mcp` writes an answer, then ends as `xrio mcp`'s end does, waiting
 * 200 ms for the write, `endOutput`, as after a signal, so that it gives up on
 * it with 130, a code only that path gives here.
 */
const program = Effect.gen(function*() {
  const write = yield* makeLineWriter()
  yield* Effect.forkChild(write("x".repeat(4 * 2 ** 20)))
  yield* Effect.yieldNow
  yield* endOutput(Exit.interrupt(), 200)
})

/** This file, which a test runs as a process of its own. */
export const path = fileURLToPath(import.meta.url)

if (import.meta.main) NodeRuntime.runMain(program)
