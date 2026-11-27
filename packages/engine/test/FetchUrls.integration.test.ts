// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, layer } from "@effect/vitest"
import { FetchUrlsRequest, HttpUrl } from "@xrio/contract"
import { Clock, Effect, Schema } from "effect"
import { Fetcher } from "../src/Fetcher.ts"
import { ArticleSite, engineLayer, unlimited } from "./ArticleSite.ts"
import { unusedPort } from "./Servers.ts"
import { timeScale } from "./TimeScale.ts"

// The browser to test, usually a build of Xrio Browser.
const executablePath = process.env["XRIO_BROWSER_PATH"]

/** A request for `urls`, at least one, each page with `timeoutMs`, 30 seconds unless given. */
const requestOf = (urls: ReadonlyArray<string>, timeoutMs = 30_000 * timeScale) =>
  new FetchUrlsRequest({ urls: Schema.decodeUnknownSync(FetchUrlsRequest.fields.urls)(urls), timeoutMs })

describe.skipIf(executablePath === undefined)("Fetcher.fetchUrls with a browser", () => {
  layer(engineLayer(), { excludeTestServices: true, timeout: 120_000 })("and no politeness limits", (it) => {
    it.effect(
      "gives one page per URL, in order, each with its result or its error, and each in a Fresh Session of its own",
      () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher
          const site = yield* ArticleSite
          const urls = [
            site.url("127.0.0.1", "/article/rivers"),
            site.url("localhost", "/article/lakes"),
            site.url("127.0.0.1", "/gone"),
            // Nothing listens there.
            Schema.decodeSync(HttpUrl)(`http://127.0.0.1:${unusedPort}/`),
            // A private address the Guard refuses.
            Schema.decodeSync(HttpUrl)("http://10.0.0.1/"),
            site.url("localhost", "/article/seas")
          ]
          const { data: { pages }, meta } = yield* fetcher.fetchUrls(requestOf(urls), { requestId: "request of all" })
          // The request's own id, which no page's is: each page's Fetch has its own.
          assert.deepStrictEqual(meta, { requestId: "request of all" })
          assert.deepStrictEqual(pages.map((page) => page.url), urls)
          assert.deepStrictEqual(pages.map((page) => page.status), [
            "succeeded",
            "succeeded",
            "succeeded",
            "failed",
            "failed",
            "succeeded"
          ])
          const [rivers, lakes, gone, unreachable, forbidden, seas] = pages
          assert.include(rivers?.status === "succeeded" ? rivers.data.markdown : "", "About rivers")
          assert.include(lakes?.status === "succeeded" ? lakes.data.markdown : "", "About lakes")
          assert.include(seas?.status === "succeeded" ? seas.data.markdown : "", "About seas")
          // A site's own error page is a result, with its status.
          assert.strictEqual(gone?.status === "succeeded" ? gone.meta.status : 0, 404)
          // One page's failure is its own, and leaves the others' results.
          assert.strictEqual(unreachable?.status === "failed" ? unreachable.error.type : "", "navigation_failed")
          assert.strictEqual(forbidden?.status === "failed" ? forbidden.error.type : "", "forbidden_target")
          // Each page has a request id of its own, which its error keeps.
          const requestIds = pages.map((page) =>
            page.status === "succeeded" ? page.meta.requestId : page.error.requestId
          )
          assert.strictEqual(new Set(requestIds).size, urls.length)
          assert.notInclude(requestIds, undefined)
          // Each page in a Fresh Session of its own.
          const sessions = pages.flatMap((page) => page.status === "succeeded" ? [page.meta.session.id] : [])
          assert.strictEqual(new Set(sessions).size, 4)
        })
    )

    it.effect(
      "fetches the pages side by side, and a page that runs out of time leaves the others' results, within the request's time",
      () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher
          const site = yield* ArticleSite
          const timeoutMs = 10_000 * timeScale
          const startedAt = yield* Clock.currentTimeMillis
          const { data: { pages } } = yield* fetcher.fetchUrls(requestOf([
            site.url("127.0.0.1", "/stalled"),
            site.url("127.0.0.1", "/article/slow-near?ms=2000"),
            site.url("localhost", "/article/slow-far?ms=2000")
          ], timeoutMs))
          const tookMs = (yield* Clock.currentTimeMillis) - startedAt
          assert.deepStrictEqual(pages.map((page) => page.status), ["failed", "succeeded", "succeeded"])
          const [stalled] = pages
          assert.strictEqual(stalled?.status === "failed" ? stalled.error.type : "", "timeout")
          // Every page ran within the request's time, from its start, and
          // only that page ran out of it.
          assert.isBelow(tookMs, timeoutMs + 1_000 * timeScale)
          // Side by side: both slow pages had arrived before either was answered.
          const slow = site.visits.filter((visit) => visit.path.startsWith("/article/slow-"))
          assert.strictEqual(slow.length, 2)
          const firstAnswer = Math.min(...slow.map((visit) => visit.answeredAt ?? Infinity))
          for (const visit of slow) assert.isBelow(visit.arrivedAt, firstAnswer)
        })
    )
  })

  // One page of a Site in flight at a time, a second apart.
  const intervalMs = 1_000
  layer(engineLayer({ siteLimits: { ...unlimited, maxInFlight: 1, intervalMs } }), {
    excludeTestServices: true,
    timeout: 120_000
  })(
    "and one page of a Site in flight at a time",
    (it) => {
      it.effect("keeps the pages of each Site to its politeness limits, and the other Site's go on meanwhile", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher
          const site = yield* ArticleSite
          // The other Site's pages come last, and start while the first
          // Site's wait for their turns.
          const urls = ["near-0", "near-1", "near-2", "near-3", "far-0", "far-1"].map((name) =>
            site.url(name.startsWith("near") ? "127.0.0.1" : "localhost", `/article/${name}?ms=300`)
          )
          const { data: { pages } } = yield* fetcher.fetchUrls(requestOf(urls))
          assert.deepStrictEqual(pages.map((page) => page.status), Array(6).fill("succeeded"))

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
    }
  )
})
