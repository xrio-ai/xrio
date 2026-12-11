// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Result, Schema } from "effect"
import { CountryCode, SearchLanguage } from "xrio-contract"
import { duckDuckGo } from "../src/search/DuckDuckGo.ts"
import type { PageQuery } from "../src/search/SearchBackend.ts"
import { Destination, writtenDestination } from "./Destinations.ts"
import { duckDuckGoLitePage, duckDuckGoPage, type LitePage, type Page } from "./DuckDuckGoPages.ts"

const pageUrl = new URL("https://duckduckgo.com/?q=the+query&ia=web")

/**
 * `html`, a results page written by hand, as the backend reads it once a
 * browser has built it, at `url`, its actions' scripts having returned
 * `scripts`.
 */
const readingHtml = (html: string, url = pageUrl, scripts: ReadonlyArray<unknown> = []) => {
  const read = duckDuckGo.read({ html, url, scripting: true, scripts }, { query: "the query", page: 0 })
  if (Result.isFailure(read)) throw new Error("A hand-written page always parses")
  return read.success
}

/** `page`, written by hand, as the backend reads it once a browser has built it. */
const reading = (page: Page) => readingHtml(duckDuckGoPage(page))

/** The results page's URL for "q", from the country and in the language given, each as the caller writes it. */
const urlFor = (country?: string, language?: string, fields: Partial<PageQuery> = {}) =>
  duckDuckGo.pageUrl({
    query: "q",
    page: 0,
    ...(country === undefined ? {} : { country: Schema.decodeSync(CountryCode)(country) }),
    ...(language === undefined ? {} : { language: Schema.decodeSync(SearchLanguage)(language) }),
    ...fields
  })

/** The actions the results page's Fetch runs for a Search that still wants `wanted` results. */
const actionsFor = (wanted: number) => duckDuckGo.pageActions?.(wanted) ?? []

/** The region (`kl`) and the page's language (`kad`) the results page's URL asks for. */
const askedFor = (url: URL) => [url.searchParams.get("kl"), url.searchParams.get("kad")]

describe("The DuckDuckGo backend", () => {
  it("builds the results page's URL for a query, whatever page is asked", () => {
    const url = urlFor(undefined, undefined, { query: "night trains & ferries" })
    assert.strictEqual(url.origin + url.pathname, "https://duckduckgo.com/")
    assert.strictEqual(url.searchParams.get("q"), "night trains & ferries")
    assert.deepStrictEqual(askedFor(url), [null, null])
    // One page shows every result, as many as its actions ask for.
    assert.strictEqual(urlFor(undefined, undefined, { page: 3 }).href, urlFor().href)
  })

  it("asks for a country's region, in the language asked for where the engine has the country in it", () => {
    assert.deepStrictEqual(askedFor(urlFor("DE")), ["de-de", null])
    assert.deepStrictEqual(askedFor(urlFor("CH", "fr")), ["ch-fr", "fr_CH"])
    assert.deepStrictEqual(askedFor(urlFor("US", "es")), ["us-es", "es_ES"])
    assert.deepStrictEqual(askedFor(urlFor("TW", "zh-TW")), ["tw-tzh", "zh_TW"])
    // Without a language, the one of the country's own name, where the engine has it, or else its first.
    assert.deepStrictEqual(askedFor(urlFor("ES")), ["es-es", null])
    assert.deepStrictEqual(askedFor(urlFor("CH")), ["ch-de", null])
    // A language the engine has no region of for the country takes the country's own.
    assert.deepStrictEqual(askedFor(urlFor("ES", "ca")), ["es-ca", "ca_ES"])
    assert.deepStrictEqual(askedFor(urlFor("JP", "en")), ["jp-jp", "en_AU"])
    // A language's region asks for that region's results when no country is asked.
    assert.deepStrictEqual(askedFor(urlFor(undefined, "pt-BR")), ["br-pt", "pt_BR"])
    assert.deepStrictEqual(askedFor(urlFor(undefined, "de-AT")), ["at-de", "de_DE"])
    assert.deepStrictEqual(askedFor(urlFor("FR", "pt-BR")), ["fr-fr", "pt_BR"])
    // But not one the engine has in another language only, which would ask for results in that one.
    assert.deepStrictEqual(askedFor(urlFor(undefined, "fr-US")), [null, "fr_FR"])
  })

  it("reads the engine's codes for countries and languages that are not the ISO codes, and no other's", () => {
    assert.strictEqual(urlFor("GB").searchParams.get("kl"), "uk-en")
    assert.strictEqual(urlFor("SA").searchParams.get("kl"), "xa-ar")
    assert.strictEqual(urlFor("SI").searchParams.get("kl"), "sl-sl")
    assert.strictEqual(urlFor("JP", "ja").searchParams.get("kl"), "jp-jp")
    assert.strictEqual(urlFor("KR", "ko").searchParams.get("kl"), "kr-kr")
    // An ISO code the engine writes for another country finds no region: Sierra Leone's, `SL`, is the engine's
    // Slovenia, and `UK`, the engine's United Kingdom, is no ISO country's; Ukraine's, `UA`, is its own.
    assert.isNull(urlFor("SL").searchParams.get("kl"))
    assert.strictEqual(urlFor("UA").searchParams.get("kl"), "ua-uk")
    assert.isNull(urlFor("UK").searchParams.get("kl"))
  })

  it("leaves a country the engine has no region for to the Session's Exit IP, wherever the Session left from", () => {
    assert.deepStrictEqual(askedFor(urlFor("EG")), [null, null])
    assert.deepStrictEqual(askedFor(urlFor("EG", "ar")), [null, "ar_SA"])
  })

  it("asks for the page in a language, of its region, of the country, or of its own name", () => {
    assert.deepStrictEqual(askedFor(urlFor("CA", "fr")), ["ca-fr", "fr_CA"])
    assert.deepStrictEqual(askedFor(urlFor(undefined, "de")), [null, "de_DE"])
    // A region the engine's page has no language for takes the language's own.
    assert.deepStrictEqual(askedFor(urlFor("AT", "de")), ["at-de", "de_DE"])
    // A language the engine writes alone, or by a code of its own.
    assert.deepStrictEqual(askedFor(urlFor(undefined, "ku")), [null, "ku"])
    assert.deepStrictEqual(askedFor(urlFor("TR", "ku")), ["tr-tr", "ku"])
    assert.deepStrictEqual(askedFor(urlFor(undefined, "no")), [null, "nb_NO"])
    assert.deepStrictEqual(askedFor(urlFor(undefined, "nn")), [null, "nn_NO"])
    assert.deepStrictEqual(askedFor(urlFor(undefined, "or")), [null, "od_IN"])
    // A language the engine's page is not written in is not asked for.
    assert.deepStrictEqual(askedFor(urlFor(undefined, "xh")), [null, null])
  })

  it("asks for as many results as wanted with one script, however few", () => {
    for (const wanted of [1, 10, 11, 50]) {
      const [action, ...others] = actionsFor(wanted)
      assert.strictEqual(others.length, 0)
      assert.isTrue(action?.type === "script" && action.code.includes(`while (kept() < ${wanted} &&`), String(wanted))
    }
  })

  it("reads each part of a result, and that no other page follows", () => {
    const read = reading({
      more: true,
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
    assert.isFalse(read.hasNextPage)
    assert.deepStrictEqual(read.results[0], {
      title: "Night trains of the north",
      link: "https://example.com/trains?line=7#times",
      displayedUrl: "https://example.com › trains",
      siteName: "Example Rail",
      date: "Mar 3, 2026",
      snippet: "Timetables for every line.",
      sitelinks: [{ title: "Fares", link: "https://example.com/fares" }]
    })
  })

  it("leaves a part the page does not show absent, and a snippet without a date whole", () => {
    const read = reading({
      results: [
        { title: "Bare", url: "https://example.org/" },
        { title: "Undated", url: "https://example.org/undated", snippet: "Only words." },
        { title: "Named", url: "https://example.org/named", siteName: "Example Rail" }
      ]
    })
    assert.strictEqual(read._tag, "Results")
    if (read._tag !== "Results") return
    assert.deepStrictEqual(read.results[0], {
      title: "Bare",
      link: "https://example.org/",
      displayedUrl: undefined,
      siteName: undefined,
      date: undefined,
      snippet: undefined,
      sitelinks: []
    })
    assert.deepInclude(read.results[1], { snippet: "Only words.", date: undefined })
    // A site's name without its displayed URL, which the page shows apart.
    assert.deepInclude(read.results[2], { siteName: "Example Rail", displayedUrl: undefined })
  })

  it("leaves advertisements, blocks of videos and a panel about the subject out, which are no organic results", () => {
    const read = reading({
      ads: [{ title: "Buy tickets", url: "https://example.net/ad" }],
      videos: [{ title: "A video", url: "https://example.net/video" }],
      about: "Night trains",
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

  it("reads the related searches, each once, and no questions people also ask, which the page never shows", () => {
    const read = reading({
      results: [{ title: "Organic", url: "https://example.org/" }],
      relatedSearches: ["night trains europe", "sleeper cabins", "night trains europe"]
    })
    assert.strictEqual(read._tag, "Results")
    if (read._tag !== "Results") return
    assert.deepStrictEqual(read.extras.relatedSearches, ["night trains europe", "sleeper cabins"])
    assert.deepStrictEqual(read.extras.peopleAlsoAsk, [])
  })

  it("reads a currency's conversion as the answer, and leaves out what the engine's assistant writes", () => {
    const organic = [{ title: "Organic", url: "https://example.org/" }]
    const converted = reading({
      results: organic,
      conversion: { from: ["10", "USD — US dollar"], to: ["9.18", "EUR — euro"] }
    })
    assert.isTrue(converted._tag === "Results" && converted.extras.answerBox === "10 USD = 9.18 EUR")
    const assisted = reading({ results: organic, assistant: "Generated words about the query." })
    assert.isTrue(assisted._tag === "Results" && assisted.extras.answerBox === undefined)
  })

  it("tells a page that says it found nothing from a page it cannot read", () => {
    assert.deepStrictEqual(reading({ nothingFound: true }), {
      _tag: "NoResults",
      extras: { answerBox: undefined, peopleAlsoAsk: [], relatedSearches: [] }
    })
    // With what the page shows beside it.
    const related = reading({ nothingFound: true, relatedSearches: ["sleeper trains"] })
    assert.isTrue(related._tag === "NoResults" && related.extras.relatedSearches[0] === "sleeper trains")
    // With advertisements beside it.
    assert.strictEqual(
      reading({ nothingFound: true, ads: [{ title: "Ad", url: "https://example.net/" }] })._tag,
      "NoResults"
    )
    // Nor is a page that says so but shows another block, as after the engine renamed its organic ones.
    assert.deepStrictEqual(reading({ nothingFound: true, about: "Night trains" }), { _tag: "Unrecognized" })
    // Nor is a page whose results the engine marks otherwise: a result's block without its layout's mark, every
    // block's mark renamed, or the mark moved off the block, each still showing a result's title link.
    const organic = duckDuckGoPage({ results: [{ title: "Organic", url: "https://example.org/" }] })
    for (
      const changed of [
        organic.replace(" data-layout=\"organic\"", ""),
        organic.replaceAll("data-layout=", "data-block="),
        organic.replace("<li data-layout=\"organic\"><article", "<li><article data-layout=\"organic\""),
        organic.replaceAll("data-layout=", "data-block=").replaceAll("data-testid=", "data-mark=")
      ]
    ) {
      assert.notStrictEqual(changed, organic)
      assert.deepStrictEqual(readingHtml(changed), { _tag: "Unrecognized" })
    }
    // Nor is a page whose heading names another query than the page's own.
    const nothing = duckDuckGoPage({ nothingFound: true })
    assert.strictEqual(readingHtml(nothing, new URL("https://duckduckgo.com/?q=another+query"))._tag, "Unrecognized")
    assert.strictEqual(readingHtml(nothing, new URL("https://duckduckgo.com/?q=%22the%20query%22"))._tag, "NoResults")
    // Nor is a page whose result's title bolds the query, as the engine bolds a query's words in a title, once the
    // result's marks are renamed and the main column kept: a title is a heading within a result, holding its link;
    // or without the result's element; or without the link; or within the link, the result's element gone.
    const titleLink = "<a href=\"https://example.org/\" data-mark=\"result-title-a\">"
    const bolded = duckDuckGoPage({ results: [{ title: "Title", url: "https://example.org/" }] })
      .replace("<span>Title</span>", "<span><b>the query</b> article</span>")
      .replaceAll("data-layout=", "data-block=")
      .replace("data-testid=\"result\"", "data-mark=\"result\"")
      .replace("data-testid=\"result-title-a\"", "data-mark=\"result-title-a\"")
    const withoutResult = bolded.replace(/<article [^>]*>/, "<div>").replace("</article>", "</div>")
    const titled = [
      bolded,
      withoutResult,
      bolded.replace(titleLink, "").replace("</a></h2>", "</h2>"),
      withoutResult.replace(`<h2>${titleLink}`, `${titleLink}<h2>`).replace("</a></h2>", "</h2></a>")
    ]
    // Each a page of its own, its title bolding the query, with no mark the reader reads left on its result.
    assert.include(bolded, "<b>the query</b> article")
    assert.strictEqual(new Set(titled).size, titled.length)
    for (const changed of titled) {
      assert.notMatch(changed, /data-layout=|data-testid="result/)
      assert.deepStrictEqual(readingHtml(changed), { _tag: "Unrecognized" })
    }
    // An empty column, one with advertisements alone, and a page without the column are no such page.
    assert.deepStrictEqual(reading({}), { _tag: "Unrecognized" })
    assert.deepStrictEqual(reading({ ads: [{ title: "Ad", url: "https://example.net/" }] }), { _tag: "Unrecognized" })
    assert.deepStrictEqual(reading({ noColumn: true, results: [{ title: "Organic", url: "https://example.org/" }] }), {
      _tag: "Unrecognized"
    })
  })

  it("reads a page that stopped showing more results, showed fewer or led nowhere when its actions pressed for more as one it cannot read", () => {
    const page = duckDuckGoPage({ more: true, results: [{ title: "Organic", url: "https://example.org/" }] })
    const reasonFor = (stopped: string) => readingHtml(page, pageUrl, [{ kept: 1, stopped }])
    assert.deepStrictEqual(reasonFor("stalled"), {
      _tag: "Unrecognized",
      reason: "it showed no more results within 20 seconds of its button being pressed"
    })
    assert.deepStrictEqual(reasonFor("fewer"), {
      _tag: "Unrecognized",
      reason: "it showed fewer results after its button was pressed"
    })
    assert.deepStrictEqual(reasonFor("nowhere"), {
      _tag: "Unrecognized",
      reason: "it showed fewer links, and fewer than 10, after its button was pressed"
    })
    // A reason the reader does not know is still no page of results.
    assert.deepStrictEqual(reasonFor("another"), {
      _tag: "Unrecognized",
      reason: "its actions stopped before it showed the results wanted"
    })
    // A script that had what the Search asked for, or whose page ran out of results, gives no reason.
    assert.strictEqual(readingHtml(page, pageUrl, [{ kept: 1 }])._tag, "Results")
  })

  it("writes into its script each reason for stopping that its reader knows", () => {
    const [action] = actionsFor(20)
    const code = action?.type === "script" ? action.code : ""
    for (const reason of ["stalled", "fewer", "nowhere"]) {
      assert.include(code, `stopped = "${reason}"`)
      const read = readingHtml(duckDuckGoPage({}), pageUrl, [{ kept: 0, stopped: reason }])
      assert.isTrue(
        read._tag === "Unrecognized" && read.reason !== "its actions stopped before it showed the results wanted"
      )
    }
    assert.strictEqual(code.match(/stopped = /g)?.length, 3)
  })

  it("unwraps its redirect link, and takes any other link as its own destination", () => {
    const wrapped = "//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa%3Fb%3Dc&rut=2f40"
    assert.strictEqual(duckDuckGo.unwrap(wrapped, pageUrl)?.href, "https://example.com/a?b=c")
    assert.strictEqual(duckDuckGo.unwrap("https://example.org/direct", pageUrl)?.href, "https://example.org/direct")
    assert.strictEqual(duckDuckGo.unwrap("/?q=more", pageUrl)?.href, "https://duckduckgo.com/?q=more")
    // A redirect link without its destination, or with one that is no URL, has none.
    assert.isUndefined(duckDuckGo.unwrap("https://duckduckgo.com/l/?rut=2f40", pageUrl))
    assert.isUndefined(duckDuckGo.unwrap("https://duckduckgo.com/l/?uddg=not%20a%20url", pageUrl))
    assert.isUndefined(duckDuckGo.unwrap("http://[bad", pageUrl))
  })

  it.prop("unwraps any http or https destination wrapped in its redirect link to that destination", [Destination], ([
    parts
  ]) => {
    const written = writtenDestination(parts)
    // The engine percent-encodes the destination whole into its `uddg` parameter.
    const wrapped = `//duckduckgo.com/l/?uddg=${encodeURIComponent(written)}&rut=2f40`
    // The destination as the URL parser writes it, which the Searcher gives.
    assert.strictEqual(duckDuckGo.unwrap(wrapped, pageUrl)?.href, new URL(written).href)
  })
})

const litePageUrl = new URL("https://lite.duckduckgo.com/lite/?q=the+query&kl=us-en")

/** The page without scripts, written by hand, as the backend reads it as the server sent it, for `query`. */
const readingLite = (page: LitePage, query = "the query") => {
  if (!duckDuckGo.readsSentPage) throw new Error("The backend reads its page without scripts as the server sent it")
  const read = duckDuckGo.readSentPage({
    html: duckDuckGoLitePage(page),
    url: litePageUrl,
    scripting: false,
    scripts: []
  }, {
    query,
    page: 0
  })
  if (Result.isFailure(read)) throw new Error("A hand-written page always parses")
  return read.success
}

/** The URL of the page without scripts for "q", from the country and in the language given, if it has one. */
const liteUrlFor = (country?: string, language?: string) => {
  if (!duckDuckGo.readsSentPage) throw new Error("The backend reads its page without scripts as the server sent it")
  return duckDuckGo.sentPageUrl({
    query: "q",
    page: 0,
    ...(country === undefined ? {} : { country: Schema.decodeSync(CountryCode)(country) }),
    ...(language === undefined ? {} : { language: Schema.decodeSync(SearchLanguage)(language) })
  })
}

/** A row a page without scripts shows, drawn: an advertisement or a result, with or without each of its parts. */
const LiteRow = Schema.Struct({ sponsored: Schema.Boolean, snippet: Schema.Boolean, displayedUrl: Schema.Boolean })

describe("The DuckDuckGo backend's page without scripts", () => {
  it("holds ten results as the server sends it", () => {
    assert.isTrue(duckDuckGo.readsSentPage && duckDuckGo.sentPageHolds === 10)
  })

  it("asks for the region the page with scripts asks for, and for no page at all when that asks for none", () => {
    const url = liteUrlFor("US")
    assert.strictEqual(`${url?.origin}${url?.pathname}`, "https://lite.duckduckgo.com/lite/")
    assert.strictEqual(url?.searchParams.get("q"), "q")
    for (const [country, language] of [["US", undefined], ["CH", "fr"], [undefined, "pt-BR"], ["GB", "en"]] as const) {
      const region = urlFor(country, language).searchParams.get("kl")
      assert.isNotNull(region)
      assert.deepStrictEqual(askedFor(liteUrlFor(country, language) ?? assert.fail("no page")), [region, null])
    }
    // Without a region the page with scripts takes the Session's Exit IP's, which this page would not.
    assert.isUndefined(liteUrlFor())
    assert.isUndefined(liteUrlFor(undefined, "fr-US"))
    assert.isUndefined(liteUrlFor("SL"))
  })

  it("asks for no page for a query that holds a bang, which the engine answers by sending the client elsewhere", () => {
    if (!duckDuckGo.readsSentPage) throw new Error("The backend reads its page without scripts as the server sent it")
    const urlOf = (query: string) =>
      duckDuckGo.sentPageUrl({ query, page: 0, country: Schema.decodeSync(CountryCode)("US") })
    for (
      const query of [
        "!w night trains",
        "night trains !w",
        "! night trains",
        "night trains\u3000!w",
        "night trains ！w"
      ]
    ) {
      assert.isUndefined(urlOf(query), query)
    }
    // A `!` within or after a word is no bang.
    for (const query of ["night trains!", "night!trains", "yahoo! mail"]) assert.isDefined(urlOf(query), query)
  })

  it("reads each part of a result it shows, leaving advertisements out, and that no other page follows", () => {
    const shown = [
      {
        title: "Night trains",
        url: "https://example.com/a?b=c",
        snippet: "About night trains.",
        displayedUrl: "example.com/a"
      },
      { title: "Ferries", url: "https://example.org/", snippet: "About ferries." },
      { title: "Bare", url: "https://example.net/bare" }
    ]
    const read = readingLite({
      results: shown,
      ads: [{ title: "Buy tickets", url: "https://example.com/ad", snippet: "An ad." }]
    })
    assert.deepStrictEqual(read, {
      _tag: "Results",
      results: [
        {
          title: "Night trains",
          link: "//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa%3Fb%3Dc&rut=2f40",
          displayedUrl: "example.com/a",
          snippet: "About night trains.",
          sitelinks: []
        },
        {
          title: "Ferries",
          link: "//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2F&rut=2f40",
          displayedUrl: undefined,
          snippet: "About ferries.",
          sitelinks: []
        },
        {
          title: "Bare",
          link: "//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.net%2Fbare&rut=2f40",
          displayedUrl: undefined,
          snippet: undefined,
          sitelinks: []
        }
      ],
      extras: { peopleAlsoAsk: [], relatedSearches: [] },
      hasNextPage: false
    })
    // Its links lead where they say, through the engine's redirect link, resolved against the page's own URL.
    const [first] = read._tag === "Results" ? read.results : []
    assert.strictEqual(duckDuckGo.unwrap(first?.link ?? "", litePageUrl)?.href, "https://example.com/a?b=c")
  })

  it("tells a page that says it found nothing for the query from one it cannot read", () => {
    assert.deepStrictEqual(readingLite({ nothingFoundFor: "the query" }), {
      _tag: "NoResults",
      extras: { peopleAlsoAsk: [], relatedSearches: [] }
    })
    // One that names another query, shows advertisements alone, or nothing at all, it cannot read.
    assert.deepStrictEqual(readingLite({ nothingFoundFor: "another query" }), { _tag: "Unrecognized" })
    assert.deepStrictEqual(readingLite({ ads: [{ title: "Buy tickets", url: "https://example.com/ad" }] }), {
      _tag: "Unrecognized"
    })
    assert.deepStrictEqual(readingLite({}), { _tag: "Unrecognized" })
  })

  it.prop(
    "reads every organic row in order, each with its own snippet and displayed URL, whatever rows it shows",
    [Schema.Array(LiteRow).check(Schema.isMaxLength(12))],
    ([drawn]) => {
      const rows = drawn.map(({ displayedUrl, snippet, sponsored }, index) => ({
        sponsored,
        result: {
          title: `Result ${index}`,
          url: `https://example.com/${index}?from=${sponsored ? "ad" : "search"}`,
          ...(snippet ? { snippet: `About result ${index}.` } : {}),
          ...(displayedUrl ? { displayedUrl: `example.com/${index}` } : {})
        }
      }))
      const organic = rows.filter((row) => !row.sponsored).map((row) => row.result)
      const read = readingLite({ rows })
      if (organic.length === 0) {
        assert.deepStrictEqual(read, { _tag: "Unrecognized" })
        return
      }
      assert.strictEqual(read._tag, "Results")
      const results = read._tag === "Results" ? read.results : []
      assert.deepStrictEqual(
        results.map((result) => ({
          title: result.title,
          url: duckDuckGo.unwrap(result.link, litePageUrl)?.href,
          snippet: result.snippet,
          displayedUrl: result.displayedUrl
        })),
        organic.map((result) => ({
          title: result.title,
          url: result.url,
          snippet: result.snippet,
          displayedUrl: result.displayedUrl
        }))
      )
    }
  )

  it("reads a page whose search box shows another query as degraded, but for a query that uses search syntax", () => {
    const shown = [{ title: "Lanterns", url: "https://example.com/lanterns" }]
    assert.deepStrictEqual(readingLite({ results: shown, echoed: "lanterns" }), {
      _tag: "Degraded",
      reason: "otherQuery"
    })
    assert.deepStrictEqual(readingLite({ nothingFoundFor: "the query", echoed: "lanterns" }), {
      _tag: "Degraded",
      reason: "otherQuery"
    })
    // The query as the box writes it back, its case and spaces aside, is the same query.
    assert.strictEqual(readingLite({ results: shown, echoed: "The  Query" })._tag, "Results")
    // A query that uses search syntax the engine may write back in its own form.
    const syntax = "\"the query\" -lanterns"
    assert.strictEqual(readingLite({ results: shown, echoed: "the query" }, syntax)._tag, "Results")
  })
})
