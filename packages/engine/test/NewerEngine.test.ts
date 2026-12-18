// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit } from "effect"
import { settledCount, settledCountAbove } from "./NewerEngine.ts"

/**
 * A count of statements that gives `counts` in turn, one at each read, then
 * its last for every read after: work that begins, and grows, by how often
 * the count is read rather than by the machine's clock, so that no pause of
 * a loaded runner can move it.
 */
const countsByRead = (counts: ReadonlyArray<number>) => {
  let reads = 0
  return Effect.sync(() => counts[Math.min(reads++, counts.length - 1)] ?? 0)
}

describe("settledCountAbove", () => {
  it.live("waits for work that begins after settledCount's first two reads, then through each increase", () =>
    Effect.gen(function*() {
      // Work that runs its first statements only at the third read, and more at the fourth.
      const counts = [0, 0, 3, 5]
      // settledCount stops at its first two equal reads, before such work has run a statement.
      assert.strictEqual(yield* settledCount(countsByRead(counts)), 0)
      // settledCountAbove waits for the count to pass 0, and then for it to stop changing.
      assert.strictEqual(yield* settledCountAbove(countsByRead(counts), 0), 5)
    }))

  it.live("fails once its wait has passed with no statement past the count it was given", () =>
    Effect.gen(function*() {
      const exit = yield* Effect.exit(settledCountAbove(Effect.succeed(2), 2, 100))
      assert.isTrue(Exit.isFailure(exit))
      assert.include(String(Exit.isFailure(exit) ? exit.cause : ""), "no statement past the first 2 ran within 0.1 s")
    }))
})
