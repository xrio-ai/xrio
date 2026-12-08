// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { processesEnded, running } from "./Launch.ts"

/** A process of the test's own that ends after `lifetime` milliseconds. */
const sleeper = Effect.fn("sleeper")(function*(lifetime: number) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  return yield* spawner.spawn(
    ChildProcess.make(process.execPath, ["-e", `setTimeout(() => {}, ${lifetime})`], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore"
    })
  )
})

layer(NodeServices.layer, { excludeTestServices: true })("Launch's wait for a browser's processes", (it) => {
  it.effect("returns once every process it waits for has ended", () =>
    Effect.gen(function*() {
      const sleeping = yield* sleeper(1_000)
      assert.isTrue(running(sleeping.pid), "the process runs as the wait starts")
      yield* processesEnded([{ id: sleeping.pid, type: "sleeper" }], "30 seconds")
      assert.isFalse(running(sleeping.pid))
    }))

  it.effect("fails naming the processes still running at its bound", () =>
    Effect.gen(function*() {
      const sleeping = yield* sleeper(60_000)
      const error = yield* Effect.flip(processesEnded([{ id: sleeping.pid, type: "sleeper" }], "200 millis"))
      assert.strictEqual(error._tag, "BrowserProcessesLeft")
      assert.include(error.message, `${sleeping.pid} (sleeper)`)
    }))

  it.effect("returns at once with nothing to wait for", () => processesEnded([], "1 second"))
})
