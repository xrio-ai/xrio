// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { endsWithin, idleProcess } from "@xrio-dev/driver/test/Processes"
import { Effect, FileSystem } from "effect"
import { join } from "node:path"
import * as EngineRecord from "../src/EngineRecord.ts"
import * as ProcessState from "../src/ProcessState.ts"
import { endEngines, places, stopWithin, type Where } from "./ServeProcess.ts"

describe("endEngines, a test's cleanup of the Engines it started", () => {
  it.live(
    "signals no process whose start is not the one read for it, nor one whose start was not read",
    () =>
      Effect.gen(function*() {
        const where = yield* places
        // A process of the test's own in an Engine's place, which `xrio stop` does not reach, since it wrote no record.
        const child = yield* idleProcess()
        const pid = child.pid ?? 0
        yield* endEngines(where, [{ pid, started: "0" }, { pid, started: undefined }])
        assert.isFalse(yield* endsWithin(child, 1_000), "a process whose start is not the Engine's was signalled")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    120_000
  )

  // On Linux, where a process's start is read.
  it.live.skipIf(process.platform !== "linux")(
    "ends one whose start is the one read for it, by SIGTERM",
    () =>
      Effect.gen(function*() {
        const where = yield* places
        const child = yield* idleProcess()
        const pid = child.pid ?? 0
        yield* endEngines(where, [{ pid, started: yield* ProcessState.startOf(pid) }])
        assert.isTrue(yield* endsWithin(child, 10_000))
        assert.strictEqual(child.signalCode, "SIGTERM")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    120_000
  )

  // On Linux, where a process's start is read.
  it.live.skipIf(process.platform !== "linux")(
    "reads the record once its first xrio stop has ended, and ends the Engine it names, though that one was named at launch",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const where = yield* places
        const { stateDirectory } = where
        // A process of the test's own in the place of an Engine that publishes its record once the first `xrio stop`
        // has looked: the stop the case gives is the cleanup's own, `stopWithin`, and writes the record once its first
        // run has ended. No lock is held, so `xrio stop` finds no Engine either time.
        const child = yield* idleProcess()
        const pid = child.pid ?? 0
        yield* fileSystem.makeDirectory(stateDirectory, { recursive: true })
        const record = JSON.stringify({ pid, started: yield* ProcessState.startOf(pid) })
        const published = { done: false }
        const publishesAfter = (stopping: Where) =>
          Effect.andThen(
            stopWithin(stopping, 60_000),
            Effect.suspend(() => {
              if (published.done) return Effect.void
              published.done = true
              return fileSystem.writeFileString(join(stateDirectory, EngineRecord.recordFileName), record).pipe(
                Effect.orDie
              )
            })
          )
        // Named at its launch too, with no start read, as `xrio mcp` names one off Linux.
        yield* endEngines(where, [{ pid, started: undefined }], publishesAfter)
        assert.isTrue(yield* endsWithin(child, 10_000), "the recorded process was not ended")
        assert.strictEqual(child.signalCode, "SIGTERM")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    180_000
  )
})
