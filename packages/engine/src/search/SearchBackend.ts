// SPDX-License-Identifier: AGPL-3.0-only
import type { Content } from "@xrio-dev/content"
import type { Result } from "effect"
import type { Action, CountryCode, ResolvedMode, SearchBackendName, SearchLanguage } from "xrio-contract"

/**
 * One results page a Search asks a backend for: the query as the caller
 * wrote it, which page, from 0, and the country and language the results are
 * for, when the caller named them.
 */
export interface PageQuery {
  readonly query: string
  readonly page: number
  readonly country?: CountryCode | undefined
  /** A language, such as `en` or `pt-BR`, as the caller gave it. */
  readonly language?: SearchLanguage | undefined
}

/** A link of a sitelink, as the results page shows it. */
export interface PageSitelink {
  readonly title: string
  /** The link's `href` as the page wrote it, before it is unwrapped. */
  readonly link: string
}

/** An organic result as the results page shows it, its links not yet unwrapped. */
export interface PageResult {
  readonly title: string
  /** The title's `href` as the page wrote it, before it is unwrapped. */
  readonly link: string
  /** The URL or breadcrumb the page shows under or beside the title. */
  readonly displayedUrl?: string | undefined
  /** The site's name, where the page shows one apart from its URL. */
  readonly siteName?: string | undefined
  readonly snippet?: string | undefined
  /**
   * The date the page shows for the result, as it shows it, such as "Mar 3,
   * 2026" or "2 days ago": a relative date in the page's language cannot be
   * turned into a time without guessing the moment and the language it was
   * written for.
   */
  readonly date?: string | undefined
  readonly sitelinks: ReadonlyArray<PageSitelink>
}

/** What the page shows beside its organic results, as text, each part empty or absent where it shows none. */
export interface PageExtras {
  readonly answerBox?: string | undefined
  readonly peopleAlsoAsk: ReadonlyArray<string>
  readonly relatedSearches: ReadonlyArray<string>
}

/**
 * A results page as its Fetch answered it: its HTML, its URL after any
 * redirect, whether a browser built it, and what its actions' scripts
 * returned.
 */
export interface FetchedPage {
  readonly html: string
  /** The page's URL after any redirect, which its relative links resolve against. */
  readonly url: URL
  /**
   * Whether the page is read as a browser running scripts shows it, as for
   * one a browser built, rather than as one with scripting off shows the
   * page the server sent.
   */
  readonly scripting: boolean
  /** The values the scripts among its actions returned, in their order: none for a page without them. */
  readonly scripts: ReadonlyArray<unknown>
}

/**
 * Why a backend read a results page as degraded by what the page shows of
 * itself: the search engine reached it by redirecting its first load
 * (`redirected`), or it shows it answered another query than the one asked
 * (`otherQuery`). Its results are judged apart, by the Searcher
 * (`Topic.ResultsDegradation`).
 */
export type PageDegradation = "redirected" | "otherQuery"

/**
 * What a backend read on a results page: its organic results, at least
 * one, with the page's extras and whether another page follows; that the
 * page says the search found nothing, with what it shows beside that, as
 * related searches; that the page cannot be trusted to answer the query
 * asked, for the reason given, as one the search engine answered for
 * another query, or with decoys, can be, which the Searcher asks for once
 * more; or that it is none of these, as a page whose markup changed is. The
 * last is never read as "nothing found", so that a backend that no longer
 * understands its page fails, rather than answering every search with no
 * results.
 */
export type PageReading =
  | {
    readonly _tag: "Results"
    readonly results: readonly [PageResult, ...Array<PageResult>]
    readonly extras: PageExtras
    readonly hasNextPage: boolean
  }
  | { readonly _tag: "NoResults"; readonly extras: PageExtras }
  | { readonly _tag: "Degraded"; readonly reason: PageDegradation }
  /** `reason`, when given, says why, as a page that stopped showing more results when its actions asked. */
  | { readonly _tag: "Unrecognized"; readonly reason?: string }

/**
 * The operators a search engine reads in a query, as the judgment of its
 * results reads a word that uses one: a word that uses one of `filters`, as
 * `site:amtrak.com`, says which pages answer rather than what they are
 * about, and is no word of the query's topic; a word that uses one of
 * `texts`, as `intitle:night`, names text the results hold, and is its
 * value; and, with `exclusion`, a word that starts with `-` excludes the
 * pages that hold it, and is no word of the topic either. Each operator is
 * its name, lowercased, without its colon.
 */
export interface QueryOperators {
  readonly filters: ReadonlySet<string>
  readonly texts: ReadonlySet<string>
  readonly exclusion: boolean
}

/**
 * A search engine that Search can query: how its results page's URL is
 * built, in which Mode the page is fetched, with which actions, how the page
 * is read, and how a link the page wraps is unwrapped.
 *
 * The parts are kept apart, rather than one call that searches, so that each
 * is a pure function a test can hold to a hand-written page, and the Fetch,
 * with its Retry Rules, its politeness limits and its Verdict, its paging and
 * the rules every backend shares, such as leaving out a link that is not an
 * `http` or `https` URL, stay in the Searcher, once. Every backend reads a
 * results page in HTML, which `read` parses itself, so that a parsed page's
 * types, which are a browser's, stay with the code that reads it, and the
 * rest of the Engine, which runs where no browser's globals exist, cannot
 * name them. A backend of another kind, such as one that reads a search
 * engine's API, would need its answer's body rather than its HTML, and so
 * another input to `read`.
 */
export interface SearchBackend {
  /** The name a request or the Engine's setting gives it by. */
  readonly name: SearchBackendName
  /**
   * The Mode its results page is fetched in, as measured: one whose page
   * holds its results as the server sends it is read in `http`, and one
   * that builds them with scripts in `headless`.
   */
  readonly mode: ResolvedMode
  /** The results page's URL for `query`. */
  readonly pageUrl: (query: PageQuery) => URL
  /**
   * The actions the page's Fetch runs before the page is read, given how
   * many results the Search still wants, at least 1, as a page that shows
   * more results when a button is pressed needs, rather than another URL;
   * none if not given. They run once the page's Verdict is no block, so the
   * Retry Rules act on the page as it loaded, and, once the first that sends
   * input has begun, a script among them, on nothing after, as for any Fetch
   * with actions.
   */
  readonly pageActions?: (wanted: number) => ReadonlyArray<Action>
  /**
   * Reads a results page of `query`, at its URL after any redirect. Parsed
   * as `parseDocument` parses a page, one nested too deep, or with too many
   * elements, fails as that says.
   */
  readonly read: (page: FetchedPage, query: PageQuery) => Result.Result<PageReading, Content.PageRefused>
  /**
   * The destination of a link the page wrote as `href`, resolved against
   * `pageUrl`: taken out of the backend's redirect link when it holds it,
   * and otherwise the link itself; `undefined` for a link that cannot be
   * read as a URL, or a redirect link whose destination cannot.
   */
  readonly unwrap: (href: string, pageUrl: URL) => URL | undefined
  /**
   * The operators the search engine reads in a query, by which the results
   * of a page are judged on the query's topic alone; none if not given, so
   * that every word of the query is of its topic.
   */
  readonly operators?: QueryOperators
}
