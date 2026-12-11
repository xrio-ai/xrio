// SPDX-License-Identifier: AGPL-3.0-only
import { Content } from "@xrio-dev/content"
import { Schema } from "effect"
import type { Action, CountryCode, SearchLanguage } from "xrio-contract"
import { linkOf, readHtmlWith, textOf, textsOf } from "./Reading.ts"
import type { FetchedPage, PageExtras, PageQuery, PageReading, PageResult, SearchBackend } from "./SearchBackend.ts"
import { sameQuery, usesSyntax } from "./Topic.ts"

/** Where the engine's results page is: the one its scripts build, which shows more results as a button is pressed. */
const searchUrl = "https://duckduckgo.com/"

/**
 * The page's parts the reader and the script that shows more results both
 * find, written once, so that the two read the same page: its main column,
 * its organic blocks, a result's title link and its "more results" button.
 */
const columnSelector = "section[data-testid=mainline]"
const organicSelector = "li[data-layout=organic]"
const titleLinkSelector = "a[data-testid=result-title-a]"
const moreButtonSelector = "#more-results"

/** The words of `text`, as the lists below are written. */
const words = (text: string) => text.trim().split(/\s+/)

/**
 * The regions the engine's own settings page offers for its results, its
 * `kl` parameter, each the engine's code for a country and for a language,
 * in the page's order but for Catalonia, which is no country, and "all
 * regions", which is no region's.
 */
const regions: ReadonlyArray<string> = words(`
ar-es au-en at-de be-fr be-nl br-pt bg-bg ca-en ca-fr cl-es cn-zh co-es hr-hr cz-cs dk-da ee-et
fi-fi fr-fr de-de gr-el hk-tzh hu-hu is-is in-en id-en ie-en il-en it-it jp-jp kr-kr lv-lv lt-lt
my-en mx-es nl-nl nz-en no-no pk-en pe-es ph-en pl-pl pt-pt ro-ro ru-ru xa-ar sg-en sk-sk sl-sl
za-en es-ca es-es se-sv ch-de ch-fr tw-tzh th-en tr-tr us-en us-es ua-uk uk-en vn-en
`)

/**
 * The engine's codes in a region that are not the ISO code they stand for in
 * lower case: three countries' (ISO 3166-1), and three languages' (ISO
 * 639-1). Every other code is. Read from the engine's code to the ISO one,
 * never the other way, so that an ISO code the engine writes for another
 * country, as Sierra Leone's `SL` for Slovenia's `sl`, finds no region.
 */
const regionCountries: Readonly<Record<string, string>> = { uk: "GB", xa: "SA", sl: "SI" }
const regionLanguages: Readonly<Record<string, string>> = { jp: "ja", kr: "ko", tzh: "zh" }

/** A region's country and language, as ISO codes. */
const regionParts = (region: string) => {
  const [country = "", language = ""] = region.split("-")
  return {
    country: regionCountries[country] ?? country.toUpperCase(),
    language: regionLanguages[language] ?? language,
    // Whether the engine writes the region's language as it writes its country, as for `es-es` beside `es-ca`.
    ownLanguage: country === language
  }
}

/**
 * The languages the engine's settings page offers for the page itself, its
 * `kad` parameter: most a language and a region, Kurdish a language alone,
 * Esperanto with a region that is none, `XX`, and two languages the
 * contract cannot name, of three letters or more, which no request reaches.
 */
const pageLanguages: ReadonlyArray<string> = words(`
af_ZA ar_SA az_AZ be_BY bg_BG bs_BA ca_ES cs_CZ cy_GB da_DK de_CH de_DE el_GR en_AU en_CA en_GB
en_US eo_XX es_AR es_CL es_CO es_CR es_EC es_ES es_MX es_PE es_UY es_VE et_EE fa_IR fi_FI fr_BE
fr_CA fr_CH fr_FR ga_IE gd_GB gl_ES he_IL hi_IN hr_HR hu_HU hy_AM id_ID is_IS it_IT ja_JP kab_DZ
ko_KR ku lt_LT lv_LV ml_IN nb_NO nl_BE nl_NL nn_NO od_IN pl_PL pt_BR pt_PT ro_RO ru_RU sc_IT si_LK
sk_SK sl_SI sq_AL sr_RS sv_SE ta_IN te_IN th_TH tokipona_XX tr_TR uk_UA vi_VN zh_CN zh_TW
`)

/**
 * The engine's codes for a page's language where they are not the ISO 639-1
 * code: Odia's `od`, for `or`; and Norwegian, `no`, which the engine offers
 * as Bokmål, `nb`, and Nynorsk, `nn`, each its own ISO code too, so `no`
 * takes Bokmål, the one most written.
 */
const pageLanguageCodes: Readonly<Record<string, string>> = { or: "od", no: "nb" }

/** A language as a request writes it: its own ISO code, and its region's, if any, as `pt` and `BR` of `pt-BR`. */
const languageParts = (language: SearchLanguage) => {
  const [code = "", region] = language.split("-")
  return { code, region }
}

/**
 * The region of `country`'s results: the one in `language` when the engine
 * has one, as `ch-fr` for French in Switzerland, else the one in the
 * language the engine writes as it writes the country, as `es-es` beside
 * `es-ca`, else the first the engine lists. `undefined` for a country the
 * engine has no region for, whose results then follow the Session's Exit
 * IP: in that country, unless the Session could not leave from it, as its
 * warning then says.
 */
const regionOf = (country: string, language: SearchLanguage | undefined) => {
  const candidates = regions.filter((region) => regionParts(region).country === country)
  return regionIn(candidates, language)
    ?? candidates.find((region) => regionParts(region).ownLanguage)
    ?? candidates[0]
}

/** The region among `candidates` in `language`, if the engine has one. */
const regionIn = (candidates: ReadonlyArray<string>, language: SearchLanguage | undefined) => {
  const asked = language === undefined ? undefined : languageParts(language).code
  return candidates.find((region) => regionParts(region).language === asked)
}

/**
 * The region of a language's own region, as Brazil's Portuguese for `pt-BR`,
 * when the engine has that region in that language; `undefined` otherwise, as
 * for `fr-US`, since another of the country's regions would ask for results
 * in another language than the one asked.
 */
const regionOfLanguage = (language: SearchLanguage) => {
  const { region } = languageParts(language)
  return region === undefined
    ? undefined
    : regionIn(regions.filter((candidate) => regionParts(candidate).country === region), language)
}

/**
 * The page's language for `language`: the engine's own for that language
 * and its region, as `pt_BR`; else in `country`, as `fr_CA`; else in the
 * region of the language's own name, as `de_DE`; else the language alone, as
 * Kurdish's `ku`; else the first the engine lists for it. `undefined` for a
 * language the engine's page is not written in.
 */
const pageLanguageOf = (language: SearchLanguage, country: CountryCode | undefined) => {
  const { code, region } = languageParts(language)
  const own = pageLanguageCodes[code] ?? code
  const offered = pageLanguages.filter((entry) => entry === own || entry.startsWith(`${own}_`))
  const listed = (entry: string) => offered.includes(entry) ? entry : undefined
  return (region === undefined ? undefined : listed(`${own}_${region}`))
    ?? (country === undefined ? undefined : listed(`${own}_${country}`))
    ?? listed(`${own}_${own.toUpperCase()}`)
    ?? listed(own)
    ?? offered[0]
}

/**
 * The results page for `query`. A country sets the results' region (`kl`),
 * in the language asked for where the engine has that country in it; a
 * language sets the page's own language (`kad`), its related searches among
 * it. As measured, the region changes the results and the page's language
 * does not, so a language reaches the results through its region alone,
 * as `pt-BR` asks for Brazil's when no country is asked, where the engine
 * has that region in that language; a language without either leaves the
 * results to the region the engine reads from the Session's Exit IP. The
 * page is one: it shows more results as its button is pressed
 * (`moreResults`), so `page` is not read.
 */
const resultsPageUrl = ({ country, language, query }: PageQuery): URL => {
  const url = new URL(searchUrl)
  url.searchParams.set("q", query)
  const region = regionAsked(country, language)
  if (region !== undefined) url.searchParams.set("kl", region)
  const pageLanguage = language === undefined ? undefined : pageLanguageOf(language, country)
  if (pageLanguage !== undefined) url.searchParams.set("kad", pageLanguage)
  return url
}

/** The region a Search from `country`, in `language`, asks for its results, as `resultsPageUrl` says. */
const regionAsked = (country: CountryCode | undefined, language: SearchLanguage | undefined) =>
  country !== undefined ? regionOf(country, language) : language === undefined ? undefined : regionOfLanguage(language)

/**
 * The engine's results page without scripts, which holds its results as the
 * server sends it, and its first ten organic results.
 */
const liteUrl = "https://lite.duckduckgo.com/lite/"

/** Whether `query` holds a bang: a word led by `!`, alone or before the name of the site it sends the client to. */
const holdsBang = (query: string) => /(?:^|\s)!/u.test(query.normalize("NFKC"))

/** The most organic results the page without scripts holds, as measured: ten, beside its advertisements. */
const litePageHolds = 10

/**
 * The page without scripts for `query`, in the region `resultsPageUrl` asks
 * for (`kl`), which the page offers as the other does; `undefined` when that
 * asks for none. As measured, the page with scripts then takes the region
 * from the Session's Exit IP, and the one without names "all regions"
 * instead, so it would not answer as the other does. `undefined` too for a
 * query that holds a bang, a word led by `!`, as `!w`, which the engine
 * answers by sending the client on to another site rather than with its
 * results, so that such a query takes the page with scripts, as before. The
 * page's language is not asked for: it shows no part a language changes, as
 * related searches.
 */
const litePageUrl = ({ country, language, query }: PageQuery): URL | undefined => {
  const region = regionAsked(country, language)
  if (region === undefined || holdsBang(query)) return undefined
  const url = new URL(liteUrl)
  url.searchParams.set("q", query)
  url.searchParams.set("kl", region)
  return url
}

/** The engine's redirect link, `/l/?uddg=<destination>&rut=...`, which its pages without scripts write. */
const redirectPath = "/l/"

/** The engine's own host, and its subdomains. */
const engineHost = "duckduckgo.com"

const isEngineHost = (host: string) => host === engineHost || host.endsWith(`.${engineHost}`)

/**
 * How long the page has to show more results after its button is pressed:
 * twenty times the longest wait measured, about a second, and longer than
 * the slowest batch a test gives.
 */
const moreResultsWaitMs = 20_000

/**
 * Why the script stops before the Search has its results, by the name its
 * value gives, and what the reader then says of the page: it showed no more
 * results, fewer, or led nowhere. The script writes these names, and the
 * reader reads them, from this one list.
 */
const stoppedReasons = {
  stalled: `it showed no more results within ${moreResultsWaitMs / 1000} seconds of its button being pressed`,
  fewer: "it showed fewer results after its button was pressed",
  nowhere: `it showed fewer links, and fewer than ${Content.fewLinks}, after its button was pressed`
} as const

type StoppedReason = keyof typeof stoppedReasons

const isStoppedReason = (name: string): name is StoppedReason => Object.hasOwn(stoppedReasons, name)

/** A reason the script gives for stopping, as its code writes it. */
const stop = (reason: StoppedReason) => JSON.stringify(reason)

/**
 * The script that shows `wanted` results the Search can give, or as many as
 * the page has. It counts what the Searcher keeps, with the reader's own
 * checks: each title link of an organic block in the main column that shows
 * a title and whose `href`, as the page wrote it, is not empty, and whose
 * destination, the link itself or, for the engine's redirect link, the
 * destination it holds, as `unwrap` reads one, is `http` or `https` without
 * a user name or password, as the browser's URL parser writes it, once.
 * While fewer show and the page's "more results" button is there, it
 * presses the button and waits for more blocks, for `moreResultsWaitMs` at
 * most. It waits no longer once the page draws a CAPTCHA as the Verdict
 * reads one: an element its selector names outside the page's forms, shown
 * and not transparent, over at least its least size of the viewport, as the
 * driver's `Page.drawnSizes` measures it. Nor once the page shows fewer
 * organic blocks than before the press, or has lost links to lead nowhere
 * as the Verdict reads it: fewer drawn than before the press, and fewer than
 * the Verdict's number of links, `Content.fewLinks`. A document the page
 * changes in place keeps its status, and the Verdict reads such a document
 * as a block, but for a drawn CAPTCHA, only when it leads nowhere. A page
 * that hides a link or two as it loads more still shows the links of the
 * blocks it had, and a page already below the Verdict's number before the
 * press, as when a block's title link has no `href`, has lost nothing; both
 * are waited on. It returns how many it counted and why it stopped before
 * the Search had them, if it did, as one of `stoppedReasons`' names. The
 * Fetch then judges the page as its actions left it, so a CAPTCHA the page
 * draws after a press, or a refusal it puts in place of its results in a
 * form that shows fewer blocks, or fewer links than before and fewer than the
 * Verdict's number, ends the Search as a refusal at once. A refusal put in
 * place in any other form is judged only once the script's wait is out, so a
 * Search shorter than that ends with its own time, an error either way. A
 * refusal that replaces the document ends the script with its world. The
 * reader takes a page that stopped otherwise for one it cannot read, never
 * for one with fewer results. A script, rather than a click action, so that a
 * page whose results end, whose button then goes, ends the presses rather
 * than failing an action on a button that is not there. The page shows more
 * results for the script's press as for a person's, as measured, about
 * 400 ms after each.
 */
const moreResults = (wanted: number) =>
  [
    `const organic = () => [...(document.querySelector(${JSON.stringify(columnSelector)})`,
    `  ?.querySelectorAll(${JSON.stringify(organicSelector)}) ?? [])]`,
    "const destination = (href) => {",
    "  const url = URL.parse(href, document.URL)",
    "  if (url === null || url.pathname !== " + JSON.stringify(redirectPath) + ") return url",
    `  if (url.hostname !== ${JSON.stringify(engineHost)} && !url.hostname.endsWith(${
      JSON.stringify(`.${engineHost}`)
    })) return url`,
    "  const held = url.searchParams.get(\"uddg\")",
    "  return held === null ? null : URL.parse(held)",
    "}",
    "const kept = () => new Set(organic().flatMap((block) => {",
    `  const link = block.querySelector(${JSON.stringify(titleLinkSelector)})`,
    "  const href = link?.getAttribute(\"href\")?.trim() ?? \"\"",
    "  const titled = (link?.textContent ?? \"\").trim() !== \"\"",
    "  const url = titled && href !== \"\" ? destination(href) : null",
    "  const kept = url !== null && (url.protocol === \"http:\" || url.protocol === \"https:\")",
    "    && url.username === \"\" && url.password === \"\"",
    "  return kept ? [url.href] : []",
    "})).size",
    "const drawn = (element) => element.checkVisibility({ visibilityProperty: true, opacityProperty: true })",
    "const blocks = () => organic().filter(drawn).length",
    "const links = () => [...document.links].filter(drawn).length",
    `const captchaDrawn = () => [...document.querySelectorAll(${
      JSON.stringify(Content.drawnCaptchaSelector)
    })].some((element) => {`,
    "  if (!drawn(element)) return false",
    "  const box = element.getBoundingClientRect()",
    "  const viewport = document.documentElement",
    "  const width = Math.min(box.right, viewport.clientWidth) - Math.max(box.left, 0)",
    "  const height = Math.min(box.bottom, viewport.clientHeight) - Math.max(box.top, 0)",
    `  return width >= ${Content.drawnCaptchaAtLeast.width} && height >= ${Content.drawnCaptchaAtLeast.height}`,
    "})",
    "let stopped",
    `while (kept() < ${wanted} && !captchaDrawn()) {`,
    `  const button = document.querySelector(${JSON.stringify(moreButtonSelector)})`,
    "  if (button === null) break",
    "  const before = blocks()",
    "  const fewer = () => blocks() < before",
    "  const more = () => blocks() > before",
    "  const linked = links()",
    `  const nowhere = () => { const now = links(); return now < ${Content.fewLinks} && now < linked }`,
    "  button.click()",
    "  const pressed = Date.now()",
    "  while (!more() && !fewer() && !nowhere() && !captchaDrawn()",
    `    && Date.now() - pressed < ${moreResultsWaitMs}) {`,
    "    await new Promise((resolve) => setTimeout(resolve, 100))",
    "  }",
    "  if (captchaDrawn()) break",
    "  if (fewer()) {",
    `    stopped = ${stop("fewer")}`,
    "    break",
    "  }",
    "  if (nowhere()) {",
    `    stopped = ${stop("nowhere")}`,
    "    break",
    "  }",
    "  if (!more()) {",
    `    stopped = ${stop("stalled")}`,
    "    break",
    "  }",
    "}",
    "return { kept: kept(), stopped }"
  ].join("\n")

/** A script's value that says why it stopped before the Search had its results: any reason, known or not. */
const isStopped = Schema.is(Schema.Struct({ stopped: Schema.String }))

/** What the reader says of a page whose script gave a reason it does not know, which is still no page of results. */
const unknownStop = "its actions stopped before it showed the results wanted"

/**
 * The page's actions: the script that shows as many results as wanted,
 * whatever their number, since even the first ten blocks can hold fewer
 * results than that, as when two lead to one destination.
 */
const pageActions = (wanted: number): ReadonlyArray<Action> => [{ type: "script", code: moreResults(wanted) }]

/**
 * The destination of a result's link: the engine's redirect link holds it in
 * its `uddg` parameter, percent-encoded; any other link is its own
 * destination.
 */
const unwrap = (href: string, pageUrl: URL): URL | undefined => {
  if (!URL.canParse(href, pageUrl)) return undefined
  const link = new URL(href, pageUrl)
  if (!isEngineHost(link.hostname) || link.pathname !== redirectPath) return link
  const destination = link.searchParams.get("uddg")
  return destination === null || !URL.canParse(destination) ? undefined : new URL(destination)
}

/**
 * A result's snippet and its date: the snippet's text shows a date first,
 * as "Mar 3, 2026", in a part of its own, and then the text, which a result
 * without a date shows alone.
 */
const snippetOf = (item: Element): { readonly date: string | undefined; readonly snippet: string | undefined } => {
  const snippet = item.querySelector("[data-result=snippet]")
  const [first, ...rest] = [...(snippet?.querySelectorAll(":scope > div > span > span") ?? [])]
  if (first === undefined) return { date: undefined, snippet: textOf(snippet) }
  if (rest.length === 0) return { date: undefined, snippet: textOf(first) }
  return {
    date: textOf(first),
    snippet: rest.map((part) => textOf(part)).filter((text) => text !== undefined).join(" ") || undefined
  }
}

/** A result's sitelinks: the list of the site's pages the page shows under it. */
const sitelinksOf = (item: Element) =>
  [...item.querySelectorAll("li[id^=\"sl-\"] > a[href]")].flatMap((anchor) => {
    const title = textOf(anchor.querySelector("h3") ?? anchor)
    const link = linkOf(anchor)
    return title === undefined || link === undefined ? [] : [{ title, link }]
  })

/** An organic result's block, `li[data-layout=organic]`, as a result. */
const resultOf = (item: Element): PageResult | undefined => {
  const heading = item.querySelector(titleLinkSelector)
  const title = textOf(heading)
  const link = linkOf(heading)
  if (title === undefined || link === undefined) return undefined
  // The site's name and its displayed URL share a block, after the link that searches the site alone, each shown
  // or not apart from the other.
  const site = item.querySelector("a[data-testid=result-extras-site-search-link]")?.parentElement?.nextElementSibling
  return {
    title,
    link,
    displayedUrl: textOf(item.querySelector("a[data-testid=result-extras-url-link]")),
    siteName: textOf(site?.querySelector(":scope > p")),
    ...snippetOf(item),
    sitelinks: sitelinksOf(item)
  }
}

/**
 * The answer the page shows above its results, as text: a currency's
 * conversion, its two amounts with their currencies' codes, as "10 USD =
 * 9.18 EUR". An answer the engine's assistant writes is left out: it is
 * generated text, not the engine's answer to the query.
 */
const answerBoxOf = (document: Document): string | undefined => {
  const converter = document.querySelector("li[data-layout=currency]")
  if (converter === null) return undefined
  const amounts = [...converter.querySelectorAll("input[inputmode=decimal]")].map((input) =>
    input.getAttribute("value")?.trim() ?? ""
  )
  // Each currency as the converter shows it chosen, "USD — US dollar", its code before the dash.
  const codes = [...converter.querySelectorAll("div[tabindex=\"0\"] > span")].map((label) =>
    textOf(label)?.split(" ")[0] ?? ""
  )
  const [fromAmount, toAmount] = amounts
  const [fromCode, toCode] = codes
  return fromAmount && toAmount && fromCode && toCode ? `${fromAmount} ${fromCode} = ${toAmount} ${toCode}` : undefined
}

/** The blocks a page that found nothing shows, as measured: advertisements and related searches. */
const blocksBesideNothing: ReadonlySet<string> = new Set(["ad", "related_searches"])

/** A query or a heading's text as the page names a query: without its quotes, its runs of white space one space. */
const asNamed = (text: string) => text.replaceAll("\"", "").replace(/\s+/g, " ").trim()

/**
 * Whether a main column without organic results says the search found
 * nothing for `query`: as measured, its heading, the column's own, outside
 * every block, result and link and holding no link, names the query in bold,
 * in the page's own words for it, which the reader does not read; and the
 * column shows no block but advertisements and related searches, and no
 * result's title link or result but an advertisement's. A result's title is
 * a heading too, which bolds the words of the query it holds, but it is a
 * link, within a result. So a page whose results the engine marks otherwise,
 * as with a block renamed or its marks taken off or moved, names no query in
 * such a heading, or still shows a result's title link, a result or another
 * block, and is not read as one that found nothing.
 */
const saysNothingFound = (column: Element, query: string) => {
  const heading = [...column.querySelectorAll("h2")].some((candidate) =>
    candidate.closest("li[data-layout], article, a") === null
    && candidate.querySelector("a") === null
    && [...candidate.querySelectorAll("b")].some((named) => asNamed(named.textContent ?? "") === asNamed(query))
  )
  const blocks = [...column.querySelectorAll("li[data-layout]")].every((block) =>
    blocksBesideNothing.has(block.getAttribute("data-layout") ?? "")
  )
  const shown = [...column.querySelectorAll(`${titleLinkSelector}, article[data-testid=result]`)].some((element) =>
    element.closest("li[data-layout=ad]") === null
  )
  return heading && blocks && !shown
}

/**
 * A results page: its organic results are the blocks of its main column
 * laid out as such, `li[data-layout=organic]`, which an advertisement, a
 * block of videos, news or products, or a panel about the query's subject
 * never is, so those are left out; its related searches are a block of
 * their own. It shows no questions people also ask. A page whose actions
 * stopped pressing for more, for any reason, is one the reader cannot read,
 * saying why, and a page without organic results is one that found nothing
 * only as `saysNothingFound` says.
 */
const readDocument = (document: Document, { scripts, url }: FetchedPage): PageReading => {
  const stopped = scripts.find(isStopped)?.stopped
  if (stopped !== undefined) {
    return { _tag: "Unrecognized", reason: isStoppedReason(stopped) ? stoppedReasons[stopped] : unknownStop }
  }
  const column = document.querySelector(columnSelector)
  if (column === null) return { _tag: "Unrecognized" }
  const results = [...column.querySelectorAll(organicSelector)].flatMap((item) => resultOf(item) ?? [])
  const extras: PageExtras = {
    answerBox: answerBoxOf(document),
    peopleAlsoAsk: [],
    relatedSearches: textsOf(document, "li[data-layout=related_searches] ol li a")
  }
  const [first, ...rest] = results
  if (first === undefined) {
    return saysNothingFound(column, url.searchParams.get("q") ?? "") ? { _tag: "NoResults", extras } : {
      _tag: "Unrecognized"
    }
  }
  // Every result the page shows is read, as many as its actions asked for: no other page follows.
  return { _tag: "Results", results: [first, ...rest], extras, hasNextPage: false }
}

/**
 * A result of the page without scripts: its title link's row, and the rows
 * after it up to the next result's, which hold its snippet and its displayed
 * URL, each a cell of its own.
 */
const liteResultOf = (link: Element): PageResult | undefined => {
  const title = textOf(link)
  const href = linkOf(link)
  if (title === undefined || href === undefined) return undefined
  const rows: Array<Element> = []
  for (
    let row = link.closest("tr")?.nextElementSibling;
    row !== null && row !== undefined && row.querySelector("a.result-link") === null;
    row = row.nextElementSibling
  ) rows.push(row)
  const partOf = (selector: string) =>
    rows.map((row) => textOf(row.querySelector(selector))).find((text) => text !== undefined)
  return {
    title,
    link: href,
    displayedUrl: partOf("span.link-text"),
    snippet: partOf("td.result-snippet"),
    sitelinks: []
  }
}

/**
 * Whether the page without scripts says the search found nothing for
 * `query`: as measured, it shows no result, and a heading of its own that
 * names the query in bold, in its own words, which the reader does not read.
 */
const liteSaysNothingFound = (document: Document, query: string) =>
  [...document.querySelectorAll(".no-results__message h1 strong")].some((named) =>
    asNamed(named.textContent ?? "") === asNamed(query)
  )

/**
 * The page without scripts, as the server sends it: its organic results are
 * the title links of its table's rows (`a.result-link`) outside the rows of
 * advertisements (`tr.result-sponsored`), which hold the advertisement's
 * link and one to learn about it; it shows nothing beside them, and its
 * next page is asked for by a form that sends a POST, which a Search's
 * Fetch never sends, so that no other page follows. A page whose search box
 * shows another query than `query`, for a query that uses no search syntax
 * (`usesSyntax`), is degraded, as one the engine answered for another query
 * is; and a page without results is one that found nothing only as
 * `liteSaysNothingFound` says.
 */
const readLiteDocument = (document: Document, _page: FetchedPage, query: PageQuery): PageReading => {
  const results = [...document.querySelectorAll("a.result-link")]
    .filter((link) => link.closest("tr.result-sponsored") === null)
    .flatMap((link) => liteResultOf(link) ?? [])
  const [first, ...rest] = results
  if (first === undefined && !liteSaysNothingFound(document, query.query)) return { _tag: "Unrecognized" }
  const echoed = document.querySelector("input.query[name=q]")?.getAttribute("value")
  if (!usesSyntax(query.query) && echoed !== null && echoed !== undefined && !sameQuery(query.query, echoed)) {
    return { _tag: "Degraded", reason: "otherQuery" }
  }
  const extras: PageExtras = { peopleAlsoAsk: [], relatedSearches: [] }
  if (first === undefined) return { _tag: "NoResults", extras }
  return { _tag: "Results", results: [first, ...rest], extras, hasNextPage: false }
}

/** The backend of the search engine at `duckduckgo.com`. */
export const duckDuckGo: SearchBackend & { readonly name: "duckduckgo" } = {
  name: "duckduckgo",
  mode: "headless",
  // Its results page builds its results with scripts, and shows more only as a button is pressed; its page without
  // scripts holds its first ones as the server sends it.
  readsSentPage: true,
  sentPageHolds: litePageHolds,
  sentPageUrl: litePageUrl,
  readSentPage: readHtmlWith(readLiteDocument),
  pageUrl: resultsPageUrl,
  pageActions,
  read: readHtmlWith(readDocument),
  unwrap
}
