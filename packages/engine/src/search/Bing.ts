// SPDX-License-Identifier: AGPL-3.0-only
import { Result } from "effect"
import { Base64Url } from "effect/encoding"
import { linkOf, readHtmlWith, textOf, textsOf } from "./Reading.ts"
import type { ExitSettings, FetchedPage, PageQuery, PageReading, PageResult, SearchBackend } from "./SearchBackend.ts"
import { sameQuery, usesSyntax } from "./Topic.ts"

/** How many results the engine's results page holds, which its paging counts in. */
const resultsPerPage = 10

/** Where the engine's results page is. */
const searchUrl = "https://www.bing.com/search"

/**
 * The results page for `query`: its `first` parameter counts the results
 * before the page, from 1. A country is sent as `cc` and a language as
 * `setlang`, and with both, the market they make (`mkt`), of the language's
 * primary subtag and the country. `cc` and `setlang` sent together changed
 * both the page's language and its results; neither was measured alone.
 * Which of the three the engine reads first was not measured either: it
 * matters at least where the language names a region other than the
 * country, as `pt-BR` with `PT`, since `setlang` then names another region
 * than `cc` and `mkt` do.
 */
const resultsPageUrl = ({ country, language, page, query }: PageQuery): URL => {
  const url = new URL(searchUrl)
  url.searchParams.set("q", query)
  if (page > 0) url.searchParams.set("first", String(page * resultsPerPage + 1))
  if (country !== undefined) url.searchParams.set("cc", country)
  if (language !== undefined) url.searchParams.set("setlang", language)
  if (country !== undefined && language !== undefined) {
    url.searchParams.set("mkt", `${language.split("-")[0] ?? language}-${country}`)
  }
  return url
}

/**
 * What the engine writes before the base64url of a destination in its
 * redirect link's `u` parameter.
 */
const wrappedPrefix = "a1"

/**
 * The destination of a result's link: a redirect link of the engine's,
 * `/ck/a?...&u=a1<base64url>`, holds it in `u`, after `a1`, as base64url of
 * its UTF-8; any other link is its own destination.
 */
const unwrap = (href: string, pageUrl: URL): URL | undefined => {
  if (!URL.canParse(href, pageUrl)) return undefined
  const link = new URL(href, pageUrl)
  if (!isEngineHost(link.hostname) || link.pathname !== "/ck/a") return link
  const wrapped = link.searchParams.get("u")
  if (wrapped === null || !wrapped.startsWith(wrappedPrefix)) return undefined
  const decoded = Base64Url.decodeString(wrapped.slice(wrappedPrefix.length))
  return Result.isSuccess(decoded) && URL.canParse(decoded.success) ? new URL(decoded.success) : undefined
}

const isEngineHost = (host: string) => host === "bing.com" || host.endsWith(".bing.com")

/**
 * A result's snippet, the first paragraph the result shows: under its
 * title in a caption, or, in a result with an image beside it, in a clamped
 * paragraph without one; without the link to read more and the date the
 * page writes before it, with the dot that parts them.
 */
const snippetOf = (item: Element) =>
  textOf(item.querySelector("p[class*=\"b_lineclamp\"], .b_caption p"), ".b_algoReadMore, .news_dt")
    ?.replace(/^\u00b7\s*/, "") || undefined

/** A result's sitelinks: the list of the site's pages the page shows under it. */
const sitelinksOf = (item: Element) =>
  [...item.querySelectorAll(".dlux_list a.dlux_link[href]")].flatMap((anchor) => {
    const title = textOf(anchor.querySelector(".dlux_title") ?? anchor)
    const link = linkOf(anchor)
    return title === undefined || link === undefined ? [] : [{ title, link }]
  })

/** An organic result's container, `li.b_algo`, as a result. */
const resultOf = (item: Element): PageResult | undefined => {
  const heading = item.querySelector("h2 a[href]")
  const title = textOf(heading)
  const link = linkOf(heading)
  if (title === undefined || link === undefined) return undefined
  return {
    title,
    link,
    displayedUrl: textOf(item.querySelector("cite")),
    siteName: textOf(item.querySelector(".tptt")),
    snippet: snippetOf(item),
    date: textOf(item.querySelector(".news_dt")),
    sitelinks: sitelinksOf(item)
  }
}

/**
 * The answer the page shows above its results, as text: a fact card, as a
 * height or a date, its subject and each of its values; a currency's
 * conversion; or a weather reading, as the card's own label gives it whole.
 * An answer the engine's assistant writes is left out: it is generated text,
 * not the engine's answer to the query, and it streams in after the page
 * loads, so that the same page read earlier or without a browser lacks it.
 */
const answerBoxOf = (document: Document): string | undefined => {
  const card = document.querySelector("#b_wpt_container .b_acf_card")
  if (card !== null) {
    const subject = card.querySelector("a.acf-link__link")
    const parts = [
      subject?.getAttribute("aria-label")?.trim() || textOf(subject),
      ...[...card.querySelectorAll("acf-text")].map((part) => textOf(part))
    ].filter((part) => part !== undefined)
    if (parts.length > 0) return parts.join(" ")
  }
  const conversion = [
    textOf(document.querySelector("#cc_container .curr_frtxt")),
    textOf(document.querySelector("#cc_container .curr_totxt"))
  ].filter((part) => part !== undefined)
  if (conversion.length > 0) return conversion.join(" ")
  return document.querySelector(".wzc-body[aria-label]")?.getAttribute("aria-label")?.trim() || undefined
}

/**
 * Whether a results page read as the server sent it shows, in its search
 * box, that it answered another query than `query`: as measured, such a
 * page came back with results for another query under the very URL a clean
 * page had, while a page a browser built did not. Never for a query that
 * uses search syntax (`usesSyntax`), which the engine may write back in its
 * own form, as a connector in another case.
 */
const answersAnotherQuery = (document: Document, { query }: PageQuery) => {
  if (usesSyntax(query)) return false
  const echoed = document.querySelector("#sb_form_q")?.getAttribute("value")
  return echoed !== null && echoed !== undefined && !sameQuery(query, echoed)
}

/**
 * A results page of `query`: its organic results are the list's `li.b_algo`,
 * which an advertisement (`li.b_ad`) or a block of videos, images or news
 * (`li.b_ans`) never is, so those are left out; its questions people also
 * ask are an accordion whose answers load when one is opened, so only the
 * questions are read; its related searches are in a list of their own
 * (`.b_rs`), in the results' column or beside it.
 *
 * A page the engine reached by redirecting its first load, whose URL then
 * carries `rdr=1`, is degraded: as measured, most such pages held results
 * for a shortened query or another query altogether, or none of the page's
 * other parts, while their markup showed the query asked, so that the page
 * shows nothing that tells the few that answer from the rest; and no page
 * whose URL lacked the mark held results for another query in a browser.
 * A page read as the server sent it is also degraded when, for a query
 * that uses no search syntax, its search box shows another query
 * (`answersAnotherQuery`).
 */
const readDocument = (document: Document, { scripting, url }: FetchedPage, query: PageQuery): PageReading => {
  if (url.searchParams.get("rdr") === "1") return { _tag: "Degraded", reason: "redirected" }
  const results = [...document.querySelectorAll("#b_results > li.b_algo")].flatMap((item) => resultOf(item) ?? [])
  const extras = {
    answerBox: answerBoxOf(document),
    peopleAlsoAsk: textsOf(document, "#relatedQnAListDisplay .acf-accordion-item__title"),
    relatedSearches: textsOf(document, ".b_rs li a")
  }
  const [first, ...rest] = results
  if (first === undefined && document.querySelector("#b_results > li.b_no") === null) return { _tag: "Unrecognized" }
  if (!scripting && answersAnotherQuery(document, query)) return { _tag: "Degraded", reason: "otherQuery" }
  if (first === undefined) return { _tag: "NoResults", extras }
  return {
    _tag: "Results",
    results: [first, ...rest],
    extras,
    hasNextPage: document.querySelector("a.sb_pagN[href]") !== null
  }
}

/**
 * A query's word, as `pattern` gives it, not inside a longer word: letters
 * on neither side, so that a number may touch it, as in `100usd`.
 */
const word = (pattern: string) => new RegExp(String.raw`(?<!\p{L})(?:${pattern})(?!\p{L})`, "iu")

/** A currency as people type it: its code, its name or its sign. */
const currency = new RegExp(
  String
    .raw`(?<!\p{L})(?:usd|eur|gbp|jpy|cny|rmb|inr|cad|aud|nzd|chf|sek|nok|dkk|pln|czk|huf|rub|brl|mxn|zar|krw|hkd|sgd|aed|sar|ils|egp|thb|idr|myr|php|vnd|btc|eth|dollars?|euros?|pounds?|yen|yuan|rupees?|pesos?|francs?|rubles?|roubles?|reais|lira|dirhams?|riyals?|shekels?|bitcoins?)(?!\p{L})|[$€£¥₹₽₩]`,
  "giu"
)

/** A unit a conversion names. */
const unit = word(
  String
    .raw`km|kms|kilometers?|kilometres?|mi|miles?|m|meters?|metres?|cm|mm|ft|feet|foot|in|inch(?:es)?|yards?|yd|kg|kilograms?|g|grams?|lbs?|pounds?|oz|ounces?|stones?|l|liters?|litres?|ml|gallons?|gal|cups?|mph|kph|km/h|celsius|fahrenheit|kelvin|°[cf]|acres?|hectares?|ha`
)

/** "to" or "in", which a conversion asks with. */
const into = word("to|in")

const exchangeRate = word("exchange rate")
const weatherWords = word("weather|forecast|temperature")
/**
 * Words that make the weather a query's subject rather than a reading it
 * asks for: a comparison or an explanation of it, or a span longer than a
 * forecast's days.
 */
const weatherAsSubject = word(
  String
    .raw`differences?|vs|versus|compared?|comparison|meaning|definition|define|why|explain(?:ed)?|seasons?|seasonal|annual|yearly|years?|decades?|outlook|long[- ]range`
)
const factWords = word(
  String
    .raw`how (?:tall|old|far|big|long|high|deep)|height|population|capital|distance|elevation|age of|time in|what time is it|time zone|timezone`
)
const convert = word("convert")

/** An answer box Bing's page shows above its results, by the part of its page it is in. */
export type AnswerKind = "currency" | "weather" | "facts"

/**
 * The kinds of answer box Bing's reader reads (`answerBoxOf`), each with the
 * queries that ask for it: a currency's conversion, for an amount or a second
 * currency, and "to" or "in"; a weather reading, but not where the weather is
 * the query's subject (`weatherAsSubject`); and a fact card, for a measure,
 * an age, a capital or a population, a conversion of units, by an amount or
 * by "convert" with a unit, or the time in a place.
 */
const answerKinds: ReadonlyArray<readonly [AnswerKind, (query: string) => boolean]> = [
  [
    "currency",
    (query) =>
      exchangeRate.test(query) ||
      (into.test(query) && (query.match(currency)?.length ?? 0) >= (/\d/.test(query) ? 1 : 2))
  ],
  ["weather", (query) => weatherWords.test(query) && !weatherAsSubject.test(query)],
  [
    "facts",
    (query) =>
      factWords.test(query) ||
      ((/\d/.test(query) || convert.test(query)) && into.test(query) && unit.test(query.replace(into, " ")))
  ]
]

/**
 * The kind of answer box `query` asks for, as Bing's reader reads them, or
 * none. As measured, the page Bing sends a client that asks for any type
 * (`*\/*`) holds no answer box, while the page it sends a browser holds one
 * for such queries, so these are asked for in a Session. A pure reading of
 * the query alone, so that it costs no request: one it misses gets the page
 * without the answer box, and one it takes wrongly only the browser's page.
 */
export const answerKindOf = (query: string): AnswerKind | undefined =>
  answerKinds.find(([, asksFor]) => asksFor(query))?.[0]

/**
 * Where the reading of a results page may stop: just past its results list,
 * `#b_results`, which holds its results, its answers, its questions people
 * also ask and its link to the next page, once the list's own `</ol>` has
 * come. Lists within it, which a result can hold, are counted, so that the
 * first `</ol>` after the list's start does not end it. The search box, which
 * tells whether the page answered another query, comes before it.
 */
const resultsEnd = (html: string): number | undefined => {
  const start = html.indexOf("id=\"b_results\"")
  if (start === -1) return undefined
  const lists = /<(\/?)ol\b[^>]*>/giu
  lists.lastIndex = start
  let depth = 1
  for (let tag = lists.exec(html); tag !== null; tag = lists.exec(html)) {
    depth += tag[1] === "/" ? -1 : 1
    if (depth === 0) return tag.index + tag[0].length
  }
  return undefined
}

/**
 * The results page for `query` from a client that asks in US English, with
 * the exit's language and country, `exit`, as the engine's own settings
 * write them: `setlang`, the primary subtag of the exit's first language,
 * and `cc`, its country, but where the Search names its own. As measured
 * from an exit in France, a plain client asking in French got the engine's
 * challenge on every page, and one asking in US English with `setlang=fr`
 * and `cc=FR` got the French page with its results.
 */
const exitPageUrl = (query: PageQuery, exit: ExitSettings): URL => {
  const url = resultsPageUrl(query)
  const [first] = exit.languages
  if (query.language === undefined && first !== undefined) url.searchParams.set("setlang", first.split("-")[0] ?? first)
  if (query.country === undefined && exit.country !== undefined) url.searchParams.set("cc", exit.country)
  return url
}

/** The backend of the search engine at `www.bing.com`. */
export const bing: SearchBackend & { readonly name: "bing" } = {
  name: "bing",
  mode: "headless",
  readsSentPage: true,
  sentPageHolds: resultsPerPage,
  readsWithoutBrowser: {
    needsBrowser: (query) => answerKindOf(query) !== undefined,
    readEnd: resultsEnd,
    pageUrl: exitPageUrl
  },
  pageUrl: resultsPageUrl,
  read: readHtmlWith(readDocument),
  unwrap
}
