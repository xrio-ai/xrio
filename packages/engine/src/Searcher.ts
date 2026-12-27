// SPDX-License-Identifier: AGPL-3.0-only
import { Content } from "@xrio-ai/content"
import { Cause, Clock, Context, Deferred, Effect, Exit, Fiber, Layer, Option, Result, Schema, type Scope } from "effect"
import { randomUUID } from "node:crypto"
import {
  type Action,
  ActionFailed,
  Blocked,
  type Cost as FetchCost,
  type CountryCode,
  FailureMeta,
  FetchRequest,
  type FetchResponse,
  ForbiddenTarget,
  HttpUrl,
  Internal,
  InvalidRequest,
  NavigationFailed,
  RetryRules,
  SearchBackendName,
  type SearchData,
  type SearchLanguage,
  searchLimitByDefault,
  type SearchPageMeta,
  type SearchRequest,
  type SearchResponse,
  SearchResult,
  type Sitelink,
  Timeout
} from "xrio-contract"
import * as Cost from "./Cost.ts"
import {
  browserStalled,
  Fetcher,
  type FetchError,
  type LentSession,
  type LentSessionOptions,
  pageDeadlineBy
} from "./Fetcher.ts"
import * as Monotonic from "./Monotonic.ts"
import * as PageClient from "./PageClient.ts"
import { type NoTurnInTime, Politeness } from "./Politeness.ts"
import type { Route } from "./Relay.ts"
import { backends, backendsByDefault } from "./search/Backends.ts"
import type {
  PageDegradation,
  PageExtras,
  PageQuery,
  PageReading,
  PageResult,
  ReadsWithoutBrowser,
  SearchBackend
} from "./search/SearchBackend.ts"
import * as Topic from "./search/Topic.ts"
import * as SearchSessions from "./SearchSessions.ts"
import * as SessionPool from "./SessionPool.ts"
import * as Site from "./Site.ts"
import * as TimeLimit from "./TimeLimit.ts"
import * as Verdict from "./Verdict.ts"

/**
 * How long every Search's first page on a backend is asked for in a Session
 * after a page of that backend read without a browser that was no results
 * page, as a check the site asks a client to pass: such a page comes back
 * for the same requests from the same exit, and each would cost its Search
 * the time of a request the site did not answer with results, and show the
 * site another. Another backend's site asks no such check of it, so its
 * pages are still read without a browser.
 */
export const withoutBrowserHeldForMs = 10 * 60_000

/**
 * How many pages read without a browser for one market, the language and
 * country their URL carries, the Searcher's own reading rejects in a row as
 * not about the query (`offTopic`, `decoys`) before that market's first pages
 * are asked for in a Session for `withoutBrowserHeldForMs`: as measured, in some
 * markets the backend answers that request with results about something else
 * on nearly every query, and each such page costs its Search the request's
 * time before its Session. One such page in a market whose pages read clean
 * is a query's own, and holds nothing.
 */
export const marketHeldAfter = 2

/**
 * How many Searches that name no backend in a row the Engine's next backend
 * answers with results, the first having answered them badly, before
 * Searches that name none start on the next backend for
 * `firstBackendHeldForMs`: the first's site having refused them, their pages
 * being ones it could not read or that did not answer their queries
 * (`nextBackendMayAnswer`), or the next answering before the first did,
 * the first's request for its page read without a browser having gone out
 * to its site (`nextBackendAfterMs`).
 * Where the first backend's site answers an exit badly, each such Search
 * spends a request, and often a Session, on that backend before the next
 * answers it. One such Search between Searches the first backend answers is
 * a query's own, and holds nothing. Every other Search that names none
 * starts the count again, whatever it ended with: one the first backend
 * answers, one the next answers with no results or ends with any error,
 * `Timeout` among them, one that fell only because its Site's limits held
 * its page past its time (`PageHeld`), which the Engine's own interval
 * between a Site's requests can do with no answer from the site, and one the
 * next answered while the first's client still waited for its Site's turn.
 * One that ends once the first is held counts toward no later hold.
 */
export const firstBackendHeldAfter = 2

/**
 * How long Searches that name no backend start on the Engine's next backend
 * once its first is held (`firstBackendHeldAfter`), before the first is tried
 * first again. Only a query whose first page both backends read without a
 * browser (`readsWithoutBrowserOf`) starts on the next: the Searches that
 * hold the first are answered so, and say nothing of a query either backend
 * answers only in a browser, as one in another language, or one whose page
 * on the first holds a part only a browser's page holds, as an answer box,
 * which keeps the Engine's own order. The first is the held Searches' other
 * backend meanwhile: asked as the next backend is (`nextBackendAfterMs`,
 * `nextBackendInFullShare`), and once the next ends with any error but one
 * of the Engine's own, or with an answer with no results, while time is left
 * (`heldFirstMayAnswer`), so that a Search the next backend cannot answer is
 * still tried there.
 */
export const firstBackendHeldForMs = 10 * 60_000

/**
 * How long a Search that names no backend waits for the backend it starts
 * on, while that backend's first page is read without a browser, before it
 * asks the Engine's other backend too, when the other would read its first
 * page so (`pageWithoutBrowserOf`), a request that takes no Session: long enough
 * that a Search the first backend's page read so answers asks no other
 * backend on nearly every such Search, and short beside the time the first
 * backend's page in a Session takes. Once the first backend's try goes past
 * its page read without a browser, to a page in a Session or one a browser
 * builds, the other is asked at once, without waiting the rest. Whichever
 * backend first answers with results gives the Search's answer, and the
 * other's try is stopped; but the other's page read so answers before the
 * first's try has ended only with as many results as the Search wants, as
 * the first's own page read so answers only a Search it fills, unless the
 * other was asked in full since (`nextBackendInFullShare`). While both are
 * asked, a page a browser built on either answers over the other's only
 * when it is about the query, as a page read without a browser is judged
 * (`Topic.degradationOf`); one about something else answers only when the
 * other gives no results.
 */
export const nextBackendAfterMs = 200

/**
 * The share of a Search's time after which a Search that names no backend,
 * its first backend not having answered, asks the Engine's other backend in
 * full beside it, its pages in a Session and those a browser builds
 * included: so that a first backend whose page stalls, as a browser's load
 * that never ends, leaves the other the rest of the Search's time, rather
 * than running the Search out of time without asking it. Half, so that the
 * other has as long as the first had alone. From then on, the other's answer
 * with results gives the Search's answer however many results it holds, as
 * long as the first has not answered; before then, only one with as many as
 * the Search wants does (`nextBackendAfterMs`).
 */
export const nextBackendInFullShare = 1 / 2

/**
 * How long what a Session showed of the exit is asked with: a Direct exit
 * moves only when the machine's network does, which a page that goes
 * unanswered also tells, and a Search after it asks in a Session, which
 * shows it again. Through a Proxy Source, the Session's sticky session keeps
 * its Exit IP for some minutes after it was checked, which a proxy may end
 * sooner, as a page that goes unanswered also tells.
 */
export const exitMaxAgeMs = 5 * 60_000

/**
 * Whether a Search's language is one the Engine's own client asks a page in:
 * none, or English, as `en` or `en-GB`. The client asks in US English, so a
 * page for another language, whose answer the browser's page gives in that
 * language, is asked for in a Session.
 */
const inEnglish = (language: SearchLanguage | undefined) =>
  language === undefined || language === "en" || language.startsWith("en-")

/** The least time a page's Fetch can be given (`FetchRequest.timeoutMs`). */
const minPageTimeMs = 1_000

/**
 * How long before a Search's end a first page read as the server sent it,
 * held to answer in place of the pages a browser builds (`readPage`), answers
 * when they have not: the Search ends any answer it gives at its end or past
 * it with `Timeout`, and its own steps after its last page take far less.
 * The pages a browser builds keep the Search's whole time but this, and one
 * still loading then is stopped, the network service of its browser not
 * asked, which a Search that ends at its time asks.
 */
const heldAnswerMs = 200

/**
 * The `timeoutMs` of the Fetch of a page as the server sends it, asked for at
 * `from`, which must end by `until`: what is left until then, rounded down so
 * that the Fetch is given no more than its share, and at least the least
 * time a Fetch can be given, which the Search's own time cuts short.
 */
const sentTimeoutMs = (until: Monotonic.Moment, from: Monotonic.Moment) =>
  Math.max(Math.floor(until - from), minPageTimeMs)

/**
 * The least time a Search needs for its first page to be asked for as the
 * server sends it. A page as sent that is set aside leaves the browser's
 * page only the time it did not take, which a shorter Search could not
 * spare, so such a Search asks for every page as a browser builds it. Its
 * share of this least time (`sentPageShare`), 2 seconds, is at least the
 * least time a Fetch can be given (`minPageTimeMs`), so that the page as
 * sent's Fetch is never given more than its share.
 */
const leastSentPageSearchMs = 10_000

/**
 * The share of a Search's time the Fetch of a page asked for as the server
 * sends it is given as its own, so that at least the rest, less the page's
 * reading, is left for the pages a browser builds.
 */
const sentPageShare = 1 / 5

/**
 * How `backend` reads `query`'s page without a browser, when the query is
 * one it reads so: a first page, of a Search that has the time to set such
 * a page aside (`leastSentPageSearchMs`), wants no more results than that
 * page holds, and names no country, which the client's exit, a Session's
 * that named none, cannot give it, and no language but English, which the
 * client asks in, whose query uses no search syntax and holds nothing on
 * the backend's page that a page read so lacks (`needsBrowser`).
 */
const readsWithoutBrowserOf = (backend: SearchBackend, query: PageQuery, wanted: number, time: SearchTime) => {
  const reads = backend.readsWithoutBrowser
  return reads !== undefined && query.page === 0 && time.timeoutMs >= leastSentPageSearchMs &&
      !Topic.usesSyntax(query.query) && query.country === undefined && inEnglish(query.language) &&
      wanted <= reads.holds && !reads.needsBrowser(query.query)
    ? reads
    : undefined
}

/**
 * How a results page is asked for: as the server sends it, read in `http`
 * Mode (`sent`) or by the Engine's own client, without a browser
 * (`withoutBrowser`), or as a browser builds it, in the backend's Mode (`built`).
 */
type Ask = "sent" | "withoutBrowser" | "built"

/**
 * A results page as its Fetch, or the Engine's own client, answered it:
 * its HTML, its URL after any redirect, what its actions' scripts returned,
 * and how it was read.
 */
interface AnsweredPage {
  readonly html: string | undefined
  readonly url: string
  readonly scripts: ReadonlyArray<unknown>
  readonly meta: Pick<FetchResponse["meta"], "status" | "verdict" | "mode" | "session" | "attempts">
}

/**
 * The Retry Rules of every results page: no action for a block of any kind,
 * so that a page the site refused goes on at once to the Search's next step
 * (`readPage`), in a new Fetch and so a new Session, or to the next backend.
 * A page asked for as the server sends it is then asked for as a browser
 * builds it, rather than again in `http` Mode, which runs no check a site's
 * page holds; one a browser built is not asked for again in the same Mode
 * after the default rules' waits, which the Search's time could not spare:
 * a refusal there waited out three 15-second waits and then the page's
 * whole time before the Search could go on. A page whose check would pass
 * by itself, which reads as `challenge`, and may read as `blocked` or
 * `captcha` until it does, is not waited on either, so that such a page
 * gives the next step's answer, or the next backend's, where a short wait
 * could have given this one's. As measured, of 1,082 attempts at results
 * pages on two exits, none ended `challenge` or `captcha`, and 7 ended
 * `blocked`; all 60 pages a browser built ended `ok`. No wait was taken, so
 * none could be shown to save a Search.
 *
 * An empty results page is escalated from `http` and taken no further: no
 * wait for a browser's page to fill, nor a new Session after it, which the
 * default `empty` rule takes: either could spend up to the whole of a
 * short Search's time, which the next backend's page needs.
 */
const resultsPageRetryRules = new RetryRules({ challenge: [], blocked: [], captcha: [], empty: ["escalate"] })

/**
 * Why a results page asked for as the server sends it is asked for again as
 * a browser builds it: it is degraded, by what it shows of itself or by its
 * results; it says the search found nothing, which only a page a browser
 * built may say (`unconfirmedNoResults`); it holds fewer results than the
 * Search wants, which a page a browser built answers on the ranking its later
 * pages continue (`unfilled`); the site refused it (`blocked`); it cannot be
 * read (`unreadable`); its Fetch could not load it (`navigationFailed`); or
 * its Fetch ran out of its own time, its share of the Search's (`overdue`).
 */
type Escalation =
  | PageDegradation
  | Topic.ResultsDegradation
  | "unconfirmedNoResults"
  | "unfilled"
  | "blocked"
  | "unreadable"
  | "navigationFailed"
  | "overdue"

/** A Search's time: when it must end, on the monotonic clock, and the limit that gave it. */
interface SearchTime {
  readonly deadline: Monotonic.Moment
  readonly timeoutMs: number
}

/**
 * One Search's try on a backend as it runs: the Search's time, its request's
 * id, whether it reads its first page alone, the cost of every Fetch the try
 * has taken, its own, since a Search's tries on two backends can run at
 * once, and what it runs before it goes past its page read without a
 * browser.
 */
interface SearchRun {
  readonly time: SearchTime
  readonly requestId: string
  /**
   * Whether the Search reads its backend's first results page alone, as one
   * whose request gives no `limit` does, so that no later page follows it.
   */
  readonly firstPageOnly: boolean
  /** The cost of each of the try's results pages' Fetches, as it answered or failed. */
  readonly spent: Array<FetchCost>
  /**
   * Run before the try asks for a page the Engine's own client did not
   * read, in a Session or as a browser builds it. For the try a Search
   * starts on, it tells the Search so, which then asks its other backend
   * without waiting out `nextBackendAfterMs`; for the try on that other
   * backend, asked beside the first, it waits for the first's try to end so
   * that this one may answer, or for the other to be asked in full
   * (`nextBackendInFullShare`), the try being stopped otherwise, so that a
   * Search asks no page of its second backend in a browser that it would
   * not have asked before. Gives whether the try was asked early, beside
   * the first by its client alone, before the Search would have asked it.
   */
  readonly beyondClient: Effect.Effect<boolean>
  /** Told once the client's request for the try's page has gone out to its site. */
  readonly clientSent: () => void
  /**
   * The query a Search's first page answered (`Topic.queryAnswered`), when
   * that page, read as the server sent it, answered in place of the one a
   * browser built, which failed (`readPage`), or is held to answer if it
   * fails: the page a browser builds in its place, and each later page a
   * browser builds after it, is then held to every check a page read as the
   * server sent it is, its search box read (`FetchedPage.judgedAsSent`) and its results
   * judged against this query (`Topic.degradationOf`), so that no page about
   * another query joins the results.
   */
  readonly judgesBuiltPagesAgainst?: string
}

/**
 * A Search's answer on one backend: its data, how each results page it read
 * was read, what its first page showed beside its results that tells the
 * search engine's full page (`Topic.PageSigns`), and the query its first
 * page said its results are for, when that page named a corrected spelling
 * of the query (`PageReading`).
 */
interface BackendAnswer {
  readonly data: SearchData
  readonly pages: SearchResponse["meta"]["pages"]
  readonly signs: Topic.PageSigns
  /**
   * The query the first page's own notice named, which alone the choice
   * between backends reads (`aboutQuery`).
   */
  readonly correctedQuery?: string
  /**
   * The query the answer names as the one its results are for: the first
   * page's own notice's, or, for the page a browser built in place of a held
   * page whose notice named one, the held page's, against which its results
   * were judged (`readPage`).
   */
  readonly reportedQuery?: string
}

/** The errors a Search's try on one backend can end with. */
type TryError = SearchError | InvalidRequest | PageHeld

/** How a Search's try on one backend ended. */
type Tried = Exit.Exit<BackendAnswer, TryError>

/** Whether a try on a backend answered with results. */
const answeredWithResults = (tried: Tried) => Exit.isSuccess(tried) && tried.value.data.results.length > 0

/**
 * Whether `answer`, to the Search of `request`, is about its query, judged
 * as a page read without a browser is (`Topic.degradationOf`), on every
 * result it returns, with what its first page showed beside them, against
 * the query its first page said they are for when that is a spelling of the
 * query asked (`Topic.queryAnswered`).
 */
const aboutQuery = (request: SearchRequest, answer: BackendAnswer) =>
  Topic.degradationOf(
    {
      query: Topic.queryAnswered(request.query, answer.correctedQuery),
      page: 0,
      country: request.country,
      language: request.language
    },
    answer.data.results,
    request.limit ?? searchLimitByDefault,
    answer.signs
  ) === undefined

/** How the Engine's settings set Search up. */
export interface SearcherSettings {
  /**
   * The backend a Search whose request names none searches on, and no
   * other, when the settings name one.
   */
  readonly backend?: SearchBackendName | undefined
}

/** How to run a Search. */
export interface SearchOptions {
  /** The request's id, a new one if not given: in `meta`, and on every log line and span of its pages' Fetches. */
  readonly requestId?: string
}

/**
 * A results page that is no block and that gives no results to read: its
 * Verdict is not `ok`, as a page with nothing to read; its Fetch refused to
 * read it, as one longer than Xrio reads or a file to download; it holds no
 * HTML, or HTML Xrio does not parse; its own URL is not one a URL parser
 * reads; it shows neither results nor that the search found nothing, as a
 * page whose markup the search engine changed does; or its every result
 * leads to no URL a result may have. Never an empty result, so that such a
 * backend fails visibly rather than finding nothing.
 */
export class UnreadableResultsPage extends Schema.TaggedError<UnreadableResultsPage>()("UnreadableResultsPage", {
  message: Schema.String,
  backend: SearchBackendName,
  /** The page, from 0. */
  page: Schema.Int,
  /**
   * For a page its Fetch refused to read, how that Fetch ran and what it
   * cost, as the `InvalidRequest` it would have ended with gives it.
   */
  meta: Schema.optionalKey(FailureMeta)
}) {}

/** The errors a Search can end with. */
export type SearchError = FetchError | UnreadableResultsPage

/** Runs Searches. */
export class Searcher extends Context.Service<Searcher, {
  /**
   * Searches `request.query` on the backend the request names, or else the
   * one the Engine's settings name, or else the Engine's own, reading its
   * results pages, each through a Fetch, one after another, until it has
   * `request.limit` results, a page says no other follows or that the
   * search found nothing, or a page adds no result it has not returned, as
   * a page that repeats the ones before it, though the backend shows a next
   * page: paging ends there even if a later page held fresh results. A request
   * with no `limit` reads the first page alone, and returns its results, at
   * most `searchLimitByDefault`. Each page's Fetch has the politeness limits of the
   * backend's Site and the Verdict of any Fetch, and the Retry Rules with no
   * action for a block of any kind, so that a page the site refused goes on
   * at once to the Search's next step below, rather than waiting in its own
   * Fetch. It runs in a Fresh Session from `request.country` (a page asked
   * for as the server sends it runs instead in its backend's Session from
   * there, in a Searcher that keeps them, as `layer`'s does when its browser
   * is Xrio Browser), read live,
   * never from the cache, with the actions its backend asks for, given how
   * many results the Search still wants, as a page that shows more results
   * as a button is pressed needs, and none for a request with no `limit`,
   * which takes its page as it loads, and within the Search's time left, on the
   * monotonic clock: it is
   * given the least a Fetch takes when less is left, and the Search's time
   * ends it all the same, the Search answering then while the stopped Fetch
   * finishes closing what it opened.
   *
   * The first page, on a backend whose results page holds its results as
   * the server sends it, is asked for so first, in `http` Mode, arriving
   * from no page, its Fetch given at most a fifth of the Search's time as
   * its own, when the Search wants no more results than that page holds and
   * has at least 10 seconds, unless the
   * query uses search syntax, as a quoted phrase, `OR`, a word led by `-` or
   * `site:` does. Every later page, and any other first page, is asked for
   * as a browser builds it, in the backend's Mode, arriving as a Fetch that
   * names no referer does, from Google's results in Xrio Browser and from no
   * page in any other browser; and so is a page asked for as the server
   * sends it once more, in a new Session, when the site refused it, its
   * Fetch could not load it or ran out of its own time, it is no results
   * page, it holds fewer results than a Search that may read later pages
   * wants, or than a first page should while it is the search engine's full
   * page (`Topic.isShortFullPage`), or it is degraded,
   * as one that did not answer the query asked, or answered it with results
   * for another. A page a browser built that is degraded is fetched once
   * more so, in a new Session, unless it was itself the page asked for once
   * more in place of a page as the server sent it that the site refused,
   * that could not be read, or that was degraded, or whose Fetch could not
   * load it or ran out of its own time once an attempt of it began; and a
   * second degraded page ends the Search with `Blocked`, its attempts those
   * of every page fetched for it. A page a browser built that the site
   * refused ends the Search with the Fetch's `Blocked`, its attempts those
   * of every page fetched for it too. But a first page asked for as the
   * server sends it that was clean, and held fewer results than a Search
   * that may read later pages wants, or than a first page should while it
   * was the search engine's full page, answers in place of the page a browser
   * builds after it when that one is degraded, refused, cannot be read or
   * loaded, or runs out of time, which is then not fetched once more; the
   * Search then reads its later pages as after any first page, and a later
   * page that fails so ends it with the results it holds. Whether the results are about the query is
   * never judged for a query that uses search syntax, nor whether the query
   * a page shows is the one asked: what such a query asks for is the
   * engine's to read, so its pages are judged by every other sign alone.
   *
   * A page the site refused as a browser built it ends the Search on its
   * backend with `Blocked`, as its Fetch does, whatever earlier pages found,
   * but after a first page that answered in place of a browser's, as above:
   * a block is never a result. When neither the request nor the settings
   * named the backend, a Search that ends with `Blocked` on the Engine's
   * own, for a page the site refused or one that was twice degraded, with
   * {@link UnreadableResultsPage}, for a page it could not read as a browser
   * built it either, or with `Timeout` before its time ran out, for a page a
   * browser builds that had no attempt because its Site's limits, as a
   * refusal's `Retry-After`, held it past the time left, is searched once
   * more, from its first page, on the Engine's next backend, within the time
   * it has left, and ends as that
   * does, with its results or with its error, `Blocked` among them: no third
   * backend is tried. Such a Search asks the next backend beside the first
   * when the next's first page is read without a browser, by the Engine's
   * own client, and the first's page for the query holds nothing a page read
   * so lacks: once the first has gone past its own page read so, or after
   * `nextBackendAfterMs` without its answer; and in full, whatever the
   * query, once `nextBackendInFullShare` of its time has passed without the
   * first's answer. Whichever backend first answers with results gives the
   * Search's answer, and the other's try is stopped; but the next's answer
   * comes before the first's end only with as many results as the Search
   * wants, until the next is asked in full; and while both are asked, an
   * answer comes before the other's only when it is about the query, and an
   * error of the Engine's own from either ends the Search at once. The next
   * goes on to a page in a Session or one a browser builds
   * only once the first has ended as above, or once it is asked in full, and
   * when the first ends otherwise
   * without results, but for an error of the Engine's own, which ends the
   * Search at once, the next's page read without a browser, once asked,
   * still answers the Search if it holds results. Its `meta.backend` names
   * the backend that answered, its `meta.pages` are that backend's pages,
   * and its `meta.cost` counts every Fetch it took, on either backend, as
   * far as each had ended when the Search answered. A backend named is the only
   * one tried. Any other error of a page's Fetch, one that could not load a
   * page a browser builds among them, ends the Search where it is, on either
   * backend, its message naming no URL. Once `firstBackendHeldAfter`
   * Searches in a row that named none were answered with results in time by
   * the next backend, after the first ended so with `Blocked` or
   * `UnreadableResultsPage`, not with a `Timeout` its Site's limits gave, or
   * before the first answered, the first's request for its page read
   * without a browser having gone out to its site, Searches that name none
   * start on the next backend for `firstBackendHeldForMs`, but for a query
   * whose first page either backend reads only in a browser, and
   * one the next backend ends with any error
   * but the Engine's own, or answers with no results, with time left, is
   * searched once more on the first; when the first then fails, but for an
   * error of the Engine's own, the answer with no results stands, unless the
   * Search has reached its time, which ends it with `Timeout`.
   *
   * A Search that ends at its time or past it ends with `Timeout`, whatever
   * it would have ended with: what a page's Fetch answers past that time,
   * and what a page read or the Search's own work gives then, decide
   * nothing. Its time counts from its first step, a reading of the clock, to
   * its last, the reading that tells, neither rounded, so what it does
   * between them is held to it. What comes before the first or after the
   * last is not: the opening and closing of its span, and what is done with
   * the request before it is called and with its answer once it has
   * returned, such as encoding it for a response. A page a browser built
   * whose Verdict is not `ok`, one its Fetch was served and refused to read,
   * as one that nests deeper than Xrio parses, one longer than it reads or a
   * file to download (`RefusedPageOptions`), one the backend can read
   * neither as results nor as a search that found nothing, and one whose
   * every result leads to no URL a result may have end it with
   * {@link UnreadableResultsPage}, never with no results, and the refused
   * one never with the Fetch's `InvalidRequest`, which would say the
   * caller's request was at fault.
   *
   * Each result's link, and each sitelink's, is unwrapped by the backend and
   * given as the URL parser writes it; a result whose link unwraps to no
   * `http` or `https` URL without a user name or password is left out, as
   * is one whose URL an earlier result has, and a sitelink likewise. The
   * page's extras are the first page's, a page that found nothing included.
   * The query is the caller's text, so it is on no log line or span of the
   * Searcher's own, and each page's Fetch is told that its URL is the
   * caller's text, so that its error messages and log lines name the results
   * page's origin alone, whatever page it was redirected to, and nothing a
   * site chose, and so that it is not traced: the Searcher's span of each
   * page stands for its Fetch, with the Engine's own values alone.
   */
  readonly search: (
    request: SearchRequest,
    options?: SearchOptions
  ) => Effect.Effect<SearchResponse, SearchError | InvalidRequest>
}>()("xrio/engine/Searcher") {}

/** Fetches a results page, as `Fetcher.fetch` does. */
export type FetchPage = Fetcher["Service"]["fetch"]

/**
 * A backend's Session, taken for a results page asked for as the server
 * sends it, until the scope it was taken in closes (`SearchSessions`).
 */
export interface PageSession {
  /**
   * Its id, as a page's `meta` names the Session it was read in, once the
   * page's Fetch has readied it, and none before.
   */
  readonly readied: () => string | undefined
  /** What the page's Fetch is given to ask for it in this Session. */
  readonly options: LentSessionOptions
  /**
   * Keeps it for its backend's next Search, for a page read clean in it;
   * without it, it is closed, whatever ended the page: nothing is given back
   * unused.
   */
  readonly keep: Effect.Effect<void>
  /**
   * What it has used while lent, its preparation included on its first
   * Search, priced as a Fetch's cost is: for a page whose Fetch ended before
   * any attempt began, whose error carries no `meta` to count it in.
   */
  readonly cost: Effect.Effect<FetchCost>
}

/**
 * Takes `backend`'s Session for a page whose Search names `country`, when
 * one is ready for it, and none otherwise, at once, as `SearchSessions`'s
 * `take` does.
 */
export type TakeSession = (
  backend: SearchBackendName,
  country: CountryCode | undefined
) => Effect.Effect<PageSession | undefined, never, Scope.Scope>

/** Where a Searcher takes the Sessions of its pages as the server sends them (`poolSessions`). */
export interface PageSessions {
  readonly take: TakeSession
  /**
   * Fails as a page's Fetch fails before any attempt when its Site's limits
   * hold `site` until `until` or later, as `Politeness`'s `checkHold` does,
   * so that a page its Fetch could not ask for takes no Session.
   */
  readonly checkHold: (site: Site.Site, until: Monotonic.Moment) => Effect.Effect<void, NoTurnInTime>
}

/**
 * Where a Searcher reads a backend's first results page without a browser
 * (`PageClient`); what the last Session showed of the exit
 * (`SessionPool.lastExit`), whose country the page's URL carries, and by
 * whose Route the page leaves; the rates that price what it
 * carried, as a Fetch's are; and whether the Engine's Sessions go Direct.
 */
export interface PagesWithoutBrowser {
  readonly read: PageClient.PageClient["Service"]["read"]
  readonly exit: Effect.Effect<SessionPool.SeenExit | undefined>
  readonly rates: Cost.Rates
  /**
   * Whether the Engine's Sessions go Direct, so that a page may leave from
   * the machine before any Session has shown the exit; through a Proxy
   * Source, none leaves but by the Route of a Session that has.
   */
  readonly direct: boolean
}

/** The Route of a Direct Engine's pages, from the machine's own address. */
const directRoute: Route = { _tag: "Direct" }

/**
 * The market of `query`'s page read without a browser from `exit`: its URL,
 * as `reads` writes it, for the same Search with no words, which carries the
 * language and country the request is sent with and nothing of the query;
 * none when `reads` writes no URL without an exit known.
 */
const marketOf = (reads: ReadsWithoutBrowser, query: PageQuery, exit: SessionPool.SeenExit | undefined) =>
  reads.pageUrl({ ...query, query: "" }, exit)?.href

/**
 * A first results page to be read without a browser: the client that reads
 * it, how its backend reads it so, its URL, its market (`marketOf`), and the
 * Route it leaves by.
 */
interface PageWithoutBrowser {
  readonly pages: PagesWithoutBrowser
  readonly reads: ReadsWithoutBrowser
  readonly url: HttpUrl
  readonly market: string
  readonly route: Route
}

const isResultUrl = Schema.is(SearchResult.fields.url)

/**
 * The destination of `link`, unwrapped by `backend`, as the URL parser
 * writes it, when that is a URL a result may give: `http` or `https`,
 * without credentials, in the form the contract holds a result's URL to.
 */
const destinationOf = (backend: SearchBackend, link: string, pageUrl: URL) => {
  const href = backend.unwrap(link, pageUrl)?.href
  return href !== undefined && isResultUrl(href) ? href : undefined
}

/**
 * `found` as a result at `position`, its links unwrapped, or why it is left
 * out: its link unwraps to no URL a result may have (`nowhere`), or `seen`
 * holds that URL already (`seen`); adds its URL to `seen`. Its sitelinks
 * keep those that unwrap, each once, and none that is the result's own URL.
 */
const resultOf = (
  backend: SearchBackend,
  found: PageResult,
  pageUrl: URL,
  position: number,
  seen: Set<string>
): SearchResult | "nowhere" | "seen" => {
  const url = destinationOf(backend, found.link, pageUrl)
  if (url === undefined) return "nowhere"
  if (seen.has(url)) return "seen"
  seen.add(url)
  const sitelinks: Array<Sitelink> = []
  const sitelinkUrls = new Set<string>([url])
  for (const sitelink of found.sitelinks) {
    const sitelinkUrl = destinationOf(backend, sitelink.link, pageUrl)
    if (sitelinkUrl === undefined || sitelinkUrls.has(sitelinkUrl)) continue
    sitelinkUrls.add(sitelinkUrl)
    sitelinks.push({ title: sitelink.title, url: sitelinkUrl })
  }
  const [firstSitelink, ...otherSitelinks] = sitelinks
  return {
    position,
    url,
    title: found.title,
    ...(found.displayedUrl === undefined ? {} : { displayedUrl: found.displayedUrl }),
    ...(found.siteName === undefined ? {} : { siteName: found.siteName }),
    ...(found.snippet === undefined ? {} : { snippet: found.snippet }),
    ...(found.date === undefined ? {} : { date: found.date }),
    ...(firstSitelink === undefined ? {} : { sitelinks: [firstSitelink, ...otherSitelinks] })
  }
}

/** Where a Search stands as it asks for a page: the URLs of its results so far, how many, and how many more it wants. */
export interface SoFar {
  readonly seen: ReadonlySet<string>
  readonly count: number
  readonly wanted: number
}

/**
 * The results `found`, a page's at `pageUrl`, adds to a Search that stands
 * at `soFar`: `returned`, those the Search returns, each that leads to a URL
 * a result may have and that no earlier result has, as {@link resultOf}
 * gives it, as many as the Search wants; the Search's URLs with those it
 * returns; and how many of `found` it read lead nowhere a result may. It
 * stops once it has as many as the Search wants, so a result of `found`
 * after that is never read and its link never unwrapped, since nothing
 * reads one.
 */
export const resultsAdded = (
  backend: SearchBackend,
  found: ReadonlyArray<PageResult>,
  pageUrl: URL,
  soFar: SoFar
) => {
  const urls = new Set(soFar.seen)
  const returned: Array<SearchResult> = []
  let leadingNowhere = 0
  for (const item of found) {
    if (returned.length >= soFar.wanted) break
    const result = resultOf(backend, item, pageUrl, soFar.count + returned.length + 1, urls)
    if (result === "nowhere") leadingNowhere++
    else if (result !== "seen") returned.push(result)
  }
  return { returned, seen: new Set([...soFar.seen, ...returned.map(({ url }) => url)]), leadingNowhere }
}

/**
 * A results page read into results: what it shows, how its Fetch answered,
 * and the results it adds to the Search (`resultsAdded`).
 */
interface ResultsRead {
  readonly _tag: "Read"
  readonly reading: Extract<PageReading, { readonly _tag: "Results" }>
  readonly page: SearchPageMeta
  readonly added: ReturnType<typeof resultsAdded>
}

/**
 * What a results page read into results for a Search of `asked` shows that
 * tells the search engine's full page (`Topic.PageSigns`).
 */
const signsOf = (asked: string, reading: Extract<PageReading, { readonly _tag: "Results" }>): Topic.PageSigns => ({
  hasNextPage: reading.hasNextPage,
  relatedSearches: reading.extras.relatedSearches,
  redirected: reading.redirected === true,
  rewritten: Topic.querySaid(asked, reading.correctedQuery)._tag === "Another"
})

/** A Search's data: its results, with what a page shows beside them. */
const dataWith = (
  results: ReadonlyArray<SearchResult>,
  { answerBox, peopleAlsoAsk, relatedSearches }: PageExtras
): SearchData => ({ results, peopleAlsoAsk, relatedSearches, ...(answerBox === undefined ? {} : { answerBox }) })

/**
 * A Search's data with the query its results are for (`correctedQuery`),
 * when its first page named `named`, a corrected spelling of `asked`
 * (`Topic.querySaid`); where a page named another query, not a spelling of
 * `asked`, the data says nothing of it.
 */
const withCorrectedQuery = (data: SearchData, asked: string, named: string | undefined): SearchData => {
  const said = Topic.querySaid(asked, named)
  return said._tag === "Spelling" ? { ...data, correctedQuery: said.query } : data
}

/** The error of a Search whose page `backend` could not read, for `reason`, with its Fetch's `meta` if given. */
const unreadable = (backend: SearchBackendName, page: number, reason: string, meta?: FailureMeta) =>
  new UnreadableResultsPage({
    message: `The results page could not be read: ${reason}`,
    backend,
    page,
    ...(meta === undefined ? {} : { meta })
  })

/**
 * `message`, of a results page's Fetch, without the page's URL: a page is
 * named by its URL in the Fetch's own message, without its query but with
 * its path, which a redirect can make hold the Search's query, the caller's
 * text.
 */
const withoutPageUrlIn = (message: string) => message.replace(/\bhttps?:\/\/\S+/giu, "the results page")

/**
 * `error`, of a results page's Fetch, without the page's URL
 * (`withoutPageUrlIn`). Every field but the message, and the URL a refusal
 * of the Guard names, which keeps its origin alone, is kept.
 */
const withoutPageUrl = (error: FetchError): FetchError => {
  const message = withoutPageUrlIn(error.message)
  if (error._tag === "ForbiddenTarget") {
    const url = URL.parse(error.url)
    return new ForbiddenTarget({ message, url: url === null ? "" : url.origin })
  }
  const meta = error.meta === undefined ? {} : { meta: error.meta }
  switch (error._tag) {
    case "Blocked":
      return new Blocked({
        message,
        verdict: error.verdict,
        status: error.status,
        attempts: error.attempts,
        ...(error.page === undefined ? {} : { page: error.page }),
        ...meta
      })
    case "NavigationFailed":
      return new NavigationFailed({ message, reason: error.reason, ...meta })
    case "Timeout":
      return new Timeout({ message, timeoutMs: error.timeoutMs, ...meta })
    case "ActionFailed":
      return new ActionFailed({
        message,
        index: error.index,
        ...(error.scriptError === undefined ? {} : { scriptError: error.scriptError }),
        ...meta
      })
    case "InvalidRequest":
      return new InvalidRequest({
        message,
        ...(error.scriptError === undefined ? {} : { scriptError: error.scriptError }),
        ...meta
      })
    default:
      return new Internal({ message, ...meta })
  }
}

/**
 * How a page's Fetch ended, for its span: the Verdict of the page it
 * answered with, the tag of the error it ended with, or that it was stopped
 * or failed with a defect.
 */
const endingOf = (exit: Exit.Exit<FetchResponse, { readonly _tag: string }>): string =>
  Exit.isSuccess(exit)
    ? exit.value.meta.verdict
    : Option.match(Cause.findErrorOption(exit.cause), {
      onNone: () => Cause.hasInterruptsOnly(exit.cause) ? "interrupted" : "defect",
      onSome: (error) => error._tag
    })

/**
 * What `error`, of a results page's Fetch, says the Fetch cost: nothing for
 * one refused before an attempt began, which spent nothing; for a page the
 * Fetch refused to read, the cost its `meta` gives. That cost reaches a
 * caller only through the error's own `meta`, since the run's total is
 * reported with a Search's results alone.
 */
const costOf = (error: FetchError | UnreadableResultsPage | PageHeld): ReadonlyArray<FetchCost> =>
  error._tag === "ForbiddenTarget" || error._tag === "PageHeld" || error.meta === undefined ? [] : [error.meta.cost]

/**
 * A results page's Fetch that ended with `timeout`, before any attempt
 * began, because its Site's limits, as a refusal's `Retry-After`, gave it no
 * turn in its time, as the Fetcher tells it (`HeldPageOptions`): of the ways
 * a page's Fetch ends with `Timeout` before it began, the one that is the
 * site's answer, not this machine's state, as a Session not prepared in
 * time is, so the one that ends a backend's try with time left for the
 * next. The Search's caller gets `timeout`.
 */
class PageHeld extends Schema.TaggedError<PageHeld>()("PageHeld", { timeout: Timeout }) {}

/**
 * The errors of a page asked for as the server sends it that have it asked
 * for again as a browser builds it, and of a page a browser builds that have
 * a page read first answer in its place (`readPage`).
 */
type SentPageError = Blocked | UnreadableResultsPage | NavigationFailed | Timeout

/** Whether `error` is one of a page's that `SentPageError` names. */
const isSentPageError = (error: { readonly _tag: string }): error is SentPageError =>
  error._tag === "Blocked" || error._tag === "UnreadableResultsPage" || error._tag === "NavigationFailed" ||
  error._tag === "Timeout"

/** Why a page read as the server sent it that ended with `error` is asked for again. */
const escalationOf = (error: SentPageError): Escalation =>
  ({
    Blocked: "blocked",
    UnreadableResultsPage: "unreadable",
    NavigationFailed: "navigationFailed",
    Timeout: "overdue"
  } as const)[error._tag]

/**
 * How many attempts the Fetch of a results page made, as its `error` counts
 * them. A page the Fetch refused to read was served, so an attempt began and
 * the error's `meta` counts them, which the types cannot see; one it could
 * not load, or that ran out of its time, has no `meta` only when it ended
 * before an attempt began, as one that had no turn among its Site's
 * requests in its time, and so counts none.
 */
const attemptsOf = (error: SentPageError) =>
  error._tag === "Blocked"
    ? error.attempts
    : error.meta?.attempts ?? (error._tag === "UnreadableResultsPage" ? 1 : 0)

/**
 * `refusal`, the site's of a page a browser built, its attempts counting
 * `earlier`, those of the pages fetched for the same results page before
 * it; every other field, its `meta` among them, as the Fetch gave it.
 */
const afterEarlierPages = (refusal: Blocked, earlier: number) =>
  earlier === 0 ? refusal : new Blocked({
    message: refusal.message,
    verdict: refusal.verdict,
    status: refusal.status,
    attempts: earlier + refusal.attempts,
    ...(refusal.page === undefined ? {} : { page: refusal.page }),
    ...(refusal.meta === undefined ? {} : { meta: refusal.meta })
  })

/** `refusal`, counting `attempts` in all; every other field as it was. */
const withAttempts = (refusal: Blocked, attempts: number) =>
  new Blocked({
    message: refusal.message,
    verdict: refusal.verdict,
    status: refusal.status,
    attempts,
    ...(refusal.page === undefined ? {} : { page: refusal.page }),
    ...(refusal.meta === undefined ? {} : { meta: refusal.meta })
  })

/**
 * Whether a Search's try on a backend, ended at `now`, ended so that the
 * next backend may answer: with `Blocked`, the site having refused it or its
 * page having twice not answered the query; with `UnreadableResultsPage`,
 * its page being one the backend could not read in either of its forms; or
 * with `PageHeld` before the Search's deadline, its page having had no
 * attempt because its Site's limits, as a refusal's `Retry-After`, held it
 * past the time left. A page whose Fetch ended with `Timeout` before it
 * began for another reason, as a Session not prepared in time, ends the
 * Search with that `Timeout`: the next backend's Session is prepared the
 * same way.
 */
const nextBackendMayAnswer = (exit: Tried, now: number, time: SearchTime) =>
  Exit.isFailure(exit) && Option.exists(
    Cause.findErrorOption(exit.cause),
    (error) =>
      error._tag === "Blocked" || error._tag === "UnreadableResultsPage" ||
      (error._tag === "PageHeld" && now < time.deadline)
  )

/**
 * Whether a Search that started on the Engine's next backend while its first
 * is held (`firstBackendHeldAfter`), ended at `now`, ends so that the first
 * may answer: with any error but one of the Engine's own, or with an answer
 * that has no results, before its deadline. In the Engine's own order, the
 * first backend would have been tried before the next, so a Search the next
 * cannot answer, for any reason of its own site or page, is tried on the
 * first while it has time left.
 */
const heldFirstMayAnswer = (exit: Tried, now: number, time: SearchTime) =>
  now < time.deadline && (Exit.isSuccess(exit)
    ? exit.value.data.results.length === 0
    : Option.exists(Cause.findErrorOption(exit.cause), (error) => error._tag !== "Internal"))

/** Whether `exit` is a failure with the error tagged `tag`. */
const endedWith = (exit: Exit.Exit<unknown, { readonly _tag: string }>, tag: string) =>
  Exit.isFailure(exit) && Option.exists(Cause.findErrorOption(exit.cause), (error) => error._tag === tag)

/** The error of a Search whose time ran out. */
const timedOut = (time: SearchTime) =>
  new Timeout({ message: "The Search ran out of time before its results were read", timeoutMs: time.timeoutMs })

/**
 * Asks the network service of the Engine's browsers of one kind, headed or
 * headless, and gives why, when one did not answer or one was replaced for
 * it at `since` or later (`SessionPool.checkNetworkServiceOf`).
 */
export type CheckNetworkServiceOf = (
  options: { readonly headed: boolean; readonly since: Monotonic.Moment }
) => Effect.Effect<string | undefined>

/** No browser stall, as a Searcher over a stand-in Fetch has none to tell. */
const noStall: CheckNetworkServiceOf = () => Effect.succeed(undefined)

/**
 * The Searcher over `fetch`, as `settings` set it up. Given the Fetch apart
 * from the Fetcher, so that a test can answer each results page with a
 * page of its own, as a search engine would. A page's Fetch stopped at the
 * end of its Search's time finishes stopping in the scope it is made in, as
 * its pages and Sessions close, once the Search has answered, so that the
 * scope's close waits for them. A Search whose time runs out with a page
 * unanswered asks the network service of the browsers that page runs in
 * (`checkNetworkServiceOf`): headed ones for a page in headed Mode, and
 * headless ones for any other, as the Session Pool starts them. One found
 * not to answer, or replaced for it since the Search began, ends the Search
 * with the Engine's own error (`Fetcher.browserStalled`), not its timeout.
 * With `sessions`, each first page asked for as the server sends it takes
 * its backend's kept Session when one is free (`poolSessions`); without
 * them, every page takes a Fresh Session. With `withoutBrowser`, a first page is
 * first read without a browser, where its backend reads it so
 * (`readWithoutBrowser`), and asked for as before only when that read falls short.
 */
export const make = Effect.fn("Searcher.make")(function*(
  fetch: FetchPage,
  settings: SearcherSettings = {},
  checkNetworkServiceOf: CheckNetworkServiceOf = noStall,
  sessions?: PageSessions,
  withoutBrowser?: PagesWithoutBrowser
) {
  const stoppedPages = yield* Effect.scope
  // For each backend, until when its every first page is asked for in a
  // Session, after one of its pages read without a browser that was no
  // results page (`withoutBrowserHeldForMs`).
  const withoutBrowserHeldUntil = new Map<SearchBackendName, Monotonic.Moment>()
  const withoutBrowserHeld = (backend: SearchBackendName) =>
    Effect.map(Monotonic.now, (now) => {
      const until = withoutBrowserHeldUntil.get(backend)
      return until !== undefined && now < until
    })
  // When a page read without a browser last went unanswered on the network:
  // what Sessions showed of the exit before then may no longer hold.
  let exitForgottenAt: Monotonic.Moment | undefined
  // For each market, by `marketOf`: how many of its pages read without a
  // browser were rejected in a row as not about the query, and until when
  // its first pages are asked for in a Session (`marketHeldAfter`).
  const marketRejections = new Map<string, number>()
  const marketHeldUntil = new Map<string, Monotonic.Moment>()
  const marketHeld = (market: string) =>
    Effect.map(Monotonic.now, (now) => {
      const until = marketHeldUntil.get(market)
      return until !== undefined && now < until
    })
  // How many Searches that named no backend fell in a row from the Engine's
  // first backend to its next, and until when Searches that name none start
  // on the next (`firstBackendHeldAfter`).
  let firstFallen = 0
  let firstHeldUntil: Monotonic.Moment | undefined
  const firstHeld = Effect.map(Monotonic.now, (now) => firstHeldUntil !== undefined && now < firstHeldUntil)
  /**
   * What a Session showed of the exit, when a Session made within
   * `exitMaxAgeMs`, and since the last page that went unanswered, showed it,
   * and the Exit IP it took from an earlier check is still reused (`until`);
   * none otherwise, so that the page is asked for in a Session, which shows
   * it again. Each time is read on both clocks: the monotonic one stops
   * while the machine sleeps, after which a laptop may wake on another
   * network, and the wall clock may be stepped back.
   */
  const knownExit = Effect.fn("Searcher.knownExit")(function*(pages: PagesWithoutBrowser) {
    const exit = yield* pages.exit
    const { now, wallNow } = yield* Clock.clockWith((clock) => Effect.sync(() => Monotonic.bothOf(clock)))
    const known = exit !== undefined && now - exit.at < exitMaxAgeMs && wallNow - exit.wallAt < exitMaxAgeMs &&
      (exit.until === undefined || (now < exit.until.now && wallNow < exit.until.wallNow)) &&
      (exitForgottenAt === undefined || exit.at > exitForgottenAt)
    return known ? exit : undefined
  })

  /** Records that a results page of `query` on `backend`, asked for as `ask` says, was degraded, and why. */
  const degraded = Effect.fn("Searcher.degraded")(
    function*(backend: SearchBackend, query: PageQuery, ask: Ask, reason: Escalation) {
      yield* Effect.annotateCurrentSpan({ "search.page.degraded": reason })
      yield* Effect.logInfo("A results page was degraded").pipe(
        Effect.annotateLogs({ backend: backend.name, page: query.page, ask, reason })
      )
    }
  )

  /**
   * The page of `query` on `backend`, fetched once, asked for as `ask` says,
   * with `actions`, held to the Search's deadline, and read, with its
   * Fetch's response, or the error its Fetch or its reading ended with, or
   * `Timeout` when the Fetch has not answered by the deadline. The Fetch is
   * given the time `run` has left, or, for a page asked for as the server
   * sends it, at most its share of the Search's time (`sentPageShare`), so
   * that its Fetch ends by itself once that runs out, with what it learned
   * and spent. The Fetch's
   * cost goes into the run's `spent`, whether it answers or fails, when its
   * error gives one, with the results it adds to the Search as it stands at
   * `soFar`. Either way, the Fetch has no Retry Rule for a block
   * (`resultsPageRetryRules`). A page asked for as the server sends it is
   * fetched in `http` Mode, arriving from no page, and one a browser builds
   * in the backend's Mode, arriving as a Fetch that names no referer does.
   *
   * A page the backend reads as degraded is given as such whatever its
   * Verdict, so that it is asked for once more; any other page whose Verdict
   * is not `ok` is no results page. A page read as the server sent it is
   * also degraded when it says the search found nothing, which only a page a
   * browser built may say, when it holds fewer results than a Search that
   * may read later pages wants, or than a first page should while it is the
   * search engine's full page, or when the results it adds are (`Topic.degradationOf`): judged on those the Search would return only,
   * so that a result the Search leaves out, or one past what it wants, never
   * stands for one it returns, and never on whether they are about a query
   * that uses search syntax (`Topic.usesSyntax`). A page the search engine
   * reached by redirecting its first load is judged so whoever built it, and
   * is degraded unless its results also hold the query plainly
   * (`Topic.holdsQueryWords`). A page asked for as the server sends it is
   * given as degraded, too, when it is no results page, so that a browser
   * builds it in its place.
   *
   * A page asked for as the server sends it has its Fetch end by its share
   * of the Search's time, counted from when it is asked for, or from
   * `sent.until`, counted from before a Session was taken for it, with the
   * `timeoutMs` worked out then (`sentTimeoutMs`). One asked
   * for in a Session taken for it (`sent.session`) is asked for in that
   * Session, which is kept for the backend's next Search once the page read
   * in it is clean: one read into results, or that holds fewer than the
   * Search wants and is otherwise clean, and that came by no redirect.
   */
  const fetchPage = Effect.fn("Searcher.fetchPage")(function*(
    backend: SearchBackend,
    query: PageQuery,
    url: HttpUrl,
    actions: ReadonlyArray<Action>,
    soFar: SoFar,
    { firstPageOnly, judgesBuiltPagesAgainst, requestId, spent, time }: SearchRun,
    ask: Exclude<Ask, "withoutBrowser">,
    sent?: { readonly until: Monotonic.Moment; readonly timeoutMs: number; readonly session?: PageSession }
  ) {
    const asked = yield* Monotonic.nowExact
    const left = time.deadline - asked
    if (left <= 0) return yield* timedOut(time)
    // When the page's Fetch must end: the Search's deadline, or for a page as
    // sent its share's end, if sooner (`FetchOptions.endsBy`).
    const pageUntil = ask === "sent"
      ? Monotonic.at(Math.min(time.deadline, sent?.until ?? asked + Math.floor(time.timeoutMs * sentPageShare)))
      : time.deadline
    // At least the least time a Fetch takes, which the Search's own time cuts
    // short, in the whole milliseconds a Fetch takes.
    const fetchTimeMs = sent?.timeoutMs ??
      (ask === "sent" ? sentTimeoutMs(pageUntil, asked) : Math.max(Math.ceil(left), minPageTimeMs))
    // Whether the page came by a redirect, in any attempt of its Fetch, told
    // by a judge that lets every redirect through, as without one.
    let redirected = false
    const askedMode = ask === "sent" ? "http" : backend.mode
    const unreadablePage = (reason: string, meta?: FailureMeta) => unreadable(backend.name, query.page, reason, meta)
    // Held to the Search's deadline, though the Fetch may be given more, so
    // that the Search ends as its time does, not once the stopped Fetch has
    // closed what it opened, and what the Fetch answers past it, a refusal as
    // much as a page, is the deadline's.
    const response = yield* TimeLimit.until(
      time.deadline,
      stoppedPages,
      () =>
        fetch(
          new FetchRequest({
            url,
            formats: ["rawHtml"],
            mode: askedMode,
            timeoutMs: fetchTimeMs,
            maxAgeMs: 0,
            // A page read as the server sent it arrives from no page: as
            // measured on Bing, one that arrived from Google's results came
            // back with another query's results for some queries, and one
            // that arrived from no page for none. A page a browser builds names
            // no referer, so that it arrives as the Fetcher has any page
            // reached for the first time arrive: as measured on Bing, one
            // asked from no page, or from the engine's start page in a
            // Session that never loaded it, came back redirected, its URL
            // marked `rdr=1`, far more often than one that arrived so.
            ...(ask === "sent" ? { referer: null } : {}),
            retryRules: resultsPageRetryRules,
            // A Search's error says that its backend refused it, not what the backend's refusal said: a results
            // page is the backend's, not a page the caller asked for, and a Search takes no option for it.
            blockedPage: false,
            ...(actions.length === 0 ? {} : { actions }),
            ...(query.country === undefined ? {} : { country: query.country })
          }),
          {
            requestId,
            // A results page's URL holds the query, and a page it redirects
            // to can hold it in its path or its host.
            urlHoldsCallerText: true,
            // The search engine's page, which the caller's request did not make.
            pageRefused: ({ error, reason }) => unreadablePage(reason, error.meta),
            // Told apart from the page's other ways of ending before it began.
            pageHeld: (timeout) =>
              new PageHeld({
                timeout: new Timeout({ message: withoutPageUrlIn(timeout.message), timeoutMs: timeout.timeoutMs })
              }),
            // A page as sent ends by its share's end, though its Fetch counts
            // `timeoutMs` from its live load's start, after the checks before
            // it, so that the pages a browser builds after it keep the rest of
            // the Search's time.
            ...(ask === "sent" ? { endsBy: pageUntil } : {}),
            ...(sent?.session === undefined ? {} : {
              ...sent.session.options,
              judgeRedirect: () =>
                Effect.sync(() => {
                  redirected = true
                })
            })
          }
        ).pipe(
          Effect.tap((answer) => Effect.sync(() => spent.push(answer.meta.cost))),
          Effect.tapError((error) => {
            const cost = costOf(error)
            // A Fetch that ended before any attempt began carries no `meta`,
            // as one whose page could not be set up in the Session lent to
            // it, or one its Site's limits held: what that Session used is
            // counted all the same, its readying or its preparation included,
            // and it is closed, as nothing is given back unused.
            return cost.length === 0 && sent?.session !== undefined
              ? Effect.map(sent.session.cost, (used) => spent.push(used))
              : Effect.sync(() => spent.push(...cost))
          }),
          Effect.mapError((error) =>
            error._tag === "UnreadableResultsPage" || error._tag === "PageHeld" ? error : withoutPageUrl(error)
          )
        ),
      // A page that got no answer may have met a browser whose network
      // service stopped, which its Fetch asks only after its own time, which
      // the Search's deadline can cut short before the ask starts: asked
      // here, of the browsers the page runs in, waited for as the Fetch would.
      () =>
        Effect.flatMap(
          checkNetworkServiceOf({
            headed: askedMode === "headed",
            since: Monotonic.at(time.deadline - time.timeoutMs)
          }),
          (reason) => Effect.fail(reason === undefined ? timedOut(time) : browserStalled(reason))
        )
    ).pipe(
      // The page's Fetch, told that its URL is the caller's text, is not
      // traced, so this span stands for it, with the Engine's own values alone.
      Effect.onExit((exit) =>
        Effect.flatMap(Monotonic.nowExact, (ended) =>
          Effect.annotateCurrentSpan({
            "search.page.origin": new URL(url).origin,
            "search.page.ended": endingOf(exit),
            "search.page.tookMs": Math.floor(ended - asked)
          }))
      )
    )
    // The Session taken for the page, kept once the page read in it is clean,
    // unless the page came by a redirect: the browser keeps a client hint a
    // redirect asks for (`Accept-CH`) for its origin, as it does not one a
    // final response held as `http` Mode holds it asks for, and nothing that
    // readies the Session clears it.
    const keep = sent?.session !== undefined && sent.session.readied() === response.meta.session.id && !redirected
      ? sent.session.keep
      : Effect.void
    return yield* readAnswered(backend, query, soFar, firstPageOnly, judgesBuiltPagesAgainst, ask, {
      html: response.data.rawHtml,
      url: response.data.url,
      scripts: (response.data.scripts ?? []).map((script) => script.value),
      meta: response.meta
    }, keep)
  })

  /**
   * The results page of `query` on `backend` that its Fetch, or the Engine's
   * own client, answered with `answer`, asked for as `ask` says, read: with
   * the results it adds to the Search as it stands at `soFar`, as degraded,
   * so that it is asked for once more, or, for a page a browser built, as no
   * results page, with `UnreadableResultsPage`. `keep` runs for a page read
   * clean, as `fetchPage` says. A page a browser built is held to every
   * check a page as sent is, its results judged against `judgedAgainst`,
   * when that is given (`SearchRun.judgesBuiltPagesAgainst`).
   */
  const readAnswered = Effect.fn("Searcher.readAnswered")(function*(
    backend: SearchBackend,
    query: PageQuery,
    soFar: SoFar,
    firstPageOnly: boolean,
    judgedAgainst: string | undefined,
    ask: Ask,
    answer: AnsweredPage,
    keep: Effect.Effect<void>
  ) {
    const { attempts, mode, session, status, verdict } = answer.meta
    // Whether the page is read as the server sent it, by a Fetch in `http`
    // Mode or by the Engine's own client.
    const asSent = ask !== "built"
    // A page set aside though clean is `held`, so that it can answer in place
    // of the page a browser builds after it (`readPage`).
    const escalated = (reason: Escalation, held?: ResultsRead) =>
      Effect.as(degraded(backend, query, ask, reason), { _tag: "Degraded" as const, reason, attempts, status, held })
    // A page a browser built that is no results page ends the Search with
    // `UnreadableResultsPage`; one read as the server sent it is asked for
    // again as a browser builds it.
    const noResultsPage = (reason: string) =>
      asSent ? escalated("unreadable") : Effect.fail(unreadable(backend.name, query.page, reason))
    // The page's own URL, after any redirect: what its relative links
    // resolve against, and what can tell the backend how it answered.
    const pageUrl = URL.parse(answer.url)
    if (pageUrl === null) return yield* noResultsPage("its URL is not one a URL parser reads")
    // A page read as the server sent it is parsed as a browser with
    // scripting off shows it, and one a browser built, as that browser did.
    const html = answer.html
    const judgedAsSent = judgedAgainst !== undefined
    const read = html === undefined ?
      undefined :
      yield* Effect.sync(() =>
        backend.read(
          { html, url: pageUrl, scripting: mode !== "http", judgedAsSent, scripts: answer.scripts },
          query
        )
      ).pipe(Effect.withSpan("Searcher.parse"))
    const reading = read !== undefined && Result.isSuccess(read) ? read.success : undefined
    if (reading?._tag === "Degraded") return yield* escalated(reading.reason)
    // A page reached by a redirect whose results are left for the Searcher to
    // judge is degraded for its redirect whatever its Verdict too, as the
    // backend's refusal of every such page was, so that a Verdict that is not
    // `ok` has it asked for once more rather than end the Search.
    if (reading?._tag === "Results" && reading.redirected === true && verdict !== "ok") {
      return yield* escalated("redirected")
    }
    // A Fetch ends a block with `Blocked`, but answers with a page that is
    // no block and not `ok` either, as one with nothing to read or a site's
    // own error page, which is no results page.
    if (verdict !== "ok") return yield* noResultsPage(`its Verdict was ${verdict}`)
    if (read === undefined) return yield* noResultsPage("it held no HTML")
    if (Result.isFailure(read)) return yield* noResultsPage(Content.refusalMessage("it", read.failure))
    if (reading === undefined || reading._tag === "Unrecognized") {
      return yield* noResultsPage(reading?.reason ?? "it shows neither results nor that the search found nothing")
    }
    yield* Effect.logDebug("A results page was read").pipe(
      Effect.annotateLogs({
        backend: backend.name,
        page: query.page,
        reading: reading._tag,
        results: reading._tag === "Results" ? reading.results.length : 0
      })
    )
    const page: SearchPageMeta = { status, verdict, mode, session, attempts }
    // Only a page a browser built may say the search found nothing: as
    // measured, a page read as the server sent it said so for queries that
    // have results.
    if (reading._tag === "NoResults") {
      if (mode === "http") return yield* escalated("unconfirmedNoResults")
      return { _tag: "Read" as const, reading, page, added: undefined }
    }
    const added = resultsAdded(backend, reading.results, pageUrl, soFar)
    // A page none of whose results the Search would return is not judged
    // here: one that repeats the pages before it adds nothing, as on a page
    // a browser built. A page the search engine reached by redirecting its
    // first load answers only when its results pass every judgment a page
    // read as the server sent it does, whoever built it, and hold the query
    // plainly (`Topic.holdsQueryWords`), which none do when the Search would
    // return none of them, as when they lead nowhere a result may; otherwise
    // it is degraded for its redirect, as the backend reads one it cannot
    // judge, and asked for once more. Both judge the results against the
    // query the page says they are for, when it is a spelling of the query
    // asked (`Topic.queryAnswered`), as a person typing the query sees them,
    // or, for a later page held to the checks of a page as sent, against the
    // query the first page answered, whose notice a later page may not
    // repeat; the words rule lets no more go missing than the query asked
    // allows.
    const redirected = reading.redirected === true
    // Which query the page says it answers (`Topic.querySaid`), read here
    // once for every place a page can answer: a page held to the checks of a
    // page as sent after a held page, as the browser's page in its place or
    // a later page, whose notice names any query but the one the held page
    // answered answers that one, as a spelling or not.
    const said = Topic.querySaid(query.query, reading.correctedQuery)
    if (judgedAgainst !== undefined && said._tag !== "Asked" && !Topic.sameQuery(judgedAgainst, said.query)) {
      return yield* escalated("otherQuery")
    }
    const signs = signsOf(query.query, reading)
    const answered = { ...query, query: judgedAgainst ?? (said._tag === "Spelling" ? said.query : query.query) }
    const degradation = (mode === "http" || redirected || judgedAsSent) && added.returned.length > 0
      ? Topic.degradationOf(answered, added.returned, soFar.wanted, signs)
      : undefined
    if (
      redirected && (degradation !== undefined || !Topic.holdsQueryWords(answered.query, added.returned, query.query))
    ) {
      return yield* escalated("redirected")
    }
    // A page whose every result leads nowhere a result may is no search
    // that found nothing: its links are of a form the backend does not
    // know, as after the engine changed them.
    if (added.leadingNowhere === reading.results.length) {
      return yield* noResultsPage("none of its results leads to an http or https URL")
    }
    if (degradation !== undefined) return yield* escalated(degradation)
    // A page read as the server sent it answers only a Search it fills, or
    // one that reads no later page. It can hold other results than the page
    // a browser builds for the same query, as fewer, some of the next page's,
    // or no link to a next page, and every later page is one a browser
    // builds: read after it, those would skip the results between the two,
    // or end the Search short. A Search that reads its first page alone
    // returns what that page shows, as a request with no `limit` asks, but
    // for the search engine's full page with fewer results than a first page
    // should hold (`Topic.isShortFullPage`), whose query's page a browser
    // builds can hold more, as measured through the proxy's exits: it is set
    // aside as clean, and answers only when that page fails (`readPage`).
    if (
      asSent && added.returned.length < soFar.wanted &&
      (!firstPageOnly || Topic.isShortFullPage(query.page, added.returned.length, soFar.wanted, signs))
    ) {
      yield* keep
      return yield* escalated("unfilled", { _tag: "Read", reading, page, added })
    }
    yield* keep
    return { _tag: "Read" as const, reading, page, added }
  })

  /**
   * How `query`'s page on `backend` is read without a browser, when it is: a
   * query the backend reads so (`readsWithoutBrowserOf`), when no page of
   * the backend's that was no results page holds the client back
   * (`withoutBrowserHeld`), nor pages of its market not about their queries
   * (`marketHeld`), and the backend gives the page its URL: one whose URL
   * carries the exit's country gives none until a Session has shown it, so
   * that the page is asked for in a Session, and none is asked for in a
   * country guessed. It leaves by the Route of
   * the Session that showed the exit, from the same Exit IP while the proxy
   * keeps that sticky session; Direct, from the machine, also before any
   * Session has, and through a Proxy Source by no other Route, so that no
   * page leaves from the machine.
   */
  const pageWithoutBrowserOf = Effect.fn("Searcher.pageWithoutBrowserOf")(function*(
    backend: SearchBackend,
    query: PageQuery,
    wanted: number,
    time: SearchTime
  ) {
    const reads = readsWithoutBrowserOf(backend, query, wanted, time)
    if (withoutBrowser === undefined || reads === undefined || (yield* withoutBrowserHeld(backend.name))) {
      return undefined
    }
    const exit = yield* knownExit(withoutBrowser)
    const route = exit?.route ?? (withoutBrowser.direct ? directRoute : undefined)
    const market = marketOf(reads, query, exit)
    if (route === undefined || market === undefined || (yield* marketHeld(market))) return undefined
    const href = reads.pageUrl(query, exit)?.href
    if (href === undefined) return undefined
    const url = yield* Schema.decodeEffect(HttpUrl)(href).pipe(Effect.option)
    if (Option.isNone(url)) return undefined
    const page: PageWithoutBrowser = { pages: withoutBrowser, reads, url: url.value, market, route }
    return page
  })

  /**
   * The first results page of `query` on `backend` read without a browser,
   * by the Engine's own client (`withoutBrowser`), within the share a page as sent
   * has (`sentPageShare`) of the Search's time left, so that a backend tried
   * once another has taken most of that time leaves the page a browser
   * builds as large a part of the rest as the first backend's leaves it,
   * and read as `readAnswered`
   * reads a page as sent. Its cost goes into the run's `spent`, whatever
   * came of it. Gives the page read; or, for a page that holds fewer
   * results than the Search wants, that it was set aside, so that the page
   * a browser builds is asked for in its place, as for a page as sent in a
   * Session; or nothing, so that the page is asked for as before, as the
   * server sends it in a Session or as a browser builds it, when the client
   * could not read it, the site refused it, as with
   * a status other than 200, or the page is degraded, says the search found
   * nothing, or shows neither results nor that; with, for a page the site
   * refused, its refusal, which the Search ends with when the Site's limits
   * then hold the page in a Session past its time, as for a page as sent
   * that the site refused. It is asked for at `url`, which carries the
   * language and country it is sent with, the Search's own where it names
   * them and otherwise the exit's country, as the backend writes it; a page the
   * site never answered on the network leaves the exit to be learned again
   * (`exitForgottenAt`), since the network that moved may have moved the
   * exit. It leaves by `route`, the Route of the Session that showed the
   * exit, or Direct, and what it carried is priced as that Route's traffic.
   * A page that is no results page, as a check the site asks a client
   * to pass, whether read or answered with a status of 2xx other than 200,
   * as a site can answer such a check, keeps every first page of its backend
   * from the client for
   * `withoutBrowserHeldForMs` (`withoutBrowserHeld`); `marketHeldAfter` pages in a row of
   * `market`, the language and country its URL carries, not about their
   * queries keep that market's for as long (`marketHeld`); a page read clean
   * starts its count again, and one that comes back while its market is held
   * counts toward no later hold.
   */
  const readWithoutBrowser = Effect.fn("Searcher.readWithoutBrowser")(function*(
    backend: SearchBackend,
    query: PageQuery,
    { market, pages: { read, rates }, reads, route, url }: PageWithoutBrowser,
    soFar: SoFar,
    run: SearchRun
  ) {
    const asked = yield* Monotonic.nowExact
    const left = Math.min(run.time.timeoutMs, run.time.deadline - asked)
    const until = Monotonic.at(Math.min(run.time.deadline, asked + Math.floor(left * sentPageShare)))
    const answer = yield* Effect.result(read(url, { readEnd: reads.readEnd, until, route, onSent: run.clientSent }))
    if (Result.isFailure(answer) && answer.failure.unanswered) exitForgottenAt = yield* Monotonic.now
    const bytes = Result.isSuccess(answer) ? answer.success.bytes : answer.failure.bytes
    run.spent.push(Cost.priced({ bytes, browserMs: 0 }, rates, { direct: route._tag === "Direct" }))
    const page = Result.isFailure(answer) ? undefined : yield* readAnswered(
      backend,
      query,
      soFar,
      run.firstPageOnly,
      undefined,
      "withoutBrowser",
      {
        html: answer.success.html,
        url,
        scripts: [],
        meta: {
          status: answer.success.status,
          verdict: "ok",
          mode: "http",
          session: { id: answer.success.connection, os: PageClient.presents },
          attempts: 1
        }
      },
      Effect.void
    )
    const tookMs = Math.floor((yield* Monotonic.nowExact) - asked)
    yield* Effect.annotateCurrentSpan({
      "search.page.origin": new URL(url).origin,
      "search.page.ended": page?._tag === "Read" ? "ok" : "fellBack",
      "search.page.tookMs": tookMs
    })
    if (page !== undefined && (page._tag === "Read" || page.reason === "unfilled")) {
      marketRejections.delete(market)
      return { page, refusal: undefined, dispatched: true, unsent: false }
    }
    // Told with what it cost, so that what a page read again in a Session
    // spent first without one can be weighed.
    yield* Effect.logInfo("A results page read without a browser is asked for in a Session").pipe(
      Effect.annotateLogs({
        backend: backend.name,
        reason: Result.isFailure(answer) ? answer.failure.reason : page?._tag === "Degraded" ? page.reason : undefined,
        bytes,
        tookMs
      })
    )
    const status = Result.isFailure(answer) ? answer.failure.status : undefined
    // A site's check can come with a status of 2xx, as 202, which the client does not read: no results page either.
    const checked = status !== undefined && status >= 200 && status < 300
    if (checked || (page?._tag === "Degraded" && page.reason === "unreadable")) {
      withoutBrowserHeldUntil.set(backend.name, Monotonic.after(yield* Monotonic.now, withoutBrowserHeldForMs))
      yield* Effect.logInfo(
        "A results page read without a browser was no results page, so its backend's first pages go in a Session a while"
      )
        .pipe(Effect.annotateLogs({ backend: backend.name, forMs: withoutBrowserHeldForMs }))
    }
    // One asked before its market was held, and come back since, counts toward no later hold.
    if (
      page?._tag === "Degraded" && (page.reason === "offTopic" || page.reason === "decoys") &&
      !(yield* marketHeld(market))
    ) {
      const rejected = (marketRejections.get(market) ?? 0) + 1
      // The count starts again once the market is held, so that one still rejected after its hold is held again
      // after as many pages.
      if (rejected < marketHeldAfter) marketRejections.set(market, rejected)
      else {
        marketRejections.delete(market)
        marketHeldUntil.set(market, Monotonic.after(yield* Monotonic.now, withoutBrowserHeldForMs))
        yield* Effect.logInfo(
          "Results pages read without a browser in one language and country were not about their queries, so first pages in them go in a Session a while"
        ).pipe(Effect.annotateLogs({ backend: backend.name, rejected, forMs: withoutBrowserHeldForMs }))
      }
    }
    // Only a status with which a site refuses a page, as a block's verdict
    // reads it, is kept as the site's refusal; any other, as a redirect,
    // leaves the page unread, and the Search ends as it would without it.
    return {
      page: undefined,
      dispatched: Result.isSuccess(answer) || answer.failure.dispatched,
      // Never sent, its time having run out before its Site's turn or its
      // connection, on an exit that did not go unanswered: the site saw nothing of it.
      unsent: Result.isFailure(answer) && !answer.failure.dispatched && !answer.failure.unanswered,
      refusal: status === undefined || !Verdict.refusesBy(status) ? undefined : new Blocked({
        message: `The site refused the results page (HTTP ${status})`,
        verdict: "blocked",
        status,
        attempts: 1
      })
    }
  })

  /**
   * The page of `query` on `backend`, fetched with the actions the backend
   * asks for when the Search, standing at `soFar`, still wants its `wanted`
   * results, and with none for a Search that reads its first page alone,
   * which takes the page as it loads, and read as `fetchPage` does, each Fetch's cost going into the
   * run's `spent`. A Search's first page is asked for first as the server
   * sends it when the backend's page holds its results so (`readsSentPage`)
   * and holds as many as the Search wants (`sentPageHolds`), the Search has
   * at least `leastSentPageSearchMs`, and the query uses no search syntax
   * (`Topic.usesSyntax`), whose pages a browser always builds; that page's
   * Fetch is given its share of the Search's time (`sentPageShare`) as its
   * own, so that the pages a browser builds after it have the rest; a later
   * page, and any other first page, is asked for as a browser builds it, so
   * that a later page read as the server sent it, which nothing tells apart
   * when it repeats the pages before it or shows no next page, never cuts a
   * Search's results short, and a Search that wants more than a page as
   * sent holds spends nothing on one. A page `fetchPage` gives as degraded,
   * and one asked for as the server sends it that the site refused, that its
   * Fetch refused to read, that its Fetch could not load, or whose Fetch ran
   * out of its own time, is asked for once more, as a browser builds it, in
   * a new Fetch and so a new Session, and one degraded again ends the Search
   * with `Blocked`, counting every page's attempts, as does the site's
   * refusal of a page a browser builds. A page as the server sent it set
   * aside for holding fewer results than the Search wants is not degraded,
   * and one whose Fetch ended before an attempt began reached no site, so
   * the page a browser builds in place of either is asked for as a first
   * page a browser builds is, degraded once and asked for once more before
   * it ends the Search; but the page set aside clean answers in place of the
   * one a browser builds after it when that one is degraded, or fails as a
   * page as sent can (`SentPageError`), held by its Site's limits or not,
   * and is then not asked for once more. When the site refused the page as the server sent it
   * and its Site's limits, as the site's `Retry-After`, hold the page a
   * browser builds past the Search's time (`PageHeld`), the Search ends with
   * that refusal.
   *
   * Before all of this, a first page may be read without a browser, by the
   * Engine's own client (`readWithoutBrowser`), when the backend reads it so
   * (`readsWithoutBrowser`), on the same terms of time and syntax as a page
   * as sent, and with no more results wanted than that page holds. Only when
   * that read falls short is the page asked for as above: as the server sends
   * it, on a backend whose page holds its results so, and otherwise as a
   * browser builds it, held by the site's refusal of the client's request as
   * by a refusal of a page as sent.
   */
  /**
   * `page`, asked for once a first page of `run`'s Search is held to answer
   * in place of the pages a browser builds (`readPage`), stopped
   * `heldAnswerMs` before the Search's end with its `Timeout`, so that the
   * held page answers in time; what it opened closes in the Searcher's scope.
   */
  const untilHeldAnswerDue = <A, E, R>(run: SearchRun, page: Effect.Effect<A, E, R>) =>
    TimeLimit.until(
      Monotonic.at(run.time.deadline - heldAnswerMs),
      stoppedPages,
      () => page,
      () => Effect.fail(timedOut(run.time))
    )

  const readPage = Effect.fn("Searcher.readPage")(function*(
    backend: SearchBackend,
    query: PageQuery,
    soFar: SoFar,
    run: SearchRun
  ) {
    const url = yield* Schema.decodeEffect(HttpUrl)(backend.pageUrl(query).href).pipe(
      Effect.mapError(() => new Internal({ message: "The backend built a results page URL that is not http or https" }))
    )
    // A page's actions can ask the site for more results, as a press of a
    // page's button for its next ones does: a request of a later page's
    // results, which a Search that reads its first page alone never makes.
    const actions = run.firstPageOnly ? [] : backend.pageActions?.(soFar.wanted) ?? []
    // Whether the first page may be read as the server sends it, in a Session
    // or without a browser: the Search has the time to set such a page aside,
    // and its query uses no search syntax.
    const firstAsSent = query.page === 0 && run.time.timeoutMs >= leastSentPageSearchMs &&
      !Topic.usesSyntax(query.query)
    const sent = firstAsSent && backend.readsSentPage && soFar.wanted <= backend.sentPageHolds
    // A page a browser builds has the Search's time left. The site's refusal
    // of it counts the attempts of the pages fetched for it before,
    // `earlier`.
    const built = (earlier: number, within: SearchRun = run) =>
      fetchPage(backend, query, url, actions, soFar, within, "built").pipe(
        Effect.catchTag("Blocked", (refusal) => Effect.fail(afterEarlierPages(refusal, earlier)))
      )
    // The page as the server sends it, within its share of the Search's
    // time, in its backend's Session when the Searcher keeps them and one is
    // ready for it at once, and otherwise in a Fresh Session: it never waits
    // for one lent to another Search or still being prepared. A page whose
    // Site its limits hold past the moment its Fetch checks its turn against,
    // by that share (`pageDeadlineBy`), takes none, so that its Fetch ends as
    // such a page's does, having prepared no Session. The share is read from
    // now rounded down, and ends in whole milliseconds, as the Fetch reads its
    // own load's start, so that the moment checked here is never later than
    // the Fetch's. The page's URL is
    // the one a Fresh Session's would be: as measured, a Search that named no
    // country, sent the country and language of its Session's exit, came back
    // with results in that country's language, off topic for queries in
    // another.
    const sentPage = sessions === undefined
      ? fetchPage(backend, query, url, actions, soFar, run, "sent")
      : Effect.scoped(Effect.gen(function*() {
        const now = yield* Monotonic.now
        const until = Monotonic.at(
          Math.floor(Math.min(run.time.deadline, now + Math.floor(run.time.timeoutMs * sentPageShare)))
        )
        const timeoutMs = sentTimeoutMs(until, now)
        const turnBy = pageDeadlineBy({ timeoutMs }, until)
        const held = Result.isFailure(yield* Effect.result(sessions.checkHold(Site.of(url), turnBy)))
        const session = held ? undefined : yield* sessions.take(backend.name, query.country)
        if (session === undefined) {
          return yield* fetchPage(backend, query, url, actions, soFar, run, "sent", { until, timeoutMs })
        }
        return yield* fetchPage(backend, query, url, actions, soFar, run, "sent", { until, timeoutMs, session })
      }))
    // A page read as the server sent it that the site refused, that its
    // Fetch refused to read, that its Fetch could not load, as when the
    // connection was reset, or whose Fetch ran out of its own time, its share
    // of the Search's, is asked for again as a browser builds it. A `Timeout`
    // the Search's own deadline gave leaves the page a browser builds no time,
    // so that the Search ends with `Timeout` all the same. Any other error
    // ends the Search.
    const asSent = sentPage.pipe(
      // Held by its Site's limits, it ran out of its own time as any other.
      Effect.catchTag("PageHeld", (held) => Effect.fail(held.timeout)),
      Effect.catchIf(
        isSentPageError,
        (error) => {
          const reason = escalationOf(error)
          return Effect.as(degraded(backend, query, "sent", reason), {
            _tag: "Degraded" as const,
            reason,
            attempts: attemptsOf(error),
            refusal: error._tag === "Blocked" ? error : undefined
          })
        }
      )
    )
    // A Fetch whose Site the site's refusal holds past the page's time ends
    // before any attempt begins (`PageHeld`): the site's refusal, not the
    // Search's time, ended the page, so the Search ends with it, and may be
    // tried on the next backend in the time left.
    const endingOnRefusal = <A, E extends { readonly _tag: string }, R>(
      page: Effect.Effect<A, E, R>,
      refusal: Blocked | undefined
    ) =>
      page.pipe(
        Effect.catchIf(
          (error) => refusal !== undefined && error._tag === "PageHeld",
          (error) =>
            Effect.flatMap(
              Monotonic.nowExact,
              (now): Effect.Effect<never, E | Blocked> =>
                now < run.time.deadline && refusal !== undefined ? Effect.fail(refusal) : Effect.fail(error)
            )
        )
      )
    const clientRead = Effect.flatMap(
      pageWithoutBrowserOf(backend, query, soFar.wanted, run.time),
      (page) => page === undefined ? Effect.undefined : readWithoutBrowser(backend, query, page, soFar, run)
    )
    const firstRead = yield* clientRead
    // Past the client's read: a try beside the first waits here, and the
    // first's tells its Search so (`SearchRun.beyondClient`). A read of a
    // try asked early that was never sent, as one whose time ran out in its
    // Site's queue, is asked again, in the time left then, as the Search
    // would have asked it had it asked the try only now.
    const early = firstRead?.page?._tag !== "Read" && (yield* run.beyondClient)
    const read = early && firstRead?.unsent === true ? yield* clientRead : firstRead
    // The request without a browser counts among the page's attempts when it
    // went out and did not answer the page itself, whose own count holds it.
    const withoutBrowserAttempts = read !== undefined && read.page === undefined && read.dispatched ? 1 : 0
    // A page the client did not read is asked for as the server sends it in a
    // Session, where the backend's page holds its results so, and otherwise as
    // a browser builds it, which the site's refusal of the client's request
    // holds as it holds a page a browser builds after a page as sent.
    const asked = read?.page ??
      (sent ? yield* asSent : yield* endingOnRefusal(built(withoutBrowserAttempts), read?.refusal))
    // A page as the server sent it that holds fewer results than the Search
    // wants is the site's clean answer, not a degraded one, which answers if
    // the page a browser builds in its place fails (below), and one whose
    // Fetch ended before an attempt began reached no site, so the page a
    // browser builds in place of that one has the retry a first page a
    // browser builds has.
    const setAside = asked._tag === "Degraded" && (asked.reason === "unfilled" || asked.attempts === 0)
      ? asked
      : undefined
    // The site's refusal of the page as sent without a browser stands while
    // no later page got an answer: as when its Site's limits held the page in
    // a Session, so that no attempt began. It holds the page a browser builds
    // after it as much, and counts every attempt that went out.
    const setAsideAttempts = withoutBrowserAttempts + (setAside?.attempts ?? 0)
    const standing = setAside !== undefined && setAside.attempts === 0 && read?.refusal !== undefined
      ? withAttempts(read.refusal, setAsideAttempts)
      : undefined
    // A page as the server sent it set aside clean, only short of the results
    // the Search wants, is the search engine's answer, and answers in place of
    // the page a browser builds when that one fails: degraded, as one the
    // engine reached by a redirect whose results do not hold the query
    // plainly, refused, unreadable, not loaded, or out of time, held by its
    // Site's limits or not, or still loading `heldAnswerMs` before the
    // Search's end (`untilHeldAnswerDue`). With an answer in hand, the page a
    // browser builds is not asked for once more.
    const held = setAside !== undefined && "held" in setAside ? setAside.held : undefined
    if (held !== undefined) {
      // The page a browser builds in its place is held to what the held page
      // passed: its search box, and its results against the query the held
      // page answered (`SearchRun.judgesBuiltPagesAgainst`).
      const inPlace = yield* untilHeldAnswerDue(
        run,
        built(setAsideAttempts, {
          ...run,
          judgesBuiltPagesAgainst: Topic.queryAnswered(query.query, held.reading.correctedQuery)
        })
      ).pipe(
        Effect.catchTag("PageHeld", (pageHeld) => Effect.fail(pageHeld.timeout)),
        Effect.catchIf(
          isSentPageError,
          (error) => Effect.succeed({ _tag: "Failed" as const, reason: escalationOf(error) })
        )
      )
      if (inPlace._tag === "Read") {
        // Its results were judged against the query the held page answered:
        // the spelling its notice named, if that is a spelling of the query
        // asked, else the query asked. The browser's page need not repeat the
        // held page's spelling, so it is kept apart from the page's own
        // notice, which alone tells which backend's answer a Search takes
        // (`aboutQuery`), as before the answer named it.
        const named = held.reading.correctedQuery
        return inPlace.reading._tag === "Results" && inPlace.reading.correctedQuery === undefined &&
            named !== undefined
          ? { ...inPlace, heldSpelling: named }
          : inPlace
      }
      yield* Effect.logInfo("A results page read as the server sent it answers in place of the one a browser built")
        .pipe(
          Effect.annotateLogs({ backend: backend.name, page: query.page, reason: inPlace.reason })
        )
      return { ...held, inPlaceOfBuilt: true as const }
    }
    const first = setAside === undefined
      ? asked
      : yield* endingOnRefusal(built(setAsideAttempts), standing)
    if (first._tag === "Read") return first
    // Every page's attempts, the page as the server sent it among them.
    const earlier = setAsideAttempts + first.attempts
    // The site's refusal of the page as sent in a Session, counting every attempt.
    const refusal = "refusal" in first && first.refusal !== undefined ? withAttempts(first.refusal, earlier) : undefined
    const second = yield* endingOnRefusal(built(earlier), refusal)
    if (second._tag === "Read") return second
    return yield* new Blocked({
      message:
        "The search engine did not answer the query asked, on the results page and again when it was asked once more",
      verdict: "blocked",
      status: second.status,
      attempts: earlier + second.attempts
    })
  })

  /**
   * The Search of `request` on `backend`, its pages read one after another,
   * and its data, with how each page was read, as `search` gives them. It
   * reads the next page only while it has fewer results than it wants and
   * the page before added at least one, so it reads at most one page for
   * each result it wants, and never more than a Search's `meta` may name; a
   * Search that reads its first page alone reads one. Once its first page
   * read as the server sent it answered in place of the one a browser built
   * (`readPage`), a later page that fails as a page as sent can
   * (`SentPageError`), or is degraded twice, ends it with the results it
   * holds. The run's `spent` takes the cost of each of its Fetches.
   */
  const readPages = Effect.fn("Searcher.readPages")(function*(
    backend: SearchBackend,
    request: SearchRequest,
    run: SearchRun
  ) {
    const results: Array<SearchResult> = []
    let seen: ReadonlySet<string> = new Set<string>()
    // The Fetch that read each page.
    const pages: Array<SearchPageMeta> = []
    let data = dataWith(results, { peopleAlsoAsk: [], relatedSearches: [] })
    let correctedQuery: string | undefined
    let reportedQuery: string | undefined
    let signs: Topic.PageSigns = { hasNextPage: false, relatedSearches: [], redirected: false, rewritten: false }
    // The query the first page answered, when that page, read as the server
    // sent it, answered in place of the one a browser built, which failed
    // (`readPage`): a later page that fails then ends the Search with the
    // results it holds, since the browser's pages of its query are the ones
    // that fail, and the first page's answer would be lost to them. Each is
    // stopped `heldAnswerMs` before the Search's end (`untilHeldAnswerDue`),
    // and held to every check a page as sent is, against this query
    // (`SearchRun.judgesBuiltPagesAgainst`).
    let heldAnswered: string | undefined
    const limit = request.limit ?? searchLimitByDefault
    for (let page = 0; results.length < limit; page++) {
      const pageOf = (within: SearchRun): ReturnType<typeof readPage> =>
        readPage(
          backend,
          { query: request.query, page, country: request.country, language: request.language },
          { seen, count: results.length, wanted: limit - results.length },
          within
        )
      const asked: Effect.Effect<
        Effect.Success<ReturnType<typeof readPage>>,
        Effect.Error<ReturnType<typeof readPage>> | Timeout
      > = heldAnswered !== undefined
        ? untilHeldAnswerDue(run, pageOf({ ...run, judgesBuiltPagesAgainst: heldAnswered }))
        : pageOf(run)
      const read: Effect.Success<ReturnType<typeof readPage>> | undefined = heldAnswered !== undefined
        ? yield* asked.pipe(
          Effect.catchTag("PageHeld", (pageHeld) => Effect.fail(pageHeld.timeout)),
          Effect.catchIf(isSentPageError, (error) =>
            Effect.as(
              Effect.logInfo("A later results page failed, so the Search ends with the results it holds").pipe(
                Effect.annotateLogs({ backend: backend.name, page, reason: escalationOf(error) })
              ),
              undefined
            ))
        )
        : yield* asked
      if (read === undefined) break
      const { added, page: pageRead, reading } = read
      pages.push(pageRead)
      if (page === 0) {
        data = dataWith(results, reading.extras)
        if (reading._tag === "Results") {
          correctedQuery = reading.correctedQuery
          // The held page's spelling, for the page a browser built in its
          // place that names none itself (`readPage`).
          const heldSpelling = "heldSpelling" in read && typeof read.heldSpelling === "string"
            ? read.heldSpelling
            : undefined
          reportedQuery = correctedQuery ?? heldSpelling
          signs = signsOf(request.query, reading)
        }
        if ("inPlaceOfBuilt" in read) heldAnswered = Topic.queryAnswered(request.query, correctedQuery)
      }
      if (reading._tag === "NoResults" || added === undefined) break
      results.push(...added.returned)
      seen = added.seen
      // A page that adds no result the Search has not returned is taken for
      // the end of its results, as the request's `limit` says: as measured, a
      // backend that serves its first page again for a later one serves it
      // for every page after it too, so reading on would take a Session and a
      // page load each, until the Search's time ran out, for nothing. A stated
      // limit: a backend whose later pages held fresh results after such a
      // page would have them cut.
      if (run.firstPageOnly || added.returned.length === 0 || !reading.hasNextPage) break
    }
    const [first, ...rest] = pages
    // Never so: the first page always has the time a Search's least time
    // limit gives it, and every way out of the loop but an error comes
    // after a page was read. The types cannot see it.
    if (first === undefined) return yield* new Internal({ message: "The Search read no results page" })
    const answer: BackendAnswer = {
      data,
      pages: [first, ...rest],
      signs,
      ...(correctedQuery === undefined ? {} : { correctedQuery }),
      ...(reportedQuery === undefined ? {} : { reportedQuery })
    }
    return answer
  })

  /**
   * A Search's try on `backend`, in a run of its own, which `runs` keeps so
   * that what every try spent is counted once the Search ends.
   */
  const tryOn = Effect.fn("Searcher.tryOn")(function*(
    backend: SearchBackendName,
    request: SearchRequest,
    time: SearchTime,
    requestId: string,
    runs: Array<SearchRun>,
    { beyondClient = Effect.succeed(false), clientSent = () => undefined }: Partial<
      Pick<SearchRun, "beyondClient" | "clientSent">
    > = {}
  ) {
    const run: SearchRun = {
      time,
      requestId,
      firstPageOnly: request.limit === undefined,
      spent: [],
      beyondClient,
      clientSent
    }
    runs.push(run)
    return yield* readPages(backends[backend], request, run)
  })

  /**
   * The Search of `request` that names no backend, on the Engine's two in
   * the order `name`, `next`. It starts on `name`, and asks `next` beside it
   * once `nextBackendAfterMs` have passed without `name`'s answer, or once
   * `name`'s try has gone past its page read without a browser, if sooner,
   * when `next`'s first page would be read without a browser
   * (`pageWithoutBrowserOf`) and `name`'s page for the query holds nothing a page
   * read so lacks (`needsBrowser`); and in full, whatever the query, once
   * `nextBackendInFullShare` of the Search's time has passed without
   * `name`'s answer. `next`'s answer with results about the query
   * (`aboutQuery`) gives the Search's answer while `name`'s try still runs
   * when it holds as many results as the Search wants, or once `next` was
   * asked in full; `name`'s answer with results gives it once `name`'s try
   * ends, but for one about something else while `next` is asked, which
   * waits for `next`'s. An error of the Engine's own from either ends the
   * Search at once. The try that does not answer is stopped, without waiting
   * for what its pages close, which goes on in the Searcher's scope. A try
   * that ends otherwise never ends the Search while the other may still
   * answer: once `name`'s ends without results, `next`'s goes on, or
   * starts, when `mayAnswer` says that it may answer, as without a try
   * beside, or when `next` was asked in full; otherwise `next`'s page read
   * without a browser, if already asked, may still answer with results, and
   * nothing more of `next` is asked, so that the Search ends as `name`'s try
   * did unless that page answers. Gives how the Search ended, the backend
   * whose try gave it, how `name`'s try ended, none when it was stopped for
   * `next`'s answer, whether `name`'s client had sent its request to its
   * site, and whether `next` was asked.
   */
  const searchOnBoth = Effect.fn("Searcher.searchOnBoth")(function*(
    name: SearchBackendName,
    next: SearchBackendName,
    mayAnswer: (tried: Tried, now: number, time: SearchTime) => boolean,
    request: SearchRequest,
    time: SearchTime,
    requestId: string,
    runs: Array<SearchRun>
  ) {
    const wanted = request.limit ?? searchLimitByDefault
    // When `next` is asked in full, should `name` not have answered by then.
    const inFullAt = time.deadline - Math.floor(time.timeoutMs * (1 - nextBackendInFullShare))
    const untilInFull = Effect.flatMap(Monotonic.nowExact, (now) => Effect.sleep(Math.max(0, inFullAt - now)))
    // Every try forked, stopped with the Search should the Search itself be
    // stopped, as by its caller, and waited for then, as a Fetch is.
    const forked: Array<Fiber.Fiber<unknown, unknown>> = []
    // Whether `next` can be asked beside `name` by the Engine's own client:
    // for a query whose page on `name` holds nothing a page read so lacks.
    const mayAskBeside = withoutBrowser !== undefined && backends[next].readsWithoutBrowser !== undefined &&
      backends[name].readsWithoutBrowser?.needsBrowser(request.query) !== true
    let startedSent = false
    const tried = Effect.gen(function*() {
      // That `name`'s try went past its page read without a browser; whether
      // `next`'s may go past its own, settled by `name`'s end or by `next`
      // being asked in full, whichever comes first; and `next`'s try, once
      // started.
      const startedBeyondClient = yield* Deferred.make<void>()
      const goesOn = yield* Deferred.make<boolean>()
      const nextStarted = yield* Deferred.make<Fiber.Fiber<BackendAnswer, TryError>>()
      // `next`'s try stops at its first page its client did not answer, unless it may go on.
      const besideGoesOn = Effect.flatMap(Deferred.await(goesOn), (go) => go ? Effect.void : Effect.interrupt)
      // `next`'s try, started once, by the fiber that asks it beside, or once
      // that has been stopped: `early` when asked beside `name` by its client
      // alone, before the Search would have asked it in full.
      let nextTry: Fiber.Fiber<BackendAnswer, TryError> | undefined
      const startNext = Effect.fn("Searcher.startNext")(function*(early: boolean) {
        if (nextTry !== undefined) return nextTry
        const fiber = yield* Effect.forkIn(
          tryOn(next, request, time, requestId, runs, { beyondClient: Effect.as(besideGoesOn, early) }),
          stoppedPages
        )
        nextTry = fiber
        forked.push(fiber)
        yield* Deferred.succeed(nextStarted, fiber)
        return fiber
      })
      // Asks `next` beside `started`, `name`'s try, and in full should that not have ended by then.
      const asksNext = Effect.fn("Searcher.asksNext")(function*(started: Fiber.Fiber<BackendAnswer, TryError>) {
        if (mayAskBeside) {
          yield* Effect.race(Effect.sleep(nextBackendAfterMs), Deferred.await(startedBeyondClient))
          const firstPage = { query: request.query, page: 0, country: request.country, language: request.language }
          if ((yield* pageWithoutBrowserOf(backends[next], firstPage, wanted, time)) !== undefined) {
            yield* startNext(true)
          }
        }
        yield* untilInFull
        // A try of `name`'s that ended at that moment gives the Search's end, as it would a moment before.
        if (started.pollUnsafe() !== undefined) return
        yield* Effect.logInfo(
          "A Search whose first backend has not answered in its share of the time asks the Engine's other backend in full beside it"
        ).pipe(Effect.annotateLogs({ backend: name, next }))
        yield* Deferred.succeed(goesOn, true)
        yield* startNext(false)
      })
      // `next`'s end that ends the Search while `name`'s try still runs: an
      // error of the Engine's own, as it ends any Search, or an answer with
      // results about the query, once it may answer.
      const nextAnswers = Effect.gen(function*() {
        const answered = yield* Fiber.await(yield* Deferred.await(nextStarted))
        if (endedWith(answered, "Internal")) return answered
        if (!Exit.isSuccess(answered) || !answeredWithResults(answered) || !aboutQuery(request, answered.value)) {
          return yield* Effect.never
        }
        if (answered.value.data.results.length < wanted) yield* untilInFull
        return answered
      })
      const startedTry = tryOn(name, request, time, requestId, runs, {
        beyondClient: Effect.as(Deferred.succeed(startedBeyondClient, undefined), false),
        clientSent: () => {
          startedSent = true
        }
      })
      const started = yield* Effect.forkIn(startedTry, stoppedPages)
      forked.push(started)
      const asker = yield* Effect.forkChild(asksNext(started))
      forked.push(asker)
      const first = yield* Effect.race(
        Effect.map(Fiber.await(started), (exit) => ({ by: name, exit })),
        Effect.map(nextAnswers, (exit) => ({ by: next, exit }))
      )
      yield* Fiber.interrupt(asker)
      if (first.by === next) {
        started.interruptUnsafe()
        return { answeredBy: next, ended: first.exit, startedOn: undefined, nextAsked: true }
      }
      const startedOn: Tried = first.exit
      const answers = answeredWithResults(startedOn) &&
        (nextTry === undefined || (Exit.isSuccess(startedOn) && aboutQuery(request, startedOn.value)))
      // An error of the Engine's own ends the Search at once, as it ends any.
      if (answers || endedWith(startedOn, "Internal")) {
        nextTry?.interruptUnsafe()
        return { answeredBy: name, ended: startedOn, startedOn, nextAsked: nextTry !== undefined }
      }
      const fell = mayAnswer(startedOn, yield* Monotonic.nowExact, time)
      yield* Deferred.succeed(goesOn, fell)
      if (!(yield* Deferred.await(goesOn))) {
        // `next`'s page read without a browser, still being read, answers
        // with results over an answer without them, one about something
        // else, or an error of the site's; the try asks nothing past it.
        const besideTried = nextTry === undefined ? undefined : yield* Fiber.await(nextTry)
        return besideTried !== undefined && answeredWithResults(besideTried)
          ? { answeredBy: next, ended: besideTried, startedOn, nextAsked: true }
          : { answeredBy: name, ended: startedOn, startedOn, nextAsked: nextTry !== undefined }
      }
      if (fell) {
        yield* Effect.logInfo(
          "A Search that ended without results on one backend is tried once more on the Engine's other backend"
        ).pipe(Effect.annotateLogs({ backend: name, next }))
      }
      const again: Tried = yield* Fiber.await(yield* startNext(false))
      // `next`'s answer with results, or an error of the Engine's own, which
      // ends any Search with it; else `name`'s answer, with results about
      // something else, or with none when `next` failed, which stands, only
      // a held Search's next backend falling back from an answer with none;
      // else `next`'s end. One past the Search's time ends it with `Timeout`.
      const nextGives = answeredWithResults(again) || endedWith(again, "Internal") || Exit.isFailure(startedOn) ||
        (!answeredWithResults(startedOn) && Exit.isSuccess(again))
      return nextGives
        ? { answeredBy: next, ended: again, startedOn, nextAsked: true }
        : { answeredBy: name, ended: startedOn, startedOn, nextAsked: true }
    })
    const ended = yield* tried.pipe(Effect.onInterrupt(() => Fiber.interruptAll(forked)))
    return { ...ended, startedSent }
  })

  const search = Effect.fn("Searcher.search")(function*(request: SearchRequest, options: SearchOptions = {}) {
    // The Search's first step, before all of its own work, the annotations
    // below among it, so that its time counts that work too.
    const started = yield* Monotonic.nowExact
    const time: SearchTime = { deadline: Monotonic.after(started, request.timeoutMs), timeoutMs: request.timeoutMs }
    const named = request.backend ?? settings.backend
    const [first, second] = backendsByDefault
    // While the first is held, only a query whose first page both backends
    // read without a browser starts on the next: the hold says nothing of
    // any other, as one in another language, or one whose page on the first
    // holds a part only a browser's page holds, as an answer box.
    const firstPage = { query: request.query, page: 0, country: request.country, language: request.language }
    const wanted = request.limit ?? searchLimitByDefault
    const held = named === undefined &&
      backendsByDefault.every((each) => readsWithoutBrowserOf(backends[each], firstPage, wanted, time) !== undefined) &&
      (yield* firstHeld)
    // A backend named is the only one tried; else the Engine's, the next
    // first while the first is held.
    const [name, next] = named !== undefined ? [named] : held ? [second, first] : backendsByDefault
    const requestId = options.requestId ?? randomUUID()
    yield* Effect.annotateCurrentSpan({
      "search.requestId": requestId,
      "search.backend": name,
      ...(request.limit === undefined ? {} : { "search.limit": request.limit })
    })
    // Each try's run, apart, since two can run at once.
    const runs: Array<SearchRun> = []
    const { answeredBy, ended, nextAsked, startedOn, startedSent } = next === undefined
      ? {
        answeredBy: name,
        ended: yield* Effect.exit(tryOn(name, request, time, requestId, runs)),
        startedOn: undefined,
        startedSent: false,
        nextAsked: false
      }
      : yield* searchOnBoth(
        name,
        next,
        held ? heldFirstMayAnswer : nextBackendMayAnswer,
        request,
        time,
        requestId,
        runs
      )
    if (nextAsked) yield* Effect.annotateCurrentSpan({ "search.backend.next": next })
    const answered = yield* Monotonic.nowExact
    const answer = Exit.map(ended, ({ data, pages, reportedQuery }): SearchResponse => ({
      data: withCorrectedQuery(data, request.query, reportedQuery),
      meta: {
        requestId,
        backend: answeredBy,
        pages,
        // Rounded down, so that a Search answered within its time reports a
        // total below its limit.
        timingsMs: { total: Math.floor(answered - started) },
        // Every try's, the one stopped for the other's answer among them, as
        // far as its Fetches had ended.
        cost: Cost.total(runs.flatMap((run) => run.spent))
      }
    }))
    if (Exit.isSuccess(answer)) {
      yield* Effect.annotateCurrentSpan({
        "search.pages": answer.value.meta.pages.length,
        "search.results": answer.value.data.results.length
      })
    }
    // The Search's last step, after all of its own work, the annotations
    // above among it, so that nothing it did past its time decides how it
    // ends: at its time or past it, it ends with `Timeout`, whatever it would
    // have ended with, but for an error of the Engine's own, as its browser's
    // stall found as its time ran out, which no time of the site's caused.
    // At it too, as a time limit counts an exit at its limit. Not rounded, as
    // its start is not, so that its time is neither cut short nor drawn out by
    // rounding. Only the closing of its span comes after.
    const engineFailed = endedWith(answer, "Internal")
    const late = !engineFailed && (yield* Monotonic.nowExact) >= time.deadline
    // Counted on the Searches that started on the first backend, and only
    // while it is not held: one that ends once a hold has begun counts toward
    // no later hold. Counted by how the Search ends: only one the next backend
    // answers with results, in time, after the first's try ended for its site
    // or its page, or before it ended, the first's client having sent its
    // request to its site, counts; any other starts the count again. One
    // whose first try was stopped while its client waited for its Site's
    // turn, its request never sent, says nothing of the site.
    if (named === undefined && !held && !(yield* firstHeld)) {
      const firstAnsweredBadly = startedOn === undefined ? startedSent : !endedWith(startedOn, "PageHeld")
      const answeredByNext = answeredBy === next && !late && firstAnsweredBadly && answeredWithResults(ended)
      firstFallen = answeredByNext ? firstFallen + 1 : 0
      if (firstFallen >= firstBackendHeldAfter) {
        firstFallen = 0
        firstHeldUntil = Monotonic.after(yield* Monotonic.now, firstBackendHeldForMs)
        yield* Effect.logInfo(
          "Searches that named no backend were answered on another backend in a row, so such Searches start there a while"
        ).pipe(Effect.annotateLogs({ fallen: firstBackendHeldAfter, forMs: firstBackendHeldForMs }))
      }
    }
    if (late) return yield* timedOut(time)
    return yield* Effect.mapError(answer, (error) => error._tag === "PageHeld" ? error.timeout : error)
  })

  return Searcher.of({ search })
})

/**
 * Each backend's Session of `pool`'s for its pages as the server sends them,
 * made by a Search's own page and kept across Searches (`SearchSessions`),
 * until the scope closes them, and none for a page whose Site `politeness`
 * holds, what each used priced by `rates`. Only when `pool`'s browser is Xrio Browser:
 * in another, as stock Chrome, a page held as `http` Mode holds it still
 * loads the subresources its Early Hints name, whose responses could leave
 * state a later Search would carry, so there it is none, and each page takes
 * a Fresh Session. Only when `pool`'s Sessions go Direct too: through a
 * Proxy Source, each Session asks the proxy for a sticky session of its own
 * and checks its Exit IP as it is made, so each page takes a Fresh Session
 * there, as before Sessions were kept. The proxy may still give two such
 * sessions the same Exit IP.
 */
export const poolSessions = Effect.fn("Searcher.poolSessions")(function*(
  pool: Pick<SessionPool.SessionPool["Service"], "xrioBrowser" | "direct">,
  politeness: Pick<Politeness["Service"], "checkHold">,
  rates: Cost.Rates = {}
) {
  if (!pool.xrioBrowser || !pool.direct) return undefined
  const keeper = yield* SearchSessions.make(
    SearchSessions.poolLender((backend) => backends[backend].pageUrl({ query: "", page: 0 }).origin)
  )
  const takeSession: TakeSession = (backend, country) =>
    Effect.flatMap(
      keeper.take(backend, country),
      Option.match({
        onNone: () => Effect.succeed(undefined),
        onSome: (taken) =>
          Effect.sync(() => {
            // What the Session the page's Fetch used, held or made, used for
            // this page, from its readying or its preparation, for `cost`; and
            // its id.
            const usages: Array<SessionPool.SessionUsage> = []
            let readiedId: string | undefined
            const lent: LentSession = {
              ...Option.match(taken.held, {
                onNone: () => ({}),
                onSome: (held) => ({
                  held: {
                    ready: (countUsage: (usage: SessionPool.SessionUsage) => Effect.Effect<void>) =>
                      held.ready(countUsage).pipe(Effect.tap((session) =>
                        Effect.sync(() => {
                          readiedId = session.id
                        })
                      ))
                  }
                })
              }),
              countUsage: (usage) =>
                Effect.sync(() => {
                  usages.push(usage)
                }),
              adopt: (made) =>
                Effect.andThen(
                  Effect.sync(() => {
                    readiedId = made.session.id
                  }),
                  taken.adopt(made)
                )
            }
            const session: PageSession = {
              readied: () => readiedId,
              options: { session: lent },
              keep: taken.keep,
              cost: Effect.map(
                Effect.forEach(usages, (usage) => Effect.all([usage.transferred, usage.browserMs])),
                (used) =>
                  Cost.priced(
                    {
                      bytes: used.reduce((sum, [bytes]) => sum + bytes, 0),
                      browserMs: used.reduce((sum, [, browserMs]) => sum + browserMs, 0)
                    },
                    rates,
                    { direct: pool.direct }
                  )
              )
            }
            return session
          })
      })
    )
  const sessions: PageSessions = {
    take: takeSession,
    // Not traced, as the page's Fetch, told that its URL is the caller's
    // text, checks the same hold untraced.
    checkHold: (site, until) => politeness.checkHold(site, until).pipe(Effect.withTracerEnabled(false))
  }
  return sessions
})

/**
 * The Engine's own client for a backend's first page read without a browser
 * (`PageClient`), presenting `pool`'s browser's version, what it carries
 * priced by `rates`, closed with the scope, with what `pool`'s Sessions show
 * of their exit (`SessionPool.lastExit`), learned from the Sessions that
 * serve pages, with none of its own. Through a Proxy Source, each page
 * leaves by the Route of the Session that showed the exit, from its Exit IP
 * while the proxy keeps that sticky session, so none is read before a
 * Session has shown one.
 */
export const pagesWithoutBrowser = Effect.fn("Searcher.pagesWithoutBrowser")(function*(
  pool: Pick<SessionPool.SessionPool["Service"], "direct" | "browserVersion" | "lastExit">,
  rates: Cost.Rates = {}
) {
  const client = yield* PageClient.make({ browserVersion: pool.browserVersion })
  const pages: PagesWithoutBrowser = { read: client.read, exit: pool.lastExit, rates, direct: pool.direct }
  return pages
})

/**
 * The Searcher, as `settings` set it up, fetching through the Engine's
 * Fetcher, each backend's page as the server sends it in that backend's
 * Session of the Session Pool's when its browser is Xrio Browser and its
 * Sessions go Direct (`poolSessions`), what that Session used priced by
 * `rates`, as the Fetcher's costs are; and such a page read first without a
 * browser by the Engine's own client (`PageClient`).
 */
export const layer = (settings: SearcherSettings = {}, rates: Cost.Rates = {}) =>
  Layer.effect(
    Searcher,
    Effect.gen(function*() {
      const fetcher = yield* Fetcher
      const pool = yield* SessionPool.SessionPool
      return yield* make(
        fetcher.fetch,
        settings,
        pool.checkNetworkServiceOf,
        yield* poolSessions(pool, yield* Politeness, rates),
        yield* pagesWithoutBrowser(pool, rates)
      )
    })
  )
