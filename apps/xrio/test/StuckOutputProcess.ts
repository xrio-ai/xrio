// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import { Effect } from "effect"
import { fileURLToPath } from "node:url"
import { makeLineWriter, withStandardStreams } from "../src/McpCommand.ts"

/**
 * Run as a process of its own, with standard output, or with `stderr` as
 * its argument standard error, a pipe its reader holds open and does not
 * read: within the streams `xrio mcp` runs in (`withStandardStreams`), the
 * command's own, it writes a line longer than the pipe holds, as `xrio mcp`
 * writes an answer, or a log line through Node's standard error, then ends
 * as on a signal, so that the end gives up on the line past its 2 s with 130,
 * a code only that path gives here.
 */
const program = withStandardStreams((output) =>
  Effect.gen(function*() {
    const long = "x".repeat(4 * 2 ** 20)
    if (process.argv[2] === "stderr") {
      // As a log line does, through Node's own standard error, which `xrio mcp` routes where it is a pipe.
      process.stderr.write(`${long}\n`)
    } else {
      const write = yield* makeLineWriter(output)
      yield* Effect.forkChild(write(long))
      yield* Effect.yieldNow
    }
    return yield* Effect.interrupt
  })
)

/** This file, which a test runs as a process of its own. */
export const path = fileURLToPath(import.meta.url)

if (import.meta.main) NodeRuntime.runMain(program)
