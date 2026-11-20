// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { parseDocument } from "../src/Parsing.ts"
import { signalsOf } from "../src/Signals.ts"

// A ratio of processor times, run in a project of its own, after the unit
// tests and with nothing beside it, as vitest.config.ts says.
/** A page nested `depth` elements deep, each with a class, parsed. */
const nested = (depth: number) =>
  parseDocument(`${"<div class=\"c\">".repeat(depth)}Bottom <input type="password">${"</div>".repeat(depth)}`, {
    scripting: true
  })

describe("signalsOf, on deep pages", () => {
  it("measures a page nested 50,000 elements deep, each with a class, in time that grows with its depth", () => {
    // Parsed once, outside the measure, which is of the signals alone.
    const pages = { shallow: nested(12_500), deep: nested(50_000) }
    const fastest = { shallow: Number.POSITIVE_INFINITY, deep: Number.POSITIVE_INFINITY }
    // Processor time, which waiting for a processor does not add to, each
    // depth's fastest of three, taken in turn.
    for (let round = 0; round < 3; round++) {
      for (const depth of ["shallow", "deep"] as const) {
        const before = process.cpuUsage()
        const signals = signalsOf(pages[depth])
        const spent = process.cpuUsage(before)
        fastest[depth] = Math.min(fastest[depth], spent.user + spent.system)
        assert.deepStrictEqual([signals.words, signals.passwordField], [1, true])
      }
    }
    // Four times as deep takes about four times as long when each element is
    // looked at once, and about sixteen when each looks at all its ancestors.
    assert.isBelow(fastest.deep / fastest.shallow, 8, JSON.stringify(fastest))
  }, 120_000)
})
