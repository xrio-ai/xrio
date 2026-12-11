// SPDX-License-Identifier: AGPL-3.0-only

// Results pages written by hand in the markup the engine's own pages use,
// once its scripts have built them, and in that of its page without scripts,
// as the server sends it, with made-up results on domains reserved
// for examples, so that the backend's reader is tested on each part of a
// page without a saved page of the engine's, and without reaching it.

/** A result of a hand-written page: where it leads, and what the page shows of it. */
export interface ShownResult {
  readonly title: string
  /** The destination, which the page links to as it is. */
  readonly url: string
  readonly siteName?: string
  /** The displayed URL, which the page shows in two parts: up to its first " › ", and the rest. */
  readonly displayedUrl?: string
  readonly snippet?: string
  readonly date?: string
  readonly sitelinks?: ReadonlyArray<{ readonly title: string; readonly url: string }>
}

/** What a hand-written page shows. */
export interface Page {
  readonly results?: ReadonlyArray<ShownResult>
  /** Advertisements, shown above the results as the engine shows them. */
  readonly ads?: ReadonlyArray<ShownResult>
  /** A block of videos among the results, which is no organic result. */
  readonly videos?: ReadonlyArray<ShownResult>
  /** A panel about the query's subject, beside the results, which is no organic result. */
  readonly about?: string
  /** Shown in place of results, as the engine says it found nothing. */
  readonly nothingFound?: boolean
  /** Searches the page lists as related, below the results. */
  readonly relatedSearches?: ReadonlyArray<string>
  /** A currency's conversion, above the results: each side's amount and its currency as the converter shows it. */
  readonly conversion?: {
    readonly from: readonly [string, string]
    readonly to: readonly [string, string]
  }
  /** Text the engine's assistant writes above the results. */
  readonly assistant?: string
  /** Whether the page shows its "more results" button. */
  readonly more?: boolean
  /** Whether the page lacks its main column, as one whose markup the engine changed. */
  readonly noColumn?: boolean
}

const escaped = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\"", "&quot;")

/** An advertisement's link, through the engine's own address for its advertisers. */
const adLink = (url: string) =>
  `https://duckduckgo.com/y.js?ad_domain=example.net&ad_provider=x&ad_type=txad&u3=${encodeURIComponent(url)}`

/** A displayed URL in its two parts, as the page shows it: up to its first " › ", and the rest. */
const displayedUrlHtml = (displayedUrl: string) => {
  const split = displayedUrl.indexOf(" › ")
  return split === -1
    ? `<span>${escaped(displayedUrl)}</span>`
    : `<span>${escaped(displayedUrl.slice(0, split))}</span><span>${escaped(displayedUrl.slice(split))}</span>`
}

/** `result` as the page shows an organic result, or an advertisement. */
export const resultHtml = (result: ShownResult, layout: "organic" | "ad" = "organic") => {
  const link = escaped(layout === "ad" ? adLink(result.url) : result.url)
  const site = result.siteName === undefined && result.displayedUrl === undefined
    ? ""
    : "<div><div><span><a href=\"/?q=x+site:example.com\" data-testid=\"result-extras-site-search-link\"></a></span>"
      + `<div>${result.siteName === undefined ? "" : `<p>${escaped(result.siteName)}</p>`}`
      + (result.displayedUrl === undefined
        ? ""
        : `<a href="${link}" data-testid="result-extras-url-link"><p>${displayedUrlHtml(result.displayedUrl)}</p></a>`)
      + "</div></div></div>"
  const title = `<div><h2><a href="${link}" data-testid="result-title-a"><span>${
    escaped(result.title)
  }</span></a></h2></div>`
  const date = result.date === undefined ? "" : `<span>${escaped(result.date)}</span>`
  const snippet = result.snippet === undefined && result.date === undefined
    ? ""
    : `<div><div data-result="snippet"><div><span style="-webkit-line-clamp: 3;">${date}<span>${
      escaped(result.snippet ?? "")
    }</span></span></div></div></div>`
  const sitelinks = result.sitelinks === undefined
    ? ""
    : `<div><div><ul>${
      result.sitelinks.map((sitelink, index) =>
        `<li id="sl-${index}"><a href="${escaped(sitelink.url)}"><h3>${escaped(sitelink.title)}</h3>`
        + "<p><span>A page of the site.</span></p></a></li>"
      ).join("")
    }</ul></div></div>`
  const article = layout === "ad"
    ? "<article data-testid=\"ad\">"
    : "<article data-testid=\"result\" data-nrn=\"result\">"
  return `<li data-layout="${layout}">${article}${site}${title}${snippet}${sitelinks}</article></li>`
}

/** One side of a currency's converter: its amount and its chosen currency, beside the list it is chosen from. */
const converterSideHtml = ([amount, currency]: readonly [string, string]) =>
  `<div><input type="text" inputmode="decimal" value="${escaped(amount)}"><div><div tabindex="0"><span>${
    escaped(currency)
  }</span></div><div data-testid="dropdown-options"><div><span>GBP — pound sterling</span></div></div></div></div>`

/** The converter the page shows for a currency's conversion: each side's amount and its chosen currency. */
const converterHtml = (conversion: NonNullable<Page["conversion"]>) =>
  `<li data-layout="currency"><div><section>${converterSideHtml(conversion.from)}${converterSideHtml(conversion.to)}`
  + "<span>1 USD ≈ 0.92 EUR</span></section></div></li>"

/** A results page that shows `page`. */
export const duckDuckGoPage = (page: Page): string => {
  const blocks = [
    page.conversion === undefined ? "" : converterHtml(page.conversion),
    ...(page.ads ?? []).map((ad) => resultHtml(ad, "ad")),
    ...(page.results ?? []).slice(0, 2).map((result) => resultHtml(result)),
    page.videos === undefined
      ? ""
      : `<li data-layout="videos"><div><h2>Videos</h2>${
        page.videos.map((video) => `<a href="${escaped(video.url)}">${escaped(video.title)}</a>`).join("")
      }</div></li>`,
    ...(page.results ?? []).slice(2).map((result) => resultHtml(result)),
    page.relatedSearches === undefined
      ? ""
      : `<li data-layout="related_searches"><div><h2><span>Related searches</span></h2><div><ol>${
        page.relatedSearches.map((search) =>
          `<li><a href="?q=${encodeURIComponent(search)}&amp;origin=related"><span>${escaped(search)}</span></a></li>`
        ).join("")
      }</ol></div></div></li>`,
    page.about === undefined
      ? ""
      : `<li data-layout="about"><div><h2>${escaped(page.about)}</h2><p>About it.</p></div></li>`
  ].join("")
  const assistant = page.assistant === undefined
    ? ""
    : `<div data-testid="duckassist-answer-content"><div><div><p>${escaped(page.assistant)}</p></div></div></div>`
  const nothingFound = page.nothingFound === true
    ? "<div><div><h2><span>No results found for <b>\"the query\"</b></span></h2><div><p>Suggestions:</p></div></div></div>"
    : ""
  const more = page.more === true ? "<button type=\"button\" id=\"more-results\">More results</button>" : ""
  const column = page.noColumn === true
    ? `<div><ol>${blocks}</ol></div>`
    : `<section data-testid="mainline" data-area="mainline">${assistant}${nothingFound}<ol>${blocks}</ol>${more}</section>`
  return "<!doctype html><html lang=\"en-US\"><head><title>the query at DuckDuckGo</title></head><body>"
    + `<div id="react-layout"><div><div>${column}</div></div></div></body></html>`
}

/** What a hand-written page without scripts shows. */
export interface LitePage {
  readonly results?: ReadonlyArray<ShownResult>
  /** Advertisements, shown above the results in rows of their own, as the engine shows them. */
  readonly ads?: ReadonlyArray<ShownResult>
  /** Results and advertisements in the order given, in place of `ads` and `results`. */
  readonly rows?: ReadonlyArray<{ readonly result: ShownResult; readonly sponsored: boolean }>
  /** Shown in place of results, as the engine says it found nothing for the query its heading names. */
  readonly nothingFoundFor?: string
  /** The query its search box shows: "the query" if not given. */
  readonly echoed?: string
}

/** `url` in the engine's redirect link, as its page without scripts writes a result's link. */
const throughEngine = (url: string) => `//duckduckgo.com/l/?uddg=${encodeURIComponent(url)}&amp;rut=2f40`

/** `result`'s rows as the page without scripts shows them, numbered `number`, as an advertisement when `sponsored`. */
const liteRowsHtml = (result: ShownResult, number: number, sponsored: boolean) => {
  const row = sponsored ? "<tr class=\"result-sponsored\">" : "<tr>"
  const link = throughEngine(sponsored ? adLink(result.url) : result.url)
  const more = sponsored
    ? " (Sponsored link - <a href=\"https://duckduckgo.com/duckduckgo-help-pages/\" rel=\"nofollow\""
      + " class=\"result-link\">more info</a>)"
    : ""
  return `${row}<td valign="top">${number}.&nbsp;</td><td><a rel="nofollow" href="${link}" class='result-link'>${
    escaped(result.title)
  }</a>${more}</td></tr>`
    + (result.snippet === undefined
      ? ""
      : `${row}<td>&nbsp;&nbsp;&nbsp;</td><td class='result-snippet'>${escaped(result.snippet)}</td></tr>`)
    + (result.displayedUrl === undefined
      ? ""
      : `${row}<td>&nbsp;&nbsp;&nbsp;</td><td><span class='link-text'>${escaped(result.displayedUrl)}</span></td></tr>`)
    + `${row}<td>&nbsp;</td><td>&nbsp;</td></tr>`
}

/** A page without scripts that shows `page`, in the markup the engine's page without scripts sends. */
export const duckDuckGoLitePage = (page: LitePage): string => {
  const shown = page.rows ?? [
    ...(page.ads ?? []).map((result) => ({ result, sponsored: true })),
    ...(page.results ?? []).map((result) => ({ result, sponsored: false }))
  ]
  const rows = shown.map(({ result, sponsored }, index) => liteRowsHtml(result, index + 1, sponsored)).join("")
  const nothingFound = page.nothingFoundFor === undefined
    ? ""
    : "<tr><td colspan=\"2\"><div class='no-results__container'><span class='no-results'>"
      + `<div class="no-results__message"><h1>No results found for <strong>&quot;${
        escaped(page.nothingFoundFor)
      }&quot;</strong></h1><p><strong>Suggestions</strong>:</p></div></span></div></td></tr>`
  const form = `<form action="/lite/" method="post"><input class='query' type="text" size="40" name="q" value="${
    escaped(page.echoed ?? "the query")
  }"><input class='submit' type="submit" value="Search"></form>`
  const next = "<table border=\"0\"><tr><td></td><td><form class=\"next_form\" action=\"/lite/\" method=\"post\">"
    + "<input type=\"submit\" class='navbutton' value=\"Next Page &gt;\"><input type=\"hidden\" name=\"q\" value=\"x\">"
    + "<input type=\"hidden\" name=\"s\" value=\"10\"></form></td></tr></table>"
  return "<!DOCTYPE HTML PUBLIC \"-//W3C//DTD HTML 4.01 Transitional//EN\"><html><head>"
    + "<title>the query at DuckDuckGo</title></head><body><div class=\"header\">DuckDuckGo</div>"
    + `${form}${next}<table border="0"></table><table border="0">${nothingFound}${rows}</table></body></html>`
}
