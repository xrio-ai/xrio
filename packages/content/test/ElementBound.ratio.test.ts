// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { parseHTML } from "linkedom"
import { vi } from "vitest"
import * as Content from "../src/Content.ts"
import { mostElementsForPlaces, renderPage } from "../src/Reading.ts"
import * as Pages from "./Pages.ts"

// The bound on elements of the second search for a page's heading region, at
// its real value: pages of a quarter of a million elements, which a unit test
// cannot afford beside the others, so they run in the ratios project, after
// the unit tests and with nothing beside them, as vitest.config.ts says.
// `Content.test.ts` holds the rule's two sides at a bound it sets.

const pageUrl = "https://example.com/blog/tides"
const options = { formats: ["markdown"], fullPage: false, mode: "headless" } as const

/** The event's page, its elements made up to `elements` with empty elements beside its heading's region. */
const eventWith = (elements: number) => {
  const event = Pages.eventBesideItsHeader(Pages.seatMapNote)
  const own = parseHTML(event).document.querySelectorAll("*").length
  return event.replace("</body>", `<div class="filler">${"<i></i>".repeat(elements - own - 1)}</div></body>`)
}

describe("Content.render, a page near the bound on elements of the second search", () => {
  it.effect(
    "reads a page just under it with the second search within three quarters of a worker's heap, and one just over it with one copy",
    () =>
      Effect.gen(function*() {
        // Just under: the second search runs, and its region is given, in a
        // worker of 1,536 MB, three quarters of the 2,048 MB the Engine gives
        // one. Measured, such a page took 1,200 to 1,280 MB at this bound.
        const region = yield* Effect.gen(function*() {
          const content = yield* Content.Content
          return yield* content.render({ html: eventWith(mostElementsForPlaces - 100), url: pageUrl }, options)
        }).pipe(Effect.provide(Content.layerWorkers({ size: 1, heapMb: 1536, smallPage: 0 })))
        assert.include(region.markdown, "Sat, Mar 14, 8:00 PM")
        // Just over: one copy, and the pick, without the header.
        const { copies, pick } = yield* Effect.acquireUseRelease(
          Effect.sync(() => vi.spyOn(parseHTML("<html></html>").Document.prototype, "cloneNode")),
          (spy) =>
            Effect.map(
              renderPage({ html: eventWith(mostElementsForPlaces + 100), url: pageUrl }, options),
              (rendered) => ({ copies: spy.mock.calls.length, pick: rendered })
            ),
          (spy) => Effect.sync(() => spy.mockRestore())
        )
        assert.strictEqual(copies, 1)
        assert.include(pick.rendered.markdown, "Seat Map")
        assert.notInclude(pick.rendered.markdown, "Sat, Mar 14, 8:00 PM")
      }),
    300_000
  )
})

/** The product's page, its elements made up to `elements` with empty elements after its main region. */
const productWith = (elements: number) => {
  const product = Pages.productBesideItsReviews
  const own = parseHTML(product).document.querySelectorAll("*").length
  return product.replace("<footer>", `<div class="filler">${"<i></i>".repeat(elements - own - 1)}</div><footer>`)
}

describe("Content.render, the warning of a main content that leaves out what stands under the heading, near the bound", () => {
  it.effect(
    "warns of a page just under it within three quarters of a worker's heap, and searches one just over it once",
    () =>
      Effect.gen(function*() {
        const under = yield* Effect.gen(function*() {
          const content = yield* Content.Content
          return yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* content.inspect({ html: productWith(mostElementsForPlaces - 100), url: pageUrl }, {
              mode: "headless"
            })
            return yield* page.render(
              { formats: ["markdown"], fullPage: false, warningsFor: ["markdown"] },
              { _tag: "NoBrowser" }
            )
          }))
        }).pipe(Effect.provide(Content.layerWorkers({ size: 1, heapMb: 1536, smallPage: 0 })))
        assert.deepStrictEqual(under.warnings, ["headingContentLeftOut"])
        // Just over: one copy, for the first search, and no warning.
        const { copies, over } = yield* Effect.acquireUseRelease(
          Effect.sync(() => vi.spyOn(parseHTML("<html></html>").Document.prototype, "cloneNode")),
          (spy) =>
            Effect.map(
              renderPage({ html: productWith(mostElementsForPlaces + 100), url: pageUrl }, {
                ...options,
                warningsFor: ["markdown"]
              }),
              (rendered) => ({ copies: spy.mock.calls.length, over: rendered })
            ),
          (spy) => Effect.sync(() => spy.mockRestore())
        )
        assert.strictEqual(copies, 1)
        assert.deepStrictEqual(over.warnings, [])
      }),
    300_000
  )
})
