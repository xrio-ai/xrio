// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Fiber, FileSystem, Schedule } from "effect"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { runStep } from "./ServedBuilds.ts"

/** Whether the process `pid` is still there: a check that sends it no signal. */
const running = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe("a Windows test's steps", () => {
  it.effect("fails typed for a program Node refuses to start", () =>
    Effect.gen(function*() {
      const failure = yield* Effect.flip(runStep(process.execPath, ["-e", "\0"]))
      assert.strictEqual(failure._tag, "WindowsProgramFailed")
    }))

  // On the live clock, as the program's start is waited for on it.
  it.live("stopped, ends only once its program has", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const record = join(yield* fileSystem.makeTempDirectoryScoped(), "pid")
      const step = yield* Effect.forkChild(runStep(process.execPath, [
        "-e",
        `require("node:fs").writeFileSync(${JSON.stringify(record)}, String(process.pid)); setInterval(() => {}, 1_000)`
      ]))
      // Read again until the program has written it whole.
      const pid = yield* Effect.try(() => Number(readFileSync(record, "utf8"))).pipe(
        Effect.filterOrFail((read) => read > 0),
        Effect.retry(Schedule.spaced("50 millis"))
      )
      yield* Fiber.interrupt(step)
      assert.isFalse(running(pid), "the program still runs")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), { timeout: 30_000 })
})
