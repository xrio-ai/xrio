// SPDX-License-Identifier: AGPL-3.0-only
import { linkOf, readHtmlWith, textOf } from "./Reading.ts"
import type { FetchedPage, PageQuery, PageReading, PageResult, SearchBackend } from "./SearchBackend.ts"

/** How many results the engine's results page holds, which its paging counts in. */
const resultsPerPage = 10

/** Where the engine's results page is. */
const searchUrl = "https://www.google.com/search"

/**
 * The results page for `query`: its `start` parameter counts the results
 * before the page, from 0. A country is sent as `gl`, which asks for that
 * country's results, and a language as `hl`, the language the page is
 * written in, which its results lean to without being held to it. As
 * measured on a page asked for in German for Germany, both changed the page;
 * `lr`, which holds results to one language, is not sent, since a query
 * whose best results are in another language would lose them.
 */
const resultsPageUrl = ({ country, language, page, query }: PageQuery): URL => {
  const url = new URL(searchUrl)
  url.searchParams.set("q", query)
  if (page > 0) url.searchParams.set("start", String(page * resultsPerPage))
  if (country !== undefined) url.searchParams.set("gl", country)
  if (language !== undefined) url.searchParams.set("hl", language)
  return url
}

/**
 * The engine's own hosts: `google.com` and a country's domain, as
 * `google.fr`, `google.co.uk` or `google.com.br`, and their subdomains.
 */
const isEngineHost = (host: string) => /(?:^|\.)google\.(?:com|co\.[a-z]{2}|com\.[a-z]{2}|[a-z]{2})$/.test(host)

/**
 * The engine's redirect that holds no destination, `/goto?url=<token>`,
 * which its results pages write for each result's link, as measured in
 * every page a browser built: only a request to the engine reads where it
 * leads.
 */
const tokenRedirectPath = "/goto"

/** The engine's redirect that may hold its destination, `/url?q=<destination>` or `/url?url=<destination>`. */
const redirectPath = "/url"

/**
 * The destination of a result's link: the engine's redirect `/url` holds it
 * in `q` or `url`, when that is an absolute URL, and otherwise has none,
 * as for a token in its place; its redirect `/goto` is given as it is, which
 * `redirects` marks, since it holds none; any other link is its own
 * destination.
 */
const unwrap = (href: string, pageUrl: URL): URL | undefined => {
  if (!URL.canParse(href, pageUrl)) return undefined
  const link = new URL(href, pageUrl)
  if (!isEngineHost(link.hostname) || link.pathname !== redirectPath) return link
  const held = link.searchParams.get("q") ?? link.searchParams.get("url")
  return held !== null && URL.canParse(held) ? new URL(held) : undefined
}

/** Whether `url` is the engine's redirect that holds no destination, which a result gives as it is. */
const redirects = (url: URL) => isEngineHost(url.hostname) && url.pathname === tokenRedirectPath

/**
 * A result's snippet and its date: the page writes a date first, as "Mar 3,
 * 2026" or "2 days ago", in a part of its own (`.YrbPuc`) that ends with a
 * dash, and then the snippet's text, which a result without a date shows
 * alone.
 */
const snippetOf = (item: Element) => {
  const snippet = item.querySelector(".VwiC3b")
  return {
    snippet: textOf(snippet, ".YrbPuc"),
    date: textOf(snippet?.querySelector(".YrbPuc > span"))
  }
}

/**
 * A result's sitelinks: the links to the site's pages the page shows under
 * it, each a heading that holds its link, where a result's own title is a
 * link that holds its heading.
 */
const sitelinksOf = (block: Element) =>
  [...block.querySelectorAll("h3 > a[href]")].flatMap((anchor) => {
    const title = textOf(anchor)
    const link = linkOf(anchor)
    return title === undefined || link === undefined ? [] : [{ title, link }]
  })

/**
 * The result whose title is `heading`, a heading in a link: its parts are
 * those of the nearest element around the link that the page marks as a
 * part it tracks (`data-hveid`), and its sitelinks those of the result's
 * whole block (`data-rpos`), which shows them beside it.
 */
const resultOf = (heading: Element): PageResult | undefined => {
  const anchor = heading.parentElement
  const title = textOf(heading)
  const link = linkOf(anchor)
  if (anchor === null || title === undefined || link === undefined) return undefined
  const item = anchor.closest("[data-hveid]") ?? anchor
  const block = anchor.closest("[data-rpos]")
  return {
    title,
    link,
    displayedUrl: textOf(item.querySelector("cite")),
    siteName: textOf(item.querySelector(".VuuXrf")),
    ...snippetOf(item),
    sitelinks: block === null ? [] : sitelinksOf(block)
  }
}

/** Whether `element` is drawn, as far as its own `style` says: not when it sets `display: none`. */
const isShown = (element: Element) => !/display\s*:\s*none/.test(element.getAttribute("style") ?? "")

/** The text of the first of `elements` the page shows and that holds text, as `textOf` gives it. */
const shownTextOf = (elements: Iterable<Element>) => {
  for (const element of elements) {
    const text = isShown(element) ? textOf(element) : undefined
    if (text !== undefined) return text
  }
  return undefined
}

/** A currency's conversion, its two amounts with their currencies' names, as "10 US Dollar = 9.18 Euro". */
const conversionOf = (document: Document) => {
  const converter = document.querySelector("#knowledge-currency__updatable-data-column")
  if (converter === null) return undefined
  const [fromAmount, toAmount] = [...converter.querySelectorAll(".DFlfde")].map((amount) => textOf(amount))
  const [fromName, toName] = [...converter.querySelectorAll("[data-name]")].map((currency) =>
    currency.getAttribute("data-name")?.trim()
  )
  return fromAmount && toAmount && fromName && toName ? `${fromAmount} ${fromName} = ${toAmount} ${toName}` : undefined
}

/**
 * A weather reading: its conditions and its temperature in the unit the card
 * shows, which holds both units and hides the one not chosen, as it hides
 * its label, beside an empty part between the two labels.
 */
const weatherOf = (document: Document) => {
  const weather = document.querySelector("#wob_wc")
  if (weather === null) return undefined
  const temperature = shownTextOf(weather.querySelectorAll("#wob_tm, #wob_ttm"))
  const unit = shownTextOf(weather.querySelectorAll(".wob-unit > span"))
  const parts = [
    textOf(weather.querySelector("#wob_dc")),
    temperature === undefined ? undefined : `${temperature}${unit ?? ""}`
  ]
    .filter((part) => part !== undefined)
  return parts.length > 0 ? parts.join(" ") : undefined
}

/**
 * The answer the page shows above its results, as text: a currency's
 * conversion; a weather reading; a calculator's result (`#cwos`); an answer
 * of a few words, as a height (`.Z0LcW`); or a passage of a page that
 * answers the query, shown above the results (`.hgKElc`). An overview the
 * engine's assistant writes is left out: it is generated text, not the
 * engine's answer to the query, and it streams in after the page loads.
 */
const answerBoxOf = (document: Document): string | undefined =>
  conversionOf(document)
    ?? weatherOf(document)
    ?? textOf(document.querySelector("#cwos"))
    ?? textOf(document.querySelector(".Z0LcW"))
    ?? textOf(document.querySelector(".hgKElc"))

/**
 * The host of the engine's page that asks a visitor to accept or refuse its
 * cookies, to which it sends a browser in some countries before its results.
 */
const consentHost = /^consent\.google\./

/**
 * A results page of `query`: its organic results are the titles, each a
 * heading in a link, in its results' column (`#rso`), which holds no
 * advertisement; its questions people also ask are listed by their text
 * (`data-q`), their answers loading only when one is opened; its related
 * searches are the links of a block of their own (`#bres`). A page that
 * found nothing shows a notice of its own below the column (`#botstuff
 * .mnr-c`), and any other page without results is one the reader cannot
 * read.
 *
 * Where the engine asks a visitor about its cookies over the results page,
 * as measured from a European address, the page holds its results beneath
 * the question, and they are read without answering it. Where it sends a
 * browser to its page that asks instead, that page holds no results, and is
 * read as one that cannot be read, naming it, since answering it would be
 * the caller's choice, made without them.
 */
const readDocument = (document: Document, { url }: FetchedPage): PageReading => {
  if (consentHost.test(url.hostname)) {
    return {
      _tag: "Unrecognized",
      reason: "it is Google's page that asks about cookies before its results, which Xrio does not answer"
    }
  }
  const column = document.querySelector("#rso")
  const results = column === null
    ? []
    : [...column.querySelectorAll("a[href] > h3")].flatMap((heading) => resultOf(heading) ?? [])
  const extras = {
    answerBox: answerBoxOf(document),
    peopleAlsoAsk: [
      ...new Set(
        [...document.querySelectorAll(".related-question-pair[data-q]")].flatMap((question) =>
          question.getAttribute("data-q")?.trim() || []
        )
      )
    ],
    relatedSearches: [
      ...new Set([...document.querySelectorAll("#bres a[href]")].flatMap((link) => textOf(link) ?? []))
    ]
  }
  const [first, ...rest] = results
  if (first === undefined) {
    return document.querySelector("#botstuff .mnr-c") === null
      ? { _tag: "Unrecognized" }
      : { _tag: "NoResults", extras }
  }
  return {
    _tag: "Results",
    results: [first, ...rest],
    extras,
    hasNextPage: document.querySelector("a#pnnext[href]") !== null
  }
}

/** The backend of the search engine at `www.google.com`. */
export const google: SearchBackend & { readonly name: "google" } = {
  name: "google",
  mode: "headless",
  // Its results page asks for scripts and holds no results as the server sends it, as measured.
  readsSentPage: false,
  pageUrl: resultsPageUrl,
  read: readHtmlWith(readDocument),
  unwrap,
  redirects
}
