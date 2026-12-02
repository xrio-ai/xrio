// SPDX-License-Identifier: AGPL-3.0-only
import { ActionFailed, Blocked, type FetchRequest, type FetchResponse } from "@xrio/contract"
import { Searcher } from "@xrio/engine"
import { bingPage } from "@xrio/engine/test/BingPages"
import { Effect, Layer } from "effect"
import { idleEngine } from "./IdleEngine.ts"

// An Engine whose Searches read results pages a stand-in writes, as a search
// engine's would be, so that a Search runs through the routes and the
// clients without a browser or the network.

/** The start of a query whose results page the site refuses. */
export const refusedQuery = "refused rivers"

/**
 * The start of a query whose results page's Fetch fails with an action's
 * error, which a results page's Fetch, taking no action, never gives: so
 * that a test can show what the route answers for an error it does not
 * declare.
 */
export const actingQuery = "acting rivers"

/** The start of a query whose results page shows neither results nor that the search found nothing. */
export const unreadableQuery = "unreadable rivers"

/** The start of a query whose results page gives `tickedUrl` as its second result's URL. */
export const tickedQuery = "ticked rivers"

/**
 * A URL whose query holds 150,000 runs of a backtick, which the URL parser
 * leaves as they are in a query: the contract bounds no result's URL by
 * length, so a results page may give one as long.
 */
export const tickedUrl = `https://example.com/rivers/2?q=${"`a".repeat(150_000)}`

/** The request id each results page's Fetch was given, in order. */
export const pageRequestIds: Array<string | undefined> = []

/**
 * A results page's Fetch as a search engine would answer it, by the query
 * its URL asks for: the site's refusal, naming the page's URL as a Fetch's
 * refusal does; a page that shows neither results nor that the search found
 * nothing; or a page of three results on domains reserved for examples, the
 * second at `tickedUrl` for `tickedQuery`.
 */
const fetchPage: Searcher.FetchPage = (request: FetchRequest, options) => {
  pageRequestIds.push(options?.requestId)
  const query = new URL(request.url).searchParams.get("q") ?? ""
  if (query.startsWith(refusedQuery)) {
    return Effect.fail(
      new Blocked({ message: `The site refused ${request.url}`, verdict: "captcha", status: 200, attempts: 3 })
    )
  }
  if (query.startsWith(actingQuery)) return Effect.fail(new ActionFailed({ message: "The action failed", index: 0 }))
  const html = query.startsWith(unreadableQuery)
    ? "<html><body><p>Something else</p></body></html>"
    : bingPage({
      results: [1, 2, 3].map((place) => ({
        title: `River ${place}`,
        url: place === 2 && query.startsWith(tickedQuery) ? tickedUrl : `https://example.com/rivers/${place}`
      })),
      relatedSearches: ["long rivers"]
    })
  const response: FetchResponse = {
    data: { url: request.url, rawHtml: html },
    meta: {
      requestId: options?.requestId ?? "",
      status: 200,
      verdict: "ok",
      mode: "headless",
      session: { id: "session-1", os: "windows" },
      cached: false,
      attempts: 1,
      timingsMs: { total: 100 },
      cost: { bytes: html.length, browserMs: 10 }
    }
  }
  return Effect.succeed(response)
}

/** The Engine with a Searcher over `fetchPage` in place of its own, which would need a browser and the network. */
export const searchingEngine: typeof idleEngine = Layer.merge(
  idleEngine,
  Layer.effect(Searcher.Searcher, Searcher.make(fetchPage))
)
