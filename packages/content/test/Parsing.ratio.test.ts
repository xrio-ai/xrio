// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { maxPageDepth } from "@xrio/contract"
import { Result } from "effect"
import { PageTooDeep } from "../src/Errors.ts"
import { parseDocument } from "../src/Parsing.ts"

// A ratio of processor times, run in a project of its own, after the unit
// tests and with nothing beside it, as vitest.config.ts says.
/** The processor time, in microseconds, `parseDocument` takes to refuse `html` as too deep. */
const refusal = (html: string): number => {
  const before = process.cpuUsage()
  const result = parseDocument(html, { scripting: false })
  const spent = process.cpuUsage(before)
  assert.deepStrictEqual(result, Result.fail(new PageTooDeep({ maxDepth: maxPageDepth })))
  return spent.user + spent.system
}

describe("parseDocument, on a page deeper than it parses", () => {
  it("stops at the first element past the bound, parsing nothing of the page after it", () => {
    // `<html>` and `<body>` are open beneath the divs, so the last of these
    // passes the bound.
    const tooDeep = "<div>".repeat(maxPageDepth - 1)
    // Then 30,000 more unclosed divs, which a parse that went on to the end
    // would take seconds over, each looking through all those open around it.
    const pages = { bound: tooDeep, beyond: `${tooDeep}${"<div>".repeat(30_000)}` }
    const fastest = { bound: Number.POSITIVE_INFINITY, beyond: Number.POSITIVE_INFINITY }
    // Each page's fastest of three, taken in turn.
    for (let round = 0; round < 3; round++) {
      for (const page of ["bound", "beyond"] as const) fastest[page] = Math.min(fastest[page], refusal(pages[page]))
    }
    // The page with more after the bound took 0.95 to 1.16 times as long as
    // the one without on an Apple M4 Pro at a load of 22 to 65, and 0.95 to
    // 1.00 times in the CI runner's image on an AMD EPYC 9455 beside 64 busy
    // processes. A parse that went on to the end, as before the bound, took
    // 64 to 73 times as long, and 67 to 71 times. The bound is more than
    // twice the first and less than half the second.
    assert.isBelow(fastest.beyond / fastest.bound, 4, JSON.stringify(fastest))
  }, 120_000)
})
