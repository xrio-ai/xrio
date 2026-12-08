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
 * standard error, past what that stream holds at once, then one more, and
 * ends of itself, with 0. The lines go as `xrio`'s own do, through Effect's
 * standard error (`Output.warn`), whose failure to write a line ends `xrio`
 * with 1; or, with `console` as its argument, as log lines do, through Node's
 * console (`Cli.ts`'s logger), which takes no failure. Each line starts with
 * its number, so that a reader can tell them apart.
 */
const program = withStandardStreams(() =>
  Effect.gen(function*() {
    const throughConsole = process.argv[2] === "console"
    for (let line = 0; line < lines.count; line++) {
      const text = `${line} ${"e".repeat(lines.length)}`
      // oxlint-disable-next-line no-console -- the console is the path under test.
      if (throughConsole) yield* Effect.sync(() => console.error(`xrio: ${text}`))
      else yield* warn(text)
    }
    // oxlint-disable-next-line no-console -- the console is the path under test.
    yield* Effect.sync(() => console.error("the last line"))
  })
)

/** This file, which a test runs as a process of its own. */
export const path = fileURLToPath(import.meta.url)

if (import.meta.main) NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)))
