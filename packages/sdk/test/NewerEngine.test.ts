// SPDX-License-Identifier: MIT
import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema, Stream } from "effect"
import { getEventListeners } from "node:events"
import type { IncomingMessage, ServerResponse } from "node:http"
import { runInNewContext } from "node:vm"
import { isBatch as isBatchResult, isCrawl as isCrawlResult } from "../src/Client.ts"
import { EngineUnreachable, UnexpectedResponse, UnknownError, XrioApiError } from "../src/ClientError.ts"
import { isBatch, isCrawl, ReadJobEventResponse } from "../src/Reading.ts"
import { asIf, clients, rejection, standIn } from "./StandIn.ts"

/** A result's `meta` as an Engine gives it, with each value of a set the contract can grow given by `changes`. */
const meta = (changes: Record<string, unknown> = {}) => ({
  requestId: "r1",
  status: 200,
  verdict: "ok",
  mode: "http",
  session: { id: "s1", os: "windows" },
  cached: false,
  attempts: 1,
  timingsMs: { total: 12 },
  cost: { bytes: 100, browserMs: 0, price: 0 },
  ...changes
})

/** How a Search's results page was read, as an Engine gives it in a Search's `meta`. */
const pageMeta = { status: 200, verdict: "ok", mode: "headless", session: { id: "s1", os: "windows" }, attempts: 1 }

/** A Batch as an Engine gives it, its status `status`. */
const batch = (status: string) => ({
  kind: "batch",
  id: "j1",
  status,
  submittedAt: "2026-11-27T00:00:00.000Z",
  pages: { total: 1, queued: 0, running: 0, succeeded: 1, failed: 0, cancelled: 0 }
})

/** A job of a kind this client does not know, as a newer Engine gives it, with fields of its own kind. */
const survey = { kind: "survey", id: "survey", status: "running", found: 12, rules: { depth: 2 } }

/** A part of the pages of a job of a kind this client does not know, with fields of its own kind. */
const surveyPart = {
  kind: "survey",
  found: 4,
  pages: [{ url: "https://example.com/", status: "running", depth: 2 }]
}

/**
 * A Crawl as a newer Engine gives it: of a status this client does not know,
 * a `limit` past the most today's Engine takes, and a field it does not know,
 * at its top and in its webhook's progress.
 */
const newerCrawl = (status: string) => ({
  kind: "crawl",
  id: "crawl",
  status,
  submittedAt: "2026-12-02T00:00:00.000Z",
  limit: 20_000,
  pages: { total: 5, queued: 1, running: 0, succeeded: 1, failed: 0, skipped: 2, cancelled: 0 },
  dropped: 3,
  webhook: { settledThrough: 4, givenUp: 1, pending: true, nextTryAt: "2026-12-02T00:01:00.000Z" },
  budget: { pages: 20_000 }
})

/** `newerCrawl`, without the fields this client does not know, as it reads it. */
const readCrawl = (status: string) => {
  const { budget: _, webhook: { nextTryAt: __, ...progress }, ...known } = newerCrawl(status)
  return { ...known, webhook: progress }
}

/** A page of a Crawl, as an Engine gives one, found `depth` links from its start URL, with `changes`. */
const crawlPage = (depth: number, changes: Record<string, unknown>) => ({
  url: depth === 0 ? "https://example.com/" : `https://example.com/${depth}`,
  depth,
  ...changes
})

/** What a Crawl did with a page's links, or with where a page redirected to. */
const crawlLinks = { found: 3, added: 2, dropped: 1 }

/** The start URL's page of a Crawl, fetched, as an Engine gives it, but for its depth and URL. */
const startFields = { status: "succeeded", data: { url: "https://example.com/" }, meta: meta(), links: crawlLinks }

/**
 * A Crawl's page of a status this client does not know, with its depth and a
 * field of its own, as a newer Engine may give one, handed on as it came.
 */
const deferredPage = crawlPage(2, { status: "deferred", until: "2026-12-03T00:00:00.000Z" })

/** A page a newer Engine's Crawl skipped for a reason this client does not know, with where it led. */
const quarantinedPage = crawlPage(1, {
  status: "skipped",
  reason: "quarantined",
  redirectedTo: "https://example.com/q"
})

/** An error's body, of the wire type `type`. */
const error = (type: string, details?: Record<string, unknown>) => ({
  error: { type, message: `A ${type}`, retryable: true, requestId: "r9", ...(details === undefined ? {} : { details }) }
})

/** An error's `meta`, as a Fetch that ended with it after an attempt began gives it, in the Mode `mode`. */
const failureMeta = (mode: string) => ({
  mode,
  attempts: 1,
  timingsMs: { total: 5_000 },
  cost: { bytes: 0, browserMs: 0, price: 0 }
})

/**
 * The id the stand-in gives a follow of a Batch's events, on each event and
 * on the error its `failed` event reports, as the Engine gives one follow
 * one request id.
 */
const followId = "r2"

/** `body`, an error's, as a follow's `failed` event reports it: with the follow's id. */
const onFollow = (body: ReturnType<typeof error>) => ({ error: { ...body.error, requestId: followId } })

/**
 * What the stand-in answers each request with, by method and path: a
 * status and a body, or events, and then, for a stream that fails, the
 * error its `failed` event reports.
 */
type Answer = { readonly status: number; readonly body: unknown } | {
  readonly events: ReadonlyArray<
    {
      readonly name?: string
      readonly id?: string
      readonly data: { readonly type: string; readonly sequence: number; readonly [field: string]: unknown }
    }
  >
  readonly failed?: unknown
}

/**
 * The errors this client does not know, by the path of the Fetch the
 * stand-in answers with each: one of a type it does not know, one of a known
 * type its operation does not end with, and ones that hold a value it does
 * not know.
 */
const unknownErrors = {
  "unknown-error": { status: 429, body: error("quota_exceeded", { quota: 10 }) },
  "known-elsewhere": { status: 404, body: error("not_found") },
  "unknown-verdict": { status: 502, body: error("blocked", { verdict: "quarantined", status: 403, attempts: 1 }) },
  "unknown-media": {
    status: 502,
    body: error("blocked", {
      verdict: "blocked",
      status: 403,
      attempts: 1,
      page: { url: "https://example.com/", screenshot: { mediaType: "image/webp", data: "AAAA", width: 1, height: 1 } }
    })
  },
  "unknown-mode": { status: 504, body: { ...error("timeout", { timeoutMs: 5_000 }), meta: failureMeta("remote") } },
  // A Session's system in an error's `meta`, of a Fetch whose last attempt opened one.
  "unknown-system": {
    status: 504,
    body: {
      ...error("timeout", { timeoutMs: 5_000 }),
      meta: { ...failureMeta("headless"), session: { id: "s1", os: "plan9" } }
    }
  }
} as const

/** A page of a Fetch of several URLs, as an Engine gives one, with `changes`. */
const page = (changes: Record<string, unknown>) => ({ url: "https://example.com/", ...changes })

/** A cursor outside the contract's form of one today, as a newer Engine may write one. */
const opaqueCursor = "c:2/é~"

const answers: Readonly<Record<string, Answer>> = {
  // A newer Engine's values of each set the contract can grow, and a field this client does not know.
  "POST /v1/fetch newer": {
    status: 200,
    body: {
      data: {
        url: "https://example.com/",
        markdown: "# Hi",
        screenshot: { mediaType: "image/webp", data: "AAAA", width: 1, height: 1 },
        newer: "a field this client does not know"
      },
      meta: meta({ verdict: "throttled", mode: "remote", session: { id: "s1", os: "android" }, newer: 1 })
    }
  },
  // A Search answered by a backend this client does not know, from a page read in a Verdict, a Mode and on a system
  // it does not know, with a field of a result and an extra of the page it does not know.
  "POST /v1/search": {
    status: 200,
    body: {
      data: {
        results: [{
          position: 1,
          url: "https://example.com/",
          title: "Example",
          rating: { stars: 4 },
          sitelinks: [{ title: "About", url: "https://example.com/about", icon: "a.png" }]
        }],
        peopleAlsoAsk: [],
        relatedSearches: ["more examples"],
        knowledgePanel: { title: "Example" }
      },
      meta: {
        requestId: "r1",
        backend: "newer-engine",
        pages: [{ ...pageMeta, verdict: "stale", mode: "remote", session: { id: "s1", os: "android" }, newer: 1 }],
        timingsMs: { total: 12 },
        cost: { bytes: 100, browserMs: 0, price: 0 },
        newer: 1
      }
    }
  },
  // A Map that found a URL a way this client does not know, ended for a reason it does not know, with a field of a
  // URL's entry and of the answer it does not know, and its URLs in another order than their text's.
  "POST /v1/map": {
    status: 200,
    body: {
      data: {
        urls: [
          { url: "https://example.com/b", foundBy: "feed", foundIn: "https://example.com/feed.xml", priority: 0.5 },
          { url: "https://example.com/", foundBy: "start" },
          {
            url: "https://example.com/a",
            foundBy: "sitemap",
            foundIn: "https://example.com/s.xml",
            lastModified: "2026"
          }
        ],
        ended: "cancelled",
        skipped: 3
      },
      meta: {
        requestId: "r1",
        sitemaps: 1,
        pages: 0,
        timingsMs: { total: 12 },
        cost: { bytes: 100, browserMs: 0 },
        newer: 1
      }
    }
  },
  // A Playbook whose Site the Engine's settings pin to a Mode this client does not know.
  "GET /v1/playbooks/example.org": {
    status: 200,
    body: { data: { site: "example.org", pinnedMode: "remote", modes: {} }, meta: { requestId: "r1" } }
  },
  // A known value that is malformed.
  "POST /v1/fetch malformed": {
    status: 200,
    body: { data: { url: "https://example.com/" }, meta: meta({ verdict: 42 }) }
  },
  "POST /v1/fetch pages": {
    status: 200,
    body: {
      data: {
        pages: [
          page({ status: "skipped", reason: "duplicate" }),
          page({ status: "failed", ...error("quota_exceeded") }),
          page({ status: "succeeded", data: { url: "https://example.com/" }, meta: meta({ verdict: "throttled" }) })
        ]
      },
      meta: { requestId: "r1" }
    }
  },
  ...Object.fromEntries(Object.entries(unknownErrors).map(([path, wire]) => [`POST /v1/fetch ${path}`, wire])),
  // An older Engine's result, whose cost counts the tokens of language models, and its error for output one made.
  "POST /v1/fetch older-cost": {
    status: 200,
    body: { data: { url: "https://example.com/" }, meta: meta({ cost: { bytes: 100, browserMs: 0, llmTokens: 0 } }) }
  },
  "POST /v1/fetch older-error": { status: 502, body: error("extraction_failed") },
  // Known values where the contract does not take them: the Mode `auto` where a Fetch says the Mode it ran in, a
  // Verdict no Block has, and a `meta` beside an error that never carries one, alone and on a page.
  "POST /v1/fetch auto-mode": {
    status: 200,
    body: { data: { url: "https://example.com/" }, meta: meta({ mode: "auto" }) }
  },
  "POST /v1/fetch auto-mode-error": {
    status: 504,
    body: { ...error("timeout", { timeoutMs: 5_000 }), meta: failureMeta("auto") }
  },
  "POST /v1/fetch ok-block": { status: 502, body: error("blocked", { verdict: "ok", status: 200, attempts: 1 }) },
  // A Playbook pinned to `auto`, which a Mode a Site is pinned to never is.
  "GET /v1/playbooks/example.net": {
    status: 200,
    body: { data: { site: "example.net", pinnedMode: "auto", modes: {} }, meta: { requestId: "r1" } }
  },
  "POST /v1/fetch misplaced-meta": {
    status: 403,
    body: { ...error("forbidden_target", { url: "http://10.0.0.1/" }), meta: failureMeta("http") }
  },
  "POST /v1/fetch misplaced-pages": {
    status: 200,
    body: {
      data: {
        pages: [
          page({
            status: "failed",
            ...error("forbidden_target", { url: "http://10.0.0.1/" }),
            meta: failureMeta("http")
          })
        ]
      },
      meta: { requestId: "r1" }
    }
  },
  "GET /v1/jobs/paused": { status: 200, body: { data: batch("paused"), meta: { requestId: "r1" } } },
  "GET /v1/jobs/survey": { status: 200, body: { data: survey, meta: { requestId: "r1" } } },
  // A part of its pages, with a field of its own beside them, and a page with one of its own.
  "GET /v1/jobs/survey/pages": { status: 200, body: { data: surveyPart, meta: { requestId: "r1" } } },
  // A job of a kind this client does not know: its events, of kinds it does not know but for the end every kind but a
  // Batch gives, and then the stream's end.
  "GET /v1/jobs/survey/events": {
    events: [
      { data: { type: "pagesFound", sequence: 1, found: 4 } },
      { data: { type: "jobEnded", kind: "survey", sequence: 2, status: "completed" } }
    ]
  },
  // The same, cut before the end.
  "GET /v1/jobs/survey-cut/events": { events: [{ data: { type: "pagesFound", sequence: 1, found: 4 } }] },
  "DELETE /v1/jobs/survey": {
    status: 200,
    body: { data: { ...survey, status: "cancelled" }, meta: { requestId: "r1" } }
  },
  // A newer Engine's Crawl, submitted and read: of a status, a limit and a field this client does not know.
  "POST /v1/crawl": { status: 202, body: { data: newerCrawl("throttled"), meta: { requestId: "r1" } } },
  "GET /v1/jobs/crawl": { status: 200, body: { data: newerCrawl("paused"), meta: { requestId: "r1" } } },
  // Its pages in two parts: in the first, its start URL's page, with a field this client does not know, one skipped
  // for a reason it does not know, and one of a status it does not know, beside a field of the part's own.
  "GET /v1/jobs/crawl/pages": {
    status: 200,
    body: {
      data: {
        kind: "crawl",
        pages: [
          crawlPage(0, { ...startFields, rank: 1 }),
          quarantinedPage,
          deferredPage
        ],
        next: "c2",
        found: 4
      },
      meta: { requestId: "r1" }
    }
  },
  "GET /v1/jobs/crawl/pages?cursor=c2": {
    status: 200,
    body: {
      data: {
        kind: "crawl",
        pages: [
          crawlPage(1, {
            status: "skipped",
            reason: "redirected",
            redirectedTo: "https://example.com/3",
            links: crawlLinks
          }),
          crawlPage(3, { status: "queued" })
        ]
      },
      meta: { requestId: "r1" }
    }
  },
  // Its events: a page that ended, with a field this client does not know, one skipped for a reason it does not
  // know, a wait for a reason it does not know, its resumption, an event of a kind it does not know, and its end.
  "GET /v1/jobs/crawl/events": {
    events: [
      {
        data: {
          type: "crawlPageEnded",
          sequence: 1,
          position: 0,
          page: crawlPage(0, { status: "failed", ...error("quota_exceeded") }),
          newer: 1
        }
      },
      { data: { type: "crawlPageEnded", sequence: 2, position: 1, page: quarantinedPage } },
      { data: { type: "crawlPageEnded", sequence: 3, position: 2, page: deferredPage } },
      { data: { type: "crawlWaiting", sequence: 4, reason: "quota" } },
      { data: { type: "crawlResumed", sequence: 5 } },
      { data: { type: "crawlPruned", sequence: 6, pages: 2 } },
      { data: { type: "jobEnded", kind: "crawl", sequence: 7, status: "completed" } }
    ]
  },
  // A Crawl's page found with its URL's fragment, which a Crawl never keeps: malformed, though of a status it knows.
  "GET /v1/jobs/crawl-fragment/pages": {
    status: 200,
    body: {
      data: { kind: "crawl", pages: [{ url: "https://example.com/a#top", status: "queued", depth: 1 }] },
      meta: { requestId: "r1" }
    }
  },
  // A page skipped for a reason this client knows, without the field the contract gives that reason.
  "GET /v1/jobs/crawl-reasonless/pages": {
    status: 200,
    body: {
      data: { kind: "crawl", pages: [crawlPage(1, { status: "skipped", reason: "excluded" })] },
      meta: { requestId: "r1" }
    }
  },
  // A Batch, a kind this client knows, without the counts every Batch has: malformed, not a kind it does not know.
  "GET /v1/jobs/countless": {
    status: 200,
    body: { data: { kind: "batch", id: "countless", status: "running" }, meta: { requestId: "r1" } }
  },
  // A Batch's pages in two parts, the second after the first's cursor, with a page of a status this client does not
  // know beside one that has not ended.
  "GET /v1/jobs/paused/pages": {
    status: 200,
    body: {
      data: {
        kind: "batch",
        pages: [page({ status: "queued" }), page({ status: "failed", ...error("quota_exceeded") })],
        next: "c2"
      },
      meta: { requestId: "r1" }
    }
  },
  // A failed page of a known error type that lacks what its kind holds, a `navigation_failed` without its `reason`,
  // beside a `meta` of a Mode this client does not know.
  "GET /v1/jobs/malformed/pages": {
    status: 200,
    body: {
      data: {
        kind: "batch",
        pages: [page({ status: "failed", ...error("navigation_failed"), meta: failureMeta("future_mode") })]
      },
      meta: { requestId: "r1" }
    }
  },
  // A part whose cursor to the next is outside today's form of one, as a newer Engine may write it: the Engine's
  // opaque text, handed back as it came.
  "GET /v1/jobs/opaque/pages": {
    status: 200,
    body: {
      data: { kind: "batch", pages: [page({ status: "queued" })], next: opaqueCursor },
      meta: { requestId: "r1" }
    }
  },
  [`GET /v1/jobs/opaque/pages?cursor=${encodeURIComponent(opaqueCursor)}`]: {
    status: 200,
    body: { data: { kind: "batch", pages: [page({ status: "cancelled" })] }, meta: { requestId: "r1" } }
  },
  // A part whose cursor to the next holds half of a character, which no URL can carry.
  "GET /v1/jobs/surrogate/pages": {
    status: 200,
    body: { data: { kind: "batch", pages: [page({ status: "queued" })], next: "c\uD800" }, meta: { requestId: "r1" } }
  },
  "GET /v1/jobs/paused/pages?cursor=c2": {
    status: 200,
    body: {
      data: { kind: "batch", pages: [page({ status: "skipped", reason: "duplicate" })] },
      meta: { requestId: "r1" }
    }
  },
  "GET /v1/jobs/paused/events": {
    events: [
      { data: { type: "pageEnded", sequence: 1, position: 0, page: page({ status: "skipped", reason: "duplicate" }) } },
      { data: { type: "pageRetried", sequence: 2, position: 0, attempt: 2 } },
      { data: { type: "batchWaiting", sequence: 3, reason: "quota" } },
      { data: { type: "batchEnded", sequence: 4, status: "superseded" } }
    ]
  },
  // A follow that ends before it gives an event, and before the Batch's end.
  "GET /v1/jobs/cut/events": { events: [] },
  "GET /v1/jobs/running/events": { events: [{ data: { type: "batchEnded", sequence: 1, status: "running" } }] },
  "GET /v1/jobs/queued/events": {
    events: [{ data: { type: "pageEnded", sequence: 1, position: 0, page: page({ status: "queued" }) } }]
  },
  "GET /v1/jobs/badpage/events": {
    events: [{ data: { type: "pageEnded", sequence: 1, position: 0, page: page({ status: 5 }) } }]
  },
  "GET /v1/jobs/broken/events": {
    events: [{ data: { type: "pageEnded", sequence: 1, position: "first", page: page({ status: "skipped" }) } }]
  },
  // A stream that fails, after an event, with an error the Engine reports on it: one this client knows, and one it does
  // not.
  "GET /v1/jobs/failing/events": {
    events: [{ data: { type: "batchWaiting", sequence: 1, reason: "storage" } }],
    failed: onFollow(error("internal"))
  },
  "GET /v1/jobs/failing-unknown/events": {
    events: [{ data: { type: "batchWaiting", sequence: 1, reason: "storage" } }],
    failed: onFollow(error("quota_exceeded", { quota: 10 }))
  }
}

/** Waits until `holds` does, checking every 10 ms, for at most 5 s. */
const eventually = async (holds: () => boolean) => {
  for (let tries = 0; tries < 500 && !holds(); tries++) await new Promise((resolve) => setTimeout(resolve, 10))
  assert.isTrue(holds())
}

/** Delegates to `iterable`, as a generator of the caller's may. */
const delegating = async function*<T>(iterable: AsyncIterable<T>) {
  yield* iterable
}

/** `options` with `key` set to `value` too, a key its type has not, as a program without types can pass it. */
const withKey = <T extends object>(options: T, key: string, value: unknown): T =>
  Object.defineProperty({ ...options }, key, { value, enumerable: true })

/** Each request the stand-in left waiting whose connection then closed, by its method and path. */
const hungClosed: Array<string> = []

/** Each request the stand-in answered, by its method and path, as `answer` names it, in order. */
const requested: Array<string> = []

/** The `Last-Event-ID` each follow of a Batch's events sent, in order, none for one that sent none. */
const followedAfter: Array<string | undefined> = []

/**
 * Each request a client began, by its URL, counted where it calls the
 * runtime's `fetch`, since a request aborted before it reached the stand-in
 * is not in `requested`. Set before any request, as a client reads `fetch`
 * once.
 */
const begun: Array<string> = []
const runtimeFetch = globalThis.fetch
/**
 * A follow's event, as server-sent events write it: its id and name are its
 * sequence and type, unless `written` gives others, as some of the stand-in's
 * events do.
 */
const sseEvent = (
  data: { readonly type: string; readonly sequence: number; readonly [field: string]: unknown },
  written: { readonly id?: string | number | undefined; readonly name?: string | undefined } = {}
) =>
  `id: ${written.id ?? data.sequence}\nevent: ${written.name ?? data.type}\ndata: ${
    JSON.stringify({ data, meta: { requestId: followId } })
  }\n\n`

/**
 * A follow's answer, in place of the stand-in's, whose body gives `events`
 * and then never ends, and whose cancel is `cancel`, given the signal of the
 * request's `fetch`. `body` notes when the body is first read past them,
 * which a body of no high water mark is only once a reader waits on it, and
 * when it is cancelled; and `locked` says whether a reader still holds it.
 */
const heldFollow = (events: ReadonlyArray<string>, cancel: (signal: AbortSignal | undefined) => Promise<void>) => {
  let stream: ReadableStream<Uint8Array> | undefined
  const body = { read: false, cancelled: false, locked: () => stream?.locked === true }
  const encoder = new TextEncoder()
  const answer = (init?: RequestInit) =>
    Promise.resolve(
      new Response(
        stream = new ReadableStream<Uint8Array>(
          {
            start: (controller) => {
              for (const event of events) controller.enqueue(encoder.encode(event))
            },
            pull: () => {
              body.read = true
            },
            cancel: () => {
              body.cancelled = true
              return cancel(init?.signal ?? undefined)
            }
          },
          { highWaterMark: 0 }
        ),
        { status: 200, headers: { "content-type": "text/event-stream" } }
      )
    )
  return { body, answer }
}

/**
 * A follow's answer whose body gives `text` in pieces of 64 KiB, as the
 * Engine writes an event, each read apart, and then ends.
 */
const inSlices = (text: string) => () => {
  const bytes = new TextEncoder().encode(text)
  let at = 0
  return Promise.resolve(
    new Response(
      new ReadableStream<Uint8Array>({
        pull: (controller) => {
          if (at >= bytes.length) controller.close()
          else controller.enqueue(bytes.slice(at, at += 65_536))
        }
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } }
    )
  )
}

/** A body's cancel that fails. */
const failingCancel = () => Promise.reject(new Error("the body could not be cancelled"))

/** `effect`, with each request's `fetch` answered by `follow` while it runs. */
const answeredBy = <A, E, R>(follow: Pick<ReturnType<typeof heldFollow>, "answer">, effect: Effect.Effect<A, E, R>) =>
  Effect.suspend(() => {
    inFetch = follow.answer
    return effect
  }).pipe(Effect.ensuring(Effect.sync(() => {
    inFetch = undefined
  })))

/** A body's cancel that ends only once the request's own signal aborts. */
const waitsForTheRequest = (signal: AbortSignal | undefined) =>
  new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }))

/** What a test has the runtime's `fetch` do in its place while it is set: none but the runtime's own when it is not. */
let inFetch: ((init?: RequestInit) => Promise<Response>) | undefined
globalThis.fetch = Object.assign((input: string | URL | Request, init?: RequestInit) => {
  begun.push(input instanceof Request ? input.url : String(input))
  return inFetch === undefined ? runtimeFetch(input, init) : inFetch(init)
}, runtimeFetch)

/** The stand-in's answer to `request`, by its method and path, with the request's Fetch's `url` for a Fetch. */
const answer = (request: IncomingMessage, body: string, response: ServerResponse) => {
  const sent: unknown = request.url === "/v1/fetch" ? JSON.parse(body) : undefined
  // A Fetch is answered by the path of its URL, or of its first URL.
  const fetched = typeof sent !== "object" || sent === null
    ? ""
    : "url" in sent && typeof sent.url === "string"
    ? sent.url
    : "urls" in sent && Array.isArray(sent.urls) && typeof sent.urls[0] === "string"
    ? sent.urls[0]
    : ""
  const name = `${request.method} ${request.url}${fetched === "" ? "" : ` ${new URL(fetched).pathname.slice(1)}`}`
  requested.push(name)
  const after = request.headers["last-event-id"]
  if (request.url?.endsWith("/events") === true) followedAfter.push(typeof after === "string" ? after : undefined)
  // A request the stand-in never answers, so that a read of it waits: it records when its connection closes.
  if (name === "GET /v1/jobs/hanging/pages" || name === "GET /v1/jobs/hanging/events") {
    request.socket.once("close", () => hungClosed.push(name))
    return
  }
  const found = answers[name]
  if (found === undefined) {
    response.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify(error("internal")))
    return
  }
  if ("events" in found) {
    response.writeHead(200, { "content-type": "text/event-stream" })
    for (const event of found.events) response.write(sseEvent(event.data, event))
    if (found.failed !== undefined) response.write(`event: failed\ndata: ${JSON.stringify(found.failed)}\n\n`)
    response.end()
    return
  }
  response.writeHead(found.status, { "content-type": "application/json" }).end(JSON.stringify(found.body))
}

/** The stand-in on 127.0.0.1, answering each request by `answer`, and its URL. */
const newerEngine = standIn(answer)

/** An error's report, as it holds it, as JSON, which leaves out each field it does not hold. */
const reportIn = (
  { type, message, status, retryable, requestId, details, meta: beside }: UnknownError | XrioApiError
) => {
  const json: unknown = JSON.parse(
    JSON.stringify({ type, message, status, retryable, requestId, details, meta: beside })
  )
  return json
}

describe("A client of a newer Engine", () => {
  it.effect("passes on a value of each set the contract can grow as its text, and leaves out a field it does not know", () =>
    Effect.gen(function*() {
      const [client, promised] = yield* clients(yield* newerEngine)
      const read = yield* client.fetch({ url: "https://example.com/newer" })
      assert.deepStrictEqual([read.meta.verdict, read.meta.mode, read.meta.session.os], [
        "throttled",
        "remote",
        "android"
      ])
      assert.strictEqual(read.data.screenshot?.mediaType, "image/webp")
      assert.notProperty(read.data, "newer")
      assert.notProperty(read.meta, "newer")
      const promisedRead = yield* Effect.promise(() => promised.fetch({ url: "https://example.com/newer" }))
      assert.deepStrictEqual([promisedRead.meta.verdict, promisedRead.meta.mode], ["throttled", "remote"])

      const pages = yield* client.fetchUrls({ urls: ["https://example.com/pages"] })
      assert.deepStrictEqual(pages.data.pages.map((each) => each.status), ["skipped", "failed", "succeeded"])
      const failed = pages.data.pages[1]
      assert.strictEqual(failed !== undefined && "error" in failed ? failed.error.type : "", "quota_exceeded")
      // A page of a status this client does not know, handed on with its URL, that status and all it carried.
      const skipped = pages.data.pages[0]
      assert.deepStrictEqual(skipped !== undefined && "payload" in skipped ? skipped.payload : {}, {
        url: "https://example.com/",
        status: "skipped",
        reason: "duplicate"
      })

      const promisedPages = yield* Effect.promise(() => promised.fetchUrls({ urls: ["https://example.com/pages"] }))
      // The Promise client hands on a page of an unknown status as the REST API carried it.
      assert.deepStrictEqual(promisedPages.data.pages[0], page({ status: "skipped", reason: "duplicate" }))

      const paused = yield* client.jobs.get("paused")
      assert(isBatch(paused.data))
      assert.strictEqual(paused.data.status, "paused")
      const promisedPaused = yield* Effect.promise(() => promised.jobs.get("paused"))
      assert(isBatchResult(promisedPaused.data))
      assert.strictEqual(promisedPaused.data.status, "paused")

      // A Mode the Engine's settings pin a Site to.
      const pinned = yield* client.playbooks.show("example.org")
      assert.strictEqual(pinned.data.pinnedMode, "remote")
      const promisedPinned = yield* Effect.promise(() => promised.playbooks.show("example.org"))
      assert.strictEqual(promisedPinned.data.pinnedMode, "remote")
    }).pipe(Effect.scoped))

  it.effect("reads a Map that found a URL a way it does not know and ended for a reason it does not know as their text, leaving out a field it does not know, through both clients", () =>
    Effect.gen(function*() {
      const [client, promised] = yield* clients(yield* newerEngine)
      const request = { url: "https://example.com/" }
      for (const read of [yield* client.map(request), yield* Effect.promise(() => promised.map(request))]) {
        assert.strictEqual(read.data.ended, "cancelled")
        assert.notProperty(read.data, "skipped")
        assert.notProperty(read.meta, "newer")
        assert.deepStrictEqual(read.data.urls, [
          { url: "https://example.com/b", foundBy: "feed", foundIn: "https://example.com/feed.xml" },
          { url: "https://example.com/", foundBy: "start" },
          {
            url: "https://example.com/a",
            foundBy: "sitemap",
            foundIn: "https://example.com/s.xml",
            lastModified: "2026"
          }
        ])
      }
    }).pipe(Effect.scoped))

  it.effect("reads a Search answered by a backend it does not know as its text, leaving out a result's field and an extra it does not know, through both clients", () =>
    Effect.gen(function*() {
      const [client, promised] = yield* clients(yield* newerEngine)
      for (
        const read of [
          yield* client.search({ query: "examples" }),
          yield* Effect.promise(() => promised.search({ query: "examples" }))
        ]
      ) {
        assert.strictEqual(read.meta.backend, "newer-engine")
        const [pageRead] = read.meta.pages
        assert.deepStrictEqual([pageRead.verdict, pageRead.mode, pageRead.session.os], ["stale", "remote", "android"])
        assert.notProperty(pageRead, "newer")
        assert.notProperty(read.meta, "newer")
        assert.notProperty(read.data, "knowledgePanel")
        assert.deepStrictEqual(read.data.results, [{
          position: 1,
          url: "https://example.com/",
          title: "Example",
          sitelinks: [{ title: "About", url: "https://example.com/about" }]
        }])
        assert.deepStrictEqual(read.data.relatedSearches, ["more examples"])
      }
    }).pipe(Effect.scoped))

  it.effect("hands on a job of a kind it does not know, read or cancelled, with all it carried, through both clients", () =>
    Effect.gen(function*() {
      const [client, promised] = yield* clients(yield* newerEngine)
      const read = yield* client.jobs.get("survey")
      /** A job as the Effect client hands it on: its kind, its id, and all it carried, or nothing for a Batch. */
      const handedOn = (job: typeof read.data): Array<unknown> =>
        isBatch(job) || isCrawl(job) ? [] : [job.kind, job.id, job.payload]
      assert.deepStrictEqual(handedOn(read.data), ["survey", "survey", survey])
      const cancelled = yield* client.jobs.cancel("survey")
      assert.deepStrictEqual(handedOn(cancelled.data), ["survey", "survey", { ...survey, status: "cancelled" }])
      // The Promise client hands it on as the REST API carried it.
      const promisedRead = yield* Effect.promise(() => promised.jobs.get("survey"))
      assert.isFalse(isBatchResult(promisedRead.data))
      assert.deepStrictEqual(promisedRead.data, survey)
      const promisedCancelled = yield* Effect.promise(() => promised.jobs.cancel("survey"))
      assert.deepStrictEqual(promisedCancelled.data, { ...survey, status: "cancelled" })
      // Its events, followed to the end every kind but a Batch gives, which ends the follow as a Batch's end does.
      const events = yield* Stream.runCollect(client.jobs.events("survey"))
      assert.deepStrictEqual(events.map((event) => [event.data.type, event.data.sequence]), [
        ["pagesFound", 1],
        ["jobEnded", 2]
      ])
      const promisedEvents = yield* Effect.promise(async () => {
        const each: Array<unknown> = []
        for await (const event of promised.jobs.events("survey")) each.push(event.data)
        return each
      })
      assert.deepStrictEqual(promisedEvents, [
        { type: "pagesFound", sequence: 1, found: 4 },
        { type: "jobEnded", kind: "survey", sequence: 2, status: "completed" }
      ])
      // A stream cut before that end is still told from it.
      const cut = yield* Effect.flip(Stream.runCollect(client.jobs.events("survey-cut")))
      assert.instanceOf(cut, EngineUnreachable)
      assert.include(cut.message, "after the event numbered 1")
      const promisedCut = yield* rejection(async () => {
        for await (const event of promised.jobs.events("survey-cut")) void event
      })
      assert.instanceOf(promisedCut, EngineUnreachable)
      // A part of its pages: its pages read as a Batch's are, so that a read goes on through its parts, and the whole
      // of it handed on, its own fields and its pages' among it.
      const part = yield* client.jobs.pages("survey")
      assert.deepStrictEqual(part.data.pages.map((each) => [each.url, each.status]), [[
        "https://example.com/",
        "running"
      ]])
      assert.deepStrictEqual("payload" in part.data ? part.data.payload : {}, surveyPart)
      const every = yield* Stream.runCollect(client.jobs.everyPage("survey"))
      assert.deepStrictEqual(every.map((each) => each.status), ["running"])
      const promisedPart = yield* Effect.promise(() => promised.jobs.pages("survey"))
      assert.deepStrictEqual<unknown>(promisedPart.data, surveyPart)
      // A Batch that is malformed is not taken for a job of a kind this client does not know.
      assert.instanceOf(yield* Effect.flip(client.jobs.get("countless")), UnexpectedResponse)
      assert.instanceOf(yield* rejection(() => promised.jobs.get("countless")), UnexpectedResponse)
    }).pipe(Effect.scoped))

  it.effect("reads a Batch's pages through every part, a page of a status it does not know among them", () =>
    Effect.gen(function*() {
      const [client, promised] = yield* clients(yield* newerEngine)
      const every = yield* Stream.runCollect(client.jobs.everyPage("paused"))
      assert.deepStrictEqual(every.map((each) => each.status), ["queued", "failed", "skipped"])
      const skipped = every[2]
      assert.deepStrictEqual(skipped !== undefined && "payload" in skipped ? skipped.payload : {}, {
        url: "https://example.com/",
        status: "skipped",
        reason: "duplicate"
      })
      const first = yield* client.jobs.pages("paused")
      assert.strictEqual(first.data.next, "c2")
      const promisedEvery: Array<unknown> = []
      yield* Effect.promise(async () => {
        for await (const each of promised.jobs.everyPage("paused")) {
          promisedEvery.push(each)
        }
      })
      // The Promise client hands on each page as the REST API carried it, the unknown status's among them.
      assert.deepStrictEqual(promisedEvery, [
        page({ status: "queued" }),
        page({ status: "failed", ...error("quota_exceeded") }),
        page({ status: "skipped", reason: "duplicate" })
      ])
    }).pipe(Effect.scoped))

  it.effect("reads a newer Engine's Crawl as a Crawl, submitted, read, its pages and its events, each value it does not know as its text and each page of a status it does not know handed on with its depth, through both clients", () =>
    Effect.gen(function*() {
      const [client, promised] = yield* clients(yield* newerEngine)
      requested.length = 0
      // Submitted and read: its status and its limit as they came, the field this client does not know left out.
      const submitted = yield* client.crawl.submit({ url: "https://example.com/" })
      assert.deepStrictEqual(
        [submitted.data.kind, submitted.data.status, submitted.data.limit],
        ["crawl", "throttled", 20_000]
      )
      assert.notProperty(submitted.data, "budget")
      // Its webhook's progress read, the field this client does not know in it left out.
      assert.deepStrictEqual<unknown>(submitted.data.webhook, { settledThrough: 4, givenUp: 1, pending: true })
      const promisedSubmitted = yield* Effect.promise(() => promised.crawl.submit({ url: "https://example.com/" }))
      assert.deepStrictEqual<unknown>(promisedSubmitted.data, readCrawl("throttled"))
      assert.deepStrictEqual(requested, ["POST /v1/crawl", "POST /v1/crawl"])
      const read = yield* client.jobs.get("crawl")
      // Read as a Crawl, not handed on as a job of a kind this client does not know.
      assert(isCrawl(read.data))
      assert.deepStrictEqual([read.data.status, read.data.limit, read.data.dropped], ["paused", 20_000, 3])
      assert.notProperty(read.data, "budget")
      assert.notProperty(read.data, "payload")
      const promisedRead = yield* Effect.promise(() => promised.jobs.get("crawl"))
      assert(isCrawlResult(promisedRead.data))
      assert.isFalse(isBatchResult(promisedRead.data))
      assert.deepStrictEqual<unknown>(promisedRead.data, readCrawl("paused"))

      // A part of its pages: a Crawl's, its own field and its start page's left out, a reason this client does not
      // know as its text, and a page of a status it does not know handed on whole, its depth among what it carried.
      const part = yield* client.jobs.pages("crawl")
      assert.deepStrictEqual([part.data.kind, part.data.next], ["crawl", "c2"])
      assert.notProperty(part.data, "found")
      assert.notProperty(part.data, "payload")
      const [start, quarantined, deferred] = part.data.pages
      assert.deepStrictEqual("links" in start ? [start.depth, start.links] : [], [0, crawlLinks])
      assert.notProperty(start, "rank")
      assert.deepStrictEqual(
        quarantined !== undefined && "reason" in quarantined ? [quarantined.reason, quarantined.redirectedTo] : [],
        ["quarantined", "https://example.com/q"]
      )
      assert.deepStrictEqual(
        deferred !== undefined && "payload" in deferred ? [deferred.status, deferred.payload] : [],
        ["deferred", deferredPage]
      )
      const startRead = crawlPage(0, startFields)
      // The Promise client hands each page on as the REST API carried it, but for what this client does not know of a
      // status it knows.
      const promisedPart = yield* Effect.promise(() => promised.jobs.pages("crawl"))
      assert.deepStrictEqual<unknown>(promisedPart.data, {
        kind: "crawl",
        pages: [startRead, quarantinedPage, deferredPage],
        next: "c2"
      })

      // Every page, through both parts, each with its depth, a page of a status it does not know with what it carried.
      const second = [
        crawlPage(1, {
          status: "skipped",
          reason: "redirected",
          redirectedTo: "https://example.com/3",
          links: crawlLinks
        }),
        crawlPage(3, { status: "queued" })
      ]
      const every = yield* Stream.runCollect(client.jobs.everyPage("crawl"))
      assert.deepStrictEqual(
        every.map((
          each
        ) => [each.status, "depth" in each ? each.depth : "payload" in each ? each.payload["depth"] : -1]),
        [["succeeded", 0], ["skipped", 1], ["deferred", 2], ["skipped", 1], ["queued", 3]]
      )
      const promisedEvery = yield* Effect.promise(async () => {
        const each: Array<unknown> = []
        for await (const pageRead of promised.jobs.everyPage("crawl")) each.push(pageRead)
        return each
      })
      assert.deepStrictEqual(promisedEvery, [startRead, quarantinedPage, deferredPage, ...second])

      // Its events, each of a Crawl's kinds read as such, to the Crawl's end, which ends the follow.
      const events = yield* Stream.runCollect(client.jobs.events("crawl"))
      assert.deepStrictEqual(events.map((event) => event.data.type), [
        "crawlPageEnded",
        "crawlPageEnded",
        "crawlPageEnded",
        "crawlWaiting",
        "crawlResumed",
        "crawlPruned",
        "jobEnded"
      ])
      const [ended, skippedEnded, deferredEnded, waiting, resumed, pruned] = events.map((event) => event.data)
      assert.notProperty(ended, "newer")
      assert.notProperty(ended, "payload")
      assert.deepStrictEqual(
        skippedEnded !== undefined && "page" in skippedEnded && "reason" in skippedEnded.page
          ? skippedEnded.page.reason
          : "",
        "quarantined"
      )
      assert.deepStrictEqual(
        deferredEnded !== undefined && "page" in deferredEnded && "payload" in deferredEnded.page
          ? deferredEnded.page.payload
          : {},
        deferredPage
      )
      assert.deepStrictEqual(waiting !== undefined && "reason" in waiting ? waiting.reason : "", "quota")
      assert.notProperty(resumed, "payload")
      assert.deepStrictEqual(pruned !== undefined && "payload" in pruned ? pruned.payload : {}, {
        type: "crawlPruned",
        sequence: 6,
        pages: 2
      })
      const followed = yield* Effect.promise(async () => {
        const each: Array<unknown> = []
        for await (const event of promised.jobs.events("crawl")) each.push(event.data)
        return each
      })
      // The Promise client hands on each event as the REST API carried it, but for the field it does not know of a kind
      // it knows.
      const wire = answers["GET /v1/jobs/crawl/events"]
      const { newer: __, ...firstRead } = wire !== undefined && "events" in wire && wire.events[0] !== undefined
        ? wire.events[0].data
        : { newer: 0 }
      assert.deepStrictEqual(followed, [
        firstRead,
        ...(wire !== undefined && "events" in wire ? wire.events.slice(1).map(({ data }) => data) : [])
      ])

      // A page found with its URL's fragment, and one skipped for a reason this client knows without the URL it led
      // to, are malformed, not a newer Engine's.
      for (const id of ["crawl-fragment", "crawl-reasonless"]) {
        assert.instanceOf(yield* Effect.flip(client.jobs.pages(id)), UnexpectedResponse, id)
        assert.instanceOf(yield* rejection(() => promised.jobs.pages(id)), UnexpectedResponse, id)
      }
    }).pipe(Effect.scoped))

  it.effect("hands a part's cursor back as it came, one outside today's form among them, through both clients", () =>
    Effect.gen(function*() {
      const [client, promised] = yield* clients(yield* newerEngine)
      const first = yield* client.jobs.pages("opaque")
      assert.strictEqual(first.data.next, opaqueCursor)
      const every = yield* Stream.runCollect(client.jobs.everyPage("opaque"))
      assert.deepStrictEqual(every.map((each) => each.status), ["queued", "cancelled"])
      const promisedFirst = yield* Effect.promise(() => promised.jobs.pages("opaque"))
      assert.strictEqual(promisedFirst.data.next, opaqueCursor)
      const promisedEvery = yield* Effect.promise(async () => {
        const statuses: Array<string> = []
        for await (const each of promised.jobs.everyPage("opaque")) statuses.push(each.status)
        return statuses
      })
      assert.deepStrictEqual(promisedEvery, ["queued", "cancelled"])
    }).pipe(Effect.scoped))

  it.effect("refuses a cursor no URL can carry, or none at all, before sending, and a next no URL can carry back", () =>
    Effect.gen(function*() {
      const [client, promised] = yield* clients(yield* newerEngine)
      requested.length = 0
      // Empty, holding half of a character, or not text, as a program without types can give one.
      for (const reading of [{ cursor: "" }, { cursor: "c\uD800" }, withKey({}, "cursor", 123)]) {
        const refused = yield* Effect.flip(client.jobs.pages("paused", reading))
        assert.strictEqual(refused._tag, "InvalidRequest", JSON.stringify(reading))
        const rejected = yield* rejection(() => promised.jobs.pages("paused", reading))
        assert.strictEqual(rejected instanceof XrioApiError ? rejected.type : "", "invalid_request")
      }
      assert.deepStrictEqual(requested, [])
      const part = yield* Effect.flip(client.jobs.pages("surrogate"))
      assert.instanceOf(part, UnexpectedResponse)
      const every = yield* Effect.flip(Stream.runCollect(client.jobs.everyPage("surrogate")))
      assert.instanceOf(every, UnexpectedResponse)
      assert.instanceOf(yield* rejection(() => promised.jobs.pages("surrogate")), UnexpectedResponse)
    }).pipe(Effect.scoped))

  it.effect("gives no page a read that waited when the signal aborted, or when the loop was left, and gives the end once it has ended", () =>
    Effect.gen(function*() {
      const [, promised] = yield* clients(yield* newerEngine)
      // The signal aborts while the second call of `next` is pending.
      const stopping = new AbortController()
      const pending = yield* Effect.promise(async () => {
        const iterator = promised.jobs.everyPage("paused", { signal: stopping.signal })[Symbol.asyncIterator]()
        await iterator.next()
        const second = iterator.next()
        queueMicrotask(() => stopping.abort(new Error("stopping")))
        return second.then(() => "given", (reason: unknown) => reason)
      })
      assert.strictEqual(pending, stopping.signal.reason)
      // The loop leaves while the second call of `next` is pending, its page already read with the first.
      const left = yield* Effect.promise(async () => {
        const iterator = promised.jobs.everyPage("paused")[Symbol.asyncIterator]()
        await iterator.next()
        const second = iterator.next()
        queueMicrotask(() => void iterator.return?.())
        return second
      })
      assert.deepStrictEqual(left, { done: true, value: undefined })
      // Every page read, to the end, and then the signal aborted: the end stays the end.
      const drained = new AbortController()
      const ends = yield* Effect.promise(async () => {
        const iterator = promised.jobs.everyPage("paused", { signal: drained.signal })[Symbol.asyncIterator]()
        for (let read = await iterator.next(); read.done !== true; read = await iterator.next()) void read
        drained.abort(new Error("after the end"))
        return iterator.next()
      })
      assert.deepStrictEqual(ends, { done: true, value: undefined })
      // A follow that failed, the Engine ending it before the Batch, and then the signal aborted: it has ended.
      const failed = new AbortController()
      const afterFailing = yield* Effect.promise(async () => {
        const iterator = promised.jobs.events("cut", { signal: failed.signal })[Symbol.asyncIterator]()
        const failure = await iterator.next().then(() => undefined, (reason: unknown) => reason)
        failed.abort(new Error("after the failure"))
        return [failure instanceof EngineUnreachable, await iterator.next()]
      })
      assert.deepStrictEqual(afterFailing, [true, { done: true, value: undefined }])
    }).pipe(Effect.scoped))

  it.effect("sends what a Promise call was given as it was called, whatever the caller changes after", () =>
    Effect.gen(function*() {
      const [, promised] = yield* clients(yield* newerEngine)
      requested.length = 0
      followedAfter.length = 0
      const request = { url: "https://example.com/first" }
      const reading = { cursor: "c2" }
      const following = { after: 1 }
      yield* Effect.promise(async () => {
        // The stand-in has no answer for this URL, so it answers with an internal error, which is not what is checked.
        const fetched = promised.fetch(request).catch(() => undefined)
        request.url = "https://example.com/second"
        const part = promised.jobs.pages("paused", reading)
        reading.cursor = "c3"
        const events = promised.jobs.events("paused", following)[Symbol.asyncIterator]()
        following.after = 3
        await Promise.all([fetched, part])
        for (let read = await events.next(); read.done !== true; read = await events.next()) void read
      })
      // The Fetch and the part are asked for at once, so in either order.
      assert.sameMembers(requested, [
        "POST /v1/fetch first",
        "GET /v1/jobs/paused/pages?cursor=c2",
        "GET /v1/jobs/paused/events"
      ])
      assert.deepStrictEqual(followedAfter, ["1"])
      // A getter that keeps what it gave in a field of its own: the options are checked before it runs, so the field
      // it adds is no option the call refuses.
      class Caching {
        get cursor() {
          Object.defineProperty(this, "kept", { value: "c2", enumerable: true })
          return "c2"
        }
      }
      class CachingFollowing {
        get after() {
          Object.defineProperty(this, "kept", { value: 1, enumerable: true })
          return 1
        }
      }
      requested.length = 0
      yield* Effect.promise(async () => {
        await promised.jobs.pages("paused", new Caching())
        for await (const each of promised.jobs.events("paused", new CachingFollowing())) void each
      })
      assert.deepStrictEqual(requested, ["GET /v1/jobs/paused/pages?cursor=c2", "GET /v1/jobs/paused/events"])
    }).pipe(Effect.scoped))

  it.effect("stops a read that waits when the signal aborts, though a listener of the caller's stops the abort event", () =>
    Effect.gen(function*() {
      const [, promised] = yield* clients(yield* newerEngine)
      hungClosed.length = 0
      requested.length = 0
      const reads = [
        ["GET /v1/jobs/hanging/pages", (signal: AbortSignal) => promised.jobs.pages("hanging", { signal })],
        ["GET /v1/jobs/hanging/pages", async (signal: AbortSignal) => {
          for await (const each of promised.jobs.everyPage("hanging", { signal })) void each
        }],
        ["GET /v1/jobs/hanging/events", async (signal: AbortSignal) => {
          for await (const each of promised.jobs.events("hanging", { signal })) void each
        }]
      ] as const
      for (const [name, read] of reads) {
        const controller = new AbortController()
        // Registered first, so that it runs first, and stops the event from reaching any listener after it.
        controller.signal.addEventListener("abort", (event) => event.stopImmediatePropagation())
        const settled = yield* Effect.promise(async () => {
          requested.length = 0
          const reading = read(controller.signal).then(() => "given", (reason: unknown) => reason)
          await eventually(() => requested.includes(name))
          controller.abort(new Error("stopped"))
          return reading
        })
        assert.strictEqual(settled, controller.signal.reason, name)
      }
      yield* Effect.promise(() => eventually(() => hungClosed.length === 3))
    }).pipe(Effect.scoped))

  it.effect("reads the next part only once a pull needs it, a part at a time", () =>
    Effect.gen(function*() {
      const [, promised] = yield* clients(yield* newerEngine)
      // The first part holds two pages and names a second: after the first page, its second page is already held.
      const counts = yield* Effect.promise(async () => {
        begun.length = 0
        const iterator = promised.jobs.everyPage("paused")[Symbol.asyncIterator]()
        await iterator.next()
        // Time enough for a read ahead to begin, had it.
        await new Promise((resolve) => setTimeout(resolve, 100))
        const afterFirst = begun.length
        await iterator.next()
        await new Promise((resolve) => setTimeout(resolve, 100))
        const afterSecond = begun.length
        await iterator.next()
        await iterator.return?.()
        return [afterFirst, afterSecond, begun.length]
      })
      // The second part is begun only by the third pull, which needs it.
      assert.deepStrictEqual(counts, [1, 1, 2])
    }).pipe(Effect.scoped))

  it.effect("stops a read whose own request aborts the signal, leaves the loop or is thrown into as it begins, gives what came first of an abort, a close and a failure, and leaves no listener once a read fails", () =>
    Effect.gen(function*() {
      const [, promised] = yield* clients(yield* newerEngine)
      // A `fetch` that aborts the call's signal as it begins, and then waits for its own signal to abort.
      const reads = [
        (signal: AbortSignal) => promised.jobs.everyPage("paused", { signal }),
        (signal: AbortSignal) => promised.jobs.events("paused", { signal })
      ]
      for (const read of reads) {
        const controller = new AbortController()
        const transport: Array<AbortSignal | undefined> = []
        inFetch = (init) => {
          transport.push(init?.signal ?? undefined)
          controller.abort(new Error("as the request began"))
          return new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)))
        }
        const settled = yield* Effect.promise(() =>
          read(controller.signal)[Symbol.asyncIterator]().next().then(() => "given", (reason: unknown) => reason)
        ).pipe(Effect.ensuring(Effect.sync(() => {
          inFetch = undefined
        })))
        assert.strictEqual(settled, controller.signal.reason)
        assert.deepStrictEqual(transport.map((signal) => signal?.aborted), [true])
      }
      // A `fetch` that aborts the call's signal and throws for it at once: the read gives the signal's reason.
      for (const read of reads) {
        const controller = new AbortController()
        inFetch = () => {
          controller.abort(new Error("then thrown"))
          controller.signal.throwIfAborted()
          return Promise.reject(new Error("unreached"))
        }
        const settled = yield* Effect.promise(() =>
          read(controller.signal)[Symbol.asyncIterator]().next().then(() => "given", (reason: unknown) => reason)
        ).pipe(Effect.ensuring(Effect.sync(() => {
          inFetch = undefined
        })))
        assert.strictEqual(settled, controller.signal.reason)
      }
      // The loop left, or thrown into, from within the request's own `fetch`, which then waits for its own signal to
      // abort, or throws: the read gives the end, `return` gives the end and `throw` rejects with what was thrown, and
      // a `fetch` that waits has its signal aborted.
      for (const read of reads) {
        for (const leave of ["return", "throw"] as const) {
          for (const then of ["waits", "throws"] as const) {
            const transport: Array<AbortSignal | undefined> = []
            const thrown = new Error("thrown into")
            let iterator: AsyncIterator<unknown> | undefined
            let left: Promise<unknown> = Promise.resolve()
            inFetch = (init) => {
              transport.push(init?.signal ?? undefined)
              left = (leave === "return" ? iterator?.return?.() : iterator?.throw?.(thrown)) ?? Promise.resolve()
              if (then === "throws") throw new Error("the request failed")
              return new Promise((_, reject) =>
                init?.signal?.addEventListener("abort", () => reject(init.signal?.reason))
              )
            }
            const [settled, leaving] = yield* Effect.promise(async () => {
              iterator = read(new AbortController().signal)[Symbol.asyncIterator]()
              const reading = await iterator.next().then((result) => result, (reason: unknown) => reason)
              return [reading, await left.then((result) => result, (reason: unknown) => reason)]
            }).pipe(Effect.ensuring(Effect.sync(() => {
              inFetch = undefined
            })))
            const label = `${leave}, then ${then}`
            assert.deepStrictEqual(settled, { done: true, value: undefined }, label)
            assert.deepStrictEqual(leaving, leave === "return" ? { done: true, value: undefined } : thrown, label)
            if (then === "waits") assert.deepStrictEqual(transport.map((signal) => signal?.aborted), [true], label)
          }
        }
      }
      // A read that fails first, its `fetch` throwing at once, and then, a microtask later, before the read settles,
      // the signal aborts or the loop leaves: the read keeps its own failure.
      for (const read of reads) {
        for (const after of ["abort", "return"] as const) {
          const controller = new AbortController()
          let iterator: AsyncIterator<unknown> | undefined
          inFetch = () => {
            queueMicrotask(() => {
              if (after === "abort") controller.abort(new Error("after the failure"))
              else void iterator?.return?.()
            })
            throw new Error("the request failed")
          }
          const settled = yield* Effect.promise(() => {
            iterator = read(controller.signal)[Symbol.asyncIterator]()
            return iterator.next().then(() => "given", (reason: unknown) => reason)
          }).pipe(Effect.ensuring(Effect.sync(() => {
            inFetch = undefined
          })))
          assert.instanceOf(settled, EngineUnreachable, after)
        }
      }
      // Within the request's own `fetch`, the signal aborts and the loop leaves, in either order, and then the `fetch`
      // throws or waits for its own signal: the read gives what came first, the signal's reason or the end.
      for (const read of reads) {
        for (const order of ["abort, then return", "return, then abort"] as const) {
          for (const then of ["throws", "waits"] as const) {
            const controller = new AbortController()
            let iterator: AsyncIterator<unknown> | undefined
            inFetch = (init) => {
              const steps = order === "abort, then return" ? ["abort", "return"] : ["return", "abort"]
              for (const step of steps) {
                if (step === "abort") controller.abort(new Error("first or second"))
                else void iterator?.return?.()
              }
              if (then === "throws") throw new Error("the request failed")
              return new Promise((_, reject) =>
                init?.signal?.addEventListener("abort", () => reject(init.signal?.reason))
              )
            }
            const settled = yield* Effect.promise(() => {
              iterator = read(controller.signal)[Symbol.asyncIterator]()
              return iterator.next().then((result) => result, (reason: unknown) => reason)
            }).pipe(Effect.ensuring(Effect.sync(() => {
              inFetch = undefined
            })))
            // The caller's own reason, by identity, or the end.
            if (order === "abort, then return") {
              assert.strictEqual(settled, controller.signal.reason, `${order}, then ${then}`)
            } else assert.deepStrictEqual(settled, { done: true, value: undefined }, `${order}, then ${then}`)
          }
        }
      }
      // A listener of the caller's on its own signal, which runs before the iterable's, leaves the loop or throws into
      // it as the signal aborts, while a read waits on an answer that never comes: the read gives the signal's reason.
      const hanging = [
        ["GET /v1/jobs/hanging/pages", (signal: AbortSignal) => promised.jobs.everyPage("hanging", { signal })],
        ["GET /v1/jobs/hanging/events", (signal: AbortSignal) => promised.jobs.events("hanging", { signal })]
      ] as const
      hungClosed.length = 0
      for (const [name, read] of hanging) {
        for (const leave of ["return", "throw"] as const) {
          const controller = new AbortController()
          const iterator = read(controller.signal)[Symbol.asyncIterator]()
          controller.signal.addEventListener("abort", () => {
            const left = leave === "return" ? iterator.return?.() : iterator.throw?.(new Error("thrown into"))
            void left?.catch(() => undefined)
          })
          const settled = yield* Effect.promise(async () => {
            requested.length = 0
            const reading = iterator.next().then((result) => result, (reason: unknown) => reason)
            await eventually(() => requested.includes(name))
            controller.abort(new Error("first"))
            return reading
          })
          assert.strictEqual(settled, controller.signal.reason, `${name}, ${leave}`)
        }
      }
      // And the four reads' connections close.
      yield* Effect.promise(() => eventually(() => hungClosed.length === 4))
      // A read that fails, the Engine ending a follow before the Batch, with a signal that lives on: the client's own
      // signal holds no listener of the iterable's after it.
      const made: Array<AbortSignal> = []
      // Kept to be put back as it was, and called with `AbortSignal` as its `this`.
      // oxlint-disable-next-line typescript/unbound-method
      const runtimeAny = AbortSignal.any
      AbortSignal.any = (signals) => {
        const own = runtimeAny.call(AbortSignal, signals)
        made.push(own)
        return own
      }
      const lives = new AbortController()
      const failed = yield* Effect.promise(() =>
        promised.jobs.events("cut", { signal: lives.signal })[Symbol.asyncIterator]().next().then(
          () => "given",
          (reason: unknown) => reason
        )
      ).pipe(Effect.ensuring(Effect.sync(() => {
        AbortSignal.any = runtimeAny
      })))
      assert.instanceOf(failed, EngineUnreachable)
      assert.deepStrictEqual(made.map((own) => getEventListeners(own, "abort").length), [0])
    }).pipe(Effect.scoped))

  it.effect("tells every read asked for before an iterable ended the same cause, and one asked for after the end", () =>
    Effect.gen(function*() {
      const [, promised] = yield* clients(yield* newerEngine)
      const hanging = [
        ["GET /v1/jobs/hanging/pages", (signal: AbortSignal) => promised.jobs.everyPage("hanging", { signal })],
        ["GET /v1/jobs/hanging/events", (signal: AbortSignal) => promised.jobs.events("hanging", { signal })]
      ] as const
      // Three reads asked for, and the signal aborts while the first waits on an answer that never comes.
      hungClosed.length = 0
      for (const [name, read] of hanging) {
        const controller = new AbortController()
        const iterator = read(controller.signal)[Symbol.asyncIterator]()
        const [outcomes, after] = yield* Effect.promise(async () => {
          requested.length = 0
          const reads = [iterator.next(), iterator.next(), iterator.next()].map((reading) =>
            reading.then((result) => result, (reason: unknown) => reason)
          )
          await eventually(() => requested.includes(name))
          controller.abort(new Error("while the first waits"))
          return [await Promise.all(reads), await iterator.next()] as const
        })
        for (const outcome of outcomes) assert.strictEqual(outcome, controller.signal.reason, name)
        assert.deepStrictEqual(after, { done: true, value: undefined }, name)
      }
      // And the two reads' connections close.
      yield* Effect.promise(() => eventually(() => hungClosed.length === 2))
      // Three reads asked for of a Batch the stand-in has no answer for, whose first read fails.
      for (const read of [() => promised.jobs.everyPage("none"), () => promised.jobs.events("none")]) {
        const iterator = read()[Symbol.asyncIterator]()
        const outcomes = yield* Effect.promise(() =>
          Promise.all(
            [iterator.next(), iterator.next(), iterator.next()].map((reading) =>
              reading.then((result) => result, (reason: unknown) => reason)
            )
          )
        )
        assert.instanceOf(outcomes[0], XrioApiError)
        for (const outcome of outcomes) assert.strictEqual(outcome, outcomes[0])
      }
      // A read asked for, and then, before it starts, the signal aborts and the loop leaves: it gives the reason.
      const controller = new AbortController()
      const queued = yield* Effect.promise(() => {
        const iterator = promised.jobs.everyPage("paused", { signal: controller.signal })[Symbol.asyncIterator]()
        const reading = iterator.next().then((result) => result, (reason: unknown) => reason)
        controller.abort(new Error("before the read began"))
        void iterator.return?.()
        return reading
      })
      assert.strictEqual(queued, controller.signal.reason)
    }).pipe(Effect.scoped))

  it.effect("leaves no rejection unhandled, and tells each caller its own cause, when the response's own cleanup fails", () =>
    Effect.gen(function*() {
      const [, promised] = yield* clients(yield* newerEngine)
      const unhandled: Array<unknown> = []
      const onUnhandled = (reason: unknown) => unhandled.push(reason)
      process.on("unhandledRejection", onUnhandled)
      const waiting = sseEvent({ type: "batchWaiting", sequence: 1, reason: "quota" })
      const thrown = new Error("the caller's own")
      const outcomes = yield* Effect.promise(async () => {
        const results: Array<readonly [string, unknown]> = []
        // A read waits on the body as the signal aborts, as the loop leaves, or as it is thrown into.
        for (const close of ["abort", "return", "throw"] as const) {
          const follow = heldFollow([], failingCancel)
          inFetch = follow.answer
          const controller = new AbortController()
          const iterator = promised.jobs.events("paused", { signal: controller.signal })[Symbol.asyncIterator]()
          const reading = iterator.next().then((result) => result, (reason: unknown) => reason)
          await eventually(() => follow.body.read)
          const closing = close === "abort"
            ? Promise.resolve(controller.abort(new Error("while the body is read")))
            : close === "return"
            ? iterator.return?.()
            : iterator.throw?.(thrown)
          const closed = await Promise.resolve(closing).then((result) => result, (reason: unknown) => reason)
          results.push([`${close}: the read`, await reading], [`${close}: the close`, closed], [
            `${close}: cancelled`,
            follow.body.cancelled
          ])
          if (close === "abort") results.push(["abort: the reason", controller.signal.reason])
        }
        // A generator that delegates to a follow that gave one event, thrown into.
        const delegated = heldFollow([waiting], failingCancel)
        inFetch = delegated.answer
        const generator = delegating<unknown>(promised.jobs.events("paused"))
        await generator.next()
        results.push([
          "delegated: thrown",
          await generator.throw(thrown).then(() => "given", (reason: unknown) => reason)
        ], ["delegated: cancelled", delegated.body.cancelled])
        // The signal aborts between two reads, the first having given an event.
        const between = heldFollow([waiting], failingCancel)
        inFetch = between.answer
        const controller = new AbortController()
        const iterator = promised.jobs.events("paused", { signal: controller.signal })[Symbol.asyncIterator]()
        await iterator.next()
        controller.abort(new Error("between two reads"))
        results.push([
          "between: the second read",
          await iterator.next().then(() => "given", (reason: unknown) => reason)
        ])
        results.push(["between: the reason", controller.signal.reason], ["between: cancelled", between.body.cancelled])
        // A follow that gives the Batch's end, and so ends, with its body still open.
        const ended = heldFollow([sseEvent({ type: "batchEnded", sequence: 1, status: "superseded" })], failingCancel)
        inFetch = ended.answer
        const reads = promised.jobs.events("paused")[Symbol.asyncIterator]()
        const last = await reads.next()
        results.push(["ended: the last event", last.done === true ? "the end" : last.value.data.type], [
          "ended: the next read",
          await reads.next().then((result) => result, (reason: unknown) => reason)
        ], ["ended: cancelled", ended.body.cancelled])
        // Time enough for an unhandled rejection to be reported.
        await new Promise((resolve) => setTimeout(resolve, 50))
        return Object.fromEntries(results)
      }).pipe(Effect.ensuring(Effect.sync(() => {
        inFetch = undefined
        process.off("unhandledRejection", onUnhandled)
      })))
      const end = { done: true, value: undefined }
      assert.strictEqual(outcomes["abort: the read"], outcomes["abort: the reason"])
      assert.deepStrictEqual(outcomes["return: the read"], end)
      assert.deepStrictEqual(outcomes["return: the close"], end)
      assert.deepStrictEqual(outcomes["throw: the read"], end)
      assert.strictEqual(outcomes["throw: the close"], thrown)
      for (const close of ["abort", "return", "throw"]) assert.isTrue(outcomes[`${close}: cancelled`], close)
      assert.strictEqual(outcomes["delegated: thrown"], thrown)
      assert.strictEqual(outcomes["between: the second read"], outcomes["between: the reason"])
      assert.strictEqual(outcomes["ended: the last event"], "batchEnded")
      assert.deepStrictEqual(outcomes["ended: the next read"], end)
      for (const kind of ["delegated", "between", "ended"]) assert.isTrue(outcomes[`${kind}: cancelled`], kind)
      assert.deepStrictEqual(unhandled, [])
    }).pipe(Effect.scoped))

  it.effect("keeps a read's own failure when the caller aborts or leaves once it has failed, while the body's cancel is held open", () =>
    Effect.gen(function*() {
      const [, promised] = yield* clients(yield* newerEngine)
      // An event the client cannot read, and a body's cancel held open until it is released, which a cleanup that
      // waited on it would wait on too.
      const malformed = sseEvent({ type: "pageEnded", sequence: 1, position: 0, page: page({ status: 5 }) })
      // And a stream the reader refuses, as one with a retry line, which the Engine never sends.
      const refused = "retry: 1000\n\n"
      const cases = [["abort", malformed], ["return", malformed], ["abort", refused], ["return", refused]] as const
      for (const [later, unread] of cases) {
        const held: { release?: () => void } = {}
        const follow = heldFollow(
          [unread],
          () =>
            new Promise<void>((resolve) => {
              held.release = resolve
            })
        )
        inFetch = follow.answer
        const controller = new AbortController()
        const settled = yield* Effect.promise(async () => {
          const iterator = promised.jobs.events("paused", { signal: controller.signal })[Symbol.asyncIterator]()
          const reading = iterator.next().then(() => "given", (reason: unknown) => reason)
          // The read has failed, and the body's cancel is still held open; the caller acts in a turn of its own.
          await eventually(() => follow.body.cancelled)
          if (later === "abort") controller.abort(new Error("after the failure"))
          else void iterator.return?.()
          held.release?.()
          return reading
        }).pipe(Effect.ensuring(Effect.sync(() => {
          inFetch = undefined
        })))
        assert.instanceOf(settled, UnexpectedResponse, later)
      }
    }).pipe(Effect.scoped))

  it.effect("aborts a follow's request as it closes, though its body's cancel waits for that abort", () =>
    Effect.gen(function*() {
      const [, promised] = yield* clients(yield* newerEngine)
      for (const close of ["abort", "return"] as const) {
        const request: { signal?: AbortSignal | undefined } = {}
        // A cancel that ends only once the request's own signal aborts.
        const follow = heldFollow([], (signal) =>
          new Promise<void>((resolve) => {
            request.signal = signal
            signal?.addEventListener("abort", () => resolve(), { once: true })
          }))
        inFetch = follow.answer
        const controller = new AbortController()
        const outcome = yield* Effect.promise(async () => {
          const iterator = promised.jobs.events("paused", { signal: controller.signal })[Symbol.asyncIterator]()
          const reading = iterator.next().then((result) => result, (reason: unknown) => reason)
          await eventually(() => follow.body.read)
          if (close === "abort") controller.abort(new Error("while the body is read"))
          else void iterator.return?.()
          return reading
        }).pipe(Effect.ensuring(Effect.sync(() => {
          inFetch = undefined
        })))
        if (close === "abort") assert.strictEqual(outcome, controller.signal.reason)
        else assert.deepStrictEqual(outcome, { done: true, value: undefined })
        yield* Effect.promise(() => eventually(() => request.signal?.aborted === true))
        assert.isTrue(follow.body.cancelled, close)
      }
    }).pipe(Effect.scoped))

  it.effect("tells every waiting read a follow's own failure when the caller aborts or leaves in a microtask of its own as the body's cancel begins", () =>
    Effect.gen(function*() {
      const [, promised] = yield* clients(yield* newerEngine)
      const malformed = sseEvent({ type: "pageEnded", sequence: 1, position: 0, page: page({ status: 5 }) })
      const refused = "retry: 1000\n\n"
      const cases = [["abort", malformed], ["return", malformed], ["abort", refused], ["return", refused]] as const
      for (const [later, unread] of cases) {
        // A cancel that only notes it began, and never ends.
        const follow = heldFollow([unread], () => new Promise<void>(() => undefined))
        inFetch = follow.answer
        const controller = new AbortController()
        const settled = yield* Effect.promise(async () => {
          const iterator = promised.jobs.events("paused", { signal: controller.signal })[Symbol.asyncIterator]()
          const act = () => {
            if (later === "abort") controller.abort(new Error("as the cancel began"))
            else void iterator.return?.()
          }
          // The caller's own microtasks, looking for the cancel, act in the first one after it begins; past a
          // bound, its own timer turns.
          // Whether it acted in a microtask, as the case asks, and not past the bound.
          const acting = new Promise<boolean>((resolve) => {
            let left = 100_000
            const look = () => {
              if (follow.body.cancelled) {
                act()
                resolve(left >= 0)
              } else if (left-- > 0) queueMicrotask(look)
              else setTimeout(look, 1)
            }
            queueMicrotask(look)
          })
          const reads = [iterator.next(), iterator.next(), iterator.next()].map((reading) =>
            reading.then(() => "given", (reason: unknown) => reason)
          )
          return [await acting, await Promise.all(reads)] as const
        }).pipe(Effect.ensuring(Effect.sync(() => {
          inFetch = undefined
        })))
        const [inAMicrotask, outcomes] = settled
        assert.isTrue(inAMicrotask, later)
        assert.instanceOf(outcomes[0], UnexpectedResponse, later)
        for (const outcome of outcomes) assert.strictEqual(outcome, outcomes[0], later)
      }
    }).pipe(Effect.scoped))

  it.effect("ends a follow of the Promise client as it gives the Batch's end, its request then closing with no further read, so an abort after reaches no read", () =>
    Effect.gen(function*() {
      const [, promised] = yield* clients(yield* newerEngine)
      const waiting = sseEvent({ type: "batchWaiting", sequence: 1, reason: "quota" })
      const ended = sseEvent({ type: "batchEnded", sequence: 2, status: "superseded" })
      for (const then of ["held", "aborted"] as const) {
        // Both events in one part of the body, which the reader reads at once, and the body then held open.
        const follow = heldFollow([waiting + ended], waitsForTheRequest)
        const request: { signal?: AbortSignal | undefined } = {}
        const noted = {
          answer: (init?: RequestInit) => {
            request.signal = init?.signal ?? undefined
            return follow.answer(init)
          }
        }
        const controller = new AbortController()
        const outcomes = yield* answeredBy(
          noted,
          Effect.promise(async () => {
            const iterator = promised.jobs.events("paused", { signal: controller.signal })[Symbol.asyncIterator]()
            const first = await iterator.next()
            const last = await iterator.next()
            if (then === "held") {
              // No read after the end, and no abort: the follow's request ends all the same, and its body is
              // released.
              await eventually(() => request.signal?.aborted === true && !follow.body.locked())
              return { given: [first, last], openAsAborted: undefined, after: undefined }
            }
            // The caller aborts as soon as it has the Batch's end. The cleanup begun as that end was given has not yet
            // closed the follow's request, which `openAsAborted` checks.
            const openAsAborted = request.signal?.aborted === false
            controller.abort(new Error("after the Batch's end"))
            const after = await iterator.next().then((result) => result, (reason: unknown) => reason)
            await eventually(() => request.signal?.aborted === true && !follow.body.locked())
            return { given: [first, last], openAsAborted, after }
          })
        )
        const types = outcomes.given.map((result) => result.done === true ? "the end" : result.value.data.type)
        assert.deepStrictEqual(types, ["batchWaiting", "batchEnded"], then)
        assert.isTrue(follow.body.cancelled, then)
        if (then === "aborted") {
          assert.isTrue(outcomes.openAsAborted, "the request was still open as the caller aborted")
          assert.deepStrictEqual(outcomes.after, { done: true, value: undefined })
        }
      }
    }).pipe(Effect.scoped))

  it.effect("keeps a follow's failed event's error, though its body's cancel then fails, through both clients", () =>
    Effect.gen(function*() {
      const [client, promised] = yield* clients(yield* newerEngine)
      const unhandled: Array<unknown> = []
      const onUnhandled = (reason: unknown) => unhandled.push(reason)
      process.on("unhandledRejection", onUnhandled)
      // A follow whose Engine reports an error on the stream, with the follow's own request id, and whose body then
      // stays open with a cancel that rejects: the error the event reported is what the caller is told. That a follow
      // that ends on its `batchEnded` keeps it is shown by "releases a follow's body as it ends, fails or is closed".
      const failed = `event: failed\ndata: ${JSON.stringify(onFollow(error("internal")))}\n\n`
      const outcomes = yield* Effect.gen(function*() {
        const promiseFailed = heldFollow([failed], failingCancel)
        const promiseFailure = yield* answeredBy(
          promiseFailed,
          Effect.promise(async () => {
            const iterator = promised.jobs.events("paused")[Symbol.asyncIterator]()
            const first = await iterator.next().then(() => "given", (reason: unknown) => reason)
            return [first, await iterator.next()] as const
          })
        )
        const effectFailed = heldFollow([failed], failingCancel)
        const effectFailure = yield* answeredBy(
          effectFailed,
          Effect.flip(Stream.runCollect(client.jobs.events("paused")))
        )
        // Time enough for an unhandled rejection to be reported.
        yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 50)))
        return {
          promiseFailure,
          effectFailure,
          cancelled: [promiseFailed, effectFailed].map((follow) => follow.body.cancelled)
        }
      }).pipe(Effect.ensuring(Effect.sync(() => {
        process.off("unhandledRejection", onUnhandled)
      })))
      const [promiseRejection, promiseAfter] = outcomes.promiseFailure
      assert.instanceOf(promiseRejection, XrioApiError)
      const rejected = promiseRejection instanceof XrioApiError ? promiseRejection : undefined
      assert.deepStrictEqual([rejected?.type, rejected?.requestId], ["internal", followId])
      assert.deepStrictEqual(promiseAfter, { done: true, value: undefined })
      const { effectFailure } = outcomes
      assert.strictEqual(effectFailure._tag, "Internal")
      assert.strictEqual(effectFailure._tag === "Internal" ? effectFailure.requestId : undefined, followId)
      assert.deepStrictEqual(outcomes.cancelled, [true, true])
      assert.deepStrictEqual(unhandled, [])
    }).pipe(Effect.scoped))

  it.effect("releases a follow's body as it ends, fails or is closed, through both clients, whatever its cancel does", () =>
    Effect.gen(function*() {
      const [client, promised] = yield* clients(yield* newerEngine)
      const ended = sseEvent({ type: "batchEnded", sequence: 1, status: "superseded" })
      const malformed = sseEvent({ type: "pageEnded", sequence: 1, position: 0, page: page({ status: 5 }) })
      const run = <A>(follow: ReturnType<typeof heldFollow>, use: () => Promise<A>) =>
        answeredBy(follow, Effect.promise(use))
      // Through the Promise client: read to its end, failed, aborted and left.
      const read = heldFollow([ended], failingCancel)
      const last = yield* run(read, async () => {
        const events = []
        for await (const event of promised.jobs.events("paused")) events.push(event.data.type)
        return events
      })
      assert.deepStrictEqual(last, ["batchEnded"])
      const failed = heldFollow([malformed], failingCancel)
      const failure = yield* run(
        failed,
        () =>
          promised.jobs.events("paused")[Symbol.asyncIterator]().next().then(
            () => "given",
            (reason: unknown) => reason
          )
      )
      assert.instanceOf(failure, UnexpectedResponse)
      for (const close of ["abort", "return"] as const) {
        const closed = heldFollow([], waitsForTheRequest)
        const controller = new AbortController()
        yield* run(closed, async () => {
          const iterator = promised.jobs.events("paused", { signal: controller.signal })[Symbol.asyncIterator]()
          const reading = iterator.next().catch(() => undefined)
          await eventually(() => closed.body.read)
          if (close === "abort") controller.abort(new Error("while the body is read"))
          else void iterator.return?.()
          await reading
          await eventually(() => !closed.body.locked())
        })
      }
      // Through the Effect client: a follow that ends, whose body's cancel rejects, or waits for the request's signal.
      const effectEnded = heldFollow([ended], failingCancel)
      const effectEvents = yield* answeredBy(effectEnded, Stream.runCollect(client.jobs.events("paused")))
      const effectWaited = heldFollow([ended], waitsForTheRequest)
      const waitedEvents = yield* answeredBy(effectWaited, Stream.runCollect(client.jobs.events("paused")))
      assert.deepStrictEqual([...effectEvents, ...waitedEvents].map((event) => event.data.type), [
        "batchEnded",
        "batchEnded"
      ])
      yield* Effect.promise(() =>
        eventually(() => [read, failed, effectEnded, effectWaited].every((follow) => !follow.body.locked()))
      )
      assert.isTrue(effectEnded.body.cancelled)
      assert.isTrue(effectWaited.body.cancelled)
    }).pipe(Effect.scoped))

  it.effect("closes a read that waits at once when the loop is left, and its connection with it", () =>
    Effect.gen(function*() {
      const [, promised] = yield* clients(yield* newerEngine)
      // A read the stand-in never answers: leaving the loop closes it, and its connection, without waiting for it.
      hungClosed.length = 0
      requested.length = 0
      const reads = [
        ["GET /v1/jobs/hanging/pages", () => promised.jobs.everyPage("hanging")],
        ["GET /v1/jobs/hanging/events", () => promised.jobs.events("hanging")]
      ] as const
      for (const [name, read] of reads) {
        yield* Effect.promise(async () => {
          const iterator = read()[Symbol.asyncIterator]()
          const waiting = iterator.next()
          waiting.catch(() => undefined)
          // Once the stand-in holds the read, which it then leaves unanswered.
          await eventually(() => requested.includes(name))
          await iterator.return?.()
        })
      }
      yield* Effect.promise(() => eventually(() => hungClosed.length === 2))
      assert.sameMembers(hungClosed, ["GET /v1/jobs/hanging/pages", "GET /v1/jobs/hanging/events"])
    }).pipe(Effect.scoped))

  it.effect("refuses an option a call does not take, before anything is sent, through both clients", () =>
    Effect.gen(function*() {
      const [client, promised] = yield* clients(yield* newerEngine)
      requested.length = 0
      // A misspelled `cursor`, which would read the first part again and again, and a misspelled `after`, as a
      // program without types can pass them.
      const misspelled = withKey({}, "cursr", "c2")
      const refused = yield* Effect.flip(client.jobs.pages("paused", misspelled))
      assert.strictEqual(refused._tag, "InvalidRequest")
      assert.include(refused.message, "cursr")
      const aftr = withKey({}, "aftr", 1)
      const events = yield* Effect.flip(Stream.runCollect(client.jobs.events("paused", aftr)))
      assert.strictEqual(events._tag, "InvalidRequest")
      const extra = withKey({}, "cursor", "c2")
      for (
        const call of [
          () => promised.jobs.pages("paused", misspelled),
          async () => {
            for await (const each of promised.jobs.everyPage("paused", extra)) assert.fail(each.status)
          },
          async () => {
            for await (const each of promised.jobs.events("paused", aftr)) assert.fail(each.data.type)
          }
        ]
      ) {
        const rejected = yield* rejection(call)
        assert.instanceOf(rejected, XrioApiError)
        assert.strictEqual(rejected instanceof XrioApiError ? rejected.type : "", "invalid_request")
      }
      assert.deepStrictEqual(requested, [])
    }).pipe(Effect.scoped))

  it.effect("reads an option as it is got, as from a getter, once, and refuses one misspelled so, through both clients", () =>
    Effect.gen(function*() {
      const [client, promised] = yield* clients(yield* newerEngine)
      // Options of a class, whose values its getters give, as the options' types allow.
      class Reading {
        get cursor() {
          return "c2"
        }
      }
      class Following {
        get after() {
          return 2
        }
      }
      requested.length = 0
      followedAfter.length = 0
      const parts = [
        yield* client.jobs.pages("paused", new Reading()),
        yield* Effect.promise(() => promised.jobs.pages("paused", new Reading()))
      ]
      assert.deepStrictEqual(parts.map((part) => part.data.pages.length), [1, 1])
      yield* Stream.runDrain(client.jobs.events("paused", new Following()))
      yield* Effect.promise(async () => {
        for await (const each of promised.jobs.events("paused", new Following())) void each
      })
      assert.deepStrictEqual(requested, [
        "GET /v1/jobs/paused/pages?cursor=c2",
        "GET /v1/jobs/paused/pages?cursor=c2",
        "GET /v1/jobs/paused/events",
        "GET /v1/jobs/paused/events"
      ])
      assert.deepStrictEqual(followedAfter, ["2", "2"])
      // A getter that gives another value each time it is read: the follow sends one, and its failure names that one.
      let position = 1
      class Moving {
        get after() {
          position += 1
          return position
        }
      }
      followedAfter.length = 0
      const effectCut = yield* Effect.flip(Stream.runCollect(client.jobs.events("cut", new Moving())))
      position = 1
      const promisedCut = yield* rejection(async () => {
        for await (const each of promised.jobs.events("cut", new Moving())) void each
      })
      const cut = [effectCut, promisedCut]
      assert.deepStrictEqual(followedAfter, ["2", "2"])
      for (const failure of cut) {
        assert.instanceOf(failure, EngineUnreachable)
        assert.include(failure instanceof EngineUnreachable ? failure.reason : "", "after the event numbered 2:")
      }
      // A misspelled option a getter gives, beside a signal, which TypeScript takes for the Promise client's options.
      class Misspelled {
        signal = new AbortController().signal
        get cursr() {
          return "c2"
        }
      }
      requested.length = 0
      const refused = yield* Effect.flip(
        client.jobs.pages("paused", asIf<{ readonly cursor?: string }>(new Misspelled()))
      )
      assert.strictEqual(refused._tag, "InvalidRequest")
      assert.include(refused.message, "cursr")
      const rejected = yield* rejection(() => promised.jobs.pages("paused", new Misspelled()))
      assert.strictEqual(rejected instanceof XrioApiError ? rejected.type : "", "invalid_request")
      // A misspelled getter of the options' own that is not enumerable.
      const hidden = Object.defineProperty({}, "cursr", { get: () => "c2" })
      const refusedHidden = yield* Effect.flip(client.jobs.pages("paused", hidden))
      assert.include(refusedHidden.message, "cursr")
      const rejectedHidden = yield* rejection(() => promised.jobs.pages("paused", hidden))
      assert.strictEqual(rejectedHidden instanceof XrioApiError ? rejectedHidden.type : "", "invalid_request")
      assert.deepStrictEqual(requested, [])
      // Options made in another realm, whose prototype is that realm's own `Object`'s, and a class that keeps its
      // cursor and moves it on with a method: each is the cursor alone, and is sent.
      class Resume {
        #next = "c2"
        get cursor() {
          return this.#next
        }
        advance(next: string) {
          this.#next = next
        }
      }
      const elsewhere = asIf<{ readonly cursor?: string }>(runInNewContext(`({ cursor: "c2" })`))
      yield* client.jobs.pages("paused", elsewhere)
      yield* Effect.promise(() => promised.jobs.pages("paused", elsewhere))
      yield* client.jobs.pages("paused", new Resume())
      yield* Effect.promise(() => promised.jobs.pages("paused", new Resume()))
      assert.deepStrictEqual(requested, Array.from({ length: 4 }, () => "GET /v1/jobs/paused/pages?cursor=c2"))
    }).pipe(Effect.scoped))

  it.effect("refuses options that are not an object, and an id that is not text, before sending, through both clients", () =>
    Effect.gen(function*() {
      const [client, promised] = yield* clients(yield* newerEngine)
      requested.length = 0
      begun.length = 0
      // As a program without types can pass them.
      for (const options of [asIf<undefined>(null), asIf<undefined>(false)]) {
        const refused = [
          yield* Effect.flip(client.jobs.pages("paused", options)),
          yield* Effect.flip(Stream.runCollect(client.jobs.events("paused", options)))
        ]
        assert.deepStrictEqual(refused.map((each) => each._tag), ["InvalidRequest", "InvalidRequest"])
        for (
          const call of [
            () => promised.jobs.pages("paused", options),
            async () => {
              for await (const each of promised.jobs.events("paused", options)) void each
            },
            async () => {
              for await (const each of promised.jobs.everyPage("paused", options)) void each
            }
          ]
        ) {
          const rejected = yield* rejection(call)
          assert.strictEqual(rejected instanceof XrioApiError ? rejected.type : "", "invalid_request", String(options))
        }
      }
      const notText = asIf<string>(123)
      const refusedIds = [
        yield* Effect.flip(client.jobs.get(notText)),
        yield* Effect.flip(client.jobs.pages(notText)),
        yield* Effect.flip(Stream.runCollect(client.jobs.events(notText))),
        // An empty id, which leaves its path no segment for it.
        yield* Effect.flip(client.jobs.pages(""))
      ]
      assert.deepStrictEqual(refusedIds.map((each) => each._tag), [
        "InvalidRequest",
        "InvalidRequest",
        "InvalidRequest",
        "InvalidRequest"
      ])
      // Every call of the Promise client, given options that are not an object, a signal that is not an `AbortSignal`,
      // or an option it does not take.
      for (
        const options of [
          asIf<undefined>(null),
          { signal: asIf<AbortSignal>(true) },
          { signal: asIf<AbortSignal>("x") },
          // Of `AbortSignal`'s prototype, but not one the runtime made.
          { signal: asIf<AbortSignal>(Object.create(AbortSignal.prototype)) },
          // A misspelled signal, which would leave the call unstoppable.
          withKey({}, "signl", new AbortController().signal)
        ]
      ) {
        for (
          const call of [
            () => promised.health(options),
            () => promised.fetch({ url: "https://example.com/" }, options),
            () => promised.jobs.get("paused", options),
            () => promised.jobs.cancel("paused", options),
            () => promised.playbooks.show("example.com", options),
            () => promised.playbooks.reset("example.com", options),
            () => promised.jobs.pages("paused", options),
            async () => {
              for await (const each of promised.jobs.everyPage("paused", options)) void each
            },
            async () => {
              for await (const each of promised.jobs.events("paused", options)) void each
            }
          ]
        ) {
          const rejected = yield* rejection(call)
          assert.strictEqual(rejected instanceof XrioApiError ? rejected.type : "", "invalid_request", String(call))
        }
      }
      for (
        const call of [
          () => promised.jobs.get(notText),
          () => promised.jobs.pages(notText),
          () => promised.jobs.pages(""),
          async () => {
            for await (const each of promised.jobs.events(notText)) void each
          }
        ]
      ) {
        const rejected = yield* rejection(call)
        assert.strictEqual(rejected instanceof XrioApiError ? rejected.type : "", "invalid_request")
      }
      assert.deepStrictEqual([requested, begun], [[], []])
    }).pipe(Effect.scoped))

  it.effect("rejects with what a generator that delegates to an iterable is thrown, and closes it", () =>
    Effect.gen(function*() {
      const [, promised] = yield* clients(yield* newerEngine)
      const reads = [() => promised.jobs.events("paused"), () => promised.jobs.everyPage("paused")]
      for (const read of reads) {
        const thrown = yield* Effect.promise(async () => {
          // The iterator delegated to, kept, to read once the generator is thrown into: only a closed one ends.
          const inner = read()[Symbol.asyncIterator]()
          const generator = delegating<unknown>({ [Symbol.asyncIterator]: () => inner })
          await generator.next()
          const reason = new Error("the caller's own")
          const settled = await generator.throw(reason).then(() => "given", (failure: unknown) => failure)
          return [settled === reason, await inner.next()]
        })
        assert.deepStrictEqual(thrown, [true, { done: true, value: undefined }])
      }
    }).pipe(Effect.scoped))

  it.effect("fails a part whose page holds a known error that lacks what its kind holds, beside an unknown Mode", () =>
    Effect.gen(function*() {
      const [client, promised] = yield* clients(yield* newerEngine)
      const failed = yield* Effect.flip(client.jobs.pages("malformed"))
      assert.instanceOf(failed, UnexpectedResponse)
      assert.include(failed.message, "pages[0]: its navigation_failed error does not decode")
      const rejected = yield* rejection(() => promised.jobs.pages("malformed"))
      assert.instanceOf(rejected, UnexpectedResponse)
    }).pipe(Effect.scoped))

  it.effect("gives every page in order to calls of next that overlap, and stops when the loop is left", () =>
    Effect.gen(function*() {
      const [, promised] = yield* clients(yield* newerEngine)
      const overlapping = yield* Effect.promise(async () => {
        const iterator = promised.jobs.everyPage("paused")[Symbol.asyncIterator]()
        const [first, second] = await Promise.all([iterator.next(), iterator.next()])
        const third = await iterator.next()
        const end = await iterator.next()
        return [first, second, third, end].map((step) => step.done === true ? "done" : step.value.status)
      })
      assert.deepStrictEqual(overlapping, ["queued", "failed", "skipped", "done"])
      // A loop left after the first page reads no part after the first.
      requested.length = 0
      yield* Effect.promise(async () => {
        for await (const each of promised.jobs.everyPage("paused")) {
          assert.strictEqual(each.status, "queued")
          break
        }
      })
      assert.deepStrictEqual(requested, ["GET /v1/jobs/paused/pages"])
    }).pipe(Effect.scoped))

  it.effect("starts nothing for a signal that has aborted, or that a request's toJSON or an option's getter aborts, gives no page after it aborts, and keeps a call's own failure when its signal aborts after the call ended", () =>
    Effect.gen(function*() {
      const [, promised] = yield* clients(yield* newerEngine)
      requested.length = 0
      begun.length = 0
      const stopped = new AbortController()
      stopped.abort(new Error("stopped"))
      const part = yield* rejection(() => promised.jobs.pages("paused", { signal: stopped.signal }))
      assert.strictEqual(part, stopped.signal.reason)
      const every = yield* rejection(async () => {
        for await (const each of promised.jobs.everyPage("paused", { signal: stopped.signal })) {
          assert.fail(each.status)
        }
      })
      assert.strictEqual(every, stopped.signal.reason)
      // Aborted by the getter that gives an option, as the call reads it, before anything starts: nothing begins.
      const reading = new AbortController()
      class AbortingReading {
        signal = reading.signal
        get cursor() {
          reading.abort(new Error("while reading"))
          return "c2"
        }
      }
      const following = new AbortController()
      class AbortingFollowing {
        signal = following.signal
        get after() {
          following.abort(new Error("while following"))
          return 2
        }
      }
      assert.strictEqual(
        yield* rejection(() => promised.jobs.pages("paused", new AbortingReading())),
        reading.signal.reason
      )
      const followed = yield* rejection(async () => {
        for await (const each of promised.jobs.events("paused", new AbortingFollowing())) void each
      })
      assert.strictEqual(followed, following.signal.reason)
      // Aborted by the request's own `toJSON`, as the call writes it: nothing begins.
      const writing = new AbortController()
      class AbortingRequest {
        toJSON() {
          writing.abort(new Error("while writing"))
          return { url: "https://example.com/" }
        }
      }
      const written = yield* rejection(() =>
        promised.fetch(asIf<{ readonly url: string }>(new AbortingRequest()), { signal: writing.signal })
      )
      assert.strictEqual(written, writing.signal.reason)
      // A `toJSON` that aborts the signal and then throws for it: the call rejects with the signal's reason, not as a
      // request that cannot be written.
      const throwing = new AbortController()
      class ThrowingRequest {
        toJSON() {
          throwing.abort(new Error("while writing, then thrown"))
          throwing.signal.throwIfAborted()
          return { url: "https://example.com/" }
        }
      }
      const thrown = yield* rejection(() =>
        promised.fetch(asIf<{ readonly url: string }>(new ThrowingRequest()), { signal: throwing.signal })
      )
      assert.strictEqual(thrown, throwing.signal.reason)
      // A call that failed as it was made, its options or request refused, and whose signal aborted only after: the
      // call's own failure stands.
      for (
        const call of [
          (signal: AbortSignal) => promised.jobs.pages("paused", { cursor: "", signal }),
          (signal: AbortSignal) => promised.fetch(asIf<{ readonly url: string }>({ url: 123 }), { signal })
        ]
      ) {
        const later = new AbortController()
        const settled = yield* Effect.promise(() => {
          const made = call(later.signal).then(() => undefined, (reason: unknown) => reason)
          later.abort(new Error("after the call failed"))
          return made
        })
        assert.strictEqual(settled instanceof XrioApiError ? settled.type : "", "invalid_request", String(call))
      }
      // A getter that aborts the signal and puts another in its place, as the call reads the option: the signal was
      // taken before the option was read, so the one it aborted stops the call.
      let replaced = new AbortController()
      const replacedFirst = replaced.signal
      class Replacing {
        get signal() {
          return replaced.signal
        }
        get cursor() {
          replaced.abort(new Error("then replaced"))
          replaced = new AbortController()
          return "c2"
        }
      }
      assert.strictEqual(yield* rejection(() => promised.jobs.pages("paused", new Replacing())), replacedFirst.reason)
      assert.deepStrictEqual([requested, begun], [[], []])
      // Aborted between two pages of one part: the second, already read, is not given.
      const between = new AbortController()
      const steps = yield* Effect.promise(async () => {
        const iterator = promised.jobs.everyPage("paused", { signal: between.signal })[Symbol.asyncIterator]()
        const first = await iterator.next()
        between.abort(new Error("between"))
        const second = await iterator.next().then(() => "given", (reason: unknown) => reason)
        return [first.done === true ? "done" : first.value.status, second]
      })
      assert.deepStrictEqual(steps, ["queued", between.signal.reason])
      // The counter is in the client's way: the second half's first read began its request.
      assert.isNotEmpty(begun)
    }).pipe(Effect.scoped))

  it.effect("gives a page's event past the server-sent events decoder's own bound of 10 MiB, given in slices as the Engine writes it, through both clients", () =>
    Effect.gen(function*() {
      const [client, promised] = yield* clients(yield* newerEngine)
      // A page whose Markdown alone passes 10 MiB, which the contract lets a page's result hold, as a large page's may.
      const markdown = "x".repeat(11 * 2 ** 20)
      const ended = page({ status: "succeeded", data: { url: "https://example.com/", markdown }, meta: meta() })
      const stream = sseEvent({ type: "pageEnded", sequence: 1, position: 0, page: ended }) +
        sseEvent({ type: "batchEnded", sequence: 2, status: "completed" })
      const [effect, promise] = yield* answeredBy(
        { answer: inSlices(stream) },
        Effect.all([
          Stream.runCollect(client.jobs.events("large")),
          Effect.promise(async () => {
            const followed: Array<unknown> = []
            for await (const event of promised.jobs.events("large")) followed.push(event.data)
            return followed
          })
        ])
      )
      assert.deepStrictEqual(effect.map((event) => event.data.type), ["pageEnded", "batchEnded"])
      assert.include(JSON.stringify(effect[0]?.data), markdown)
      assert.deepStrictEqual(promise, [
        { type: "pageEnded", sequence: 1, position: 0, page: ended },
        { type: "batchEnded", sequence: 2, status: "completed" }
      ])
    }).pipe(Effect.scoped))

  it.effect("hands on an event of a kind it does not know with its payload, and goes on to the Batch's end", () =>
    Effect.gen(function*() {
      const [client, promised] = yield* clients(yield* newerEngine)
      const events = yield* Stream.runCollect(client.jobs.events("paused"))
      assert.deepStrictEqual(events.map((event) => event.data.type), [
        "pageEnded",
        "pageRetried",
        "batchWaiting",
        "batchEnded"
      ])
      const other = events[1]?.data
      assert.deepStrictEqual(other !== undefined && "payload" in other ? other.payload : {}, {
        type: "pageRetried",
        sequence: 2,
        position: 0,
        attempt: 2
      })
      const first = events[0]?.data
      const skipped = first !== undefined && "page" in first ? first.page : undefined
      assert.strictEqual(skipped !== undefined && "payload" in skipped ? skipped.payload["reason"] : "", "duplicate")
      const ended = events[3]?.data
      assert.strictEqual(ended !== undefined && "status" in ended ? ended.status : "", "superseded")
      const followed: Array<unknown> = []
      yield* Effect.promise(async () => {
        for await (const event of promised.jobs.events("paused")) followed.push(event.data)
      })
      // The Promise client hands on each event as the REST API carried it, an unknown kind's and page's included.
      const wire = answers["GET /v1/jobs/paused/events"]
      assert.deepStrictEqual(
        followed,
        wire !== undefined && "events" in wire ? wire.events.map(({ data }) => data) : []
      )
      // As does the reading's own schema, which a program may read the wire's event with.
      const read = Schema.decodeUnknownSync(ReadJobEventResponse)({
        data: { type: "pageRetried", sequence: 2, position: 0, attempt: 2 },
        meta: { requestId: "r2" }
      })
      assert.deepStrictEqual("payload" in read.data ? read.data.payload["attempt"] : undefined, 2)
    }).pipe(Effect.scoped))

  it.effect("fails with an error it does not know as a general one, with what the wire gives", () =>
    Effect.gen(function*() {
      const [client, promised] = yield* clients(yield* newerEngine)
      for (const [path, { body, status }] of Object.entries(unknownErrors)) {
        // The whole report, as the wire gave it: the error's fields, the answer's status, and the `meta` beside it.
        const report = { ...body.error, status, ..."meta" in body ? { meta: body.meta } : {} }
        const failure = yield* Effect.flip(client.fetch({ url: `https://example.com/${path}` }))
        assert.instanceOf(failure, UnknownError, path)
        if (failure instanceof UnknownError) assert.deepStrictEqual(reportIn(failure), report, path)
        const rejected = yield* rejection(() => promised.fetch({ url: `https://example.com/${path}` }))
        assert.instanceOf(rejected, XrioApiError, path)
        if (rejected instanceof XrioApiError) assert.deepStrictEqual(reportIn(rejected), report, path)
      }
    }).pipe(Effect.scoped))

  it.effect("reads an older Engine's cost that counts language model tokens, and its extraction_failed as an error it does not know", () =>
    Effect.gen(function*() {
      const [client, promised] = yield* clients(yield* newerEngine)
      const read = yield* client.fetch({ url: "https://example.com/older-cost" })
      assert.deepStrictEqual(read.meta.cost, { bytes: 100, browserMs: 0 })
      const promisedRead = yield* Effect.promise(() => promised.fetch({ url: "https://example.com/older-cost" }))
      assert.deepStrictEqual(promisedRead.meta.cost, { bytes: 100, browserMs: 0 })

      const report = { ...error("extraction_failed").error, status: 502 }
      const failure = yield* Effect.flip(client.fetch({ url: "https://example.com/older-error" }))
      assert.instanceOf(failure, UnknownError)
      if (failure instanceof UnknownError) assert.deepStrictEqual(reportIn(failure), report)
      const rejected = yield* rejection(() => promised.fetch({ url: "https://example.com/older-error" }))
      assert.instanceOf(rejected, XrioApiError)
      if (rejected instanceof XrioApiError) assert.deepStrictEqual(reportIn(rejected), report)
    }).pipe(Effect.scoped))

  it.effect("fails a stream with the error its failed event reports, at the stream's own status", () =>
    Effect.gen(function*() {
      const [client, promised] = yield* clients(yield* newerEngine)
      const seen: Array<string> = []
      const known = yield* Effect.flip(
        Stream.runForEach(client.jobs.events("failing"), (event) => Effect.sync(() => seen.push(event.meta.requestId)))
      )
      assert.strictEqual(known._tag, "Internal")
      // With the id the Engine gave the follow, the one its events carried.
      assert.deepStrictEqual(seen, [followId])
      assert.strictEqual(known._tag === "Internal" ? known.requestId : "", seen[0])
      const unknown = yield* Effect.flip(Stream.runCollect(client.jobs.events("failing-unknown")))
      assert.instanceOf(unknown, UnknownError)
      if (unknown instanceof UnknownError) {
        assert.deepStrictEqual(reportIn(unknown), {
          ...onFollow(error("quota_exceeded", { quota: 10 })).error,
          status: 200
        })
      }
      for (const [id, type] of [["failing", "internal"], ["failing-unknown", "quota_exceeded"]] as const) {
        const followed: Array<string> = []
        const ids: Array<string> = []
        const rejected = yield* Effect.promise(async () => {
          try {
            for await (const event of promised.jobs.events(id)) {
              followed.push(event.data.type)
              ids.push(event.meta.requestId)
            }
          } catch (failure) {
            return failure
          }
          throw new Error("Expected the loop to throw")
        })
        assert.deepStrictEqual(followed, ["batchWaiting"], id)
        assert.instanceOf(rejected, XrioApiError, id)
        assert.deepStrictEqual(
          rejected instanceof XrioApiError ? [rejected.type, rejected.status, rejected.requestId] : [],
          [type, 200, ids[0]],
          id
        )
        assert.deepStrictEqual(ids, [followId], id)
      }
    }).pipe(Effect.scoped))

  it.effect("still fails on a known value that is malformed, naming it, and never takes it for an unknown one", () =>
    Effect.gen(function*() {
      const [client] = yield* clients(yield* newerEngine)
      const malformed = yield* Effect.flip(client.fetch({ url: "https://example.com/malformed" }))
      assert.instanceOf(malformed, UnexpectedResponse)
      assert.include(malformed.message, "verdict")
      const broken = yield* Effect.flip(Stream.runCollect(client.jobs.events("broken")))
      assert.instanceOf(broken, UnexpectedResponse)
      assert.include(broken.message, "its pageEnded numbered 1 does not decode")
      // A page's status that is not text is malformed, not unknown; so is a known value where the contract does not
      // take it: a Batch that ends `running`, or a `queued` page among a Batch's ended ones.
      for (const id of ["badpage", "running", "queued"]) {
        const failed = yield* Effect.flip(Stream.runCollect(client.jobs.events(id)))
        assert.instanceOf(failed, UnexpectedResponse, id)
      }
    }).pipe(Effect.scoped))

  it.effect("fails on a known value where the contract does not take it, through both clients, naming what is wrong", () =>
    Effect.gen(function*() {
      const [client, promised] = yield* clients(yield* newerEngine)
      for (
        const [path, named] of [
          ["auto-mode", "mode"],
          ["auto-mode-error", "mode"],
          ["ok-block", "verdict"],
          ["misplaced-meta", "Expected no meta beside a forbidden_target error"],
          ["misplaced-pages", "Expected no meta beside a forbidden_target error"]
        ] as const
      ) {
        const url = `https://example.com/${path}`
        const failed = yield* Effect.flip(
          path === "misplaced-pages"
            ? Effect.asVoid(client.fetchUrls({ urls: [url] }))
            : Effect.asVoid(client.fetch({ url }))
        )
        assert.instanceOf(failed, UnexpectedResponse, path)
        assert.include(failed.message, named, path)
        const rejected = yield* rejection(() =>
          path === "misplaced-pages" ? promised.fetchUrls({ urls: [url] }) : promised.fetch({ url })
        )
        assert.instanceOf(rejected, UnexpectedResponse, path)
      }
      // A Playbook pinned to `auto`.
      const autoPinned = yield* Effect.flip(client.playbooks.show("example.net"))
      assert.instanceOf(autoPinned, UnexpectedResponse)
      assert.include(autoPinned.message, "pinnedMode")
      assert.instanceOf(yield* rejection(() => promised.playbooks.show("example.net")), UnexpectedResponse)
    }).pipe(Effect.scoped))
})
