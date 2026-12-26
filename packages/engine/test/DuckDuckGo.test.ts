// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Result, Schema } from "effect"
import { CountryCode, SearchLanguage } from "xrio-contract"
import { duckDuckGo } from "../src/search/DuckDuckGo.ts"
import type { PageQuery } from "../src/search/SearchBackend.ts"
import { Destination, writtenDestination } from "./Destinations.ts"
import { duckDuckGoFormPage, duckDuckGoPage, type FormPage, type Page } from "./DuckDuckGoPages.ts"

const pageUrl = new URL("https://duckduckgo.com/?q=the+query&ia=web")

/**
 * `html`, a results page written by hand, as the backend reads it once a
 * browser has built it, at `url`, its actions' scripts having returned
 * `scripts`.
 */
const readingHtml = (html: string, url = pageUrl, scripts: ReadonlyArray<unknown> = []) => {
  const read = duckDuckGo.read({ html, url, scripting: true, judgedAsSent: false, scripts }, {
    query: "the query",
    page: 0
  })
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

  it("gives the query a built page's spelling notice names in its first link, when it offers the query asked", () => {
    const results = [{ title: "Night trains", url: "https://example.org/" }]
    const misspelled = new URL("https://duckduckgo.com/?q=nigth+trains&ia=web")
    const correctedOf = (page: Page) => {
      const read = duckDuckGo.read({
        html: duckDuckGoPage({ results, ...page }),
        url: misspelled,
        scripting: true,
        judgedAsSent: false,
        scripts: []
      }, {
        query: "nigth trains",
        page: 0
      })
      if (Result.isFailure(read)) return assert.fail("A hand-written page always parses")
      return read.success._tag === "Results" ? read.success.correctedQuery : read.success._tag
    }
    assert.strictEqual(correctedOf({ correction: { to: "night trains", offered: "nigth trains" } }), "night trains")
    assert.isUndefined(correctedOf({}))
    // No offer of the query asked, or an offer of another query: no correction of this one.
    assert.isUndefined(correctedOf({ correction: { to: "night trains" } }))
    assert.isUndefined(correctedOf({ correction: { to: "night trains", offered: "light trains" } }))
    // An offer outside the notice is none of its own.
    assert.isUndefined(correctedOf({ correction: { to: "night trains", offered: "nigth trains", offeredApart: true } }))
    // A search box that shows another query ties the notice to that one; one that shows the query asked, to this one.
    assert.isUndefined(
      correctedOf({ box: "nigth trians", correction: { to: "night trains", offered: "nigth trains" } })
    )
    assert.strictEqual(
      correctedOf({ box: "nigth trains", correction: { to: "night trains", offered: "nigth trains" } }),
      "night trains"
    )
    // A page that says it found nothing reads as it does without the notice, whichever query its heading names.
    for (const nothingFoundFor of ["nigth trains", "night trains"]) {
      assert.strictEqual(
        correctedOf({
          results: [],
          nothingFound: true,
          nothingFoundFor,
          correction: { to: "night trains", offered: "nigth trains" }
        }),
        correctedOf({ results: [], nothingFound: true, nothingFoundFor }),
        nothingFoundFor
      )
    }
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

/** How the backend reads its first page without a browser. */
const form = (() => {
  const reads = duckDuckGo.readsWithoutBrowser
  if (reads === undefined) throw new Error("The backend reads its first page without a browser")
  return reads
})()

/** The page without scripts' URL for `query`, from no exit known, as the Engine's own client asks for it. */
const formUrlFor = (query: PageQuery) => {
  const url = form.pageUrl(query, undefined)
  if (url === undefined) throw new Error("The page without scripts needs no exit")
  return url
}

const formPageUrl = formUrlFor({ query: "the query", page: 0 })

/** `page`, written by hand, as the backend reads its page without scripts for `query`, as the client got it. */
const readingForm = (page: FormPage, query = "the query") => {
  const read = duckDuckGo.read(
    { html: duckDuckGoFormPage(page), url: formPageUrl, scripting: false, judgedAsSent: false, scripts: [] },
    { query, page: 0 }
  )
  if (Result.isFailure(read)) throw new Error("A hand-written page always parses")
  return read.success
}

describe("The DuckDuckGo backend's page without scripts", () => {
  it("asks the form for the page with the parameters of the browser's page, whatever the exit", () => {
    const query: PageQuery = { query: "night trains", page: 0, language: Schema.decodeSync(SearchLanguage)("en-GB") }
    const url = formUrlFor(query)
    assert.strictEqual(url.origin + url.pathname, "https://html.duckduckgo.com/html/")
    assert.strictEqual(url.search, duckDuckGo.pageUrl(query).search)
    assert.deepStrictEqual(askedFor(url), ["uk-en", "en_GB"])
    // The region comes from the URL or the Exit IP, as on the browser's page, so the exit's settings change nothing.
    const exit = { country: Schema.decodeSync(CountryCode)("FR") }
    assert.strictEqual(form.pageUrl(query, exit)?.href, url.href)
  })

  it("holds ten results, and leaves a query asking for a currency's conversion to the browser's page", () => {
    assert.strictEqual(form.holds, 10)
    assert.isTrue(form.needsBrowser("100 usd to eur"))
    assert.isTrue(form.needsBrowser("dollar exchange rate"))
    // The browser's page shows no other answer box, so the page without scripts lacks none.
    assert.isFalse(form.needsBrowser("weather in paris"))
    assert.isFalse(form.needsBrowser("how tall is the eiffel tower"))
    assert.isFalse(form.needsBrowser("night trains"))
    // Read whole.
    assert.isUndefined(form.readEnd(duckDuckGoFormPage({ results: [{ title: "A", url: "https://example.com/" }] })))
  })

  it("reads each part of a result the page shows, the kind of its file left out of its title, and no next page", () => {
    const read = readingForm({
      results: [
        {
          title: "Night trains of Europe",
          url: "https://example.com/trains?from=paris",
          displayedUrl: "example.com/trains",
          snippet: "Every night train, by route."
        },
        { title: "A guide to sleepers", url: "https://example.org/guide.pdf", fileType: "PDF" }
      ]
    })
    assert.strictEqual(read._tag, "Results")
    if (read._tag !== "Results") return
    const [first, second] = read.results
    assert.deepStrictEqual(
      { ...first, link: duckDuckGo.unwrap(first.link, formPageUrl)?.href },
      {
        title: "Night trains of Europe",
        link: "https://example.com/trains?from=paris",
        displayedUrl: "example.com/trains",
        snippet: "Every night train, by route.",
        sitelinks: []
      }
    )
    assert.strictEqual(second?.title, "A guide to sleepers")
    assert.strictEqual(duckDuckGo.unwrap(second?.link ?? "", formPageUrl)?.href, "https://example.org/guide.pdf")
    assert.deepStrictEqual(read.extras, { peopleAlsoAsk: [], relatedSearches: [] })
    assert.isFalse(read.hasNextPage)
  })

  it("leaves advertisements out, which the form marks as such and not as web results", () => {
    const read = readingForm({
      ads: [{ title: "Compare night trains", url: "https://example.net/offer", snippet: "Book now." }],
      results: [{ title: "Night trains of Europe", url: "https://example.com/trains" }]
    })
    assert.strictEqual(read._tag, "Results")
    if (read._tag !== "Results") return
    assert.deepStrictEqual(read.results.map((result) => result.title), ["Night trains of Europe"])
  })

  it("reads a page whose search box shows another query as degraded, but for a query that uses search syntax", () => {
    const results = [{ title: "Day trains", url: "https://example.com/day" }]
    assert.deepStrictEqual(readingForm({ results, echo: "day trains" }, "night trains"), {
      _tag: "Degraded",
      reason: "otherQuery"
    })
    assert.strictEqual(readingForm({ results, echo: "Night  Trains" }, "night trains")._tag, "Results")
    assert.strictEqual(
      readingForm({ results, echo: "trains site:example.com" }, "trains site:example.com")._tag,
      "Results"
    )
    assert.strictEqual(readingForm({ results, echo: "trains" }, "trains -day")._tag, "Results")
  })

  it("tells a list without results, a search that found nothing, from a page without the list, which it cannot read", () => {
    assert.deepStrictEqual(readingForm({ results: [] }), {
      _tag: "NoResults",
      extras: { peopleAlsoAsk: [], relatedSearches: [] }
    })
    assert.deepStrictEqual(readingForm({ noList: true }), { _tag: "Unrecognized" })
  })

  it.prop("unwraps any http or https destination the form writes for a result to that destination", [Destination], ([
    parts
  ]) => {
    const written = writtenDestination(parts)
    const read = readingForm({ results: [{ title: "A result", url: written }] })
    assert.strictEqual(read._tag, "Results")
    if (read._tag !== "Results") return
    assert.strictEqual(duckDuckGo.unwrap(read.results[0].link, formPageUrl)?.href, new URL(written).href)
  })
})
