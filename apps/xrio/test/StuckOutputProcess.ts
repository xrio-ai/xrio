// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import { Effect, Exit } from "effect"
import { fileURLToPath } from "node:url"
import { endOutput, makeLineWriter, standardError, standardOutput } from "../src/McpCommand.ts"

/**
 * Run as a process of its own, with standard output, or with `stderr` as
 * its argument standard error, a pipe its reader holds open and does not
 * read: it writes a line longer than the pipe holds, as `xrio mcp` writes an
 * answer or a log line, to the stream as `xrio mcp` writes it
 * (`standardOutput`, `standardError`), then ends as `xrio mcp`'s end does,
 * waiting 200 ms for the write, `endOutput`, as after a signal, so that it
 * gives up on it with 130, a code only that path gives here.
 */
const program = Effect.gen(function*() {
  const errors = standardError()
  const output = standardOutput()
  const long = "x".repeat(4 * 2 ** 20)
  if (process.argv[2] === "stderr") {
    // As a log line does, through Node's own standard error, which `standardError` routes where it is a pipe.
    process.stderr.write(`${long}\n`)
  } else {
    const write = yield* makeLineWriter(output)
    yield* Effect.forkChild(write(long))
    yield* Effect.yieldNow
  }
  yield* endOutput(Exit.interrupt(), [output, ...errors], 200)
})

/** This file, which a test runs as a process of its own. */
export const path = fileURLToPath(import.meta.url)

if (import.meta.main) NodeRuntime.runMain(program)
