// SPDX-License-Identifier: AGPL-3.0-only
import type { CountryCode, ResolvedMode, SearchBackendName, SearchLanguage } from "@xrio/contract"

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
 * What a backend read on a results page: its organic results, at least
 * one, with the page's extras and whether another page follows; that the
 * page says the search found nothing, with what it shows beside that, as
 * related searches; that the page did not answer the
 * query asked, as one the search engine answered for another query can be,
 * which the Searcher asks for once more; or that it is neither, as a page
 * whose markup changed is. The last is never read as "nothing found", so
 * that a backend that no longer understands its page fails, rather than
 * answering every search with no results.
 */
export type PageReading =
  | {
    readonly _tag: "Results"
    readonly results: readonly [PageResult, ...Array<PageResult>]
    readonly extras: PageExtras
    readonly hasNextPage: boolean
  }
  | { readonly _tag: "NoResults"; readonly extras: PageExtras }
  | { readonly _tag: "Unanswered" }
  | { readonly _tag: "Unrecognized" }

/**
 * A search engine that Search can query: how its results page's URL is
 * built, in which Mode the page is fetched, how the page is read, and how a
 * link the page wraps is unwrapped.
 *
 * The parts are kept apart, rather than one call that searches, so that each
 * is a pure function a test can hold to a hand-written page, and the Fetch,
 * with its Retry Rules, its politeness limits and its Verdict, its paging and
 * the rules every backend shares, such as leaving out a link that is not an
 * `http` or `https` URL, stay in the Searcher, once. Every backend reads a
 * results page in HTML, which `read` is given parsed; a backend of another
 * kind, such as one that reads a search engine's API, would need the body
 * itself, and so another input to `read`, since parsing an answer as HTML
 * changes what it says.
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
  /** Reads a results page, parsed as `document`, whose URL, after any redirect, is `pageUrl`. */
  readonly read: (document: Document, pageUrl: URL) => PageReading
  /**
   * The destination of a link the page wrote as `href`, resolved against
   * `pageUrl`: taken out of the backend's redirect link when it holds it,
   * and otherwise the link itself; `undefined` for a link that cannot be
   * read as a URL, or a redirect link whose destination cannot.
   */
  readonly unwrap: (href: string, pageUrl: URL) => URL | undefined
}
