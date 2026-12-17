// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, layer } from "@effect/vitest"
import { Effect, Exit, Fiber, FileSystem, Layer, Schema, Stream } from "effect"
import { type CrawlPage, CrawlRequest, FetchRequest, type HttpUrl, JobId } from "xrio-contract"
import { Crawler } from "../src/Crawler.ts"
import { Fetcher } from "../src/Fetcher.ts"
import { ArticleSite, engineLayer, makeArticleSite, unlimited } from "./ArticleSite.ts"
import { start } from "./CrawlProcess.ts"
import { closestOf, recordStarts } from "./PolitenessStarts.ts"
import { eventually } from "./Servers.ts"
import { timeScale } from "./TimeScale.ts"

// The browser to test, usually a build of Xrio Browser.
const executablePath = process.env["XRIO_BROWSER_PATH"]

/** A Crawl from `url`, each page with 30 seconds, as `fields` add to it. */
const crawlFrom = (url: HttpUrl, fields: Partial<ConstructorParameters<typeof CrawlRequest>[0]> = {}) =>
  new CrawlRequest({ url, timeoutMs: 30_000 * timeScale, ...fields })

/** Runs a Crawl to its end, and gives its pages, each read in a part of its own. */
const crawled = (request: CrawlRequest) =>
  Effect.gen(function*() {
    const crawler = yield* Crawler
    const crawl = yield* crawler.submit(request)
    yield* Stream.runDrain(crawler.events(crawl))
    const pages: Array<CrawlPage> = []
    let part = yield* crawler.pages(crawl)
    pages.push(...part.pages)
    while (part.next !== undefined) {
      part = yield* crawler.pages(crawl, { cursor: part.next })
      pages.push(...part.pages)
    }
    return { crawl, pages, summary: yield* crawler.get(crawl) }
  })

/** Each page as its path, depth and status, and its reason when skipped. */
const brief = (pages: ReadonlyArray<CrawlPage>) =>
  pages.map((page) => [
    new URL(page.url).pathname,
    page.depth,
    page.status === "skipped" ? `skipped ${page.reason}` : page.status
  ])

/** The lines an Engine process printed itself, without its logs. */
const ownLines = <E, R>(lines: Stream.Stream<string, E, R>) =>
  Stream.filter(lines, (line) => /^(crawl|ended) /.test(line))

describe.skipIf(executablePath === undefined)("Crawler with a browser", () => {
  layer(engineLayer({ concurrency: 4 }), { excludeTestServices: true, timeout: 120_000 })(
    "and four pages at once",
    (it) => {
      it.effect("follows a page's links within robots.txt, and requests a redirect's target once, as a page of its own", () =>
        Effect.gen(function*() {
          const site = yield* ArticleSite
          const { pages, summary } = yield* crawled(
            crawlFrom(site.url("127.0.0.1", "/links?to=/article/a,/moved/article/b,/private/c,/article/b"))
          )
          assert.deepStrictEqual(brief(pages), [
            ["/links", 0, "succeeded"],
            ["/article/a", 1, "succeeded"],
            ["/moved/article/b", 1, "skipped redirected"],
            ["/article/b", 1, "succeeded"]
          ])
          const moved = pages[2]
          assert.strictEqual(
            moved?.status === "skipped" ? moved.redirectedTo : undefined,
            site.url("127.0.0.1", "/article/b")
          )
          // What the redirected page's Fetch cost is kept with it.
          assert.isAbove(moved?.status === "skipped" ? moved.meta?.cost.browserMs ?? 0 : 0, 0)
          assert.deepStrictEqual([summary.status, summary.pages.succeeded, summary.pages.skipped], ["completed", 3, 1])
          // The target was asked for once, never from the page that redirected; nothing robots.txt disallows was.
          assert.deepStrictEqual(
            site.visits.map((visit) => visit.path).filter((path) => path !== "/robots.txt").toSorted(),
            ["/article/a", "/article/b", "/links", "/moved/article/b"]
          )
          assert.lengthOf(site.visits.filter((visit) => visit.path === "/robots.txt"), 1)
        }))
    }
  )

  // One page of a Site in flight at a time, a second apart.
  const intervalMs = 1_000
  layer(engineLayer({ concurrency: 4, siteLimits: { ...unlimited, maxInFlight: 1, intervalMs } }), {
    excludeTestServices: true,
    timeout: 120_000
  })("and one page of a Site in flight at a time", (it) => {
    it.effect("keeps a Crawl that ignores robots.txt to its Site's politeness limits, and reads no robots.txt", () =>
      Effect.gen(function*() {
        const site = yield* ArticleSite
        const { pages } = yield* crawled(
          crawlFrom(site.url("127.0.0.1", "/links?to=/private/a,/private/b,/private/c"), { ignoreRobotsTxt: true })
        )
        assert.deepStrictEqual(pages.map((page) => page.status), ["succeeded", "succeeded", "succeeded", "succeeded"])
        assert.deepStrictEqual(site.visits.map((visit) => visit.path), [
          "/links",
          "/private/a",
          "/private/b",
          "/private/c"
        ])
        for (const [index, visit] of site.visits.entries()) {
          const previous = site.visits[index - 1]
          if (previous === undefined) continue
          // One at a time, a second or more after the one before it.
          assert.isAtLeast(visit.arrivedAt, previous.answeredAt ?? Infinity)
          assert.isAtLeast(visit.arrivedAt - previous.arrivedAt, intervalMs - 50)
        }
      }))
  })

  // The per-Site limits as they are by default: none. The Engine's fibers record their requests' starts.
  const crawlStarts = recordStarts()
  layer(engineLayer({ concurrency: 4, siteLimits: {} }).pipe(Layer.provide(crawlStarts.layer)), {
    excludeTestServices: true,
    timeout: 120_000
  })(
    "and the default per-Site limits",
    (it) => {
      it.effect("loads a Crawl's pages of one Site at once, with no interval and no limit in flight", () =>
        Effect.gen(function*() {
          const site = yield* ArticleSite
          const answerMs = 3_000 * timeScale
          const linked = ["a", "b", "c"].map((name) => `/article/${name}?ms=${answerMs}`)
          const { pages } = yield* crawled(
            crawlFrom(site.url("127.0.0.1", `/links?to=${encodeURIComponent(linked.join(","))}`), {
              ignoreRobotsTxt: true
            })
          )
          assert.deepStrictEqual(pages.map((page) => page.status), ["succeeded", "succeeded", "succeeded", "succeeded"])
          // The three linked pages all reached the Site before it answered any
          // of them: three in flight at once, with no second between their starts.
          const articles = site.visits.filter((visit) => visit.path.startsWith("/article/"))
          assert.strictEqual(articles.length, 3)
          const firstAnswer = Math.min(...articles.map((visit) => visit.answeredAt ?? Infinity))
          for (const visit of articles) assert.isBelow(visit.arrivedAt, firstAnswer, visit.path)
          // And with no second between the linked pages' starts, each a page of the job the Engine's fibers run: under
          // the former interval, none came closer than 990 ms.
          const linkedStarts = crawlStarts.starts.slice(-3)
          assert.strictEqual(linkedStarts.length, 3)
          assert.isBelow(closestOf(linkedStarts), 900, JSON.stringify(crawlStarts.starts))
        }))
    }
  )

  // One page of a Site in flight at a time, with Retry-After not honored, as by default.
  layer(engineLayer({ concurrency: 4, siteLimits: { maxInFlight: 1, intervalMs: 0, backoffMs: 0, maxBackoffMs: 0 } }), {
    excludeTestServices: true,
    timeout: 120_000
  })("and a Site that asks with Retry-After for a wait that is not honored", (it) => {
    it.effect("fetches the Crawl's pages of the Site without waiting for the time its 429 asks for", () =>
      Effect.gen(function*() {
        const fetcher = yield* Fetcher
        const site = yield* ArticleSite
        const retryAfterMs = 10_000 * timeScale
        const limited = site.url("127.0.0.1", `/limited?s=${retryAfterMs / 1_000}`)
        const refusal = yield* Effect.exit(
          fetcher.fetch(Schema.decodeUnknownSync(FetchRequest)({ url: limited, timeoutMs: 4_000 * timeScale }))
        )
        assert.isTrue(Exit.isFailure(refusal))
        const { pages, summary } = yield* crawled(
          crawlFrom(site.url("127.0.0.1", "/links?to=/article/near"), {
            ignoreRobotsTxt: true,
            timeoutMs: 5_000 * timeScale
          })
        )

        assert.deepStrictEqual(brief(pages), [["/links", 0, "succeeded"], ["/article/near", 1, "succeeded"]])
        assert.deepStrictEqual([summary.status, summary.pages.succeeded, summary.pages.failed], ["completed", 2, 0])
        const refused = site.visits.find((visit) => visit.path === "/limited")
        const startPage = site.visits.find((visit) => visit.path === "/links")
        assert.isBelow((startPage?.arrivedAt ?? Infinity) - (refused?.answeredAt ?? 0), retryAfterMs / 2)
      }))
  })

  // One page of a Site in flight at a time, with Retry-After honored in full, as a Batch's case of a held Site has it.
  const honoringRetryAfter = { maxInFlight: 1, intervalMs: 0, backoffMs: 0, maxBackoffMs: 0, honorRetryAfter: true }
  layer(engineLayer({ concurrency: 4, siteLimits: honoringRetryAfter }), {
    excludeTestServices: true,
    timeout: 120_000
  })("and a Site held after a page of it was claimed", (it) => {
    it.effect("hands the page back to the queue, and fetches it once the hold ends, and the pages it links to after", () =>
      Effect.gen(function*() {
        const fetcher = yield* Fetcher
        const site = yield* ArticleSite
        const retryAfterMs = 10_000 * timeScale
        // A Fetch beside the Crawl holds the Site's one place, and draws a 429 a second after it asks.
        const limited = site.url("127.0.0.1", `/limited?s=${retryAfterMs / 1_000}&ms=${1_000 * timeScale}`)
        const limiting = yield* Effect.forkChild(
          Effect.exit(
            fetcher.fetch(Schema.decodeUnknownSync(FetchRequest)({ url: limited, timeoutMs: 4_000 * timeScale }))
          )
        )
        yield* eventually(() => site.visits.some((visit) => visit.path === "/limited"), "20 seconds")
        // The Crawl's start page is claimed before the 429 comes, as no page of the Crawl holds the Site, and then
        // finds it held past its time once the Fetch's place is free. It reads no robots.txt, whose read beside the
        // hold is not what this case is about.
        const { pages, summary } = yield* crawled(
          crawlFrom(site.url("127.0.0.1", "/links?to=/article/near"), {
            ignoreRobotsTxt: true,
            timeoutMs: 5_000 * timeScale
          })
        )
        yield* Fiber.join(limiting)

        assert.deepStrictEqual(brief(pages), [["/links", 0, "succeeded"], ["/article/near", 1, "succeeded"]])
        assert.deepStrictEqual([summary.status, summary.pages.succeeded, summary.pages.failed], ["completed", 2, 0])
        const refused = site.visits.find((visit) => visit.path === "/limited")
        const startPage = site.visits.filter((visit) => visit.path === "/links")
        // Asked for once, after the hold, and the page it links to after it.
        assert.strictEqual(startPage.length, 1)
        assert.isAtLeast((startPage[0]?.arrivedAt ?? 0) - (refused?.answeredAt ?? Infinity), retryAfterMs - 50)
        assert.deepStrictEqual(
          site.visits.map((visit) => visit.path).filter((path) => path !== "/limited"),
          ["/links", "/article/near"]
        )
      }))
  })

  layer(NodeServices.layer, { excludeTestServices: true, timeout: 180_000 })("and an Engine that is killed", (it) => {
    it.effect("finishes a Crawl whose Engine was killed in the middle of a page, each page ended once and requested again only if it was in flight", () =>
      Effect.gen(function*() {
        const site = yield* makeArticleSite
        const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
        const echo = site.url("127.0.0.1", "/trace")
        const startUrl = site.url("127.0.0.1", "/links?to=/article/first,/held,/article/last")

        // The first Engine fetches one page at a time, and is killed while the site holds /held.
        const before = yield* Effect.scoped(Effect.gen(function*() {
          const engine = yield* start(directory, echo, ["submit", startUrl])
          const lines: Array<string> = []
          yield* Effect.forkScoped(
            Stream.runForEach(ownLines(engine.lines), (line) => Effect.sync(() => lines.push(line)))
          )
          // Killed once the page's request is held and the Engine has written the lines of the two pages before it,
          // which closing the reader of its output would otherwise lose, though the Engine kept the pages.
          yield* eventually(
            () =>
              site.visits.some((visit) => visit.path === "/held") &&
              lines.includes("ended 1 succeeded /article/first"),
            "60 seconds"
          )
          yield* engine.handle.kill({ killSignal: "SIGKILL" })
          return lines
        }))
        assert.deepStrictEqual(before.slice(1), ["ended 0 succeeded /links", "ended 1 succeeded /article/first"])
        const crawl = JobId.make((before[0] ?? "").replace(/^crawl /, ""))
        const endedBefore = site.visits.filter((visit) => visit.path !== "/robots.txt").map((visit) => visit.path)

        // The next fetches the page in flight again, once its lease runs out, and the one left.
        const after = yield* Effect.scoped(Effect.gen(function*() {
          const engine = yield* start(directory, echo, ["resume", crawl])
          const lines = yield* Stream.runCollect(ownLines(engine.lines))
          return { lines, exit: yield* Effect.exit(engine.handle.exitCode) }
        }))
        // Its events start from the Crawl's first, which the first Engine recorded, each page ended once.
        assert.deepStrictEqual(after.lines.slice(1, 3), [
          "ended 0 succeeded /links",
          "ended 1 succeeded /article/first"
        ])
        assert.sameMembers(after.lines.slice(3), ["ended 2 succeeded /held", "ended 3 succeeded /article/last"])
        assert.strictEqual(after.exit._tag, "Success")
        const asked = (path: string) => site.visits.filter((visit) => visit.path === path).length
        // Each page that had ended before the kill was asked for once; the one in flight then, at most twice.
        assert.deepStrictEqual(endedBefore, ["/links", "/article/first", "/held"])
        assert.deepStrictEqual([asked("/links"), asked("/article/first"), asked("/article/last")], [1, 1, 1])
        assert.isAtMost(asked("/held"), 2)
      }).pipe(Effect.scoped))
  })
})
