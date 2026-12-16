// SPDX-License-Identifier: AGPL-3.0-only
import type { ShownResult } from "./BingPages.ts"

// Results pages written by hand in the markup the engine's own pages use,
// with made-up results on domains reserved for examples, so that the
// backend's reader is tested on each part of a page without a saved page of
// the engine's, and without reaching it.

/** An answer a page shows above its results: a currency's conversion, a weather reading, or an overview the engine's assistant writes. */
export type Answer =
  | {
    readonly kind: "currency"
    readonly fromAmount: string
    readonly fromName: string
    readonly toAmount: string
    readonly toName: string
  }
  | {
    readonly kind: "weather"
    readonly conditions: string
    /** The temperature in each unit the card holds, the one it shows first. */
    readonly shown: { readonly value: string; readonly unit: string }
    readonly hidden: { readonly value: string; readonly unit: string }
  }
  | { readonly kind: "calculator"; readonly expression: string; readonly result: string }
  /** An answer of a few words, as a height. */
  | { readonly kind: "short"; readonly text: string }
  /** A passage of a page that answers the query, shown above the results. */
  | { readonly kind: "passage"; readonly text: string }
  | { readonly kind: "assistant"; readonly text: string }

/**
 * A result of a hand-written page, as `ShownResult` but that a sitelink, too,
 * may link to its page directly, as the engine writes some.
 */
type GoogleResult = Omit<ShownResult, "sitelinks"> & {
  readonly sitelinks?: ReadonlyArray<{ readonly title: string; readonly url: string; readonly direct?: boolean }>
}

/** What a hand-written page shows. */
export interface Page {
  /**
   * The organic results. Each links through the engine's redirect that holds
   * no destination unless `direct`, as measured on every page a browser
   * built.
   */
  readonly results?: ReadonlyArray<GoogleResult>
  /** Whether the pager links to a next page. */
  readonly next?: boolean
  /** Advertisements, shown above the results column as the engine shows them. */
  readonly ads?: ReadonlyArray<ShownResult>
  /** Shown below an empty results column, as the engine says it found nothing. */
  readonly nothingFound?: boolean
  readonly relatedSearches?: ReadonlyArray<string>
  readonly peopleAlsoAsk?: ReadonlyArray<string>
  readonly answer?: Answer
  /** Whether the engine's question about cookies is laid over the page, as from a European address. */
  readonly cookieQuestion?: boolean
}

const escaped = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\"", "&quot;")

/**
 * A token of the engine's redirect for `url`, made up: the engine's own
 * tokens are opaque, and hold no destination the page can read.
 */
const tokenOf = (url: string) => Buffer.from(url).toString("hex")

/** The session part the engine writes beside each token of a page, the same for every link of one page. */
const sessionPart = "x7Q2pTnE4Lr9vKb1MwYc"

/** The engine's redirect for `url`, as its results page writes a result's link: it holds no destination. */
export const tokenRedirect = (url: string) => `/goto?url=${tokenOf(url)}&gsessionid=${sessionPart}`

/** The same redirect as an absolute URL, as a result gives it. */
export const tokenRedirectUrl = (url: string) => new URL(tokenRedirect(url), "https://www.google.com/").href

const linkOf = (result: { readonly url: string; readonly direct?: boolean }) =>
  escaped(result.direct === true ? result.url : tokenRedirect(result.url))

const resultHtml = (result: GoogleResult, position: number) => {
  const link = linkOf(result)
  const site = result.siteName === undefined && result.displayedUrl === undefined
    ? ""
    : "<div class=\"CA5RN\">"
      + (result.siteName === undefined ? "" : `<div><span class="VuuXrf">${escaped(result.siteName)}</span></div>`)
      + (result.displayedUrl === undefined
        ? ""
        : `<div class="byrV5b"><cite class="tjvcx GvPZzd" role="text">${escaped(result.displayedUrl)}</cite></div>`)
      + "</div>"
  const date = result.date === undefined
    ? ""
    : `<span class="YrbPuc"><span>${escaped(result.date)}</span> — </span>`
  const snippet = result.snippet === undefined && result.date === undefined
    ? ""
    : `<div class="kb0PBd A9Y9g" data-sncf="1"><div class="VwiC3b yXK7lf">${date}<span>${
      escaped(result.snippet ?? "")
    }</span></div></div>`
  // A link to the page in another language, beside the displayed URL, is no sitelink.
  const translate = `<div class="eFM0qc"><a class="dEEN8c" href="${linkOf({ url: `${result.url}#translated` })}">`
    + "<span>Translate this page</span></a></div>"
  const sitelinks = result.sitelinks === undefined
    ? ""
    : `<table class="SwU7oc" role="group"><tbody>${
      result.sitelinks.map((sitelink) =>
        `<tr class="mslg"><td><div class="usJj9c"><h3 class="D33W6b" role="heading" aria-level="4">`
        + `<a class="l" href="${linkOf(sitelink)}">${escaped(sitelink.title)}</a></h3>`
        + "<div class=\"zz3gNc\">About this part of the site.</div></div></td></tr>"
      ).join("")
    }</tbody></table>`
  return `<div class="MjjYud"><div class="A6K0A" data-rpos="${position}"><div class="Ww4FFb">`
    + `<h2 class="bNg8Rb">Web results</h2><div class="wHYlTd tF2Cxc" data-hveid="CA${position}QAA" lang="en">`
    + `<div class="yuRUbf"><div class="b8lM7"><span class="V9tjod"><a jsname="UWckNb" class="zReHs" href="${link}">`
    + `<h3 class="LC20lb MBeuO DKV0Md">${escaped(result.title)}</h3><br>${site}</a></span></div>${translate}</div>`
    + `${snippet}</div>${sitelinks}</div></div></div>`
}

const adHtml = (ad: ShownResult) =>
  `<div class="uEierd"><div class="v5yQqb"><a class="sVXRqc" href="${escaped(ad.url)}">`
  + `<div role="heading" aria-level="3"><span>${escaped(ad.title)}</span></div></a></div></div>`

/** A temperature unit's label in the weather card, shown or hidden as the card's choice of unit has it. */
const unitLabel = (unit: string, shown: boolean) =>
  `<span class="wob_t" style="display:${shown ? "inline" : "none"}" role="button">${escaped(unit)}</span>`

const answerHtml = (answer: Answer): string => {
  switch (answer.kind) {
    case "currency":
      return "<div class=\"ULSxyf\"><div id=\"knowledge-currency__updatable-data-column\"><div class=\"b1hJbf\">"
        + `<div><span class="DFlfde eNFL1">${escaped(answer.fromAmount)}</span> `
        + `<span class="vLqKYe" data-name="${escaped(answer.fromName)}">${escaped(answer.fromName)}</span> equals</div>`
        + `<span class="DFlfde SwHCTb">${escaped(answer.toAmount)}</span> `
        + `<span class="MWvIVe" data-name="${escaped(answer.toName)}">${escaped(answer.toName)}</span>`
        + "</div><div class=\"k0Rg6d\">Dec 1, 13:58 UTC · Source: <a href=\"/goto?url=aa\">A provider</a></div>"
        + "</div></div>"
    case "weather":
      return "<div class=\"ULSxyf\"><div id=\"wob_wc\"><div class=\"Ab33Nc\" role=\"heading\"><div>"
        + `<span class="wob_t q8U8x" id="wob_tm" style="display:inline">${escaped(answer.shown.value)}</span>`
        + `<span class="wob_t" id="wob_ttm" style="display:none">${escaped(answer.hidden.value)}</span></div>`
        // Each unit's label, the one not chosen hidden, with an empty part between the two, as the engine writes them.
        + `<div class="vk_bk wob-unit">${unitLabel(answer.hidden.unit, false)}<span class="Az4ne"></span>`
        + `${unitLabel(answer.shown.unit, true)}</div></div>`
        + `<div id="wob_loc">Weather</div><span id="wob_dc">${escaped(answer.conditions)}</span></div></div>`
    case "calculator":
      return "<div class=\"ULSxyf\"><div class=\"card-section\"><div class=\"TIGsTb\">"
        + `<span class="vUGUtc">${escaped(answer.expression)} =</span></div>`
        + `<div class="z7BZJb"><span class="qv3Wpe" id="cwos">${escaped(answer.result)}</span></div></div></div>`
    case "short":
      return `<div class="ULSxyf"><div data-attrid="kc:/height"><div class="Z0LcW t2b5Cf">${escaped(answer.text)}</div>`
        + "</div></div>"
    case "passage":
      return "<div class=\"ULSxyf\"><div class=\"xpdopen\"><div data-attrid=\"wa:/description\">"
        + `<span class="hgKElc">${escaped(answer.text)}</span></div><a href="/goto?url=bb">The page</a></div></div>`
    default:
      // The assistant's overview, which streams in above the results.
      return "<div class=\"ULSxyf\"><div class=\"YzCcne\" data-q=\"the query\"><div data-subtree=\"mfc\">"
        + `<strong>${escaped(answer.text)}</strong></div></div></div>`
  }
}

const questionsHtml = (questions: ReadonlyArray<string>) =>
  "<div class=\"ULSxyf\"><div class=\"MjjYud\"><div role=\"heading\" aria-level=\"2\">People also ask</div>"
  + questions.map((question) =>
    `<div class="wQiwMc related-question-pair" data-q="${escaped(question)}"><div role="button">`
    + `<span>${escaped(question)}</span></div><div class="answer" style="display:none"></div></div>`
  ).join("")
  + "</div></div>"

const relatedHtml = (searches: ReadonlyArray<string>) =>
  "<div id=\"bres\"><div class=\"ULSxyf\"><span role=\"heading\" aria-level=\"2\">People also search for</span>"
  + searches.map((search) => {
    // The engine bolds the words a related search adds to the query.
    const [first = "", ...rest] = search.split(" ")
    return `<div class="b2Rnsc"><a class="ngTNl" href="/search?q=${encodeURIComponent(search)}">`
      + `<span class="dg6jd">${escaped(first)}${
        rest.length === 0 ? "" : ` <b>${escaped(rest.join(" "))}</b>`
      }</span></a></div>`
  }).join("")
  + "</div></div>"

const cookieQuestionHtml = "<div class=\"HTjtHe\" role=\"dialog\" aria-modal=\"true\" "
  + "aria-label=\"Before you continue to Google Search\" style=\"display: block;\"><h1>Before you continue to Google</h1>"
  + "<div>We use cookies and data to deliver and maintain Google services.</div>"
  + "<button>Reject all</button><button>Accept all</button></div>"

/** A results page that shows `page`. */
export const googlePage = (page: Page): string => {
  const results = (page.results ?? []).map((result, index) => resultHtml(result, index + 1))
  const ads = page.ads === undefined ? "" : `<div id="tads">${page.ads.map(adHtml).join("")}</div>`
  const answer = page.answer === undefined ? "" : answerHtml(page.answer)
  const questions = page.peopleAlsoAsk === undefined ? "" : questionsHtml(page.peopleAlsoAsk)
  const related = page.relatedSearches === undefined ? "" : relatedHtml(page.relatedSearches)
  const nothingFound = page.nothingFound === true
    ? "<div class=\"mnr-c\"><div class=\"JPMJ2c\"><div role=\"img\" aria-label=\"A drawing of a search that found nothing\">"
      + "</div><div>Your search did not match any documents.</div></div></div>"
    : ""
  const pager = page.next === true
    ? "<div role=\"navigation\"><table><tr><td><a id=\"pnnext\" href=\"/search?q=the+query&amp;start=10\">"
      + "<span>Next</span></a></td></tr></table></div>"
    : ""
  return "<!doctype html><html lang=\"en\" itemscope itemtype=\"http://schema.org/SearchResultsPage\">"
    + "<head><title>the query - Google Search</title></head><body>"
    + `<div id="rcnt"><div role="main"><div id="tvcap">${ads}</div><div id="center_col"><div id="topstuff"></div>`
    + `<div id="search"><div id="rso">${answer}${results.slice(0, 2).join("")}${questions}${
      results.slice(2).join("")
    }</div></div><div id="botstuff">${nothingFound}${related}${pager}</div></div></div></div>`
    + `${page.cookieQuestion === true ? cookieQuestionHtml : ""}</body></html>`
}

/**
 * The page the engine sends a browser to, in some countries, to ask about
 * its cookies before its results: at `consent.google.com`, with no results.
 */
export const cookieQuestionPage = "<!doctype html><html lang=\"en\"><head><title>Before you continue to Google</title>"
  + "</head><body><form action=\"https://consent.google.com/save\" method=\"POST\"><h1>Before you continue to Google</h1>"
  + "<p>We use cookies and data to deliver and maintain Google services.</p>"
  + "<button>Reject all</button><button>Accept all</button></form></body></html>"

/**
 * The page the engine answers a search with when it takes the visitor for
 * a program, at `/sorry/index`, with status 429: a CAPTCHA, in a form, and
 * a few lines on why.
 */
export const unusualTrafficPage = "<!doctype html><html><head><title>https://www.google.com/search?q=the+query</title>"
  + "</head><body><div style=\"max-width:400px;\"><hr noshade size=\"1\"><br>"
  + "<form id=\"captcha-form\" action=\"index\" method=\"post\"><noscript><div>Please enable JavaScript</div></noscript>"
  + "<div id=\"recaptcha\" class=\"g-recaptcha\" data-sitekey=\"6Lexample\" data-s=\"x\"></div>"
  + "<input type=\"hidden\" name=\"q\" value=\"EgQ\"><input type=\"hidden\" name=\"continue\" value=\"https://www.google.com/search?q=the+query\">"
  + "</form><hr noshade size=\"1\"><div style=\"font-size:13px;\"><b>About this page</b><br><br>"
  + "Our systems have detected unusual traffic from your computer network. This page checks to see if it's really you"
  + " sending the requests, and not a robot.<br><br>IP address: 192.0.2.1<br>Time: 2026-12-16T19:00:00Z"
  + "<br>URL: https://www.google.com/search?q=the+query<br></div></div></body></html>"
