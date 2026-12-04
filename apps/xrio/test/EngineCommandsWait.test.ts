// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { systemPath } from "@xrio-dev/engine/test/Paths"
import { Clock, Duration, Effect, FileSystem } from "effect"
import { spawn } from "node:child_process"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import * as EngineCommands from "../src/EngineCommands.ts"
import * as EngineRecord from "../src/EngineRecord.ts"
import * as EngineRecordProcess from "./EngineRecordProcess.ts"
import { engineAt } from "./FoundEngines.ts"
import { lateClock } from "./LateClock.ts"

/** A state directory of the test's own, resolved as Storage resolves one. */
const stateDirectory = Effect.flatMap(
  Effect.flatMap(FileSystem.FileSystem, (fileSystem) => fileSystem.makeTempDirectoryScoped()),
  systemPath
)

describe("EngineCommands.settled, the wait of xrio status and xrio stop for an Engine to answer", () => {
  it.live("looks no more once a pause has ended past its deadline, and gives the last look's finding", () =>
    Effect.gen(function*() {
      const directory = yield* stateDirectory
      // Held in this process, with no record yet: the first look finds an Engine still starting.
      yield* EngineRecord.hold(directory)
      // During the pause, which ends 200 ms late, past the 150 ms wait, a record that does not decode takes the
      // record's place: a look after the pause would refuse it, and the wait would end with an error.
      const damage = () => writeFileSync(join(directory, EngineRecord.recordFileName), "{}", { mode: 0o600 })
      const found = yield* EngineCommands.settled(directory, Duration.millis(150)).pipe(
        Effect.provideService(Clock.Clock, lateClock(200, Effect.sync(damage)))
      )
      assert.deepStrictEqual(found, { _tag: "Starting" })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})

describe("EngineCommands.endsWithin, xrio stop's wait for the Engine's process to end", () => {
  it.live("says a process found ended only after a pause that ended past its deadline ended late, not in time", () =>
    Effect.gen(function*() {
      const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 50)"], { stdio: "ignore" })
      // The pause waits for the process to have ended, then ends 200 ms late, past the 150 ms wait: the check
      // after it finds the process ended, but only past the deadline.
      const ending = yield* EngineCommands.endsWithin(engineAt(child.pid ?? 0), Duration.millis(150)).pipe(
        Effect.provideService(Clock.Clock, lateClock(200, EngineRecordProcess.exited(child)))
      )
      assert.strictEqual(ending, "endedLate")
    }))

  it.live("finds a process that ends within its wait ended", () =>
    Effect.gen(function*() {
      const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 50)"], { stdio: "ignore" })
      assert.strictEqual(yield* EngineCommands.endsWithin(engineAt(child.pid ?? 0), Duration.seconds(10)), "ended")
    }))

  it.live("finds a process that still runs at its deadline not ended", () =>
    Effect.gen(function*() {
      const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], { stdio: "ignore" })
      yield* Effect.addFinalizer(() => EngineRecordProcess.kill(child))
      assert.strictEqual(yield* EngineCommands.endsWithin(engineAt(child.pid ?? 0), Duration.millis(300)), "notEnded")
    }).pipe(Effect.scoped))
})
