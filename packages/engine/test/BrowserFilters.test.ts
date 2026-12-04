// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { endsWithin, idleProcess } from "@xrio-dev/driver/test/Processes"
import { Effect, FileSystem } from "effect"
import { spawn } from "node:child_process"
import { killsBrowserAtFrameTree, perlProgram } from "./BrowserFilters.ts"

/** A command that asks for a page's frame tree, as the driver writes it on the pipe, with its NUL. */
const frameTreeCommand = `{"id":1,"method":"Page.getFrameTree"}\0`

/** The filter's program, written to a file of the test's own. */
const filterFile = Effect.gen(function*() {
  const fileSystem = yield* FileSystem.FileSystem
  const file = `${yield* fileSystem.makeTempDirectoryScoped()}/filter.pl`
  yield* fileSystem.writeFileString(file, perlProgram(killsBrowserAtFrameTree))
  return file
})

describe("killsBrowserAtFrameTree", () => {
  it.live("sends nothing to the process it is given when that process is not its parent", () =>
    Effect.gen(function*() {
      const file = yield* filterFile
      // A process of the test's own in the place of the browser, which is not the filter's parent.
      const other = yield* idleProcess()
      const filter = spawn("perl", [file, "unused", String(other.pid ?? 0)], { stdio: ["pipe", "ignore", "inherit"] })
      filter.stdin.end(frameTreeCommand)
      assert.isTrue(yield* endsWithin(filter, 10_000), "the filter did not end")
      assert.isFalse(yield* endsWithin(other, 1_000), "a process that is not the filter's parent was signalled")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("kills its parent when it is the process it is given", () =>
    Effect.gen(function*() {
      const file = yield* filterFile
      // A shell in the place of the browser, which runs the filter with its own ID, as the wrapper does, and stays.
      const shell = yield* Effect.acquireRelease(
        Effect.sync(() =>
          spawn("bash", ["-c", "perl \"$1\" unused \"$$\"; sleep 30", "shell", file], {
            stdio: ["pipe", "ignore", "inherit"]
          })
        ),
        (child) => Effect.sync(() => child.kill("SIGKILL"))
      )
      shell.stdin.end(frameTreeCommand)
      assert.isTrue(yield* endsWithin(shell, 10_000), "the filter's parent was not killed")
      assert.strictEqual(shell.signalCode, "SIGKILL")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})
