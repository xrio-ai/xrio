// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { idleProcess, startOf, stillStarted } from "./Processes.ts"

/** An ID above the largest the system gives on Linux, 2^22, which no process can have. */
const noProcess = 4_194_305

// On Linux, where a process's start is read.
describe.skipIf(process.platform !== "linux")("stillStarted", () => {
  it.effect("never matches a start that could not be read, as of a process that is not there", () =>
    Effect.sync(() => {
      assert.isUndefined(startOf(noProcess))
      assert.isFalse(stillStarted(noProcess, undefined))
    }))

  it.live("matches a running process's own start, and no other", () =>
    Effect.gen(function*() {
      const child = yield* idleProcess()
      const pid = child.pid ?? 0
      assert.isTrue(stillStarted(pid, startOf(pid)))
      assert.isFalse(stillStarted(pid, "0"))
      assert.isFalse(stillStarted(pid, undefined))
    }).pipe(Effect.scoped))
})
