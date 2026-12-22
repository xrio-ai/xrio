// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, layer } from "@effect/vitest"
import { Effect, Fiber, FileSystem, Layer, Schema, Stream } from "effect"
import {
  type BatchEvent,
  BatchRequest,
  decodeBatchRequest,
  FetchData,
  FetchRequest,
  HttpUrl,
  JobId
} from "xrio-contract"
import { Batcher } from "../src/Batcher.ts"
import { Fetcher } from "../src/Fetcher.ts"
import { ArticleSite, engineLayer, makeArticleSite, unlimited } from "./ArticleSite.ts"
import { start } from "./BatchProcess.ts"
import { closestOf, recordStarts } from "./PolitenessStarts.ts"
import { eventually, unusedPort } from "./Servers.ts"
import { timeScale } from "./TimeScale.ts"

// The browser to test, usually a build of Xrio Browser.
const executablePath = process.env["XRIO_BROWSER_PATH"]

/** A Batch of `urls`, at least one, each page with `timeoutMs`, 30 seconds unless given. */
const batchOf = (urls: ReadonlyArray<HttpUrl>, timeoutMs = 30_000 * timeScale) =>
  new BatchRequest({ urls: Schema.decodeUnknownSync(BatchRequest.fields.urls)(urls), timeoutMs })

/** Every event of a Batch, until it ends. */
const eventsOf = (batch: JobId, after?: number) =>
  Effect.gen(function*() {
    const batcher = yield* Batcher
    return yield* Stream.runCollect(batcher.events(batch, after === undefined ? undefined : { after }))
  })

/** The lines an Engine process printed itself, without its logs. */
const ownLines = <E, R>(lines: Stream.Stream<string, E, R>) =>
  Stream.filter(lines, (line) => /^(batch|ended) /.test(line))

/** The positions of the pages an event list reports ended, in the order it reports them. */
const endedPositions = (events: ReadonlyArray<BatchEvent>) =>
  events.flatMap((event) => event.type === "pageEnded" ? [event.position] : [])

describe.skipIf(executablePath === undefined)("Batcher with a browser", () => {
  layer(engineLayer({ concurrency: 1, keepEndedForMs: 0 }), { excludeTestServices: true, timeout: 120_000 })(
    "on an Engine that keeps no ended job",
    (it) => {
      it.effect("gives a follower that was following as the Batch ended every event to its end", () =>
        Effect.gen(function*() {
          const batcher = yield* Batcher
          const site = yield* ArticleSite
          const urls = ["/article/rivers", "/article/lakes", "/article/seas"].map((path) => site.url("127.0.0.1", path))
          const batch = yield* batcher.submit(batchOf(urls))
          // Following before it ends: one page at a time, the Batch still runs as the first page's event comes.
          const statusAtFirst: Array<string> = []
          const events = yield* Stream.runCollect(
            Stream.tap(batcher.events(batch), (event) =>
              event.sequence === 1
                ? Effect.map(batcher.get(batch), (read) => statusAtFirst.push(read.status))
                : Effect.void)
          )
          assert.deepStrictEqual(statusAtFirst, ["running"])
          assert.deepStrictEqual(
            events.map((event) => event.type === "pageEnded" ? [event.position, event.page.status] : [event.type]),
            [[0, "succeeded"], [1, "succeeded"], [2, "succeeded"], ["batchEnded"]]
          )
          // Ended, it is gone at once: a read of it or of its pages finds nothing, as does a follower that comes after.
          assert.strictEqual((yield* Effect.flip(batcher.get(batch)))._tag, "NotFound")
          assert.strictEqual((yield* Effect.flip(batcher.pages(batch)))._tag, "NotFound")
          assert.strictEqual((yield* Effect.flip(eventsOf(batch)))._tag, "NotFound")
        }))
    }
  )

  layer(engineLayer({ concurrency: 4 }), { excludeTestServices: true, timeout: 120_000 })(
    "and four pages at once",
    (it) => {
      it.effect("gives a Batch's id at once and, once it ends, one result or error per URL, over several Sites", () =>
        Effect.gen(function*() {
          const batcher = yield* Batcher
          const site = yield* ArticleSite
          const nowhere = Schema.decodeSync(HttpUrl)(`http://127.0.0.1:${unusedPort}/`)
          const urls = [
            site.url("127.0.0.1", "/article/rivers"),
            site.url("localhost", "/article/lakes"),
            site.url("127.0.0.1", "/gone"),
            nowhere,
            site.url("localhost", "/article/seas")
          ]
          const batch = yield* batcher.submit(batchOf(urls))
          // Given before any page has ended.
          const submitted = yield* batcher.get(batch)
          assert.strictEqual(submitted.status, "running")
          assert.strictEqual(submitted.pages.total, 5)
          assert.strictEqual(submitted.pages.succeeded + submitted.pages.failed, 0)
          assert.isUndefined(submitted.expiresAt)

          const events = yield* eventsOf(batch)
          assert.sameMembers(endedPositions(events), [0, 1, 2, 3, 4])
          assert.deepStrictEqual(events.at(-1), { type: "batchEnded", sequence: 6, status: "completed" })
          // Each page's event as it ended, numbered in that order.
          assert.deepStrictEqual(events.map((event) => event.sequence), [1, 2, 3, 4, 5, 6])

          const pages = (yield* batcher.pages(batch)).pages
          assert.deepStrictEqual(pages.map((page) => page.url), urls)
          assert.deepStrictEqual(pages.map((page) => page.status), [
            "succeeded",
            "succeeded",
            "succeeded",
            "failed",
            "succeeded"
          ])
          const [rivers, lakes, gone, refused] = pages
          assert.include(rivers?.status === "succeeded" ? rivers.data.markdown : "", "About rivers")
          assert.include(lakes?.status === "succeeded" ? lakes.data.markdown : "", "About lakes")
          // A site's own error page is a result, with its status.
          assert.strictEqual(gone?.status === "succeeded" ? gone.meta.status : 0, 404)
          assert.strictEqual(refused?.status === "failed" ? refused.error.type : "", "navigation_failed")
          assert.isString(refused?.status === "failed" ? refused.error.requestId : undefined)
          // A page's event carries the same result as its page.
          const refusedEvent = events.find((event) => event.type === "pageEnded" && event.position === 3)
          assert.deepStrictEqual(refusedEvent?.type === "pageEnded" ? refusedEvent.page : undefined, refused)
          // Every Fetch in a Fresh Session of its own.
          const sessions = pages.flatMap((page) => page.status === "succeeded" ? [page.meta.session.id] : [])
          assert.strictEqual(new Set(sessions).size, 4)

          const ended = yield* batcher.get(batch)
          assert.strictEqual(ended.status, "completed")
          assert.deepStrictEqual(ended.pages, {
            total: 5,
            queued: 0,
            running: 0,
            succeeded: 4,
            failed: 1,
            cancelled: 0
          })
          const endedAt = ended.endedAt?.epochMilliseconds ?? 0
          assert.strictEqual(ended.expiresAt?.epochMilliseconds, endedAt + 7 * 24 * 60 * 60 * 1_000)

          // A follower can go on after the last event it saw.
          assert.deepStrictEqual(yield* eventsOf(batch, 4), events.slice(4))
        }))

      it.effect("keeps a refused page with its error, when the request asks for it", () =>
        Effect.gen(function*() {
          const batcher = yield* Batcher
          const site = yield* ArticleSite
          // One attempt, which the Retry Rules do not act on, and a Retry-After of 0 that holds the Site for none.
          const batch = yield* batcher.submit(
            yield* decodeBatchRequest({
              urls: [site.url("127.0.0.1", "/limited?s=0")],
              blockedPage: true,
              retryRules: { blocked: [] },
              timeoutMs: 30_000 * timeScale
            })
          )
          const events = yield* eventsOf(batch)
          const [refused] = (yield* batcher.pages(batch)).pages
          const error = refused?.status === "failed" ? refused.error : undefined
          assert.strictEqual(error?.type, "blocked")
          assert.strictEqual(error?.details?.["status"], 429)
          // Read back from the Batch's store, the page decodes as a result's content.
          const refusedPage = yield* Schema.decodeUnknownEffect(FetchData)(error?.details?.["page"])
          assert.include(refusedPage.markdown ?? "", "Too many requests")
          // And how its Fetch ran beside the error, kept with it.
          const meta = refused?.status === "failed" ? refused.meta : undefined
          assert.strictEqual(meta?.attempts, 1)
          assert.isAbove(meta?.cost.browserMs ?? 0, 0)
          const ended = events.find((event) => event.type === "pageEnded")
          assert.deepStrictEqual(ended?.type === "pageEnded" ? ended.page : undefined, refused)
        }))

      it.effect("runs each page's script, and keeps its value in the page's stored outcome", () =>
        Effect.gen(function*() {
          const batcher = yield* Batcher
          const site = yield* ArticleSite
          const urls = [site.url("127.0.0.1", "/article/rivers"), site.url("localhost", "/article/lakes")]
          const batch = yield* batcher.submit(
            new BatchRequest({
              urls: Schema.decodeUnknownSync(BatchRequest.fields.urls)(urls),
              timeoutMs: 30_000 * timeScale,
              actions: [{ type: "script", code: "return [location.host, location.pathname]" }]
            })
          )
          yield* eventsOf(batch)
          const pages = (yield* batcher.pages(batch)).pages
          const expected: ReadonlyArray<unknown> = urls.map((url) => [
            { index: 0, value: [new URL(url).host, new URL(url).pathname] }
          ])
          assert.deepStrictEqual(
            pages.map((page): unknown => page.status === "succeeded" ? page.data.scripts : page.status),
            expected
          )
        }))

      it.effect("reports each page as it ends, while the others are still fetched", () =>
        Effect.gen(function*() {
          const batcher = yield* Batcher
          const site = yield* ArticleSite
          const batch = yield* batcher.submit(batchOf([
            site.url("127.0.0.1", "/article/slow?ms=3000"),
            site.url("localhost", "/article/quick")
          ]))
          const [first] = yield* Stream.runCollect(Stream.take(batcher.events(batch), 1))
          assert.strictEqual(first?.type === "pageEnded" ? first.position : -1, 1)
          // The slow page had not ended when the quick one was reported.
          assert.strictEqual((yield* batcher.pages(batch)).pages[0]?.status, "running")
          assert.deepStrictEqual(endedPositions(yield* eventsOf(batch)), [1, 0])
        }))

      it.effect("gives each page the request's actions and wait condition, as a Fetch of its URL has them", () =>
        Effect.gen(function*() {
          const batcher = yield* Batcher
          const site = yield* ArticleSite
          const urls = [site.url("127.0.0.1", "/acts"), site.url("localhost", "/acts")]
          const request = yield* decodeBatchRequest({
            urls,
            timeoutMs: 30_000 * timeScale,
            actions: [{ type: "click", selector: "#reveal" }],
            waitFor: { type: "selector", selector: "#revealed" }
          })
          const batch = yield* batcher.submit(request)
          yield* eventsOf(batch)
          const pages = (yield* batcher.pages(batch)).pages
          assert.deepStrictEqual(pages.map((page) => page.url), urls)
          // A page not clicked never shows the paragraph, and one read without
          // waiting for it is read as soon as the click ends, well within the
          // second before it shows.
          for (const page of pages) {
            assert.strictEqual(page.status, "succeeded", JSON.stringify(page))
            assert.include(page.status === "succeeded" ? page.data.markdown : "", "Shown after the click")
          }
        }))

      it.effect("finds no Batch that was never submitted", () =>
        Effect.gen(function*() {
          const batcher = yield* Batcher
          const missing = JobId.make("00000000-0000-0000-0000-000000000000")
          assert.strictEqual((yield* Effect.flip(batcher.get(missing)))._tag, "NotFound")
          assert.strictEqual((yield* Effect.flip(batcher.pages(missing)))._tag, "NotFound")
          assert.strictEqual((yield* Effect.flip(batcher.cancel(missing)))._tag, "NotFound")
          assert.strictEqual((yield* Effect.flip(Stream.runCollect(batcher.events(missing))))._tag, "NotFound")
        }))
    }
  )

  layer(engineLayer({ concurrency: 1 }), { excludeTestServices: true, timeout: 120_000 })(
    "and one page at a time",
    (it) => {
      it.effect("cancels a Batch: the page being fetched stops, and the pages left never start", () =>
        Effect.gen(function*() {
          const batcher = yield* Batcher
          const site = yield* ArticleSite
          const left = Array.from({ length: 3 }, (_, index) => site.url("localhost", `/article/left-${index}`))
          // Its first page never ends, and holds the Engine's one place.
          const batch = yield* batcher.submit(batchOf([site.url("127.0.0.1", "/stalled"), ...left]))
          yield* eventually(() => site.visits.some((visit) => visit.path === "/stalled"), "20 seconds")
          yield* batcher.cancel(batch)

          const cancelled = yield* batcher.get(batch)
          assert.strictEqual(cancelled.status, "cancelled")
          assert.deepStrictEqual(cancelled.pages, {
            total: 4,
            queued: 0,
            running: 0,
            succeeded: 0,
            failed: 0,
            cancelled: 4
          })
          assert.deepStrictEqual((yield* batcher.pages(batch)).pages.map((batchPage) => batchPage.status), [
            "cancelled",
            "cancelled",
            "cancelled",
            "cancelled"
          ])
          // No page ended, so the Batch's one event is its end.
          assert.deepStrictEqual(yield* eventsOf(batch), [{ type: "batchEnded", sequence: 1, status: "cancelled" }])

          // The stalled page's Session closed, and with it its connection.
          const stalled = site.visits.find((visit) => visit.path === "/stalled")
          yield* eventually(() => stalled?.closedAt !== undefined, "5 seconds")
          // The pages that had not started never do.
          yield* Effect.sleep("2 seconds")
          assert.deepStrictEqual(site.visits.map((visit) => visit.path), ["/stalled"])
          // Cancelling it again leaves it as it is.
          yield* batcher.cancel(batch)
          assert.deepStrictEqual(yield* batcher.get(batch), cancelled)
        }))
    }
  )

  // One page of a Site in flight at a time, a second apart.
  const intervalMs = 1_000
  layer(engineLayer({ concurrency: 4, siteLimits: { ...unlimited, maxInFlight: 1, intervalMs } }), {
    excludeTestServices: true,
    timeout: 120_000
  })("and one page of a Site in flight at a time", (it) => {
    it.effect("keeps a Batch's pages to their Sites' politeness limits, each Site to its own", () =>
      Effect.gen(function*() {
        const batcher = yield* Batcher
        const site = yield* ArticleSite
        // The other Site's pages come last, and start while the first
        // Site's wait for their turns.
        const urls = ["near-0", "near-1", "near-2", "near-3", "far-0", "far-1"].map((name) =>
          site.url(name.startsWith("near") ? "127.0.0.1" : "localhost", `/article/${name}?ms=300`)
        )
        const batch = yield* batcher.submit(batchOf(urls))
        yield* eventsOf(batch)
        assert.deepStrictEqual((yield* batcher.get(batch)).pages.succeeded, 6)

        for (const host of ["127.0.0.1", "localhost"]) {
          const visits = site.visits.filter((visit) => visit.host === host)
          assert.strictEqual(visits.length, host === "127.0.0.1" ? 4 : 2)
          for (const [index, visit] of visits.entries()) {
            const previous = visits[index - 1]
            if (previous === undefined) continue
            // One at a time: each arrived once the one before it was answered,
            // and a second or more after the one before it.
            assert.isAtLeast(visit.arrivedAt, previous.answeredAt ?? Infinity)
            assert.isAtLeast(visit.arrivedAt - previous.arrivedAt, intervalMs - 50)
          }
        }
        // The other Site's pages did not wait for this one's.
        const near = site.visits.filter((visit) => visit.host === "127.0.0.1")
        const far = site.visits.filter((visit) => visit.host === "localhost")
        assert.isBelow(far[0]?.arrivedAt ?? Infinity, near[1]?.arrivedAt ?? 0)
        assert.isBelow(far[1]?.arrivedAt ?? Infinity, near[2]?.arrivedAt ?? 0)
      }))
  })

  // The per-Site limits as they are by default: none. The Engine's fibers record their requests' starts. The Engine
  // keeps no floor of free space, so that the job queue's room for each page running cannot hold the four pages back
  // one after another: it holds a page back, until one running ends, while the disk's room above the floor lacks
  // what each page running may write, and the temporary folder its state directory is in, which
  // other tests write to as well, can be small, as CI's 2 GiB in memory is: with 700 MB of that taken, the floor of
  // 1 GiB let one page run at a time. The floor's holds are the job queue's own tests'.
  const batchStarts = recordStarts()
  layer(engineLayer({ concurrency: 4, siteLimits: {}, minFreeBytes: 0 }).pipe(Layer.provide(batchStarts.layer)), {
    excludeTestServices: true,
    timeout: 120_000
  })(
    "and the default per-Site limits",
    (it) => {
      it.effect("loads a Batch's pages of one Site at once, with no interval and no limit in flight", () =>
        Effect.gen(function*() {
          const batcher = yield* Batcher
          const site = yield* ArticleSite
          const answerMs = 3_000 * timeScale
          const urls = ["a", "b", "c", "d"].map((name) => site.url("127.0.0.1", `/article/${name}?ms=${answerMs}`))
          const batch = yield* batcher.submit(batchOf(urls))
          yield* eventsOf(batch)
          assert.strictEqual((yield* batcher.get(batch)).pages.succeeded, 4)
          // All four reached the Site before it answered any: more than two
          // in flight at once, with no second between their starts.
          assert.strictEqual(site.visits.length, 4)
          const firstAnswer = Math.min(...site.visits.map((visit) => visit.answeredAt ?? Infinity))
          for (const visit of site.visits) assert.isBelow(visit.arrivedAt, firstAnswer, visit.path)
          // And with no second between their starts: under the former interval, none came closer than 990 ms.
          assert.strictEqual(batchStarts.starts.length, 4)
          assert.isBelow(closestOf(batchStarts.starts), 900, JSON.stringify(batchStarts.starts))
        }))
    }
  )

  // One page of a Site in flight at a time, with Retry-After honored in
  // full; each case in an Engine of its own, since each holds 127.0.0.1.
  const honoringRetryAfter = { maxInFlight: 1, intervalMs: 0, backoffMs: 0, maxBackoffMs: 0, honorRetryAfter: true }
  layer(engineLayer({ concurrency: 4, siteLimits: honoringRetryAfter }), {
    excludeTestServices: true,
    timeout: 120_000
  })("and a Site held past its pages' time", (it) => {
    it.effect("fetches each page of the held Site once its hold ends, and the other Site's meanwhile", () =>
      Effect.gen(function*() {
        const batcher = yield* Batcher
        const site = yield* ArticleSite
        const retryAfterMs = 6_000 * timeScale
        // Less time for each page than the hold lasts.
        const timeoutMs = 2_000 * timeScale
        const urls = [
          site.url("127.0.0.1", `/limited?s=${retryAfterMs / 1_000}`),
          ...["near-0", "near-1"].map((name) => site.url("127.0.0.1", `/article/${name}`)),
          site.url("localhost", "/article/far")
        ]
        const batch = yield* batcher.submit(batchOf(urls, timeoutMs))
        yield* eventsOf(batch)

        const pages = (yield* batcher.pages(batch)).pages
        assert.deepStrictEqual(pages.map((page) => page.status), ["failed", "succeeded", "succeeded", "succeeded"])
        assert.strictEqual(pages[0]?.status === "failed" ? pages[0].error.type : "", "blocked")
        const limited = site.visits.find((visit) => visit.path === "/limited")
        const near = site.visits.filter((visit) => visit.path.startsWith("/article/near"))
        const far = site.visits.find((visit) => visit.path === "/article/far")
        // The held Site's pages waited for the hold, and the other's did not.
        for (const visit of near) {
          assert.isAtLeast(visit.arrivedAt - (limited?.answeredAt ?? Infinity), retryAfterMs - 50)
        }
        assert.isBelow(far?.arrivedAt ?? Infinity, near[0]?.arrivedAt ?? 0)
      }))
  })

  layer(engineLayer({ concurrency: 4, siteLimits: honoringRetryAfter }), {
    excludeTestServices: true,
    timeout: 120_000
  })("and a Site held after a page of it was claimed", (it) => {
    it.effect("hands the page back to the queue, and fetches it once the hold ends", () =>
      Effect.gen(function*() {
        const batcher = yield* Batcher
        const fetcher = yield* Fetcher
        const site = yield* ArticleSite
        const retryAfterMs = 10_000 * timeScale
        // A Fetch beside the Batch holds the Site's one place, and draws a
        // 429 a second after it asks.
        const limited = site.url("127.0.0.1", `/limited?s=${retryAfterMs / 1_000}&ms=${1_000 * timeScale}`)
        const limiting = yield* Effect.forkChild(
          Effect.exit(
            fetcher.fetch(Schema.decodeUnknownSync(FetchRequest)({ url: limited, timeoutMs: 4_000 * timeScale }))
          )
        )
        yield* eventually(() => site.visits.some((visit) => visit.path === "/limited"), "20 seconds")
        // The Batch's page of that Site is claimed before the 429 comes, as
        // no page of the Batch holds the Site, and then finds it held past
        // its time once the Fetch's place is free.
        const urls = [site.url("127.0.0.1", "/article/near"), site.url("localhost", "/article/far")]
        const batch = yield* batcher.submit(batchOf(urls, 5_000 * timeScale))
        yield* eventsOf(batch)
        yield* Fiber.join(limiting)

        assert.deepStrictEqual((yield* batcher.pages(batch)).pages.map((page) => page.status), [
          "succeeded",
          "succeeded"
        ])
        const refused = site.visits.find((visit) => visit.path === "/limited")
        const near = site.visits.filter((visit) => visit.path === "/article/near")
        const far = site.visits.find((visit) => visit.path === "/article/far")
        // Asked for once, after the hold.
        assert.strictEqual(near.length, 1)
        assert.isAtLeast((near[0]?.arrivedAt ?? 0) - (refused?.answeredAt ?? Infinity), retryAfterMs - 50)
        assert.isBelow(far?.arrivedAt ?? Infinity, near[0]?.arrivedAt ?? 0)
      }))
  })

  layer(engineLayer({ concurrency: 4, siteLimits: honoringRetryAfter }), {
    excludeTestServices: true,
    timeout: 120_000
  })("and a Site held while a Batch is cancelled", (it) => {
    it.effect("cancels the pages that wait for their Site's hold, which then never start", () =>
      Effect.gen(function*() {
        const batcher = yield* Batcher
        const site = yield* ArticleSite
        const left = Array.from({ length: 3 }, (_, index) => site.url("127.0.0.1", `/article/left-${index}`))
        const batch = yield* batcher.submit(
          batchOf([site.url("127.0.0.1", "/limited?s=300"), ...left], 2_000 * timeScale)
        )
        // Once the 429's page has ended, the others wait for the hold.
        yield* Stream.runHead(batcher.events(batch))
        assert.deepStrictEqual((yield* batcher.get(batch)).pages.queued, 3)
        yield* batcher.cancel(batch)

        assert.deepStrictEqual((yield* batcher.pages(batch)).pages.map((page) => page.status), [
          "failed",
          "cancelled",
          "cancelled",
          "cancelled"
        ])
        yield* Effect.sleep("2 seconds")
        assert.deepStrictEqual(site.visits.map((visit) => visit.path), ["/limited"])
      }))
  })

  layer(NodeServices.layer, { excludeTestServices: true, timeout: 180_000 })("and an Engine that is killed", (it) => {
    it.effect("finishes a Batch whose Engine was killed in the middle of a page, in the next Engine", () =>
      Effect.gen(function*() {
        const site = yield* makeArticleSite
        const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
        const echo = site.url("127.0.0.1", "/trace")
        const urls = [
          site.url("127.0.0.1", "/article/first"),
          site.url("127.0.0.1", "/held"),
          site.url("127.0.0.1", "/article/last")
        ]

        // The first Engine fetches one page at a time, and is killed while the
        // site holds the second.
        const before = yield* Effect.scoped(Effect.gen(function*() {
          const engine = yield* start(directory, echo, ["submit", ...urls])
          const lines: Array<string> = []
          yield* Effect.forkScoped(
            Stream.runForEach(ownLines(engine.lines), (line) => Effect.sync(() => lines.push(line)))
          )
          yield* eventually(() => site.visits.some((visit) => visit.path === "/held"), "60 seconds")
          yield* engine.handle.kill({ killSignal: "SIGKILL" })
          return lines
        }))
        assert.deepStrictEqual(before.slice(1), ["ended 0 succeeded"])
        const batch = (before[0] ?? "").replace(/^batch /, "")

        // The next fetches the page left, and the held one again once its
        // lease runs out, in an order that depends on how soon it starts.
        const after = yield* Effect.scoped(Effect.gen(function*() {
          const engine = yield* start(directory, echo, ["resume", batch])
          const lines = yield* Stream.runCollect(ownLines(engine.lines))
          return { lines, exit: yield* Effect.exit(engine.handle.exitCode) }
        }))
        // Its events start from the Batch's first, which the first Engine recorded.
        assert.strictEqual(after.lines[1], "ended 0 succeeded")
        assert.sameMembers(after.lines.slice(2), ["ended 1 succeeded", "ended 2 succeeded"])
        assert.strictEqual(after.exit._tag, "Success")
        // The held page was asked for once by each Engine, the others once.
        assert.deepStrictEqual(
          site.visits.map((visit) => visit.path).toSorted(),
          ["/article/first", "/article/last", "/held", "/held"]
        )
      }).pipe(Effect.scoped))
  })
})
