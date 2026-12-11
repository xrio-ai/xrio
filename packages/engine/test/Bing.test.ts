// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Result, Schema } from "effect"
import { CountryCode, SearchLanguage } from "xrio-contract"
import { bing } from "../src/search/Bing.ts"
import { type Answer, bingPage, type Page, wrapped } from "./BingPages.ts"
import { Destination, writtenDestination } from "./Destinations.ts"

const pageUrl = new URL("https://www.bing.com/search?q=the+query")

/** A page of `count` results about night trains, the query the tests search for unless they name another. */
const onTopic = (count: number) => ({
  results: Array.from({ length: count }, (_, index) => ({
    title: `Night trains of line ${index + 1}`,
    url: `https://example.com/lines/${index + 1}`
  }))
})

/**
 * `page`, written by hand, as the backend reads it for the first page of a
 * search for night trains, from the results page's URL `url`, once a
 * browser has built it, unless `served`, as the server sent it.
 */
const readingOf = (
  page: Page,
  { query = "night trains", served, url = pageUrl }: {
    readonly served: boolean
    readonly url?: URL
    readonly query?: string
  }
) => {
  const read = bing.read({ html: bingPage(page), url, scripting: !served, scripts: [] }, { query, page: 0 })
  if (Result.isFailure(read)) throw new Error("A hand-written page always parses")
  return read.success
}

/** `page` as the backend reads it once a browser has built it, from the results page's URL `url`. */
const reading = (page: Page, url = pageUrl) => readingOf(page, { served: false, url })

/** A results page URL's country, language and market. */
const params = (url: URL) => ["cc", "setlang", "mkt"].map((name) => url.searchParams.get(name))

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

  it("sends the exit's country and language, with no market, when the Search names no country", () => {
    const exit = { country: Schema.decodeSync(CountryCode)("FR"), language: Schema.decodeSync(SearchLanguage)("fr") }
    assert.deepStrictEqual(params(bing.pageUrl({ query: "q", page: 0, exit })), ["FR", "fr", null])
    // A language the Search names is sent in place of the exit's, with the exit's country.
    const named = Schema.decodeSync(SearchLanguage)("de")
    assert.deepStrictEqual(params(bing.pageUrl({ query: "q", page: 0, language: named, exit })), ["FR", "de", null])
    // A country the Search names is sent as without an exit, and no language it did not name.
    const country = Schema.decodeSync(CountryCode)("DE")
    assert.deepStrictEqual(params(bing.pageUrl({ query: "q", page: 0, country, exit })), ["DE", null, null])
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

  it("reads a page the engine reached by redirecting its first load as degraded, whoever built it", () => {
    const page = { results: [{ title: "Shortened", url: "https://example.org/" }] }
    const redirected = new URL("https://www.bing.com/search?q=the+query&rdr=1&rdrig=5D2F0A")
    assert.deepStrictEqual(reading(page, redirected), { _tag: "Degraded", reason: "redirected" })
    assert.deepStrictEqual(readingOf(onTopic(10), { served: true, url: redirected }), {
      _tag: "Degraded",
      reason: "redirected"
    })
    // Another value of the parameter is no such redirect.
    assert.strictEqual(reading(page, new URL("https://www.bing.com/search?q=the+query&rdr=0"))._tag, "Results")
  })

  describe("a page read as the server sent it", () => {
    it("reads a page of results about the query as results", () => {
      const read = readingOf(onTopic(10), { served: true })
      assert.strictEqual(read._tag, "Results")
    })

    it("reads a page whose search box shows another query as degraded, but not one that writes it otherwise", () => {
      assert.deepStrictEqual(readingOf({ ...onTopic(10), echo: "night" }, { served: true }), {
        _tag: "Degraded",
        reason: "otherQuery"
      })
      const read = readingOf({ ...onTopic(10), echo: "  Night   TRAINS " }, { served: true })
      assert.strictEqual(read._tag, "Results")
    })

    it("never compares the query a page shows with one that uses search syntax", () => {
      // The engine may write the query back in its own form, a connector in another case.
      for (const [query, echo] of [["rail OR bus", "rail or bus"], ["\"night trains\"", "night trains"]] as const) {
        assert.strictEqual(readingOf({ ...onTopic(10), echo }, { query, served: true })._tag, "Results", query)
      }
      // A plain query's page that shows another is still degraded.
      assert.deepStrictEqual(readingOf({ ...onTopic(10), echo: "rail or bus" }, { query: "rail bus", served: true }), {
        _tag: "Degraded",
        reason: "otherQuery"
      })
    })

    it("reads a page that says the search found nothing as such, and one it cannot read as unrecognized", () => {
      // Whether such a page may answer is the Searcher's to judge.
      assert.strictEqual(readingOf({ nothingFound: true }, { served: true })._tag, "NoResults")
      assert.deepStrictEqual(readingOf({}, { served: true }), { _tag: "Unrecognized" })
    })
  })

  it("reads a page a browser built as results whatever query its search box shows", () => {
    assert.strictEqual(readingOf({ ...onTopic(3), echo: "night" }, { served: false })._tag, "Results")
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

  it.prop("unwraps any http or https destination wrapped in its redirect link to that destination", [Destination], ([
    parts
  ]) => {
    const written = writtenDestination(parts)
    // The destination as the URL parser writes it, which the Searcher gives.
    assert.strictEqual(bing.unwrap(wrapped(written), pageUrl)?.href, new URL(written).href)
  })
})
