// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { signalsOf } from "../src/Signals.ts"
import { parsed } from "./Parsed.ts"

// No main content: these pages ask nothing of their visitor.
const noMainContent = { formatsParse: undefined, find: () => undefined }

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

describe("signalsOf, on long text with no sentence end", () => {
  it("reads whether the site took its visitor for a bot in time that grows with the text's length", () => {
    // Each case is `repeated` again and again after `opening`: words that
    // begin the phrase, with no end; the whole phrase inside a quotation,
    // which it is not read in; and a run of end marks, which a sentence split
    // that took them together tried from each one. The last opens with the
    // phrase, in a quotation, since a page whose text holds no phrase is
    // never split into sentences.
    const cases = [["we think ", ""], ["we think you are a bot ", "\u201c"], [
      ".",
      "\u201cwe think you are a bot "
    ]] as const
    for (const [repeated, opening] of cases) {
      const pages = {
        short: parsed(`<body><p>${opening}${repeated.repeat(2_000)}</p></body>`, { scripting: true }),
        long: parsed(`<body><p>${opening}${repeated.repeat(16_000)}</p></body>`, { scripting: true })
      }
      const fastest = { short: Number.POSITIVE_INFINITY, long: Number.POSITIVE_INFINITY }
      for (let round = 0; round < 3; round++) {
        for (const length of ["short", "long"] as const) {
          const before = process.cpuUsage()
          const signals = signalsOf(pages[length], noMainContent, true)
          const spent = process.cpuUsage(before)
          fastest[length] = Math.min(fastest[length], spent.user + spent.system)
          assert.isFalse(signals.suspectsABot, repeated)
        }
      }
      // Eight times as long: 6.2 to 8.9 times the time on an Apple M4 Pro at a
      // load of about 20, when each sentence is read in one pass; 59.7 times
      // when each place looked back to its sentence's start, and 65.5 for the
      // run of end marks when the split took them together. The bound is
      // about three times the first and under half the second.
      assert.isBelow(fastest.long / fastest.short, 26, `${repeated} ${JSON.stringify(fastest)}`)
    }
  }, 120_000)
})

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
        const signals = signalsOf(pages[depth], noMainContent, true)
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
