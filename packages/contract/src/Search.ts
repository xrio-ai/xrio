// SPDX-License-Identifier: MIT
import { Effect, Schema } from "effect"
import { CountryCode, HttpUrl, httpUrlRule, RequestId, Verdict } from "./Common.ts"
import { requestDecoder } from "./Decoding.ts"
import { Cost, Meta } from "./FetchMeta.ts"
import { described } from "./Field.ts"

/**
 * The search engines whose results pages a Search can read, each a Search
 * Backend, by name, in alphabetical order. The Engine has a backend of its
 * own that a Search takes when neither the request nor the Engine's settings
 * name one.
 */
export const SearchBackendName = Schema.Literals(["bing", "duckduckgo", "google"])
export type SearchBackendName = typeof SearchBackendName.Type

/**
 * The most characters of a Search's query: 512, each Unicode code point
 * counted once, as JSON Schema's `maxLength` counts them, so that the
 * document and the decoder take the same queries. The query goes into a
 * results page's URL, where a character takes up to four bytes in UTF-8 and
 * three characters for each byte once percent-encoded, so that 512 of them
 * stay within the 8 KiB that many web servers take for a request's first
 * line.
 */
export const maxSearchQueryLength = 512

/** The most results one Search returns. */
export const maxSearchLimit = 50

// Each default, written once, as `Fetch.ts` writes its own.
const limitByDefault = 10
const timeoutMsByDefault = 60_000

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

const queryTooLong = `Expected a query of at most ${maxSearchQueryLength} characters`

/**
 * A query held to `maxSearchQueryLength` characters. A code point takes one
 * or two of JavaScript's UTF-16 code units, so a string of more than twice
 * the bound is refused by its `length` alone, before its code points are
 * counted, and no check reads more than that many code units of it.
 */
const isQueryLength = Schema.makeFilter(
  (query: string) => {
    if (query.length > 2 * maxSearchQueryLength) return queryTooLong
    let codePoints = 0
    // A code point past U+FFFF takes two code units; a lone half of one, one.
    for (let at = 0; at < query.length; at += (query.codePointAt(at) ?? 0) > 0xffff ? 2 : 1) codePoints += 1
    return codePoints > maxSearchQueryLength ? queryTooLong : undefined
  },
  { toJsonSchema: () => ({ maxLength: maxSearchQueryLength }) }
)

/**
 * The query's two checks of its characters as one pattern, which the
 * document gives, since JSON Schema has no check of a string's being well
 * formed: a character other than white space, as `\S` reads it, and no half
 * of a character, each code unit of a surrogate pair's range in a pair. It
 * reads alike whether a validator reads it by code units or, in Unicode mode,
 * by code points, where a lone half is a code point of the range on its own.
 */
const queryCharacters = String.raw`^(?=[\s\S]*\S)(?:[^\uD800-\uDFFF]|[\uD800-\uDBFF][\uDC00-\uDFFF])*$`

/**
 * A query with something to search for, checked in this order, each check
 * after the length's reading no more than it allows: not empty; within
 * `maxSearchQueryLength`; well formed, with no half of a character, which
 * no URL can carry, so that a results page's URL is never made of another
 * query; and with a character other than white space, as `\S` reads it. The
 * document gives the last two as one pattern (`queryCharacters`).
 */
const SearchQuery = Schema.String.check(
  Schema.isMinLength(1, { message: "Expected a query" }),
  isQueryLength,
  Schema.makeFilter(
    (query: string) => query.isWellFormed() ? undefined : "Expected a query with no half of a character",
    { toJsonSchema: () => ({ pattern: queryCharacters }) }
  ),
  Schema.makeFilter((query: string) =>
    /\S/u.test(query) ? undefined : "Expected a query with something other than white space"
  )
)

/**
 * Search the web: read a Search Backend's results pages for `query` and
 * return the results they list, as rich results, never the content of the
 * pages they link to, which is a Fetch's. Each results page is fetched as a
 * Fetch is, in a Fresh Session, under the Retry Rules and the politeness
 * limits of the backend's Site. A page the site refused is never a result:
 * when the Retry Rules have no attempt left for it, the Search ends with
 * `Blocked`, unless it is tried once more on another backend, as `backend`
 * says, in which case the Search ends as that backend's does.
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
   * How many results to return, from 1 to 50, 10 by default. The backend
   * reads as many results pages as it takes, and returns fewer when its
   * results end first.
   */
  limit: described(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxSearchLimit })),
    `How many results to return, from 1 to ${maxSearchLimit}; fewer when the search has fewer`,
    { default: limitByDefault }
  ).pipe(
    Schema.withDecodingDefault(Effect.succeed(limitByDefault)),
    Schema.withConstructorDefault(Effect.succeed(limitByDefault))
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
   * backend the Engine's settings name, and without that, the Engine's
   * own; a Search on the Engine's own backend whose attempts the site
   * refuses, every one the Retry Rules give it, is tried once more on
   * another backend, and the result's `meta.backend` says which answered.
   * A backend named here or in the settings is the only one tried.
   */
  backend: Schema.optionalKey(
    described(
      SearchBackendName,
      "The Search Backend to search with, and no other. Without one, the one the Engine's settings name, or else the Engine's own, which is tried once more on another backend when its site refuses every attempt"
    )
  ),
  /**
   * How long the Search may take, in milliseconds, from 1,000 to 300,000,
   * 60,000 by default, every results page and attempt included. A Search
   * still running then ends with `Timeout`.
   */
  timeoutMs: described(
    Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: 300_000 })),
    "How long the Search may take, in milliseconds, every results page and attempt included",
    { default: timeoutMsByDefault }
  ).pipe(
    Schema.withDecodingDefault(Effect.succeed(timeoutMsByDefault)),
    Schema.withConstructorDefault(Effect.succeed(timeoutMsByDefault))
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

/** What a Search found: its results, and what the results page showed beside them, as text. */
export const SearchData = Schema.Struct({
  results: described(
    Schema.Array(SearchResult).check(Schema.isMaxLength(maxSearchLimit)),
    "The results, in the order the results pages list them; none when the search found none"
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
   * them, one at least, as for a search that found nothing. At most one for
   * each result it may return, `maxSearchLimit`: a backend reads the next
   * page only while it has fewer results than the request's `limit`, and each
   * page it reads past the first follows one that gave at least one result.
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
   * What the Search cost, as a Fetch's `cost` counts it, over every
   * attempt of every results page, on each backend it tried.
   */
  cost: described(Cost, "What the Search cost, every attempt on every backend it tried counted")
})
export type SearchMeta = typeof SearchMeta.Type

/** The result of a Search: what it found in `data`, and how in `meta`. */
export const SearchResponse = Schema.Struct({
  data: described(SearchData, "The results, and what the results page showed beside them"),
  meta: described(SearchMeta, "How the results were obtained")
})
export type SearchResponse = typeof SearchResponse.Type
