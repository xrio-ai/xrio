// SPDX-License-Identifier: AGPL-3.0-only
import { Result } from "effect"
import { Base64Url } from "effect/encoding"
import { answerKindOf } from "./Answers.ts"
import { correctedQueryOf, type CorrectionNotice, linkOf, readHtmlWith, textOf, textsOf } from "./Reading.ts"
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
 * both the page's language and its results. Each alone was measured from one
 * exit, by a client that asks in US English: with `setlang` alone the engine
 * sent its smaller page, and with `cc` alone its full page (`exitPageUrl`).
 * Which of the three the engine reads first was not measured: it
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
 * A results page's notice that it includes results for a corrected spelling
 * of the query: its link to that query's results, and beside it the offer of
 * the query asked alone, which the page also keeps in its search box.
 */
const correctionNotice: CorrectionNotice = {
  corrected: ".sp_requery a[href]",
  // The list item that holds the notice: on every stored page that showed one, its offer stood in the same item.
  notice: "li",
  offers: ".sp_recourse a[href]",
  box: "#sb_form_q"
}

/** The query a results page's search box shows it answered, if it has one. */
const echoOf = (document: Document) => document.querySelector("#sb_form_q")?.getAttribute("value") ?? undefined

/**
 * Whether a results page read as the server sent it shows, in its search
 * box (`echoed`), that it answered another query than `query`: as measured, such a
 * page came back with results for another query under the very URL a clean
 * page had, while a page a browser built did not. Never for a query that
 * uses search syntax (`usesSyntax`), which the engine may write back in its
 * own form, as a connector in another case.
 */
const answersAnotherQuery = (echoed: string | undefined, { query }: PageQuery) =>
  !usesSyntax(query) && echoed !== undefined && !sameQuery(query, echoed)

/**
 * Whether a first results page of a query that uses no search syntax shows,
 * in its search box (`echoed`), the query asked: what a page the engine reached by
 * redirecting its first load needs before its results are judged. As
 * measured, every such page a browser built showed it, though most held
 * results for another query from one address.
 */
const showsQueryAsked = (echoed: string | undefined, { page, query }: PageQuery) =>
  page === 0 && !usesSyntax(query) && echoed !== undefined && sameQuery(query, echoed)

/**
 * A results page of `query`: its organic results are the list's `li.b_algo`,
 * which an advertisement (`li.b_ad`) or a block of videos, images or news
 * (`li.b_ans`) never is, so those are left out; its questions people also
 * ask are an accordion whose answers load when one is opened, so only the
 * questions are read; its related searches are in a list of their own
 * (`.b_rs`), in the results' column or beside it.
 *
 * A page the engine reached by redirecting its first load, whose URL then
 * carries `rdr=1`, is read as `redirected`, so that its results answer only
 * once the Searcher finds that they hold the query plainly: as measured,
 * from one address most such pages held results for a shortened query, and
 * from others most held results for the query asked, as a page without the
 * mark did, with nothing else on the page to tell the two apart. It is
 * degraded instead when its results cannot be judged so: when it is a later
 * page, which was the first page again on some; when its query uses search
 * syntax, whose results are never judged on its words; when its search box
 * does not show the query asked (`showsQueryAsked`); or when it shows no
 * results. A page read as the server sent it, or held to its checks
 * (`FetchedPage.judgedAsSent`), is also degraded when, for a query that uses
 * no search syntax, its search box shows another query
 * (`answersAnotherQuery`). A page that says it includes results for a
 * corrected spelling of the query gives the query it names
 * (`correctedQuery`), when the notice also offers the query asked alone
 * (`correctedQueryOf`), which the Searcher judges its results against when
 * it is a spelling of the query asked: as measured, such a page keeps the
 * query asked in its search box, and every one named the query a misspelled
 * one meant, as the server sent the page and as a browser built it.
 */
const readDocument = (
  document: Document,
  { judgedAsSent, scripting, url }: FetchedPage,
  query: PageQuery
): PageReading => {
  const redirected = url.searchParams.get("rdr") === "1"
  const echoed = echoOf(document)
  if (redirected && !showsQueryAsked(echoed, query)) return { _tag: "Degraded", reason: "redirected" }
  const results = [...document.querySelectorAll("#b_results > li.b_algo")].flatMap((item) => resultOf(item) ?? [])
  const extras = {
    answerBox: answerBoxOf(document),
    peopleAlsoAsk: textsOf(document, "#relatedQnAListDisplay .acf-accordion-item__title"),
    relatedSearches: textsOf(document, ".b_rs li a")
  }
  const [first, ...rest] = results
  if (redirected && first === undefined) return { _tag: "Degraded", reason: "redirected" }
  if (first === undefined && document.querySelector("#b_results > li.b_no") === null) return { _tag: "Unrecognized" }
  if ((!scripting || judgedAsSent) && answersAnotherQuery(echoed, query)) {
    return { _tag: "Degraded", reason: "otherQuery" }
  }
  if (first === undefined) return { _tag: "NoResults", extras }
  const correctedQuery = correctedQueryOf(document, correctionNotice, url, query.query)
  return {
    _tag: "Results",
    results: [first, ...rest],
    extras,
    hasNextPage: document.querySelector("a.sb_pagN[href]") !== null,
    ...(redirected ? { redirected: true as const } : {}),
    ...(correctedQuery === undefined ? {} : { correctedQuery })
  }
}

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
 * the exit's country, `exit`, as the engine's own setting writes it, `cc`,
 * but where the Search names its own; none while no Session has shown the
 * exit. It carries no language but one the Search names, as a browser's
 * request for the page carries none: as measured from one exit, the engine
 * sent this client its smaller page, with no related searches and often
 * about something other than the query, whenever the URL also carried
 * `setlang` with the exit's first language, and its full page, as to a
 * browser, to the same request without it. From an exit in France, a client
 * asking in French got the engine's challenge on every page, and one asking
 * in US English got pages with results, with that `setlang` or without it.
 */
const exitPageUrl = (query: PageQuery, exit: ExitSettings | undefined): URL | undefined => {
  if (exit === undefined) return undefined
  const url = resultsPageUrl(query)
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
    holds: resultsPerPage,
    needsBrowser: (query) => answerKindOf(query) !== undefined,
    readEnd: resultsEnd,
    pageUrl: exitPageUrl
  },
  pageUrl: resultsPageUrl,
  read: readHtmlWith(readDocument),
  unwrap
}
