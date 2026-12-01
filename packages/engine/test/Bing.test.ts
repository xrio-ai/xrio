// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Content } from "@xrio/content"
import { CountryCode, SearchLanguage } from "@xrio/contract"
import { Result, Schema } from "effect"
import { bing } from "../src/search/Bing.ts"
import { type Answer, bingPage, type Page, wrapped } from "./BingPages.ts"

const pageUrl = new URL("https://www.bing.com/search?q=the+query")

/** The text `codePoints` make. */
const textOfCodePoints = (codePoints: ReadonlyArray<number>) => String.fromCodePoint(...codePoints)

/** `page`, written by hand, as the backend reads it once a browser has built it. */
const reading = (page: Page) => {
  const parsed = Content.parseDocument(bingPage(page), { scripting: true })
  if (Result.isFailure(parsed)) throw new Error("A hand-written page always parses")
  return bing.read(parsed.success, pageUrl)
}

describe("The Bing backend", () => {
  it("builds the results page's URL for a query, a page, a country and a language", () => {
    const first = bing.pageUrl({ query: "night trains & ferries", page: 0 })
    assert.strictEqual(first.origin + first.pathname, "https://www.bing.com/search")
    assert.strictEqual(first.searchParams.get("q"), "night trains & ferries")
    assert.isNull(first.searchParams.get("first"))
    const third = bing.pageUrl({
      query: "q",
      page: 2,
      country: Schema.decodeSync(CountryCode)("DE"),
      language: Schema.decodeSync(SearchLanguage)("de")
    })
    assert.strictEqual(third.searchParams.get("first"), "21")
    assert.strictEqual(third.searchParams.get("cc"), "DE")
    assert.strictEqual(third.searchParams.get("setlang"), "de")
    assert.strictEqual(third.searchParams.get("mkt"), "de-DE")
    const regional = bing.pageUrl({
      query: "q",
      page: 0,
      country: Schema.decodeSync(CountryCode)("BR"),
      language: Schema.decodeSync(SearchLanguage)("pt-BR")
    })
    assert.strictEqual(regional.searchParams.get("mkt"), "pt-BR")
  })

  it("reads each part of a result, and whether a next page follows", () => {
    const read = reading({
      next: true,
      results: [{
        title: "Night trains of the north",
        url: "https://example.com/trains?line=7#times",
        siteName: "Example Rail",
        displayedUrl: "https://example.com › trains",
        snippet: "Timetables for every line.",
        date: "Mar 3, 2026",
        sitelinks: [{ title: "Fares", url: "https://example.com/fares" }]
      }]
    })
    assert.strictEqual(read._tag, "Results")
    if (read._tag !== "Results") return
    assert.isTrue(read.hasNextPage)
    assert.deepStrictEqual(read.results[0], {
      title: "Night trains of the north",
      link: wrapped("https://example.com/trains?line=7#times"),
      siteName: "Example Rail",
      displayedUrl: "https://example.com › trains",
      snippet: "Timetables for every line.",
      date: "Mar 3, 2026",
      sitelinks: [{ title: "Fares", link: wrapped("https://example.com/fares") }]
    })
  })

  it("leaves a part the page does not show absent, and reads the last page as last", () => {
    const read = reading({ results: [{ title: "Bare", url: "https://example.org/" }] })
    assert.strictEqual(read._tag, "Results")
    if (read._tag !== "Results") return
    assert.isFalse(read.hasNextPage)
    assert.deepStrictEqual(read.results[0], {
      title: "Bare",
      link: wrapped("https://example.org/"),
      displayedUrl: undefined,
      siteName: undefined,
      snippet: undefined,
      date: undefined,
      sitelinks: []
    })
  })

  it("reads the snippet and date of a result with an image beside it, which has them outside its caption", () => {
    const read = reading({
      results: [{
        title: "Pictured",
        url: "https://example.org/pictured",
        image: true,
        siteName: "Example",
        displayedUrl: "https://example.org › pictured",
        snippet: "Shown beside a picture.",
        date: "2 days ago"
      }]
    })
    assert.strictEqual(read._tag, "Results")
    if (read._tag !== "Results") return
    assert.deepInclude(read.results[0], {
      title: "Pictured",
      siteName: "Example",
      snippet: "Shown beside a picture.",
      date: "2 days ago"
    })
  })

  it("leaves advertisements and blocks of videos out, which are no organic results", () => {
    const read = reading({
      ads: [{ title: "Buy tickets", url: "https://example.net/ad" }],
      videos: [{ title: "A video", url: "https://example.net/video" }],
      results: [
        { title: "First", url: "https://example.org/1" },
        { title: "Second", url: "https://example.org/2" },
        { title: "Third", url: "https://example.org/3" }
      ]
    })
    assert.strictEqual(read._tag, "Results")
    if (read._tag !== "Results") return
    assert.deepStrictEqual(read.results.map((result) => result.title), ["First", "Second", "Third"])
  })

  it("reads the questions people also ask, without their answers, which load only when one is opened", () => {
    const read = reading({
      results: [{ title: "First", url: "https://example.org/1" }, { title: "Second", url: "https://example.org/2" }],
      peopleAlsoAsk: ["Do night trains have showers?", "How early should I board?"]
    })
    assert.strictEqual(read._tag, "Results")
    if (read._tag !== "Results") return
    assert.deepStrictEqual(read.extras.peopleAlsoAsk, ["Do night trains have showers?", "How early should I board?"])
    assert.strictEqual(read.results.length, 2)
  })

  it("reads the answer above the results: a fact card, a conversion or a weather reading", () => {
    const organic = [{ title: "Organic", url: "https://example.org/" }]
    const answerOf = (answer: Answer) => {
      const read = reading({ results: organic, answer })
      return read._tag === "Results" ? read.extras.answerBox : read._tag
    }
    assert.strictEqual(
      answerOf({ kind: "fact", subject: "Example Tower", values: ["Height", "300 m", "984 ft"] }),
      "Example Tower Height 300 m 984 ft"
    )
    assert.strictEqual(
      answerOf({ kind: "currency", from: "10 US Dollar =", to: "9.18 Euro" }),
      "10 US Dollar = 9.18 Euro"
    )
    assert.strictEqual(answerOf({ kind: "weather", reading: "Cloudy 44°F, H 45°, L 45°" }), "Cloudy 44°F, H 45°, L 45°")
    // None, without an answer.
    const plain = reading({ results: organic })
    assert.isTrue(plain._tag === "Results" && plain.extras.answerBox === undefined)
  })

  it("leaves out the text the engine's assistant writes, which is no answer of the engine's", () => {
    const read = reading({
      results: [{ title: "Organic", url: "https://example.org/" }],
      answer: { kind: "assistant", text: "Generated words about the query." }
    })
    assert.strictEqual(read._tag, "Results")
    if (read._tag !== "Results") return
    assert.isUndefined(read.extras.answerBox)
    assert.deepStrictEqual(read.results.map((result) => result.title), ["Organic"])
  })

  it("reads the related searches below the results and beside them, each once", () => {
    const read = reading({
      results: [{ title: "Organic", url: "https://example.org/" }],
      relatedSearches: ["night trains europe", "sleeper cabins"],
      relatedSearchesBeside: ["sleeper cabins", "rail passes"]
    })
    assert.strictEqual(read._tag, "Results")
    if (read._tag !== "Results") return
    assert.deepStrictEqual(read.extras.relatedSearches, ["night trains europe", "sleeper cabins", "rail passes"])
  })

  it("reads a page the engine reached by redirecting its first load as one that did not answer the query", () => {
    const parsed = Content.parseDocument(bingPage({ results: [{ title: "Shortened", url: "https://example.org/" }] }), {
      scripting: true
    })
    if (Result.isFailure(parsed)) throw new Error("A hand-written page always parses")
    const redirected = new URL("https://www.bing.com/search?q=the+query&rdr=1&rdrig=5D2F0A")
    assert.deepStrictEqual(bing.read(parsed.success, redirected), { _tag: "Unanswered" })
    // Another value of the parameter is no such redirect.
    assert.strictEqual(
      bing.read(parsed.success, new URL("https://www.bing.com/search?q=the+query&rdr=0"))._tag,
      "Results"
    )
  })

  it("tells a page that says it found nothing from a page it cannot read", () => {
    assert.deepStrictEqual(reading({ nothingFound: true }), {
      _tag: "NoResults",
      extras: { answerBox: undefined, peopleAlsoAsk: [], relatedSearches: [] }
    })
    // With what the page shows beside it.
    const related = reading({ nothingFound: true, relatedSearches: ["sleeper trains"] })
    assert.isTrue(related._tag === "NoResults" && related.extras.relatedSearches[0] === "sleeper trains")
    assert.deepStrictEqual(reading({}), { _tag: "Unrecognized" })
    // Only advertisements is no page of results either.
    assert.deepStrictEqual(reading({ ads: [{ title: "Ad", url: "https://example.net/" }] }), { _tag: "Unrecognized" })
  })

  it("unwraps its redirect link, and takes any other link as its own destination", () => {
    assert.strictEqual(bing.unwrap(wrapped("https://example.com/a?b=c"), pageUrl)?.href, "https://example.com/a?b=c")
    assert.strictEqual(bing.unwrap("https://example.org/direct", pageUrl)?.href, "https://example.org/direct")
    assert.strictEqual(bing.unwrap("/images/search?q=x", pageUrl)?.href, "https://www.bing.com/images/search?q=x")
    // A redirect link without its destination, or with one that is no URL, has none.
    assert.isUndefined(bing.unwrap("https://www.bing.com/ck/a?!&&p=1&ntb=1", pageUrl))
    assert.isUndefined(bing.unwrap("https://www.bing.com/ck/a?!&&p=1&u=b1aHR0cHM6Ly9leGFtcGxlLmNvbS8&ntb=1", pageUrl))
    assert.isUndefined(bing.unwrap("https://www.bing.com/ck/a?u=a1bm90IGEgdXJs", pageUrl))
    assert.isUndefined(bing.unwrap("http://[bad", pageUrl))
  })

  // A character of text a page may hold, as a code point: printable ASCII
  // but the space, one of the Basic Multilingual Plane past ASCII but the
  // surrogates, or one past that plane. The fuzzer takes each of the three
  // in about a third of its draws, so about two characters in three are
  // outside ASCII, and a text of two or more holds one nearly every time.
  const CodePoint = Schema.Union([
    Schema.Int.check(Schema.isBetween({ minimum: 0x21, maximum: 0x7e })),
    Schema.Int.check(Schema.isBetween({ minimum: 0xa0, maximum: 0xd7ff })),
    Schema.Int.check(Schema.isBetween({ minimum: 0x10000, maximum: 0x10ffff }))
  ])
  const Text = Schema.Array(CodePoint).check(Schema.isMaxLength(12))

  // A destination as a page can write it, its characters outside ASCII
  // written as they are, not escaped: the scheme, a port, a query and a
  // fragment each come in about half of the draws.
  const Destination = Schema.Struct({
    https: Schema.Boolean,
    host: Schema.Literals(["example.com", "www.example.org", "sub.example.net", "xn--bcher-kva.example", "127.0.0.1"]),
    port: Schema.UndefinedOr(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 }))),
    path: Text,
    query: Schema.UndefinedOr(Text),
    fragment: Schema.UndefinedOr(Text)
  })

  it.prop("unwraps any http or https destination wrapped in its redirect link to that destination", [Destination], ([
    parts
  ]) => {
    const written = `${parts.https ? "https" : "http"}://${parts.host}${
      parts.port === undefined ? "" : `:${parts.port}`
    }/${textOfCodePoints(parts.path)}${parts.query === undefined ? "" : `?${textOfCodePoints(parts.query)}`}${
      parts.fragment === undefined ? "" : `#${textOfCodePoints(parts.fragment)}`
    }`
    // The destination as the URL parser writes it, which the Searcher gives.
    assert.strictEqual(bing.unwrap(wrapped(written), pageUrl)?.href, new URL(written).href)
  })
})
