// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit } from "effect"
import { settledCount, settledCountAbove } from "./NewerEngine.ts"

/** A count of statements that stays at 0 for `ms` on the machine's clock, then becomes 3 at once, as work begun late. */
const growingAfter = (ms: number) => {
  let count = 0
  const timer = setTimeout(() => {
    count = 3
  }, ms)
  return { statements: Effect.sync(() => count), stop: () => clearTimeout(timer) }
}

describe("settledCountAbove", () => {
  it.live("waits for work that begins after settledCount's first two reads, then for its count to settle", () =>
    Effect.gen(function*() {
      // settledCount stops at two equal reads 50 ms apart, before such work has run a statement.
      const early = growingAfter(200)
      assert.strictEqual(yield* settledCount(early.statements), 0)
      early.stop()
      const late = growingAfter(200)
      assert.strictEqual(yield* settledCountAbove(late.statements, 0), 3)
    }))

  it.live("fails once its wait has passed with no statement past the count it was given", () =>
    Effect.gen(function*() {
      const exit = yield* Effect.exit(settledCountAbove(Effect.succeed(2), 2, 100))
      assert.isTrue(Exit.isFailure(exit))
      assert.include(String(Exit.isFailure(exit) ? exit.cause : ""), "no statement past the first 2 ran within 0.1 s")
    }))
})
