// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Result, Schema } from "effect"
import { CountryCode, SearchLanguage } from "xrio-contract"
import { type AnswerKind, answerKindOf } from "../src/search/Answers.ts"
import { bing } from "../src/search/Bing.ts"
import { type Answer, bingPage, type Page, type ShownResult, wrapped } from "./BingPages.ts"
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
 * `page`, written by hand, as the backend reads it for the page of a search
 * for night trains numbered `at`, the first by default, from the results
 * page's URL `url`, once a browser has built it, unless `served`, as the
 * server sent it, and held to a page as sent's checks when `judgedAsSent`.
 */
const readingOf = (
  page: Page,
  { judgedAsSent = false, page: at = 0, query = "night trains", served, url = pageUrl }: {
    readonly served: boolean
    readonly judgedAsSent?: boolean
    readonly url?: URL
    readonly query?: string
    readonly page?: number
  }
) => {
  const read = bing.read({ html: bingPage(page), url, scripting: !served, judgedAsSent, scripts: [] }, {
    query,
    page: at
  })
  if (Result.isFailure(read)) throw new Error("A hand-written page always parses")
  return read.success
}

/** `page` as the backend reads it once a browser has built it, from the results page's URL `url`. */
const reading = (page: Page, url = pageUrl) => readingOf(page, { served: false, url })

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

  describe("a page the engine reached by redirecting its first load", () => {
    const redirected = new URL("https://www.bing.com/search?q=night+trains&rdr=1&rdrig=5D2F0A")
    const degraded = { _tag: "Degraded", reason: "redirected" } as const

    it("reads a first page whose search box shows the query asked as results the Searcher must judge, whoever built it", () => {
      for (const served of [false, true]) {
        const read = readingOf({ ...onTopic(10), echo: "Night  Trains" }, { served, url: redirected })
        assert.strictEqual(read._tag, "Results")
        if (read._tag !== "Results") return
        assert.isTrue(read.redirected)
        assert.lengthOf(read.results, 10)
      }
    })

    it("reads a page without the mark as results the Searcher need not judge for it", () => {
      for (const url of [pageUrl, new URL("https://www.bing.com/search?q=night+trains&rdr=0")]) {
        const read = readingOf({ ...onTopic(10), echo: "night trains" }, { served: false, url })
        assert.strictEqual(read._tag, "Results")
        if (read._tag !== "Results") return
        assert.isUndefined(read.redirected)
      }
    })

    it("reads it as degraded when it is a later page, which can be the first page again", () => {
      const read = readingOf({ ...onTopic(10), echo: "night trains" }, { served: false, url: redirected, page: 1 })
      assert.deepStrictEqual(read, degraded)
    })

    it("reads it as degraded for a query that uses the engine's syntax, whose words its results are not judged by", () => {
      const read = readingOf({ ...onTopic(10), echo: "\"night trains\"" }, {
        served: false,
        url: redirected,
        query: "\"night trains\""
      })
      assert.deepStrictEqual(read, degraded)
    })

    it("reads it as degraded when its search box shows another query, or no query", () => {
      assert.deepStrictEqual(readingOf({ ...onTopic(10), echo: "night" }, { served: false, url: redirected }), degraded)
      assert.deepStrictEqual(readingOf(onTopic(10), { served: false, url: redirected }), degraded)
    })

    it("reads it as degraded when it shows no results, whatever it says", () => {
      for (const page of [{ nothingFound: true, echo: "night trains" }, { echo: "night trains" }]) {
        assert.deepStrictEqual(readingOf(page, { served: false, url: redirected }), degraded)
      }
    })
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

    it("reads so a page a browser built that is held to a page as sent's checks", () => {
      const kits = { ...onTopic(10), echo: "night trains model kits" }
      assert.strictEqual(readingOf(kits, { served: false, page: 1 })._tag, "Results")
      assert.deepStrictEqual(readingOf(kits, { served: false, page: 1, judgedAsSent: true }), {
        _tag: "Degraded",
        reason: "otherQuery"
      })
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

  describe("a page that shows results for a corrected spelling of the query", () => {
    const asked = "nigth trains"
    const correction = { to: "night trains", offered: asked }
    /** The query `page`'s reading gives as the one its results are for, as a browser built it unless `served`. */
    const correctedOf = (page: Page, served = false, query = asked) => {
      const read = readingOf({ ...onTopic(10), echo: query, ...page }, { query, served })
      return read._tag === "Results" ? read.correctedQuery : read._tag
    }

    it("gives the query its notice's link names, as the server sent it and as a browser built it", () => {
      assert.strictEqual(correctedOf({ correction }, true), "night trains")
      assert.strictEqual(correctedOf({ correction }), "night trains")
    })

    it("gives none without the notice, or where it does not offer the query asked alone", () => {
      assert.isUndefined(correctedOf({}))
      // A suggestion to try another spelling offers no search of the query asked: its results are not the other's.
      assert.isUndefined(correctedOf({ correction: { to: "night trains" } }))
      // A notice beside another query's results offers that query.
      assert.isUndefined(correctedOf({ correction: { to: "night trains", offered: "light trains" } }))
      // An offer outside the notice's list item is none of its own.
      assert.isUndefined(correctedOf({ correction: { ...correction, offeredApart: true } }))
      assert.isUndefined(correctedOf({ correction: { ...correction, offeredApart: true } }, true))
      // Nor does a page whose search box shows another query, built by a browser or not.
      assert.isUndefined(correctedOf({ echo: "light trains", correction }))
    })

    it("takes a mark off a whole word of the offer alone, so that a sign of the query asked counts", () => {
      const to = "notepad tutorial"
      assert.strictEqual(
        correctedOf({ correction: { to, offered: "notepad tutroial" } }, false, "notepad tutroial"),
        to
      )
      assert.isUndefined(correctedOf({ correction: { to, offered: "Notepad tutroial" } }, false, "Notepad++ tutroial"))
      assert.isUndefined(correctedOf({ correction: { to, offered: "C tutorilas" } }, false, "C++ tutorilas"))
    })

    it.prop(
      "reads the corrected query from its link, its white space made one, whatever it holds",
      [Schema.String],
      ([to]) => {
        let encoded = true
        try {
          encodeURIComponent(to)
        } catch {
          encoded = false
        }
        if (!encoded) return
        const written = to.replace(/\s+/g, " ").trim()
        assert.strictEqual(correctedOf({ correction: { to, offered: asked } }), written === "" ? undefined : written)
      }
    )

    it("reads a page that says it found nothing as it does without the notice", () => {
      const nothing = { nothingFound: true, echo: asked }
      assert.deepStrictEqual(
        readingOf({ ...nothing, correction }, { query: asked, served: false }),
        readingOf(nothing, { query: asked, served: false })
      )
    })

    it("still reads a page as the server sent it whose search box shows another query as degraded", () => {
      assert.deepStrictEqual(
        readingOf({ ...onTopic(10), echo: "night trains", correction }, { query: asked, served: true }),
        { _tag: "Degraded", reason: "otherQuery" }
      )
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

/** How the backend reads its first page without a browser. */
const withoutBrowser = (() => {
  if (bing.readsSentPage && bing.readsWithoutBrowser !== undefined) return bing.readsWithoutBrowser
  throw new Error("The Bing backend reads its first page without a browser")
})()

/** `html` as the backend reads it as the server sent it, for night trains. */
const readHtml = (html: string) =>
  bing.read({ html, url: pageUrl, scripting: false, judgedAsSent: false, scripts: [] }, {
    query: "night trains",
    page: 0
  })

/** `html` cut where its reading may stop, read as the server sent it, beside the whole of it read so. */
const cutAndWhole = (html: string) => {
  const end = withoutBrowser.readEnd(html)
  if (end === undefined) throw new Error("A hand-written page's results list ends")
  return { cut: readHtml(html.slice(0, end)), whole: readHtml(html) }
}

/** Text a page shows, any that a URL can carry, as a related search's link does: no half of a character. */
const Text = Schema.String.check(Schema.makeFilter((text: string) => text.isWellFormed()))

/** A result about night trains as the page shows it: its parts as given, the rest left out. */
const ShownTrain = Schema.Struct({
  title: Text,
  snippet: Schema.optionalKey(Text),
  date: Schema.optionalKey(Text),
  image: Schema.optionalKey(Schema.Boolean),
  sitelinks: Schema.optionalKey(Schema.Array(Text))
})

/** Hand-written pages of every part the backend reads, in the results list. */
const ShownPage = Schema.Struct({
  results: Schema.Array(ShownTrain),
  next: Schema.Boolean,
  nothingFound: Schema.Boolean,
  peopleAlsoAsk: Schema.optionalKey(Schema.Array(Text)),
  relatedSearches: Schema.optionalKey(Schema.Array(Text))
})

const pageOf = ({ results, ...rest }: typeof ShownPage.Type): Page => ({
  ...rest,
  results: results.map(({ sitelinks, ...result }, index): ShownResult => ({
    ...result,
    url: `https://example.com/lines/${index + 1}`,
    ...(sitelinks === undefined ? {} : {
      sitelinks: sitelinks.map((title, at) => ({ title, url: `https://example.com/lines/${index + 1}/${at}` }))
    })
  }))
})

/** A page URL's language, country and market settings, as the engine reads them. */
const settings = (
  url: URL | undefined
) => [url?.searchParams.get("setlang"), url?.searchParams.get("cc"), url?.searchParams.get("mkt")]

describe("The Bing backend's page read without a browser", () => {
  it("asks for the page a browser gets for each query whose page shows an answer box it reads, and for no other", () => {
    const kinds: ReadonlyArray<readonly [string, AnswerKind | undefined]> = [
      ["100 usd to eur", "currency"],
      ["$50 in euros", "currency"],
      ["250 yen in dollars", "currency"],
      ["usd to gbp", "currency"],
      ["euro exchange rate", "currency"],
      ["weather in paris", "weather"],
      ["london forecast", "weather"],
      ["temperature tokyo", "weather"],
      ["how tall is the eiffel tower", "facts"],
      ["how old is the moon", "facts"],
      ["how far is the moon", "facts"],
      ["how big is texas", "facts"],
      ["height of the eiffel tower", "facts"],
      ["population of canada", "facts"],
      ["age of the universe", "facts"],
      ["distance from paris to rome", "facts"],
      ["capital of australia", "facts"],
      ["5 feet in cm", "facts"],
      ["100 km to miles", "facts"],
      ["convert 30 celsius to fahrenheit", "facts"],
      ["time in tokyo", "facts"],
      ["what time is it in new york", "facts"],
      ["convert miles to km", "facts"],
      ["convert kg to lbs", "facts"],
      ["weather in tokyo tomorrow", "weather"],
      ["rome weather", "weather"],
      ["sleeper trains of the north", undefined],
      ["best pizza in new york", undefined],
      ["how to bake bread", undefined],
      ["night trains to vienna", undefined],
      ["iphone 16 review", undefined],
      ["10 best hikes in colorado", undefined],
      ["python list comprehension", undefined],
      // Converting something that is no unit, as a file, asks for no fact card.
      ["how to convert a jpg to png", undefined],
      ["convert word document to pdf", undefined],
      // The weather as a subject, compared, explained or over a span longer
      // than a forecast's days, asks for no reading of it.
      ["why does the weather change so fast", undefined],
      ["climate vs weather explained", undefined],
      ["monsoon season forecast for india", undefined],
      ["long range forecast for the summer", undefined],
      ["average temperature by year", undefined]
    ]
    assert.deepStrictEqual(
      kinds.map(([query]) => ({ query, kind: answerKindOf(query) })),
      kinds.map(([query, kind]) => ({ query, kind }))
    )
    assert.deepStrictEqual(
      kinds.map(([query]) => withoutBrowser.needsBrowser(query)),
      kinds.map(([, kind]) => kind !== undefined)
    )
  })

  it.prop(
    "reads a page cut just past its results list as it reads the whole page",
    [ShownPage],
    ([shown]) => {
      const { cut, whole } = cutAndWhole(bingPage(pageOf(shown)))
      assert.deepStrictEqual(cut, whole)
    }
  )

  it("reads a page cut past its results list as the whole, though a result holds a list of its own", () => {
    const html = bingPage(onTopic(10)).replace(
      "<li class=\"b_algo\">",
      "<li class=\"b_algo\"><ol><li>Book a berth</li><li>Board at night</li></ol>"
    )
    const { cut, whole } = cutAndWhole(html)
    assert.strictEqual(Result.isSuccess(whole) && whole.success._tag === "Results" && whole.success.results.length, 10)
    assert.deepStrictEqual(cut, whole)
  })

  it("leaves out of the page it cuts the related searches it shows beside its results", () => {
    const { cut, whole } = cutAndWhole(bingPage({ ...onTopic(10), relatedSearchesBeside: ["night ferries"] }))
    if (Result.isFailure(cut) || Result.isFailure(whole)) throw new Error("A hand-written page always parses")
    assert.strictEqual(whole.success._tag === "Results" && whole.success.extras.relatedSearches.length, 1)
    assert.deepStrictEqual(cut.success, {
      ...whole.success,
      ...(whole.success._tag === "Results" ? { extras: { ...whole.success.extras, relatedSearches: [] } } : {})
    })
  })

  it("writes the exit's country in the page's URL as the engine's setting, and no language the Search does not name", () => {
    const france = { country: Schema.decodeSync(CountryCode)("FR") }
    // As a browser's request carries none: with the exit's language, the engine sent this client a smaller page.
    assert.deepStrictEqual(settings(withoutBrowser.pageUrl({ query: "night trains", page: 0 }, france)), [
      null,
      "FR",
      null
    ])
    assert.deepStrictEqual(
      settings(
        withoutBrowser.pageUrl(
          { query: "night trains", page: 0, language: Schema.decodeSync(SearchLanguage)("en-GB") },
          france
        )
      ),
      ["en-GB", "FR", null]
    )
    // A country the Search names in the exit's place.
    assert.deepStrictEqual(
      settings(
        withoutBrowser.pageUrl(
          {
            query: "night trains",
            page: 0,
            country: Schema.decodeSync(CountryCode)("DE"),
            language: Schema.decodeSync(SearchLanguage)("en")
          },
          france
        )
      ),
      ["en", "DE", "en-DE"]
    )
    // An exit in no known country gives no setting at all: the page a browser's request asks for.
    assert.deepStrictEqual(
      settings(
        withoutBrowser.pageUrl({ query: "night trains", page: 0 }, { country: undefined })
      ),
      [null, null, null]
    )
    assert.strictEqual(
      withoutBrowser.pageUrl({ query: "night trains", page: 0 }, france)?.searchParams.get("q"),
      "night trains"
    )
    // No URL until a Session has shown the exit, so that no page is asked for in a country guessed.
    assert.isUndefined(withoutBrowser.pageUrl({ query: "night trains", page: 0 }, undefined))
  })

  it("reads no end in a page whose results list has not ended", () => {
    const html = bingPage(onTopic(10))
    const end = html.indexOf("</ol>", html.indexOf("id=\"b_results\""))
    assert.isUndefined(withoutBrowser.readEnd(html.slice(0, end)))
    assert.isUndefined(withoutBrowser.readEnd("<!doctype html><html><body><p>Verify you are human</p>"))
  })
})
