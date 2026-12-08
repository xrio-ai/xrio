// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Effect } from "effect"
import { fileURLToPath } from "node:url"
import { withStandardStreams } from "../src/McpCommand.ts"
import { warn } from "../src/Output.ts"

/** How many lines the process says on standard error, and how long each is: more than standard error holds at once. */
export const lines = { count: 48, length: 4 * 1024 }

/**
 * Run as a process of its own: within the streams `xrio mcp` runs in
 * (`withStandardStreams`), the command's own, it says {@link lines} lines on
 * standard error as `xrio`'s own lines go there, through Effect's standard
 * error (`Output.warn`), past what that stream holds at once, then a line
 * through Node's console, as a log line goes, and ends of itself, with 0.
 * Each line starts with its number, so that a reader can tell them apart.
 */
const program = withStandardStreams(() =>
  Effect.gen(function*() {
    for (let line = 0; line < lines.count; line++) {
      yield* warn(`${line} ${"e".repeat(lines.length)}`)
    }
    // As the CLI's logger writes a log line (`Cli.ts`), through Node's console.
    // oxlint-disable-next-line no-console -- the console is the path under test.
    yield* Effect.sync(() => console.error("the last line"))
  })
)

/** This file, which a test runs as a process of its own. */
export const path = fileURLToPath(import.meta.url)

if (import.meta.main) NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)))
