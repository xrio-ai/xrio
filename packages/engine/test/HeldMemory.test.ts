// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { holding, HoldingFailed } from "./HeldMemory.ts"

describe("holding", () => {
  it.effect("fails, saying why, when the process ends before it holds the memory", () =>
    Effect.gen(function*() {
      // A negative size, which Buffer.alloc refuses at once, so the process ends before it is ready.
      const failed = yield* Effect.flip(holding(-1))
      assert.instanceOf(failed, HoldingFailed)
      assert.include(failed.reason, "ended first")
      assert.include(failed.reason, "ERR_OUT_OF_RANGE")
    }).pipe(Effect.scoped), { timeout: 10_000 })

  it.effect("fails, saying why, when the process does not start", () =>
    Effect.gen(function*() {
      const failed = yield* Effect.flip(holding(0, "/nonexistent/node"))
      assert.instanceOf(failed, HoldingFailed)
      assert.include(failed.reason, "ENOENT")
    }).pipe(Effect.scoped), { timeout: 10_000 })
})
