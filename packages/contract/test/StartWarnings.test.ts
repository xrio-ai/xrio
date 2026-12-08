// SPDX-License-Identifier: MIT
import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import {
  EngineDescription,
  maxStartWarningLength,
  maxStartWarnings,
  StartWarnings,
  startWarningsOf
} from "../src/index.ts"

const isStartWarnings = Schema.is(StartWarnings)

describe("startWarningsOf", () => {
  it("gives lines within the bounds as they are", () => {
    const lines = ["A warning.", "x".repeat(maxStartWarningLength)]
    assert.deepStrictEqual(startWarningsOf(lines), lines)
    assert.deepStrictEqual(startWarningsOf([]), [])
  })

  it("cuts a longer line with the mark that says how many characters were left out, within the bound", () => {
    const [cut = ""] = startWarningsOf(["x".repeat(maxStartWarningLength + 1)])
    assert.isAtMost(cut.length, maxStartWarningLength)
    assert.match(cut, /^x+ \[cut: 65 more characters left out\]$/u)
    assert.isTrue(cut.startsWith("x".repeat(maxStartWarningLength - 64)))
    // Never splitting a character in two.
    const [astral = ""] = startWarningsOf(["\u{1F600}".repeat(maxStartWarningLength)])
    assert.match(astral, /^(\u{1F600})+ \[cut: [\d,]+ more characters left out\]$/u)
  })

  it("gives more lines than the bound as the first ones and one that says how many were left out", () => {
    const lines = Array.from({ length: maxStartWarnings + 4 }, (_, at) => `Warning ${at}.`)
    const given = startWarningsOf(lines)
    assert.lengthOf(given, maxStartWarnings)
    assert.deepStrictEqual(given.slice(0, -1), lines.slice(0, maxStartWarnings - 1))
    assert.strictEqual(given.at(-1), "[cut: 5 more warnings left out]")
    assert.isTrue(isStartWarnings(given))
  })
})

describe("StartWarnings", () => {
  it("takes lines up to its bounds, and no more", () => {
    assert.isTrue(isStartWarnings(Array.from({ length: maxStartWarnings }, () => "x".repeat(maxStartWarningLength))))
    assert.isFalse(isStartWarnings(Array.from({ length: maxStartWarnings + 1 }, () => "x")))
    assert.isFalse(isStartWarnings(["x".repeat(maxStartWarningLength + 1)]))
  })

  it("is optional in the Engine's description", () => {
    const description = {
      browser: { xrioBrowser: true },
      releaseCheck: { state: "off" }
    }
    assert.isTrue(Schema.is(EngineDescription)(description))
    assert.isTrue(Schema.is(EngineDescription)({ ...description, startWarnings: ["A warning."] }))
  })
})
