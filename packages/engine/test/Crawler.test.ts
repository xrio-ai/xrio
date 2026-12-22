// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import { assert, describe, it } from "@effect/vitest"
import { Context, Deferred, Effect, Layer, Option, Schema, Stream, Tracer } from "effect"
import { TestClock } from "effect/testing"
import {
  BatchRequest,
  Blocked,
  type Crawl,
  type CrawlEvent,
  CrawlPage,
  CrawlRequest,
  FetchRequest,
  type FetchResponse,
  HttpUrl,
  type Internal,
  InvalidRequest,
  type JobId,
  maxBatchPageResultBytes,
  NavigationFailed,
  type NotFound
} from "xrio-contract"
import * as Batcher from "../src/Batcher.ts"
import * as Crawler from "../src/Crawler.ts"
import {
  type FetchedFile,
  type FetchError,
  type FileNotRead,
  type FileOptions,
  invalidRedirect,
  type PageRedirectOptions,
  unsafeRedirect
} from "../src/Fetcher.ts"
import * as Guard from "../src/Guard.ts"
import * as JobPages from "../src/JobPages.ts"
import * as JobQueue from "../src/JobQueue.ts"
import * as RobotsTxts from "../src/RobotsTxts.ts"
import * as Storage from "../src/Storage.ts"
import * as WebhookOutbox from "../src/WebhookOutbox.ts"
import { crawlWebhooks } from "./CrawlWebhooks.ts"
import { macosOnLinux } from "./OsRefusals.ts"
import { floorFor, setRoom } from "./SmallDisk.ts"

// A Crawl over a stand-in for the Fetcher, which answers from a Site written
// out in each test, as the Fetcher answers: a page with its links, a redirect
// that its judge refuses or lets through, a file, or an error; on a real job
// queue in memory.

/** How the stand-in answers a URL. */
type Answer =
  /** A page, with the URLs it links to, its Markdown `length` characters long if given. */
  | { readonly links: ReadonlyArray<string>; readonly length?: number }
  /** A page that goes to `goes` by itself, as by script, unjudged, which answers there. */
  | { readonly goes: string }
  /** A redirect to `to`. */
  | { readonly to: string }
  /** A file, with its status and body. */
  | { readonly status: number; readonly body: string }
  /** A Fetch that fails with `error`. */
  | { readonly error: FetchError }
  /**
   * A page that answers once `waits` is done, doing `started` as it starts
   * and `interrupted` if it is interrupted first.
   */
  | {
    readonly waits: Deferred.Deferred<void>
    readonly started: Deferred.Deferred<void>
    readonly interrupted: Deferred.Deferred<void>
    readonly links: ReadonlyArray<string>
  }
  /** A page the Verdict reads as a challenge, its page given with the error. */
  | { readonly blocks: ReadonlyArray<string> }
  /**
   * A result from the cache, kept by a Fetch that ended at `cachedAt`, with
   * the URLs it links to, for a Fetch that takes one; `live` for one that
   * takes none (`maxAgeMs` 0).
   */
  | { readonly cachedAt: string; readonly links: ReadonlyArray<string>; readonly live: Answer }
  /** A Fetch that dies, as with a defect, which the queue gives up on. */
  | { readonly dies: string }
  /** A file whose read is never answered. */
  | { readonly hangs: true }

/** A page's Fetch, as the Fetcher answers one, at `url`, its links `links`. */
const answered = (
  url: string,
  links: ReadonlyArray<string>,
  request: FetchRequest,
  length?: number
): FetchResponse => ({
  data: {
    url,
    markdown: length === undefined ? `# ${url}` : "x".repeat(length),
    ...(request.formats.includes("links") ? { links } : {})
  },
  meta: {
    requestId: "page",
    status: 200,
    verdict: "ok",
    mode: "headless",
    session: { id: "session", os: "windows" },
    cached: false,
    attempts: 1,
    timingsMs: { total: 100 },
    cost: { bytes: 1_000, browserMs: 10 }
  }
})

/** The `meta` a page's Fetch that a refused redirect ended carries, as the Fetcher gives it with the refusal. */
const refusedPageMeta = {
  mode: "headless",
  session: { id: "session", os: "windows" },
  attempts: 1,
  timingsMs: { total: 50 },
  cost: { bytes: 400, browserMs: 4 }
} as const

/**
 * A page's Fetch that a redirect not followed for where it leads ends with
 * `reason`, as the Fetcher ends one before any judge, with how it ran until
 * then.
 */
const notFollowed = (reason: string): Answer => ({
  error: new NavigationFailed({
    message: "The page redirected where it is not followed",
    reason,
    meta: refusedPageMeta
  })
})

/**
 * A stand-in for the Fetcher over `site`: each URL's answer, and 404 for any
 * other. It records each URL a page's Fetch or a file's read asks for, a
 * redirect's target only once its judge lets it through, as the Fetcher sends
 * the request then, and the requests and options each page's Fetch was
 * given. A page's Fetch that a refused redirect ends fails with the judge's
 * refusal made again with `refusedPageMeta`, as the Fetcher's does.
 */
const standIn = (site: Readonly<Record<string, Answer>>) => {
  const pagesAsked: Array<string> = []
  const filesAsked: Array<string> = []
  const fetches: Array<{ readonly request: FetchRequest; readonly urlHoldsCallerText: boolean }> = []
  const fetcher: Crawler.CrawlFetcher = {
    fetchUnlessHeld: <E = never>(
      request: FetchRequest,
      options: PageRedirectOptions<E> & { readonly urlHoldsCallerText?: boolean }
    ) =>
      Effect.gen(function*() {
        fetches.push({ request, urlHoldsCallerText: options.urlHoldsCallerText === true })
        let url: string = request.url
        for (;;) {
          pagesAsked.push(url)
          const kept = site[url]
          const answer = kept !== undefined && "cachedAt" in kept && request.maxAgeMs === 0 ? kept.live : kept
          if (answer === undefined || "status" in answer) return answered(url, [], request)
          if ("error" in answer) return yield* answer.error
          if ("waits" in answer) {
            yield* Deferred.succeed(answer.started, undefined)
            yield* Deferred.await(answer.waits).pipe(
              Effect.onInterrupt(() => Deferred.succeed(answer.interrupted, undefined))
            )
            return answered(url, answer.links, request)
          }
          if ("blocks" in answer) {
            const { data } = answered(url, answer.blocks, request)
            return yield* new Blocked({
              message: "The page is a challenge",
              verdict: "challenge",
              status: 403,
              attempts: 1,
              ...(request.blockedPage ? { page: data } : {}),
              meta: refusedPageMeta
            })
          }
          if ("dies" in answer) return yield* Effect.die(new Error(answer.dies))
          if ("hangs" in answer) return yield* Effect.never
          if ("cachedAt" in answer) {
            const result = answered(answer.cachedAt, answer.links, request)
            return { ...result, meta: { ...result.meta, cached: true, ageMs: 1_000 } }
          }
          if ("links" in answer) return answered(url, answer.links, request, answer.length)
          const next = new URL("goes" in answer ? answer.goes : answer.to, url).href
          if ("to" in answer && options.judgeRedirect !== undefined) {
            yield* options.judgeRedirect(HttpUrl.make(next), url).pipe(
              Effect.mapError((refusal) => refusal.withMeta(refusedPageMeta))
            )
          }
          url = next
        }
      }),
    fetchFile: <E = never>(url: HttpUrl, options: FileOptions): Effect.Effect<FetchedFile, FileNotRead | E> =>
      Effect.suspend(() => {
        filesAsked.push(url)
        const answer = site[url]
        if (answer !== undefined && "hangs" in answer) return Effect.never
        options.countCost?.({ bytes: 100, browserMs: 1 })
        return Effect.succeed(
          answer !== undefined && "status" in answer
            ? { url, status: answer.status, body: new TextEncoder().encode(answer.body), whole: true }
            : { url, status: 404, body: new Uint8Array(0), whole: true }
        )
      })
  }
  return { fetcher, pagesAsked, filesAsked, fetches }
}

/**
 * A Crawler on a job queue in memory whose handler fetches through
 * `fetcher`, `concurrency` pages at once, its jobs keeping `maxStoredBytes`
 * at most if given, its Guard opening the hosts `allow` names, on
 * `storage` if given, else on a database of its own, keeping `floor` free if
 * given.
 */
const crawlerWith = (
  fetcher: Crawler.CrawlFetcher,
  options: {
    readonly concurrency?: number
    readonly maxStoredBytes?: number
    readonly allow?: ReadonlyArray<string>
    readonly storage?: Storage.Storage["Service"]
    readonly floor?: Storage.Floor
  } = {}
) =>
  Effect.gen(function*() {
    const guard = yield* Guard.make({ allow: options.allow ?? [] })
    const robotsTxts = yield* RobotsTxts.make(fetcher)
    const handler = Crawler.makeHandler(fetcher, guard, robotsTxts, { maxSiteWaitMs: 0 })
    return yield* Crawler.layer.pipe(
      Layer.provide(crawlWebhooks),
      Layer.provide(JobQueue.layer({
        handlers: [handler],
        concurrency: options.concurrency ?? 1,
        ...(options.maxStoredBytes === undefined ? {} : { maxStoredBytes: options.maxStoredBytes }),
        ...(options.floor === undefined ? {} : { floor: options.floor })
      })),
      Layer.provide(
        options.storage === undefined ? Storage.layerMemory : Layer.succeed(Storage.Storage, options.storage)
      ),
      Layer.build,
      Effect.map(Context.get(Crawler.Crawler))
    )
  })

const origin = "https://example.com"
const at = (path: string) => `${origin}${path}`
const robots = (text: string): Answer => ({ status: 200, body: text })

/** A Crawl of `fields`, from the site's `/` unless they name a URL. */
const crawlOf = (fields: Partial<ConstructorParameters<typeof CrawlRequest>[0]> = {}) =>
  Schema.decodeUnknownSync(CrawlRequest)({ url: at("/"), ...fields })

/** Every page of a Crawl, read part by part. */
const allPages = (crawler: Crawler.Crawler["Service"], crawl: JobId) =>
  Effect.gen(function*() {
    const pages: Array<CrawlPage> = []
    let part = yield* crawler.pages(crawl)
    pages.push(...part.pages)
    while (part.next !== undefined) {
      part = yield* crawler.pages(crawl, { cursor: part.next })
      pages.push(...part.pages)
    }
    return pages
  })

/** How a submit of `request` was refused: its error's tag and message. */
const submitRefused = (crawler: Crawler.Crawler["Service"], request: CrawlRequest) =>
  Effect.map(Effect.flip(crawler.submit(request)), (error) => [error._tag, error.message])

/** Runs a Crawl of `request` to its end: its events, then its pages and its summary. */
const crawled = (crawler: Crawler.Crawler["Service"], request: CrawlRequest) =>
  Effect.gen(function*() {
    const crawl = yield* crawler.submit(request)
    const events = yield* Stream.runCollect(crawler.events(crawl))
    return { crawl, events, pages: yield* allPages(crawler, crawl), summary: yield* crawler.get(crawl) }
  })

/** What a part's answer writes for `page`, as JSON. */
const answerBytesOf = (page: CrawlPage) =>
  Buffer.byteLength(JSON.stringify(Schema.encodeSync(Schema.toCodecJson(CrawlPage))(page)))

/** Each page as its URL, depth and status, and its reason when skipped. */
const brief = (pages: ReadonlyArray<CrawlPage>) =>
  pages.map((page) => [page.url, page.depth, page.status === "skipped" ? `skipped ${page.reason}` : page.status])

/** Each page as its URL, with its reason and where it led when skipped, else its status. */
const skippedAs = (pages: ReadonlyArray<CrawlPage>): Array<unknown> =>
  pages.map((page) => [page.url, page.status === "skipped" ? [page.reason, page.redirectedTo] : page.status])

describe("Crawler", () => {
  it.effect("fetches the start page, then each page its links lead to that the rules take, each once, at its depth", () =>
    Effect.gen(function*() {
      const { fetcher, pagesAsked } = standIn({
        [at("/robots.txt")]: robots("User-agent: *\nDisallow: /private\n"),
        [at("/")]: { links: [at("/a"), at("/b#top"), at("/private/x"), "https://other.example/"] },
        [at("/a")]: { links: [at("/"), at("/b"), at("/c")] },
        [at("/b")]: { links: [at("/a"), at("/d")] },
        [at("/c")]: { links: [at("/deep")] }
      })
      const crawler = yield* crawlerWith(fetcher)
      const { crawl, events, pages, summary } = yield* crawled(
        crawler,
        crawlOf({ maxDepth: 2, formats: ["markdown"] })
      )
      assert.deepStrictEqual(brief(pages), [
        [at("/"), 0, "succeeded"],
        [at("/a"), 1, "succeeded"],
        [at("/b"), 1, "succeeded"],
        [at("/c"), 2, "succeeded"],
        [at("/d"), 2, "succeeded"]
      ])
      // Each asked for once; nothing robots.txt disallows, nothing of another Site, nothing past the depth.
      assert.deepStrictEqual(pagesAsked.toSorted(), [at("/"), at("/a"), at("/b"), at("/c"), at("/d")])
      const [start, a] = pages
      assert.deepStrictEqual(start?.status === "succeeded" ? start.links : undefined, {
        found: 4,
        added: 2,
        dropped: 0
      })
      assert.deepStrictEqual(a?.status === "succeeded" ? a.links : undefined, { found: 3, added: 1, dropped: 0 })
      // Its links are read, but not given, since the request did not ask for them.
      assert.isUndefined(start?.status === "succeeded" ? start.data.links : null)
      assert.deepStrictEqual(summary.pages, {
        total: 5,
        queued: 0,
        running: 0,
        succeeded: 5,
        failed: 0,
        skipped: 0,
        cancelled: 0
      })
      assert.deepStrictEqual([summary.status, summary.limit, summary.dropped], ["completed", 100, 0])
      assert.deepStrictEqual(
        events.map((event) => event.type === "crawlPageEnded" ? [event.position, event.page.url] : [event.type]),
        [[0, at("/")], [1, at("/a")], [2, at("/b")], [3, at("/c")], [4, at("/d")], ["jobEnded"]]
      )
      assert.deepStrictEqual(events.map((event) => event.sequence), [1, 2, 3, 4, 5, 6])
      // A follower goes on after the last event it saw.
      const resumed = yield* Stream.runCollect(crawler.events(crawl, { after: 3 }))
      assert.deepStrictEqual(resumed.map((event) => event.sequence), [4, 5, 6])
      assert.deepStrictEqual(resumed, events.slice(3))
    }).pipe(Effect.scoped))

  it.effect("keeps to its scope, its include and exclude rules, and gives a page's links when asked for", () =>
    Effect.gen(function*() {
      const { fetcher, pagesAsked } = standIn({
        [at("/docs/")]: {
          links: [at("/docs/a"), at("/docs/drafts/b"), at("/blog/c"), "https://www.example.com/docs/d", at("/docs/e")]
        }
      })
      const crawler = yield* crawlerWith(fetcher)
      const { pages } = yield* crawled(
        crawler,
        crawlOf({
          url: HttpUrl.make(at("/docs/")),
          scope: "path",
          exclude: ["/docs/drafts/"],
          include: ["/docs/a", "/docs/drafts/", "/blog/"],
          formats: ["links"]
        })
      )
      assert.deepStrictEqual(brief(pages), [[at("/docs/"), 0, "succeeded"], [at("/docs/a"), 1, "succeeded"]])
      assert.deepStrictEqual(pagesAsked, [at("/docs/"), at("/docs/a")])
      const [start] = pages
      assert.lengthOf(start?.status === "succeeded" ? start.data.links ?? [] : [], 5)
    }).pipe(Effect.scoped))

  it.effect("adds no page past its limit, and counts the URLs taken that it did not add", () =>
    Effect.gen(function*() {
      const { fetcher, pagesAsked } = standIn({
        [at("/")]: { links: [at("/a"), at("/b"), at("/c")] },
        [at("/a")]: { links: [at("/d")] }
      })
      const crawler = yield* crawlerWith(fetcher)
      const { pages, summary } = yield* crawled(crawler, crawlOf({ limit: 2 }))
      assert.deepStrictEqual(brief(pages), [[at("/"), 0, "succeeded"], [at("/a"), 1, "succeeded"]])
      assert.deepStrictEqual(pagesAsked, [at("/"), at("/a")])
      const [start, a] = pages
      assert.deepStrictEqual(start?.status === "succeeded" ? start.links : undefined, {
        found: 3,
        added: 1,
        dropped: 2
      })
      assert.deepStrictEqual(a?.status === "succeeded" ? a.links : undefined, { found: 1, added: 0, dropped: 1 })
      assert.deepStrictEqual([summary.limit, summary.dropped, summary.pages.total], [2, 3, 2])
    }).pipe(Effect.scoped))

  it.effect("follows no redirect: the page is skipped with what its Fetch cost, and its target is a page of its own, requested once", () =>
    Effect.gen(function*() {
      const { fetcher, pagesAsked } = standIn({
        [at("/")]: { links: [at("/old"), at("/new"), at("/away"), at("/twice")] },
        [at("/old")]: { to: "/new" },
        [at("/away")]: { to: "https://other.example/x" },
        [at("/twice")]: { to: at("/next") },
        [at("/next")]: { to: at("/new") },
        [at("/new")]: { links: [] }
      })
      const crawler = yield* crawlerWith(fetcher)
      const { pages, summary } = yield* crawled(crawler, crawlOf())
      assert.deepStrictEqual(brief(pages), [
        [at("/"), 0, "succeeded"],
        [at("/old"), 1, "skipped redirected"],
        [at("/new"), 1, "succeeded"],
        [at("/away"), 1, "skipped outOfScope"],
        [at("/twice"), 1, "skipped redirected"],
        [at("/next"), 1, "skipped redirected"]
      ])
      // No target was requested from the page that redirected to it: /new once, and nothing of the other Site.
      assert.deepStrictEqual(pagesAsked.toSorted(), [
        at("/"),
        at("/away"),
        at("/new"),
        at("/next"),
        at("/old"),
        at("/twice")
      ])
      const old = pages[1]
      assert.deepStrictEqual<unknown>(
        old?.status === "skipped" ? [old.redirectedTo, old.meta] : undefined,
        [at("/new"), refusedPageMeta]
      )
      const away = pages[3]
      assert.strictEqual(away?.status === "skipped" ? away.redirectedTo : undefined, "https://other.example/x")
      assert.deepStrictEqual([summary.pages.succeeded, summary.pages.skipped], [2, 4])
    }).pipe(Effect.scoped))

  it.effect("crawls from where its start URL redirects within its Site, its scope read from there, whatever the scope asked", () =>
    Effect.gen(function*() {
      const www = "https://www.example.com"
      const { fetcher, pagesAsked } = standIn({
        ["http://example.com/"]: { to: `${www}/en/` },
        [`${www}/en/`]: { links: [`${www}/en/a`, `${www}/fr/b`, at("/en/c")] }
      })
      const crawler = yield* crawlerWith(fetcher)
      const { pages } = yield* crawled(crawler, crawlOf({ url: HttpUrl.make("http://example.com/"), scope: "path" }))
      assert.deepStrictEqual(brief(pages), [
        ["http://example.com/", 0, "skipped redirected"],
        [`${www}/en/`, 0, "succeeded"],
        [`${www}/en/a`, 1, "succeeded"]
      ])
      assert.deepStrictEqual(pagesAsked, ["http://example.com/", `${www}/en/`, `${www}/en/a`])
    }).pipe(Effect.scoped))

  it.effect("skips a start URL whose redirect leaves its Site, and a page that goes by itself where its rules do not go", () =>
    Effect.gen(function*() {
      const { fetcher, pagesAsked } = standIn({
        [at("/")]: { links: [at("/script")] },
        [at("/script")]: { goes: "https://other.example/landed" },
        ["https://other.example/landed"]: { links: ["https://other.example/more"] },
        [at("/leaves")]: { to: "https://other.example/" }
      })
      const crawler = yield* crawlerWith(fetcher)
      const { pages } = yield* crawled(crawler, crawlOf())
      assert.deepStrictEqual(brief(pages), [[at("/"), 0, "succeeded"], [at("/script"), 1, "skipped outOfScope"]])
      const script = pages[1]
      assert.deepStrictEqual(script?.status === "skipped" ? [script.redirectedTo, script.meta?.attempts] : [], [
        "https://other.example/landed",
        1
      ])
      const left = yield* crawled(crawler, crawlOf({ url: HttpUrl.make(at("/leaves")) }))
      assert.deepStrictEqual(brief(left.pages), [[at("/leaves"), 0, "skipped outOfScope"]])
      assert.notInclude(pagesAsked, "https://other.example/more")
      assert.notInclude(pagesAsked, "https://other.example/")
    }).pipe(Effect.scoped))

  it.effect("ends at the page whose redirect leaves the start URL's Site, with where it led unless past the bound or unsafe", () =>
    Effect.gen(function*() {
      const long = `https://example.org/${"a".repeat(8_000)}`
      const { fetcher, pagesAsked, filesAsked } = standIn({
        ["http://example.com/"]: { to: at("/leaves") },
        [at("/leaves")]: { to: "https://other.example/" },
        [at("/long")]: { to: long },
        [at("/credentials")]: notFollowed(unsafeRedirect)
      })
      const crawler = yield* crawlerWith(fetcher)

      // Straight to another Site: the one page, where it led given, never asked.
      const direct = yield* crawled(crawler, crawlOf({ url: HttpUrl.make(at("/leaves")) }))
      assert.deepStrictEqual(skippedAs(direct.pages), [[at("/leaves"), ["outOfScope", "https://other.example/"]]])

      // First within its Site: that page is crawled from as the start, and is the one that ends the Crawl.
      const chain = yield* crawled(crawler, crawlOf({ url: HttpUrl.make("http://example.com/") }))
      assert.deepStrictEqual(brief(chain.pages), [
        ["http://example.com/", 0, "skipped redirected"],
        [at("/leaves"), 0, "skipped outOfScope"]
      ])
      assert.deepStrictEqual(skippedAs(chain.pages.slice(1)), [[at("/leaves"), [
        "outOfScope",
        "https://other.example/"
      ]]])

      // Past the longest URL taken, the length is judged before the Site: tooLong, with no redirectedTo.
      const tooLong = yield* crawled(crawler, crawlOf({ url: HttpUrl.make(at("/long")) }))
      assert.deepStrictEqual(skippedAs(tooLong.pages), [[at("/long"), ["tooLong", undefined]]])

      // A target with credentials, refused before any judge: outOfScope, with no redirectedTo, which cannot hold it.
      const unsafe = yield* crawled(crawler, crawlOf({ url: HttpUrl.make(at("/credentials")) }))
      assert.deepStrictEqual(skippedAs(unsafe.pages), [[at("/credentials"), ["outOfScope", undefined]]])

      // Nothing of the other Sites asked, neither a page nor a robots.txt.
      for (const asked of [pagesAsked, filesAsked]) {
        assert.isFalse(asked.some((url) => !url.startsWith("http://example.com/") && !url.startsWith(origin)))
      }
    }).pipe(Effect.scoped))

  it.effect("skips a start URL robots.txt disallows, fails one whose robots.txt cannot be read, and reads none when told to ignore it", () =>
    Effect.gen(function*() {
      const disallowing = standIn({ [at("/robots.txt")]: robots("User-agent: *\nDisallow: /\n") })
      const refused = yield* crawled(yield* crawlerWith(disallowing.fetcher), crawlOf())
      assert.deepStrictEqual(brief(refused.pages), [[at("/"), 0, "skipped disallowed"]])
      assert.deepStrictEqual(disallowing.pagesAsked, [])

      const failing = standIn({ [at("/robots.txt")]: { status: 503, body: "" } })
      const unread = yield* crawled(yield* crawlerWith(failing.fetcher), crawlOf())
      const [page] = unread.pages
      assert.deepStrictEqual(page?.status === "failed" ? [page.error.type, page.error.retryable] : [], [
        "navigation_failed",
        true
      ])
      assert.deepStrictEqual(failing.pagesAsked, [])

      const ignoring = standIn({
        [at("/robots.txt")]: robots("User-agent: *\nDisallow: /\n"),
        [at("/")]: { links: [at("/a")] }
      })
      const ignored = yield* crawled(yield* crawlerWith(ignoring.fetcher), crawlOf({ ignoreRobotsTxt: true }))
      assert.deepStrictEqual(brief(ignored.pages), [[at("/"), 0, "succeeded"], [at("/a"), 1, "succeeded"]])
      assert.deepStrictEqual(ignoring.filesAsked, [])
    }).pipe(Effect.scoped))

  it.effect("fails a page whose host the Guard refuses, a start's or one found, before its request goes out", () =>
    Effect.gen(function*() {
      const refusedStart = standIn({ ["http://127.0.0.1/"]: { links: [] } })
      const start = yield* crawled(
        yield* crawlerWith(refusedStart.fetcher),
        crawlOf({ url: HttpUrl.make("http://127.0.0.1/") })
      )
      assert.deepStrictEqual(brief(start.pages), [["http://127.0.0.1/", 0, "failed"]])
      assert.deepStrictEqual([refusedStart.filesAsked, refusedStart.pagesAsked], [[], []])

      // A Site whose start host the allow-list opens, which links to another of its hosts that it does not.
      const local = "https://www.example.local"
      const refusedFound = standIn({ [`${local}/`]: { links: ["https://printer.example.local/"] } })
      const found = yield* crawled(
        yield* crawlerWith(refusedFound.fetcher, { allow: ["www.example.local"] }),
        crawlOf({ url: HttpUrl.make(`${local}/`) })
      )
      assert.deepStrictEqual(brief(found.pages), [
        [`${local}/`, 0, "succeeded"],
        ["https://printer.example.local/", 1, "failed"]
      ])
      const printer = found.pages[1]
      assert.strictEqual(printer?.status === "failed" ? printer.error.type : undefined, "forbidden_target")
      assert.deepStrictEqual(refusedFound.pagesAsked, [`${local}/`])
    }).pipe(Effect.scoped))

  it.effect("gives a page's failed Fetch as its error, and tells the Fetcher that a start URL with a query holds the caller's text", () =>
    Effect.gen(function*() {
      const { fetcher, fetches } = standIn({
        [at("/?q=secret")]: { links: [at("/broken?x=1")] },
        [at("/broken?x=1")]: {
          error: new NavigationFailed({ message: "The page could not be loaded", reason: "ERR_CONNECTION_REFUSED" })
        }
      })
      const crawler = yield* crawlerWith(fetcher)
      const { pages } = yield* crawled(crawler, crawlOf({ url: HttpUrl.make(at("/?q=secret")) }))
      const broken = pages[1]
      assert.deepStrictEqual(broken?.status === "failed" ? broken.error.type : undefined, "navigation_failed")
      assert.isString(broken?.status === "failed" ? broken.error.requestId : undefined)
      assert.deepStrictEqual(fetches.map((fetch) => [fetch.request.url, fetch.urlHoldsCallerText]), [
        [at("/?q=secret"), true],
        [at("/broken?x=1"), false]
      ])
      // Each page's Fetch reads its links, whatever Formats the request asked for.
      for (const fetch of fetches) assert.include(fetch.request.formats, "links")
    }).pipe(Effect.scoped))

  it.effect("cancels a Crawl: the page being fetched is interrupted as it waits and adds nothing, and none starts after", () =>
    Effect.gen(function*() {
      const waits = yield* Deferred.make<void>()
      const started = yield* Deferred.make<void>()
      const interrupted = yield* Deferred.make<void>()
      const { fetcher, pagesAsked } = standIn({
        [at("/")]: { links: [at("/slow")] },
        [at("/slow")]: { waits, started, interrupted, links: [at("/never")] }
      })
      const crawler = yield* crawlerWith(fetcher)
      const crawl = yield* crawler.submit(crawlOf())
      yield* Deferred.await(started)
      const cancelled = yield* crawler.cancel(crawl)
      // Interrupted while it still waits: nothing released it.
      yield* Deferred.await(interrupted)
      assert.isFalse(yield* Deferred.isDone(waits))
      assert.strictEqual(cancelled.status, "cancelled")
      assert.deepStrictEqual(brief(yield* allPages(crawler, crawl)), [
        [at("/"), 0, "succeeded"],
        [at("/slow"), 1, "cancelled"]
      ])
      const events = yield* Stream.runCollect(crawler.events(crawl))
      assert.deepStrictEqual(events.map((event: CrawlEvent) => event.type), ["crawlPageEnded", "jobEnded"])
      assert.notInclude(pagesAsked, at("/never"))
    }).pipe(Effect.scoped))

  it.effect("judges a redirect of a page the start went to by itself as a URL found, not as the start URL's own", () =>
    Effect.gen(function*() {
      const { fetcher, pagesAsked } = standIn({
        [at("/docs/")]: { goes: at("/docs/bridge") },
        [at("/docs/bridge")]: { to: at("/outside") }
      })
      const { pages } = yield* crawled(
        yield* crawlerWith(fetcher),
        crawlOf({ url: HttpUrl.make(at("/docs/")), scope: "path" })
      )
      assert.deepStrictEqual(brief(pages), [[at("/docs/"), 0, "skipped outOfScope"]])
      const [start] = pages
      assert.strictEqual(start?.status === "skipped" ? start.redirectedTo : undefined, at("/outside"))
      assert.notInclude(pagesAsked, at("/outside"))
    }).pipe(Effect.scoped))

  it.effect("skips a page that went by itself past the longest URL taken as tooLong, and to a URL that is no http URL as outOfScope", () =>
    Effect.gen(function*() {
      const long = at(`/${"a".repeat(8_000)}`)
      const { fetcher } = standIn({
        [at("/")]: { links: [at("/long"), at("/data"), at("/credentials")] },
        [at("/long")]: { goes: long },
        [at("/data")]: { goes: "data:text/html,short" },
        [at("/credentials")]: { goes: "https://user:secret@example.com/in" }
      })
      const { pages } = yield* crawled(yield* crawlerWith(fetcher), crawlOf())
      assert.deepStrictEqual(brief(pages), [
        [at("/"), 0, "succeeded"],
        [at("/long"), 1, "skipped tooLong"],
        [at("/data"), 1, "skipped outOfScope"],
        [at("/credentials"), 1, "skipped outOfScope"]
      ])
      // None gives where it went: one past the bound, and two no redirectedTo can hold.
      for (const page of pages.slice(1)) {
        assert.isUndefined(page.status === "skipped" ? page.redirectedTo : null, page.url)
        assert.strictEqual(page.status === "skipped" ? page.meta?.attempts : undefined, 1, page.url)
      }
    }).pipe(Effect.scoped))

  it.effect("skips a page that redirects to a URL of another scheme or with credentials as outOfScope, and fails one that redirects to no URL", () =>
    Effect.gen(function*() {
      const { fetcher } = standIn({
        [at("/")]: { links: [at("/mail"), at("/credentials"), at("/broken")] },
        [at("/mail")]: notFollowed(unsafeRedirect),
        [at("/credentials")]: notFollowed(unsafeRedirect),
        [at("/broken")]: notFollowed(invalidRedirect)
      })
      const { events, pages } = yield* crawled(yield* crawlerWith(fetcher), crawlOf())
      assert.deepStrictEqual(brief(pages), [
        [at("/"), 0, "succeeded"],
        [at("/mail"), 1, "skipped outOfScope"],
        [at("/credentials"), 1, "skipped outOfScope"],
        [at("/broken"), 1, "failed"]
      ])
      // Neither skipped page gives where it led, which no redirectedTo holds, and each gives what its Fetch cost.
      for (const page of pages.slice(1, 3)) {
        assert.deepStrictEqual<unknown>(
          page.status === "skipped" ? [page.redirectedTo, page.meta] : undefined,
          [undefined, refusedPageMeta],
          page.url
        )
      }
      // A redirect to no URL led nowhere: the page fails as a Fetch of it does.
      const broken = pages[3]
      assert.deepStrictEqual(
        broken?.status === "failed" ? [broken.error.type, broken.error.details] : undefined,
        ["navigation_failed", { reason: invalidRedirect }]
      )
      // Each page's event gives it as its read does.
      const ended = events.flatMap((event) => event.type === "crawlPageEnded" ? [event.page] : [])
      assert.deepStrictEqual(ended, pages)
    }).pipe(Effect.scoped))

  it.effect("ends a page blocked wherever it went by itself, by default and with blockedPage true or false, and keeps the refused page only where its rules take where it ended, its links only when asked for", () =>
    Effect.gen(function*() {
      const { fetcher } = standIn({
        [at("/")]: { links: [at("/script"), at("/wall")] },
        [at("/script")]: { goes: "https://other.example/wall" },
        ["https://other.example/wall"]: { blocks: [] },
        [at("/wall")]: { blocks: [at("/behind")] }
      })
      const crawler = yield* crawlerWith(fetcher)
      for (const blockedPage of [undefined, true, false]) {
        const { pages } = yield* crawled(crawler, crawlOf(blockedPage === undefined ? {} : { blockedPage }))
        assert.deepStrictEqual(brief(pages), [
          [at("/"), 0, "succeeded"],
          [at("/script"), 1, "failed"],
          [at("/wall"), 1, "failed"]
        ], `blockedPage ${blockedPage}`)
        const errors = pages.slice(1).map((page) => page.status === "failed" ? page.error : undefined)
        const [script, wall] = errors
        // Every field of the error but the refused page and its message is kept as the Fetch gave it.
        for (const error of errors) {
          const { page: _page, ...details } = error?.details ?? {}
          assert.deepStrictEqual<unknown>(
            [error?.type, details],
            ["blocked", { verdict: "challenge", status: 403, attempts: 1 }],
            `blockedPage ${blockedPage}`
          )
        }
        assert.deepStrictEqual(
          pages.slice(1).map((page) => page.status === "failed" ? page.meta : undefined),
          [refusedPageMeta, refusedPageMeta]
        )
        // The page outside the Crawl's scope is never kept, and its message says why where it was asked for.
        assert.notProperty(script?.details, "page")
        assert.strictEqual(
          script?.message,
          blockedPage === false
            ? "The page is a challenge"
            : "The page is a challenge. The page the site refused is not kept with this error: the page went by " +
              "itself to a URL the Crawl does not take, or whose robots.txt it has not read"
        )
        assert.strictEqual(wall?.message, "The page is a challenge")
        assert.deepStrictEqual(
          wall?.details?.["page"],
          blockedPage === false ? undefined : { url: at("/wall"), markdown: `# ${at("/wall")}` }
        )
      }
    }).pipe(Effect.scoped))

  it.live("records a block where the page went by itself to another host of the Crawl at once, reading no robots.txt for the page the site refused, and keeps that page only where the host's robots.txt is read already", () =>
    Effect.gen(function*() {
      const { fetcher, filesAsked } = standIn({
        [at("/")]: { links: [at("/script"), at("/next")] },
        [at("/script")]: { goes: "https://members.example.com/wall" },
        ["https://members.example.com/robots.txt"]: { hangs: true },
        ["https://members.example.com/wall"]: { blocks: [] },
        [at("/next")]: { goes: "https://docs.example.com/wall" },
        ["https://docs.example.com/robots.txt"]: robots("User-agent: *\nAllow: /\n"),
        ["https://docs.example.com/wall"]: { blocks: [] }
      })
      const crawler = yield* crawlerWith(fetcher)
      // The robots.txt of the second host, read once by a page of its own, as a Crawl reads it for a page it loads.
      yield* crawled(crawler, crawlOf({ url: HttpUrl.make("https://docs.example.com/"), limit: 1 }))
      // Within the test's own time, which a read of the file that is never answered would pass.
      const { pages } = yield* crawled(crawler, crawlOf()).pipe(Effect.timeout("3 seconds"))
      assert.deepStrictEqual(brief(pages), [
        [at("/"), 0, "succeeded"],
        [at("/script"), 1, "failed"],
        [at("/next"), 1, "failed"]
      ])
      const [, script, next] = pages.map((page) => page.status === "failed" ? page.error : undefined)
      assert.strictEqual(script?.type, "blocked")
      assert.notProperty(script?.details, "page")
      assert.strictEqual(
        script?.message,
        "The page is a challenge. The page the site refused is not kept with this error: the page went by itself " +
          "to a URL the Crawl does not take, or whose robots.txt it has not read"
      )
      assert.notInclude(filesAsked, "https://members.example.com/robots.txt")
      // The host whose robots.txt is read already, and allows the page, keeps it.
      assert.deepStrictEqual(next?.details?.["page"], {
        url: "https://docs.example.com/wall",
        markdown: "# https://docs.example.com/wall"
      })
    }).pipe(Effect.scoped))

  it.effect("takes no result from the cache at another URL than its page's, and fetches the page again live", () =>
    Effect.gen(function*() {
      // A redirect a Fetch followed, kept in the cache: fetched again, it is judged as the start URL's own.
      const redirecting = standIn({
        [at("/old/")]: { cachedAt: at("/new/"), links: [at("/new/a")], live: { to: at("/new/") } },
        [at("/new/")]: { links: [at("/new/a"), at("/old/b")] }
      })
      const moved = yield* crawled(
        yield* crawlerWith(redirecting.fetcher),
        crawlOf({ url: HttpUrl.make(at("/old/")), scope: "path", maxAgeMs: 60_000 })
      )
      assert.deepStrictEqual(brief(moved.pages), [
        [at("/old/"), 0, "skipped redirected"],
        [at("/new/"), 0, "succeeded"],
        [at("/new/a"), 1, "succeeded"]
      ])
      const [old] = moved.pages
      assert.deepStrictEqual<unknown>(
        old?.status === "skipped" ? [old.redirectedTo, old.meta, old.links] : undefined,
        [at("/new/"), refusedPageMeta, { found: 1, added: 1, dropped: 0 }]
      )
      assert.deepStrictEqual<ReadonlyArray<ReadonlyArray<unknown>>>(
        redirecting.fetches.map((fetch) => [fetch.request.url, fetch.request.maxAgeMs]),
        [[at("/old/"), 60_000], [at("/old/"), 0], [at("/new/"), 60_000], [at("/new/a"), 60_000]]
      )

      // A navigation a page made by itself, kept in the cache: fetched again, the page links where it does.
      const navigated = standIn({
        [at("/docs/")]: { cachedAt: at("/outside/"), links: [at("/outside/child")], live: { links: [at("/docs/a")] } }
      })
      const stayed = yield* crawled(
        yield* crawlerWith(navigated.fetcher),
        crawlOf({ url: HttpUrl.make(at("/docs/")), scope: "path", maxAgeMs: 60_000 })
      )
      assert.deepStrictEqual(brief(stayed.pages), [[at("/docs/"), 0, "succeeded"], [at("/docs/a"), 1, "succeeded"]])
      assert.notInclude(navigated.pagesAsked, at("/outside/"))
      assert.notInclude(navigated.pagesAsked, at("/outside/child"))
    }).pipe(Effect.scoped))

  it.effect("makes the start no URL a redirect of a document the start went to by itself led to, however many hops follow", () =>
    Effect.gen(function*() {
      const { fetcher, pagesAsked } = standIn({
        [at("/docs/")]: { goes: at("/docs/bridge") },
        [at("/docs/bridge")]: { to: at("/docs/hop") },
        [at("/docs/hop")]: { to: at("/outside") }
      })
      const { pages } = yield* crawled(
        yield* crawlerWith(fetcher),
        crawlOf({ url: HttpUrl.make(at("/docs/")), scope: "path" })
      )
      assert.deepStrictEqual(brief(pages), [
        [at("/docs/"), 0, "skipped redirected"],
        [at("/docs/hop"), 0, "skipped outOfScope"]
      ])
      const hop = pages[1]
      assert.strictEqual(hop?.status === "skipped" ? hop.redirectedTo : undefined, at("/outside"))
      assert.notInclude(pagesAsked, at("/outside"))
    }).pipe(Effect.scoped))

  it.effect("names the start URL's origin, and not why, where a page that holds the caller's text cannot read a robots.txt", () =>
    Effect.gen(function*() {
      const marker = "https://marker.example.com"
      const { fetcher } = standIn({
        [at("/?q=marker")]: { to: `${marker}/` },
        [`${marker}/robots.txt`]: { status: 503, body: "" }
      })
      const { pages } = yield* crawled(yield* crawlerWith(fetcher), crawlOf({ url: HttpUrl.make(at("/?q=marker")) }))
      // The start's redirect is judged by its target's robots.txt, which cannot be read.
      assert.deepStrictEqual(brief(pages), [[at("/?q=marker"), 0, "failed"]])
      const [failed] = pages
      const message = failed?.status === "failed" ? failed.error.message : ""
      assert.strictEqual(message, `The robots.txt of ${origin} could not be read, so the page was not kept`)
      assert.notInclude(message, "marker")
    }).pipe(Effect.scoped))

  it.effect("keeps a redirected page's target counts when its record would pass the bytes the Crawl keeps", () =>
    Effect.gen(function*() {
      const far = at(`/${"t".repeat(7_000)}`)
      const { fetcher } = standIn({ [at("/")]: { links: [at("/moves")] }, [at("/moves")]: { to: far } })
      const crawler = yield* crawlerWith(fetcher, { maxStoredBytes: 6_000 })
      const { events, pages, summary } = yield* crawled(crawler, crawlOf())
      const moves = pages[1]
      assert.deepStrictEqual(
        moves?.status === "failed" ? [moves.error.type, moves.links] : undefined,
        ["invalid_request", { found: 1, added: 0, dropped: 1 }]
      )
      const ended = events.find((event) => event.type === "crawlPageEnded" && event.position === 1)
      assert.deepStrictEqual(
        ended?.type === "crawlPageEnded" && ended.page.status === "failed" ? ended.page.links : undefined,
        { found: 1, added: 0, dropped: 1 }
      )
      assert.strictEqual(summary.dropped, 1)
    }).pipe(Effect.scoped))

  it.effect("adds no link whose origin's robots.txt cannot be read, and fails a page whose redirect leads to one", () =>
    Effect.gen(function*() {
      const shop = "https://shop.example.com"
      const { fetcher, pagesAsked } = standIn({
        [`${shop}/robots.txt`]: { status: 503, body: "" },
        [at("/")]: { links: [`${shop}/a`, at("/b"), at("/moves")] },
        [at("/moves")]: { to: `${shop}/c` }
      })
      const { pages } = yield* crawled(yield* crawlerWith(fetcher), crawlOf({ limit: 3 }))
      assert.deepStrictEqual(brief(pages), [
        [at("/"), 0, "succeeded"],
        [at("/b"), 1, "succeeded"],
        [at("/moves"), 1, "failed"]
      ])
      const moves = pages[2]
      assert.deepStrictEqual(
        moves?.status === "failed" ? [moves.error.type, moves.error.retryable, moves.error.details] : undefined,
        ["navigation_failed", true, { reason: "ROBOTS_TXT_UNREACHABLE" }]
      )
      assert.notInclude(pagesAsked, `${shop}/a`)
      assert.notInclude(pagesAsked, `${shop}/c`)
    }).pipe(Effect.scoped))

  it.effect("tells the Fetcher that each page a redirect of a page that holds the caller's text led to holds it too", () =>
    Effect.gen(function*() {
      const { fetcher, fetches } = standIn({
        [at("/?token=marker")]: { to: at("/download/marker") },
        [at("/download/marker")]: { to: at("/files/marker/") },
        [at("/files/marker/")]: { links: [at("/files/marker/a")] }
      })
      yield* crawled(yield* crawlerWith(fetcher), crawlOf({ url: HttpUrl.make(at("/?token=marker")) }))
      assert.deepStrictEqual(fetches.map((fetch) => [fetch.request.url, fetch.urlHoldsCallerText]), [
        [at("/?token=marker"), true],
        [at("/download/marker"), true],
        [at("/files/marker/"), true],
        // A link found is the site's text, named as any Fetch names its URL.
        [at("/files/marker/a"), false]
      ])

      // A redirect of a document the start went to by itself, whose target is judged as a URL found.
      const bridged = standIn({
        [at("/?token=marker")]: { goes: at("/bridge") },
        [at("/bridge")]: { to: at("/marker/") },
        [at("/marker/")]: { links: [at("/marker/a")] }
      })
      yield* crawled(yield* crawlerWith(bridged.fetcher), crawlOf({ url: HttpUrl.make(at("/?token=marker")) }))
      assert.deepStrictEqual(bridged.fetches.map((fetch) => [fetch.request.url, fetch.urlHoldsCallerText]), [
        [at("/?token=marker"), true],
        [at("/marker/"), true],
        [at("/marker/a"), false]
      ])
    }).pipe(Effect.scoped))

  it.effect("takes each URL once by its key toward the most one page adds, however its links spell it", () =>
    Effect.gen(function*() {
      const others = Array.from({ length: 999 }, (_, index) => at(`/p${index}`))
      const { fetcher } = standIn({ [at("/")]: { links: [at("/a"), at("/%61"), ...others] } })
      const crawler = yield* crawlerWith(fetcher)
      const crawl = yield* crawler.submit(crawlOf({ limit: 2_000 }))
      const first = yield* Stream.runHead(crawler.events(crawl))
      yield* crawler.cancel(crawl)
      const page = first._tag === "Some" && first.value.type === "crawlPageEnded" ? first.value.page : undefined
      assert.deepStrictEqual(page?.status === "succeeded" ? page.links : undefined, {
        found: 1_001,
        added: 1_000,
        dropped: 0
      })
    }).pipe(Effect.scoped))

  it.effect("says of a page that redirected whether its target was added, dropped past the limit, or had already", () =>
    Effect.gen(function*() {
      const { fetcher } = standIn({
        [at("/")]: { links: [at("/new"), at("/old"), at("/fresh"), at("/full")] },
        [at("/old")]: { to: at("/new") },
        [at("/fresh")]: { to: at("/target") },
        [at("/full")]: { to: at("/past") }
      })
      const { pages } = yield* crawled(yield* crawlerWith(fetcher), crawlOf({ limit: 6 }))
      const targets = Object.fromEntries(
        pages.flatMap((page) => page.status === "skipped" ? [[new URL(page.url).pathname, page.links]] : [])
      )
      assert.deepStrictEqual(targets, {
        "/old": { found: 1, added: 0, dropped: 0 },
        "/fresh": { found: 1, added: 1, dropped: 0 },
        "/full": { found: 1, added: 0, dropped: 1 }
      })
    }).pipe(Effect.scoped))

  it.effect("fails a page whose links pass the bound of its Formats, giving no page of no links", () =>
    Effect.gen(function*() {
      const { fetcher } = standIn({
        [at("/")]: {
          error: new InvalidRequest({
            message: "The page's Formats are longer than one result holds (33,554,432 characters of JSON): links " +
              "passed it; ask for fewer Formats"
          })
        }
      })
      const { pages } = yield* crawled(yield* crawlerWith(fetcher), crawlOf())
      const [start] = pages
      assert.deepStrictEqual(start?.status === "failed" ? [start.error.type, start.links] : undefined, [
        "invalid_request",
        undefined
      ])
    }).pipe(Effect.scoped))

  it.live("writes each page within what it keeps and a page's framing, whatever its outcome", () =>
    Effect.gen(function*() {
      const storage = yield* Storage.layerMemory.pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
      const waits = yield* Deferred.make<void>()
      const started = yield* Deferred.make<void>()
      const interrupted = yield* Deferred.make<void>()
      const { fetcher } = standIn({
        [at("/")]: { links: [at("/moved"), at("/script"), at("/wall"), at("/broken"), at("/huge")] },
        [at("/moved")]: { to: at("/target") },
        [at("/script")]: { goes: "https://other.example/x" },
        [at("/wall")]: { blocks: [at("/behind")] },
        [at("/broken")]: { dies: "the handler broke" },
        [at("/huge")]: { links: [at("/a"), at("/b")], length: 100_000 },
        [at("/held/")]: { links: [at("/held/slow")] },
        [at("/held/slow")]: { waits, started, interrupted, links: [] }
      })
      // Each page's framing: what its answer writes beyond what it keeps, its item's input and outcome.
      const kept = (crawl: JobId) =>
        storage.sql<{ readonly bytes: number }>`SELECT
            octet_length(q.input) + COALESCE(octet_length(i.outcome), 0) AS bytes
          FROM job_items i JOIN job_item_inputs q ON q.job_id = i.job_id AND q.position = i.position
          WHERE i.job_id = ${crawl} ORDER BY i.position`
      const framings = (crawler: Crawler.Crawler["Service"], crawl: JobId) =>
        Effect.gen(function*() {
          const pages = yield* allPages(crawler, crawl)
          const bytes = yield* kept(crawl)
          return pages.map((page, position) => ({
            outcome: page.status === "failed"
              ? page.error.type
              : page.status === "skipped"
              ? `skipped ${page.reason}`
              : page.status,
            framing: answerBytesOf(page) - (bytes[position]?.bytes ?? 0)
          }))
        })
      // A page of each outcome a Crawl keeps: a result with its links, a page skipped redirected with its target's
      // counts and its meta, one skipped where it went by itself, a block with its page, one Xrio gave up on, and one
      // whose result would pass the Crawl's bytes, failed with its links.
      const ending = yield* crawlerWith(fetcher, { storage, maxStoredBytes: 40_000 })
      const ended = yield* crawled(ending, crawlOf({ formats: ["markdown", "links"] }))
      // One page running, then cancelled.
      const holding = yield* crawlerWith(fetcher, { storage })
      const held = yield* holding.submit(crawlOf({ url: HttpUrl.make(at("/held/")) }))
      yield* Deferred.await(started)
      const running = yield* framings(holding, held)
      yield* holding.cancel(held)
      const written = [...(yield* framings(ending, ended.crawl)), ...running, ...(yield* framings(holding, held))]
      for (
        const outcome of [
          "succeeded",
          "skipped redirected",
          "skipped outOfScope",
          "blocked",
          "internal",
          "invalid_request",
          "running",
          "cancelled"
        ]
      ) {
        assert.include(written.map((page) => page.outcome), outcome)
      }
      for (const page of written) {
        assert.isAtMost(page.framing, 200, page.outcome)
        assert.isAtMost(page.framing, JobPages.pageFramingBytes, page.outcome)
      }
    }).pipe(Effect.scoped))

  it("keeps one page's result within a Batch page's bound, and an error past it keeps the count of its links", () => {
    assert.strictEqual(Crawler.kind.maxOutcomeBytes, maxBatchPageResultBytes)
    const response = answered(at("/"), [], Schema.decodeUnknownSync(FetchRequest)({ url: at("/") }))
    const error = Crawler.kind.overBoundError?.({
      bound: "item",
      maxOutcomeBytes: maxBatchPageResultBytes,
      bytes: maxBatchPageResultBytes + 1,
      outcome: { _tag: "Succeeded", result: { _tag: "Fetched", response, found: 7 } }
    })
    assert.strictEqual(
      error?.error.message,
      `This page was fetched, but its result took ${(maxBatchPageResultBytes + 1).toLocaleString("en-US")} bytes, ` +
        `more than the ${maxBatchPageResultBytes.toLocaleString("en-US")} bytes a Crawl keeps of one page's result, ` +
        "so it was not kept"
    )
    assert.deepStrictEqual([error?.requestId, error?.found], ["page", 7])
  })

  it.effect("refuses a request whose rules cannot be followed or whose options every page would refuse", () =>
    Effect.gen(function*() {
      const crawler = yield* crawlerWith(standIn({}).fetcher)
      const errors = [
        yield* Effect.flip(crawler.submit(crawlOf({ mode: "headless", httpInAuto: true }))),
        // A start URL the contract takes, past the longest the Engine follows.
        yield* Effect.flip(crawler.submit(crawlOf({ url: HttpUrl.make(at(`/${"a".repeat(8_000)}`)) })))
      ]
      assert.deepStrictEqual(errors.map((error) => error._tag), ["InvalidRequest", "InvalidRequest"])
      assert.include(errors[1]?.message ?? "", "the start URL is longer than 8000")
    }).pipe(Effect.scoped))

  it.effect.skipIf(process.platform !== "linux")(
    "refuses macOS on Linux, with why, and queues nothing",
    () =>
      Effect.gen(function*() {
        const storage = yield* Storage.layerMemory.pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
        const crawler = yield* crawlerWith(standIn({}).fetcher, { storage })
        assert.deepStrictEqual(yield* submitRefused(crawler, crawlOf({ persona: { os: "macos" } })), [
          "InvalidRequest",
          `Cannot present macos: ${macosOnLinux}`
        ])
        const [counted] = yield* storage.sql<{ readonly jobs: number }>`SELECT COUNT(*) AS jobs FROM jobs`
        assert.strictEqual(counted?.jobs, 0)
      }).pipe(Effect.scoped)
  )

  it.effect("refuses a request past one of the queue's bounds, saying which, and queues nothing", () =>
    Effect.gen(function*() {
      const { fetcher } = standIn({})
      const storage = yield* Storage.layerMemory.pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
      const errors = [
        yield* submitRefused(yield* crawlerWith(fetcher, { storage, maxStoredBytes: 100 }), crawlOf()),
        // A text to type of 17 MiB, a request past the 16 MiB a Crawl keeps of one page's.
        yield* submitRefused(
          yield* crawlerWith(fetcher, { storage }),
          crawlOf({ actions: [{ type: "type", selector: "#q", text: "a".repeat(17 * 1_024 * 1_024) }] })
        ),
        // A host whose registrable domain, a label of 300 characters and its suffix, takes 304 bytes, which the URL
        // standard reads but no DNS name can be.
        yield* submitRefused(
          yield* crawlerWith(fetcher, { storage }),
          crawlOf({ url: HttpUrl.make(`https://${"a".repeat(300)}.com/`) })
        )
      ]
      assert.deepStrictEqual(errors.map(([tag]) => tag), ["InvalidRequest", "InvalidRequest", "InvalidRequest"])
      const [overBound, itemOverBound, siteOverBound] = errors.map(([, message]) => message ?? "")
      assert.match(
        overBound ?? "",
        /^The Crawl's request takes [\d,]+ bytes, more than the 100 bytes a Crawl keeps at most of its pages' requests and results, as the Engine's job setting maxStoredBytes sets$/
      )
      assert.match(
        itemOverBound ?? "",
        /^The Crawl's request takes [\d,]+ bytes as kept, more than the 16,777,216 bytes a Crawl keeps of one page's request, so it was not queued$/
      )
      assert.strictEqual(
        siteOverBound,
        "The Crawl's Site, its start URL's registrable domain, takes 304 bytes, more than the 253 bytes a DNS name " +
          "takes at most, so no such host can be fetched and it was not queued"
      )
      assert.deepStrictEqual(yield* storage.sql`SELECT COUNT(*) AS jobs FROM jobs`, [{ jobs: 0 }])
    }).pipe(Effect.scoped))

  it.effect("refuses a request the Engine's disk has too little room for above its floor with Internal, naming it, and queues nothing", () =>
    Effect.gen(function*() {
      const storage = yield* Storage.layerMemory.pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
      // A floor of 256 MiB, of which the file system keeps about 197 MB alone: its free space holds that and the
      // request, and the room left would not hold the rest.
      const floorBytes = 256 * 1_024 * 1_024
      const { room } = yield* setRoom(storage, { fileSystem: floorBytes, database: 4_096 })
      const floor = yield* floorFor(floorBytes, room, maxBatchPageResultBytes)
      const crawler = yield* crawlerWith(standIn({}).fetcher, { storage, floor })
      const error = yield* Effect.flip(crawler.submit(crawlOf()))
      assert.strictEqual(error._tag, "Internal")
      assert.deepStrictEqual(yield* storage.sql`SELECT COUNT(*) AS jobs FROM jobs`, [{ jobs: 0 }])
      assert.match(
        error.message,
        /^The Engine's disk has 268,435,456 bytes free on its file system and 4,096 bytes in its database's free pages, against a floor of 268,435,456 bytes; this Crawl's request, of [\d,]+ bytes, with what the pages being fetched may still write, may take [\d,]+ bytes as written, which pass through the database's log, on the file system, before they reach its pages, and the room left would be less than the floor, so it was not queued$/
      )
    }).pipe(Effect.scoped))

  it.effect("finds no Crawl by a Batch's id, nor a Batch by a Crawl's", () =>
    Effect.gen(function*() {
      const { batcher, crawler } = yield* Layer.merge(Batcher.layer, Crawler.layer).pipe(
        Layer.provide(crawlWebhooks),
        Layer.provide(JobQueue.layer({ handlers: [], concurrency: 0 })),
        Layer.provide(Storage.layerMemory),
        Layer.build,
        Effect.map((context) => ({
          batcher: Context.get(context, Batcher.Batcher),
          crawler: Context.get(context, Crawler.Crawler)
        }))
      )
      const crawl = yield* crawler.submit(crawlOf())
      const batch = yield* batcher.submit(new BatchRequest({ urls: [HttpUrl.make(at("/"))] }))
      assert.strictEqual((yield* crawler.get(crawl)).kind, "crawl")
      const reads: ReadonlyArray<Effect.Effect<unknown, NotFound | InvalidRequest | Internal>> = [
        crawler.get(batch),
        crawler.pages(batch),
        crawler.cancel(batch)
      ]
      for (const read of reads) {
        const error = yield* Effect.flip(read)
        assert.deepStrictEqual([error._tag, error.message], [
          "NotFound",
          "The Engine has no Crawl of that id: it may have expired, or never existed"
        ])
      }
      assert.strictEqual((yield* Effect.flip(Stream.runCollect(crawler.events(batch))))._tag, "NotFound")
      assert.strictEqual((yield* Effect.flip(batcher.get(crawl)))._tag, "NotFound")
      // The Batch was left as it was.
      assert.strictEqual((yield* batcher.get(batch)).status, "running")
    }).pipe(Effect.scoped))

  it.effect("fails a page whose result passes the bytes the Crawl keeps, with its links' count, adding none of them", () =>
    Effect.gen(function*() {
      const { fetcher } = standIn({ [at("/")]: { links: [at("/a"), at("/b")], length: 20_000 } })
      const crawler = yield* crawlerWith(fetcher, { maxStoredBytes: 10_000 })
      const { pages, summary } = yield* crawled(crawler, crawlOf())
      const [start] = pages
      assert.strictEqual(start?.status, "failed")
      if (start?.status !== "failed") return
      assert.strictEqual(start.error.type, "invalid_request")
      assert.include(start.error.message, "would have taken the Crawl past the 10,000 bytes a Crawl keeps")
      assert.deepStrictEqual(start.links, { found: 2, added: 0, dropped: 2 })
      // What it cost is kept with its error.
      assert.deepStrictEqual(start.meta?.cost, { bytes: 1_000, browserMs: 10 })
      assert.deepStrictEqual([summary.pages.total, summary.dropped], [1, 2])
    }).pipe(Effect.scoped))
})

/** A webhook's secret, in its form, which no request or page text holds by chance. */
const webhookSecret = `whsec_${Buffer.alloc(32, 7).toString("base64")}`

/** A Crawl of the site with a webhook to `url`. */
const crawlWithWebhookTo = (url: string) =>
  Schema.decodeUnknownSync(CrawlRequest)({ url: at("/"), webhook: { url, secret: webhookSecret } })

/**
 * A Crawler whose Crawls run no page, on a queue that keeps an ended Crawl
 * for no time but while its webhook's deliveries are still to send, as the
 * Engine keeps it, and removes its webhook's rows with it; and a Crawl of it
 * with a webhook, cancelled, so that its end is still to send. Once `arm` is
 * called, the queue's `read`, `get` or `cancel`, runs the Crawl's removal
 * beside it, once, before it or after it as `place` says: a receiver takes
 * its last delivery, so the hold ends, and the queue's next look removes it.
 */
const crawlRemovedAround = (read: "get" | "cancel", place: "before" | "after") =>
  Effect.gen(function*() {
    // A clock far from 1970, where a job's time of 0 would read as a removal begun.
    yield* TestClock.setTime(Date.parse("2026-12-02T12:00:00Z"))
    const context = yield* Layer.merge(
      crawlWebhooks,
      JobQueue.layer({
        handlers: [],
        concurrency: 0,
        keepEndedFor: 0,
        removalHold: WebhookOutbox.removalHold,
        jobTables: WebhookOutbox.jobTables
      })
    ).pipe(Layer.provideMerge(Storage.layerMemory), Layer.build)
    const queue = Context.get(context, JobQueue.JobQueue)
    const outbox = Context.get(context, WebhookOutbox.WebhookOutbox)
    let armed = false
    const removal = Effect.gen(function*() {
      if (!armed) return
      armed = false
      const [delivery] = yield* outbox.take(1)
      assert.isDefined(delivery)
      if (delivery !== undefined) assert.strictEqual((yield* outbox.settle(delivery, "taken"))._tag, "Taken")
      yield* TestClock.adjust("1 minute")
      yield* Effect.yieldNow
    }).pipe(Effect.orDie)
    const around = <A, E>(reading: Effect.Effect<A, E>) =>
      place === "before" ? Effect.andThen(removal, reading) : Effect.tap(reading, () => removal)
    const crawler = yield* Crawler.make().pipe(
      Effect.provideService(
        JobQueue.JobQueue,
        JobQueue.JobQueue.of({ ...queue, [read]: (job: JobId) => around(queue[read](job)) })
      ),
      Effect.provide(context)
    )
    const crawl = (yield* crawler.submitAndRead(crawlWithWebhookTo("https://hooks.example/in"))).id
    yield* crawler.cancel(crawl)
    assert.deepStrictEqual((yield* crawler.get(crawl)).webhook, { settledThrough: 0, givenUp: 0, pending: true })
    return {
      crawler,
      crawl,
      outbox,
      arm: () => {
        armed = true
      }
    }
  })

/** How a Crawl was answered: not found, or found with its webhook's deliveries or without. */
const howAnswered = (reading: Effect.Effect<Crawl, NotFound | Internal>) =>
  reading.pipe(
    Effect.map((crawl) => crawl.webhook === undefined ? "without its webhook" : "with its webhook"),
    Effect.catchTag("NotFound", () => Effect.succeed("not found"))
  )

describe("Crawler, a Crawl's webhook", () => {
  it.effect("keeps a Crawl's webhook once beside it, in no page's request, and gives where its deliveries are", () =>
    Effect.gen(function*() {
      const storage = yield* Storage.layerMemory.pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
      const { sql } = storage
      const { fetcher } = standIn({
        [at("/robots.txt")]: { status: 404, body: "" },
        [at("/")]: { links: [at("/a")] },
        [at("/a")]: { links: [] }
      })
      const crawler = yield* crawlerWith(fetcher, { storage })
      const request = crawlWithWebhookTo("https://hooks.example/in?token=t")
      // As queued, no event yet to send.
      const queued = yield* crawler.submitAndRead(request)
      assert.deepStrictEqual(queued.webhook, { settledThrough: 0, givenUp: 0, pending: false })
      // Ended, with no sender here: each of its events is still to send.
      yield* Stream.runDrain(crawler.events(queued.id))
      const ended = yield* crawler.get(queued.id)
      assert.deepStrictEqual([ended.pages.total, ended.webhook], [2, { settledThrough: 0, givenUp: 0, pending: true }])
      // The secret is kept once, beside the Crawl; each page's request, the added one's too, holds no webhook.
      assert.deepStrictEqual(yield* sql`SELECT job_id, secret FROM crawl_webhooks`, [
        { job_id: queued.id, secret: webhookSecret }
      ])
      const inputs = yield* sql<
        { readonly input: string }
      >`SELECT input FROM job_item_inputs WHERE job_id = ${queued.id}`
      assert.strictEqual(inputs.length, 2)
      for (const { input } of inputs) {
        assert.notInclude(input, "webhook")
        assert.notInclude(input, webhookSecret)
      }
      // A Crawl without a webhook has no such field.
      const plain = yield* crawler.submitAndRead(crawlOf())
      assert.isFalse("webhook" in plain)
      assert.isFalse("webhook" in (yield* crawler.get(plain.id)))
    }).pipe(Effect.scoped))

  it.effect("answers a submit with where its webhook's deliveries are as kept with it, reading nothing after", () =>
    Effect.gen(function*() {
      const storage = yield* Storage.layerMemory.pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
      const crawler = yield* crawlerWith(standIn({}).fetcher, { storage })
      const spans: Array<string> = []
      const tracer = Tracer.make({
        span(options) {
          spans.push(options.name)
          return Tracer.nativeTracer.span(options)
        }
      })
      const queued = yield* crawler.submitAndRead(crawlWithWebhookTo("https://hooks.example/in")).pipe(
        Effect.provideService(Tracer.Tracer, tracer)
      )
      assert.deepStrictEqual(queued.webhook, { settledThrough: 0, givenUp: 0, pending: false })
      // Read as it was kept, in the transaction that queued the Crawl, and not after it committed.
      assert.include(spans, "WebhookOutbox.keep")
      assert.notInclude(spans, "WebhookOutbox.progress")
    }).pipe(Effect.scoped))

  it.effect("answers a Crawl whose removal begins beside its read as not found, or with its webhook, never without it", () =>
    Effect.gen(function*() {
      // Before the summary's read, which is after the deliveries' read; and after both.
      for (const [place, expected] of [["before", "not found"], ["after", "with its webhook"]] as const) {
        const { arm, crawl, crawler, outbox } = yield* crawlRemovedAround("get", place)
        arm()
        assert.strictEqual(yield* howAnswered(crawler.get(crawl)), expected, place)
        // The removal deleted the webhook's rows beside the read.
        assert.isTrue(Option.isNone(yield* outbox.progress(crawl)), place)
      }
    }).pipe(Effect.scoped))

  it.effect("answers a cancel of a Crawl whose removal begins beside it as not found, or with its webhook, never without it", () =>
    Effect.gen(function*() {
      for (const [place, expected] of [["before", "not found"], ["after", "with its webhook"]] as const) {
        const { arm, crawl, crawler, outbox } = yield* crawlRemovedAround("cancel", place)
        arm()
        assert.strictEqual(yield* howAnswered(crawler.cancel(crawl)), expected, place)
        // The removal deleted the webhook's rows beside the cancel.
        assert.isTrue(Option.isNone(yield* outbox.progress(crawl)), place)
      }
    }).pipe(Effect.scoped))

  it.effect("refuses a webhook the webhooks' Guard refuses with ForbiddenTarget, and queues nothing", () =>
    Effect.gen(function*() {
      const storage = yield* Storage.layerMemory.pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
      const crawler = yield* crawlerWith(standIn({}).fetcher, { storage })
      // A loopback address, a name only a private network resolves, and plain http to a destination not opened.
      for (const url of ["https://127.0.0.1/hook", "https://printer.local/hook", "http://hooks.example/hook"]) {
        const error = yield* Effect.flip(crawler.submit(crawlWithWebhookTo(url)))
        assert.strictEqual(error._tag, "ForbiddenTarget", url)
      }
      assert.deepStrictEqual(yield* storage.sql`SELECT COUNT(*) AS jobs FROM jobs`, [{ jobs: 0 }])
      assert.deepStrictEqual(yield* storage.sql`SELECT COUNT(*) AS webhooks FROM crawl_webhooks`, [{ webhooks: 0 }])
    }).pipe(Effect.scoped))
})

describe("Crawler.event", () => {
  it.effect("reads one event by its number with no later page's, and none past the Crawl's end", () =>
    Effect.gen(function*() {
      const { fetcher } = standIn({
        [at("/")]: { links: [at("/a"), at("/b")] },
        [at("/a")]: { links: [] },
        [at("/b")]: { links: [] }
      })
      const crawler = yield* crawlerWith(fetcher)
      const { crawl, events } = yield* crawled(crawler, crawlOf())
      assert.strictEqual(events.filter((event) => event.type === "crawlPageEnded").length, 3)
      // Each read's events, by their kinds, through the hook each read of events runs inside.
      const reads: Array<ReadonlyArray<string>> = []
      const eachRead: JobQueue.EachRead = (read) =>
        Effect.map(read, (value) => {
          reads.push(Array.isArray(value) ? value.map((event: { readonly _tag: string }) => event._tag) : [])
          return { value, delivered: Effect.void }
        })
      for (const event of events) {
        assert.deepStrictEqual(yield* crawler.event(crawl, event.sequence, { eachRead }), Option.some(event))
      }
      // No read held a page's event but its own.
      assert.isTrue(reads.every((kinds) => kinds.filter((kind) => kind === "ItemEnded").length <= 1))
      const last = events.at(-1)?.sequence ?? 0
      assert.deepStrictEqual(yield* crawler.event(crawl, last + 1), Option.none())
    }).pipe(Effect.scoped))
})
