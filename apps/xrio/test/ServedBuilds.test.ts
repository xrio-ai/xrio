// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Duration, Effect, Fiber, FileSystem, Schedule } from "effect"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { type Hold, holderCommand, runStep } from "./ServedBuilds.ts"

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

describe.runIf(process.platform === "win32")("a Windows stand-in's hold", () => {
  // On the live clock, as Windows PowerShell's start is waited for on it.
  it.live(
    "says it holds the file only once it does, ends without saying so where the open fails, and lets go, in a folder whose name holds a curly quote",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        // Windows PowerShell reads `’` as a single quote, as under a user's folder such as `O’Neil`.
        const folder = join(yield* fileSystem.makeTempDirectoryScoped(), "O’Neil")
        mkdirSync(folder)
        const file = join(folder, "resources.pak")
        writeFileSync(file, "x")
        const hold: Hold = {
          afterClose: Duration.zero,
          holding: join(folder, "holding"),
          release: join(folder, "release"),
          released: join(folder, "released")
        }
        const { command, args, env } = holderCommand(hold)
        const holding = (held: string) =>
          spawnSync(command, args, {
            env: { ...process.env, ...env, XRIO_TEST_HELD: held },
            input: "",
            encoding: "utf8",
            timeout: 60_000,
            windowsHide: true
          })
        // A file it cannot open: it ends 1, never saying it holds it.
        const refused = holding(join(folder, "missing"))
        assert.notStrictEqual(refused.status, 0, refused.stderr)
        assert.notInclude(refused.stdout, "held")
        assert.isFalse(existsSync(hold.holding), "it marked a file it could not open as held")
        assert.isFalse(existsSync(hold.released), "it went on past the failed open")
        // A file it opens: it says so, and, its standard input ended, lets go of it at once.
        const opened = holding(file)
        assert.strictEqual(opened.status, 0, opened.stderr)
        assert.strictEqual(opened.stdout.trim(), "held")
        assert.isTrue(existsSync(hold.holding), "it did not mark the file held")
        assert.isTrue(existsSync(hold.released), "it did not let go")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 150_000 }
  )
})
