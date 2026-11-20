// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import * as Content from "../src/Content.ts"

// A ratio of processor times, run in a project of its own, after the unit
// tests and with nothing beside it, as vitest.config.ts says.
describe("Content.render, large pages", () => {
  // Pages of paragraphs of ten sentences each, built once, so that only
  // rendering is measured. Eight times the paragraphs, and long ones: time
  // that grows with the square grows with the text's length at each block as
  // well as with the number of blocks, so these pages hold it far apart from
  // time that grows with the length.
  const sentences = 10
  const paragraph = `<p>${Array(sentences).fill("A short paragraph.").join(" ")}</p>`
  const counts = { small: 5_000, large: 40_000 }
  const paragraphs = {
    small: `<!DOCTYPE html><html><body>${paragraph.repeat(counts.small)}</body></html>`,
    large: `<!DOCTYPE html><html><body>${paragraph.repeat(counts.large)}</body></html>`
  }

  it.effect(
    "builds the text of a page of 40,000 long paragraphs in time that grows with its size, not with its square",
    () =>
      Effect.gen(function*() {
        const content = yield* Content.Content
        const fastest = { small: Number.POSITIVE_INFINITY, large: Number.POSITIVE_INFINITY }
        // The text Format alone, the one whose time grew with the square of a
        // page's length; the others' time, which grows about with its length,
        // would add to both sizes and hide part of it.
        // The processor time this process spends rendering, which time spent
        // waiting for a processor, as on a busy machine, does not add to.
        // Each size's fastest of three, taken in turn, leaves out a render
        // slowed by a garbage collection or a cold start.
        for (let round = 0; round < 3; round++) {
          for (const size of ["small", "large"] as const) {
            const before = process.cpuUsage()
            const { text = "" } = yield* content.render(
              { html: paragraphs[size], url: "https://example.com/" },
              { formats: ["text"], fullPage: false, mode: "headless" }
            )
            const spent = process.cpuUsage(before)
            fastest[size] = Math.min(fastest[size], spent.user + spent.system)
            // Every paragraph, so that a text cut short cannot pass as a fast one.
            assert.strictEqual(text.split("A short paragraph.").length - 1, counts[size] * sentences)
          }
        }
        // Eight times the paragraphs takes three to four times as long for
        // time that grows with the length, since the smaller page's fixed
        // costs count for more: 2.7 to 4.3 times on an Apple M4 Pro at loads
        // up to 42, and in the CI runner's image on an AMD EPYC 9455 beside 64
        // busy processes. The text grows with the square when it is trimmed
        // whole at each block's end, as it was: 28 to 49 times. The bound is
        // more than twice the first and less than half the second.
        assert.isBelow(fastest.large / fastest.small, 10, JSON.stringify(fastest))
      }).pipe(Effect.provide(Content.layer)),
    { timeout: 120_000 }
  )
})

/** A page of `body`, with a title. */
const page = (body: string) => `<!DOCTYPE html><html><head><title>t</title></head><body>${body}</body></html>`

describe("Content.render, deep pages", () => {
  // The same 512 lists of one item each, nested in one another or side by
  // side, built once, so that only rendering is measured.
  const lists = 512
  const pages = { nested: page("<ul><li>a".repeat(lists)), sideBySide: page("<ul><li>a</li></ul>".repeat(lists)) }

  it.effect("renders 512 nested lists in about the time of 512 lists side by side", () =>
    Effect.gen(function*() {
      const content = yield* Content.Content
      const fastest = { nested: Number.POSITIVE_INFINITY, sideBySide: Number.POSITIVE_INFINITY }
      // Markdown and text of the main content, which Readability finds, in
      // processor time, each page's fastest of three, taken in turn, as the
      // test above measures.
      for (let round = 0; round < 3; round++) {
        for (const shape of ["nested", "sideBySide"] as const) {
          const before = process.cpuUsage()
          const { text = "" } = yield* content.render(
            { html: pages[shape], url: "https://example.com/" },
            { formats: ["markdown", "text"], fullPage: false, mode: "http" }
          )
          const spent = process.cpuUsage(before)
          fastest[shape] = Math.min(fastest[shape], spent.user + spent.system)
          // Every item, so that a render cut short cannot pass as a fast one.
          assert.strictEqual(text.split("a").length - 1, lists)
        }
      }
      // Searched for their main content, the nested lists took 70 times as
      // long as the lists side by side on an Apple M4 Pro at a load of 60,
      // and 38 to 52 times in the CI runner's image on an AMD EPYC 9455
      // beside 64 busy processes, since Readability's time grows with about
      // the cube of how deep they nest; left unsearched for being deeper than
      // it searches, 0.29 and 0.27 to 0.29 times. The bound is more than twice
      // the second and less than half the first.
      assert.isBelow(fastest.nested / fastest.sideBySide, 4, JSON.stringify(fastest))
    }).pipe(Effect.provide(Content.layer)), { timeout: 120_000 })
})
