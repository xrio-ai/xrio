// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { type Format, maxFormatsLength } from "@xrio/contract"
import { Effect, Schema } from "effect"
import * as Content from "../src/Content.ts"
import { jsonArrayLength, jsonLength, jsonObjectLength } from "../src/JsonLength.ts"

const pageUrl = "https://example.com/page"
const allFormats: ReadonlyArray<Format> = ["markdown", "html", "rawHtml", "text", "links", "metadata"]

/** `html` rendered in `formats`, in `http` Mode, in this process and in a worker, with the same outcome from both. */
const render = (html: string, formats: ReadonlyArray<Format>) =>
  Effect.gen(function*() {
    const read = Effect.gen(function*() {
      const content = yield* Content.Content
      return yield* content.render({ html, url: pageUrl }, { formats, fullPage: false, mode: "http" })
    }).pipe(Effect.result)
    const here = yield* read.pipe(Effect.provide(Content.layer))
    const inWorker = yield* read.pipe(Effect.provide(Content.layerWorkers({ size: 1, smallPage: 0 })))
    assert.deepStrictEqual(inWorker, here)
    return here
  })

/** How long a page's Formats are, written as JSON as `FetchData` holds them. */
const formatsLength = (rendered: Content.Rendered) =>
  Object.values(rendered).reduce<number>((length, value) => length + JSON.stringify(value).length, 0)

/** A page that names a base `baseLength` characters long once, then links to `count` short URLs against it. */
const linksAgainstLongBase = (baseLength: number, count: number) =>
  `<!doctype html><head><base href="https://a.example/${"x".repeat(baseLength)}/"></head><body>${
    Array.from({ length: count }, (_, index) => `<a href=${index.toString(36)}>`).join("")
  }</body>`

const tooLong = (passed: Content.FormatsTooLong["passed"]) =>
  new Content.FormatsTooLong({ passed, maxLength: maxFormatsLength })

describe("jsonLength", () => {
  // Any UTF-16 code units, lone surrogates and control characters included.
  const CodeUnits = Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0xffff })))

  it.prop("counts what JSON.stringify writes for any string", [CodeUnits], ([units]) => {
    const text = String.fromCharCode(...units)
    assert.strictEqual(jsonLength(text), JSON.stringify(text).length)
  })

  it.prop("counts what JSON.stringify writes for any array of strings", [Schema.Array(Schema.String)], ([texts]) => {
    assert.strictEqual(jsonArrayLength(texts), JSON.stringify(texts).length)
  })

  it.prop(
    "counts what JSON.stringify writes for any object of strings, a value left out included",
    [Schema.Record(Schema.String, Schema.UndefinedOr(Schema.String))],
    ([record]) => {
      assert.strictEqual(jsonObjectLength(record), JSON.stringify(record).length)
    }
  )

  it("counts six for a control character or a lone surrogate, two for a short escape, and one for a pair", () => {
    assert.deepStrictEqual(
      ["\u0001", "\u000b", "\n", "\"", "\\", "\ud800", "\udc00", "😀", "\udc00\ud800"].map(jsonLength),
      [8, 8, 4, 4, 4, 8, 8, 4, 14]
    )
  })
})

// Each test reads pages of tens of MiB in this process and in a worker, which
// a loaded machine takes seconds to start and to hand them to.
describe("Content.render, the bound on a page's Formats", () => {
  it.live("renders a page whose Formats come to the bound, and fails one character more", () =>
    Effect.gen(function*() {
      // `rawHtml` alone, whose JSON is its quotes and the page.
      const atBound = "a".repeat(maxFormatsLength - 2)
      const rendered = yield* render(atBound, ["rawHtml"])
      assert.isTrue(rendered._tag === "Success" && rendered.success.rawHtml === atBound)
      const past = yield* render(`${atBound}a`, ["rawHtml"])
      assert.deepStrictEqual(past._tag === "Failure" ? past.failure : undefined, tooLong("rawHtml"))
    }), 60_000)

  it.live(
    "counts rawHtml as the text the result holds for a page shown in a <pre>, not as its document",
    () =>
      Effect.gen(function*() {
        // Quotes, two characters each in JSON: the text comes to the bound
        // exactly, and the document made of it passes it.
        const text = "\"".repeat((maxFormatsLength - 2) / 2)
        const document = `<html><head></head><body><pre>${text}</pre></body></html>`
        for (const layer of [Content.layer, Content.layerWorkers({ size: 1, smallPage: 0 })]) {
          const rendered = yield* Effect.gen(function*() {
            const content = yield* Content.Content
            return yield* content.render({ html: document, url: pageUrl, rawHtml: text }, {
              formats: ["rawHtml"],
              fullPage: false,
              mode: "http"
            })
          }).pipe(Effect.provide(layer))
          assert.isTrue(rendered.rawHtml === text)
        }
      }),
    60_000
  )

  it.live("counts a page's characters as JSON writes them: six for a control character", () =>
    Effect.gen(function*() {
      // 6 Mi characters of the page are 36 Mi of JSON.
      const page = "\u0001".repeat(6 * 1024 * 1024)
      const outcome = yield* render(page, ["rawHtml"])
      assert.deepStrictEqual(outcome._tag === "Failure" ? outcome.failure : undefined, tooLong("rawHtml"))
    }), 60_000)

  it.live(
    "counts the Formats together, in order, and fails the one that passes the bound",
    () =>
      Effect.gen(function*() {
        // About 12 Mi characters of URLs once made absolute: `html` and `links`
        // fit together, and `markdown`, which writes each link too, passes it.
        const page = linksAgainstLongBase(8_000, 1_573)
        const within = yield* render(page, ["html", "links"])
        assert.isTrue(within._tag === "Success")
        if (within._tag === "Success") {
          const length = formatsLength(within.success)
          assert.isAbove(length, 24 * 1024 * 1024)
          assert.isAtMost(length, maxFormatsLength)
        }
        const past = yield* render(page, ["html", "links", "markdown"])
        assert.deepStrictEqual(past._tag === "Failure" ? past.failure : undefined, tooLong("markdown"))
      }),
    60_000
  )

  it.live(
    "fails a small page whose URLs, made absolute against a long base, pass the bound, whatever is asked",
    () =>
      Effect.gen(function*() {
        // 256 KiB of page, which with every Format made about 500 MB of JSON.
        const page = linksAgainstLongBase(8_000, 20_000)
        assert.isBelow(page.length, 256 * 1024)
        for (const formats of [allFormats, ["markdown"], ["text"]] as const) {
          const outcome = yield* render(page, formats)
          assert.deepStrictEqual(
            outcome._tag === "Failure" ? outcome.failure : undefined,
            tooLong("absoluteUrls"),
            formats.join()
          )
        }
        // `rawHtml` alone is the page as it was sent, which fits.
        const raw = yield* render(page, ["rawHtml"])
        assert.isTrue(raw._tag === "Success" && raw.success.rawHtml === page)
      }),
    60_000
  )

  it.live(
    "fails html, links, metadata or text when it passes what rawHtml left of the bound",
    () =>
      Effect.gen(function*() {
        const content = `<title>T</title><meta name=description content=D><a href=/x>link</a><p>text</p>`
        // `rawHtml` takes all but five characters of the bound, its quotes
        // included, so that any other Format passes what is left.
        const filler = "a".repeat(maxFormatsLength - 5 - 2 - content.length - "<!---->".length)
        const page = `${content}<!--${filler}-->`
        assert.strictEqual(jsonLength(page), maxFormatsLength - 5)
        for (const format of ["html", "links", "metadata", "text"] as const) {
          const outcome = yield* render(page, ["rawHtml", format])
          assert.deepStrictEqual(outcome._tag === "Failure" ? outcome.failure : undefined, tooLong(format))
        }
      }),
    120_000
  )

  it.live(
    "fails metadata whose values, written as JSON, are longer than JavaScript holds, without writing them",
    () =>
      Effect.gen(function*() {
        // One `<meta>` gives the title, the description and the language the
        // same 30 Mi control characters: 180 Mi of JSON each, more together
        // than one string holds.
        const page =
          `<!doctype html><head><meta property=og:title name=description http-equiv=content-language content="${
            "\u0001".repeat(30 * 1024 * 1024)
          }"></head><body>`
        assert.isBelow(page.length, maxFormatsLength)
        const outcome = yield* render(page, ["metadata"])
        assert.deepStrictEqual(outcome._tag === "Failure" ? outcome.failure : undefined, tooLong("metadata"))
      }),
    120_000
  )

  it.live(
    "fails a page whose shadow roots, put in place and written out, are longer than the HTML Content parses",
    () =>
      Effect.gen(function*() {
        // 7 Mi ampersands in a shadow root, which the page put together
        // writes as `&amp;`, five characters each, for its second parse.
        const page = `<!doctype html><body><div><template shadowrootmode=open>${
          "&".repeat(7 * 1024 * 1024)
        }</template></div>`
        assert.isBelow(page.length, maxFormatsLength)
        const outcome = yield* render(page, ["text"])
        assert.deepStrictEqual(outcome._tag === "Failure" ? outcome.failure : undefined, tooLong("page"))
      }),
    120_000
  )

  it.live(
    "fails a page whose text, normalized for its Verdict, is longer than JavaScript holds, as verdictText",
    () =>
      Effect.gen(function*() {
        // 30 Mi of a character that normalizes to 18: within the bound, and
        // past V8's longest string once normalized.
        const page = `<!doctype html><body><p>${"\ufdfa".repeat(30 * 1024 * 1024)}`
        assert.isBelow(page.length, maxFormatsLength)
        for (const layer of [Content.layer, Content.layerWorkers({ size: 1, smallPage: 0 })]) {
          const failure = yield* Effect.gen(function*() {
            const content = yield* Content.Content
            return yield* Effect.scoped(content.inspect({ html: page, url: pageUrl }, { mode: "http" })).pipe(
              Effect.flip
            )
          }).pipe(Effect.provide(layer))
          assert.deepStrictEqual(failure, tooLong("verdictText"))
        }
      }),
    120_000
  )

  it.live(
    "counts the base's own URL in the growth of the page's URLs, so that even metadata alone fails with absoluteUrls",
    () =>
      Effect.gen(function*() {
        // A `€` is percent-encoded as nine characters, eight more, so a base
        // of 4.5 Mi of them, written as the URL it means, passes the bound alone.
        const page = `<!doctype html><head><base href="https://a.example/${
          "\u20ac".repeat(4.5 * 1024 * 1024)
        }/"></head><body>`
        assert.isBelow(page.length, maxFormatsLength)
        const outcome = yield* render(page, ["metadata"])
        assert.deepStrictEqual(outcome._tag === "Failure" ? outcome.failure : undefined, tooLong("absoluteUrls"))
      }),
    120_000
  )

  it.live(
    "counts no growth for a base the cleaning removes with what holds it, so its page's metadata is read",
    () =>
      Effect.gen(function*() {
        // The same base as above, inside an SVG `<style>`, which cleaning
        // removes, base and all: nothing of it is written.
        const page = `<!doctype html><title>Small</title><svg><style><foreignObject><base href="https://a.example/${
          "\u20ac".repeat(4.5 * 1024 * 1024)
        }/"></foreignObject></style></svg>`
        const outcome = yield* render(page, ["metadata"])
        assert.deepStrictEqual(outcome._tag === "Success" ? outcome.success.metadata : undefined, { title: "Small" })
      }),
    120_000
  )

  it.live(
    "parses no page whose HTML is longer than the bound, to inspect it or to render it, whatever is asked",
    () =>
      Effect.gen(function*() {
        const page = "a".repeat(maxFormatsLength + 1)
        for (const layer of [Content.layer, Content.layerWorkers({ size: 1, smallPage: 0 })]) {
          const outcomes = yield* Effect.gen(function*() {
            const content = yield* Content.Content
            const source = { html: page, url: pageUrl }
            return [
              yield* content.render(source, { formats: ["text"], fullPage: false, mode: "http" }).pipe(Effect.flip),
              yield* Effect.scoped(content.inspect(source, { mode: "headless" })).pipe(Effect.flip)
            ]
          }).pipe(Effect.provide(layer))
          assert.deepStrictEqual(outcomes, [tooLong("page"), tooLong("page")])
        }
      }),
    60_000
  )
})
