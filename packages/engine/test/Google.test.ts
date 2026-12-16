// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Content } from "@xrio-ai/content"
import { Effect, Result, Schema } from "effect"
import { CountryCode, SearchLanguage } from "xrio-contract"
import { google } from "../src/search/Google.ts"
import { judge } from "../src/Verdict.ts"
import type { ShownResult } from "./BingPages.ts"
import { Destination, writtenDestination } from "./Destinations.ts"
import {
  type Answer,
  cookieQuestionPage,
  googlePage,
  type Page,
  tokenRedirect,
  tokenRedirectUrl,
  unusualTrafficPage
} from "./GooglePages.ts"

const pageUrl = new URL("https://www.google.com/search?q=the+query")

/** `page`, written by hand, as the backend reads it once a browser has built it at `url`. */
const reading = (page: Page | string, url = pageUrl) => {
  const html = typeof page === "string" ? page : googlePage(page)
  const read = google.read({ html, url, scripting: true, scripts: [] }, { query: "night trains", page: 0 })
  if (Result.isFailure(read)) throw new Error("A hand-written page always parses")
  return read.success
}

/** `count` results about night trains. */
const onTopic = (count: number): ReadonlyArray<ShownResult> =>
  Array.from({ length: count }, (_, index) => ({
    title: `Night trains of line ${index + 1}`,
    url: `https://example.com/lines/${index + 1}`
  }))

describe("The Google backend", () => {
  it("builds the results page's URL for a query, a page, a country and a language", () => {
    const first = google.pageUrl({ query: "night trains & ferries", page: 0 })
    assert.strictEqual(first.origin + first.pathname, "https://www.google.com/search")
    assert.strictEqual(first.searchParams.get("q"), "night trains & ferries")
    assert.deepStrictEqual([...first.searchParams.keys()], ["q"])
    const third = google.pageUrl({
      query: "q",
      page: 2,
      country: Schema.decodeSync(CountryCode)("DE"),
      language: Schema.decodeSync(SearchLanguage)("de")
    })
    assert.strictEqual(third.searchParams.get("start"), "20")
    assert.strictEqual(third.searchParams.get("gl"), "DE")
    assert.strictEqual(third.searchParams.get("hl"), "de")
    const second = google.pageUrl({ query: "q", page: 1, language: Schema.decodeSync(SearchLanguage)("pt-BR") })
    assert.strictEqual(second.searchParams.get("start"), "10")
    assert.strictEqual(second.searchParams.get("hl"), "pt-BR")
    assert.isNull(second.searchParams.get("gl"))
  })

  it("reads each part of a result, its link the engine's redirect as the page wrote it, and whether a next page follows", () => {
    const read = reading({
      next: true,
      results: [{
        title: "Night trains of the north",
        url: "https://example.com/trains",
        siteName: "Example Rail",
        displayedUrl: "https://example.com › trains",
        snippet: "Timetables for every line.",
        date: "Mar 3, 2026",
        sitelinks: [{ title: "Fares", url: "https://example.com/fares" }, {
          title: "Stations",
          url: "https://example.com/stations"
        }]
      }]
    })
    assert.strictEqual(read._tag, "Results")
    if (read._tag !== "Results") return
    assert.isTrue(read.hasNextPage)
    assert.deepStrictEqual(read.results[0], {
      title: "Night trains of the north",
      link: tokenRedirect("https://example.com/trains"),
      siteName: "Example Rail",
      displayedUrl: "https://example.com › trains",
      snippet: "Timetables for every line.",
      date: "Mar 3, 2026",
      sitelinks: [
        { title: "Fares", link: tokenRedirect("https://example.com/fares") },
        { title: "Stations", link: tokenRedirect("https://example.com/stations") }
      ]
    })
  })

  it("leaves a part the page does not show absent, and reads the last page as last", () => {
    const read = reading({ results: [{ title: "Bare", url: "https://example.org/", direct: true }] })
    assert.strictEqual(read._tag, "Results")
    if (read._tag !== "Results") return
    assert.isFalse(read.hasNextPage)
    assert.deepStrictEqual(read.results[0], {
      title: "Bare",
      link: "https://example.org/",
      displayedUrl: undefined,
      siteName: undefined,
      snippet: undefined,
      date: undefined,
      sitelinks: []
    })
  })

  it("reads a second page as it reads the first, each result once, in the page's order", () => {
    const read = reading({ results: onTopic(10), next: true }, new URL("https://www.google.com/search?q=q&start=10"))
    assert.strictEqual(read._tag, "Results")
    if (read._tag !== "Results") return
    assert.deepStrictEqual(read.results.map((result) => result.title), onTopic(10).map((result) => result.title))
    assert.isTrue(read.hasNextPage)
  })

  it("leaves advertisements out, which are above the results' column, and a link to the page translated, which is no sitelink", () => {
    const read = reading({ ads: [{ title: "Buy tickets", url: "https://example.net/ad" }], results: onTopic(3) })
    assert.strictEqual(read._tag, "Results")
    if (read._tag !== "Results") return
    assert.deepStrictEqual(read.results.map((result) => result.title), onTopic(3).map((result) => result.title))
    for (const result of read.results) assert.deepStrictEqual(result.sitelinks, [])
  })

  it("reads the questions people also ask and the related searches, each once", () => {
    const read = reading({
      results: onTopic(3),
      peopleAlsoAsk: ["Do night trains have showers?", "How early should I board?", "Do night trains have showers?"],
      relatedSearches: ["night trains europe", "sleeper cabins", "sleeper cabins"]
    })
    assert.strictEqual(read._tag, "Results")
    if (read._tag !== "Results") return
    assert.deepStrictEqual(read.extras.peopleAlsoAsk, ["Do night trains have showers?", "How early should I board?"])
    assert.deepStrictEqual(read.extras.relatedSearches, ["night trains europe", "sleeper cabins"])
    assert.strictEqual(read.results.length, 3)
  })

  it("reads the answer above the results: a conversion, the weather in the unit it shows, a calculation, a few words or a passage", () => {
    const answerOf = (answer: Answer) => {
      const read = reading({ results: onTopic(1), answer })
      return read._tag === "Results" ? read.extras.answerBox : read._tag
    }
    assert.strictEqual(
      answerOf({ kind: "currency", fromAmount: "10", fromName: "US Dollar", toAmount: "9.18", toName: "Euro" }),
      "10 US Dollar = 9.18 Euro"
    )
    assert.strictEqual(
      answerOf({
        kind: "weather",
        conditions: "Cloudy",
        shown: { value: "7", unit: "°C" },
        hidden: { value: "44", unit: "°F" }
      }),
      "Cloudy 7°C"
    )
    // In Fahrenheit, its label after the empty part between the two, which is not the unit.
    assert.strictEqual(
      answerOf({
        kind: "weather",
        conditions: "Cloudy",
        shown: { value: "44", unit: "°F" },
        hidden: { value: "7", unit: "°C" }
      }),
      "Cloudy 44°F"
    )
    assert.strictEqual(answerOf({ kind: "calculator", expression: "2 + 2", result: "4" }), "4")
    assert.strictEqual(answerOf({ kind: "short", text: "330 m" }), "330 m")
    assert.strictEqual(
      answerOf({ kind: "passage", text: "The tower is 330 metres tall, about the height of an 81-storey building." }),
      "The tower is 330 metres tall, about the height of an 81-storey building."
    )
    const plain = reading({ results: onTopic(1) })
    assert.isTrue(plain._tag === "Results" && plain.extras.answerBox === undefined)
  })

  it("leaves out the overview the engine's assistant writes, which is no answer of the engine's nor a question", () => {
    const read = reading({
      results: onTopic(1),
      answer: { kind: "assistant", text: "Generated words about the query." }
    })
    assert.strictEqual(read._tag, "Results")
    if (read._tag !== "Results") return
    assert.isUndefined(read.extras.answerBox)
    assert.deepStrictEqual(read.extras.peopleAlsoAsk, [])
  })

  it("tells a page that says it found nothing from a page it cannot read", () => {
    assert.deepStrictEqual(reading({ nothingFound: true }), {
      _tag: "NoResults",
      extras: { answerBox: undefined, peopleAlsoAsk: [], relatedSearches: [] }
    })
    const related = reading({ nothingFound: true, relatedSearches: ["sleeper trains"] })
    assert.isTrue(related._tag === "NoResults" && related.extras.relatedSearches[0] === "sleeper trains")
    assert.deepStrictEqual(reading({}), { _tag: "Unrecognized" })
    // Only advertisements is no page of results either.
    assert.deepStrictEqual(reading({ ads: [{ title: "Ad", url: "https://example.net/" }] }), { _tag: "Unrecognized" })
  })

  describe("the engine's question about cookies", () => {
    it("reads the results beneath it when it is laid over the results page", () => {
      const read = reading({ results: onTopic(4), cookieQuestion: true })
      assert.strictEqual(read._tag, "Results")
      assert.strictEqual(read._tag === "Results" ? read.results.length : 0, 4)
    })

    it("reads its own page, which holds no results, as one it cannot read, naming it", () => {
      const read = reading(
        cookieQuestionPage,
        new URL("https://consent.google.com/ml?continue=https://www.google.com/search?q%3Dthe%2Bquery&gl=DE&hl=de")
      )
      assert.strictEqual(read._tag, "Unrecognized")
      assert.match(read._tag === "Unrecognized" ? read.reason ?? "" : "", /Google's page that asks about cookies/)
    })
  })

  it.effect("ends at the page for unusual traffic as a block, whatever its status, so that the Search ends Blocked", () =>
    Effect.gen(function*() {
      const content = yield* Content.Content
      const { signals } = yield* Effect.scoped(
        content.inspect({ html: unusualTrafficPage, url: "https://www.google.com/sorry/index" }, { mode: "http" })
      )
      for (const status of [429, 200]) {
        const verdict = judge({
          _tag: "Loaded",
          url: "https://www.google.com/sorry/index?continue=https://www.google.com/search",
          askedFor: pageUrl.href,
          status,
          signals,
          refreshHeaderAfter: undefined,
          asksForAuthentication: false
        })
        assert.include(["blocked", "captcha", "challenge"], verdict, String(status))
      }
    }).pipe(Effect.provide(Content.layer)))

  describe("its links", () => {
    it("gives its redirect that holds no destination as it is, marked as its own redirect", () => {
      const url = google.unwrap(tokenRedirect("https://example.com/a"), pageUrl)
      assert.strictEqual(url?.href, tokenRedirectUrl("https://example.com/a"))
      assert.isTrue(url !== undefined && google.redirects?.(url))
      // On a country's domain too.
      const local = google.unwrap("https://www.google.fr/goto?url=abc&gsessionid=d", pageUrl)
      assert.isTrue(local !== undefined && google.redirects?.(local))
    })

    it("unwraps its redirect that holds a destination, and takes any other link as its own destination", () => {
      const held = google.unwrap("/url?q=https://example.com/a%3Fb%3Dc&sa=U&ved=2ah", pageUrl)
      assert.strictEqual(held?.href, "https://example.com/a?b=c")
      assert.isFalse(held !== undefined && google.redirects?.(held))
      assert.strictEqual(google.unwrap("/url?sa=t&url=https://example.org/x", pageUrl)?.href, "https://example.org/x")
      assert.strictEqual(google.unwrap("https://example.org/direct", pageUrl)?.href, "https://example.org/direct")
      // A link to the engine's own page is its own destination, and no redirect.
      const own = google.unwrap("/search?q=sleeper+trains", pageUrl)
      assert.strictEqual(own?.href, "https://www.google.com/search?q=sleeper+trains")
      assert.isFalse(own !== undefined && google.redirects?.(own))
      // A redirect that holds a token in place of its destination, or none, has none.
      assert.isUndefined(google.unwrap("/url?sa=t&url=CAESaQHEIkXX&ved=2ah", pageUrl))
      assert.isUndefined(google.unwrap("/url?sa=t", pageUrl))
      assert.isUndefined(google.unwrap("http://[bad", pageUrl))
      // A host that only contains the engine's name is another site's.
      const other = google.unwrap("https://notgoogle.com/goto?url=a", pageUrl)
      assert.isFalse(other !== undefined && google.redirects?.(other))
    })

    it.prop("unwraps any http or https destination its redirect holds to that destination", [Destination], ([
      parts
    ]) => {
      const written = writtenDestination(parts)
      const link = `/url?q=${encodeURIComponent(written)}&sa=U`
      assert.strictEqual(google.unwrap(link, pageUrl)?.href, new URL(written).href)
    })
  })
})
