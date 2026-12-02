// SPDX-License-Identifier: AGPL-3.0-only
import { Content } from "@xrio/content"
import {
  type Action,
  ActionFailed,
  Blocked,
  FetchRequest,
  type FetchResponse,
  ForbiddenTarget,
  HttpUrl,
  Internal,
  InvalidRequest,
  maxSearchLimit,
  NavigationFailed,
  SearchBackendName,
  type SearchData,
  type SearchPageMeta,
  type SearchRequest,
  type SearchResponse,
  SearchResult,
  type Sitelink,
  Timeout
} from "@xrio/contract"
import { Cause, Context, Effect, Exit, Layer, Option, Result, Schema } from "effect"
import { randomUUID } from "node:crypto"
import * as Cost from "./Cost.ts"
import { Fetcher, type FetchError } from "./Fetcher.ts"
import * as Monotonic from "./Monotonic.ts"
import { backendByDefault, backends } from "./search/Backends.ts"
import type { PageExtras, PageQuery, PageResult, SearchBackend } from "./search/SearchBackend.ts"
import * as TimeLimit from "./TimeLimit.ts"

/** The least time a page's Fetch can be given (`FetchRequest.timeoutMs`). */
const minPageTimeMs = 1_000

/** A Search's time: when it must end, on the monotonic clock, and the limit that gave it. */
interface SearchTime {
  readonly deadline: Monotonic.Moment
  readonly timeoutMs: number
}

/** How the Engine's settings set Search up. */
export interface SearcherSettings {
  /** The backend a Search whose request names none searches on, when the settings name one. */
  readonly backend?: SearchBackendName | undefined
}

/** How to run a Search. */
export interface SearchOptions {
  /** The request's id, a new one if not given: in `meta`, and on every log line and span of its pages' Fetches. */
  readonly requestId?: string
}

/**
 * A results page that is no block and that gives no results to read: its
 * Verdict is not `ok`, as a page with nothing to read; it holds no HTML, or
 * HTML Xrio does not parse; its own URL is not one a URL parser reads; it
 * shows neither results nor that the search found nothing, as a page whose
 * markup the search engine changed does; or its every result leads to no
 * URL a result may have. Never an empty result, so that such a backend
 * fails visibly rather than finding nothing.
 */
export class UnreadableResultsPage extends Schema.TaggedError<UnreadableResultsPage>()("UnreadableResultsPage", {
  message: Schema.String,
  backend: SearchBackendName,
  /** The page, from 0. */
  page: Schema.Int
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
   * search found nothing, or it has read as many pages as a response's
   * `meta` may name. Each page's Fetch has the Retry Rules, the politeness
   * limits of the backend's Site and the Verdict of any Fetch, in a Fresh
   * Session from `request.country`, read live, never from the cache,
   * arriving from no page, with the actions its backend asks for, given how
   * many results the Search still wants, as a page that shows more results
   * as a button is pressed needs, and within the Search's time left, on the
   * monotonic clock: it is given the least a Fetch takes when less is left,
   * and the Search's time ends it all the same, the Search answering then
   * while the stopped Fetch finishes closing what it opened. A page the
   * backend reads as one that did not answer the query asked is fetched once
   * more, in a new Session, and a second such page ends the Search with
   * `Blocked`.
   *
   * A page the site refused ends the Search with `Blocked`, as its Fetch
   * does, whatever earlier pages found: a block is never a result. So does
   * any other error of a page's Fetch, its message naming no URL. A Search
   * that ends at its time or past it ends with `Timeout`, whatever it would
   * have ended with: what a page's Fetch answers past that time, and what a
   * page read or the Search's own work gives then, decide nothing. Its time
   * counts from its first step, a reading of the clock, to its last, the
   * reading that tells, neither rounded, so what it does between them is
   * held to it. What comes before the first or after the last is not: the
   * opening and closing of its span, and what is done with the request
   * before it is called and with its answer once it has returned, such as
   * encoding it for a response. A page whose Verdict is not `ok`, one the
   * backend can read neither as results nor as a search that found nothing,
   * and one whose every result leads to no URL a result may have end it
   * with {@link UnreadableResultsPage}, never with no results.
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

/** A Search's data: its results, with what a page shows beside them. */
const dataWith = (
  results: ReadonlyArray<SearchResult>,
  { answerBox, peopleAlsoAsk, relatedSearches }: PageExtras
): SearchData => ({ results, peopleAlsoAsk, relatedSearches, ...(answerBox === undefined ? {} : { answerBox }) })

/** The error of a Search whose page `backend` could not read, for `reason`. */
const unreadable = (backend: SearchBackendName, page: number, reason: string) =>
  new UnreadableResultsPage({ message: `The results page could not be read: ${reason}`, backend, page })

/**
 * `error`, of a results page's Fetch, without the page's URL: a refused page
 * is named by its URL in the Fetch's own message, without its query but
 * with its path, which a redirect can make hold the Search's query, the
 * caller's text. Every field but the message, and the URL a refusal of the
 * Guard names, which keeps its origin alone, is kept.
 */
const withoutPageUrl = (error: FetchError): FetchError => {
  const message = error.message.replace(/\bhttps?:\/\/\S+/giu, "the results page")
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
const endingOf = (exit: Exit.Exit<FetchResponse, SearchError>): string =>
  Exit.isSuccess(exit)
    ? exit.value.meta.verdict
    : Option.match(Cause.findErrorOption(exit.cause), {
      onNone: () => Cause.hasInterruptsOnly(exit.cause) ? "interrupted" : "defect",
      onSome: (error) => error._tag
    })

/** The error of a Search whose time ran out. */
const timedOut = (time: SearchTime) =>
  new Timeout({ message: "The Search ran out of time before its results were read", timeoutMs: time.timeoutMs })

/**
 * The Searcher over `fetch`, as `settings` set it up. Given the Fetch apart
 * from the Fetcher, so that a test can answer each results page with a
 * page of its own, as a search engine would. A page's Fetch stopped at the
 * end of its Search's time finishes stopping in the scope it is made in, as
 * its pages and Sessions close, once the Search has answered, so that the
 * scope's close waits for them.
 */
export const make = Effect.fn("Searcher.make")(function*(fetch: FetchPage, settings: SearcherSettings = {}) {
  const stoppedPages = yield* Effect.scope

  /**
   * The page of `query` on `backend`, fetched once, with `actions`, within
   * the time left before `deadline` and read, with its Fetch's response, or
   * the error its Fetch or its reading ended with. A page the backend reads
   * as one that did not answer the query asked is given as such whatever its
   * Verdict, so that it is asked for once more; any other page whose Verdict
   * is not `ok` is no results page.
   */
  const fetchPage = Effect.fn("Searcher.fetchPage")(function*(
    backend: SearchBackend,
    query: PageQuery,
    url: HttpUrl,
    actions: ReadonlyArray<Action>,
    time: SearchTime,
    requestId: string
  ) {
    const asked = yield* Monotonic.nowExact
    const left = time.deadline - asked
    if (left <= 0) return yield* timedOut(time)
    // Held to the Search's deadline, though the Fetch may be given more, so
    // that the Search answers as its time runs out, not once the stopped
    // Fetch has closed what it opened, and what the Fetch answers past that
    // time, a refusal as much as a page, is the limit's.
    const response = yield* TimeLimit.until(
      time.deadline,
      stoppedPages,
      () =>
        fetch(
          new FetchRequest({
            url,
            formats: ["rawHtml"],
            mode: backend.mode,
            // At least the least time a Fetch takes, which the Search's own
            // time cuts short, in the whole milliseconds a Fetch takes.
            timeoutMs: Math.max(Math.ceil(left), minPageTimeMs),
            maxAgeMs: 0,
            referer: null,
            ...(actions.length === 0 ? {} : { actions }),
            ...(query.country === undefined ? {} : { country: query.country })
          }),
          // A results page's URL holds the query, and a page it redirects to
          // can hold it in its path or its host.
          { requestId, urlHoldsCallerText: true }
        ).pipe(Effect.mapError(withoutPageUrl)),
      () => Effect.fail(timedOut(time))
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
    const unreadablePage = (reason: string) => unreadable(backend.name, query.page, reason)
    // The page's own URL, after any redirect: what its relative links
    // resolve against, and what can tell the backend how it answered.
    const pageUrl = URL.parse(response.data.url)
    if (pageUrl === null) return yield* unreadablePage("its URL is not one a URL parser reads")
    const html = response.data.rawHtml
    // A page read as the server sent it is parsed as a browser with
    // scripting off shows it, and one a browser built, as that browser did.
    const read = html === undefined
      ? undefined
      : backend.read({
        html,
        url: pageUrl,
        scripting: response.meta.mode !== "http",
        scripts: (response.data.scripts ?? []).map((script) => script.value)
      })
    const reading = read !== undefined && Result.isSuccess(read) ? read.success : undefined
    if (reading?._tag === "Unanswered") return { _tag: "Unanswered" as const, response }
    // A Fetch ends a block with `Blocked`, but answers with a page that is
    // no block and not `ok` either, as one with nothing to read or a site's
    // own error page, which is no results page.
    const { attempts, mode, session, status, verdict } = response.meta
    if (verdict !== "ok") return yield* unreadablePage(`its Verdict was ${verdict}`)
    if (read === undefined) return yield* unreadablePage("it held no HTML")
    if (Result.isFailure(read)) return yield* unreadablePage(Content.refusalMessage("it", read.failure))
    if (reading === undefined || reading._tag === "Unrecognized") {
      return yield* unreadablePage(reading?.reason ?? "it shows neither results nor that the search found nothing")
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
    return { _tag: "Read" as const, reading, pageUrl, page, response }
  })

  /**
   * The page of `query` on `backend`, fetched with the actions the backend
   * asks for when the Search still wants `wanted` results and read as
   * `fetchPage` does, with the response of each Fetch it took: a page that
   * did not answer the query asked is fetched once more, in a new Fetch and
   * so a new Session, and one that does not again ends the Search with
   * `Blocked`.
   */
  const readPage = Effect.fn("Searcher.readPage")(function*(
    backend: SearchBackend,
    query: PageQuery,
    wanted: number,
    time: SearchTime,
    requestId: string
  ) {
    const url = yield* Schema.decodeEffect(HttpUrl)(backend.pageUrl(query).href).pipe(
      Effect.mapError(() => new Internal({ message: "The backend built a results page URL that is not http or https" }))
    )
    const actions = backend.pageActions?.(wanted) ?? []
    const first = yield* fetchPage(backend, query, url, actions, time, requestId)
    if (first._tag === "Read") return { ...first, fetched: [first.response] }
    const second = yield* fetchPage(backend, query, url, actions, time, requestId)
    if (second._tag === "Read") return { ...second, fetched: [first.response, second.response] }
    return yield* new Blocked({
      message:
        "The search engine did not answer the query asked, on the results page and again when it was asked once more",
      verdict: "blocked",
      status: second.response.meta.status,
      attempts: first.response.meta.attempts + second.response.meta.attempts
    })
  })

  /**
   * The Search of `request` on `backend`, its pages read one after another,
   * and its answer, as `search` gives it, but for its time once its pages are
   * read, which `search` holds it to.
   */
  const readPages = Effect.fn("Searcher.readPages")(function*(
    name: SearchBackendName,
    backend: SearchBackend,
    request: SearchRequest,
    requestId: string,
    started: Monotonic.Moment,
    time: SearchTime
  ) {
    const results: Array<SearchResult> = []
    const seen = new Set<string>()
    // The Fetch that read each page, and every Fetch the Search took, one
    // that was fetched again included.
    const pages: Array<SearchPageMeta> = []
    const fetched: Array<FetchResponse> = []
    let data = dataWith(results, { peopleAlsoAsk: [], relatedSearches: [] })
    // At most as many pages as a Search's `meta` names, so that one on a
    // backend whose pages add few new results, or none, ends; its time ends
    // it too.
    for (let page = 0; results.length < request.limit && page < maxSearchLimit; page++) {
      const { fetched: pageFetches, page: pageRead, pageUrl, reading } = yield* readPage(
        backend,
        { query: request.query, page, country: request.country, language: request.language },
        request.limit - results.length,
        time,
        requestId
      )
      pages.push(pageRead)
      fetched.push(...pageFetches)
      if (page === 0) data = dataWith(results, reading.extras)
      if (reading._tag === "NoResults") break
      let leadingNowhere = 0
      for (const found of reading.results) {
        if (results.length === request.limit) break
        const result = resultOf(backend, found, pageUrl, results.length + 1, seen)
        if (result === "nowhere") leadingNowhere++
        else if (result !== "seen") results.push(result)
      }
      // A page whose every result leads nowhere a result may is no search
      // that found nothing: its links are of a form the backend does not
      // know, as after the engine changed them.
      if (leadingNowhere === reading.results.length) {
        return yield* unreadable(name, page, "none of its results leads to an http or https URL")
      }
      if (!reading.hasNextPage) break
    }
    const [first, ...rest] = pages
    // Never so: the first page always has the time a Search's least time
    // limit gives it, and every way out of the loop but an error comes
    // after a page was read. The types cannot see it.
    if (first === undefined) return yield* new Internal({ message: "The Search read no results page" })
    const answer: SearchResponse = {
      data,
      meta: {
        requestId,
        backend: name,
        pages: [first, ...rest],
        // Rounded down, so that a Search answered within its time reports a
        // total below its limit.
        timingsMs: { total: Math.floor((yield* Monotonic.nowExact) - started) },
        cost: Cost.total(fetched.map((response) => response.meta.cost))
      }
    }
    return answer
  })

  const search = Effect.fn("Searcher.search")(function*(request: SearchRequest, options: SearchOptions = {}) {
    // The Search's first step, before all of its own work, the annotations
    // below among it, so that its time counts that work too.
    const started = yield* Monotonic.nowExact
    const time: SearchTime = { deadline: Monotonic.after(started, request.timeoutMs), timeoutMs: request.timeoutMs }
    const name = request.backend ?? settings.backend ?? backendByDefault
    const requestId = options.requestId ?? randomUUID()
    yield* Effect.annotateCurrentSpan({
      "search.requestId": requestId,
      "search.backend": name,
      "search.limit": request.limit
    })
    const ended = yield* Effect.exit(readPages(name, backends[name], request, requestId, started, time))
    if (Exit.isSuccess(ended)) {
      yield* Effect.annotateCurrentSpan({
        "search.pages": ended.value.meta.pages.length,
        "search.results": ended.value.data.results.length
      })
    }
    // The Search's last step, after all of its own work, the annotations
    // above among it, so that nothing it did past its time decides how it
    // ends: at its time or past it, it ends with `Timeout`, whatever it would
    // have ended with. At it too, as a time limit counts an exit at its
    // limit. Not rounded, as its start is not, so that its time is neither
    // cut short nor drawn out by rounding. Only the closing of its span comes
    // after.
    if ((yield* Monotonic.nowExact) >= time.deadline) return yield* timedOut(time)
    return yield* ended
  })

  return Searcher.of({ search })
})

/** The Searcher, as `settings` set it up, fetching through the Engine's Fetcher. */
export const layer = (settings: SearcherSettings = {}) =>
  Layer.effect(
    Searcher,
    Effect.gen(function*() {
      const fetcher = yield* Fetcher
      return yield* make(fetcher.fetch, settings)
    })
  )
