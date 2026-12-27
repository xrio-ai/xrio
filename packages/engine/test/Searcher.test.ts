// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import type { Page as DriverPage } from "@xrio-ai/driver"
import {
  Arbitrary,
  Clock,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Logger,
  References,
  Result,
  Schema,
  Scope,
  Tracer
} from "effect"
import { TestClock } from "effect/testing"
import { constants } from "node:http2"
import { gzipSync } from "node:zlib"
import {
  Blocked,
  CountryCode,
  type FailureMeta,
  type FetchRequest,
  type FetchResponse,
  HttpUrl,
  Internal,
  InvalidRequest,
  maxPageDepth,
  maxPageElements,
  maxSearchLimit,
  NavigationFailed,
  SearchBackendName,
  SearchLanguage,
  type SearchPageMeta,
  SearchRequest,
  SearchResponse,
  Timeout,
  type Verdict
} from "xrio-contract"
import type { FetchError, FetchOptions, HeldPageOptions, RefusedPageOptions } from "../src/Fetcher.ts"
import * as Guard from "../src/Guard.ts"
import * as Monotonic from "../src/Monotonic.ts"
import * as PageClient from "../src/PageClient.ts"
import * as Politeness from "../src/Politeness.ts"
import * as Relay from "../src/Relay.ts"
import { backends, backendsByDefault } from "../src/search/Backends.ts"
import * as Searcher from "../src/Searcher.ts"
import type { SeenExit } from "../src/SessionPool.ts"
import type { Session } from "../src/SessionPool.ts"
import * as Site from "../src/Site.ts"
import { bingPage, type Page, type ShownResult } from "./BingPages.ts"
import { duckDuckGoFormPage, duckDuckGoPage } from "./DuckDuckGoPages.ts"
import { makeFakeProxy, makeHttp2Site } from "./Servers.ts"
import { hour, steppedBy, withMonotonicTime } from "./WallClock.ts"

/**
 * A Searcher over `fetch`, made in the test's scope at each Search, where a
 * page's Fetch stopped at the end of the Search's time finishes stopping, so
 * that a test can hold it as a plain value.
 */
const searcherOver = (
  fetch: Searcher.FetchPage,
  settings?: Searcher.SearcherSettings,
  checkNetworkServiceOf?: Searcher.CheckNetworkServiceOf,
  sessions?: Searcher.PageSessions,
  withoutBrowser?: Searcher.PagesWithoutBrowser
) => ({
  search: (request: SearchRequest, options?: Searcher.SearchOptions) =>
    Effect.flatMap(
      Searcher.make(fetch, settings, checkNetworkServiceOf, sessions, withoutBrowser),
      (searcher) => searcher.search(request, options)
    )
})

/**
 * `count` results, numbered from `from`, each on a page of its own on a
 * domain reserved for examples, about night trains, the query `search`
 * asks, as their snippets say.
 */
const results = (count: number, from = 1): Array<ShownResult> =>
  Array.from({ length: count }, (_, index) => ({
    title: `Result ${from + index}`,
    url: `https://example.com/${from + index}`,
    snippet: `About night trains, ${from + index}.`
  }))

/**
 * A results page's Fetch answered with `html`, as the Fetcher answers one,
 * read as the server sent it when asked for in `http` Mode and in a browser
 * otherwise, at the URL asked for, or else at `url`, as after a redirect.
 */
const answered = (request: FetchRequest, html: string, url: string = request.url): FetchResponse => ({
  data: { url, rawHtml: html },
  meta: {
    requestId: `request of ${request.url}`,
    status: 200,
    verdict: "ok",
    mode: request.mode === "http" ? "http" : "headless",
    session: { id: `session of ${request.url}`, os: "windows" },
    cached: false,
    attempts: 2,
    timingsMs: { total: 100 },
    cost: { bytes: 1_000, browserMs: 10, price: 0.1 }
  }
})

/** Which page, from 0, a results page's URL asks for. */
const pageOf = (request: FetchRequest) => {
  const first = new URL(request.url).searchParams.get("first")
  return first === null ? 0 : (Number(first) - 1) / 10
}

/** A results page as a stand-in engine answers it: shown, or reached by redirecting its first load. */
type Answer = (Page & { readonly redirected?: boolean }) | FetchError

/**
 * A Searcher whose Fetch answers each results page with `answer` of its
 * page, from 0, and of how many times it was asked for before, written as
 * the Bing backend's pages are, and keeps the requests and options it was
 * given.
 */
const searcherAnswering = (
  answer: (page: number, asked: number) => Answer,
  settings?: Searcher.SearcherSettings,
  withoutBrowser?: Searcher.PagesWithoutBrowser
) => {
  const requests: Array<FetchRequest> = []
  const options: Array<
    | (FetchOptions & RefusedPageOptions<{ readonly _tag: string }> & HeldPageOptions<{ readonly _tag: string }>)
    | undefined
  > = []
  const searcher = searcherOver(
    (request, fetchOptions) => {
      const asked = requests.filter((earlier) => earlier.url === request.url).length
      requests.push(request)
      options.push(fetchOptions)
      const page = answer(pageOf(request), asked)
      if ("_tag" in page) return Effect.fail(page)
      return Effect.succeed(
        answered(request, bingPage(page), page.redirected === true ? `${request.url}&rdr=1&rdrig=5D2F0A` : request.url)
      )
    },
    settings,
    undefined,
    undefined,
    withoutBrowser
  )
  return { options, requests, searcher }
}

/** A Searcher whose Fetch answers every results page with `html`. */
const searcherShowing = (html: string) => searcherOver((request) => Effect.succeed(answered(request, html)))

/**
 * A Searcher whose Fetch answers the first results page with results and a
 * next page, and ends every later one as the Fetcher ends one for a page it
 * was served and refuses to read, which does what `refusal` says: with the
 * error its caller makes of the refusal, or else with its `InvalidRequest`,
 * which names the page by its origin, as a Fetch told that its URL is the
 * caller's text names it.
 */
const searcherRefusingAfterFirst = (refusal: string) =>
  searcherOver((request, options) => {
    if (pageOf(request) === 0) return Effect.succeed(answered(request, bingPage({ results: results(10), next: true })))
    const error = new InvalidRequest({ message: `${new URL(request.url).origin} ${refusal}`, meta: refusedPageMeta })
    return Effect.fail(options?.pageRefused?.({ error, reason: `it ${refusal}` }) ?? error)
  })

/** How the Fetch of a results page the Fetcher refused ran, and what it cost. */
const refusedPageMeta: FailureMeta = {
  mode: "headless",
  session: { id: "refused session", os: "windows" },
  attempts: 1,
  timingsMs: { total: 250 },
  cost: { bytes: 10_485_760, browserMs: 40, price: 0.2 }
}

/**
 * How the Fetch of a results page whose own time ran out once an attempt
 * began ran, and what it cost by then: an `http` read, with its body still
 * coming.
 */
const overdueMeta: FailureMeta = {
  mode: "http",
  session: { id: "overdue session", os: "windows" },
  attempts: 1,
  timingsMs: { total: 2_000 },
  cost: { bytes: 4_096, browserMs: 0, price: 0.1 }
}

/**
 * The `Timeout` a results page's Fetch ends with when its own time, the
 * request's `timeoutMs`, runs out, as the Fetcher ends one: with `meta` once
 * an attempt began, without it when none did, as when the page had no turn
 * among its Site's requests in that time.
 */
const outOfTime = (request: FetchRequest, meta?: FailureMeta) =>
  Effect.fail(
    new Timeout({
      message: "The page did not come in time",
      timeoutMs: request.timeoutMs,
      ...(meta === undefined ? {} : { meta })
    })
  )

/**
 * The error a results page's Fetch ends with, before any attempt began, when
 * its Site's limits give it no turn in its time, as the Fetcher ends it:
 * `timeout`, or the error its caller makes of it (`HeldPageOptions`).
 */
const heldBy = <H>(options: HeldPageOptions<H> | undefined, timeout: Timeout) =>
  Effect.fail(options?.pageHeld === undefined ? timeout : options.pageHeld(timeout))

/**
 * A results page's Fetch that had no turn among its Site's requests in its
 * time, as when another request held the Site's only turn: it ends once
 * that time runs out, with no attempt begun, as the Fetcher ends it
 * (`heldBy`).
 */
const noTurnInTime = <H>(request: FetchRequest, options?: HeldPageOptions<H>) =>
  Effect.andThen(
    Effect.sleep(request.timeoutMs),
    heldBy(options, new Timeout({ message: "The page did not come in time", timeoutMs: request.timeoutMs }))
  )

/**
 * The `Timeout`, with no attempt begun, of a results page's Fetch whose
 * Session was not prepared in the page's time, as with a browser that never
 * finishes launching, and of one with no time left for its page once its
 * Session was prepared, as the Fetcher words each: neither is the Site's
 * limits holding it, so the Fetch ends with it whatever its caller asks.
 */
const notBegun = {
  notPrepared: new Timeout({
    message: "The Session to load the results page was not prepared in the page's time",
    timeoutMs: 8_000
  }),
  noTimeLeft: new Timeout({
    message: "No time was left to load the results page after preparing its Session",
    timeoutMs: 8_000
  })
} as const

/** A results page's Fetch that failed before navigating, with no attempt begun. */
const noNavigation = () =>
  Effect.fail(new NavigationFailed({ message: "The page could not be loaded", reason: "ERR_ADDRESS_INVALID" }))

/**
 * A Searcher whose Fetch answers each results page with `shown`, given
 * how many Fetches came before, as a Fetch answers a page it read as the
 * server sent it, and keeps the requests it was given. The Searcher reads
 * a page by how its Fetch answered it, whatever Mode it asked for.
 */
const searcherServing = (shown: (asked: number) => Page) => {
  const requests: Array<FetchRequest> = []
  const searcher = searcherOver((request) => {
    const page = answered(request, bingPage(shown(requests.length)))
    requests.push(request)
    return Effect.succeed({ ...page, meta: { ...page.meta, mode: "http" } })
  })
  return { requests, searcher }
}

/** `count` results about night trains, numbered from `from`. */
const aboutTrains = (count: number, from = 1) =>
  results(count, from).map((result) => ({ ...result, title: `Night trains, ${result.title}` }))

/** `count` results about night trains to Vienna, numbered from `from`. */
const toVienna = (count: number, from = 1) =>
  aboutTrains(count, from).map((result) => ({
    ...result,
    title: result.title.replace("Night trains", "Night trains to Vienna")
  }))

/** `count` results about garden furniture, numbered from `from`. */
const aboutGardens = (count: number, from = 1) =>
  results(count, from).map((result) => ({
    ...result,
    title: `Garden chairs, ${result.title}`,
    snippet: "About garden chairs."
  }))

/** A Search of "night trains" on the Bing backend, with what `fields` give. */
const search = (fields: Partial<ConstructorParameters<typeof SearchRequest>[0]> = {}) =>
  new SearchRequest({ query: "night trains", backend: "bing", ...fields })

/**
 * A Searcher whose first Fetch of a results page answers, at a redirected
 * URL, with a page of results about the query whose Verdict is `empty`, and
 * so does every later one when `always`; its search box shows the query
 * asked when `echoed`.
 */
const emptyRedirecting = (always: boolean, echoed = false) => {
  let asked = 0
  return searcherOver((request) => {
    asked++
    const redirected = asked === 1 || always
    const response = answered(
      request,
      bingPage({ results: results(10), ...(echoed ? { echo: "night trains" } : {}) }),
      redirected ? `${request.url}&rdr=1&rdrig=5D2F0A` : request.url
    )
    return Effect.succeed(redirected ? { ...response, meta: { ...response.meta, verdict: "empty" } } : response)
  })
}

/**
 * `base`, but for its monotonic clock, which leaps `ms` on at each call of
 * `leap`, as when the Engine's thread was held that long and no timer could
 * fire meanwhile.
 */
const leaping = (base: Clock.Clock) => {
  let offset = 0n
  return {
    clock: withMonotonicTime(base, () => base.monotonicTimeNanosUnsafe() + offset),
    leap: (ms: number) => {
      offset += BigInt(ms) * 1_000_000n
    }
  }
}

/**
 * A results page's turn in a Search: how long its Fetch takes, how long the
 * thread is held as it answers, when no timer can fire, and how it answers.
 */
const PageTurn = Schema.Struct({
  delayMs: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3_000 })),
  heldMs: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1_500 })),
  outcome: Schema.Literals([
    "results",
    "last results",
    "nothing found",
    "unreadable",
    "leading nowhere",
    "refused",
    "failed",
    "unanswered"
  ])
})

const blocked = new Blocked({ message: "The site refused the page", verdict: "captcha", status: 200, attempts: 3 })

/** A `Blocked`'s fields, to make another from. */
const blockedFields = ({ attempts, message, meta, page, status, verdict }: Blocked) => ({
  message,
  verdict,
  status,
  attempts,
  ...(page === undefined ? {} : { page }),
  ...(meta === undefined ? {} : { meta })
})

describe("The results a page adds", () => {
  it("unwraps a page's links only up to the results the Search wants", () => {
    const unwrapped: Array<string> = []
    const counting = {
      ...backends.bing,
      unwrap: (link: string, pageUrl: URL) => {
        unwrapped.push(link)
        return backends.bing.unwrap(link, pageUrl)
      }
    }
    const found = results(10).map((result, index) => ({
      title: result.title,
      link: result.url,
      sitelinks: [{ title: "Schedule", link: `https://example.com/schedule/${index + 1}` }]
    }))
    const added = Searcher.resultsAdded(counting, found, new URL("https://www.bing.com/search?q=night+trains"), {
      seen: new Set(),
      count: 0,
      wanted: 5
    })
    assert.deepStrictEqual(added.returned.map((result) => result.url), results(5).map((result) => result.url))
    // Each of the five results' link and its sitelink, and none of the five after them.
    assert.strictEqual(unwrapped.length, 10)
  })
})

describe("Searcher", () => {
  it.effect("returns 10 results by default from one page, numbered from 1, each link unwrapped", () =>
    Effect.gen(function*() {
      const { requests, searcher } = searcherAnswering(() => ({ results: results(12), next: true }))
      const { data, meta } = yield* searcher.search(search())
      assert.strictEqual(requests.length, 1)
      assert.deepStrictEqual(data.results.map((result) => result.position), Array.from({ length: 10 }, (_, i) => i + 1))
      assert.deepStrictEqual(data.results[0], {
        position: 1,
        url: Schema.decodeSync(HttpUrl)("https://example.com/1"),
        title: "Result 1",
        snippet: "About night trains, 1."
      })
      assert.strictEqual(meta.backend, "bing")
    }))

  it.effect("says in meta which backend answered, how each page was read, and what the pages cost together", () =>
    Effect.gen(function*() {
      const { options, requests, searcher } = searcherAnswering((page) => ({
        results: results(10, page * 10 + 1),
        next: true
      }))
      const { meta } = yield* searcher.search(search({ limit: 20 }), { requestId: "search-1" })
      assert.strictEqual(meta.requestId, "search-1")
      // Each page as a browser built it, since the Search wants more than the first page as the server sent it holds.
      assert.deepStrictEqual(requests.map((request) => [pageOf(request), request.mode]), [
        [0, "headless"],
        [1, "headless"]
      ])
      // Without the page a backend refused with, which a Fetch carries by default and a Search does not give.
      assert.deepStrictEqual(requests.map((request) => request.blockedPage), [false, false])
      // Each page's Fetch carries the Search's id, so that their log lines and spans name it, is told that its URL
      // holds the caller's text, so that they name its origin alone, and is given the Search's own errors for a page
      // Xrio does not parse and for one its Site's limits hold.
      const given = {
        requestId: "search-1",
        urlHoldsCallerText: true,
        pageRefused: "function",
        pageHeld: "function"
      } as const
      assert.deepStrictEqual(
        options.map((fetchOptions) => ({
          ...fetchOptions,
          pageRefused: typeof fetchOptions?.pageRefused,
          pageHeld: typeof fetchOptions?.pageHeld
        })),
        [given, given]
      )
      assert.deepStrictEqual(
        [...meta.pages],
        requests.map((request): SearchPageMeta => ({
          status: 200,
          verdict: "ok",
          mode: "headless",
          session: { id: `session of ${request.url}`, os: "windows" },
          attempts: 2
        }))
      )
      assert.deepStrictEqual(meta.cost, { bytes: 2_000, browserMs: 20, price: 0.2 })
      assert.isAtLeast(meta.timingsMs.total, 0)
      // A new id when none is given; a Search the first page as the server sent it fills reads that page alone.
      const other = yield* searcher.search(search())
      assert.notStrictEqual(other.meta.requestId, "search-1")
      assert.deepStrictEqual(other.meta.pages.map((page) => page.mode), ["http"])
    }))

  it.effect("reads as many pages as the limit needs, and stops at the limit", () =>
    Effect.gen(function*() {
      const { requests, searcher } = searcherAnswering((page) => ({ results: results(10, page * 10 + 1), next: true }))
      const { data, meta } = yield* searcher.search(search({ limit: 25 }))
      assert.deepStrictEqual(requests.map(pageOf), [0, 1, 2])
      assert.strictEqual(data.results.length, 25)
      assert.deepInclude(data.results[24], { position: 25, title: "Result 25" })
      assert.strictEqual(meta.pages.length, 3)
    }))

  it.effect("stops at the last page", () =>
    Effect.gen(function*() {
      const { requests, searcher } = searcherAnswering((page) => ({
        results: results(10, page * 10 + 1),
        next: page < 1
      }))
      assert.strictEqual((yield* searcher.search(search({ limit: 50 }))).data.results.length, 20)
      assert.deepStrictEqual(requests.map(pageOf), [0, 1])
    }))

  it.effect("reads as many pages as the limit needs however few results each holds", () =>
    Effect.gen(function*() {
      const { requests, searcher } = searcherAnswering((page) => ({ results: results(5, page * 5 + 1), next: true }))
      const { data } = yield* searcher.search(search({ limit: 12 }))
      assert.deepStrictEqual(requests.map(pageOf), [0, 1, 2])
      assert.deepStrictEqual(data.results.map((result) => result.title).slice(10), ["Result 11", "Result 12"])
    }))

  it.effect("ends its pages at one that adds no result it has not returned", () =>
    Effect.gen(function*() {
      // Every page after the first repeats its five results and shows a next page, as a backend that serves its first
      // page again for a later one does.
      const { requests, searcher } = searcherAnswering(() => ({ results: results(5), next: true }))
      const { data, meta } = yield* searcher.search(search({ limit: 10 }))
      // The first page as the server sent it, which does not fill the Search, then as a browser builds it; then page
      // 1, which adds nothing, and no page after it, though it shows a next page.
      assert.deepStrictEqual(requests.map(pageOf), [0, 0, 1])
      assert.deepStrictEqual(data.results.map((result) => result.title), results(5).map((result) => result.title))
      // The page that added nothing was read, so meta names it.
      assert.strictEqual(meta.pages.length, 2)
    }))

  it.effect("reads on past a page that repeats some of its results and adds one", () =>
    Effect.gen(function*() {
      // Page n shows results 1 to n + 1: every page but the first repeats the ones before it and adds one.
      const { requests, searcher } = searcherAnswering((page) => ({ results: results(page + 1), next: true }))
      const { data } = yield* searcher.search(search({ limit: 4 }))
      assert.deepStrictEqual(requests.map(pageOf), [0, 0, 1, 2, 3])
      assert.deepStrictEqual(data.results.map((result) => result.title), results(4).map((result) => result.title))
    }))

  it.effect("reads at most one page for each result it wants, as many as a response may name, and answers in the contract's form", () =>
    Effect.gen(function*() {
      // Each page adds one new result to the ones before it.
      const { requests, searcher } = searcherAnswering((page) => ({ results: results(page + 1), next: true }))
      const response = yield* searcher.search(search({ limit: maxSearchLimit }))
      // Every page as a browser built it, since the Search wants more than the first page as the server sent it holds.
      assert.deepStrictEqual(requests.map(pageOf), Array.from({ length: maxSearchLimit }, (_, page) => page))
      assert.strictEqual(response.meta.pages.length, maxSearchLimit)
      assert.strictEqual(response.data.results.length, maxSearchLimit)
      yield* Schema.decodeUnknownEffect(SearchResponse)(response)
    }))

  it.effect("reads the first page alone when the request gives no limit, and returns its results, at most 10", () =>
    Effect.gen(function*() {
      // Each page shows ten new results and a next page; the first shows 12 in one case, 7 in the other.
      for (const shown of [12, 7]) {
        const { requests, searcher } = searcherAnswering((page) => ({
          results: aboutTrains(page === 0 ? shown : 10, page * 10 + 1),
          next: true
        }))
        const { data, meta } = yield* searcher.search(search())
        // The page as the server sent it answers, though it holds fewer than 10: no later page would follow it.
        assert.deepStrictEqual(requests.map((request) => [pageOf(request), request.mode]), [[0, "http"]], `${shown}`)
        assert.deepStrictEqual(
          data.results.map((result) => result.url),
          Array.from({ length: Math.min(shown, 10) }, (_, i) => `https://example.com/${i + 1}`),
          `${shown}`
        )
        assert.deepStrictEqual(meta.pages.map((page) => page.mode), ["http"], `${shown}`)
      }
      // As a browser builds it, in a Search with less than ten seconds, the first page is read alone too.
      const { requests, searcher } = searcherAnswering((page) => ({
        results: aboutTrains(7, page * 10 + 1),
        next: true
      }))
      const { data } = yield* searcher.search(search({ timeoutMs: 5_000 }))
      assert.deepStrictEqual(requests.map((request) => [pageOf(request), request.mode]), [[0, "headless"]])
      assert.strictEqual(data.results.length, 7)
    }))

  it.effect("leaves out a result whose link unwraps to no http or https URL, or to one it has", () =>
    Effect.gen(function*() {
      const { searcher } = searcherAnswering(() => ({
        results: [
          { title: "Script", url: "javascript:alert(1)" },
          { title: "File", url: "file:///etc/passwd" },
          { title: "Credentials", url: "https://user:secret@example.com/" },
          { title: "First", url: "https://example.org/" },
          { title: "Again", url: "https://example.org/" },
          {
            title: "Second",
            url: "https://example.net/",
            sitelinks: [
              { title: "Kept", url: "https://example.net/kept" },
              { title: "Script", url: "javascript:void(0)" },
              { title: "Kept again", url: "https://example.net/kept" },
              { title: "Itself", url: "https://example.net/" }
            ]
          },
          { title: "Third", url: "https://example.com/", sitelinks: [{ title: "None left", url: "data:," }] }
        ]
      }))
      const { data } = yield* searcher.search(search())
      assert.deepStrictEqual(data.results.map((result) => [result.position, result.title]), [
        [1, "First"],
        [2, "Second"],
        [3, "Third"]
      ])
      assert.deepStrictEqual(data.results[1]?.sitelinks, [{
        title: "Kept",
        url: Schema.decodeSync(HttpUrl)("https://example.net/kept")
      }])
      // A result whose sitelinks all left has none.
      assert.notProperty(data.results[2], "sitelinks")
    }))

  it.effect("fetches each page live, from the country asked for, as the server sends it where the backend's page holds its results so", () =>
    Effect.gen(function*() {
      // As many results as the Search wants, so that the page read as the server sent it is the only one.
      const { requests, searcher } = searcherAnswering(() => ({ results: results(10) }))
      const country = Schema.decodeSync(CountryCode)("FR")
      yield* searcher.search(search({ country, language: Schema.decodeSync(SearchLanguage)("fr") }))
      const [request, ...others] = requests
      assert.strictEqual(others.length, 0)
      assert.strictEqual(request?.mode, "http")
      // No retry in `http` Mode for a block of any kind: a browser builds the page the site refused instead.
      // And an empty page is escalated alone, with no wait nor new Session, whose time is the next backend's.
      assert.deepInclude(request?.retryRules, { challenge: [], blocked: [], captcha: [], empty: ["escalate"] })
      assert.strictEqual(request?.maxAgeMs, 0)
      assert.strictEqual(request?.country, country)
      assert.deepStrictEqual(request?.formats, ["rawHtml"])
      const url = new URL(request?.url ?? "")
      assert.strictEqual(url.searchParams.get("cc"), "FR")
      assert.strictEqual(url.searchParams.get("setlang"), "fr")
    }))

  it.effect("arrives from no page on a page read as the server sent it, and names no referer on one a browser builds, on either backend", () =>
    Effect.gen(function*() {
      const { requests, searcher } = searcherAnswering((page, asked) => ({
        results: results(10, page * 10 + 1),
        next: true,
        redirected: page === 0 && asked === 0
      }))
      yield* searcher.search(search())
      // The first page as the server sent it, then the same page as a browser built it after the first did not answer.
      assert.deepStrictEqual(requests.map((request) => [pageOf(request), request.mode]), [
        [0, "http"],
        [0, "headless"]
      ])
      const duckDuckGo: Array<FetchRequest> = []
      yield* searcherOver((request) => {
        duckDuckGo.push(request)
        return Effect.succeed(answered(request, duckDuckGoPage({ results: results(10) })))
      }).search(search({ backend: "duckduckgo" }))
      assert.deepStrictEqual(duckDuckGo.map((request) => request.mode), ["headless"])
      const [sent, ...built] = requests
      assert.isNull(sent?.referer)
      // Left out, so that the Fetch arrives as the Fetcher has a page reached for the first time arrive.
      for (const request of [...built, ...duckDuckGo]) assert.notProperty(request, "referer")
    }))

  it.effect("gives a page a browser builds no Retry Rule for a block, on either backend, so that a refusal goes on at once", () =>
    Effect.gen(function*() {
      const { requests, searcher } = searcherAnswering((page) => ({ results: results(10, page * 10 + 1), next: true }))
      // Two pages a browser built, for a Search that wants more than a page as the server sent it holds.
      yield* searcher.search(search({ limit: 20 }))
      const duckDuckGo: Array<FetchRequest> = []
      yield* searcherOver((request) => {
        duckDuckGo.push(request)
        return Effect.succeed(answered(request, duckDuckGoPage({ results: results(10) })))
      }).search(search({ backend: "duckduckgo" }))
      const built = [...requests, ...duckDuckGo].filter((request) => request.mode !== "http")
      assert.lengthOf(built, 3)
      for (const request of built) {
        assert.deepInclude(request.retryRules, { challenge: [], blocked: [], captcha: [], empty: ["escalate"] })
      }
    }))

  it.effect("gives a page's Fetch the actions its backend asks for, for the results the Search still wants", () =>
    Effect.gen(function*() {
      const requests: Array<FetchRequest> = []
      const searcher = searcherOver((request) => {
        requests.push(request)
        return Effect.succeed(answered(request, duckDuckGoPage({ results: results(25) })))
      })
      const { data, meta } = yield* searcher.search(search({ backend: "duckduckgo", limit: 25 }))
      assert.strictEqual(meta.backend, "duckduckgo")
      assert.deepStrictEqual(data.results.map((result) => result.url), results(25).map((result) => result.url))
      // One page, which shows every result its actions asked for.
      assert.strictEqual(requests.length, 1)
      const [action, ...others] = requests[0]?.actions ?? []
      assert.strictEqual(others.length, 0)
      assert.isTrue(action?.type === "script" && action.code.includes("while (kept() < 25 &&"))
      // A Search that gives no limit takes the page as it loads, with no action that would ask for more results.
      requests.length = 0
      const first = yield* searcher.search(search({ backend: "duckduckgo" }))
      assert.deepStrictEqual(requests.map((request) => request.actions), [undefined])
      assert.deepStrictEqual(first.data.results.map((result) => result.url), results(10).map((result) => result.url))
      // A backend that asks for none gets none.
      const bing = searcherAnswering((page) => ({ results: results(10, page * 10 + 1), next: true }))
      yield* bing.searcher.search(search({ limit: 20 }))
      assert.deepStrictEqual(bing.requests.map((request) => request.actions), [undefined, undefined])
    }))

  it.effect("fails with UnreadableResultsPage, saying why, on a page that stopped showing results its actions pressed for", () =>
    Effect.gen(function*() {
      const searcher = searcherOver((request) => {
        const response = answered(request, duckDuckGoPage({ results: results(10), more: true }))
        return Effect.succeed({
          ...response,
          data: { ...response.data, scripts: [{ index: 0, value: { kept: 10, stopped: "stalled" } }] }
        })
      })
      const error = yield* searcher.search(search({ backend: "duckduckgo", limit: 20 })).pipe(Effect.flip)
      assert.strictEqual(error._tag, "UnreadableResultsPage")
      assert.strictEqual(
        error.message,
        "The results page could not be read: it showed no more results within 20 seconds of its button being pressed"
      )
    }))

  it.effect("searches on the backend the settings name when the request names none", () =>
    Effect.gen(function*() {
      const { requests, searcher } = searcherAnswering(() => ({ results: results(3) }), { backend: "bing" })
      const { meta } = yield* searcher.search(new SearchRequest({ query: "night trains" }))
      assert.strictEqual(meta.backend, "bing")
      assert.strictEqual(new URL(requests[0]?.url ?? "").hostname, "www.bing.com")
    }))

  it.effect("answers a page that says the search found nothing with no results, and what the page shows beside", () =>
    Effect.gen(function*() {
      const { searcher } = searcherAnswering(() => ({ nothingFound: true }))
      const { data, meta } = yield* searcher.search(search())
      assert.deepStrictEqual(data, { results: [], peopleAlsoAsk: [], relatedSearches: [] })
      assert.strictEqual(meta.pages.length, 1)
      const related = searcherAnswering(() => ({ nothingFound: true, relatedSearches: ["sleeper trains"] }))
      assert.deepStrictEqual((yield* related.searcher.search(search())).data.relatedSearches, ["sleeper trains"])
    }))

  it.effect("fetches a page that did not answer the query asked once more, in a new Fetch, and reads that one", () =>
    Effect.gen(function*() {
      const { requests, searcher } = searcherAnswering((_, asked) => ({
        results: results(10, asked * 100 + 1),
        redirected: asked === 0
      }))
      const { data, meta } = yield* searcher.search(search())
      assert.strictEqual(requests.length, 2)
      assert.strictEqual(requests[0]?.url, requests[1]?.url)
      // The second Fetch's results alone.
      assert.strictEqual(data.results[0]?.title, "Result 101")
      // Its page is the one read, and the Search's cost counts both Fetches.
      assert.strictEqual(meta.pages.length, 1)
      assert.deepStrictEqual(meta.cost, { bytes: 2_000, browserMs: 20, price: 0.2 })
    }))

  it.effect("ends with Blocked when the page fetched once more did not answer the query asked either", () =>
    Effect.gen(function*() {
      const { requests, searcher } = searcherAnswering(() => ({ results: results(10), redirected: true }))
      const error = yield* searcher.search(search()).pipe(Effect.flip)
      assert.strictEqual(requests.length, 2)
      assert.deepInclude(error, { _tag: "Blocked", verdict: "blocked", status: 200, attempts: 4 })
      assert.include(error.message, "did not answer the query asked")
    }))

  describe("a first page the engine reached by redirecting its first load", () => {
    it.effect("answers with it when its search box shows the query asked and its results plainly hold the query", () =>
      Effect.gen(function*() {
        const { requests, searcher } = searcherAnswering(() => ({
          results: aboutTrains(10),
          echo: "night trains",
          redirected: true
        }))
        const { data } = yield* searcher.search(search())
        assert.strictEqual(requests.length, 1)
        assert.strictEqual(data.results[0]?.title, "Night trains, Result 1")
      }))

    it.effect("fetches it once more, then ends with Blocked, when its results do not plainly hold the query", () =>
      Effect.gen(function*() {
        // Results about night buses whose links alone name the trains, which the topic check takes on a page
        // without the mark, and results about something else.
        const buses = results(10).map((result, index) => ({
          ...result,
          title: `Night buses, ${result.title}`,
          snippet: "About night buses.",
          url: `https://example.com/trains/${index + 1}`
        }))
        for (const shown of [buses, aboutGardens(10)]) {
          const { requests, searcher } = searcherAnswering(() => ({
            results: shown,
            echo: "night trains",
            redirected: true
          }))
          const error = yield* searcher.search(search()).pipe(Effect.flip)
          assert.strictEqual(requests.length, 2)
          assert.strictEqual(error._tag, "Blocked")
        }
        // Fewer results than a first page adds, though each holds the query, fail the topic check; and results
        // whose every link leads nowhere a result may are none the Search would return.
        const nowhere = aboutTrains(10).map((result, index) => ({
          ...result,
          url: `ftp://example.com/${index}`,
          direct: true
        }))
        for (const shown of [aboutTrains(3), nowhere]) {
          const { requests, searcher } = searcherAnswering(() => ({
            results: shown,
            echo: "night trains",
            redirected: true
          }))
          const error = yield* searcher.search(search()).pipe(Effect.flip)
          assert.strictEqual(requests.length, 2)
          assert.strictEqual(error._tag, "Blocked")
        }
        // Without the mark, the same results are read as they always were.
        const unmarked = searcherAnswering(() => ({ results: buses, echo: "night trains" }))
        assert.strictEqual((yield* unmarked.searcher.search(search())).data.results[0]?.title, "Night buses, Result 1")
      }))
  })

  describe("a page read as the server sent it", () => {
    it.effect("fetches once more a page whose results are not about the query asked", () =>
      Effect.gen(function*() {
        const { requests, searcher } = searcherServing((asked) => ({
          results: asked === 0 ? aboutGardens(10) : aboutTrains(10)
        }))
        const { data } = yield* searcher.search(search())
        assert.strictEqual(requests.length, 2)
        assert.strictEqual(data.results[0]?.title, "Night trains, Result 1")
      }))

    it.effect("judges a page by the results the Search would return, not those it leaves out", () =>
      Effect.gen(function*() {
        // Results about the query whose links lead nowhere a result may,
        // beside results about something else that do.
        const nowhere = aboutTrains(5).map((result, index) => ({
          ...result,
          url: `ftp://example.com/${index}`,
          direct: true
        }))
        const unusable = searcherServing(() => ({ results: [...nowhere, ...aboutGardens(5, 6)] }))
        const error = yield* unusable.searcher.search(search()).pipe(Effect.flip)
        assert.strictEqual(unusable.requests.length, 2)
        assert.strictEqual(error._tag, "Blocked")
        // Five copies of one result are one result, which no first page is.
        const copies = searcherServing(() => ({ results: Array.from({ length: 5 }, () => aboutTrains(1)[0]!) }))
        assert.strictEqual((yield* copies.searcher.search(search()).pipe(Effect.flip))._tag, "Blocked")
        assert.strictEqual(copies.requests.length, 2)
      }))

    it.effect("judges a page by the results the Search wants of it, not by those past its limit", () =>
      Effect.gen(function*() {
        const { requests, searcher } = searcherServing((asked) => ({
          results: asked === 0 ? [...aboutGardens(5), ...aboutTrains(5, 6)] : aboutTrains(10)
        }))
        const { data } = yield* searcher.search(search({ limit: 5 }))
        assert.strictEqual(requests.length, 2)
        assert.deepStrictEqual(data.results.map((result) => result.title.split(",")[0]), Array(5).fill("Night trains"))
      }))

    it.effect("judges the query's words by the results it returns, never by those past its limit", () =>
      Effect.gen(function*() {
        const creams = aboutGardens(5).map((result) => ({ ...result, title: `Night cream, ${result.title}` }))
        const timetables = aboutGardens(5, 6).map((result) => ({
          ...result,
          title: `Trains timetable, ${result.title}`
        }))
        const { requests, searcher } = searcherServing((asked) => ({
          results: asked === 0 ? [...creams, ...timetables] : aboutTrains(10)
        }))
        const { data } = yield* searcher.search(search({ limit: 5 }))
        assert.strictEqual(requests.length, 2)
        assert.deepStrictEqual(data.results.map((result) => result.title.split(",")[0]), Array(5).fill("Night trains"))
      }))

    for (
      const [query, title, host] of [
        ["\"curl --resolve\"", "Pin a host to an address with --resolve", "example.com"],
        ["schedules -\"garden chairs\"", "Train schedules", "example.com"],
        ["jaguar (site:example.com OR site:example.org)", "Jaguar, the big cat", "example.com"],
        ["rail schedules OR bus timetables", "Rail schedules", "example.com"],
        ["site:amtrak.com schedules", "Amtrak timetables", "www.amtrak.com"]
      ] as const
    ) {
      it.effect(`reads the results of ${query}, which uses the engine's syntax, without judging what they are about`, () =>
        Effect.gen(function*() {
          const shown = results(5).map((result, index) => ({
            ...result,
            title: `${title}, ${result.title}`,
            url: `https://${host}/${index + 1}`
          }))
          const { requests, searcher } = searcherServing(() => ({ results: shown }))
          const { data } = yield* searcher.search(search({ query }))
          assert.strictEqual(requests.length, 1)
          assert.deepStrictEqual(data.results.map((result) => result.title), shown.map((result) => result.title))
        }))
    }

    it.effect("reads the results of a query that uses an operator on either backend without judging them", () =>
      Effect.gen(function*() {
        const shown = results(5).map((result, index) => ({
          ...result,
          title: `Amtrak timetables, ${result.title}`,
          url: `https://www.amtrak.com/${index + 1}`
        }))
        for (
          const [backend, page] of [
            ["bing", bingPage({ results: shown })],
            ["duckduckgo", duckDuckGoPage({ results: shown })]
          ] as const
        ) {
          const requests: Array<FetchRequest> = []
          const searcher = searcherOver((request) => {
            requests.push(request)
            const answer = answered(request, page)
            return Effect.succeed({ ...answer, meta: { ...answer.meta, mode: "http" } })
          })
          const { data } = yield* searcher.search(search({ backend, query: "site:amtrak.com schedules" }))
          assert.strictEqual(requests.length, 1, backend)
          assert.strictEqual(data.results.length, 5, backend)
        }
      }))

    it.effect("fetches once more a thin first page of a query that uses the engine's syntax", () =>
      Effect.gen(function*() {
        const { requests, searcher } = searcherServing((asked) => ({
          results: asked === 0 ? aboutGardens(3) : aboutGardens(10)
        }))
        const { data } = yield* searcher.search(search({ query: "\"night trains\"" }))
        assert.strictEqual(requests.length, 2)
        assert.strictEqual(data.results.length, 10)
      }))

    it.effect("fetches once more a page that says the search found nothing, on either backend", () =>
      Effect.gen(function*() {
        for (
          const [backend, page] of [
            ["bing", bingPage({ nothingFound: true })],
            ["duckduckgo", duckDuckGoPage({ nothingFound: true })]
          ] as const
        ) {
          const requests: Array<FetchRequest> = []
          const searcher = searcherOver((request) => {
            requests.push(request)
            const answer = answered(request, page)
            return Effect.succeed({ ...answer, meta: { ...answer.meta, mode: "http" } })
          })
          // The query the hand-written pages say found nothing.
          const error = yield* searcher.search(search({ backend, query: "the query" })).pipe(Effect.flip)
          assert.strictEqual(requests.length, 2, `${backend}: ${error._tag} ${error.message}`)
          assert.strictEqual(error._tag, "Blocked", backend)
        }
      }))

    it.effect("ends with Blocked when the page fetched once more is degraded too", () =>
      Effect.gen(function*() {
        const { requests, searcher } = searcherServing(() => ({ results: aboutGardens(10) }))
        const error = yield* searcher.search(search()).pipe(Effect.flip)
        assert.strictEqual(requests.length, 2)
        assert.deepInclude(error, { _tag: "Blocked", verdict: "blocked", status: 200, attempts: 4 })
      }))
  })

  it.effect("reads a page that answered at once with a single Fetch", () =>
    Effect.gen(function*() {
      const { requests, searcher } = searcherAnswering(() => ({ results: results(10) }))
      assert.strictEqual((yield* searcher.search(search())).data.results.length, 10)
      assert.strictEqual(requests.length, 1)
    }))

  it.effect("fails with UnreadableResultsPage on a page it cannot read, never with no results", () =>
    Effect.gen(function*() {
      const first = yield* searcherAnswering(() => ({})).searcher.search(search()).pipe(Effect.flip)
      assert.deepInclude(first, { _tag: "UnreadableResultsPage", backend: "bing", page: 0 })
      // A later page too, though earlier ones were read.
      const later = yield* searcherAnswering((page) => page === 0 ? { results: results(10), next: true } : {})
        .searcher.search(search({ limit: 20 })).pipe(Effect.flip)
      assert.deepInclude(later, { _tag: "UnreadableResultsPage", backend: "bing", page: 1 })
    }))

  it.effect("fails with UnreadableResultsPage on a page whose every result leads to no URL a result may have", () =>
    Effect.gen(function*() {
      const { searcher } = searcherAnswering(() => ({
        results: [{ title: "Script", url: "javascript:void(0)" }, { title: "File", url: "file:///tmp/a" }]
      }))
      const error = yield* searcher.search(search()).pipe(Effect.flip)
      assert.deepInclude(error, { _tag: "UnreadableResultsPage", backend: "bing", page: 0 })
      assert.include(error.message, "none of its results leads to an http or https URL")
    }))

  it.effect("fails with UnreadableResultsPage on a page whose own URL a URL parser cannot read", () =>
    Effect.gen(function*() {
      const searcher = searcherOver((request) =>
        Effect.succeed(answered(request, bingPage({ results: results(10) }), "not a URL"))
      )
      const error = yield* searcher.search(search()).pipe(Effect.flip)
      assert.strictEqual(error._tag, "UnreadableResultsPage")
      assert.include(error.message, "its URL is not one a URL parser reads")
    }))

  it.effect("fails with UnreadableResultsPage on a page the parse refuses, saying what the page does", () =>
    Effect.gen(function*() {
      const deep = `<!doctype html><body>${"<div>".repeat(maxPageDepth)}`
      const deepError = yield* searcherShowing(deep).search(search()).pipe(Effect.flip)
      assert.deepInclude(deepError, {
        _tag: "UnreadableResultsPage",
        message:
          "The results page could not be read: it holds more than 4,096 elements open inside one another, more than Xrio parses"
      })
      // Formatting elements left open, which the parser opens again in each paragraph after them.
      const reopening = `<!doctype html><body><p>${"<b>".repeat(300)}</p>${"<p>x".repeat(4_000)}`
      const manyError = yield* searcherShowing(reopening).search(search()).pipe(Effect.flip)
      const characters = reopening.length.toLocaleString("en-US")
      const elements = maxPageElements(reopening.length).toLocaleString("en-US")
      assert.deepInclude(manyError, {
        _tag: "UnreadableResultsPage",
        message: `The results page could not be read: it makes more than ${elements} elements from its ${characters}`
          + " characters, one for each two characters and 6, more than Xrio parses"
      })
    }))

  it.effect("fails with UnreadableResultsPage, not InvalidRequest, when a page's Fetch refuses the page it was served", () =>
    Effect.gen(function*() {
      const refusal = "sent a body larger than 10 MiB, the most the Engine reads of one response"
      const error = yield* searcherRefusingAfterFirst(refusal).search(search({ limit: 20 })).pipe(Effect.flip)
      assert.deepInclude(error, {
        _tag: "UnreadableResultsPage",
        message: `The results page could not be read: it ${refusal}`,
        backend: "bing",
        page: 1,
        // How the refused page's Fetch ran, and what it cost.
        meta: refusedPageMeta
      })
    }))

  it.effect("fetches once more a page that did not answer the query asked whatever its Verdict", () =>
    Effect.gen(function*() {
      // Whether the backend refuses it, or leaves its results for the Searcher to judge.
      for (const echoed of [false, true]) {
        assert.strictEqual((yield* emptyRedirecting(false, echoed).search(search())).data.results.length, 10)
        const error = yield* emptyRedirecting(true, echoed).search(search()).pipe(Effect.flip)
        assert.deepInclude(error, { _tag: "Blocked", verdict: "blocked" })
      }
    }))

  it.effect("reads no results from a page whose Verdict is not ok, though it shows some, and names the Verdict", () =>
    Effect.gen(function*() {
      for (const verdict of ["empty", "error"] as const) {
        const searcher = searcherOver((request) => {
          const response = answered(request, bingPage({ results: results(10) }))
          return Effect.succeed({ ...response, meta: { ...response.meta, verdict } })
        })
        const error = yield* searcher.search(search()).pipe(Effect.flip)
        assert.strictEqual(error._tag, "UnreadableResultsPage")
        assert.include(error.message, `its Verdict was ${verdict}`)
      }
    }))

  it.effect("ends with Blocked when a page is blocked, whatever earlier pages found: a block is never a result", () =>
    Effect.gen(function*() {
      // The page as the server sent it and the page a browser builds were each refused after 3 attempts.
      const first = yield* searcherAnswering(() => blocked).searcher.search(search()).pipe(Effect.flip)
      assert.deepStrictEqual(first, new Blocked({ ...blockedFields(blocked), attempts: 6 }))
      const later = yield* searcherAnswering((page) => page === 0 ? { results: results(10), next: true } : blocked)
        .searcher.search(search({ limit: 20 })).pipe(Effect.flip)
      assert.deepStrictEqual(later, blocked)
    }))

  it.effect("ends with any other error of a page's Fetch", () =>
    Effect.gen(function*() {
      const failed = new NavigationFailed({ message: "The page could not be loaded", reason: "ERR_CONNECTION_RESET" })
      assert.deepStrictEqual(yield* searcherAnswering(() => failed).searcher.search(search()).pipe(Effect.flip), failed)
    }))

  it.effect("gives each page the Search's time left, and ends with Timeout when too little is left for one", () =>
    Effect.gen(function*() {
      const requests: Array<FetchRequest> = []
      const searcher = searcherOver((request) =>
        Effect.gen(function*() {
          requests.push(request)
          yield* TestClock.adjust("20 seconds")
          return answered(request, bingPage({ results: results(10, pageOf(request) * 10 + 1), next: true }))
        })
      )
      const error = yield* searcher.search(search({ limit: 50, timeoutMs: 50_500 })).pipe(Effect.flip)
      assert.deepStrictEqual(requests.map((request) => request.timeoutMs), [50_500, 30_500, 10_500])
      assert.deepInclude(error, { _tag: "Timeout", timeoutMs: 50_500 })
    }))

  it.effect("ends with Timeout when a page fetched in time is read past the Search's time, whatever it holds", () =>
    Effect.gen(function*() {
      const { clock, leap } = leaping(yield* Clock.Clock)
      // A page of results, and one the backend cannot read, which would end the Search with UnreadableResultsPage.
      for (const html of [bingPage({ results: results(10) }), bingPage({})]) {
        const searcher = searcherOver((request) => {
          const { data, meta } = answered(request, html)
          // The Search's time runs out as its page's HTML is read, once the Fetch has answered in time.
          return Effect.succeed({
            meta,
            data: {
              url: data.url,
              get rawHtml() {
                leap(1_200)
                return html
              }
            }
          })
        })
        const error = yield* searcher.search(search({ timeoutMs: 1_000 })).pipe(
          Effect.flip,
          Effect.provideService(Clock.Clock, clock)
        )
        assert.deepInclude(error, { _tag: "Timeout", timeoutMs: 1_000 })
      }
    }))

  it.effect("ends with Timeout when a page's Fetch answers past the Search's time while no timer could fire", () =>
    Effect.gen(function*() {
      const { clock, leap } = leaping(yield* Clock.Clock)
      for (const lateAnswer of [blocked, { results: results(10) }]) {
        const searcher = searcherOver((request) =>
          Effect.suspend(() => {
            leap(1_200)
            return "_tag" in lateAnswer
              ? Effect.fail(lateAnswer)
              : Effect.succeed(answered(request, bingPage(lateAnswer)))
          })
        )
        const error = yield* searcher.search(search({ timeoutMs: 1_000 })).pipe(
          Effect.flip,
          Effect.provideService(Clock.Clock, clock)
        )
        assert.deepInclude(error, { _tag: "Timeout", timeoutMs: 1_000 })
      }
    }))

  it.effect("holds a page's Fetch to the Search's deadline, though the thread was held after the time left was read", () =>
    Effect.gen(function*() {
      // The Search reads its clock as it starts, and again for its first page's time left; the clock then leaps
      // 350 ms, as when the thread was held there, before the page's time limit starts. A stalled page, and one
      // refused 800 ms after its Fetch starts, 1,150 ms into the Search.
      const base = yield* Clock.Clock
      for (const answer of ["stalls", "refuses"] as const) {
        let readings = 0
        const clock = withMonotonicTime(
          base,
          () => base.monotonicTimeNanosUnsafe() + (++readings > 2 ? 350_000_000n : 0n)
        )
        const requests: Array<FetchRequest> = []
        const searcher = searcherOver((request) => {
          requests.push(request)
          return answer === "stalls" ? Effect.never : Effect.andThen(Effect.sleep("800 millis"), Effect.fail(blocked))
        })
        // Read on the test's own clock, which the Search's leap does not move, and so no reading of the Search's.
        const started = yield* Monotonic.now
        const searching = yield* Effect.forkChild(
          searcher.search(search({ timeoutMs: 1_000 })).pipe(
            Effect.flip,
            Effect.zip(Monotonic.now),
            Effect.provideService(Clock.Clock, clock)
          )
        )
        yield* TestClock.adjust("2 seconds")
        const [error, ended] = yield* Fiber.join(searching)
        // Its end, read on the Search's clock, past the leap.
        const tookMs = ended - started
        // The page's time left was read before the leap.
        assert.strictEqual(requests[0]?.timeoutMs, 1_000)
        assert.deepInclude(error, { _tag: "Timeout", timeoutMs: 1_000 })
        assert.strictEqual(tookMs, 1_000)
      }
    }))

  it.effect("ends with Timeout when its own work after a page read in time takes it past its time", () =>
    Effect.gen(function*() {
      // A page read in time whose only result leads nowhere, which ends a Search in time as unreadable; a slow
      // log line after the page is read takes the Search past its time.
      const { clock, leap } = leaping(yield* Clock.Clock)
      const logger = Logger.make((options) => {
        if (String(options.message) === "A results page was read") leap(1_200)
      })
      const { searcher } = searcherAnswering(() => ({
        results: [{ title: "Mail", url: "mailto:someone@example.com" }]
      }))
      const error = yield* searcher.search(search({ timeoutMs: 1_000 })).pipe(
        Effect.flip,
        Effect.provide(Logger.layer([logger])),
        Effect.provideService(References.MinimumLogLevel, "Debug"),
        Effect.provideService(Clock.Clock, clock)
      )
      assert.deepInclude(error, { _tag: "Timeout", timeoutMs: 1_000 })
    }))

  it.effect("ends with Timeout when its span's annotation of its results takes it past its time", () =>
    Effect.gen(function*() {
      // A page of results read in time; a tracer holds the thread 1,200 ms as the Search's results are annotated.
      const { clock, leap } = leaping(yield* Clock.Clock)
      const tracer = Tracer.make({
        span(options) {
          const span = Tracer.nativeTracer.span(options)
          const attribute = span.attribute.bind(span)
          span.attribute = (key, value) => {
            attribute(key, value)
            if (key === "search.results") leap(1_200)
          }
          return span
        }
      })
      const { searcher } = searcherAnswering(() => ({ results: results(10) }))
      const error = yield* searcher.search(search({ timeoutMs: 1_000 })).pipe(
        Effect.flip,
        Effect.provideService(Tracer.Tracer, tracer),
        Effect.provideService(Clock.Clock, clock)
      )
      assert.deepInclude(error, { _tag: "Timeout", timeoutMs: 1_000 })
    }))

  it.effect("counts its time from its first step, its span's opening annotations among what it holds", () =>
    Effect.gen(function*() {
      // A tracer holds the thread 1,200 ms of a 1,000 ms Search as its backend is annotated, before any page.
      const { clock, leap } = leaping(yield* Clock.Clock)
      const tracer = Tracer.make({
        span(options) {
          const span = Tracer.nativeTracer.span(options)
          const attribute = span.attribute.bind(span)
          span.attribute = (key, value) => {
            attribute(key, value)
            if (key === "search.backend") leap(1_200)
          }
          return span
        }
      })
      const { requests, searcher } = searcherAnswering(() => ({ results: results(10) }))
      const error = yield* searcher.search(search({ timeoutMs: 1_000 })).pipe(
        Effect.flip,
        Effect.provideService(Tracer.Tracer, tracer),
        Effect.provideService(Clock.Clock, clock)
      )
      assert.deepInclude(error, { _tag: "Timeout", timeoutMs: 1_000 })
      assert.strictEqual(requests.length, 0)
    }))

  it.effect("keeps its time unrounded, neither shorter nor longer, from a start within a millisecond", () =>
    Effect.gen(function*() {
      // The Search starts 0.9 ms into a millisecond; its page's HTML is read, and its answer made, 999.9 ms after
      // its start, then exactly 1,000 ms after it.
      const base = yield* Clock.Clock
      const html = bingPage({ results: results(10) })
      const endings = []
      for (const tookNanos of [999_900_000n, 1_000_000_000n]) {
        let heldNanos = 0n
        const clock = withMonotonicTime(base, () => base.monotonicTimeNanosUnsafe() + 900_000n + heldNanos)
        const searcher = searcherOver((request) => {
          const { data, meta } = answered(request, html)
          return Effect.succeed({
            meta,
            data: {
              url: data.url,
              get rawHtml() {
                heldNanos = tookNanos
                return html
              }
            }
          })
        })
        endings.push(
          yield* searcher.search(search({ timeoutMs: 1_000 })).pipe(
            Effect.result,
            Effect.provideService(Clock.Clock, clock)
          )
        )
      }
      const [inTime, atTime] = endings
      assert.isTrue(inTime !== undefined && Result.isSuccess(inTime))
      assert.isTrue(atTime !== undefined && Result.isFailure(atTime))
      if (atTime !== undefined && Result.isFailure(atTime)) {
        assert.deepInclude(atTime.failure, { _tag: "Timeout", timeoutMs: 1_000 })
      }
    }))

  it.effect("gives a Search answered within its time a total time below its limit", () =>
    Effect.gen(function*() {
      // A page of results whose HTML is read, and the answer made, 999.5 ms into a 1,000 ms Search.
      const base = yield* Clock.Clock
      let heldNanos = 0n
      const clock = withMonotonicTime(base, () => base.monotonicTimeNanosUnsafe() + heldNanos)
      const html = bingPage({ results: results(10) })
      const searcher = searcherOver((request) => {
        const { data, meta } = answered(request, html)
        return Effect.succeed({
          meta,
          data: {
            url: data.url,
            get rawHtml() {
              heldNanos = 999_500_000n
              return html
            }
          }
        })
      })
      const { meta } = yield* searcher.search(search({ timeoutMs: 1_000 })).pipe(
        Effect.provideService(Clock.Clock, clock)
      )
      assert.strictEqual(meta.timingsMs.total, 999)
    }))

  it.effect("ends with Timeout when its answer is made past its time by less than a millisecond", () =>
    Effect.gen(function*() {
      // A page of results read in time, whose HTML is read, and so the answer made, at 1,000.5 ms of 1,000.
      const base = yield* Clock.Clock
      let heldNanos = 0n
      const clock = withMonotonicTime(base, () => base.monotonicTimeNanosUnsafe() + heldNanos)
      const html = bingPage({ results: results(10) })
      const searcher = searcherOver((request) => {
        const { data, meta } = answered(request, html)
        return Effect.succeed({
          meta,
          data: {
            url: data.url,
            get rawHtml() {
              heldNanos = 1_000_500_000n
              return html
            }
          }
        })
      })
      const error = yield* searcher.search(search({ timeoutMs: 1_000 })).pipe(
        Effect.flip,
        Effect.provideService(Clock.Clock, clock)
      )
      assert.deepInclude(error, { _tag: "Timeout", timeoutMs: 1_000 })
    }))

  it.effect("ends with Timeout whenever it ends at or past its time, however long its pages take and however they answer", () =>
    Effect.gen(function*() {
      // How many of the Searches drawn ended at or past their time, the case the property holds, so that a run
      // that drew none of them fails rather than checking nothing.
      let late = 0
      const draws = Schema.Tuple([
        Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: 5_000 })),
        Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1_500 })),
        Schema.Tuple([PageTurn, PageTurn, PageTurn])
      ])
      const checked = yield* Arbitrary.checkEffect(
        Arbitrary.schema(draws),
        ([timeoutMs, loggingHeldMs, turns]) =>
          Effect.gen(function*() {
            const { clock, leap } = leaping(yield* Clock.Clock)
            // The Search's own work holds the thread too, as its line on each page read is logged.
            const logger = Logger.make((options) => {
              if (String(options.message) === "A results page was read") leap(loggingHeldMs)
            })
            const failed = new NavigationFailed({
              message: "The page could not be loaded",
              reason: "ERR_CONNECTION_RESET"
            })
            // How each outcome answers a page, from 0.
            const answers: Record<typeof PageTurn.Type["outcome"], (page: number) => Answer> = {
              "results": (page) => ({ results: results(10, page * 10 + 1), next: true }),
              "last results": (page) => ({ results: results(10, page * 10 + 1) }),
              "nothing found": () => ({ nothingFound: true }),
              "unreadable": () => ({}),
              "leading nowhere": () => ({ results: [{ title: "Mail", url: "mailto:someone@example.com" }] }),
              "refused": () => blocked,
              "failed": () => failed,
              "unanswered": () => ({ results: results(10), redirected: true })
            }
            const searcher = searcherOver((request) => {
              const page = pageOf(request)
              const turn = turns[Math.min(page, turns.length - 1)] ?? turns[0]
              return Effect.andThen(
                Effect.sleep(`${turn.delayMs} millis`),
                Effect.suspend(() => {
                  leap(turn.heldMs)
                  const answer = answers[turn.outcome](page)
                  if ("_tag" in answer) return Effect.fail(answer)
                  const url = answer.redirected === true ? `${request.url}&rdr=1&rdrig=5D2F0A` : request.url
                  return Effect.succeed(answered(request, bingPage(answer), url))
                })
              )
            })
            // Read on the test's own clock, which the leaps do not move, as the Search's starts.
            const started = yield* Monotonic.now
            const searching = yield* Effect.forkChild(
              searcher.search(search({ limit: 30, timeoutMs })).pipe(
                Effect.result,
                Effect.zip(Monotonic.now),
                Effect.provide(Logger.layer([logger])),
                Effect.provideService(References.MinimumLogLevel, "Debug"),
                Effect.provideService(Clock.Clock, clock)
              )
            )
            yield* TestClock.adjust("1 minute")
            const [result, ended] = yield* Fiber.join(searching)
            if (ended - started < timeoutMs) return true
            late++
            return Result.isFailure(result) && result.failure._tag === "Timeout" &&
              result.failure.timeoutMs === timeoutMs
          }).pipe(Effect.scoped)
      )
      assert.isUndefined(Arbitrary.formatCheckFailure(checked))
      assert.isAbove(late, 0)
    }))

  it.effect("answers at its time while a page's Fetch it stopped is still closing what it opened", () =>
    Effect.gen(function*() {
      let closed = false
      // The second page's Fetch hangs, and takes 2 seconds to close once stopped.
      const searcher = searcherOver((request) =>
        pageOf(request) === 0
          ? Effect.as(Effect.sleep("4500 millis"), answered(request, bingPage({ results: results(10), next: true })))
          : Effect.never.pipe(Effect.onInterrupt(() =>
            Effect.sleep("2 seconds").pipe(Effect.andThen(Effect.sync(() => {
              closed = true
            })))
          ))
      )
      const started = yield* Monotonic.now
      const searching = yield* Effect.forkChild(
        searcher.search(search({ limit: 20, timeoutMs: 5_000 })).pipe(Effect.flip, Effect.zip(Monotonic.now))
      )
      yield* TestClock.adjust("10 seconds")
      const [error, ended] = yield* Fiber.join(searching)
      assert.deepInclude(error, { _tag: "Timeout", timeoutMs: 5_000 })
      assert.strictEqual(ended - started, 5_000)
      // The stopped Fetch still finished closing, after the Search had answered.
      assert.isTrue(closed)
    }))

  // A page's Fetch whose browser's network service stopped asks that service
  // once its own time has run out, which the Search's deadline can cut short
  // before it asks: the Search asks the headless browsers its pages run in.
  it.effect("asks its pages' browsers at its time, and ends with the Engine's own error when one was found stalled since it started, and with Timeout otherwise", () =>
    Effect.gen(function*() {
      const reason = "The browser's network service did not answer in the 5003 ms its check waited"
      for (const found of [reason, undefined]) {
        const asked: Array<{ readonly headed: boolean; readonly since: number }> = []
        const searcher = searcherOver(() => Effect.never, undefined, (options) =>
          Effect.sync(() => {
            asked.push(options)
            return found
          }))
        const started = yield* Monotonic.now
        const searching = yield* Effect.forkChild(
          searcher.search(search({ timeoutMs: 5_000 })).pipe(Effect.flip, Effect.zip(Monotonic.now))
        )
        yield* TestClock.adjust("10 seconds")
        const [error, ended] = yield* Fiber.join(searching)
        assert.strictEqual(ended - started, 5_000)
        assert.deepStrictEqual(asked, [{ headed: false, since: started }])
        if (found === undefined) assert.deepInclude(error, { _tag: "Timeout", timeoutMs: 5_000 })
        else {
          assert.strictEqual(error._tag, "Internal")
          assert.strictEqual(
            error._tag === "Internal" ? error.message : "",
            `The Engine's browser stopped loading pages, whatever their site: ${reason}. It is replaced, and the next `
              + "request starts on a new one"
          )
        }
      }
    }))

  it.effect("ends with Timeout at its time, whatever a page's Fetch would answer after, at the first page or a later one", () =>
    Effect.gen(function*() {
      // The Search has 5 seconds. Each page before the slow one answers in 4.5; the slow one answers 5.25 seconds
      // into the Search, past its time: as the first page, given 5 seconds, or as the second, given the least a
      // Fetch takes, 1 second, though 0.5 is left, and so within its Fetch's own time.
      for (const slowPage of [0, 1]) {
        for (const lateAnswer of [blocked, { results: results(10, 11), next: true }]) {
          const answeredLate: Array<number> = []
          const searcher = searcherOver((request) =>
            Effect.gen(function*() {
              const page = pageOf(request)
              if (page < slowPage) {
                yield* Effect.sleep("4500 millis")
                return answered(request, bingPage({ results: results(10), next: true }))
              }
              yield* Effect.sleep(slowPage === 0 ? "5250 millis" : "750 millis")
              answeredLate.push(page)
              if ("_tag" in lateAnswer) return yield* Effect.fail(lateAnswer)
              return answered(request, bingPage(lateAnswer))
            })
          )
          const searching = yield* Effect.forkChild(searcher.search(search({ limit: 20, timeoutMs: 5_000 })))
          yield* TestClock.adjust("6 seconds")
          const error = yield* Fiber.join(searching).pipe(Effect.flip)
          assert.deepInclude(error, { _tag: "Timeout", timeoutMs: 5_000 })
          // The Search ended at its time, without waiting for the slow page's answer.
          assert.deepStrictEqual(answeredLate, [])
        }
      }
    }))

  it.effect("ends with a page's own error, naming no URL, which a redirect could make hold the query", () =>
    Effect.gen(function*() {
      const refused = new Blocked({
        message: "The site refused https://www.bing.com/private/words/of/the/caller (HTTP 403)",
        verdict: "blocked",
        status: 403,
        attempts: 3
      })
      const navigation = new NavigationFailed({
        message: "Could not load https://www.bing.com/private/words?q=x: ERR_CONNECTION_RESET",
        reason: "ERR_CONNECTION_RESET"
      })
      for (const failure of [refused, navigation]) {
        const error = yield* searcherAnswering(() => failure).searcher.search(search()).pipe(Effect.flip)
        assert.strictEqual(error._tag, failure._tag)
        assert.notInclude(error.message, "private")
        assert.include(error.message, "the results page")
      }
      const error = yield* searcherAnswering(() => refused).searcher.search(search()).pipe(Effect.flip)
      // The page as the server sent it and the page a browser builds were each refused after 3 attempts.
      assert.deepInclude(error, { _tag: "Blocked", verdict: "blocked", status: 403, attempts: 6 })
    }))

  it.effect("keeps its time on the monotonic clock, whatever the wall clock does during it", () =>
    Effect.gen(function*() {
      // The wall clock steps an hour back, or an hour on, during the page's Fetch.
      const testClock = yield* Clock.Clock
      for (const stepMs of [-hour, hour]) {
        const { clock, step } = steppedBy(testClock, stepMs)
        const searcher = searcherOver((request) =>
          Effect.gen(function*() {
            step()
            yield* TestClock.adjust("1 second").pipe(Effect.provideService(Clock.Clock, testClock))
            return answered(request, bingPage({ results: results(10) }))
          })
        )
        const { meta } = yield* searcher.search(search({ timeoutMs: 5_000 })).pipe(
          Effect.provideService(Clock.Clock, clock)
        )
        assert.strictEqual(meta.timingsMs.total, 1_000)
      }
    }))

  it.effect("fetches the first page of the shortest Search, though its clock moved before the page", () =>
    Effect.gen(function*() {
      // A monotonic clock that moves a millisecond at each reading.
      const base = yield* Clock.Clock
      let readings = 0n
      const clock = withMonotonicTime(base, () => base.monotonicTimeNanosUnsafe() + 1_000_000n * ++readings)
      const { requests, searcher } = searcherAnswering(() => ({ results: results(10) }))
      const { data } = yield* searcher.search(search({ timeoutMs: 1_000 })).pipe(
        Effect.provideService(Clock.Clock, clock)
      )
      assert.strictEqual(data.results.length, 10)
      assert.strictEqual(requests[0]?.timeoutMs, 1_000)
    }))

  it.effect("puts the query on no log line and no span of its own", () =>
    Effect.gen(function*() {
      const query = "private words of the caller"
      const lines: Array<string> = []
      const logger = Logger.make((options) => {
        lines.push(JSON.stringify([options.message, options.fiber.getRef(References.CurrentLogAnnotations)]))
      })
      const spans: Array<Tracer.Span> = []
      const tracer = Tracer.make({
        span(options) {
          const span = Tracer.nativeTracer.span(options)
          spans.push(span)
          return span
        }
      })
      // Results about the query, so that each page is read at once.
      const { searcher } = searcherAnswering((page) => ({
        results: results(10, page * 10 + 1).map((result) => ({ ...result, snippet: query })),
        next: page < 1
      }))
      yield* searcher.search(search({ query, limit: 20 })).pipe(
        Effect.provide(Logger.layer([logger])),
        Effect.provideService(References.MinimumLogLevel, "Debug"),
        Effect.provideService(Tracer.Tracer, tracer)
      )
      // The Search's own lines and spans were seen: a page read logs one, and each page's read, whether it is read
      // without a browser, its Fetch, the time limit it is held to, its reading and its parse have a span, after the
      // span of the Searcher's making.
      assert.strictEqual(lines.length, 2)
      assert.deepStrictEqual(spans.map((span) => span.name), [
        "Searcher.make",
        "Searcher.search",
        "Searcher.tryOn",
        "Searcher.readPages",
        "Searcher.readPage",
        "Searcher.pageWithoutBrowserOf",
        "Searcher.fetchPage",
        "TimeLimit.until",
        "Searcher.readAnswered",
        "Searcher.parse",
        "Searcher.readPage",
        "Searcher.pageWithoutBrowserOf",
        "Searcher.fetchPage",
        "TimeLimit.until",
        "Searcher.readAnswered",
        "Searcher.parse"
      ])
      const recorded = JSON.stringify([lines, spans.map((span) => [span.name, [...span.attributes]])])
      for (const word of query.split(" ")) assert.notInclude(recorded, word)
    }))

  it.effect("records on each page's span, which stands for its untraced Fetch, the origin asked, how it ended and its time", () =>
    Effect.gen(function*() {
      const spans: Array<Tracer.Span> = []
      const tracer = Tracer.make({
        span(options) {
          const span = Tracer.nativeTracer.span(options)
          spans.push(span)
          return span
        }
      })
      // A page of results, then a later page the site refused, which a browser builds.
      const { requests, searcher } = searcherAnswering((page) =>
        page === 0 ? { results: results(10), next: true } : blocked
      )
      yield* searcher.search(search({ limit: 20 })).pipe(Effect.provideService(Tracer.Tracer, tracer), Effect.flip)
      const origin = new URL(requests[0]?.url ?? "").origin
      const pages = spans.filter((span) => span.name === "Searcher.fetchPage").map((span) => span.attributes)
      assert.deepStrictEqual(
        pages.map((attributes) => [attributes.get("search.page.origin"), attributes.get("search.page.ended")]),
        [[origin, "ok"], [origin, "Blocked"]]
      )
      for (const attributes of pages) assert.isAtLeast(Number(attributes.get("search.page.tookMs")), 0)
    }))
})

/** How a stand-in engine answers a results page: a page, its Verdict `ok` unless given, or an error of its Fetch. */
type ModeAnswer = (Page & { readonly redirected?: boolean; readonly verdict?: Verdict }) | FetchError

/**
 * A Searcher whose Fetch answers a results page asked for in `http` Mode
 * with `sent`, as the server sent it, and one asked for in a browser with
 * `built`, or `built` of its page, from 0, each written as the Bing
 * backend's pages are, and keeps the requests it was given.
 */
const searcherSendingAndBuilding = (sent: ModeAnswer, built: ModeAnswer | ((page: number) => ModeAnswer)) => {
  const requests: Array<FetchRequest> = []
  const searcher = searcherOver((request) => {
    requests.push(request)
    const answer = request.mode === "http" ? sent : typeof built === "function" ? built(pageOf(request)) : built
    if ("_tag" in answer) return Effect.fail(answer)
    const url = answer.redirected === true ? `${request.url}&rdr=1&rdrig=5D2F0A` : request.url
    const response = answered(request, bingPage(answer), url)
    return Effect.succeed({ ...response, meta: { ...response.meta, verdict: answer.verdict ?? "ok" } })
  })
  return { requests, searcher }
}

/** The page a browser builds in the cases below: ten results about night trains, numbered from 101. */
const builtPage: ModeAnswer = { results: aboutTrains(10, 101) }

/** The Mode each of `requests` asked for. */
const modesOf = (requests: ReadonlyArray<FetchRequest>) => requests.map((request) => request.mode)

/** The titles of the results of a Search's `data`, in order. */
const titlesOf = (data: { readonly results: ReadonlyArray<{ readonly title: string }> }) =>
  data.results.map((result) => result.title)

describe("Searcher's page read as the server sent it", () => {
  for (
    const [degradation, query, sent] of [
      ["reached by a redirect", "night trains", { results: aboutTrains(10), redirected: true }],
      ["answering another query", "night trains", { results: aboutTrains(10), echo: "night creams" }],
      ["about something else", "night trains", { results: aboutGardens(10) }],
      ["too thin", "night trains", { results: aboutTrains(3) }],
      [
        "of titles in another script",
        "night trains",
        { results: aboutTrains(10).map((result) => ({ ...result, title: "Ночные поезда" })) }
      ],
      ["saying the search found nothing", "night trains", { nothingFound: true }],
      ["of a query with no word to judge it by", "how to", { results: aboutTrains(10) }]
    ] as const
  ) {
    it.effect(`asks for a page a browser builds in place of one ${degradation}, in a new Fetch, and reads that one`, () =>
      Effect.gen(function*() {
        const { requests, searcher } = searcherSendingAndBuilding(sent, builtPage)
        const { data, meta } = yield* searcher.search(search({ query }))
        assert.deepStrictEqual(modesOf(requests), ["http", "headless"])
        assert.strictEqual(requests[0]?.url, requests[1]?.url)
        assert.strictEqual(data.results[0]?.title, "Night trains, Result 101")
        assert.deepStrictEqual(meta.pages.map((page) => page.mode), ["headless"])
        // Its cost counts both Fetches.
        assert.deepStrictEqual(meta.cost, { bytes: 2_000, browserMs: 20, price: 0.2 })
      }))
  }

  describe("a page that shows results for a corrected spelling of the query", () => {
    const misspelled = "nigth trains"
    const corrected = (to: string) => ({
      results: aboutTrains(10),
      echo: misspelled,
      correction: { to, offered: misspelled }
    })

    it.effect("takes the page when the spelling its notice names is the query's, its results judged against it", () =>
      Effect.gen(function*() {
        const { requests, searcher } = searcherSendingAndBuilding(corrected("night trains"), builtPage)
        const { data, meta } = yield* searcher.search(search({ query: misspelled }))
        assert.deepStrictEqual(modesOf(requests), ["http"])
        assert.strictEqual(data.results[0]?.title, "Night trains, Result 1")
        assert.deepStrictEqual(meta.pages.map((page) => page.mode), ["http"])
        // The answer says which spelling its results are for.
        assert.strictEqual(data.correctedQuery, "night trains")
      }))

    it.effect("says no corrected spelling when its results are for the query as asked", () =>
      Effect.gen(function*() {
        const { searcher } = searcherSendingAndBuilding({ results: aboutTrains(10), echo: "night trains" }, builtPage)
        const { data } = yield* searcher.search(search({ query: "night trains" }))
        assert.strictEqual(data.results[0]?.title, "Night trains, Result 1")
        assert.notProperty(data, "correctedQuery")
      }))

    it.effect("says no corrected spelling when its page names another query, judged against the query asked", () =>
      Effect.gen(function*() {
        // A full set of results about the query asked, beside a notice naming another query.
        const sent = {
          results: aboutTrains(10),
          echo: "night trains",
          correction: { to: "night trains berlin", offered: "night trains" }
        }
        const { requests, searcher } = searcherSendingAndBuilding(sent, builtPage)
        const { data } = yield* searcher.search(search({ query: "night trains" }))
        // That page answered, and no browser's page in its place.
        assert.deepStrictEqual(modesOf(requests), ["http"])
        assert.strictEqual(data.results[0]?.title, "Night trains, Result 1")
        assert.notProperty(data, "correctedQuery")
      }))

    it.effect("asks a browser in place of one whose notice names no spelling of the query asked, or has none", () =>
      Effect.gen(function*() {
        const pages = [
          corrected("night"),
          corrected("night trains to vienna"),
          corrected("garden furniture"),
          // A suggestion offers no search of the query asked; a notice beside another query's results offers that one.
          { ...corrected("night trains"), correction: { to: "night trains" } },
          { ...corrected("night trains"), correction: { to: "night trains", offered: "light trains" } },
          { results: aboutTrains(10), echo: misspelled }
        ]
        for (const sent of pages) {
          const { requests, searcher } = searcherSendingAndBuilding(sent, builtPage)
          const { data } = yield* searcher.search(search({ query: misspelled }))
          assert.deepStrictEqual(modesOf(requests), ["http", "headless"])
          assert.strictEqual(data.results[0]?.title, "Night trains, Result 101")
          // The browser's page names no spelling, so the answer names none, whatever the page sent named.
          assert.notProperty(data, "correctedQuery")
        }
      }))

    it.effect("still judges the corrected results by every other rule, as too thin", () =>
      Effect.gen(function*() {
        const thin = { ...corrected("night trains"), results: aboutTrains(3) }
        const { requests, searcher } = searcherSendingAndBuilding(thin, builtPage)
        yield* searcher.search(search({ query: misspelled }))
        assert.deepStrictEqual(modesOf(requests), ["http", "headless"])
      }))

    it.effect("takes a page reached by a redirect when its results hold the spelling its notice names plainly", () =>
      Effect.gen(function*() {
        const sent = { results: aboutGardens(10), echo: misspelled }
        const redirected = { ...corrected("night trains"), results: aboutTrains(10, 101), redirected: true }
        const { data } = yield* searcherSendingAndBuilding(sent, redirected).searcher.search(
          search({ query: misspelled })
        )
        assert.strictEqual(data.results[0]?.title, "Night trains, Result 101")
        // Without the notice, the same page is degraded for its redirect, and the Search ends blocked.
        const unnamed = { results: aboutTrains(10, 101), echo: misspelled, redirected: true }
        const error = yield* searcherSendingAndBuilding(sent, unnamed).searcher.search(search({ query: misspelled }))
          .pipe(Effect.flip)
        assert.strictEqual(error._tag, "Blocked")
      }))

    it.effect("lets no part of a word its notice split go missing from a page reached by a redirect", () =>
      Effect.gen(function*() {
        const asked = "nighttrains vienna"
        const sent = { results: aboutGardens(10), echo: asked }
        // Results about night buses to Vienna hold two of the three words of `night trains vienna`.
        const buses = aboutTrains(10, 101).map((result) => ({
          ...result,
          title: result.title.replace("Night trains", "Night buses to Vienna"),
          snippet: "About night buses."
        }))
        const redirected = {
          results: buses,
          echo: asked,
          correction: { to: "night trains vienna", offered: asked },
          redirected: true
        }
        const error = yield* searcherSendingAndBuilding(sent, redirected).searcher.search(search({ query: asked }))
          .pipe(Effect.flip)
        assert.strictEqual(error._tag, "Blocked")
      }))
  })

  describe("a first page with few results that is the engine's full page", () => {
    // Three results about the query, with the full page's link to its next page and its related searches.
    const sparse = { results: aboutTrains(3), next: true, relatedSearches: ["sleeper trains"] }
    const sparseTitles = ["Night trains, Result 1", "Night trains, Result 2", "Night trains, Result 3"]
    // A page the engine reached by a redirect, whose results do not hold the query: degraded.
    const redirectedElsewhere = { results: aboutGardens(10, 101), redirected: true }

    it.effect("gives a Search that reads its first page alone the page a browser builds in its place, when that page answers", () =>
      Effect.gen(function*() {
        const { requests, searcher } = searcherSendingAndBuilding(sparse, builtPage)
        const { data, meta } = yield* searcher.search(search())
        assert.deepStrictEqual(modesOf(requests), ["http", "headless"])
        assert.strictEqual(data.results.length, 10)
        assert.strictEqual(data.results[0]?.title, "Night trains, Result 101")
        assert.deepStrictEqual(meta.pages.map((page) => page.mode), ["headless"])
      }))

    it.effect("answers a Search that reads its first page alone when the page a browser builds in its place fails", () =>
      Effect.gen(function*() {
        for (const built of [redirectedElsewhere, blocked]) {
          const { requests, searcher } = searcherSendingAndBuilding(sparse, built)
          const { data, meta } = yield* searcher.search(search())
          // The page a browser built in its place is not asked for once more.
          assert.deepStrictEqual(modesOf(requests), ["http", "headless"])
          assert.deepStrictEqual(titlesOf(data), sparseTitles)
          assert.deepStrictEqual(meta.pages.map((page) => page.mode), ["http"])
        }
      }))

    it.effect("answers a Search that reads its first page alone from a page as sent of five results or more, as before", () =>
      Effect.gen(function*() {
        const { requests, searcher } = searcherSendingAndBuilding({ ...sparse, results: aboutTrains(7) }, builtPage)
        const { data } = yield* searcher.search(search())
        assert.deepStrictEqual(modesOf(requests), ["http"])
        assert.strictEqual(data.results.length, 7)
      }))

    it.effect("is thin without a next page's link or without related searches, so a browser builds it", () =>
      Effect.gen(function*() {
        for (const sent of [{ ...sparse, next: false }, { ...sparse, relatedSearches: [] }]) {
          const { requests, searcher } = searcherSendingAndBuilding(sent, builtPage)
          const { data } = yield* searcher.search(search())
          assert.deepStrictEqual(modesOf(requests), ["http", "headless"])
          assert.strictEqual(data.results[0]?.title, "Night trains, Result 101")
        }
      }))

    it.effect("gives a Search that wants more the page a browser builds in its place, when that page answers", () =>
      Effect.gen(function*() {
        const { requests, searcher } = searcherSendingAndBuilding(sparse, builtPage)
        const { data, meta } = yield* searcher.search(search({ limit: 10 }))
        assert.deepStrictEqual(modesOf(requests), ["http", "headless"])
        assert.strictEqual(data.results.length, 10)
        assert.strictEqual(data.results[0]?.title, "Night trains, Result 101")
        assert.deepStrictEqual(meta.pages.map((page) => page.mode), ["headless"])
      }))

    it.effect("answers a Search that wants more when the page a browser builds in its place is degraded, and pages on", () =>
      Effect.gen(function*() {
        const { requests, searcher } = searcherSendingAndBuilding(
          sparse,
          (page) => page === 0 ? redirectedElsewhere : { results: aboutTrains(5, 201) }
        )
        const { data, meta } = yield* searcher.search(search({ limit: 10 }))
        // The page a browser built in its place is not asked for once more.
        assert.deepStrictEqual(modesOf(requests), ["http", "headless", "headless"])
        assert.deepStrictEqual(titlesOf(data), [
          ...sparseTitles,
          ...aboutTrains(5, 201).map((result) => result.title)
        ])
        assert.deepStrictEqual(meta.pages.map((page) => page.mode), ["http", "headless"])
      }))

    it.effect("answers so when the page a browser builds is refused, cannot be read or loaded, or runs out of time, and so does a later page", () =>
      Effect.gen(function*() {
        const failures: ReadonlyArray<ModeAnswer> = [
          redirectedElsewhere,
          blocked,
          { ...builtPage, verdict: "captcha" },
          new NavigationFailed({ message: "The page could not be loaded", reason: "ERR_CONNECTION_RESET" }),
          new Timeout({ message: "The page ran out of time", timeoutMs: 1_000 })
        ]
        for (const built of failures) {
          const { data } = yield* searcherSendingAndBuilding(sparse, built).searcher.search(search({ limit: 10 }))
          assert.deepStrictEqual(titlesOf(data), sparseTitles)
        }
      }))

    it.effect("answers within the Search's time when the page a browser builds in its place, or a later page, never comes", () =>
      Effect.gen(function*() {
        // A Search of 10 seconds; the page a browser builds never comes, or the first does, redirected off topic,
        // and the second never comes. Its browser's network service takes 5 seconds to answer when asked.
        for (const builtFirst of ["never", "redirected"] as const) {
          const requests: Array<FetchRequest> = []
          const searcher = searcherOver(
            (request) => {
              requests.push(request)
              if (request.mode === "http") return Effect.succeed(answered(request, bingPage(sparse)))
              if (pageOf(request) === 0 && builtFirst === "redirected") {
                return Effect.succeed(
                  answered(request, bingPage(redirectedElsewhere), `${request.url}&rdr=1&rdrig=5D2F0A`)
                )
              }
              return Effect.never
            },
            undefined,
            () => Effect.as(Effect.sleep("5 seconds"), undefined)
          )
          const searching = yield* Effect.forkChild(searcher.search(search({ limit: 10, timeoutMs: 10_000 })))
          // The page that never comes is asked for: the first a browser builds, or the second.
          while (requests.length < (builtFirst === "never" ? 2 : 3)) yield* Effect.yieldNow
          yield* TestClock.adjust("9800 millis")
          const { data, meta } = yield* Fiber.join(searching)
          assert.deepStrictEqual(titlesOf(data), sparseTitles, builtFirst)
          assert.isBelow(meta.timingsMs.total, 10_000)
        }
      }))

    it.effect("gives the browser's page in its place the Search's time, but for the moment the held page needs", () =>
      Effect.gen(function*() {
        // The page a browser builds comes clean 9.5 seconds into a Search of 10.
        const requests: Array<FetchRequest> = []
        const searcher = searcherOver((request) => {
          requests.push(request)
          return request.mode === "http"
            ? Effect.succeed(answered(request, bingPage(sparse)))
            : Effect.andThen(Effect.sleep("9500 millis"), Effect.succeed(answered(request, bingPage(builtPage))))
        })
        const searching = yield* Effect.forkChild(searcher.search(search({ limit: 10, timeoutMs: 10_000 })))
        while (requests.length < 2) yield* Effect.yieldNow
        yield* TestClock.adjust("9500 millis")
        const { data } = yield* Fiber.join(searching)
        assert.strictEqual(data.results.length, 10)
        assert.strictEqual(data.results[0]?.title, "Night trains, Result 101")
      }))

    it.effect("adds no later page about another query to the results the held page answered with", () =>
      Effect.gen(function*() {
        // The page a browser builds is redirected off topic; the second, which no redirect reached, is about
        // something else.
        const { requests, searcher } = searcherSendingAndBuilding(
          sparse,
          (page) => page === 0 ? redirectedElsewhere : { results: aboutGardens(5, 201) }
        )
        const { data } = yield* searcher.search(search({ limit: 10 }))
        assert.deepStrictEqual(titlesOf(data), sparseTitles)
        // The second page is asked for once more, as any degraded later page.
        assert.deepStrictEqual(requests.map((request) => [pageOf(request), request.mode]), [
          [0, "http"],
          [0, "headless"],
          [1, "headless"],
          [1, "headless"]
        ])
      }))

    it.effect("adds no later page whose search box shows another query to the results the held page answered with", () =>
      Effect.gen(function*() {
        // The second page a browser builds holds results that hold the query's words, for another query.
        const kits = { results: aboutTrains(5, 201), echo: "night trains model kits" }
        const { requests, searcher } = searcherSendingAndBuilding(
          sparse,
          (page) => page === 0 ? redirectedElsewhere : kits
        )
        const { data } = yield* searcher.search(search({ limit: 10 }))
        assert.deepStrictEqual(titlesOf(data), sparseTitles)
        assert.deepStrictEqual(requests.map((request) => [pageOf(request), request.mode]), [
          [0, "http"],
          [0, "headless"],
          [1, "headless"],
          [1, "headless"]
        ])
      }))

    it.effect("judges the later pages after a held page that named a spelling of the query against that spelling", () =>
      Effect.gen(function*() {
        const misspelled = "nigth trains"
        const corrected = { ...sparse, echo: misspelled, correction: { to: "night trains", offered: misspelled } }
        // The second page a browser builds shows the query asked in its search box, and no notice.
        const later = { results: aboutTrains(5, 201), echo: misspelled }
        const { searcher } = searcherSendingAndBuilding(
          corrected,
          (page) => page === 0 ? redirectedElsewhere : later
        )
        const { data } = yield* searcher.search(search({ query: misspelled, limit: 10 }))
        assert.deepStrictEqual(titlesOf(data), [...sparseTitles, ...titlesOf({ results: later.results })])
      }))

    it.effect("names the held page's spelling when the browser's page in its place answers without the notice", () =>
      Effect.gen(function*() {
        const misspelled = "nigth trains"
        const corrected = { ...sparse, echo: misspelled, correction: { to: "night trains", offered: misspelled } }
        // The browser's page shows the query asked in its search box, results about the spelling, and no notice.
        const inPlace = { results: aboutTrains(10, 101), echo: misspelled }
        const { searcher } = searcherSendingAndBuilding(corrected, inPlace)
        const { data } = yield* searcher.search(search({ query: misspelled }))
        assert.deepStrictEqual(titlesOf(data), titlesOf({ results: inPlace.results }))
        // Its results were judged against the held page's spelling, so the answer names it.
        assert.strictEqual(data.correctedQuery, "night trains")
      }))

    it.effect("adds no later page whose notice names another spelling than the held page's", () =>
      Effect.gen(function*() {
        const misspelled = "nigth trains boton"
        const corrected = {
          ...sparse,
          echo: misspelled,
          correction: { to: "night trains boston", offered: misspelled }
        }
        // The second page a browser builds names another spelling, whose results share the query's words.
        const later = {
          results: aboutTrains(5, 201).map((result) => ({
            ...result,
            title: result.title.replace("Night trains", "Night trains to Bolton")
          })),
          echo: misspelled,
          correction: { to: "night trains bolton", offered: misspelled }
        }
        const { requests, searcher } = searcherSendingAndBuilding(
          corrected,
          (page) => page === 0 ? redirectedElsewhere : later
        )
        const { data } = yield* searcher.search(search({ query: misspelled, limit: 10 }))
        assert.deepStrictEqual(titlesOf(data), sparseTitles)
        assert.deepStrictEqual(requests.map((request) => [pageOf(request), request.mode]), [
          [0, "http"],
          [0, "headless"],
          [1, "headless"],
          [1, "headless"]
        ])
      }))

    it.effect("is thin when the engine reached it by a redirect, as its few results may be another query's", () =>
      Effect.gen(function*() {
        // Three results about night trains to Berlin, on a page reached by a redirect that shows the query asked
        // in its search box, from whose results the words rule lets one word of the query go missing.
        const query = "night trains vienna"
        const toBerlin = aboutTrains(3).map((result) => ({
          ...result,
          title: result.title.replace("Night trains", "Night trains to Berlin")
        }))
        const redirected = { ...sparse, results: toBerlin, echo: query, redirected: true }
        const { requests, searcher } = searcherSendingAndBuilding(redirected, builtPage)
        const { data } = yield* searcher.search(search({ query }))
        assert.deepStrictEqual(modesOf(requests), ["http", "headless"])
        assert.strictEqual(data.results[0]?.title, "Night trains, Result 101")
      }))

    describe("which query a page says it answers, at each place a page can answer", () => {
      // What a page's notice and search box say of the query its results are for, for a Search of `asked`: the query
      // asked itself (no notice), a spelling of it, a shortened query and another query. Each page's results are
      // about night trains to Vienna, so the words judge never refuses them on their own.
      const asked = "night trains vienna"
      const says = {
        same: { echo: asked },
        spelling: { echo: "nigth trains vienna", correction: { to: asked, offered: "nigth trains vienna" } },
        shortened: { echo: asked, correction: { to: "night trains", offered: asked } },
        another: { echo: asked, correction: { to: "night trains berlin", offered: asked } }
      } as const
      type Says = keyof typeof says
      const kinds: ReadonlyArray<Says> = ["same", "spelling", "shortened", "another"]
      // The query each case's Search asks: the misspelled one for a spelling, so that its notice names a spelling.
      const queryOf = (kind: Says) => kind === "spelling" ? "nigth trains vienna" : asked
      const short = (kind: Says) => ({ ...sparse, results: toVienna(3), ...says[kind] })
      const heldTitles = toVienna(3).map((result) => result.title)
      // A clean short full page as sent whose search box shows the query its Search asks, and no notice.
      const heldOf = (kind: Says) => ({ ...sparse, results: toVienna(3), echo: queryOf(kind) })

      // Where the page answers, how the stand-in engine answers each page, and what the Search returns for each kind.
      const places: ReadonlyArray<{
        readonly place: string
        readonly limit?: number
        readonly sent: (kind: Says) => ModeAnswer
        readonly built: (kind: Says) => ModeAnswer | ((page: number) => ModeAnswer)
        readonly outcome: Record<Says, "held" | "built" | "held and later" | "Blocked">
        // The kinds whose answer names the spelling its results are for: only where the first page it answers from
        // named one.
        readonly names: ReadonlyArray<Says>
      }> = [
        {
          // A short full page as sent, whose browser's page in its place fails: it answers only for what it says
          // answers the query asked, or a spelling of it.
          place: "the first page as sent, held, when the browser's page fails",
          sent: short,
          built: () => redirectedElsewhere,
          outcome: { same: "held", spelling: "held", shortened: "Blocked", another: "Blocked" },
          names: ["spelling"]
        },
        {
          // A clean short full page as sent of the query its Search asks, then the browser's page in its place, which says
          // `kind`: that page answers only when it says what the held page answered.
          place: "the browser's page in place of a held page",
          sent: (kind) => heldOf(kind),
          built: (kind) => ({ results: toVienna(10, 101), ...says[kind] }),
          outcome: { same: "built", spelling: "held", shortened: "held", another: "held" },
          names: []
        },
        {
          // A clean short full page as sent of the query its Search asks, the browser's page in its place redirected off topic,
          // then a later page that says `kind`, for a Search that wants ten.
          place: "a later page after a held page",
          limit: 10,
          sent: (kind) => heldOf(kind),
          built: (kind) => (page) => page === 0 ? redirectedElsewhere : { results: toVienna(5, 201), ...says[kind] },
          outcome: { same: "held and later", spelling: "held", shortened: "held", another: "held" },
          names: []
        }
      ]

      for (const { built, limit, names, outcome, place, sent } of places) {
        for (const kind of kinds) {
          it.effect(`${place}: a page that says ${{ same: "the query asked", spelling: "a spelling of it", shortened: "a shortened query", another: "another query" }[kind]} gives ${outcome[kind]}`, () =>
            Effect.gen(function*() {
              const { searcher } = searcherSendingAndBuilding(sent(kind), built(kind))
              const searched = yield* searcher.search(
                search({ query: queryOf(kind), ...(limit === undefined ? {} : { limit }) })
              ).pipe(Effect.result)
              if (outcome[kind] === "Blocked") {
                assert.isTrue(Result.isFailure(searched) && searched.failure._tag === "Blocked", kind)
                return
              }
              assert.isTrue(Result.isSuccess(searched), kind)
              if (!Result.isSuccess(searched)) return
              const titles = titlesOf(searched.success.data)
              const expected = {
                held: heldTitles,
                "held and later": [...heldTitles, ...toVienna(5, 201).map((result) => result.title)],
                built: toVienna(10, 101).map((result) => result.title)
              }[outcome[kind]]
              assert.deepStrictEqual(titles, expected, kind)
              assert.strictEqual(searched.success.data.correctedQuery, names.includes(kind) ? asked : undefined, kind)
            }))
        }
      }
    })

    it.effect("still ends blocked when the page read first was degraded for another reason", () =>
      Effect.gen(function*() {
        const offTopic = { ...sparse, results: aboutGardens(3) }
        const thin = { results: aboutTrains(3) }
        for (const sent of [offTopic, thin]) {
          const error = yield* searcherSendingAndBuilding(sent, redirectedElsewhere).searcher.search(
            search({ limit: 10 })
          ).pipe(Effect.flip)
          assert.strictEqual(error._tag, "Blocked")
        }
      }))
  })

  it.effect("asks for a page a browser builds in place of one the site refused, of any kind, and reads that one", () =>
    Effect.gen(function*() {
      for (const verdict of ["challenge", "blocked", "captcha"] as const) {
        const refused = new Blocked({ message: "The site refused the page", verdict, status: 403, attempts: 1 })
        const { requests, searcher } = searcherSendingAndBuilding(refused, builtPage)
        const { data } = yield* searcher.search(search())
        assert.deepStrictEqual(modesOf(requests), ["http", "headless"], verdict)
        assert.strictEqual(data.results.length, 10, verdict)
      }
    }))

  it.effect("asks for a page a browser builds in place of one that is no results page, and reads that one", () =>
    Effect.gen(function*() {
      const nowhere = [{ title: "Night trains by mail", url: "mailto:someone@example.com" }]
      for (
        const sent of [{}, { results: aboutTrains(10), verdict: "empty" }, { results: nowhere }] satisfies Array<
          ModeAnswer
        >
      ) {
        const { requests, searcher } = searcherSendingAndBuilding(sent, builtPage)
        const { data } = yield* searcher.search(search())
        assert.deepStrictEqual(modesOf(requests), ["http", "headless"])
        assert.strictEqual(data.results.length, 10)
      }
      // A page its Fetch was served and refused to read.
      const refusing: Array<FetchRequest> = []
      const { data } = yield* searcherOver((request, options) => {
        refusing.push(request)
        if (request.mode !== "http") return Effect.succeed(answered(request, bingPage(builtPage)))
        const error = new InvalidRequest({ message: "Refused", meta: refusedPageMeta })
        return Effect.fail(options?.pageRefused?.({ error, reason: "it sent a body larger than 10 MiB" }) ?? error)
      }).search(search())
      assert.deepStrictEqual(modesOf(refusing), ["http", "headless"])
      assert.strictEqual(data.results.length, 10)
    }))

  it.effect("ends with Blocked, counting both pages' attempts, when the page a browser builds is degraded too", () =>
    Effect.gen(function*() {
      const { requests, searcher } = searcherSendingAndBuilding(blocked, { results: aboutTrains(10), redirected: true })
      const error = yield* searcher.search(search()).pipe(Effect.flip)
      assert.deepStrictEqual(modesOf(requests), ["http", "headless"])
      // The refused page's 3 attempts and the built page's 2, with the built page's status.
      assert.deepInclude(error, { _tag: "Blocked", verdict: "blocked", status: 200, attempts: 5 })
    }))

  it.effect("ends as the page a browser builds ends when that one cannot be read or is refused", () =>
    Effect.gen(function*() {
      const unreadable = searcherSendingAndBuilding({ results: aboutGardens(10) }, {})
      assert.deepInclude(yield* unreadable.searcher.search(search()).pipe(Effect.flip), {
        _tag: "UnreadableResultsPage",
        page: 0
      })
      const refused = searcherSendingAndBuilding({ results: aboutGardens(10) }, blocked)
      // The refusal, with the degraded page's 2 attempts besides its own 3.
      assert.deepStrictEqual(
        yield* refused.searcher.search(search()).pipe(Effect.flip),
        new Blocked({ ...blockedFields(blocked), attempts: 5 })
      )
      for (const { requests } of [unreadable, refused]) assert.deepStrictEqual(modesOf(requests), ["http", "headless"])
    }))

  it.effect("asks for a page a browser builds in place of one its Fetch could not load, and reads that one", () =>
    Effect.gen(function*() {
      const failed = new NavigationFailed({ message: "The page could not be loaded", reason: "ERR_CONNECTION_RESET" })
      const { requests, searcher } = searcherSendingAndBuilding(failed, builtPage)
      const { data } = yield* searcher.search(search())
      assert.deepStrictEqual(modesOf(requests), ["http", "headless"])
      assert.strictEqual(data.results[0]?.title, "Night trains, Result 101")
    }))

  it.effect("ends with any other error of the page's Fetch, asking for no page a browser builds", () =>
    Effect.gen(function*() {
      const failed = new Internal({ message: "The Engine failed" })
      const { requests, searcher } = searcherSendingAndBuilding(failed, builtPage)
      assert.deepStrictEqual(yield* searcher.search(search()).pipe(Effect.flip), failed)
      assert.deepStrictEqual(modesOf(requests), ["http"])
    }))

  it.effect("confirms in a browser that the results end when a first page read as the server sent it shows no next page", () =>
    Effect.gen(function*() {
      // As the server sends it, the first page holds 8 results and shows no next page; as a browser builds it, each
      // page holds ten and shows one.
      const requests: Array<FetchRequest> = []
      const searcher = searcherOver((request) => {
        requests.push(request)
        const page = pageOf(request)
        const shown = request.mode === "http"
          ? { results: aboutTrains(8) }
          : { results: aboutTrains(10, page * 10 + 1), next: true }
        return Effect.succeed(answered(request, bingPage(shown)))
      })
      const { data } = yield* searcher.search(search({ limit: 10 }))
      assert.deepStrictEqual(requests.map((request) => [pageOf(request), request.mode]), [
        [0, "http"],
        [0, "headless"]
      ])
      assert.strictEqual(data.results.length, 10)
      // A Search that wants no more than the page holds reads it alone.
      requests.length = 0
      assert.strictEqual((yield* searcher.search(search({ limit: 8 }))).data.results.length, 8)
      assert.deepStrictEqual(requests.map((request) => [pageOf(request), request.mode]), [[0, "http"]])
    }))

  it.effect("asks for the first page as a browser builds it when the page as the server sent it does not fill the Search, so that its results follow one ranking", () =>
    Effect.gen(function*() {
      // As the server sends it, the first page holds results 1 to 8, or 1 to 8 and 11 and 12, and shows a next page;
      // as a browser builds them, each page holds the next ten. A Search of up to ten results asks for the page as
      // the server sent it, then for the first page as a browser builds it; one of more asks for no page as sent.
      for (
        const [sentResults, limit, asked] of [
          [aboutTrains(8), 10, [[0, "http"], [0, "headless"]]],
          [aboutTrains(8), 15, [[0, "headless"], [1, "headless"]]],
          [[...aboutTrains(8), ...aboutTrains(2, 11)], 20, [[0, "headless"], [1, "headless"]]]
        ] as const
      ) {
        const requests: Array<FetchRequest> = []
        const searcher = searcherOver((request) => {
          requests.push(request)
          const page = pageOf(request)
          const shown = request.mode === "http"
            ? { results: sentResults, next: true }
            : { results: aboutTrains(10, page * 10 + 1), next: true }
          return Effect.succeed(answered(request, bingPage(shown)))
        })
        const { data } = yield* searcher.search(search({ limit }))
        assert.deepStrictEqual(
          data.results.map((result) => result.url),
          Array.from({ length: limit }, (_, i) => `https://example.com/${i + 1}`),
          `${sentResults.length} results as sent, limit ${limit}`
        )
        assert.deepStrictEqual<ReadonlyArray<unknown>>(
          requests.map((request) => [pageOf(request), request.mode]),
          asked
        )
      }
    }))

  it.effect("gives the page a browser builds in place of one as the server sent it that does not fill the Search the retry it has when asked for first", () =>
    Effect.gen(function*() {
      // As the server sends it, the first page holds 8 results about the query; as a browser builds it, it is
      // redirected the first time, then holds ten.
      const requests: Array<FetchRequest> = []
      const searcher = searcherOver((request) => {
        const built = requests.filter((earlier) => earlier.mode !== "http").length
        requests.push(request)
        if (request.mode === "http") {
          return Effect.succeed(answered(request, bingPage({ results: aboutTrains(8), next: true })))
        }
        const page = answered(request, bingPage({ results: aboutTrains(10), next: true }))
        return Effect.succeed(
          built === 0 ? { ...page, data: { ...page.data, url: `${request.url}&rdr=1&rdrig=5D2F0A` } } : page
        )
      })
      const { data } = yield* searcher.search(search({ limit: 10 }))
      assert.deepStrictEqual(modesOf(requests), ["http", "headless", "headless"])
      assert.strictEqual(data.results.length, 10)
    }))

  it.effect("asks for no page as the server sent it of a Search with less than ten seconds", () =>
    Effect.gen(function*() {
      // The Search has a second; a page as the server sent it takes 600 ms and holds 8 results, and one a browser
      // builds takes 500 or 600 ms and holds ten.
      for (const builtMs of [500, 600]) {
        const requests: Array<FetchRequest> = []
        const searcher = searcherOver((request) =>
          Effect.gen(function*() {
            requests.push(request)
            yield* Effect.sleep(request.mode === "http" ? "600 millis" : `${builtMs} millis`)
            const shown = request.mode === "http" ? aboutTrains(8) : aboutTrains(10)
            return answered(request, bingPage({ results: shown, next: true }))
          })
        )
        const searching = yield* Effect.forkChild(searcher.search(search({ limit: 10, timeoutMs: 1_000 })))
        yield* TestClock.adjust("2 seconds")
        const { data } = yield* Fiber.join(searching)
        assert.strictEqual(data.results.length, 10, `${builtMs} ms`)
        assert.deepStrictEqual(modesOf(requests), ["headless"], `${builtMs} ms`)
      }
    }))

  it.effect("gives the Fetch of a page as the server sent it a fifth of the Search's time as its own, and counts the attempts and cost of one that ran out of it", () =>
    Effect.gen(function*() {
      // The Search has 10 seconds; a page as the server sent it would take 3, a fifth of them being 2, and its Fetch,
      // as the Fetcher does, ends with Timeout once its own time runs out, with the meta of the attempt that began; a
      // page a browser builds takes 300 ms.
      const requests: Array<FetchRequest> = []
      const searcher = (redirected: boolean) =>
        searcherOver((request) =>
          Effect.gen(function*() {
            requests.push(request)
            if (request.mode === "http") {
              yield* Effect.sleep(Math.min(request.timeoutMs, 3_000))
              if (request.timeoutMs < 3_000) return yield* outOfTime(request, overdueMeta)
              return answered(request, bingPage({ results: aboutTrains(10) }))
            }
            yield* Effect.sleep("300 millis")
            const page = answered(request, bingPage({ results: aboutTrains(10, 101) }))
            return redirected ? { ...page, data: { ...page.data, url: `${request.url}&rdr=1&rdrig=5D2F0A` } } : page
          })
        )
      const started = yield* Monotonic.now
      const searching = yield* Effect.forkChild(
        searcher(false).search(search({ timeoutMs: 10_000 })).pipe(Effect.zip(Monotonic.now))
      )
      yield* TestClock.adjust("5 seconds")
      const [{ data, meta }, ended] = yield* Fiber.join(searching)
      assert.deepStrictEqual(requests.map((request) => [request.mode, request.timeoutMs]), [
        ["http", 2_000],
        ["headless", 8_000]
      ])
      assert.strictEqual(data.results[0]?.title, "Night trains, Result 101")
      assert.strictEqual(ended - started, 2_300)
      // Its cost counts what the page as sent's Fetch spent before its time ran out.
      assert.deepStrictEqual(meta.cost, { bytes: 5_096, browserMs: 10, price: 0.2 })
      // A fifth of 10,001 ms is rounded down, so that the Fetch is given no more than a fifth.
      requests.length = 0
      const longer = yield* Effect.forkChild(searcher(false).search(search({ timeoutMs: 10_001 })))
      yield* TestClock.adjust("5 seconds")
      yield* Fiber.join(longer)
      assert.deepStrictEqual(requests.map((request) => [request.mode, request.timeoutMs]), [
        ["http", 2_000],
        ["headless", 8_001]
      ])
      // A browser page degraded after it ends the Search with Blocked, counting the page as sent's attempt and the
      // browser page's 2.
      requests.length = 0
      const blocking = yield* Effect.forkChild(searcher(true).search(search({ timeoutMs: 10_000 })).pipe(Effect.flip))
      yield* TestClock.adjust("5 seconds")
      assert.deepInclude(yield* Fiber.join(blocking), { _tag: "Blocked", attempts: 3 })
      assert.deepStrictEqual(modesOf(requests), ["http", "headless"])
    }))

  it.effect("counts no attempt for a page as the server sent it whose Fetch ended before one began, and gives the page a browser builds in its place its own retry", () =>
    Effect.gen(function*() {
      // The page as sent's Fetch ends with no attempt begun, so without meta: it had no turn among its Site's
      // requests in its time, as when another request held the Site's only turn, or it failed before navigating. As
      // a browser builds it, the page is redirected the first time, then holds ten results, or is redirected every
      // time.
      for (const [sent, name] of [[noTurnInTime, "no turn"], [noNavigation, "no navigation"]] as const) {
        for (const redirectedEveryTime of [false, true]) {
          const requests: Array<FetchRequest> = []
          const searcher = searcherOver((request, options) => {
            const built = requests.filter((earlier) => earlier.mode !== "http").length
            requests.push(request)
            if (request.mode === "http") return sent(request, options)
            const page = answered(request, bingPage({ results: aboutTrains(10), next: true }))
            return Effect.succeed(
              built === 0 || redirectedEveryTime
                ? { ...page, data: { ...page.data, url: `${request.url}&rdr=1&rdrig=5D2F0A` } }
                : page
            )
          })
          const searching = yield* Effect.forkChild(Effect.result(searcher.search(search({ timeoutMs: 10_000 }))))
          yield* TestClock.adjust("5 seconds")
          const ended = yield* Fiber.join(searching)
          const label = `${name}, ${redirectedEveryTime ? "redirected every time" : "redirected once"}`
          assert.deepStrictEqual(modesOf(requests), ["http", "headless", "headless"], label)
          if (redirectedEveryTime) {
            // The two browser pages' 2 attempts each, and none of the page as sent's.
            assert.isTrue(Result.isFailure(ended), label)
            if (Result.isFailure(ended)) assert.deepInclude(ended.failure, { _tag: "Blocked", attempts: 4 }, label)
          } else {
            assert.isTrue(Result.isSuccess(ended), label)
            if (Result.isSuccess(ended)) assert.strictEqual(ended.success.data.results.length, 10, label)
          }
        }
      }
    }))

  it.effect("counts every earlier page's attempts in the site's refusal of the page a browser builds, keeping its verdict, status, page and meta", () =>
    Effect.gen(function*() {
      // The site refuses the page a browser builds, after the page as the server sent it is redirected. That page
      // took 2 attempts, and the refusal 3. A page as the server sent it that held fewer results than wanted would
      // answer in place of the refused one.
      const page = { url: "https://www.bing.com/search?q=night+trains", rawHtml: "<html></html>" }
      const refused = new Blocked({
        message: "The site refused the page",
        verdict: "captcha",
        status: 429,
        attempts: 3,
        page,
        meta: refusedPageMeta
      })
      const { searcher } = searcherSendingAndBuilding({ results: aboutTrains(10), redirected: true }, refused)
      const error = yield* searcher.search(search({ limit: 10 })).pipe(Effect.flip)
      assert.deepStrictEqual(error, new Blocked({ ...blockedFields(refused), attempts: 5 }))
    }))

  it.effect("still asks for a degraded first page once more when the request gives no limit", () =>
    Effect.gen(function*() {
      // As the server sends it, the first page holds three results, too few for a first page; as a browser builds it,
      // it holds seven.
      const { requests, searcher } = searcherSendingAndBuilding(
        { results: aboutTrains(3), next: true },
        { results: aboutTrains(7), next: true }
      )
      const { data } = yield* searcher.search(search())
      assert.deepStrictEqual(modesOf(requests), ["http", "headless"])
      assert.strictEqual(data.results.length, 7)
    }))

  it.effect("answers with a page as the server sent it that does not fill the Search when every page a browser builds is degraded, asking for a later page as often as before", () =>
    Effect.gen(function*() {
      // As the server sends it, the first page holds 8 results; as a browser builds it, every page is redirected.
      const { requests, searcher } = searcherSendingAndBuilding(
        { results: aboutTrains(8), next: true },
        { results: aboutTrains(10), redirected: true }
      )
      const { data } = yield* searcher.search(search({ limit: 10 }))
      assert.strictEqual(data.results.length, 8)
      // The first page a browser built is not asked for once more; the second is, as any degraded later page.
      assert.deepStrictEqual(requests.map((request) => [pageOf(request), request.mode]), [
        [0, "http"],
        [0, "headless"],
        [1, "headless"],
        [1, "headless"]
      ])
    }))

  it.effect("asks for no page as the server sent it of a Search that wants more results than that page holds", () =>
    Effect.gen(function*() {
      // The Search has a second; a page as the server sent it takes 600 ms, and one a browser builds 300 ms.
      const requests: Array<FetchRequest> = []
      const searcher = searcherOver((request) =>
        Effect.gen(function*() {
          requests.push(request)
          yield* Effect.sleep(request.mode === "http" ? "600 millis" : "300 millis")
          return answered(request, bingPage({ results: aboutTrains(10, pageOf(request) * 10 + 1), next: true }))
        })
      )
      const searching = yield* Effect.forkChild(searcher.search(search({ limit: 20, timeoutMs: 1_000 })))
      yield* TestClock.adjust("2 seconds")
      const { data } = yield* Fiber.join(searching)
      assert.strictEqual(data.results.length, 20)
      assert.deepStrictEqual(requests.map((request) => [pageOf(request), request.mode]), [
        [0, "headless"],
        [1, "headless"]
      ])
    }))

  it.effect("reads every page of a Search that wants more than the first page as the server sent it holds as a browser builds it, so that an explicit limit is never cut short", () =>
    Effect.gen(function*() {
      // As the server would send it, every page repeats the first page's results and shows no next page; as a
      // browser builds it, each page shows ten new results.
      const requests: Array<FetchRequest> = []
      const searcher = searcherOver((request) => {
        requests.push(request)
        const page = pageOf(request)
        const shown = request.mode === "http"
          ? { results: aboutTrains(10), next: page === 0 }
          : { results: aboutTrains(10, page * 10 + 1), next: true }
        return Effect.succeed(answered(request, bingPage(shown)))
      })
      const { data } = yield* searcher.search(search({ limit: 25 }))
      // Every page as a browser builds it, the first among them, since the Search wants more than the first page as
      // the server sent it holds.
      assert.deepStrictEqual(requests.map((request) => [pageOf(request), request.mode]), [
        [0, "headless"],
        [1, "headless"],
        [2, "headless"]
      ])
      assert.deepStrictEqual(data.results.map((result) => result.position), Array.from({ length: 25 }, (_, i) => i + 1))
    }))

  it.effect("never reads a page of a query that uses the engine's syntax as the server sent it, the page asked for once more included", () =>
    Effect.gen(function*() {
      // The first page did not answer at first. Ten results, which a page as the server sent it holds, so that only
      // the query's syntax keeps the Search from asking for one.
      const { requests, searcher } = searcherAnswering((page, asked) => ({
        results: aboutTrains(10, page * 10 + 1),
        next: true,
        redirected: page === 0 && asked === 0
      }))
      yield* searcher.search(search({ query: "\"night trains\" -sleeper", limit: 10 }))
      assert.deepStrictEqual(requests.map((request) => [pageOf(request), request.mode]), [
        [0, "headless"],
        [0, "headless"]
      ])
      for (const request of requests) assert.notProperty(request, "referer")
    }))
})

/** Each backend's results page as a stand-in writes it, with `shown`, and a link to a next page where it has one. */
const pageWriters: { readonly [Name in SearchBackendName]: (shown: ReadonlyArray<ShownResult>) => string } = {
  bing: (shown) => bingPage({ results: shown, next: true }),
  duckduckgo: (shown) => duckDuckGoPage({ results: shown })
}

/** The backend whose results page `request` asks for, by its host. */
const backendOf = (request: FetchRequest): SearchBackendName =>
  SearchBackendName.literals.find((name) =>
    backends[name].pageUrl({ query: "night trains", page: 0 }).hostname === new URL(request.url).hostname
  ) ?? assert.fail(`no backend's results page is at ${request.url}`)

/**
 * Where a backend's results page lands when the search engine answered
 * another query than the one asked, which the backend reads so; none for a
 * backend whose pages are not read so.
 */
const unansweredUrls: { readonly [Name in SearchBackendName]?: (url: string) => string } = {
  bing: (url) => `${url}&rdr=1&rdrig=5D2F0A`
}

/**
 * A Fetch that answers the results pages of every backend, each
 * page with `answer` of its backend, of how many of that backend's pages
 * were asked for before and of the page, from 0: an error of its Fetch, a page the backend cannot
 * read, 10 results on a page that did not answer the query asked, a page
 * its Site's limits hold past its time (`heldPage`, as `heldBy` ends it), or that
 * many results, on the backend's own page, numbered apart for each backend;
 * after the time `tookMs` gives, on the test's clock, none by default. It
 * keeps the backend each Fetch asked, with its request.
 */
const fetchOnBackends = (
  answer: (
    backend: SearchBackendName,
    asked: number,
    page: number
  ) => number | "unreadable" | "unanswered" | "held" | "nothing" | FetchError,
  tookMs: (backend: SearchBackendName, asked: number) => number = () => 0
) => {
  const fetched: Array<{ readonly backend: SearchBackendName; readonly request: FetchRequest }> = []
  const fetch: Searcher.FetchPage = (request, options) =>
    Effect.gen(function*() {
      const backend = backendOf(request)
      const asked = fetched.filter((earlier) => earlier.backend === backend).length
      fetched.push({ backend, request })
      yield* TestClock.adjust(tookMs(backend, asked))
      const page = answer(backend, asked, pageOf(request))
      if (typeof page === "object") return yield* Effect.fail(page)
      if (page === "held") return yield* heldBy(options, heldPage)
      if (page === "unreadable") return answered(request, "<html><body><p>Something else</p></body></html>")
      if (page === "nothing") {
        return answered(
          request,
          backend === "bing" ? bingPage({ nothingFound: true }) : duckDuckGoPage({ nothingFound: true })
        )
      }
      if (page === "unanswered") {
        const landed = unansweredUrls[backend] ?? assert.fail(`${backend}'s pages are never read as unanswered`)
        return answered(request, pageWriters[backend](resultsOn(backend, 10)), landed(request.url))
      }
      return answered(request, pageWriters[backend](resultsOn(backend, page)))
    })
  return { fetched, fetch }
}

/**
 * A Searcher made again for each Search, whose Fetch answers as
 * `fetchOnBackends` does, as `settings` set it up; it keeps the backend each
 * Fetch asked, with its request.
 */
const searcherOnBackends = (
  answer: Parameters<typeof fetchOnBackends>[0],
  { settings, tookMs }: {
    readonly settings?: Searcher.SearcherSettings
    readonly tookMs?: (backend: SearchBackendName, asked: number) => number
  } = {}
) => {
  const { fetch, fetched } = fetchOnBackends(answer, tookMs)
  return { fetched, searcher: searcherOver(fetch, settings) }
}

/** The `Timeout` of a results page's Fetch whose Site's limits hold it past its time, as a refusal's `Retry-After` does. */
const heldPage = new Timeout({
  message: "The results page had no turn among its Site's requests in time: its Site is held until a later time",
  timeoutMs: 60_000
})

/**
 * Waits until `fetched` holds the Search's first request, so that a test
 * clock moved after it moves from there: the Search starts its tries on
 * fibers of their own.
 */
const firstPageAsked = (fetched: ReadonlyArray<FetchRequest>) =>
  Effect.gen(function*() {
    while (fetched.length === 0) yield* Effect.yieldNow
  })

/**
 * A Search of 10 seconds that names no backend, whose first backend's page
 * as the server sends it runs out of its own 2 seconds once an attempt
 * began, and whose page a browser builds then ends at 1 second, before any
 * attempt began, for `cause`, one of the three the Fetcher has: its Site's
 * limits hold it, as a refusal's `Retry-After` does, which the Fetcher tells
 * its caller (`heldBy`); its Session was not prepared in the page's time; or
 * no time was left once it was (`notBegun`). Every other backend's page
 * holds 10 results. Gives how it ended, the requests, and whether each
 * page's Fetch was asked to tell a page its Site's limits hold.
 */
const searchEndingBuiltPage = (cause: "held" | keyof typeof notBegun) =>
  Effect.gen(function*() {
    const fetched: Array<FetchRequest> = []
    const told: Array<boolean> = []
    const searcher = searcherOver((request, options) =>
      Effect.gen(function*() {
        fetched.push(request)
        told.push(options?.pageHeld !== undefined)
        const backend = backendOf(request)
        if (backend !== backendsByDefault[0]) return answered(request, pageWriters[backend](resultsOn(backend, 10)))
        if (request.mode === "http") {
          yield* Effect.sleep(request.timeoutMs)
          return yield* outOfTime(request, overdueMeta)
        }
        yield* Effect.sleep("1 second")
        return yield* cause === "held" ? heldBy(options, heldPage) : Effect.fail(notBegun[cause])
      })
    )
    const searching = yield* Effect.forkChild(Effect.result(searcher.search(searchNamingNone({ timeoutMs: 10_000 }))))
    yield* firstPageAsked(fetched)
    yield* TestClock.adjust("5 seconds")
    return { ended: yield* Fiber.join(searching), fetched, told }
  })

/** `count` results on `backend`'s pages, numbered apart from every other backend's. */
const resultsOn = (backend: SearchBackendName, count: number) =>
  results(count, SearchBackendName.literals.indexOf(backend) * 100 + 1)

/** The site's refusal of a results page after attempts that cost what `meta` says. */
const refusal = (message: string) =>
  new Blocked({
    message,
    verdict: "challenge",
    status: 403,
    attempts: 3,
    meta: { mode: "headless", attempts: 3, timingsMs: { total: 300 }, cost: { bytes: 500, browserMs: 5, price: 0.05 } }
  })

/** A Search with what `fields` give, naming no backend. */
const searchNamingNone = (fields: Partial<ConstructorParameters<typeof SearchRequest>[0]> = {}) =>
  new SearchRequest({ query: "night trains", ...fields })

/**
 * One Searcher for every Search, as the Engine has, made as `settings`
 * say, whose Fetch answers each page of a backend with `answer` of it, as
 * `fetchOnBackends` takes it, after letting other fibers run while
 * `interleaved` says so, so that Searches run at once overlap; and, for each
 * Search, the backend that answered and the backends its Fetches asked, in
 * order.
 */
const searcherKept = (
  answer: (backend: SearchBackendName) => ReturnType<Parameters<typeof fetchOnBackends>[0]>,
  { interleaved = () => false, settings, tookMs }: {
    readonly interleaved?: () => boolean
    readonly settings?: Searcher.SearcherSettings
    readonly tookMs?: (backend: SearchBackendName, asked: number) => number
  } = {}
) =>
  Effect.gen(function*() {
    const { fetch, fetched } = fetchOnBackends(answer, tookMs)
    const searcher = yield* Searcher.make(
      (request, options) => Effect.andThen(interleaved() ? Effect.yieldNow : Effect.void, fetch(request, options)),
      settings
    )
    const asked = (request: SearchRequest = searchNamingNone()) =>
      Effect.gen(function*() {
        const from = fetched.length
        const ended = yield* Effect.result(searcher.search(request))
        return {
          answered: Result.isSuccess(ended) ? ended.success.meta.backend : undefined,
          backends: fetched.slice(from).map(({ backend }) => backend)
        }
      })
    return asked
  })

/** An answer for `searcherKept`: a refusal from the sites of the backends `refused` holds, and 10 results from others. */
const refusedOn = (refused: ReadonlySet<SearchBackendName>) => (backend: SearchBackendName) =>
  refused.has(backend) ? refusal("Refused") : 10

/**
 * A Search that fell from the Engine's first backend, its page as sent and
 * the page a browser built, to the next.
 */
const fell = () => {
  const [first, next] = backendsByDefault
  return { answered: next, backends: [first, first, next] }
}

describe("Searcher's second try", () => {
  const [first, next] = backendsByDefault

  it("takes two backends by default, not the same one twice", () => {
    assert.notStrictEqual(first, next)
  })

  it.effect("searches once more, from its first page, on the Engine's next backend when the site refuses a Search that names none, counting every Fetch's cost", () =>
    Effect.gen(function*() {
      const spans: Array<Tracer.Span> = []
      const tracer = Tracer.make({
        span(options) {
          const span = Tracer.nativeTracer.span(options)
          spans.push(span)
          return span
        }
      })
      // The first backend gives a page of results, then refuses the second page, which a browser builds, 20 seconds
      // in.
      const { fetched, searcher } = searcherOnBackends(
        (backend, _, page) => backend !== first ? 20 : page === 0 ? 10 : refusal("Refused"),
        { tookMs: (backend, asked) => backend === first && asked === 1 ? 20_000 : 0 }
      )
      const { data, meta } = yield* searcher.search(searchNamingNone({ limit: 20 })).pipe(
        Effect.provideService(Tracer.Tracer, tracer)
      )
      assert.deepStrictEqual(fetched.map(({ backend, request }) => [backend, request.timeoutMs]), [
        [first, 60_000],
        [first, 60_000],
        [next, 40_000]
      ])
      // The next backend's results alone, its own page alone, and what all three Fetches cost.
      assert.strictEqual(meta.backend, next)
      assert.deepStrictEqual(data.results.map((result) => result.url), resultsOn(next, 20).map((result) => result.url))
      assert.strictEqual(meta.pages.length, 1)
      assert.deepStrictEqual(meta.cost, { bytes: 2_500, browserMs: 25, price: 0.25 })
      const searched = spans.find((span) => span.name === "Searcher.search")?.attributes
      assert.deepStrictEqual([searched?.get("search.backend"), searched?.get("search.backend.next")], [first, next])
    }))

  it.effect("searches once more on the Engine's next backend when a page of a Search that names none twice did not answer the query asked, counting both of its Fetches", () =>
    Effect.gen(function*() {
      // It needs the Engine's first backend to be one whose pages can be read as not answering the query asked,
      // which `unansweredUrls` gives the form of.
      const { fetched, searcher } = searcherOnBackends((backend) => backend === first ? "unanswered" : 10)
      const { data, meta } = yield* searcher.search(searchNamingNone())
      assert.deepStrictEqual(fetched.map(({ backend }) => backend), [first, first, next])
      assert.strictEqual(meta.backend, next)
      assert.deepStrictEqual(data.results.map((result) => result.url), resultsOn(next, 10).map((result) => result.url))
      assert.deepStrictEqual(meta.cost, { bytes: 3_000, browserMs: 30, price: 0.3 })
    }))

  it.effect("puts the query on no log line and no span when it tries the next backend, and logs both backends", () =>
    Effect.gen(function*() {
      const query = "privately chosen secluded wording"
      const lines: Array<string> = []
      const logger = Logger.make((options) => {
        lines.push(JSON.stringify([options.message, options.fiber.getRef(References.CurrentLogAnnotations)]))
      })
      const spans: Array<Tracer.Span> = []
      const tracer = Tracer.make({
        span(options) {
          const span = Tracer.nativeTracer.span(options)
          spans.push(span)
          return span
        }
      })
      const { searcher } = searcherOnBackends((backend) => backend === first ? refusal("Refused") : 10)
      yield* searcher.search(searchNamingNone({ query })).pipe(
        Effect.provide(Logger.layer([logger])),
        Effect.provideService(References.MinimumLogLevel, "Debug"),
        Effect.provideService(Tracer.Tracer, tracer)
      )
      const tried = lines.find((line) => line.includes("tried once more")) ?? assert.fail("no line said so")
      assert.include(tried, JSON.stringify({ backend: first, next }).slice(1, -1))
      // The next backend's page was read, and logged so, under spans of its own.
      assert.isAtLeast(lines.length, 2)
      assert.isAtLeast(spans.filter((span) => span.name === "Searcher.readPages").length, 2)
      const recorded = JSON.stringify([lines, spans.map((span) => [span.name, [...span.attributes]])])
      for (const word of query.split(" ")) assert.notInclude(recorded, word)
    }))

  it.effect("ends as the Search on the next backend ends, its site's refusal included, and tries no other", () =>
    Effect.gen(function*() {
      const refusedAgain = refusal("Refused again")
      const failed = new NavigationFailed({ message: "The page could not be loaded", reason: "ERR_CONNECTION_RESET" })
      for (const ending of [refusedAgain, failed]) {
        const { fetched, searcher } = searcherOnBackends((backend) => backend === first ? refusal("Refused") : ending)
        assert.deepStrictEqual(yield* searcher.search(searchNamingNone()).pipe(Effect.flip), ending)
        // The first backend's page as the server sent it and as a browser built it, then the next backend's.
        assert.deepStrictEqual(fetched.map(({ backend }) => backend), [first, first, next])
      }
      const { searcher } = searcherOnBackends((backend) => backend === first ? refusal("Refused") : "unreadable")
      assert.deepInclude(yield* searcher.search(searchNamingNone()).pipe(Effect.flip), {
        _tag: "UnreadableResultsPage",
        backend: next,
        page: 0
      })
    }))

  it.effect("tries no other backend for a Search whose request or whose Engine's settings name its backend", () =>
    Effect.gen(function*() {
      for (const backend of SearchBackendName.literals) {
        const refused = refusal("Refused")
        // A page a browser builds after the one the server sent, on a backend whose page holds its results so.
        const asked = backends[backend].readsSentPage ? [backend, backend] : [backend]
        // The refusal, counting every refused page's 3 attempts.
        const ended = new Blocked({ ...blockedFields(refused), attempts: 3 * asked.length })
        const named = searcherOnBackends(() => refused)
        assert.deepStrictEqual(yield* named.searcher.search(searchNamingNone({ backend })).pipe(Effect.flip), ended)
        assert.deepStrictEqual(named.fetched.map((each) => each.backend), asked)
        const set = searcherOnBackends(() => refused, { settings: { backend } })
        assert.deepStrictEqual(yield* set.searcher.search(searchNamingNone()).pipe(Effect.flip), ended)
        assert.deepStrictEqual(set.fetched.map((each) => each.backend), asked)
      }
    }))

  it.effect("tries no other backend when the Search ends with anything but a refusal, a page it cannot read, or a page held past its time left", () =>
    Effect.gen(function*() {
      const failed = new NavigationFailed({ message: "The page could not be loaded", reason: "ERR_CONNECTION_RESET" })
      const navigation = searcherOnBackends(() => failed)
      assert.deepStrictEqual(yield* navigation.searcher.search(searchNamingNone()).pipe(Effect.flip), failed)
      // A page that could not be loaded as the server sends it is asked for as a browser builds it; an error of
      // that page's Fetch but a refusal, or a page its Site's limits hold, ends the Search where it is.
      assert.deepStrictEqual(navigation.fetched.map(({ backend, request }) => [backend, request.mode]), [
        [first, "http"],
        [first, "headless"]
      ])
    }))

  it.effect("searches once more on the Engine's next backend when a Search that names none cannot read its page in either form", () =>
    Effect.gen(function*() {
      const { fetched, searcher } = searcherOnBackends((backend) => backend === first ? "unreadable" : 10)
      const { data, meta } = yield* searcher.search(searchNamingNone())
      // The first backend's page as the server sent it and as a browser built it, then the next backend's.
      assert.deepStrictEqual(fetched.map(({ backend, request }) => [backend, request.mode]), [
        [first, "http"],
        [first, "headless"],
        [next, "headless"]
      ])
      assert.strictEqual(meta.backend, next)
      assert.deepStrictEqual(data.results.map((result) => result.url), resultsOn(next, 10).map((result) => result.url))
      // Its own backend, named, ends with the page it cannot read.
      const named = searcherOnBackends(() => "unreadable")
      assert.deepInclude(yield* named.searcher.search(searchNamingNone({ backend: first })).pipe(Effect.flip), {
        _tag: "UnreadableResultsPage",
        backend: first
      })
      assert.deepStrictEqual(named.fetched.map(({ backend }) => backend), [first, first])
    }))

  it.effect("ends with the refusal of the page as the server sent it when its Site's limits hold the browser's page, and tries the next backend", () =>
    Effect.gen(function*() {
      // The site's refusal holds its Site past the page's time, so the browser's page gets no attempt.
      const refused = refusal("Refused")
      const { fetched, searcher } = searcherOnBackends((backend, asked) =>
        backend === first ? (asked === 0 ? refused : "held") : 10
      )
      const { meta } = yield* searcher.search(searchNamingNone())
      assert.deepStrictEqual(fetched.map(({ backend, request }) => [backend, request.mode]), [
        [first, "http"],
        [first, "headless"],
        [next, "headless"]
      ])
      assert.strictEqual(meta.backend, next)
      // Named, its backend ends with that refusal, not the browser page's Timeout.
      const named = searcherOnBackends((_, asked) => asked === 0 ? refused : "held")
      assert.deepStrictEqual(
        yield* named.searcher.search(searchNamingNone({ backend: first })).pipe(Effect.flip),
        refused
      )
      // A Timeout of a browser's page that began, its `meta` given, is the page's own: the Search ends with it.
      const late = new Timeout({ message: heldPage.message, timeoutMs: heldPage.timeoutMs, meta: refusedPageMeta })
      const timed = searcherOnBackends((_, asked) => asked === 0 ? refused : late)
      assert.deepStrictEqual(yield* timed.searcher.search(searchNamingNone({ backend: first })).pipe(Effect.flip), late)
      // So is one with no attempt begun that the Site's limits did not hold, its Session not prepared in time or no
      // time left once it was: the Search ends with it, and tries no other backend.
      for (const [cause, timeout] of Object.entries(notBegun)) {
        const unprepared = searcherOnBackends((backend, asked) => backend === first && asked === 0 ? refused : timeout)
        assert.deepStrictEqual(yield* unprepared.searcher.search(searchNamingNone()).pipe(Effect.flip), timeout, cause)
        assert.deepStrictEqual(unprepared.fetched.map(({ backend, request }) => [backend, request.mode]), [
          [first, "http"],
          [first, "headless"]
        ], cause)
      }
    }))

  it.effect("keeps the refusal the page as the server sent it saw before its Fetch's own time ran out, and tries the next backend", () =>
    Effect.gen(function*() {
      // The Search has 10 seconds. The site refuses the page as sent with 429 and a Retry-After of two minutes, and
      // the Fetch has judged that refusal by the time its own 2 seconds run out, so it ends with it, Blocked; with
      // the Search's whole time, the page would have answered at 3 seconds. The Fetcher judges a refusal on its body,
      // so it ends so only once the body has come; one whose body has not ends with Timeout, the next case. The
      // refusal holds the Site, so the browser's page gets no attempt; the next backend answers.
      const refused = new Blocked({
        message: "The site refused the page",
        verdict: "blocked",
        status: 429,
        attempts: 1,
        meta: overdueMeta
      })
      const fetched: Array<FetchRequest> = []
      const searcher = searcherOver((request, options) =>
        Effect.gen(function*() {
          fetched.push(request)
          const backend = backendOf(request)
          if (backend !== first) return answered(request, pageWriters[backend](resultsOn(backend, 10)))
          if (request.mode !== "http") return yield* heldBy(options, heldPage)
          yield* Effect.sleep(Math.min(request.timeoutMs, 3_000))
          if (request.timeoutMs < 3_000) return yield* Effect.fail(refused)
          return answered(request, pageWriters[backend](resultsOn(backend, 10)))
        })
      )
      const searching = yield* Effect.forkChild(searcher.search(searchNamingNone({ timeoutMs: 10_000 })))
      yield* firstPageAsked(fetched)
      yield* TestClock.adjust("5 seconds")
      const { meta } = yield* Fiber.join(searching)
      assert.deepStrictEqual(fetched.map((request) => [backendOf(request), request.mode]), [
        [first, "http"],
        [first, "headless"],
        [next, "headless"]
      ])
      assert.strictEqual(meta.backend, next)
    }))

  it.effect("tries the next backend when the site's limits hold a page a browser builds past the Search's time left", () =>
    Effect.gen(function*() {
      // The Search has 10 seconds. The site answers the page as sent with 429 and a Retry-After of two minutes at
      // 1.5 seconds, which holds its Site, and sends the body at 3. The Fetcher judges a refusal on its body, so the
      // Fetch, its own time 2 seconds, ends with Timeout and the meta of the attempt that began. The browser's page,
      // its Site held past the time left, ends with Timeout before any attempt began, so without meta.
      const fetched: Array<FetchRequest> = []
      const searcher = (settings?: Searcher.SearcherSettings) =>
        searcherOver((request, options) =>
          Effect.gen(function*() {
            fetched.push(request)
            const backend = backendOf(request)
            if (backend !== first) return answered(request, pageWriters[backend](resultsOn(backend, 10)))
            if (request.mode !== "http") return yield* heldBy(options, heldPage)
            yield* Effect.sleep(Math.min(request.timeoutMs, 3_000))
            return yield* outOfTime(request, overdueMeta)
          }), settings)
      const searching = yield* Effect.forkChild(searcher().search(searchNamingNone({ timeoutMs: 10_000 })))
      yield* firstPageAsked(fetched)
      yield* TestClock.adjust("5 seconds")
      const { data, meta } = yield* Fiber.join(searching)
      assert.deepStrictEqual(fetched.map((request) => [backendOf(request), request.mode]), [
        [first, "http"],
        [first, "headless"],
        [next, "headless"]
      ])
      assert.strictEqual(meta.backend, next)
      assert.deepStrictEqual(data.results.map((result) => result.url), resultsOn(next, 10).map((result) => result.url))
      // A Search too short for a page as sent, whose first page a browser builds and the site's limits hold, too.
      fetched.length = 0
      const short = yield* searcher().search(searchNamingNone({ timeoutMs: 5_000 }))
      assert.deepStrictEqual(fetched.map((request) => [backendOf(request), request.mode]), [
        [first, "headless"],
        [next, "headless"]
      ])
      assert.strictEqual(short.meta.backend, next)
      // Named, by the request or the Engine's settings, its backend has no next one, and ends with that Timeout.
      for (
        const [named, request] of [
          [searcher(), searchNamingNone({ timeoutMs: 10_000, backend: first })],
          [searcher({ backend: first }), searchNamingNone({ timeoutMs: 10_000 })]
        ] as const
      ) {
        fetched.length = 0
        const ending = yield* Effect.forkChild(named.search(request).pipe(Effect.flip))
        yield* TestClock.adjust("5 seconds")
        assert.deepStrictEqual(yield* Fiber.join(ending), heldPage)
        assert.deepStrictEqual(fetched.map((each) => [backendOf(each), each.mode]), [[first, "http"], [
          first,
          "headless"
        ]])
      }
    }))

  it.effect("tries the next backend for a page a browser builds that its Site's limits hold, as the Fetcher tells it", () =>
    Effect.gen(function*() {
      const { ended, fetched, told } = yield* searchEndingBuiltPage("held")
      assert.deepStrictEqual(fetched.map((request) => [backendOf(request), request.mode]), [
        [first, "http"],
        [first, "headless"],
        [next, "headless"]
      ])
      assert.isTrue(Result.isSuccess(ended))
      if (Result.isSuccess(ended)) assert.strictEqual(ended.success.meta.backend, next)
      // Every page's Fetch is asked to tell a page its Site's limits hold.
      assert.deepStrictEqual(told, [true, true, true])
    }))

  describe("after Searches that named none fell from the first backend in a row", () => {
    it.effect("starts Searches that name none on the next backend for a while after two in a row, then on the first again", () =>
      Effect.scoped(Effect.gen(function*() {
        const refused = new Set([first])
        const asked = yield* searcherKept(refusedOn(refused))
        assert.deepStrictEqual(yield* asked(), fell())
        assert.deepStrictEqual(yield* asked(), fell())
        // Held: the next backend is asked first, whatever the first's site would now answer.
        refused.clear()
        assert.deepStrictEqual(yield* asked(), { answered: next, backends: [next] })
        yield* TestClock.adjust(Searcher.firstBackendHeldForMs - 1)
        assert.deepStrictEqual(yield* asked(), { answered: next, backends: [next] })
        // Past the hold, the first is asked first again.
        yield* TestClock.adjust(1)
        assert.deepStrictEqual(yield* asked(), { answered: first, backends: [first] })
      })))

    it.effect("holds nothing after one, when a Search the first backend answered came between", () =>
      Effect.scoped(Effect.gen(function*() {
        const refused = new Set([first])
        const asked = yield* searcherKept(refusedOn(refused))
        assert.deepStrictEqual(yield* asked(), fell())
        refused.clear()
        assert.deepStrictEqual(yield* asked(), { answered: first, backends: [first] })
        refused.add(first)
        assert.deepStrictEqual(yield* asked(), fell())
        // One in a row still: the first is asked first; that one makes two.
        assert.deepStrictEqual(yield* asked(), fell())
        assert.deepStrictEqual(yield* asked(), { answered: next, backends: [next] })
      })))

    it.effect("never holds a backend a Search's request or the Engine's settings name, nor counts its Searches", () =>
      Effect.scoped(Effect.gen(function*() {
        const refused = new Set([first])
        const asked = yield* searcherKept(refusedOn(refused))
        // Named, the first backend's refusals end their Searches, and count toward no hold.
        for (let index = 0; index < 2; index++) {
          assert.deepStrictEqual(yield* asked(searchNamingNone({ backend: first })), {
            answered: undefined,
            backends: [first, first]
          })
        }
        assert.deepStrictEqual(yield* asked(), fell())
        assert.deepStrictEqual(yield* asked(), fell())
        // Held for Searches that name none, the first backend still answers one that names it.
        refused.clear()
        assert.deepStrictEqual(yield* asked(searchNamingNone({ backend: first })), {
          answered: first,
          backends: [first]
        })
        assert.deepStrictEqual(yield* asked(), { answered: next, backends: [next] })
        // Named by the settings, it is never held either.
        refused.add(first)
        const set = yield* searcherKept(refusedOn(refused), { settings: { backend: first } })
        for (let index = 0; index < 2; index++) {
          assert.deepStrictEqual(yield* set(), { answered: undefined, backends: [first, first] })
        }
        refused.clear()
        assert.deepStrictEqual(yield* set(), { answered: first, backends: [first] })
      })))

    it.effect("counts no Search that ends once the first backend is held toward a later hold", () =>
      Effect.scoped(Effect.gen(function*() {
        let interleaved = true
        const asked = yield* searcherKept(refusedOn(new Set([first])), { interleaved: () => interleaved })
        // Three at once, each started before any ended: the second to end holds the first backend, and the third
        // ends while it is held.
        const ended = yield* Effect.all([asked(), asked(), asked()], { concurrency: "unbounded" })
        assert.deepStrictEqual(ended.map((each) => each.answered), [next, next, next])
        interleaved = false
        yield* TestClock.adjust(Searcher.firstBackendHeldForMs)
        // Past the hold, one fall is not two in a row.
        assert.deepStrictEqual(yield* asked(), fell())
        assert.deepStrictEqual(yield* asked(), fell())
        assert.deepStrictEqual(yield* asked(), { answered: next, backends: [next] })
      })))

    it.effect("counts no Search that fell only because its Site's limits held its page, as the Engine's own interval can", () =>
      Effect.scoped(Effect.gen(function*() {
        let held = true
        const asked = yield* searcherKept((backend) => backend === first && held ? "held" : 10)
        for (let index = 0; index < 2; index++) assert.strictEqual((yield* asked()).answered, next)
        // Not held: the first backend is asked first, and answers.
        held = false
        assert.deepStrictEqual(yield* asked(), { answered: first, backends: [first] })
      })))

    it.effect("tries the first backend once more while it is held for a Search the next ends with any error but the Engine's own", () =>
      Effect.scoped(Effect.gen(function*() {
        const failed = new NavigationFailed({ message: "The page could not be loaded", reason: "ERR_CONNECTION_RESET" })
        let nextAnswer: ReturnType<ReturnType<typeof refusedOn>> | NavigationFailed | Internal = 10
        let firstRefuses = true
        const asked = yield* searcherKept((backend) =>
          backend === first ? (firstRefuses ? refusal("Refused") : 10) : nextAnswer
        )
        yield* asked()
        yield* asked()
        firstRefuses = false
        nextAnswer = failed
        assert.deepStrictEqual(yield* asked(), { answered: first, backends: [next, first] })
        // The Engine's own error ends the Search where it is: the first backend's would end the same.
        nextAnswer = new Internal({ message: "The Engine failed" })
        assert.deepStrictEqual(yield* asked(), { answered: undefined, backends: [next] })
      })))

    it.effect("tries the first backend once more while it is held for a Search the next answers with no results, whose answer stands when the first fails", () =>
      Effect.scoped(Effect.gen(function*() {
        let firstAnswer: ReturnType<ReturnType<typeof refusedOn>> = refusal("Refused")
        let nextAnswer: ReturnType<ReturnType<typeof refusedOn>> | "nothing" = 10
        const asked = yield* searcherKept((backend) => backend === first ? firstAnswer : nextAnswer)
        yield* asked()
        yield* asked()
        nextAnswer = "nothing"
        firstAnswer = 10
        // The query the stand-in's page that found nothing names, as the backend's reading checks. The first
        // backend's results are not about it, so its page as sent is set aside for the one a browser builds.
        const nothingFor = searchNamingNone({ query: "the query" })
        assert.deepStrictEqual(yield* asked(nothingFor), { answered: first, backends: [next, first, first] })
        // The first's site refusing it as well, the next backend's answer with no results stands, rather than the refusal.
        firstAnswer = refusal("Refused")
        assert.deepStrictEqual(yield* asked(nothingFor), { answered: next, backends: [next, first, first] })
      })))

    it.effect("counts no Search that fell from the first backend and then ended with Timeout before its deadline, the next backend's page held by its Site's limits", () =>
      Effect.scoped(Effect.gen(function*() {
        let nextHeld = true
        const asked = yield* searcherKept((backend) => backend === first ? refusal("Refused") : nextHeld ? "held" : 10)
        for (let index = 0; index < 2; index++) {
          assert.deepStrictEqual(yield* asked(), { answered: undefined, backends: [first, first, next] })
        }
        // Not held: the first backend is asked first again.
        nextHeld = false
        assert.deepStrictEqual(yield* asked(), fell())
      })))

    it.effect("ends a held Search the next backend answers with no results with the Engine's own error from the first", () =>
      Effect.scoped(Effect.gen(function*() {
        let firstAnswer: ReturnType<ReturnType<typeof refusedOn>> | Internal = refusal("Refused")
        let nextAnswer: ReturnType<ReturnType<typeof refusedOn>> | "nothing" = 10
        const asked = yield* searcherKept((backend) => backend === first ? firstAnswer : nextAnswer)
        yield* asked()
        yield* asked()
        nextAnswer = "nothing"
        firstAnswer = new Internal({ message: "The Engine failed" })
        // The query the stand-in's page that found nothing names, as the backend's reading checks.
        assert.deepStrictEqual(yield* asked(searchNamingNone({ query: "the query" })), {
          answered: undefined,
          backends: [next, first]
        })
      })))

    it.effect("counts no Search that fell from the first backend and then ended with Timeout", () =>
      Effect.scoped(Effect.gen(function*() {
        const timeoutMs = 20_000
        let late = true
        // The first backend's site refuses each page; the next backend's page answers only at the deadline.
        const asked = yield* searcherKept(refusedOn(new Set([first])), {
          tookMs: (backend) => late && backend === next ? timeoutMs : 0
        })
        const request = searchNamingNone({ timeoutMs })
        for (let index = 0; index < 2; index++) {
          assert.deepStrictEqual(yield* asked(request), { answered: undefined, backends: [first, first, next] })
        }
        // Not held: the first backend is asked first again.
        late = false
        assert.deepStrictEqual(yield* asked(request), fell())
      })))

    it.effect("tries the first backend once more for a Search the next backend's site refuses while the first is held", () =>
      Effect.scoped(Effect.gen(function*() {
        const refused = new Set([first])
        const asked = yield* searcherKept(refusedOn(refused))
        yield* asked()
        yield* asked()
        refused.clear()
        refused.add(next)
        assert.deepStrictEqual(yield* asked(), { answered: first, backends: [next, first] })
      })))
  })

  for (
    const [cause, name] of [
      ["notPrepared", "whose Session was not prepared in the page's time"],
      ["noTimeLeft", "with no time left once its Session was prepared"]
    ] as const
  ) {
    it.effect(`ends with the Timeout of a page a browser builds ${name}, and tries no other backend`, () =>
      Effect.gen(function*() {
        const { ended, fetched } = yield* searchEndingBuiltPage(cause)
        // This machine's state, not the site's answer: the next backend's Session is prepared the same way, so the
        // Search ends at once with the Timeout that says why, not at its deadline.
        assert.deepStrictEqual(fetched.map((request) => [backendOf(request), request.mode]), [
          [first, "http"],
          [first, "headless"]
        ])
        assert.deepStrictEqual(ended, Result.fail(notBegun[cause]))
      }))
  }
})

/** What the stand-in Session taken for the page as sent (`standIn`) used while lent, its preparation included. */
const lentCost = { bytes: 2_048, browserMs: 30, price: 0.05 }

/**
 * A stand-in for the backend's Session, taken for the page as sent: it is
 * named `id`, and counts the Searches that took it, kept it, and gave it
 * back, with the country each took it for, each take
 * taking `takesMs`; or none is ready, when it is not `available`. It used
 * `lentCost` while lent. Its Sites are never held.
 */
const standIn = (available = true, id = "taken session", takesMs = 0) => {
  const counted = {
    taken: 0,
    kept: 0,
    givenBack: 0,
    countries: [] as Array<CountryCode | undefined>
  }
  const take: Searcher.TakeSession = (_backend, country) =>
    Effect.gen(function*() {
      counted.countries.push(country)
      if (takesMs > 0) yield* Effect.sleep(takesMs)
      if (!available) return undefined
      counted.taken++
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          counted.givenBack++
        })
      )
      const session: Searcher.PageSession = {
        // As a Session the page's Fetch readied.
        readied: () => id,
        options: {},
        keep: Effect.sync(() => {
          counted.kept++
        }),
        cost: Effect.succeed(lentCost)
      }
      return session
    })
  const sessions: Searcher.PageSessions = { take, checkHold: () => Effect.void }
  return { counted, sessions }
}

/**
 * A Searcher whose Fetch answers each results page with `answer` of the
 * request, reading it in the Session `sessionOf` names, and takes the
 * page's Session from `sessions`; it keeps the requests it was given.
 */
const searcherTaking = (
  sessions: Searcher.PageSessions,
  answer: (request: FetchRequest) => Answer,
  sessionOf: (request: FetchRequest) => string = (request) =>
    request.mode === "http" ? "taken session" : "fresh session"
) => {
  const requests: Array<FetchRequest> = []
  const searcher = {
    search: (request: SearchRequest) =>
      Effect.flatMap(
        Searcher.make(
          (fetched) => {
            requests.push(fetched)
            const page = answer(fetched)
            if ("_tag" in page) return Effect.fail(page)
            const response = answered(
              fetched,
              bingPage(page),
              page.redirected === true ? `${fetched.url}&rdr=1&rdrig=5D2F0A` : fetched.url
            )
            return Effect.succeed({
              ...response,
              meta: { ...response.meta, session: { id: sessionOf(fetched), os: "windows" as const } }
            })
          },
          {},
          undefined,
          sessions
        ),
        (made) => made.search(request)
      )
  }
  return { requests, searcher }
}

describe("Searcher with a Session taken for its page as sent", () => {
  it.effect("asks the page as sent in the Session taken for it, at the URL a Fresh Session's would have, and keeps the Session after a clean page", () =>
    Effect.gen(function*() {
      const { counted, sessions } = standIn()
      const { requests, searcher } = searcherTaking(sessions, () => ({ results: results(10) }))
      const { data, meta } = yield* searcher.search(search())
      assert.strictEqual(data.results.length, 10)
      assert.deepStrictEqual(meta.pages.map((page) => [page.mode, page.session.id]), [["http", "taken session"]])
      // No country or language the Search did not name: the exit's market made queries in another language off topic.
      const sent = new URL(requests[0]?.url ?? "").searchParams
      assert.deepStrictEqual([sent.get("cc"), sent.get("setlang"), sent.get("mkt")], [null, null, null])
      assert.deepStrictEqual([counted.taken, counted.kept, counted.givenBack], [1, 1, 1])
    }))

  it.effect("takes the Session for the country the Search names", () =>
    Effect.gen(function*() {
      const { counted, sessions } = standIn()
      const { requests, searcher } = searcherTaking(sessions, () => ({ results: results(10) }))
      const germany = Schema.decodeSync(CountryCode)("DE")
      yield* searcher.search(search({ country: germany }))
      assert.deepStrictEqual(counted.countries, [germany])
      assert.strictEqual(new URL(requests[0]?.url ?? "").searchParams.get("cc"), "DE")
    }))

  it.effect("gives the Session back unkept after a degraded page, which a browser then builds in a Fresh Session", () =>
    Effect.gen(function*() {
      const { counted, sessions } = standIn()
      const { requests, searcher } = searcherTaking(
        sessions,
        (request) => request.mode === "http" ? { results: results(10), redirected: true } : { results: results(10) }
      )
      const { meta } = yield* searcher.search(search())
      assert.deepStrictEqual(requests.map((request) => request.mode), ["http", "headless"])
      assert.deepStrictEqual(meta.pages.map((page) => [page.mode, page.session.id]), [["headless", "fresh session"]])
      assert.deepStrictEqual([counted.taken, counted.kept, counted.givenBack], [1, 0, 1])
    }))

  it.effect("gives the Session back unkept after a page the site refused", () =>
    Effect.gen(function*() {
      const { counted, sessions } = standIn()
      const { searcher } = searcherTaking(
        sessions,
        (request) =>
          request.mode === "http"
            ? new Blocked({ message: "refused", verdict: "blocked", status: 403, attempts: 1 })
            : { results: results(10) }
      )
      yield* searcher.search(search())
      assert.deepStrictEqual([counted.taken, counted.kept, counted.givenBack], [1, 0, 1])
    }))

  it.effect("keeps no Session after a clean page that came by a redirect, whose client hints it would carry", () =>
    Effect.gen(function*() {
      const { counted, sessions } = standIn()
      const searcher = searcherOver(
        (request, options) =>
          Effect.gen(function*() {
            // A redirect within the site, which the page's judge lets through, as the browser follows it.
            if (request.mode === "http") {
              yield* options?.judgeRedirect?.(Schema.decodeSync(HttpUrl)(`${request.url}&hop=1`), request.url) ??
                Effect.void
            }
            const response = answered(request, bingPage({ results: results(10) }))
            return { ...response, meta: { ...response.meta, session: { id: "taken session", os: "windows" as const } } }
          }),
        undefined,
        undefined,
        sessions
      )
      const { meta } = yield* searcher.search(search())
      assert.deepStrictEqual(meta.pages.map((page) => [page.mode, page.session.id]), [["http", "taken session"]])
      assert.deepStrictEqual([counted.taken, counted.kept, counted.givenBack], [1, 0, 1])
    }))

  it.effect("keeps no Session the page was not read in, as after its attempt was tried again in a Fresh Session", () =>
    Effect.gen(function*() {
      const { counted, sessions } = standIn()
      const { searcher } = searcherTaking(sessions, () => ({ results: results(10) }), () => "another session")
      yield* searcher.search(search())
      assert.deepStrictEqual([counted.taken, counted.kept, counted.givenBack], [1, 0, 1])
    }))

  it.effect("asks the page as sent at once in a Fresh Session when its backend has no Session ready, as one lent to another Search", () =>
    Effect.gen(function*() {
      const { counted, sessions } = standIn(false)
      const lent: Array<unknown> = []
      const searcher = searcherOver(
        (request, options) => {
          lent.push(options?.session)
          return Effect.succeed(answered(request, bingPage({ results: results(10) })))
        },
        undefined,
        undefined,
        sessions
      )
      const { data, meta } = yield* searcher.search(search({ timeoutMs: 20_000 }))
      assert.strictEqual(data.results.length, 10)
      assert.deepStrictEqual(meta.pages.map((page) => page.mode), ["http"])
      // Asked with no Session lent, as in a Searcher that keeps none.
      assert.deepStrictEqual(lent, [undefined])
      assert.deepStrictEqual([counted.countries.length, counted.taken, counted.givenBack], [1, 0, 0])
    }))

  it.effect("closes the Session a page its Site's limits held, and counts what it used, its readying included", () =>
    Effect.gen(function*() {
      const { counted, sessions } = standIn()
      const requests: Array<FetchRequest> = []
      const searcher = searcherOver(
        (request, options) => {
          requests.push(request)
          return request.mode === "http"
            ? heldBy(options, new Timeout({ message: "The page did not come in time", timeoutMs: request.timeoutMs }))
            : Effect.succeed(answered(request, bingPage({ results: results(10) })))
        },
        undefined,
        undefined,
        sessions
      )
      const { meta } = yield* searcher.search(search())
      assert.deepStrictEqual(requests.map((request) => request.mode), ["http", "headless"])
      // What the Session used is counted, its readying included, with the page a browser built.
      assert.deepStrictEqual(meta.cost, {
        bytes: lentCost.bytes + 1_000,
        browserMs: lentCost.browserMs + 10,
        price: 0.15
      })
      // Nothing is given back unused: the Session is given back unkept, and closed.
      assert.deepStrictEqual([counted.taken, counted.kept, counted.givenBack], [1, 0, 1])
    }))

  it.effect("takes no Session for a page whose Site its limits hold past the page's share, and asks for it without one", () =>
    Effect.gen(function*() {
      const { counted, sessions } = standIn()
      const politeness = yield* Politeness.make({ honorRetryAfter: true })
      // The results page's Site, held for ten minutes by a 429's Retry-After.
      const site = Site.of(Schema.decodeSync(HttpUrl)(backends.bing.pageUrl({ query: "night trains", page: 0 }).href))
      yield* Effect.scoped(Effect.gen(function*() {
        const turn = yield* politeness.turn(site, Monotonic.at(Number.MAX_SAFE_INTEGER))
        yield* turn.start
        yield* turn.answered({ _tag: "Responded", status: 429, retryAfter: "600" })
      }))
      const requests: Array<FetchRequest> = []
      const searcher = searcherOver(
        (request, options) => {
          requests.push(request)
          return request.mode === "http"
            ? heldBy(options, new Timeout({ message: "The page did not come in time", timeoutMs: request.timeoutMs }))
            : Effect.succeed(answered(request, bingPage({ results: results(10) })))
        },
        undefined,
        undefined,
        { ...sessions, checkHold: politeness.checkHold }
      )
      for (let held = 0; held < 3; held++) {
        assert.strictEqual((yield* searcher.search(search())).data.results.length, 10)
      }
      assert.deepStrictEqual(requests.map((request) => request.mode), [
        "http",
        "headless",
        "http",
        "headless",
        "http",
        "headless"
      ])
      assert.deepStrictEqual([counted.taken, counted.givenBack], [0, 0])
    }))

  it.effect("ends the page as sent by its share's end, though its Fetch counts its time from after the checks before it", () =>
    Effect.gen(function*() {
      // Taking the Session takes 300 ms of the page's share.
      const { counted, sessions } = standIn(true, "taken session", 300)
      const builtAt: Array<number> = []
      const searcher = searcherOver(
        (request, options) =>
          request.mode === "http"
            // As the Fetcher does: the checks before its live load take 100 ms, and the load runs out of its time,
            // `timeoutMs` from its start or `endsBy`, whichever comes first, with the meta of the attempt that began.
            ? Effect.gen(function*() {
              yield* Effect.sleep("100 millis")
              const loadStartedAt = yield* Monotonic.now
              const endsBy = Math.min(loadStartedAt + request.timeoutMs, options?.endsBy ?? Number.POSITIVE_INFINITY)
              yield* Effect.sleep(endsBy - loadStartedAt)
              return yield* outOfTime(request, overdueMeta)
            })
            : Effect.flatMap(Monotonic.now, (now) => {
              builtAt.push(now)
              return Effect.succeed(answered(request, bingPage({ results: results(10) })))
            }),
        undefined,
        undefined,
        sessions
      )
      const startedAt = yield* Monotonic.now
      const searching = yield* searcher.search(search({ timeoutMs: 10_000 })).pipe(Effect.forkChild)
      yield* TestClock.adjust("3 seconds")
      const { meta } = yield* Fiber.join(searching)
      // A fifth of the Search's 10 seconds, counted from before the Session was taken.
      assert.deepStrictEqual(builtAt.map((at) => at - startedAt), [2_000])
      // The page as sent's cost is counted, as its Fetch gave it.
      assert.strictEqual(meta.cost.bytes, overdueMeta.cost.bytes + 1_000)
      // Stopped, it may have used its Session, which is renewed.
      assert.deepStrictEqual([counted.taken, counted.kept, counted.givenBack], [1, 0, 1])
    }))

  it.effect("counts what the Session lent to the page as sent used when its Fetch ends before any attempt began, as when its page could not be set up", () =>
    Effect.gen(function*() {
      const { counted, sessions } = standIn()
      const { requests, searcher } = searcherTaking(
        sessions,
        // As the Fetcher ends a Fetch whose only attempt's page could not be set up in its time: no `meta`.
        (request) =>
          request.mode === "http"
            ? new Timeout({ message: "The page could not be set up in time", timeoutMs: request.timeoutMs })
            : { results: results(10) }
      )
      const { meta } = yield* searcher.search(search())
      assert.deepStrictEqual(requests.map((request) => request.mode), ["http", "headless"])
      // The lent Session's use, and the page a browser built.
      assert.deepStrictEqual(meta.cost, {
        bytes: lentCost.bytes + 1_000,
        browserMs: lentCost.browserMs + 10,
        // As the total counts prices, to twelve significant digits.
        price: 0.15
      })
      // Renewed, as a Session its page may have used.
      assert.deepStrictEqual([counted.taken, counted.kept, counted.givenBack], [1, 0, 1])
    }))

  it.effect("checks its Site's hold, before it takes a Session, against the moment the page's Fetch checks its turn against", () =>
    Effect.gen(function*() {
      const { counted, sessions } = standIn()
      // A 10-second Search: its page as sent's share ends 2 seconds in, and its Fetch, given those 2 seconds, checks
      // its turn against 1.8 seconds in, keeping the rest for reading and rendering its page. The Site is held until
      // 1.9 seconds in, between the two.
      const politeness = yield* Politeness.make({ backoffMs: 1_900, maxBackoffMs: 1_900, intervalMs: 0 })
      const site = Site.of(Schema.decodeSync(HttpUrl)(backends.bing.pageUrl({ query: "night trains", page: 0 }).href))
      yield* Effect.scoped(Effect.gen(function*() {
        const turn = yield* politeness.turn(site, Monotonic.at(Number.MAX_SAFE_INTEGER))
        yield* turn.start
        yield* turn.answered({ _tag: "NoResponse" })
      }))
      const requests: Array<FetchRequest> = []
      const searcher = searcherOver(
        (request, options) => {
          requests.push(request)
          return request.mode === "http"
            ? heldBy(options, new Timeout({ message: "The page did not come in time", timeoutMs: request.timeoutMs }))
            : Effect.succeed(answered(request, bingPage({ results: results(10) })))
        },
        undefined,
        undefined,
        { ...sessions, checkHold: politeness.checkHold }
      )
      yield* searcher.search(search({ timeoutMs: 10_000 }))
      assert.deepStrictEqual(requests.map((request) => request.mode), ["http", "headless"])
      assert.deepStrictEqual([counted.taken, counted.givenBack], [0, 0])
    }))

  it.effect("checks its Site's hold against the moment the page's Fetch checks its turn against, though the Search starts part way through a millisecond", () =>
    Effect.gen(function*() {
      const { counted, sessions } = standIn()
      // Three quarters of a millisecond past a whole one, on the Search's clock and its Site's limits'. A 10-second
      // Search's page as sent is given 2 seconds from now, which its Fetch, reading its own start rounded down,
      // counts to a turn by 1.8 seconds in, whole; the Site is held until then.
      const base = yield* Clock.Clock
      const clock = withMonotonicTime(base, () => base.monotonicTimeNanosUnsafe() + 750_000n)
      const politeness = yield* Politeness.make({ backoffMs: 1_800, maxBackoffMs: 1_800, intervalMs: 0 })
      const site = Site.of(Schema.decodeSync(HttpUrl)(backends.bing.pageUrl({ query: "night trains", page: 0 }).href))
      yield* Effect.scoped(Effect.gen(function*() {
        const turn = yield* politeness.turn(site, Monotonic.at(Number.MAX_SAFE_INTEGER))
        yield* turn.start
        yield* turn.answered({ _tag: "NoResponse" })
      })).pipe(Effect.provideService(Clock.Clock, clock))
      const searcher = searcherOver(
        (request, options) =>
          request.mode === "http"
            ? heldBy(options, new Timeout({ message: "The page did not come in time", timeoutMs: request.timeoutMs }))
            : Effect.succeed(answered(request, bingPage({ results: results(10) }))),
        undefined,
        undefined,
        { ...sessions, checkHold: politeness.checkHold }
      )
      yield* searcher.search(search({ timeoutMs: 10_000 })).pipe(Effect.provideService(Clock.Clock, clock))
      assert.deepStrictEqual([counted.taken, counted.givenBack], [0, 0])
    }))

  it.effect("lends a Session of a browser other than Xrio Browser to one Search alone, though the Session Pool started Xrio Browser first", () =>
    Effect.gen(function*() {
      // A pool whose first browser was Xrio Browser, and whose Sessions now run in another, as after the browser
      // was replaced: each Session says so of itself.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const page = { send: () => Effect.void } as unknown as DriverPage.Page
      let sessions = 0
      // A Fresh Session as the page's Fetch prepares it, with the scope that closes it: what the keeper's lender
      // reads of it.
      const fresh = Effect.gen(function*() {
        sessions++
        const session = {
          id: `replaced ${sessions}`,
          xrioBrowser: false,
          browserRetired: Effect.never,
          browserIsRetired: Effect.succeed(false),
          transferred: Effect.succeed(0),
          browserMs: Effect.succeed(0),
          openPage: Effect.succeed(page)
        }
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        return { session: session as unknown as Session, scope: yield* Scope.make() }
      })
      const kept = yield* Searcher.poolSessions({ xrioBrowser: true, direct: true }, yield* Politeness.make({}))
      const lent: Array<string> = []
      const searcher = searcherOver(
        (request, options) =>
          Effect.gen(function*() {
            // As the Fetch takes the lent Session: the one held, readied, or else one it makes and hands over.
            const borrowed = options?.session
            const held = borrowed?.held
            const id = borrowed === undefined
              ? undefined
              : held !== undefined
              ? (yield* Effect.orDie(held.ready(() => Effect.void))).id
              : yield* Effect.gen(function*() {
                const made = yield* fresh
                yield* borrowed.adopt(made)
                return made.session.id
              })
            if (id !== undefined) lent.push(id)
            const response = answered(request, bingPage({ results: results(10) }))
            return {
              ...response,
              meta: { ...response.meta, session: { id: id ?? "fresh session", os: "windows" as const } }
            }
          }),
        undefined,
        undefined,
        kept
      )
      for (let searches = 0; searches < 4; searches++) {
        yield* searcher.search(search())
        yield* TestClock.adjust("1 millis")
      }
      // Each page read clean, and each Session lent to one Search, then renewed.
      assert.strictEqual(lent.length, 4)
      assert.strictEqual(new Set(lent).size, lent.length)
    }))

  it.effect("keeps no Session in a browser other than Xrio Browser, as stock Chrome, nor through a Proxy Source, and asks each page as sent in a Fresh Session", () =>
    Effect.gen(function*() {
      // Stock Chrome on a direct connection, and Xrio Browser through a Proxy Source, where each Session leaves
      // from an exit of its own.
      for (const pool of [{ xrioBrowser: false, direct: true }, { xrioBrowser: true, direct: false }]) {
        const sessions = yield* Searcher.poolSessions(pool, yield* Politeness.make({}))
        assert.isUndefined(sessions, JSON.stringify(pool))
        const lent: Array<unknown> = []
        const searcher = searcherOver(
          (request, options) => {
            lent.push(options?.session)
            return Effect.succeed(answered(request, bingPage({ results: results(10) })))
          },
          undefined,
          sessions
        )
        for (let searches = 0; searches < 2; searches++) {
          const { meta } = yield* searcher.search(search())
          assert.deepStrictEqual(meta.pages.map((page) => page.mode), ["http"])
        }
        // Nothing lent to any page's Fetch, which prepares its Fresh Session and closes it, as without a keeper.
        assert.deepStrictEqual(lent, [undefined, undefined])
      }
    }))

  it.effect("takes no Session for a page a browser builds from the first, as for a query that uses search syntax", () =>
    Effect.gen(function*() {
      const { counted, sessions } = standIn()
      const { requests, searcher } = searcherTaking(sessions, () => ({ results: results(10) }))
      yield* searcher.search(search({ query: "\"night trains\"" }))
      assert.deepStrictEqual(requests.map((request) => request.mode), ["headless"])
      assert.strictEqual(counted.taken, 0)
    }))
})

/** What a stand-in site answers a request for `path` with; a status of 0 stands for no answer. */
type SiteAnswer = (path: string) => {
  readonly status: number
  readonly body: string
  readonly headers?: Readonly<Record<string, string>>
}

/** A site over HTTP/2 at 127.0.0.1, by the name `name`, that answers each request as `answer` says, gzipped. */
const answeringSite = (answer: SiteAnswer, name?: string) =>
  makeHttp2Site((stream, asked) => {
    const { body, headers = {}, status } = answer(asked.path)
    // A status of 0 stands for no answer: the stream is reset.
    if (status === 0) {
      stream.close(constants.NGHTTP2_INTERNAL_ERROR)
      return
    }
    stream.respond({ ":status": status, "content-encoding": "gzip", "content-type": "text/html", ...headers })
    stream.end(gzipSync(body))
  }, name)

/**
 * The Engine's own client, trusting `certificates`, keeping to `politeness`,
 * with a Relay for its Routes, resolving names on the machine by `resolve`
 * when given.
 */
const clientTrusting = (
  certificates: string,
  politeness: Politeness.Politeness["Service"],
  resolve?: (host: string) => Effect.Effect<ReadonlyArray<string>>
) => {
  const guard = Guard.layer({ allow: ["127.0.0.1"] })
  return PageClient.make({
    browserVersion: "159.0.8154.59",
    certificates,
    ...(resolve === undefined ? {} : { resolve })
  })
    .pipe(
      Effect.provide(Layer.mergeAll(
        guard,
        Relay.layer({ udpAddresses: { v4: "127.0.0.1", v6: "::1" } }).pipe(
          Layer.provide(Layer.merge(guard, NodeServices.layer))
        ),
        Layer.succeed(Politeness.Politeness, politeness)
      ))
    )
}

/**
 * A site over HTTP/2 at 127.0.0.1 that answers each request with the page
 * `answer` gives for its path, gzipped, and the Engine's own client asking it in place of
 * the backend's origin, as `Searcher.PagesWithoutBrowser`, the exit as `exit` gives
 * it, as the Session Pool shows it, and its Site's limits `limits`; with each
 * request the
 * site received, the client's Site limits and the site's Site.
 */
const directSite = (
  answer: SiteAnswer,
  exit: Effect.Effect<SeenExit | undefined> = exitIn(undefined),
  limits: Politeness.SiteLimitsSettings = {}
) =>
  Effect.gen(function*() {
    const site = yield* answeringSite(answer)
    const politeness = yield* Politeness.make(limits)
    const client = yield* clientTrusting(site.certificates, politeness)
    const withoutBrowser: Searcher.PagesWithoutBrowser = {
      read: (url, ask) => {
        const page = new URL(url)
        return client.read(Schema.decodeSync(HttpUrl)(`${site.origin}${page.pathname}${page.search}`), ask)
      },
      exit,
      rates: {},
      direct: true
    }
    return { asked: site.asked, withoutBrowser, politeness, site: Site.of(Schema.decodeSync(HttpUrl)(site.origin)) }
  })

/** The made-up name a site answers by through a stand-in Proxy Source. */
const proxiedHost = "results.example.com"

/** The Route of a Session whose sticky session is `session`, through the stand-in Proxy Source at `port`. */
const routeThrough = (port: number, session = "standin"): Relay.Route => ({
  _tag: "ProxySource",
  url: `http://user-session-${session}:secret@127.0.0.1:${port}`
})

/** The header a Proxy Source receives with `route`'s credentials. */
const credentialsOf = (route: Relay.Route) => {
  const url = new URL(route._tag === "ProxySource" ? route.url : "")
  return `Proxy-Authorization: Basic ${Buffer.from(`${url.username}:${url.password}`).toString("base64")}`
}

/**
 * `directSite`'s site, by a made-up name, reached through a stand-in Proxy
 * Source at 127.0.0.1 that tunnels that name to it, by the Route of the
 * Session that showed the exit, as `exit` gives it for the proxy's Route:
 * as `Searcher.PagesWithoutBrowser` of an Engine whose Sessions leave through a
 * Proxy Source, its traffic priced at as much a gigabyte as a gigabyte has
 * bytes, so that a page's price is its bytes; with the proxy, its Route, and
 * each name the client resolved on the machine, which nothing through the
 * proxy does.
 */
const proxiedSite = (
  answer: SiteAnswer,
  exit: (route: Relay.Route) => Effect.Effect<SeenExit | undefined> = (route) => exitIn(undefined, route),
  limits: Politeness.SiteLimitsSettings = {}
) =>
  Effect.gen(function*() {
    const site = yield* answeringSite(answer, proxiedHost)
    const proxy = yield* makeFakeProxy({ tunnels: { [`${proxiedHost}:443`]: Number(new URL(site.origin).port) } })
    const route = routeThrough(proxy.port)
    const politeness = yield* Politeness.make(limits)
    const resolved: Array<string> = []
    const client = yield* clientTrusting(
      site.certificates,
      politeness,
      (host) => Effect.sync(() => resolved.push(host)).pipe(Effect.as([]))
    )
    const withoutBrowser: Searcher.PagesWithoutBrowser = {
      read: (url, ask) => {
        const page = new URL(url)
        return client.read(Schema.decodeSync(HttpUrl)(`https://${proxiedHost}${page.pathname}${page.search}`), ask)
      },
      exit: exit(route),
      rates: { perGigabyte: 1_000_000_000 },
      direct: false
    }
    return {
      asked: site.asked,
      withoutBrowser,
      politeness,
      proxy,
      resolved,
      route,
      site: Site.of(Schema.decodeSync(HttpUrl)(`https://${proxiedHost}`))
    }
  })

const ok = (page: Page) => () => ({ status: 200, body: bingPage(page) })

/** An exit as a Session made just now on `route`, Direct if not given, showed it, in `country`, or in none known. */
const exitIn = (country: CountryCode | undefined, route: Relay.Route = { _tag: "Direct" }): Effect.Effect<SeenExit> =>
  Clock.clockWith((clock) =>
    Effect.sync(() => {
      const { now, wallNow } = Monotonic.bothOf(clock)
      return { country, route, at: now, wallAt: wallNow }
    })
  )

/**
 * One Searcher for every Search, as the Engine has, reading without a
 * browser from a site whose page is about gardens while `offTopic` says
 * so and about night trains otherwise, on the exit `shown` gives; with
 * the pages its Sessions were asked for.
 */
const searcherTopicOn = (offTopic: () => boolean, shown: () => SeenExit) =>
  Effect.gen(function*() {
    const site = yield* directSite(
      () => ({ status: 200, body: bingPage({ results: offTopic() ? aboutGardens(10) : aboutTrains(10) }) }),
      Effect.sync(shown)
    )
    const requests: Array<FetchRequest> = []
    const searcher = yield* Searcher.make(
      (request) =>
        Effect.sync(() => {
          requests.push(request)
          return answered(request, bingPage({ results: results(10) }))
        }),
      undefined,
      undefined,
      undefined,
      site.withoutBrowser
    )
    return { requests, searcher, site }
  })

describe("A Search's first page read without a browser", () => {
  it.live("answers from the page the Engine's own client read, on one connection kept across Searches, in no Session", () =>
    Effect.scoped(Effect.gen(function*() {
      const site = yield* directSite(ok({ results: results(12), next: true }))
      const { requests, searcher } = searcherAnswering(() => ({ results: results(10) }), undefined, site.withoutBrowser)
      const first = yield* searcher.search(search())
      const second = yield* searcher.search(search())
      assert.strictEqual(requests.length, 0)
      assert.deepStrictEqual(first.data.results[0], {
        position: 1,
        url: Schema.decodeSync(HttpUrl)("https://example.com/1"),
        title: "Result 1",
        snippet: "About night trains, 1."
      })
      assert.strictEqual(first.data.results.length, 10)
      assert.strictEqual(first.meta.backend, "bing")
      const connection = first.meta.pages[0].session.id
      assert.deepStrictEqual(first.meta.pages, [
        // The operating system its user agent presents.
        {
          status: 200,
          verdict: "ok",
          mode: "http",
          session: { id: connection, os: "windows" },
          attempts: 1
        }
      ])
      assert.strictEqual(second.meta.pages[0].session.id, connection)
      assert.deepStrictEqual(site.asked.map((asked) => asked.connection), [1, 1])
      const url = backends.bing.pageUrl({ query: "night trains", page: 0 })
      // The backend's own URL: an exit in no known country has no country to give, and the exit's language goes in
      // no URL.
      assert.strictEqual(site.asked[0]?.path, `${url.pathname}${url.search}`)
      assert.strictEqual(first.meta.cost.browserMs, 0)
      assert.isAbove(first.meta.cost.bytes, 0)
      assert.isTrue(Schema.is(SearchResponse)(first))
    })))

  const fallbacks: ReadonlyArray<readonly [string, { readonly status: number; readonly body: string }]> = [
    ["refuses it", { status: 403, body: "Forbidden" }],
    ["serves no results page", {
      status: 200,
      body: "<!doctype html><html><body><p>Verify you are human</p></body></html>"
    }],
    ["says the search found nothing", { status: 200, body: bingPage({ nothingFound: true }) }],
    ["answers another query", { status: 200, body: bingPage({ results: results(10), echo: "day trains" }) }]
  ]
  for (const [served, answer] of fallbacks) {
    it.live(`asks for the page as sent in a Session, in the same Search, when the site ${served} without a browser`, () =>
      Effect.scoped(Effect.gen(function*() {
        const site = yield* directSite(() => answer)
        const { requests, searcher } = searcherAnswering(
          () => ({ results: results(10) }),
          undefined,
          site.withoutBrowser
        )
        const { data, meta } = yield* searcher.search(search())
        assert.strictEqual(site.asked.length, 1)
        assert.deepStrictEqual(requests.map((request) => request.mode), ["http"])
        assert.strictEqual(data.results.length, 10)
        assert.strictEqual(meta.pages[0].session.id, `session of ${requests[0]?.url}`)
        // The page read without a browser counts too, beside the Fetch's 1,000 bytes.
        assert.strictEqual(meta.cost.bytes > 1_000, answer.status === 200)
      })))
  }

  it.live("asks for the page a browser builds, as for a page as sent, when the page holds fewer results than wanted", () =>
    Effect.scoped(Effect.gen(function*() {
      const site = yield* directSite(ok({ results: results(9) }))
      const { requests, searcher } = searcherAnswering(() => ({ results: results(10) }), undefined, site.withoutBrowser)
      const { data, meta } = yield* searcher.search(search({ limit: 10 }))
      assert.strictEqual(site.asked.length, 1)
      assert.deepStrictEqual(requests.map((request) => request.mode), [backends.bing.mode])
      assert.strictEqual(data.results.length, 10)
      assert.strictEqual(meta.pages[0].mode, "headless")
      assert.isAbove(meta.cost.bytes, 1_000)
    })))

  it.live(
    "asks the Engine's own client for no page from a country, showing an answer box, or past the first page",
    () =>
      Effect.scoped(Effect.gen(function*() {
        const site = yield* directSite(ok({ results: results(10), next: true }))
        const { searcher } = searcherAnswering(
          () => ({ results: results(10), next: true }),
          undefined,
          site.withoutBrowser
        )
        yield* Effect.exit(searcher.search(search({ country: Schema.decodeSync(CountryCode)("DE") })))
        yield* Effect.exit(searcher.search(search({ query: "weather in paris" })))
        yield* Effect.exit(searcher.search(search({ limit: 15 })))
        yield* Effect.exit(searcher.search(search({ query: "\"night trains\"" })))
        assert.strictEqual(site.asked.length, 0)
        // The site answers the client all the same.
        yield* searcher.search(search())
        assert.strictEqual(site.asked.length, 1)
      }))
  )

  it.live("asks in US English, with the exit's country in the page's URL and the Search's language alone", () =>
    Effect.scoped(Effect.gen(function*() {
      const site = yield* directSite(ok({ results: results(10) }), exitIn(Schema.decodeSync(CountryCode)("FR")))
      const { requests, searcher } = searcherAnswering(() => ({ results: results(10) }), undefined, site.withoutBrowser)
      yield* searcher.search(search())
      yield* searcher.search(search({ language: Schema.decodeSync(SearchLanguage)("en-GB") }))
      assert.strictEqual(requests.length, 0)
      assert.deepStrictEqual(site.asked.map((asked) => asked.headers["accept-language"]), [
        "en-US,en;q=0.9",
        "en-US,en;q=0.9"
      ])
      const settings = site.asked.map((asked) => {
        const query = new URLSearchParams(asked.path.split("?")[1])
        return [query.get("setlang"), query.get("cc"), query.get("mkt")]
      })
      // The exit's country, as the engine's own setting writes it, and a language only where the Search names one.
      assert.deepStrictEqual(settings, [[null, "FR", null], ["en-GB", "FR", null]])
    })))

  it.live("asks for the page of a Search in another language than English in a Session", () =>
    Effect.scoped(Effect.gen(function*() {
      const site = yield* directSite(ok({ results: results(10) }))
      const { requests, searcher } = searcherAnswering(() => ({ results: results(10) }), undefined, site.withoutBrowser)
      yield* searcher.search(search({ language: Schema.decodeSync(SearchLanguage)("de") }))
      yield* searcher.search(search({ language: Schema.decodeSync(SearchLanguage)("pt-BR") }))
      assert.strictEqual(site.asked.length, 0)
      assert.deepStrictEqual(requests.map((request) => request.mode), ["http", "http"])
      // An English one goes without a browser.
      yield* searcher.search(search({ language: Schema.decodeSync(SearchLanguage)("en") }))
      assert.strictEqual(site.asked.length, 1)
    })))

  it.live("asks for the page in a Session until a Session has shown the exit, and once what it showed is old", () =>
    Effect.scoped(Effect.gen(function*() {
      let shown: SeenExit | undefined
      const site = yield* directSite(ok({ results: results(10) }), Effect.sync(() => shown))
      const { requests, searcher } = searcherAnswering(() => ({ results: results(10) }), undefined, site.withoutBrowser)
      yield* searcher.search(search())
      assert.strictEqual(site.asked.length, 0)
      shown = yield* exitIn(Schema.decodeSync(CountryCode)("FR"))
      yield* searcher.search(search())
      assert.strictEqual(site.asked.length, 1)
      shown = { ...shown, at: Monotonic.at(shown.at - Searcher.exitMaxAgeMs) }
      yield* searcher.search(search())
      assert.strictEqual(site.asked.length, 1)
      assert.deepStrictEqual(requests.map((request) => request.mode), ["http", "http"])
    })))

  it.live("asks for the page in a Session once the Exit IP a Session reused from an earlier check is no longer reused, on either clock", () =>
    Effect.scoped(Effect.gen(function*() {
      const fresh = yield* exitIn(Schema.decodeSync(CountryCode)("FR"))
      const { at, wallAt } = fresh
      // Shown just now, from an Exit IP whose reuse lasts another minute.
      let shown: SeenExit = { ...fresh, until: { now: Monotonic.after(at, 60_000), wallNow: wallAt + 60_000 } }
      const site = yield* directSite(ok({ results: results(10) }), Effect.sync(() => shown))
      const { requests, searcher } = searcherAnswering(() => ({ results: results(10) }), undefined, site.withoutBrowser)
      yield* searcher.search(search())
      assert.strictEqual(site.asked.length, 1)
      // Its reuse ended a moment ago on the monotonic clock.
      shown = { ...fresh, until: { now: Monotonic.at(at - 1), wallNow: wallAt + 60_000 } }
      yield* searcher.search(search())
      // And on the wall clock alone, as once the machine has slept.
      shown = { ...fresh, until: { now: Monotonic.after(at, 60_000), wallNow: wallAt - 1 } }
      yield* searcher.search(search())
      assert.strictEqual(site.asked.length, 1)
      assert.deepStrictEqual(requests.map((request) => request.mode), ["http", "http"])
    })))

  it.live("asks for the page in a Session once what a Session showed is old on the wall clock, as after the machine slept", () =>
    Effect.scoped(Effect.gen(function*() {
      const fresh = yield* exitIn(Schema.decodeSync(CountryCode)("FR"))
      let shown = fresh
      const site = yield* directSite(ok({ results: results(10) }), Effect.sync(() => shown))
      const { requests, searcher } = searcherAnswering(() => ({ results: results(10) }), undefined, site.withoutBrowser)
      yield* searcher.search(search())
      assert.strictEqual(site.asked.length, 1)
      // As old as the window on the wall clock, with the monotonic clock as it was.
      shown = { ...fresh, wallAt: fresh.wallAt - Searcher.exitMaxAgeMs }
      yield* searcher.search(search())
      assert.strictEqual(site.asked.length, 1)
      assert.deepStrictEqual(requests.map((request) => request.mode), ["http"])
    })))

  it.live("asks for the page in a Session after one went unanswered, until a Session shows the exit again", () =>
    Effect.scoped(Effect.gen(function*() {
      let answering = false
      let shown = yield* exitIn(Schema.decodeSync(CountryCode)("FR"))
      const site = yield* directSite(
        () => answering ? { status: 200, body: bingPage({ results: results(10) }) } : { status: 0, body: "" },
        Effect.sync(() => shown)
      )
      // One Searcher for every Search, as the Engine has.
      const requests: Array<FetchRequest> = []
      const searcher = yield* Searcher.make(
        (request) =>
          Effect.sync(() => {
            requests.push(request)
            return answered(request, bingPage({ results: results(10) }))
          }),
        undefined,
        undefined,
        undefined,
        site.withoutBrowser
      )
      // The site resets the first stream, as after the machine's network moved.
      yield* searcher.search(search())
      answering = true
      yield* searcher.search(search())
      assert.strictEqual(site.asked.length, 1)
      assert.deepStrictEqual(requests.map((request) => request.mode), ["http", "http"])
      shown = yield* exitIn(Schema.decodeSync(CountryCode)("FR"))
      yield* searcher.search(search())
      assert.strictEqual(site.asked.length, 2)
      assert.strictEqual(requests.length, 2)
    })))

  it.live("counts the page's request without a browser among its attempts when the site refused every one", () =>
    Effect.scoped(Effect.gen(function*() {
      const site = yield* directSite(() => ({ status: 403, body: "Forbidden" }))
      const refused = new Blocked({
        message: "The site refused the page",
        verdict: "blocked",
        status: 403,
        attempts: 1
      })
      const searcher = searcherOver(() => Effect.fail(refused), undefined, undefined, undefined, site.withoutBrowser)
      const error = yield* Effect.flip(searcher.search(search()))
      assert.strictEqual(site.asked.length, 1)
      // The request without a browser, the page as sent in a Session, and the page a browser built.
      assert.deepInclude(error, { _tag: "Blocked", status: 403, attempts: 3 })
    })))

  it.live("ends with no refusal of the page without a browser once a later page got an answer", () =>
    Effect.scoped(Effect.gen(function*() {
      const site = yield* directSite(() => ({ status: 403, body: "Forbidden" }))
      // The page in a Session answers, with results about something else, or with nine of the ten results wanted;
      // the Site's limits then hold the page a browser builds past the Search's time. The page that holds nine
      // answers in its place.
      const searcherWith = (inSession: Page) =>
        searcherOver(
          (request, options) =>
            request.mode === "http"
              ? Effect.succeed(answered(request, bingPage(inSession)))
              : heldBy(options, new Timeout({ message: "No turn in time", timeoutMs: request.timeoutMs })),
          undefined,
          undefined,
          undefined,
          site.withoutBrowser
        )
      const error = yield* Effect.flip(searcherWith({ results: aboutGardens(10) }).search(search({ limit: 10 })))
      assert.strictEqual(site.asked.length, 1)
      assert.strictEqual(error._tag, "Timeout")
      const { data } = yield* searcherWith({ results: results(9) }).search(search({ limit: 10 }))
      assert.strictEqual(data.results.length, 9)
    })))

  it.live("ends with the site's 429 when its Retry-After holds the page in a Session past the Search's time", () =>
    Effect.scoped(Effect.gen(function*() {
      const site = yield* directSite(
        () => ({ status: 429, body: "slow down", headers: { "retry-after": "3600" } }),
        exitIn(undefined),
        { honorRetryAfter: true }
      )
      // Each page in a Session keeps to the same Site's limits as the page read without a browser.
      const requests: Array<FetchRequest> = []
      const searcher = searcherOver(
        (request, options) =>
          Effect.gen(function*() {
            requests.push(request)
            const held = yield* Effect.result(
              site.politeness.checkHold(site.site, Monotonic.after(yield* Monotonic.now, request.timeoutMs))
            )
            if (Result.isFailure(held)) {
              return yield* heldBy(options, new Timeout({ message: "No turn in time", timeoutMs: request.timeoutMs }))
            }
            return answered(request, bingPage({ results: results(10) }))
          }),
        undefined,
        undefined,
        undefined,
        site.withoutBrowser
      )
      const error = yield* Effect.flip(searcher.search(search()))
      assert.strictEqual(error._tag, "Blocked")
      assert.strictEqual(error._tag === "Blocked" ? error.status : undefined, 429)
      assert.strictEqual(site.asked.length, 1)
    })))

  it.live("ends with no refusal when the site redirects the page read without a browser and the interval keeps the page in a Session from starting", () =>
    Effect.scoped(Effect.gen(function*() {
      const site = yield* directSite(
        () => ({ status: 302, body: "", headers: { location: "/elsewhere" } }),
        exitIn(undefined),
        { intervalMs: 15_000 }
      )
      // Each page in a Session takes its turn with the same Site's limits, whose interval it cannot wait for in time.
      const searcher = searcherOver(
        (request, options) =>
          Effect.gen(function*() {
            const started = yield* Effect.result(Effect.scoped(Effect.flatMap(
              site.politeness.turn(site.site, Monotonic.after(yield* Monotonic.now, request.timeoutMs)),
              (turn) => turn.start
            )))
            if (Result.isFailure(started)) {
              return yield* heldBy(options, new Timeout({ message: "No turn in time", timeoutMs: request.timeoutMs }))
            }
            return answered(request, bingPage({ results: results(10) }))
          }),
        undefined,
        undefined,
        undefined,
        site.withoutBrowser
      )
      const error = yield* Effect.flip(searcher.search(search({ timeoutMs: 10_000 })))
      assert.strictEqual(error._tag, "Timeout")
      assert.strictEqual(site.asked.length, 1)
    })))

  it.effect("asks for first pages in a Session for a while after a page read without a browser was no results page", () =>
    Effect.scoped(Effect.gen(function*() {
      let challenged = true
      const site = yield* directSite(() =>
        challenged
          ? { status: 200, body: "<!doctype html><html><body><p>One last step</p></body></html>" }
          : { status: 200, body: bingPage({ results: results(10) }) }
      )
      // One Searcher for every Search, as the Engine has.
      const requests: Array<FetchRequest> = []
      const searcher = yield* Searcher.make(
        (request) =>
          Effect.sync(() => {
            requests.push(request)
            return answered(request, bingPage({ results: results(10) }))
          }),
        undefined,
        undefined,
        undefined,
        site.withoutBrowser
      )
      yield* searcher.search(search())
      assert.strictEqual(site.asked.length, 1)
      challenged = false
      // Within the hold, no page is asked for without a browser.
      yield* TestClock.adjust(Searcher.withoutBrowserHeldForMs - 1)
      yield* searcher.search(search())
      assert.strictEqual(site.asked.length, 1)
      assert.deepStrictEqual(requests.map((request) => request.mode), ["http", "http"])
      // Past it, the next is.
      yield* TestClock.adjust(1)
      yield* searcher.search(search())
      assert.strictEqual(site.asked.length, 2)
      assert.strictEqual(requests.length, 2)
    })))

  describe("a market whose pages read without a browser are not about their queries", () => {
    const france = Schema.decodeSync(CountryCode)("FR")
    const germany = Schema.decodeSync(CountryCode)("DE")

    it.effect("asks for its first pages in a Session for a while after two in a row", () =>
      Effect.scoped(Effect.gen(function*() {
        let shown = yield* exitIn(france)
        let gardens = true
        const { requests, searcher, site } = yield* searcherTopicOn(() => gardens, () => shown)
        yield* searcher.search(search())
        yield* searcher.search(search())
        assert.strictEqual(site.asked.length, 2)
        assert.strictEqual(requests.length, 2)
        // Held: no page is asked for without a browser, whatever the site would now answer.
        gardens = false
        yield* searcher.search(search())
        assert.strictEqual(site.asked.length, 2)
        assert.strictEqual(requests.length, 3)
        yield* TestClock.adjust(Searcher.withoutBrowserHeldForMs - 1)
        shown = yield* exitIn(france)
        yield* searcher.search(search())
        assert.strictEqual(site.asked.length, 2)
        // Past the hold, the next is, and reads clean.
        yield* TestClock.adjust(1)
        yield* searcher.search(search())
        assert.strictEqual(site.asked.length, 3)
        assert.strictEqual(requests.length, 4)
      })))

    it.effect("holds nothing after one, when a page between them reads clean", () =>
      Effect.scoped(Effect.gen(function*() {
        const shown = yield* exitIn(france)
        let served = 0
        // Gardens, then night trains, then gardens again.
        const { requests, searcher, site } = yield* searcherTopicOn(() => served++ % 2 === 0, () => shown)
        for (let index = 0; index < 4; index++) yield* searcher.search(search())
        assert.strictEqual(site.asked.length, 4)
        // The first and the third fell back to a Session; the fourth was read without one.
        assert.strictEqual(requests.length, 2)
      })))

    it.effect("keeps a count for each language a Search's page is asked in, from one exit", () =>
      Effect.scoped(Effect.gen(function*() {
        const shown = yield* exitIn(france)
        let gardens = true
        const { requests, searcher, site } = yield* searcherTopicOn(() => gardens, () => shown)
        const english = search({ language: Schema.decodeSync(SearchLanguage)("en-GB") })
        // One rejected with no language in the URL and one in English: neither is held.
        yield* searcher.search(search())
        yield* searcher.search(english)
        yield* searcher.search(search())
        assert.strictEqual(site.asked.length, 3)
        // The page with no language is now held, and English, asked of the same exit, is not.
        gardens = false
        yield* searcher.search(search())
        yield* searcher.search(english)
        assert.strictEqual(site.asked.length, 4)
        assert.strictEqual(requests.length, 4)
      })))

    it.effect("counts a Search that names English apart from one that names no language, since only its URL carries it", () =>
      Effect.scoped(Effect.gen(function*() {
        const shown = yield* exitIn(Schema.decodeSync(CountryCode)("US"))
        let gardens = true
        const { requests, searcher, site } = yield* searcherTopicOn(() => gardens, () => shown)
        const english = search({ language: Schema.decodeSync(SearchLanguage)("en") })
        // One rejected in each: two markets, so neither is held.
        yield* searcher.search(search())
        yield* searcher.search(english)
        assert.strictEqual(site.asked.length, 2)
        gardens = false
        yield* searcher.search(search())
        yield* searcher.search(english)
        assert.strictEqual(site.asked.length, 4)
        assert.strictEqual(requests.length, 2)
      })))

    it.effect("counts no page that comes back while its market is held toward the next hold", () =>
      Effect.scoped(Effect.gen(function*() {
        let shown = yield* exitIn(france)
        const { requests, searcher, site } = yield* searcherTopicOn(() => true, () => shown)
        // Three asked at once: the second to come back holds the market, and the third comes back while it is held.
        yield* Effect.all([searcher.search(search()), searcher.search(search()), searcher.search(search())], {
          concurrency: "unbounded"
        })
        assert.strictEqual(site.asked.length, 3)
        yield* TestClock.adjust(Searcher.withoutBrowserHeldForMs)
        shown = yield* exitIn(france)
        // Past the hold, one rejection is not two in a row.
        yield* searcher.search(search())
        yield* searcher.search(search())
        assert.strictEqual(site.asked.length, 5)
        assert.strictEqual(requests.length, 5)
      })))

    it.effect("leaves another market's first pages to the client", () =>
      Effect.scoped(Effect.gen(function*() {
        let shown = yield* exitIn(france)
        let gardens = true
        const { requests, searcher, site } = yield* searcherTopicOn(() => gardens, () => shown)
        yield* searcher.search(search())
        yield* searcher.search(search())
        // The machine's network moved, and a Session showed an exit in another market.
        gardens = false
        shown = yield* exitIn(germany)
        yield* searcher.search(search())
        assert.strictEqual(site.asked.length, 3)
        assert.strictEqual(requests.length, 2)
      })))
  })

  it.live("puts the query on no log line and no span, of the page read without a browser or of its fallback", () =>
    Effect.scoped(Effect.gen(function*() {
      const query = "privately chosen secluded wording"
      const lines: Array<string> = []
      const logger = Logger.make((options) => {
        lines.push(JSON.stringify([options.message, options.fiber.getRef(References.CurrentLogAnnotations)]))
      })
      const spans: Array<Tracer.Span> = []
      const tracer = Tracer.make({
        span(options) {
          const span = Tracer.nativeTracer.span(options)
          spans.push(span)
          return span
        }
      })
      const about = results(10).map((result) => ({ ...result, snippet: query }))
      // A page read without a browser, then one the site refuses so, which is asked for in a Session.
      let asked = 0
      const site = yield* directSite(() =>
        asked++ === 0 ? { status: 200, body: bingPage({ results: about }) } : { status: 403, body: query }
      )
      const { searcher } = searcherAnswering(() => ({ results: about }), undefined, site.withoutBrowser)
      const searched = searcher.search(search({ query })).pipe(
        Effect.provide(Logger.layer([logger])),
        Effect.provideService(References.MinimumLogLevel, "Debug"),
        Effect.provideService(Tracer.Tracer, tracer)
      )
      yield* searched
      yield* searched
      assert.isTrue(lines.some((line) => line.includes("read without a browser is asked for in a Session")))
      assert.isTrue(spans.some((span) => span.name === "Searcher.readWithoutBrowser"))
      assert.isTrue(spans.some((span) => span.name === "PageClient.read"))
      const recorded = JSON.stringify([lines, spans.map((span) => [span.name, [...span.attributes]])])
      for (const word of query.split(" ")) assert.notInclude(recorded, word)
    })))

  it.effect("gives the Engine's own client to Searches whether its Sessions go Direct or through a Proxy Source, saying which", () =>
    Effect.scoped(
      Effect.gen(function*() {
        const browserVersion = "159.0.8154.59"
        const lastExit = Effect.succeed(undefined)
        assert.isFalse((yield* Searcher.pagesWithoutBrowser({ direct: false, browserVersion, lastExit })).direct)
        assert.isTrue((yield* Searcher.pagesWithoutBrowser({ direct: true, browserVersion, lastExit })).direct)
      }).pipe(Effect.provide(Layer.mergeAll(
        Guard.layer({ allow: [] }),
        Politeness.layer({}),
        Relay.layer().pipe(Layer.provide(Layer.merge(Guard.layer({ allow: [] }), NodeServices.layer)))
      )))
    ))
})

describe("A proxied Search's first page read without a browser", () => {
  it.live("leaves by the Route of the Session that showed the exit, on a connection of its own, in no Session, priced as the Proxy Source's traffic", () =>
    Effect.scoped(Effect.gen(function*() {
      const page = bingPage({ results: results(10) })
      const site = yield* proxiedSite(() => ({ status: 200, body: page }))
      const { requests, searcher } = searcherAnswering(() => ({ results: results(10) }), undefined, site.withoutBrowser)
      const first = yield* searcher.search(search())
      const second = yield* searcher.search(search())
      assert.strictEqual(requests.length, 0)
      assert.strictEqual(first.data.results.length, 10)
      assert.deepStrictEqual(site.resolved, [])
      // Each through the proxy with the Session's own credentials, which name its sticky session.
      assert.deepStrictEqual(site.proxy.exits(), [credentialsOf(site.route)])
      assert.strictEqual(site.proxy.accepted(), 2)
      assert.deepStrictEqual(site.asked.map((asked) => asked.connection), [1, 2])
      assert.notStrictEqual(first.meta.pages[0].session.id, second.meta.pages[0].session.id)
      // Every byte the proxy carried, its TLS and headers beside the page, priced at the Proxy Source's rate.
      assert.isAbove(first.meta.cost.bytes, gzipSync(page).length)
      assert.strictEqual(first.meta.cost.price, first.meta.cost.bytes)
      assert.strictEqual(first.meta.cost.browserMs, 0)
    })))

  it.live("asks for the page in a Session, and nothing of the site from the machine or through the proxy, before a Session has shown the exit", () =>
    Effect.scoped(Effect.gen(function*() {
      const site = yield* proxiedSite(formServing(aboutTrains(10)), () => Effect.succeed(undefined))
      const { requests, searcher } = yield* searcherOnBoth(site.withoutBrowser)
      // DuckDuckGo's page, which a Direct Engine reads before any Session has shown the exit, and Bing's.
      yield* searcher.search(onDuckDuckGo())
      yield* searcher.search(search())
      assert.strictEqual(site.asked.length, 0)
      assert.strictEqual(site.proxy.accepted(), 0)
      assert.deepStrictEqual(site.resolved, [])
      assert.strictEqual(requests.length, 2)
    })))

  it.live("asks for the page in a Session once the Proxy Source gave no tunnel, until a Session shows another exit, naming no credential on a log line or a span", () =>
    Effect.scoped(Effect.gen(function*() {
      const lines: Array<string> = []
      const logger = Logger.make((options) => {
        lines.push(JSON.stringify([options.message, options.fiber.getRef(References.CurrentLogAnnotations)]))
      })
      const spans: Array<Tracer.Span> = []
      const tracer = Tracer.make({
        span(options) {
          const span = Tracer.nativeTracer.span(options)
          spans.push(span)
          return span
        }
      })
      // A Session's exit whose sticky session the proxy no longer serves: it refuses every tunnel.
      const refusing = yield* makeFakeProxy(502)
      const brokenRoute = routeThrough(refusing.port, "brokenexit")
      let shown: SeenExit = yield* exitIn(undefined, brokenRoute)
      const site = yield* proxiedSite(ok({ results: results(10) }), () => Effect.sync(() => shown))
      const requests: Array<FetchRequest> = []
      const searcher = yield* Searcher.make(
        (request) =>
          Effect.sync(() => {
            requests.push(request)
            return answered(request, bingPage({ results: results(10) }))
          }),
        undefined,
        undefined,
        undefined,
        site.withoutBrowser
      )
      const searched = searcher.search(search()).pipe(
        Effect.provide(Logger.layer([logger])),
        Effect.provideService(References.MinimumLogLevel, "Debug"),
        Effect.provideService(Tracer.Tracer, tracer)
      )
      yield* searched
      yield* searched
      assert.strictEqual(refusing.accepted(), 1)
      assert.deepStrictEqual(requests.map((request) => request.mode), ["http", "http"])
      // A later Session's exit, on a sticky session the proxy serves.
      shown = yield* exitIn(undefined, site.route)
      yield* searched
      assert.strictEqual(site.asked.length, 1)
      assert.strictEqual(requests.length, 2)
      assert.isTrue(lines.some((line) => line.includes("read without a browser is asked for in a Session")))
      assert.isTrue(spans.some((span) => span.name === "PageClient.openThrough"))
      const recorded = JSON.stringify([lines, spans.map((span) => [span.name, [...span.attributes]])])
      for (const part of ["secret", "brokenexit", "standin", String(refusing.port), String(site.proxy.port)]) {
        assert.notInclude(recorded, part)
      }
    })))

  it.live("asks for the page in a Session in time when the Proxy Source never answers its tunnel, and the next Search's at once, until a Session shows another exit", () =>
    Effect.scoped(Effect.gen(function*() {
      // A Session's exit whose sticky session has stalled: the proxy takes every connection and never answers.
      const silent = yield* makeFakeProxy("silent")
      let shown: SeenExit = yield* exitIn(undefined, routeThrough(silent.port, "stalledexit"))
      const site = yield* proxiedSite(ok({ results: results(10) }), () => Effect.sync(() => shown))
      const requests: Array<FetchRequest> = []
      const searcher = yield* Searcher.make(
        (request) =>
          Effect.sync(() => {
            requests.push(request)
            return answered(request, bingPage({ results: results(10) }))
          }),
        undefined,
        undefined,
        undefined,
        site.withoutBrowser
      )
      // A Search of 10 seconds gives the page without a browser 2 of them.
      const timed = Effect.gen(function*() {
        const started = performance.now()
        const { data } = yield* searcher.search(search({ timeoutMs: 10_000 }))
        assert.strictEqual(data.results.length, 10)
        return performance.now() - started
      })
      assert.isBelow(yield* timed, 4_000)
      assert.isBelow(yield* timed, 1_000)
      assert.strictEqual(silent.accepted(), 1)
      assert.deepStrictEqual(requests.map((request) => request.mode), ["http", "http"])
      shown = yield* exitIn(undefined, site.route)
      yield* timed
      assert.strictEqual(site.asked.length, 1)
      assert.strictEqual(requests.length, 2)
    })))

  it.live("ends with the site's 429 when its Retry-After, answered through the Proxy Source, holds the page in a Session past the Search's time", () =>
    Effect.scoped(Effect.gen(function*() {
      const site = yield* proxiedSite(
        () => ({ status: 429, body: "slow down", headers: { "retry-after": "3600" } }),
        undefined,
        { honorRetryAfter: true }
      )
      // Each page in a Session keeps to the same Site's limits as the page read through the Proxy Source.
      const requests: Array<FetchRequest> = []
      const searcher = searcherOver(
        (request, options) =>
          Effect.gen(function*() {
            requests.push(request)
            const held = yield* Effect.result(
              site.politeness.checkHold(site.site, Monotonic.after(yield* Monotonic.now, request.timeoutMs))
            )
            if (Result.isFailure(held)) {
              return yield* heldBy(options, new Timeout({ message: "No turn in time", timeoutMs: request.timeoutMs }))
            }
            return answered(request, bingPage({ results: results(10) }))
          }),
        undefined,
        undefined,
        undefined,
        site.withoutBrowser
      )
      const error = yield* Effect.flip(searcher.search(search()))
      assert.strictEqual(error._tag, "Blocked")
      assert.strictEqual(error._tag === "Blocked" ? error.status : undefined, 429)
      assert.strictEqual(site.asked.length, 1)
    })))
})

/** A Search of "night trains" on the DuckDuckGo backend, with what `fields` give. */
const onDuckDuckGo = (fields: Partial<ConstructorParameters<typeof SearchRequest>[0]> = {}) =>
  search({ backend: "duckduckgo", ...fields })

/** DuckDuckGo's page without scripts showing `shown` for `echo`, "night trains" if not given, as its form serves it. */
const formPage = (shown: ReadonlyArray<ShownResult>, echo = "night trains") => ({
  status: 200,
  body: duckDuckGoFormPage({ results: shown, echo })
})

/** A site's answer of `formPage` to every request. */
const formServing = (shown: ReadonlyArray<ShownResult>, echo?: string) => () => formPage(shown, echo)

/**
 * One Searcher for every Search, as the Engine has, reading without a
 * browser through `withoutBrowser`, whose Fetch answers every results page as a
 * browser builds it, with the same ten results about night trains in its
 * backend's markup, and keeps the requests it was given.
 */
const searcherOnBoth = (withoutBrowser: Searcher.PagesWithoutBrowser) =>
  Effect.gen(function*() {
    const requests: Array<FetchRequest> = []
    const searcher = yield* Searcher.make(
      (request) =>
        Effect.sync(() => {
          requests.push(request)
          const shown = { results: aboutTrains(10) }
          return answered(request, request.url.includes("duckduckgo") ? duckDuckGoPage(shown) : bingPage(shown))
        }),
      undefined,
      undefined,
      undefined,
      withoutBrowser
    )
    return { requests, searcher }
  })

/** The host `backend`'s first page is asked for at without a browser, from an exit in no known country. */
const clientHostOf = (backend: SearchBackendName) =>
  backends[backend].readsWithoutBrowser?.pageUrl({ query: "", page: 0 }, { country: undefined })
    ?.hostname

describe("DuckDuckGo's first page read without a browser", () => {
  it.live("answers from its page without scripts, read by the Engine's own client before any Session has shown the exit", () =>
    Effect.scoped(Effect.gen(function*() {
      const site = yield* directSite(formServing(aboutTrains(10)), Effect.succeed(undefined))
      const { requests, searcher } = yield* searcherOnBoth(site.withoutBrowser)
      const { data, meta } = yield* searcher.search(onDuckDuckGo())
      assert.strictEqual(requests.length, 0)
      assert.strictEqual(meta.backend, "duckduckgo")
      assert.deepStrictEqual(data.results[0], {
        position: 1,
        url: Schema.decodeSync(HttpUrl)("https://example.com/1"),
        title: "Night trains, Result 1",
        snippet: "About night trains, 1."
      })
      assert.strictEqual(data.results.length, 10)
      assert.deepStrictEqual(meta.pages.map((page) => [page.mode, page.session.os]), [["http", "windows"]])
      const url = backends.duckduckgo.readsWithoutBrowser?.pageUrl({ query: "night trains", page: 0 }, undefined)
      assert.strictEqual(site.asked[0]?.path, `${url?.pathname}${url?.search}`)
      assert.strictEqual(site.asked[0]?.path.startsWith("/html/?q=night+trains"), true)
      assert.isTrue(Schema.is(SearchResponse)({ data, meta }))
    })))

  const fallbacks: ReadonlyArray<
    readonly [string, (path: string) => { readonly status: number; readonly body: string }]
  > = [
    ["refuses it", () => ({ status: 403, body: "Forbidden" })],
    ["serves no results page", () => ({ status: 200, body: duckDuckGoFormPage({ noList: true }) })],
    ["says the search found nothing", formServing([])],
    ["answers another query", formServing(aboutTrains(10), "day trains")],
    ["answers off topic", formServing(aboutGardens(10))],
    ["holds fewer results than wanted", formServing(aboutTrains(8))]
  ]
  for (const [served, answer] of fallbacks) {
    it.live(`asks for the page a browser builds, in the same Search, when the site ${served} without a browser`, () =>
      Effect.scoped(Effect.gen(function*() {
        const site = yield* directSite(answer)
        const { requests, searcher } = yield* searcherOnBoth(site.withoutBrowser)
        const { data, meta } = yield* searcher.search(onDuckDuckGo({ limit: 10 }))
        assert.strictEqual(site.asked.length, 1)
        // No page as sent in a Session, which DuckDuckGo's results page does not hold: the browser's page at once.
        assert.deepStrictEqual(requests.map((request) => request.mode), [backends.duckduckgo.mode])
        assert.strictEqual(data.results.length, 10)
        assert.strictEqual(meta.pages[0].mode, "headless")
      })))
  }

  it.live("counts the page's request without a browser among its attempts when the site refused every one", () =>
    Effect.scoped(Effect.gen(function*() {
      const site = yield* directSite(() => ({ status: 403, body: "Forbidden" }))
      const refused = new Blocked({
        message: "The site refused the page",
        verdict: "blocked",
        status: 403,
        attempts: 1
      })
      const searcher = searcherOver(() => Effect.fail(refused), undefined, undefined, undefined, site.withoutBrowser)
      const error = yield* Effect.flip(searcher.search(onDuckDuckGo()))
      assert.strictEqual(site.asked.length, 1)
      // The request without a browser and the page a browser built.
      assert.deepInclude(error, { _tag: "Blocked", status: 403, attempts: 2 })
    })))

  it.live("ends with the site's 429 when its Retry-After holds the page a browser builds past the Search's time", () =>
    Effect.scoped(Effect.gen(function*() {
      const site = yield* directSite(
        () => ({ status: 429, body: "slow down", headers: { "retry-after": "3600" } }),
        exitIn(undefined),
        { honorRetryAfter: true }
      )
      // The page a browser builds keeps to the same Site's limits as the page read without a browser.
      const searcher = searcherOver(
        (request, options) =>
          Effect.gen(function*() {
            const held = yield* Effect.result(
              site.politeness.checkHold(site.site, Monotonic.after(yield* Monotonic.now, request.timeoutMs))
            )
            if (Result.isFailure(held)) {
              return yield* heldBy(options, new Timeout({ message: "No turn in time", timeoutMs: request.timeoutMs }))
            }
            return answered(request, duckDuckGoPage({ results: aboutTrains(10) }))
          }),
        undefined,
        undefined,
        undefined,
        site.withoutBrowser
      )
      const error = yield* Effect.flip(searcher.search(onDuckDuckGo()))
      assert.deepInclude(error, { _tag: "Blocked", status: 429 })
      assert.strictEqual(site.asked.length, 1)
    })))

  it.live("asks the client for no page wanting more than ten results, or asking for a currency's conversion", () =>
    Effect.scoped(Effect.gen(function*() {
      const site = yield* directSite(formServing(aboutTrains(10)))
      const { requests, searcher } = yield* searcherOnBoth(site.withoutBrowser)
      yield* searcher.search(onDuckDuckGo({ limit: 11 }))
      yield* searcher.search(onDuckDuckGo({ query: "100 usd to eur" }))
      assert.strictEqual(site.asked.length, 0)
      assert.deepStrictEqual(requests.map((request) => request.mode), ["headless", "headless"])
      // A weather query, whose answer box DuckDuckGo's page does not show, goes to the client.
      yield* searcher.search(onDuckDuckGo({ query: "night trains weather" }))
      assert.strictEqual(site.asked.length, 1)
    })))

  it.live("reads the page of a Search the Engine's first backend refused, on its next backend, without a browser", () =>
    Effect.scoped(Effect.gen(function*() {
      const [, next] = backendsByDefault
      const nextPage = backends[next].readsWithoutBrowser?.pageUrl(
        { query: "night trains", page: 0 },
        yield* exitIn(undefined)
      )
      // The next backend's page without a browser, in its markup; the first backend's site refuses every page, its own
      // read without a browser among them.
      const pageWithoutBrowser = {
        bing: bingPage({ results: aboutTrains(10) }),
        duckduckgo: formPage(aboutTrains(10)).body
      }
      const site = yield* directSite((path) =>
        path === `${nextPage?.pathname}${nextPage?.search}`
          ? { status: 200, body: pageWithoutBrowser[next] }
          : { status: 403, body: "Forbidden" }
      )
      const refused = new Blocked({
        message: "The site refused the page",
        verdict: "blocked",
        status: 403,
        attempts: 1
      })
      const searcher = searcherOver(() => Effect.fail(refused), undefined, undefined, undefined, site.withoutBrowser)
      const { data, meta } = yield* searcher.search(searchNamingNone())
      assert.strictEqual(meta.backend, next)
      assert.strictEqual(data.results.length, 10)
      assert.deepStrictEqual(meta.pages.map((page) => page.mode), ["http"])
      // The first backend's page without a browser, then the next backend's.
      assert.strictEqual(site.asked.length, 2)
    })))

  it.effect("gives the client of a backend tried late in a Search its share of the time left, not of the whole time", () =>
    Effect.gen(function*() {
      const [first, next] = backendsByDefault
      // A query whose page on the first backend shows a part only a browser's page holds, so that the next backend is
      // asked only once the first has fallen, and not beside it.
      const query = ["night trains weather", "100 usd to eur"].find((each) =>
        backends[first].readsWithoutBrowser?.needsBrowser(each) === true &&
        backends[next].readsWithoutBrowser?.needsBrowser(each) === false
      ) ?? assert.fail("no query needs a browser on the first backend alone")
      // How long each page asked for without a browser had, by the backend whose page it was.
      const shares: Array<readonly [string | undefined, number]> = []
      const withoutBrowser: Searcher.PagesWithoutBrowser = {
        read: (url, ask) =>
          Effect.gen(function*() {
            shares.push([new URL(url).hostname, ask.until - (yield* Monotonic.now)])
            return yield* new PageClient.PageClientFailed({
              reason: "the site answered 403",
              unanswered: false,
              dispatched: true,
              status: 403,
              bytes: 0
            })
          }),
        exit: exitIn(undefined),
        rates: {},
        direct: true
      }
      // The first backend's pages are refused, the first of them 4 seconds into a Search of 10, before the next
      // backend would be asked in full beside the first.
      let refusals = 0
      const refused = new Blocked({
        message: "The site refused the page",
        verdict: "blocked",
        status: 403,
        attempts: 1
      })
      const searcher = searcherOver(
        (request) =>
          Effect.gen(function*() {
            if (backendOf(request) !== first) {
              return answered(request, pageWriters[next](resultsOn(next, 10)))
            }
            if (refusals++ === 0) {
              yield* TestClock.adjust(4_000)
            }
            return yield* Effect.fail(refused)
          }),
        undefined,
        undefined,
        undefined,
        withoutBrowser
      )
      const { meta } = yield* searcher.search(searchNamingNone({ query, timeoutMs: 10_000 }))
      assert.strictEqual(meta.backend, next)
      // A fifth of the 6 seconds left for the next, so that its page a browser builds keeps the rest.
      assert.deepStrictEqual(shares, [[clientHostOf(next), 1_200]])
    }))

  it.live("holds its backend's first pages after the site answered its page without a browser with 202, as a check comes", () =>
    Effect.scoped(Effect.gen(function*() {
      let checking = true
      const site = yield* directSite(() =>
        checking
          ? { status: 202, body: "<!doctype html><html><body><p>Please wait</p></body></html>" }
          : formPage(aboutTrains(10))
      )
      const { requests, searcher } = yield* searcherOnBoth(site.withoutBrowser)
      yield* searcher.search(onDuckDuckGo())
      checking = false
      yield* searcher.search(onDuckDuckGo())
      // The second was not asked of the client: a browser built both.
      assert.strictEqual(site.asked.length, 1)
      assert.deepStrictEqual(requests.map((request) => request.mode), ["headless", "headless"])
    })))

  it.effect("holds its own backend's first pages after a page it read was no results page, and not the other's", () =>
    Effect.scoped(Effect.gen(function*() {
      let challenged = true
      const site = yield* directSite((path) =>
        path.startsWith("/html/")
          ? challenged
            ? { status: 200, body: duckDuckGoFormPage({ noList: true }) }
            : formPage(aboutTrains(10))
          : { status: 200, body: bingPage({ results: aboutTrains(10) }) }
      )
      const { requests, searcher } = yield* searcherOnBoth(site.withoutBrowser)
      yield* searcher.search(onDuckDuckGo())
      assert.strictEqual(site.asked.length, 1)
      challenged = false
      // Bing's site asked no check of the client: its page is still read without a browser.
      yield* searcher.search(search())
      assert.strictEqual(site.asked.length, 2)
      yield* TestClock.adjust(Searcher.withoutBrowserHeldForMs - 1)
      yield* searcher.search(onDuckDuckGo())
      assert.strictEqual(site.asked.length, 2)
      assert.deepStrictEqual(requests.map((request) => request.mode), ["headless", "headless"])
      yield* TestClock.adjust(1)
      yield* searcher.search(onDuckDuckGo())
      assert.strictEqual(site.asked.length, 3)
      assert.strictEqual(requests.length, 2)
    })))

  it.effect("holds its market's first pages after two in a row not about their queries", () =>
    Effect.scoped(Effect.gen(function*() {
      let gardens = true
      const site = yield* directSite(() => formPage(gardens ? aboutGardens(10) : aboutTrains(10)))
      const { requests, searcher } = yield* searcherOnBoth(site.withoutBrowser)
      yield* searcher.search(onDuckDuckGo())
      yield* searcher.search(onDuckDuckGo())
      assert.strictEqual(site.asked.length, 2)
      gardens = false
      yield* searcher.search(onDuckDuckGo())
      assert.strictEqual(site.asked.length, 2)
      assert.strictEqual(requests.length, 3)
      yield* TestClock.adjust(Searcher.withoutBrowserHeldForMs)
      yield* searcher.search(onDuckDuckGo())
      assert.strictEqual(site.asked.length, 3)
      assert.strictEqual(requests.length, 3)
    })))
})

/** The path at which `backend`'s first page is asked for without a browser, from an exit in no known country. */
const clientPathOf = (backend: SearchBackendName) => {
  const url = backends[backend].readsWithoutBrowser?.pageUrl(
    { query: "night trains", page: 0 },
    { country: undefined }
  ) ?? assert.fail(`${backend}'s first page is not read without a browser`)
  return `${url.pathname}${url.search}`
}

/** Each backend's first page as the Engine's own client is answered, with `shown`, for the query "night trains". */
const clientPageWriters: { readonly [Name in SearchBackendName]: (shown: ReadonlyArray<ShownResult>) => string } = {
  bing: (shown) => bingPage({ results: shown }),
  duckduckgo: (shown) => duckDuckGoFormPage({ results: shown, echo: "night trains" })
}

/**
 * `backend`'s first page with `count` results about night trains, 10 if not
 * given, as the Engine's own client is answered, in that backend's markup.
 */
const clientPageOf = (backend: SearchBackendName, count = 10) => ({
  status: 200,
  body: clientPageWriters[backend](aboutTrains(count))
})

/**
 * One Searcher for every Search, as the Engine has, over `withoutBrowser`, whose
 * Fetch answers each results page as `page` says of its backend and its
 * Mode, and keeps each request with the backend it asked and when.
 */
const searcherRacing = (
  withoutBrowser: Searcher.PagesWithoutBrowser,
  page: (backend: SearchBackendName, request: FetchRequest) => Effect.Effect<FetchResponse, FetchError>
) =>
  Effect.gen(function*() {
    const requests: Array<{ readonly backend: SearchBackendName; readonly mode: string; readonly at: number }> = []
    const searcher = yield* Searcher.make(
      (request) =>
        Effect.suspend(() => {
          const backend = backendOf(request)
          requests.push({ backend, mode: request.mode, at: performance.now() })
          return page(backend, request)
        }),
      undefined,
      undefined,
      undefined,
      withoutBrowser
    )
    return { requests, searcher }
  })

/**
 * The Engine's own client as a stand-in, answering each backend's first
 * page as `answer` gives, and keeping each page asked, by its backend, with
 * the moment it was asked on the test's clock.
 */
const clientStandIn = (
  answer: (
    backend: SearchBackendName,
    ask: PageClient.PageAsk
  ) => Effect.Effect<PageClient.ClientPage, PageClient.PageClientFailed>
) => {
  const asked: Array<readonly [SearchBackendName, number]> = []
  const withoutBrowser: Searcher.PagesWithoutBrowser = {
    read: (url, ask) =>
      Effect.gen(function*() {
        const backend = SearchBackendName.literals.find((each) => clientHostOf(each) === new URL(url).hostname) ??
          assert.fail(`no backend's page is read without a browser at ${url}`)
        asked.push([backend, yield* Monotonic.now])
        return yield* answer(backend, ask)
      }),
    exit: exitIn(undefined),
    rates: {},
    direct: true
  }
  return { asked, withoutBrowser }
}

/** `backend`'s first page about night trains as the Engine's own client reads it. */
const clientRead = (backend: SearchBackendName): Effect.Effect<PageClient.ClientPage> =>
  Effect.succeed({ html: clientPageOf(backend).body, status: 200, connection: "1", bytes: 1_000 })

/**
 * The client's request, asked as `ask` says, refused by the site with 403
 * once `dispatched`, or never sent, as one kept waiting.
 */
const refusedClient = (dispatched: boolean, ask?: PageClient.PageAsk) =>
  Effect.andThen(
    Effect.sync(() => {
      if (dispatched) ask?.onSent?.()
    }),
    Effect.fail(
      new PageClient.PageClientFailed({
        reason: dispatched ? "the site answered 403" : "its Site's limits gave it no turn",
        unanswered: false,
        dispatched,
        ...(dispatched ? { status: 403 } : {}),
        bytes: 0
      })
    )
  )

describe("A Search that names no backend, asking the Engine's other backend beside the first", () => {
  const [first, next] = backendsByDefault

  it.live("answers with the other backend's page read without a browser while the first's page still loads, and stops that page", () =>
    Effect.scoped(Effect.gen(function*() {
      // The first backend's site refuses its client, and its page in a Session never comes; the other's client reads.
      const site = yield* directSite((path) =>
        path === clientPathOf(next) ? clientPageOf(next) : { status: 403, body: "Forbidden" }
      )
      const stopped = yield* Deferred.make<void>()
      const { requests, searcher } = yield* searcherRacing(
        site.withoutBrowser,
        () => Effect.never.pipe(Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)))
      )
      const { data, meta } = yield* searcher.search(searchNamingNone({ timeoutMs: 10_000 }))
      assert.strictEqual(meta.backend, next)
      assert.strictEqual(data.results.length, 10)
      assert.deepStrictEqual(meta.pages.map((page) => page.mode), ["http"])
      assert.isBelow(meta.timingsMs.total, 5_000)
      // The first's client, then the other's, which answered while the first's page in a Session was asked for.
      assert.deepStrictEqual(site.asked.map((asked) => asked.path), [clientPathOf(first), clientPathOf(next)])
      assert.deepStrictEqual(requests.map((request) => request.backend), [first])
      // That page is stopped, with all it opened, though the Search answered without waiting for it to close.
      yield* Deferred.await(stopped).pipe(Effect.timeout("2 seconds"))
      // The page read counts its bytes, and no browser time was spent on any page that ended.
      assert.isAbove(meta.cost.bytes, 0)
      assert.strictEqual(meta.cost.browserMs, 0)
      // The page that answered gives the Search's extras too: the other backend's page without scripts shows none.
      assert.deepStrictEqual([data.peopleAlsoAsk, data.relatedSearches, data.answerBox], [[], [], undefined])
    })))

  it.live("asks the other backend's page read without a browser through a Proxy Source by the Route of the Session that showed the exit", () =>
    Effect.scoped(Effect.gen(function*() {
      // The first backend's site refuses its client, and its page in a Session never comes; the other's client reads.
      const site = yield* proxiedSite((path) =>
        path === clientPathOf(next) ? clientPageOf(next) : { status: 403, body: "Forbidden" }
      )
      const { requests, searcher } = yield* searcherRacing(site.withoutBrowser, () => Effect.never)
      const { meta } = yield* searcher.search(searchNamingNone({ timeoutMs: 10_000 }))
      assert.strictEqual(meta.backend, next)
      // Both pages went through the Proxy Source, as the Session's own exit, and no name was resolved on the machine.
      assert.deepStrictEqual(site.asked.map((asked) => asked.path), [clientPathOf(first), clientPathOf(next)])
      assert.deepStrictEqual(site.proxy.exits(), [credentialsOf(site.route)])
      assert.deepStrictEqual(site.resolved, [])
      assert.deepStrictEqual(requests.map((request) => request.backend), [first])
    })))

  it.live("asks the other backend nothing when the first answers within the wait", () =>
    Effect.scoped(Effect.gen(function*() {
      const site = yield* directSite((path) => path === clientPathOf(first) ? clientPageOf(first) : clientPageOf(next))
      const { requests, searcher } = yield* searcherRacing(site.withoutBrowser, () => Effect.never)
      const { meta } = yield* searcher.search(searchNamingNone({ timeoutMs: 10_000 }))
      assert.strictEqual(meta.backend, first)
      assert.isBelow(meta.timingsMs.total, Searcher.nextBackendAfterMs)
      // Past the wait, the other backend has still been asked nothing.
      yield* Effect.sleep(Searcher.nextBackendAfterMs * 2)
      assert.deepStrictEqual(site.asked.map((asked) => asked.path), [clientPathOf(first)])
      assert.strictEqual(requests.length, 0)
    })))

  it.effect("asks the other backend at once when the first's page read without a browser falls short, without the wait", () =>
    Effect.gen(function*() {
      // The test's clock, which nothing moves: the first's site refuses its client, and the other's reads.
      const { asked, withoutBrowser } = clientStandIn((backend, ask) =>
        backend === first ? refusedClient(true, ask) : clientRead(next)
      )
      // The first backend's page in a Session never comes.
      const searcher = searcherOver(() => Effect.never, undefined, undefined, undefined, withoutBrowser)
      const { meta } = yield* searcher.search(searchNamingNone({ timeoutMs: 10_000 }))
      assert.strictEqual(meta.backend, next)
      const at = asked[0]?.[1] ?? assert.fail("no page was asked of the Engine's own client")
      assert.deepStrictEqual(asked, [[first, at], [next, at]])
    }))

  it.effect("asks the other backend once the first's page read without a browser has not answered within the wait", () =>
    Effect.gen(function*() {
      // The first's client never answers; the other's reads.
      const { asked, withoutBrowser } = clientStandIn((backend) => backend === first ? Effect.never : clientRead(next))
      const searcher = searcherOver(() => Effect.never, undefined, undefined, undefined, withoutBrowser)
      const searching = yield* Effect.forkChild(searcher.search(searchNamingNone({ timeoutMs: 10_000 })))
      yield* TestClock.adjust(Searcher.nextBackendAfterMs - 1)
      assert.deepStrictEqual(asked.map(([backend]) => backend), [first])
      yield* TestClock.adjust(1)
      const { meta } = yield* Fiber.join(searching)
      assert.strictEqual(meta.backend, next)
      assert.deepStrictEqual(asked.map(([backend]) => backend), [first, next])
    }))

  it.live("answers with the other backend's page read without a browser that comes after the first ended without results", () =>
    Effect.gen(function*() {
      const failed = new NavigationFailed({ message: "The page could not be loaded", reason: "ERR_CONNECTION_RESET" })
      // The first's client is refused, and its pages in a Session and a browser cannot be loaded, an error the other
      // backend is not tried for; the other's client answers a moment later.
      const ending = (other: Effect.Effect<PageClient.ClientPage, PageClient.PageClientFailed>) => {
        const { asked, withoutBrowser } = clientStandIn((backend, ask) =>
          backend === first ? refusedClient(true, ask) : other
        )
        const searcher = searcherOver(() => Effect.fail(failed), undefined, undefined, undefined, withoutBrowser)
        return Effect.map(
          Effect.result(searcher.search(searchNamingNone({ timeoutMs: 10_000 }))),
          (ended) => ({ asked, ended })
        )
      }
      const read = yield* ending(Effect.andThen(Effect.sleep("300 millis"), clientRead(next)))
      assert.strictEqual(Result.getOrThrow(read.ended).meta.backend, next)
      // One that falls short leaves the first's error standing, and asks the other's page nowhere else.
      const fellShort = yield* ending(Effect.andThen(Effect.sleep("300 millis"), refusedClient(true)))
      assert.deepStrictEqual(Result.isFailure(fellShort.ended) ? fellShort.ended.failure : undefined, failed)
      assert.deepStrictEqual(fellShort.asked.map(([backend]) => backend), [first, next])
    }))

  it.effect("holds nothing after the other backend answered Searches while the first's client waited for its Site's turn", () =>
    Effect.gen(function*() {
      // The first's client never sends its request, as one its Site's limits keep waiting, and its page in a Session
      // never comes; the other's client reads.
      const { asked, withoutBrowser } = clientStandIn((backend) =>
        backend === first ? refusedClient(false) : clientRead(next)
      )
      const searcher = yield* Searcher.make(() => Effect.never, undefined, undefined, undefined, withoutBrowser)
      for (let count = 0; count <= Searcher.firstBackendHeldAfter; count++) {
        assert.strictEqual((yield* searcher.search(searchNamingNone({ timeoutMs: 10_000 }))).meta.backend, next)
      }
      // Every Search started on the first backend.
      assert.deepStrictEqual(
        asked.map(([backend]) => backend),
        Array.from({ length: Searcher.firstBackendHeldAfter + 1 }, () => [first, next]).flat()
      )
    }))

  it.effect("starts Searches on the other backend after two in a row it answered while the first's sent request went unanswered", () =>
    Effect.gen(function*() {
      // The first's client sends its request, which its site never answers; the other's client reads.
      const { asked, withoutBrowser } = clientStandIn((backend, ask) =>
        backend === first
          ? Effect.andThen(Effect.sync(() => ask.onSent?.()), Effect.never)
          : clientRead(next)
      )
      const searcher = yield* Searcher.make(() => Effect.never, undefined, undefined, undefined, withoutBrowser)
      for (let count = 0; count <= Searcher.firstBackendHeldAfter; count++) {
        const searching = yield* Effect.forkChild(searcher.search(searchNamingNone({ timeoutMs: 10_000 })))
        yield* TestClock.adjust(Searcher.nextBackendAfterMs)
        assert.strictEqual((yield* Fiber.join(searching)).meta.backend, next)
      }
      // Two Searches started on the first; the third on the other, whose client answered at once.
      assert.deepStrictEqual(asked.map(([backend]) => backend), [first, next, first, next, next])
    }))

  it.effect("ends with the Engine's own error at once, though the other backend's client is still reading, and holds nothing", () =>
    Effect.gen(function*() {
      const engineFailed = new Internal({ message: "The Engine's browser stopped" })
      // The first's client is refused, and its page in a Session ends with the Engine's own error; the other's client
      // never answers.
      const { withoutBrowser } = clientStandIn((backend, ask) =>
        backend === first ? refusedClient(true, ask) : Effect.never
      )
      const searcher = yield* Searcher.make(
        () => Effect.fail(engineFailed),
        undefined,
        undefined,
        undefined,
        withoutBrowser
      )
      for (let count = 0; count <= Searcher.firstBackendHeldAfter; count++) {
        assert.deepStrictEqual(
          yield* Effect.flip(searcher.search(searchNamingNone({ timeoutMs: 10_000 }))),
          engineFailed
        )
      }
    }))

  it.effect("answers with the other backend's page read without a browser before the first only when it holds as many results as the Search wants, or once half the Search's time has passed", () =>
    Effect.gen(function*() {
      // The first's client is refused; the other's reads 8 results, fewer than the 10 a Search with no limit wants.
      const { asked, withoutBrowser } = clientStandIn((backend, ask) =>
        backend === first
          ? refusedClient(true, ask)
          : Effect.succeed({ html: clientPageOf(next, 8).body, status: 200, connection: "1", bytes: 1_000 })
      )
      // The first's page in a Session comes 1 second in, or never.
      let firstAnswers = true
      const searcher = searcherOver(
        (request) =>
          firstAnswers
            ? Effect.andThen(
              Effect.sleep("1 second"),
              Effect.succeed(answered(request, pageWriters[first](resultsOn(first, 10))))
            )
            : Effect.never,
        undefined,
        undefined,
        undefined,
        withoutBrowser
      )
      const waited = yield* Effect.forkChild(searcher.search(searchNamingNone({ timeoutMs: 10_000 })))
      while (asked.length < 2) yield* Effect.yieldNow
      yield* TestClock.adjust("1 second")
      const { data, meta } = yield* Fiber.join(waited)
      assert.strictEqual(meta.backend, first)
      assert.strictEqual(data.results.length, 10)
      // With no answer from the first, the other's 8 answer once half the Search's time has passed, and not before.
      firstAnswers = false
      asked.length = 0
      const answeredLate = yield* Effect.forkChild(searcher.search(searchNamingNone({ timeoutMs: 10_000 })))
      while (asked.length < 2) yield* Effect.yieldNow
      yield* TestClock.adjust(10_000 * Searcher.nextBackendInFullShare - 1)
      assert.isUndefined(answeredLate.pollUnsafe())
      yield* TestClock.adjust(1)
      const late = yield* Fiber.join(answeredLate)
      assert.strictEqual(late.meta.backend, next)
      assert.strictEqual(late.data.results.length, 8)
    }))

  it.effect("asks the other backend in full once half the Search's time has passed without the first's answer, for a query its client cannot read", () =>
    Effect.gen(function*() {
      // A Search in French, which neither backend's client reads; the first's pages never come.
      const fetched: Array<FetchRequest> = []
      const searcher = searcherOver((request) =>
        Effect.suspend(() => {
          fetched.push(request)
          return backendOf(request) === first
            ? Effect.never
            : Effect.succeed(answered(request, pageWriters[next](resultsOn(next, 10))))
        })
      )
      const searching = yield* Effect.forkChild(
        searcher.search(searchNamingNone({ language: Schema.decodeSync(SearchLanguage)("fr"), timeoutMs: 10_000 }))
      )
      yield* firstPageAsked(fetched)
      yield* TestClock.adjust(10_000 * Searcher.nextBackendInFullShare - 1)
      assert.deepStrictEqual(fetched.map(backendOf), [first])
      yield* TestClock.adjust(1)
      const { meta } = yield* Fiber.join(searching)
      assert.strictEqual(meta.backend, next)
      assert.deepStrictEqual(fetched.map(backendOf), [first, next])
    }))

  it.live("takes the first backend's page a browser built only when it is about the query, while the other's client still reads", () =>
    Effect.scoped(Effect.gen(function*() {
      // The first's client is refused, and its pages show garden furniture a moment in; the other's client reads
      // train results half a second in.
      const { withoutBrowser } = clientStandIn((backend, ask) =>
        backend === first ? refusedClient(true, ask) : Effect.andThen(Effect.sleep("500 millis"), clientRead(next))
      )
      const { requests, searcher } = yield* searcherRacing(
        withoutBrowser,
        (backend, request) =>
          Effect.andThen(
            Effect.sleep("50 millis"),
            Effect.succeed(answered(request, pageWriters[backend](aboutGardens(10))))
          )
      )
      const { data, meta } = yield* searcher.search(searchNamingNone({ timeoutMs: 10_000 }))
      assert.strictEqual(meta.backend, next)
      assert.isTrue(data.results.every((result) => result.snippet?.includes("night trains") === true))
      // The first's page a browser built came, and waited for the other's.
      assert.include(requests.map((request) => request.mode), "headless")
      // Named, the first backend's page a browser built answers, as before.
      const named = yield* searcher.search(searchNamingNone({ backend: first, timeoutMs: 10_000 }))
      assert.strictEqual(named.meta.backend, first)
    })))

  it.live("asks the other backend's client again once the first has fallen, when its first request never left its Site's queue", () =>
    Effect.gen(function*() {
      // The other's first request has no turn in its Site's queue in its time; asked again, it reads.
      let nextAsked = 0
      const { asked, withoutBrowser } = clientStandIn((backend, ask) =>
        backend === first ? refusedClient(true, ask) : nextAsked++ === 0 ? refusedClient(false) : clientRead(next)
      )
      // The first's pages are refused a moment in; the other's pages in a browser cannot be loaded.
      const failed = new NavigationFailed({ message: "The page could not be loaded", reason: "ERR_CONNECTION_RESET" })
      const searcher = searcherOver(
        (request) =>
          backendOf(request) === first
            ? Effect.andThen(Effect.sleep("50 millis"), Effect.fail(refusal("Refused")))
            : Effect.fail(failed),
        undefined,
        undefined,
        undefined,
        withoutBrowser
      )
      const { meta } = yield* searcher.search(searchNamingNone({ timeoutMs: 10_000 }))
      assert.strictEqual(meta.backend, next)
      assert.deepStrictEqual(meta.pages.map((page) => page.mode), ["http"])
      assert.deepStrictEqual(asked.map(([backend]) => backend), [first, next, next])
    }))

  it.effect("takes no page about something else from the other backend asked in full while the first's still loads", () =>
    Effect.gen(function*() {
      // A Search in French: the other's page, asked in full at half the Search's time, shows garden furniture at
      // once; the first's shows train results 6 seconds in.
      const fetched: Array<FetchRequest> = []
      const searcher = searcherOver((request) =>
        Effect.suspend(() => {
          fetched.push(request)
          return backendOf(request) === first
            ? Effect.andThen(
              Effect.sleep("6 seconds"),
              Effect.succeed(answered(request, pageWriters[first](resultsOn(first, 10))))
            )
            : Effect.succeed(answered(request, pageWriters[next](aboutGardens(10))))
        })
      )
      const searching = yield* Effect.forkChild(
        searcher.search(searchNamingNone({ language: Schema.decodeSync(SearchLanguage)("fr"), timeoutMs: 10_000 }))
      )
      yield* firstPageAsked(fetched)
      yield* TestClock.adjust(10_000 * Searcher.nextBackendInFullShare)
      assert.include(fetched.map(backendOf), next)
      yield* TestClock.adjust("1 second")
      const { meta } = yield* Fiber.join(searching)
      assert.strictEqual(meta.backend, first)
    }))

  it.effect("takes a backend's full page of few results at once, while the other asked in full has not answered", () =>
    Effect.gen(function*() {
      // A Search in French, which neither backend's client reads. One backend's page shows three results about
      // the query beside a link to its next page and related searches once the other is asked too, in full at half
      // the Search's time whichever is first: the engine's full page, so about the query. The other's never comes.
      const fetched: Array<FetchRequest> = []
      const bothAsked = Effect.gen(function*() {
        while (!fetched.some((request) => backendOf(request) === "duckduckgo")) yield* Effect.sleep("100 millis")
      })
      const searcher = searcherOver((request) =>
        Effect.suspend(() => {
          fetched.push(request)
          return backendOf(request) === "bing"
            ? Effect.andThen(
              bothAsked,
              Effect.succeed(
                answered(
                  request,
                  bingPage({ results: aboutTrains(3), next: true, relatedSearches: ["sleeper trains"] })
                )
              )
            )
            : Effect.never
        })
      )
      const searching = yield* Effect.forkChild(
        searcher.search(searchNamingNone({ language: Schema.decodeSync(SearchLanguage)("fr"), timeoutMs: 10_000 }))
      )
      yield* firstPageAsked(fetched)
      yield* TestClock.adjust("6 seconds")
      const { data, meta } = yield* Fiber.join(searching)
      assert.strictEqual(meta.backend, "bing")
      assert.strictEqual(data.results.length, 3)
    }))

  it.effect("takes the other backend's page of a corrected spelling, asked in full while the first's still loads", () =>
    Effect.gen(function*() {
      // As above, but the Search's query is misspelled, and the other's page shows results for the spelling it
      // names: about the query, judged against that spelling, so it answers.
      const misspelled = "nigth trains"
      const correction = { to: "night trains", offered: misspelled }
      const correctedPages: { readonly [Name in SearchBackendName]: string } = {
        bing: bingPage({ results: aboutTrains(10, 201), next: true, echo: misspelled, correction }),
        duckduckgo: duckDuckGoPage({ results: aboutTrains(10, 201), correction })
      }
      const fetched: Array<FetchRequest> = []
      const searcher = searcherOver((request) =>
        Effect.suspend(() => {
          fetched.push(request)
          return backendOf(request) === first
            ? Effect.andThen(
              Effect.sleep("6 seconds"),
              Effect.succeed(answered(request, pageWriters[first](resultsOn(first, 10))))
            )
            : Effect.succeed(answered(request, correctedPages[next]))
        })
      )
      const searching = yield* Effect.forkChild(
        searcher.search(
          searchNamingNone({ query: misspelled, language: Schema.decodeSync(SearchLanguage)("fr"), timeoutMs: 10_000 })
        )
      )
      yield* firstPageAsked(fetched)
      yield* TestClock.adjust(10_000 * Searcher.nextBackendInFullShare)
      yield* TestClock.adjust("1 second")
      const { meta } = yield* Fiber.join(searching)
      assert.strictEqual(meta.backend, next)
    }))

  it.effect("chooses between backends by each page's own notice, not by the held page's spelling its answer names", () =>
    Effect.gen(function*() {
      // A misspelled query. The first backend's page as sent holds three results and a notice naming the query's
      // spelling; the page a browser builds in its place, six seconds in, after the other backend is asked in full,
      // holds ten results about the spelling and no notice. The other backend's page, two seconds after it is asked,
      // names the spelling too. The browser's page is chosen by its own notice, as before its answer named the held
      // page's spelling: judged against the query asked, its results do not hold the query's words, and the other
      // backend answers.
      const misspelled = "nigth trains"
      const correction = { to: "night trains", offered: misspelled }
      const held = {
        results: aboutTrains(3),
        next: true,
        relatedSearches: ["sleeper trains"],
        echo: misspelled,
        correction
      }
      assert.deepStrictEqual([first, next], ["bing", "duckduckgo"])
      const fetched: Array<FetchRequest> = []
      const searcher = searcherOver((request) =>
        Effect.suspend(() => {
          fetched.push(request)
          if (backendOf(request) === next) {
            return Effect.andThen(
              Effect.sleep("2 seconds"),
              Effect.succeed(answered(request, duckDuckGoPage({ results: aboutTrains(10, 201), correction })))
            )
          }
          return request.mode === "http"
            ? Effect.succeed(answered(request, bingPage(held)))
            : Effect.andThen(
              Effect.sleep("6 seconds"),
              Effect.succeed(answered(request, bingPage({ results: aboutTrains(10, 101), echo: misspelled })))
            )
        })
      )
      const searching = yield* Effect.forkChild(
        searcher.search(searchNamingNone({ query: misspelled, timeoutMs: 10_000 }))
      )
      yield* firstPageAsked(fetched)
      yield* TestClock.adjust("10 seconds")
      const { data, meta } = yield* Fiber.join(searching)
      assert.strictEqual(meta.backend, next)
      assert.strictEqual(data.correctedQuery, "night trains")
    }))

  it.effect("keeps the first backend's page in place of a held page naming another query, over the other's page off its topic", () =>
    Effect.gen(function*() {
      // A Search of ten results. The first backend's page as sent holds six results and a notice naming another
      // query, and is held. The page a browser builds in its place, six seconds in, after the other backend is asked
      // in full, is the search engine's full page of three results about the query asked, with a next page and
      // related searches, and no notice; its next page adds none. The other backend's page, two seconds after it is
      // asked, is about garden chairs. The held page's notice does not make the browser's page one the search engine
      // rewrote, which a page of three results would answer only as its full page: about the query asked, it answers.
      const held = {
        results: aboutTrains(6),
        next: true,
        relatedSearches: ["sleeper trains"],
        echo: "night trains",
        correction: { to: "night trains berlin", offered: "night trains" }
      }
      const inPlace = {
        results: aboutTrains(3, 101),
        next: true,
        relatedSearches: ["sleeper trains"],
        echo: "night trains"
      }
      assert.deepStrictEqual([first, next], ["bing", "duckduckgo"])
      const fetched: Array<FetchRequest> = []
      const builtOnFirst = () => fetched.filter((each) => backendOf(each) === first && each.mode !== "http").length
      const searcher = searcherOver((request) =>
        Effect.suspend(() => {
          fetched.push(request)
          if (backendOf(request) === next) {
            return Effect.andThen(
              Effect.sleep("2 seconds"),
              Effect.succeed(answered(request, duckDuckGoPage({ results: aboutGardens(10, 201) })))
            )
          }
          if (request.mode === "http") return Effect.succeed(answered(request, bingPage(held)))
          return builtOnFirst() === 1
            ? Effect.andThen(Effect.sleep("6 seconds"), Effect.succeed(answered(request, bingPage(inPlace))))
            : Effect.succeed(answered(request, bingPage({ results: inPlace.results, echo: "night trains" })))
        })
      )
      const searching = yield* Effect.forkChild(searcher.search(searchNamingNone({ limit: 10, timeoutMs: 10_000 })))
      yield* firstPageAsked(fetched)
      yield* TestClock.adjust("10 seconds")
      const { data, meta } = yield* Fiber.join(searching)
      assert.strictEqual(meta.backend, first)
      assert.deepStrictEqual(titlesOf(data), titlesOf(inPlace))
      assert.strictEqual(data.correctedQuery, undefined)
    }))

  it.effect("ends with the Engine's own error from the other backend asked in full at once, while the first's page still loads", () =>
    Effect.gen(function*() {
      const engineFailed = new Internal({ message: "The Engine's browser stopped" })
      // A Search in French: the other's page, asked in full at half the Search's time, ends with the Engine's own
      // error; the first's shows results 6 seconds in.
      const fetched: Array<FetchRequest> = []
      const searcher = searcherOver((request) =>
        Effect.suspend(() => {
          fetched.push(request)
          return backendOf(request) === first
            ? Effect.andThen(
              Effect.sleep("6 seconds"),
              Effect.succeed(answered(request, pageWriters[first](resultsOn(first, 10))))
            )
            : Effect.fail(engineFailed)
        })
      )
      const searching = yield* Effect.forkChild(
        Effect.result(
          searcher.search(searchNamingNone({ language: Schema.decodeSync(SearchLanguage)("fr"), timeoutMs: 10_000 }))
        )
      )
      yield* firstPageAsked(fetched)
      // The clock moves to half the Search's time, short of the first's page.
      yield* TestClock.adjust(10_000 * Searcher.nextBackendInFullShare)
      assert.deepStrictEqual(yield* Fiber.join(searching), Result.fail(engineFailed))
    }))

  it.live("asks the other backend's client again when its first request never left its Site's queue, though the first fell before it ended", () =>
    Effect.gen(function*() {
      // The other's first request waits in its Site's queue and ends unsent, after the first has fallen; asked again,
      // it reads.
      let nextAsked = 0
      const { asked, withoutBrowser } = clientStandIn((backend, ask) =>
        backend === first
          ? refusedClient(true, ask)
          : nextAsked++ === 0
          ? Effect.andThen(Effect.sleep("200 millis"), refusedClient(false))
          : clientRead(next)
      )
      // The first's pages are refused a moment in; the other's pages in a browser cannot be loaded.
      const failed = new NavigationFailed({ message: "The page could not be loaded", reason: "ERR_CONNECTION_RESET" })
      const searcher = searcherOver(
        (request) =>
          backendOf(request) === first
            ? Effect.andThen(Effect.sleep("20 millis"), Effect.fail(refusal("Refused")))
            : Effect.fail(failed),
        undefined,
        undefined,
        undefined,
        withoutBrowser
      )
      const { meta } = yield* searcher.search(searchNamingNone({ timeoutMs: 10_000 }))
      assert.strictEqual(meta.backend, next)
      assert.deepStrictEqual(meta.pages.map((page) => page.mode), ["http"])
      assert.deepStrictEqual(asked.map(([backend]) => backend), [first, next, next])
    }))

  it.effect("traces the asking of the other backend beside the first in a span of its own", () =>
    Effect.gen(function*() {
      const spans: Array<string> = []
      const tracer = Tracer.make({
        span(options) {
          spans.push(options.name)
          return Tracer.nativeTracer.span(options)
        }
      })
      const { withoutBrowser } = clientStandIn((backend, ask) =>
        backend === first ? refusedClient(true, ask) : clientRead(next)
      )
      const searcher = searcherOver(() => Effect.never, undefined, undefined, undefined, withoutBrowser)
      const { meta } = yield* searcher.search(searchNamingNone({ timeoutMs: 10_000 })).pipe(
        Effect.provideService(Tracer.Tracer, tracer)
      )
      assert.strictEqual(meta.backend, next)
      assert.include(spans, "Searcher.asksNext")
    }))

  it.live("asks the other backend's page in a browser only once the first has fallen, and its client once", () =>
    Effect.scoped(Effect.gen(function*() {
      // Every client's request is refused; the first's pages in a browser are refused a second in, the other's read.
      const site = yield* directSite(() => ({ status: 403, body: "Forbidden" }))
      const { requests, searcher } = yield* searcherRacing(site.withoutBrowser, (backend, request) =>
        backend === next
          ? Effect.succeed(answered(request, pageWriters[next](resultsOn(next, 10))))
          : Effect.andThen(Effect.sleep("1 second"), Effect.fail(refusal("Refused"))))
      const { meta } = yield* searcher.search(searchNamingNone({ timeoutMs: 10_000 }))
      assert.strictEqual(meta.backend, next)
      // Each client once: the other's asked beside the first, before the first's page in a browser had ended.
      assert.deepStrictEqual(site.asked.map((asked) => asked.path), [clientPathOf(first), clientPathOf(next)])
      const firstEnded = (requests[0]?.at ?? assert.fail("no page was asked for")) + 1_000
      assert.isBelow(site.asked[1]?.at ?? assert.fail("the other backend was not asked"), firstEnded)
      // The other's page in a browser only after both of the first's.
      assert.deepStrictEqual(requests.map((request) => request.backend), [first, first, next])
    })))

  it.live("takes the first backend's results when they come first, and asks the other's page in no browser", () =>
    Effect.scoped(Effect.gen(function*() {
      // The first's client is refused, and the other's page holds fewer results than the Search wants, which a
      // browser's page would be asked for in place of.
      const site = yield* directSite((path) =>
        path === clientPathOf(next) ? clientPageOf(next, 8) : { status: 403, body: "Forbidden" }
      )
      const { requests, searcher } = yield* searcherRacing(site.withoutBrowser, (backend, request) =>
        Effect.andThen(
          Effect.sleep(Searcher.nextBackendAfterMs * 2),
          Effect.succeed(answered(request, pageWriters[backend](resultsOn(backend, 10))))
        ))
      const { meta } = yield* searcher.search(searchNamingNone({ limit: 10, timeoutMs: 10_000 }))
      assert.strictEqual(meta.backend, first)
      // The other's client was asked, and fell short, and its page in a browser never was.
      assert.deepStrictEqual(site.asked.map((asked) => asked.path), [clientPathOf(first), clientPathOf(next)])
      yield* Effect.sleep(Searcher.nextBackendAfterMs * 2)
      assert.deepStrictEqual(requests.map((request) => request.backend), [first])
    })))

  it.live("asks the other backend nothing beside the first for a query whose page there shows a part only a browser's page holds", () =>
    Effect.scoped(Effect.gen(function*() {
      const query = ["night trains weather", "100 usd to eur"].find((each) =>
        backends[first].readsWithoutBrowser?.needsBrowser(each) === true
      ) ?? assert.fail("no query needs a browser on the first backend")
      const site = yield* directSite(() =>
        clientPageOf(next)
      )
      const { requests, searcher } = yield* searcherRacing(site.withoutBrowser, (backend, request) =>
        Effect.andThen(
          Effect.sleep(Searcher.nextBackendAfterMs * 3),
          Effect.succeed(answered(request, pageWriters[backend](resultsOn(backend, 10))))
        ))
      const { meta } = yield* searcher.search(searchNamingNone({ query, timeoutMs: 10_000 }))
      assert.strictEqual(meta.backend, first)
      assert.strictEqual(site.asked.length, 0)
      assert.deepStrictEqual(requests.map((request) => request.backend), [first])
    })))

  it.live("keeps the Engine's order while the first is held for a query its client cannot read", () =>
    Effect.scoped(Effect.gen(function*() {
      const site = yield* directSite((path) =>
        path === clientPathOf(next) ? clientPageOf(next) : { status: 403, body: "Forbidden" }
      )
      // The first's pages in a Session never come, until they answer at the end.
      let answering = false
      const { requests, searcher } = yield* searcherRacing(
        site.withoutBrowser,
        (backend, request) =>
          answering ? Effect.succeed(answered(request, pageWriters[backend](resultsOn(backend, 10)))) : Effect.never
      )
      for (let count = 0; count < Searcher.firstBackendHeldAfter; count++) {
        assert.strictEqual((yield* searcher.search(searchNamingNone({ timeoutMs: 10_000 }))).meta.backend, next)
      }
      // Held: a query in English starts on the other backend.
      const before = site.asked.length
      assert.strictEqual((yield* searcher.search(searchNamingNone({ timeoutMs: 10_000 }))).meta.backend, next)
      assert.deepStrictEqual(site.asked.slice(before).map((asked) => asked.path), [clientPathOf(next)])
      // One in French, whose pages a browser builds on either backend, still starts on the first.
      answering = true
      const asked = requests.length
      const french = yield* searcher.search(
        searchNamingNone({ language: Schema.decodeSync(SearchLanguage)("fr"), timeoutMs: 10_000 })
      )
      assert.strictEqual(french.meta.backend, first)
      assert.deepStrictEqual(requests.slice(asked).map((request) => request.backend), [first])
    })))

  it.live("starts Searches on the other backend after two in a row it answered beside the first, but for one that needs the first's browser page", () =>
    Effect.scoped(Effect.gen(function*() {
      const site = yield* directSite((path) =>
        path === clientPathOf(next) ? clientPageOf(next) : { status: 403, body: "Forbidden" }
      )
      // The first's pages in a Session never come, until they answer at the end.
      let answering = false
      const { requests, searcher } = yield* searcherRacing(
        site.withoutBrowser,
        (backend, request) =>
          answering ? Effect.succeed(answered(request, pageWriters[backend](resultsOn(backend, 10)))) : Effect.never
      )
      for (let count = 0; count < Searcher.firstBackendHeldAfter; count++) {
        assert.strictEqual((yield* searcher.search(searchNamingNone({ timeoutMs: 10_000 }))).meta.backend, next)
      }
      const before = site.asked.length
      const { meta } = yield* searcher.search(searchNamingNone({ timeoutMs: 10_000 }))
      assert.strictEqual(meta.backend, next)
      // Started on the other backend, whose client answered at once: the first was not asked.
      assert.deepStrictEqual(site.asked.slice(before).map((asked) => asked.path), [clientPathOf(next)])
      // A query whose page on the first shows a part only a browser's page holds still starts there.
      const query = ["night trains weather", "100 usd to eur"].find((each) =>
        backends[first].readsWithoutBrowser?.needsBrowser(each) === true
      ) ?? assert.fail("no query needs a browser on the first backend")
      answering = true
      const asked = requests.length
      const shown = yield* searcher.search(searchNamingNone({ query, timeoutMs: 10_000 }))
      assert.strictEqual(shown.meta.backend, first)
      assert.deepStrictEqual(
        requests.slice(asked).map((request) =>
          request.backend
        ),
        [first]
      )
    })))
})
