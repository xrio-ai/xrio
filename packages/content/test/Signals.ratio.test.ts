// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { signalsOf } from "../src/Signals.ts"
import { parsed } from "./Parsed.ts"

// A ratio of processor times, run in a project of its own, after the unit
// tests and with nothing beside it, as vitest.config.ts says.
/**
 * A page nested `depth` elements deep, each with a class. It is built
 * element by element, since Content parses no page that deep: the signals
 * are measured on a tree deeper than any parse makes.
 */
const nested = (depth: number) => {
  const document = parsed("<body>", { scripting: true })
  let parent: Element = document.querySelector("body") ?? document.documentElement
  for (let level = 0; level < depth; level++) {
    const div = document.createElement("div")
    div.setAttribute("class", "c")
    parent.appendChild(div)
    parent = div
  }
  parent.appendChild(document.createTextNode("Bottom "))
  const input = document.createElement("input")
  input.setAttribute("type", "password")
  parent.appendChild(input)
  return document
}

describe("signalsOf, on deep pages", () => {
  it("measures a page nested 50,000 elements deep, each with a class, in time that grows with its depth", () => {
    // Built once, outside the measure, which is of the signals alone.
    // Eight times as deep, so that time that grows with the square stands
    // far from time that grows with the depth.
    const pages = { shallow: nested(6_250), deep: nested(50_000) }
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
    // Eight times as deep takes 4.5 to 8.6 times as long on an Apple M4 Pro
    // at loads up to 74, and 6.3 to 12.0 in the CI runner's image on an AMD
    // EPYC 9455 beside 64 busy processes, when each element is looked at
    // once; 58 to 92 times when each looks at all its ancestors. The bound is
    // more than twice the first and less than half the second.
    assert.isBelow(fastest.deep / fastest.shallow, 26, JSON.stringify(fastest))
  }, 120_000)
})
