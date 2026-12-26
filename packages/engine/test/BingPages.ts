// SPDX-License-Identifier: AGPL-3.0-only
import { Base64Url } from "effect/encoding"

// Results pages written by hand in the markup the engine's own pages use,
// with made-up results on domains reserved for examples, so that the
// backend's reader is tested on each part of a page without a saved page of
// the engine's, and without reaching it.

/** A result of a hand-written page: where it leads, and what the page shows of it. */
export interface ShownResult {
  readonly title: string
  /** The destination, which the page wraps in a redirect link unless `direct`. */
  readonly url: string
  readonly direct?: boolean
  readonly siteName?: string
  readonly displayedUrl?: string
  readonly snippet?: string
  readonly date?: string
  readonly sitelinks?: ReadonlyArray<{ readonly title: string; readonly url: string }>
  /** Whether the page shows an image beside it, which moves its snippet out of its caption. */
  readonly image?: boolean
}

/**
 * An answer a page shows above its results: a fact card, a currency's
 * conversion, a weather reading, or a text the engine's assistant writes.
 */
export type Answer =
  | { readonly kind: "fact"; readonly subject: string; readonly values: ReadonlyArray<string> }
  | { readonly kind: "currency"; readonly from: string; readonly to: string }
  | { readonly kind: "weather"; readonly reading: string }
  | { readonly kind: "assistant"; readonly text: string }

/** `answer` where the page shows it: above the results, or first among them. */
const answerHtml = (answer: Answer): { readonly above: string; readonly first: string } => {
  switch (answer.kind) {
    case "fact":
      return {
        above: "<li class=\"b_ans\"><div id=\"copans_container\"><div id=\"b_wpt_container\"><div class=\"b_acf_card\">"
          + `<acf-link><a class="acf-link__link" aria-label="${escaped(answer.subject)}" href="${
            wrapped("https://example.org/fact")
          }">${escaped(answer.subject)}</a></acf-link>`
          + answer.values.map((value) => `<acf-text data-variant="BodyMd">${escaped(value)}</acf-text>`).join("")
          + "</div></div></div></li>",
        first: ""
      }
    case "currency":
      return {
        above: "",
        first: "<li class=\"b_ans b_top b_topborder\"><div id=\"cc_container\"><div class=\"b_rich\">"
          + `<div class="b_focusTextExtraSmall curr_fl curr_frtxt">${escaped(answer.from)}</div>`
          + `<div class="b_focusTextSmall curr_totxt">${escaped(answer.to)}</div></div></div></li>`
      }
    case "weather":
      return {
        above: "<li class=\"b_ans\"><div id=\"copans_container\"><div id=\"b_wpt_container\">"
          + `<div class="wzc-body" role="region" aria-label="${
            escaped(answer.reading)
          }"><span class="wzc-temp-v">44</span>`
          + "</div></div></div></li>",
        first: ""
      }
    default:
      // The assistant's text.
      return {
        above: "<li class=\"b_ans\"><div id=\"copans_container\"><div class=\"answer_container\" role=\"region\" "
          + `aria-label="Assistant"><div class="cht_mdroot"><p><strong>${escaped(answer.text)}</strong></p></div></div>`
          + "</div></li>",
        first: ""
      }
  }
}

/** What a hand-written page shows. */
export interface Page {
  readonly results?: ReadonlyArray<ShownResult>
  /** Whether the pager links to a next page. */
  readonly next?: boolean
  /** Advertisements, shown above the results as the engine shows them. */
  readonly ads?: ReadonlyArray<ShownResult>
  /** Shown in place of results, as the engine says it found nothing. */
  readonly nothingFound?: boolean
  /** Searches the page lists as related, below the results. */
  readonly relatedSearches?: ReadonlyArray<string>
  /** Searches the page lists as related, beside the results. */
  readonly relatedSearchesBeside?: ReadonlyArray<string>
  /** Questions the page lists as ones people also ask, whose answers load when one is opened. */
  readonly peopleAlsoAsk?: ReadonlyArray<string>
  /** The answer the page shows above the results. */
  readonly answer?: Answer
  /** A block of videos among the results, which is no organic result. */
  readonly videos?: ReadonlyArray<ShownResult>
  /** The query the page's search box shows it answered. */
  readonly echo?: string
  /**
   * The query a notice says the page also shows results for, as the engine
   * names a corrected spelling, and the query it offers to search alone, as
   * the engine writes it with a `+`, if it offers one; written in made-up
   * words, since the reader reads the notice's links alone.
   */
  readonly correction?: { readonly to: string; readonly offered?: string; readonly offeredApart?: boolean }
}

const escaped = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\"", "&quot;")

/** `url` in the engine's redirect link, as its results page writes a result's link. */
export const wrapped = (url: string) =>
  `https://www.bing.com/ck/a?!&&p=5f2c0e7d1a9b&ptn=3&ver=2&hsh=4&fclid=0f1e2d3c&u=a1${Base64Url.encode(url)}&ntb=1`

const linkOf = (result: { readonly url: string; readonly direct?: boolean }) =>
  escaped(result.direct === true ? result.url : wrapped(result.url))

const resultHtml = (result: ShownResult, className: string) => {
  const link = linkOf(result)
  const site = result.siteName === undefined && result.displayedUrl === undefined
    ? ""
    : `<div class="b_tpcn"><a class="tilk" href="${link}"><div class="tptxt">`
      + (result.siteName === undefined ? "" : `<div class="tptt">${escaped(result.siteName)}</div>`)
      + (result.displayedUrl === undefined
        ? ""
        : `<div class="tpmeta"><div class="b_attribution"><cite>${escaped(result.displayedUrl)}</cite></div></div>`)
      + "</div></a></div>"
  const date = result.date === undefined ? "" : `<span class="news_dt">${escaped(result.date)}</span>&nbsp;&#183; `
  const paragraph = result.snippet === undefined && result.date === undefined
    ? ""
    : `<p class="b_lineclamp2">${date}${escaped(result.snippet ?? "")}`
      + `<a class="b_algoReadMore" href="${link}">Read more</a></p>`
  const title = `<h2><a target="_blank" href="${link}">${escaped(result.title)}</a></h2>`
  // The engine's links to more of the site, after the sitelinks, are no sitelinks.
  const sitelinks = result.sitelinks === undefined
    ? ""
    : `<div class="dlux_list dlux_single"><ul class="b_vList b_divsec">${
      result.sitelinks.map((sitelink) =>
        `<li class="dlux_item"><a class="dlux_row dlux_link" href="${linkOf(sitelink)}"><div class="dlux_content">`
        + `<h3 role="presentation" class="dlux_heading"><span class="dlux_title">${escaped(sitelink.title)}</span>`
        + "</h3></div><span class=\"dlux_chevron\"></span></a></li>"
      ).join("")
    }</ul></div><a class="b_deep b_moreLink" href="${wrapped("https://example.com/more")}">See more of the site</a>`
  const body = result.image === true
    ? `<div class="b_imgcap_altitle"><div class="b_imgcap_img"><a href="${link}"><img alt="" src="data:,"></a></div>`
      + `<div class="b_imgcap_main">${site}${title}${paragraph}</div></div><div class="b_caption b_rich"></div>`
    : `${site}${title}${paragraph === "" ? "" : `<div class="b_caption">${paragraph}</div>`}`
  return `<li class="${className}">${body}${sitelinks}</li>`
}

const relatedHtml = (searches: ReadonlyArray<string>) =>
  `<div class="b_rs"><h2>Related searches</h2><ul class="b_vList b_divsec">${
    searches.map((search) =>
      `<li><a href="${wrapped(`https://www.bing.com/search?q=${encodeURIComponent(search)}`)}">`
      + `<div class="b_suggestionText"><strong>${escaped(search)}</strong></div></a></li>`
    ).join("")
  }</ul></div>`

/** A results page that shows `page`. */
export const bingPage = (page: Page): string => {
  const ads = (page.ads ?? []).map((ad) => resultHtml(ad, "b_ad b_adTop"))
  const results = (page.results ?? []).map((result) => resultHtml(result, "b_algo"))
  const videos = page.videos === undefined
    ? ""
    : `<li class="b_ans b_vidAns"><h2>Videos</h2>${
      page.videos.map((video) =>
        `<div class="mc_vtvc"><a class="mc_vtvc_link" href="${linkOf(video)}">${escaped(video.title)}</a></div>`
      )
        .join("")
    }</li>`
  const questions = page.peopleAlsoAsk === undefined
    ? ""
    : "<li class=\"b_ans\"><div id=\"relatedQnAListDisplay\"><div class=\"rqnaContainerwithfeedback\">"
      + "<div class=\"df_hdr\" role=\"heading\" aria-level=\"2\">People also ask</div>"
      + `<acf-accordion class="paa-acf-acc"><ul class="acf-accordion__list">${
        page.peopleAlsoAsk.map((question) =>
          "<li class=\"acf-accordion-item\"><h3><button type=\"button\" class=\"acf-accordion-item__hdr\" "
          + `aria-expanded="false"><span class="acf-accordion-item__title">${escaped(question)}</span></button></h3>`
          + "<section class=\"acf-accordion-item__panel\" role=\"region\"><div class=\"b_paa_ansContainer\"></div>"
          + "</section></li>"
        ).join("")
      }</ul></acf-accordion></div></div></li>`
  const related = page.relatedSearches === undefined
    ? ""
    : `<li class="b_ans">${relatedHtml(page.relatedSearches)}</li>`
  const beside = page.relatedSearchesBeside === undefined
    ? ""
    : `<li class="b_ans">${relatedHtml(page.relatedSearchesBeside)}</li>`
  const answer = page.answer === undefined ? { above: "", first: "" } : answerHtml(page.answer)
  const nothingFound = page.nothingFound === true
    ? "<li class=\"b_no\"><h1>There are no results for <strong>the query</strong></h1></li>"
    : ""
  const offer = page.correction?.offered === undefined
    ? ""
    : `<div class="b_promtxt sp_recourse">Only <a target="_self" href="/search?q=${
      encodeURIComponent(`+${page.correction.offered}`)
    }&amp;FORM=RCRE">${escaped(page.correction.offered)}</a>?</div>`
  // An offer apart stands in a list item of its own, outside the notice.
  const correction = page.correction === undefined
    ? ""
    : `<li class="b_ans"><div class="b_promtxt sp_requery">Shown with <a target="_self" href="/search?q=${
      encodeURIComponent(page.correction.to)
    }&amp;FORM=AWRE"><strong>${escaped(page.correction.to)}</strong></a>.</div>`
      + (page.correction.offeredApart === true ? `</li><li class="b_ans">${offer}</li>` : `${offer}</li>`)
  const pager = page.next === true
    ? "<li class=\"b_pag\"><nav><ul class=\"sb_pagF\"><li><a class=\"sb_pagN sb_pagN_bp\" href=\"/search?q=the+query&amp;first=11\">Next</a></li></ul></nav></li>"
    : ""
  const echo = page.echo === undefined
    ? ""
    : `<header id="b_header"><form id="sb_form" action="/search"><input id="sb_form_q" name="q" type="search" value="${
      escaped(page.echo)
    }"></form></header>`
  return "<!doctype html><html lang=\"en\"><head><title>the query - Search</title></head><body>"
    + `${echo}<div id="b_content"><main><ol id="b_topw">${answer.above}</ol><ol id="b_results">${correction}${answer.first}${
      ads.join("")
    }${nothingFound}${results.slice(0, 2).join("")}${questions}${videos}${
      results.slice(2).join("")
    }${related}${pager}</ol>`
    + `<ol id="b_context">${beside}</ol></main></div></body></html>`
}
