// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { engineChallengeMs } from "@xrio/contract"
import { StopChallenges } from "../src/StopChallenges.ts"

describe("StopChallenges", () => {
  it("takes a challenge it gave once", () => {
    const challenges = new StopChallenges()
    const given = challenges.give(0)
    assert.match(given, /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u)
    assert.isTrue(challenges.take(given, 20))
    assert.isFalse(challenges.take(given, 30), "taken a second time")
  })

  it("refuses a challenge taken before, however many are taken after it", () => {
    const challenges = new StopChallenges()
    const first = challenges.give(0)
    assert.isTrue(challenges.take(first, 0))
    for (let count = 0; count < 100; count++) assert.isTrue(challenges.take(challenges.give(1), 1))
    assert.isFalse(challenges.take(first, 2))
  })

  it("takes no challenge it did not give, another instance's, one changed, or one given 30 s ago or more", () => {
    const challenges = new StopChallenges()
    assert.isFalse(challenges.take("A".repeat(43), 0), "made up")
    assert.isFalse(challenges.take(new StopChallenges().give(0), 0), "another instance's")
    const given = challenges.give(1_000)
    const changed = `${given.slice(0, 20)}${given[20] === "A" ? "B" : "A"}${given.slice(21)}`
    assert.isFalse(challenges.take(changed, 1_000), "one byte changed")
    assert.isFalse(challenges.take(challenges.give(1_000), 1_000 + engineChallengeMs), "too old")
    assert.isTrue(challenges.take(challenges.give(1_000), 1_000 + engineChallengeMs - 1))
  })

  it("forgets no challenge it gave, however many it gives after", () => {
    const challenges = new StopChallenges()
    const first = challenges.give(0)
    for (let at = 0; at < 1_000; at++) challenges.give(at)
    assert.isTrue(challenges.take(first, 1_000))
  })
})
