// SPDX-License-Identifier: MIT
import { Effect, Schema } from "effect"
import { CountryCode, HttpUrl, httpUrlRule, RequestId, timeoutMsField, Verdict } from "./Common.ts"
import { requestDecoder } from "./Decoding.ts"
import { Cost, Meta } from "./FetchMeta.ts"
import { described } from "./Field.ts"
import { isAtMostCodePoints } from "./Text.ts"

/**
 * The search engines whose results pages a Search can read, each a Search
 * Backend, by name, in alphabetical order. The Engine has a backend of its
 * own that a Search takes when neither the request nor the Engine's settings
 * name one.
 */
export const SearchBackendName = Schema.Literals(["bing", "duckduckgo"])
export type SearchBackendName = typeof SearchBackendName.Type

/**
 * The most characters of a Search's query: 512, each Unicode code point
 * counted once, as JSON Schema's `maxLength` counts them, so that the
 * document and the decoder hold a query to the same length. The query goes
 * into a results page's URL, where a character takes up to four bytes in
 * UTF-8 and three characters for each byte once percent-encoded, so that 512
 * of them stay within the 8 KiB that many web servers take for a request's
 * first line.
 */
export const maxSearchQueryLength = 512

/** The most results one Search returns. */
export const maxSearchLimit = 50

/**
 * The most results a Search returns when its request gives no `limit`, all
 * of them from its backend's first results page, written once, for the
 * Engine and for an interface that says it; `timeoutMs`'s default is in
 * `Common.ts`, shared with a Fetch.
 */
export const searchLimitByDefault = 10

/**
 * A language as a Search asks for it: two lower-case letters, the form of an
 * ISO 639-1 code such as `en`, and, when the language differs by region, two
 * upper-case letters after a hyphen, as `pt-BR` or `zh-TW`. Only the form is
 * checked, not that the code names a language.
 */
export const SearchLanguage = Schema.String.check(
  Schema.isPattern(/^[a-z]{2}(?:-[A-Z]{2})?$/u, {
    message:
      "Expected a two-letter language code in lower case, such as en, with a region after it when needed, such as pt-BR"
  })
).pipe(Schema.brand("SearchLanguage"))
export type SearchLanguage = typeof SearchLanguage.Type

/**
 * A query with something to search for, checked in this order, each check
 * after the length's reading no more than it allows: not empty; within
 * `maxSearchQueryLength`; well formed, with no half of a character, which
 * no URL can carry, so that a results page's URL is never made of another
 * query; and with a character other than white space, as `\S` reads it. The
 * document gives the last as its pattern, `\S`, which JSON Schema finds
 * anywhere in the query, and not the one before it: a pattern can name a
 * half of a character only by its escape, and OpenAI's API refused the path
 * rules' form for those escapes, in `map` and in `crawl`, and with either
 * the whole request that listed it, so that no pattern holds them.
 */
const SearchQuery = Schema.String.check(
  Schema.isMinLength(1, { message: "Expected a query" }),
  isAtMostCodePoints(maxSearchQueryLength, `Expected a query of at most ${maxSearchQueryLength} characters`),
  Schema.makeFilter((query: string) =>
    query.isWellFormed() ? undefined : "Expected a query with no half of a character"
  ),
  Schema.makeFilter(
    (query: string) => /\S/u.test(query) ? undefined : "Expected a query with something other than white space",
    { toJsonSchema: () => ({ pattern: String.raw`\S` }) }
  )
)

/**
 * Search the web: read a Search Backend's results pages for `query` and
 * return the results they list, as rich results, never the content of the
 * pages they link to, which is a Fetch's. Each results page is fetched as a
 * Fetch is, under the politeness limits of the backend's Site, in a Fresh
 * Session, or, for a first page read as the server sends it, in a Session
 * the backend keeps across Searches, when the Engine runs Xrio Browser
 * without a proxy, its cookies and cache, and the storage of the results
 * page's origin, cleared before each page. Through a proxy, each such page
 * takes a Fresh Session, with a sticky proxy session and an Exit IP check of
 * its own, which the proxy may answer with an earlier Session's Exit IP.
 *
 * That first page is read first without a browser, by the
 * Engine's own client, for a Search that names no country and no language
 * but English (`en`, `en-*`), on a backend whose page Xrio reads so
 * (`bing`), and for a query its classifier does not take for one asking for
 * a currency's conversion, the weather or a fact, whose answer boxes only
 * the page a browser gets holds: without a proxy, the client keeps one
 * connection to the backend's site across Searches; through one, it opens a
 * connection of its own for each page, through the proxy with the sticky
 * proxy session of the Session that showed the exit (below), so that the
 * page leaves from that Session's Exit IP while the proxy keeps that
 * session, and no proxy session is held open between pages. It sends a Windows desktop Chrome's
 * `user-agent` of the installed browser's version, whatever system the
 * Engine runs on, by the choice of Xrio's maintainer, asks
 * in US English, sends no cookie and keeps none, keeps to the Site's limits
 * as a page in the kept Session does, its interval counted from the moment
 * the request is sent, and reads the page only up to the end of its results
 * list. Its handshake and its HTTP/2 settings are Node's, not a browser's,
 * which a site can tell. The page's URL carries the exit's country, when
 * it is known, as the backend's own setting writes it, where the Search
 * names none of its own, and a language only where the Search names one, as
 * a browser's request for the page does; the site then chooses the page's
 * language, for a client that asks in US English. That exit is the one the
 * last Session showed, within five minutes and since the last page that
 * went unanswered on the network, learned from the Sessions that serve
 * pages, with none of the client's own. Through a proxy, that Session is
 * the last one that asked for no country. Until a Session has shown it, the
 * page is asked for in a Session. A page it reads that the site refuses, that cannot be read, that
 * says the search found nothing or that does not answer the query asked is
 * asked for in a Session, as above, in the same Search; one that holds
 * fewer results than the Search wants is
 * asked for as a browser builds it; either where the Search's time and the
 * Site's limits allow, as a site's `Retry-After` past the Search's time does
 * not, when that backend's try ends with that site's refusal, which ends a
 * Search that names its backend and sends one that names none from the
 * backend it started on to the other backend. But when a page it reads is
 * clean and holds fewer results than the Search wants, and the page a
 * browser then builds for it fails, as when it is about something else, the
 * site refuses it, or the Site's limits hold it past the Search's time, the
 * Search answers from the page it read; it then reads its later pages as
 * after any first page, and one of them that fails ends it with the results
 * it holds. After a page it reads that is no
 * results page, as a check the site asks a client to pass, every Search's
 * first page on that backend is asked for in a Session for ten minutes; after two in a row in
 * one language and country whose results are not about their queries, every
 * first page in that language and country is. A Search whose response uses
 * the client's first page has no sitelinks, on any query, may lack the
 * questions people also ask, has, on a query the classifier doesn't recognize
 * as an answer-box kind, no answer box, as for a weather query in another
 * language, such as `météo Paris`, and its related searches may be absent or
 * empty: the page the site sends such a client holds fewer of these than the
 * page it sends a browser; and a result's snippet may quote another passage
 * of its page than the page a browser gets quotes. That page's `meta` names
 * the client's connection as its Session, with `windows`, the operating
 * system its `user-agent` presents, and no `exitCountry`, in `http` Mode,
 * with one attempt, and `meta.cost` counts no browser time for it, and its
 * bytes up to where reading stopped; through a proxy, every byte the proxy
 * carried for it, priced as the proxy's traffic.
 *
 * The client reads `duckduckgo`'s first page too, on the same terms but
 * these. It reads the page the engine serves without scripts, whole, at most
 * ten results, with the region the page a browser builds would ask for, from
 * the Search's language, or else the one the engine reads from the Exit IP,
 * so that, without a proxy, it needs no Session to have shown the exit
 * first, wherever Sessions present; through one, it needs that Session's
 * sticky proxy session. That page shows no answer box, so a query its classifier
 * takes for one asking for a currency's conversion, the one answer box that
 * backend reads, is asked for as a browser builds it. A page it reads that
 * falls short is asked for as a browser builds it, in the same Search, since
 * that backend's page is never read as the server sends it in a Session. Its
 * results have no site name, date or sitelinks, a snippet may quote another
 * passage than the browser's page does, and its related searches are empty.
 * Each backend's pages hold the client back on their own: a page that is no
 * results page, or an answer of 2xx other than 200, as a check the site asks
 * a client to pass can come, holds that backend's first pages alone from the
 * client for ten minutes, and the other backend's still go to it. A backend
 * tried after another gives the client its share of the Search's time left,
 * not of its whole time.
 *
 * Every Search keeps the Site's interval, a quick follow-up included: a page
 * in the kept Session, as one in a Fresh Session or one read without a
 * browser, waits for the interval since its Site's last request began, and
 * keeps to the Site's other limits. What that
 * Session carries from one Search to the next is its open connections and the
 * browser's record of each host's transport security (HSTS), which no
 * clearing removes: an `http://` redirect onto a host that set it on an
 * earlier Search's page goes over `https`, as in any returning browser. Its
 * Fetch takes no action of the Retry Rules for a block of any kind, so that
 * a refused page is never asked for again in the same Session or Mode. A
 * page the site refused is never a result. One the site refused, read first
 * as the server sent it, in `http` Mode, is fetched once more as a browser
 * builds it, in a new Session, where the site's limits and the Search's time
 * allow. One a browser built that the site refused ends the Search with
 * `Blocked`, but for a Search that names no backend, which may then end
 * otherwise on the other backend, as `backend` says, and for one whose first
 * page, read as the server sent it, was clean and held fewer results than
 * `limit` asks, or, with no `limit`, was the search engine's full page with
 * fewer than five results beside its own answers: that page's results
 * answer in place of the refused one, and of any later page that fails.
 *
 * Decoding this schema leaves out any other field a request names, so an
 * interface decodes a request with `decodeSearchRequest`, which refuses it.
 */
export class SearchRequest extends Schema.Class<SearchRequest>("SearchRequest")({
  /**
   * What to search for, as a person types it into the search engine, up to
   * `maxSearchQueryLength` characters.
   */
  query: described(
    SearchQuery,
    `What to search for, up to ${maxSearchQueryLength} characters, with something other than white space`
  ),
  /**
   * How many results to return, from 1 to 50. Without it, a Search returns
   * the results its backend's first results page shows, at most 10, and
   * reads no other page. With it, the backend reads as many results pages as
   * it takes, and returns fewer when its results end first, or when a page
   * adds none it has not returned.
   */
  limit: Schema.optionalKey(
    described(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxSearchLimit })),
      `How many results to return, from 1 to ${maxSearchLimit}; fewer when the search has fewer. Without it, the first results page's results, at most ${searchLimitByDefault}`
    )
  ),
  /**
   * The country to search from: the Exit IP of each Session is in it, and
   * the backend is asked for that country's results.
   */
  country: Schema.optionalKey(
    described(CountryCode, "The country to search from, such as US: where the Exit IP is, and whose results to ask for")
  ),
  /** The language the backend is asked for results in. Without one, the backend's own choice. */
  language: Schema.optionalKey(
    described(SearchLanguage, "The language to ask for results in, such as en or pt-BR; without one, the backend's own")
  ),
  /**
   * The Search Backend to search with, and no other. Without one, the
   * backend the Engine's settings name, and no other, and without that, the
   * Engine's own, in which case a Search its site refuses, whose results
   * page cannot be read or, fetched once more, is not taken as an answer to
   * the query, as one with too few results for a first page or with results
   * about something else, or whose results page the site's limits, as a
   * refusal's `Retry-After` or the Engine's own interval between its
   * requests, hold past the time it has left, is tried once more on another
   * backend; the result's `meta.backend` says which answered.
   * Where the other backend's first results page is read without a browser,
   * it is also asked beside the first, by that read alone, once the first
   * has not answered within a short wait, but for a query whose results
   * page on the first shows a part only a browser's page holds; and in
   * full, whatever the query, once half the Search's time has passed
   * without an answer. The first backend to answer with results about the
   * query answers the Search, or else one with results about something
   * else; before half that time, the other answers while the first still
   * loads only with as many results as the Search wants. An error of the
   * Engine's own from either ends the Search. Once, of the Searches that
   * name none, start on the first and end while it is not held, the other
   * has answered two in a row with results, in time, the first having ended
   * without an answer the Searcher takes about the query, but for an end on
   * a page the site's limits held past the time left that the site had not
   * refused first, or not having ended yet once its page read without a
   * browser had been asked of its site, such Searches start on the other
   * for ten minutes, the first then asked beside it as the other is asked
   * beside the first otherwise, but for a query whose first results page
   * either backend reads only in a browser, and one that ends there without
   * results, but for an error of the Engine's own, is tried once more on
   * the first while it has time left.
   */
  backend: Schema.optionalKey(
    described(
      SearchBackendName,
      "The Search Backend to search with, and no other. Without one, the one the Engine's settings name, and no other, or else the Engine's own, in which case a Search its site refuses, whose results page cannot be read or, fetched once more, is not taken as an answer to the query, as one with too few results for a first page or with results about something else, or whose results page the site's limits, as a refusal's Retry-After or the Engine's own interval between its requests, hold past the time it has left, is tried once more on another backend; where that other backend's first results page is read without a browser, it is also asked for beside the first, but for a query whose results page on the first shows a part only a browser's page holds, and in full, whatever the query, once half the Search's time has passed without an answer; the first backend to answer with results about the query answers, or else one with results about something else; before half that time, the other answers while the first still loads only with as many results as the Search wants; once, of the Searches that name none, start on the first and end while it is not held, the other has answered two in a row with results, in time, the first having ended without an answer the Searcher takes about the query, but for an end on a page the site's limits held past the time left that the site had not refused first, or not having ended yet once its page read without a browser had been asked of its site, such Searches start on the other for ten minutes, the first then asked beside it as the other is asked beside the first otherwise, but for a query whose first results page either backend reads only in a browser, and one that ends there without results, but for an error of the Engine's own, is tried once more on the first while it has time left; the answer's meta.backend names the one that answered"
    )
  ),
  /**
   * How long the Search may take, in milliseconds, from 1,000 to 290,000,
   * 60,000 by default, every results page and attempt included. A Search
   * still running then ends with `Timeout`, but for one with a results page
   * still unanswered whose browser's network service, asked then, does not
   * answer, or was replaced for not answering during the Search: that one
   * ends with `Internal`, once the network service's 5 seconds to answer
   * have run out, or longer while a long message from the browser is still
   * arriving, and the browser is replaced. With less than 10 seconds, every
   * results page is read as a browser builds it. With 10 seconds or more,
   * the Fetch of a first page read first as the server sends it is given at
   * most a fifth of the time, and the page is read after it, so that a
   * Search whose browser pages would have ended within the time the page as
   * sent took, its Fetch and its reading, can end with `Timeout` where one
   * with no page as sent would have answered.
   */
  timeoutMs: timeoutMsField(
    "How long the Search may take, in milliseconds, every results page and attempt included. A Search still "
      + "running then ends with timeout, but for one with a results page still unanswered whose browser's network "
      + "service, asked then, does not answer, or was replaced for not answering during the Search: that one ends "
      + "with internal once the network service's 5 seconds to answer have run out, or longer while a long message "
      + "from the browser is still arriving, and the browser is replaced. A Search with less "
      + "than 10 seconds reads every results page as a browser builds it. With 10 seconds or more, the Fetch of a "
      + "first page read first as the server sends it, in http mode, is given at most a fifth of the Search's time, "
      + "and the page is read after it. A Search whose pages a browser builds would have ended within the time the "
      + "page as sent took, its Fetch and its reading, can then end with timeout where one that read no page as sent "
      + "would have answered"
  )
}) {}

/**
 * Decodes a Search as an interface receives it. A request that names a
 * field a Search does not take, as a misspelled option, fails with
 * `InvalidRequest` rather than running without it. The message names the
 * first problem and quotes no part of the query: it names a field a Search
 * takes, and says of any other that the request holds a field the contract
 * does not know, never its name, which is the caller's text and can hold
 * the query in any form. The query is not read for the refusal at all.
 */
export const decodeSearchRequest = Effect.fn("SearchRequest.decode")(
  requestDecoder(SearchRequest, new Set(Object.keys(SearchRequest.fields)))
)

/**
 * A URL a result gives: an `HttpUrl` written exactly as the URL parser
 * writes it, so that `new URL(url).href` is the text itself. Two readers
 * take a URL two ways only where it is written in a form the parser
 * rewrites: without `//` (`https:example.com`), with more slashes or a
 * backslash before the host, an IPv4 address in another notation
 * (`192.0.513`, which the parser reads as `192.0.2.1`), a host in another
 * script, which the parser encodes (`münchen.example`, read as
 * `xn--mnchen-3ya.example`), a character the parser drops, a default port,
 * a scheme or host in upper case, or no `/` after the host. A URL in the
 * parser's own form has one host for every reader, without a list of the
 * forms that have two. A backend gives each destination as the parser
 * writes it, which is its `href`.
 */
const ResultUrl = HttpUrl.check(
  Schema.makeFilter((url: string) =>
    URL.canParse(url) && new URL(url).href === url ? undefined : "Expected a URL written as a URL parser writes it"
  )
)

/** What a result's URL must be, as the document says it beside each field that holds one. */
const resultUrlRule =
  `${httpUrlRule}, written exactly as a WHATWG URL parser writes it, which is its href: its scheme and host in lower case, a host in another script encoded, no default port, and a / after the host`

/** A link a result shows under its own: a page of the same site the search engine picked out. */
export const Sitelink = Schema.Struct({
  title: described(Schema.String, "The link's text"),
  url: described(ResultUrl, `Where the link leads, unwrapped from the search engine's redirect: ${resultUrlRule}`)
})
export type Sitelink = typeof Sitelink.Type

/**
 * One result a results page lists, as a person sees it there: an organic
 * result, never an advertisement.
 */
export const SearchResult = Schema.Struct({
  /** The result's place among the Search's results, from 1. */
  position: described(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)), "The result's place, from 1"),
  /**
   * The page the result leads to, unwrapped from the search engine's
   * redirect, so that it is the page's own: an absolute http or https URL
   * with no user name or password, written as the URL parser writes
   * it (`ResultUrl`). A result or a sitelink whose link leads
   * anywhere else is left out.
   */
  url: described(
    ResultUrl,
    `The page the result leads to, unwrapped from the search engine's redirect: ${resultUrlRule}`
  ),
  title: described(Schema.String, "The result's title"),
  /** The URL or the breadcrumb the page shows for the result, which can differ from `url`. */
  displayedUrl: Schema.optionalKey(described(Schema.String, "The URL or breadcrumb the results page shows")),
  siteName: Schema.optionalKey(described(Schema.String, "The name of the site, when the results page shows one")),
  snippet: Schema.optionalKey(described(Schema.String, "The text the results page shows from or about the page")),
  /** The date the results page shows for the result, as it shows it. */
  date: Schema.optionalKey(described(Schema.String, "The date the results page shows, as it shows it")),
  sitelinks: Schema.optionalKey(
    described(Schema.NonEmptyArray(Sitelink), "The links of the same site the results page shows under it")
  )
})
export type SearchResult = typeof SearchResult.Type

/**
 * What a Search found: its results, and what the results page showed beside
 * them, as text. The extras, an answer box, questions people also ask,
 * related searches and a result's sitelinks, come only when the page the
 * backend sent carries them. A backend may send a page with its results
 * alone, and the Search then returns those results without them.
 */
export const SearchData = Schema.Struct({
  results: described(
    Schema.Array(SearchResult).check(Schema.isMaxLength(maxSearchLimit)),
    "The results, in the order the results pages list them; none when the search found none"
  ),
  /**
   * The query the results are for, when the search engine's first results
   * page said it shows results for a corrected spelling of the query asked,
   * as it does for a typing slip. The results then begin with that page's,
   * and any later page's follow. When the Search set that page aside for
   * holding fewer results than it wants, they begin with those of the page a
   * browser built in its place, which were judged against that spelling
   * whether or not the browser's page names it too. It is the
   * spelling the page names, in Unicode's NFKC form, which writes a
   * full-width letter as its plain one, with each word the page did not
   * correct written as the query wrote it, in that form, or all in lowercase
   * when the query was written with no lowercase letter. It never names a
   * different query: where a page names one, not a spelling of the one
   * asked, this is absent. Absent too when the results are for the query as
   * asked.
   */
  correctedQuery: Schema.optionalKey(
    described(
      Schema.NonEmptyString,
      "The corrected spelling of the query that the results are for, taken from the search engine's first results page; absent when the results are for the query as asked"
    )
  ),
  /** The answer the first results page shows above the results, when it shows one. */
  answerBox: Schema.optionalKey(
    described(Schema.String, "The answer the results page shows above the results, as text")
  ),
  peopleAlsoAsk: described(
    Schema.Array(Schema.String),
    "The questions the results page lists as ones people also ask"
  ),
  relatedSearches: described(Schema.Array(Schema.String), "The searches the results page lists as related")
})
export type SearchData = typeof SearchData.Type

/**
 * The Verdict of a results page a Search answers from: `ok`. A page the site
 * refused, or one that could not be read, gives no results.
 */
export const SearchPageVerdict = Verdict.pick(["ok"])
export type SearchPageVerdict = typeof SearchPageVerdict.Type

/**
 * How one results page was read, as a Fetch's `meta` says it of its page:
 * the site's status, the Verdict, the Mode, the Session and the attempts.
 */
export const SearchPageMeta = Schema.Struct({
  status: Meta.fields.status,
  verdict: described(SearchPageVerdict, "What the Engine made of the results page: ok, as any page answered from is"),
  mode: Meta.fields.mode,
  session: Meta.fields.session,
  attempts: Meta.fields.attempts
})
export type SearchPageMeta = typeof SearchPageMeta.Type

/** How a Search's results were obtained. */
export const SearchMeta = Schema.Struct({
  requestId: RequestId,
  /** The Search Backend whose results pages gave the results. */
  backend: described(SearchBackendName, "The Search Backend that answered"),
  /**
   * Each results page the Search read on that backend, in the order it read
   * them, one at least, as for a search that found nothing, and one alone for
   * a request with no `limit`. At most one for each result it may return,
   * `maxSearchLimit`: a backend reads the next page only while it has fewer
   * results than the request's `limit`, and each page it reads past the first
   * follows one that added at least one result it had not returned.
   */
  pages: described(
    Schema.NonEmptyArray(SearchPageMeta).check(Schema.isMaxLength(maxSearchLimit)),
    "How each results page was read, in order"
  ),
  timingsMs: described(
    Schema.Struct({
      total: described(Schema.Finite, "How long the Search took, in milliseconds, until its result was made")
    }),
    "How long the Search took"
  ),
  /**
   * What the Search cost, as a Fetch's `cost` counts it, over the attempts
   * of every results page's Fetch, on each backend it tried, that had ended
   * when it answered: a Fetch stopped as another backend answered, or as a
   * page read first answered in place of the page a browser builds, counts
   * nothing, its earlier attempts included.
   */
  cost: described(
    Cost,
    "What the Search cost, the attempts of every results page's request on every backend it tried counted, but for a request stopped as another backend answered or as a page read first answered in its place"
  )
})
export type SearchMeta = typeof SearchMeta.Type

/** The result of a Search: what it found in `data`, and how in `meta`. */
export const SearchResponse = Schema.Struct({
  data: described(SearchData, "The results, and what the results page showed beside them"),
  meta: described(SearchMeta, "How the results were obtained")
})
export type SearchResponse = typeof SearchResponse.Type
