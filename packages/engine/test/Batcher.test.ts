// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import { assert, describe, it } from "@effect/vitest"
import { BatchRequest, type FetchResponse, maxFetchUrls, Timeout } from "@xrio/contract"
import { Context, Effect, Layer, Schema, Stream } from "effect"
import * as Batcher from "../src/Batcher.ts"
import * as JobQueue from "../src/JobQueue.ts"
import * as Storage from "../src/Storage.ts"

/** A Batcher on a job queue on `storage` that fetches no page, so that each stays queued. */
const idleBatcherOn = <E>(storage: Layer.Layer<Storage.Storage, E>) =>
  Batcher.layer.pipe(
    Layer.provide(JobQueue.layer({ handlers: [], concurrency: 0 })),
    Layer.provide(storage),
    Layer.build,
    Effect.map(Context.get(Batcher.Batcher))
  )

/** A Batcher on a job queue in memory that fetches no page, so that each stays queued. */
const idleBatcher = idleBatcherOn(Storage.layerMemory)

/** A page's result of `characters` of Markdown, 100,000 unless given, as a Fetch that loaded it returns it. */
const loaded = (url: string, characters = 100_000): FetchResponse => ({
  data: { url, markdown: "x".repeat(characters) },
  meta: {
    requestId: `request of ${url}`,
    status: 200,
    verdict: "ok",
    mode: "http",
    session: { id: "session-1", os: "windows" },
    cached: false,
    attempts: 1,
    timingsMs: { total: 100 },
    cost: { bytes: 100_000, browserMs: 0, llmTokens: 0 }
  }
})

/** `loaded`, as the cache gives it: a result of an earlier load, of two attempts. */
const cachedResult = (url: string): FetchResponse => {
  const result = loaded(url)
  return { ...result, meta: { ...result.meta, cached: true, ageMs: 1_000, attempts: 2 } }
}

/**
 * A Batcher on a job queue in memory whose jobs keep `maxStoredBytes` at
 * most, and whose pages each load `loaded`, of `characters` for the first.
 */
const loadingBatcher = (maxStoredBytes: number, characters?: number) =>
  Batcher.layer.pipe(
    Layer.provide(JobQueue.layer({
      handlers: [
        JobQueue.handle(Batcher.kind, (request) =>
          Effect.succeed(loaded(request.url, request.url === urls(1)[0] ? characters : undefined)))
      ],
      concurrency: 1,
      maxStoredBytes
    })),
    Layer.provide(Storage.layerMemory),
    Layer.build,
    Effect.map(Context.get(Batcher.Batcher))
  )

const urls = (count: number) => Array.from({ length: count }, (_, index) => `https://site${index}.example/`)

describe("Batcher.submit", () => {
  it.effect("refuses what every page would refuse before anything is queued", () =>
    Effect.gen(function*() {
      const storage = yield* Storage.layerMemory.pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
      const batcher = yield* idleBatcherOn(Layer.succeed(Storage.Storage, storage))
      const jobs = Effect.map(
        storage.sql<{ readonly jobs: number }>`SELECT COUNT(*) AS jobs FROM jobs`,
        ([counted]) => counted?.jobs
      )
      const cases = [
        [{ mode: "headless", httpInAuto: true }, "httpInAuto lets auto read a page in http"],
        [{ mode: "http", waitFor: { type: "time", ms: 100 } }, "A wait condition needs a Mode that renders the page"]
      ] as const
      for (const [fields, message] of cases) {
        const error = yield* Effect.flip(
          batcher.submit(Schema.decodeUnknownSync(BatchRequest)({ urls: urls(2), ...fields }))
        )
        assert.deepStrictEqual([error._tag, error.message.startsWith(message)], ["InvalidRequest", true], message)
      }
      assert.strictEqual(yield* jobs, 0)
      // The same options in auto are queued, and counted so.
      yield* batcher.submit(Schema.decodeUnknownSync(BatchRequest)({ urls: urls(2), httpInAuto: true }))
      assert.strictEqual(yield* jobs, 1)
    }).pipe(Effect.scoped))
})

describe("Batcher.pages", () => {
  it.live("reads a Batch's pages a part at a time, each of at most the pages one Fetch takes, in URL order", () =>
    Effect.gen(function*() {
      const batcher = yield* idleBatcher
      const batch = yield* batcher.submit(
        Schema.decodeUnknownSync(BatchRequest)({ urls: urls(2 * maxFetchUrls + 5) })
      )
      const parts = []
      const nexts = []
      let after: number | undefined
      while (true) {
        const part = yield* batcher.pages(batch, after === undefined ? {} : { after })
        parts.push(part.pages.map((page) => page.url))
        nexts.push(part.next)
        if (part.next === undefined) break
        after = part.next
      }
      assert.deepStrictEqual(parts.map((part) => part.length), [maxFetchUrls, maxFetchUrls, 5])
      assert.deepStrictEqual(nexts, [maxFetchUrls - 1, 2 * maxFetchUrls - 1, undefined])
      assert.deepStrictEqual(parts.flat(), urls(2 * maxFetchUrls + 5))
    }))

  it.live("gives no next part after a Batch's last page, and an empty part past it", () =>
    Effect.gen(function*() {
      const batcher = yield* idleBatcher
      const batch = yield* batcher.submit(Schema.decodeUnknownSync(BatchRequest)({ urls: urls(maxFetchUrls) }))
      const whole = yield* batcher.pages(batch)
      assert.strictEqual(whole.pages.length, maxFetchUrls)
      assert.isUndefined(whole.next)
      assert.deepStrictEqual(yield* batcher.pages(batch, { after: maxFetchUrls - 1 }), { pages: [] })
    }))
})

describe("A Batch's bound on what it keeps", () => {
  it.live("tells a page that had started before its Batch reached its bound that it may have been fetched", () =>
    Effect.gen(function*() {
      const storage = yield* Storage.layerMemory.pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
      const batcherOn = (concurrency: number) =>
        Batcher.layer.pipe(
          Layer.provide(JobQueue.layer({
            handlers: [JobQueue.handle(Batcher.kind, (request) => Effect.succeed(loaded(request.url)))],
            concurrency,
            maxStoredBytes: 150_000
          })),
          Layer.provide(Layer.succeed(Storage.Storage, storage)),
          Layer.build,
          Effect.map(Context.get(Batcher.Batcher))
        )
      // Queued where no page starts; then its first page as an Engine stopped
      // while fetching it leaves it, and the Batch at its bound.
      const idle = yield* batcherOn(0)
      const batch = yield* idle.submit(Schema.decodeUnknownSync(BatchRequest)({ urls: urls(1), mode: "http" }))
      yield* storage.sql`UPDATE job_items SET started = 1`
      yield* storage.sql`UPDATE jobs SET bounded = 1`
      const batcher = yield* batcherOn(1)
      yield* Stream.runDrain(batcher.events(batch)).pipe(Effect.timeout("4 seconds"))
      const [page] = (yield* batcher.pages(batch)).pages
      assert.deepStrictEqual(page?.status === "failed" ? page.error : undefined, {
        type: "invalid_request",
        message: "The Batch reached the 150,000 bytes a Batch keeps at most of its pages' requests and results, as " +
          "the Engine's job setting maxStoredBytes sets, before this page ended, and it was not started again, so it " +
          "has no result; it may have been fetched",
        retryable: false
      })
    }).pipe(Effect.scoped))

  it.live("names the error of a page whose Fetch failed before any attempt began, not a fetch, when that error is past the bound", () =>
    Effect.gen(function*() {
      // The second page's Site was held too long: a Timeout, with no meta,
      // since no attempt began. The two pages' requests, 770 bytes, and the
      // first page's result, 100,334, leave 96 bytes, less than that error.
      const batcher = yield* Batcher.layer.pipe(
        Layer.provide(JobQueue.layer({
          handlers: [
            JobQueue.handle(Batcher.kind, (request) =>
              request.url === urls(2)[1]
                ? Effect.fail({
                  requestId: "request of the held page",
                  error: new Timeout({ message: "The page's Site was held past its time", timeoutMs: 30_000 })
                })
                : Effect.succeed(loaded(request.url)))
          ],
          concurrency: 1,
          maxStoredBytes: 101_200
        })),
        Layer.provide(Storage.layerMemory),
        Layer.build,
        Effect.map(Context.get(Batcher.Batcher))
      )
      const batch = yield* batcher.submit(Schema.decodeUnknownSync(BatchRequest)({ urls: urls(2), mode: "http" }))
      yield* Stream.runDrain(batcher.events(batch)).pipe(Effect.timeout("4 seconds"))
      const [first, second] = (yield* batcher.pages(batch)).pages
      assert.strictEqual(first?.status, "succeeded")
      assert.deepStrictEqual(second?.status === "failed" ? [second.error, second.meta] : undefined, [{
        type: "invalid_request",
        message: "This page's Fetch ended with timeout, and that error would have taken the Batch past the 101,200 " +
          "bytes a Batch keeps at most of its pages' requests and results, as the Engine's job setting " +
          "maxStoredBytes sets, so it was not kept",
        retryable: false,
        requestId: "request of the held page"
      }, undefined])
    }).pipe(Effect.scoped))

  it.live("says a result past the bound came from the cache, and gives no attempts this Fetch did not make", () =>
    Effect.gen(function*() {
      const batcher = yield* Batcher.layer.pipe(
        Layer.provide(JobQueue.layer({
          handlers: [JobQueue.handle(Batcher.kind, (request) => Effect.succeed(cachedResult(request.url)))],
          concurrency: 1,
          maxStoredBytes: 150_000
        })),
        Layer.provide(Storage.layerMemory),
        Layer.build,
        Effect.map(Context.get(Batcher.Batcher))
      )
      const batch = yield* batcher.submit(Schema.decodeUnknownSync(BatchRequest)({ urls: urls(2), mode: "http" }))
      yield* Stream.runDrain(batcher.events(batch)).pipe(Effect.timeout("4 seconds"))
      const [, second] = (yield* batcher.pages(batch)).pages
      assert.deepStrictEqual(second?.status === "failed" ? [second.error.message, second.meta] : undefined, [
        "This page's result came from the cache, and would have taken the Batch past the 150,000 bytes a Batch " +
        "keeps at most of its pages' requests and results, as the Engine's job setting maxStoredBytes sets, so it " +
        "was not kept",
        undefined
      ])
      assert.strictEqual(
        second?.status === "failed" ? second.error.requestId : undefined,
        "request of https://site1.example/"
      )
    }).pipe(Effect.scoped))

  it.live("ends the page past it with InvalidRequest, kept unfetched for those after it, and completes", () =>
    Effect.gen(function*() {
      // One page's result of 100 KB fits, and a second does not.
      const batcher = yield* loadingBatcher(150_000)
      const batch = yield* batcher.submit(Schema.decodeUnknownSync(BatchRequest)({ urls: urls(3), mode: "http" }))
      yield* Stream.runDrain(batcher.events(batch)).pipe(Effect.timeout("4 seconds"))
      const { pages } = yield* batcher.pages(batch)
      const [first, second, third] = pages
      assert.strictEqual(first?.status, "succeeded")
      assert.deepStrictEqual(second?.status === "failed" ? second.error : undefined, {
        type: "invalid_request",
        message: "This page was fetched, but its result would have taken the Batch past the 150,000 bytes a Batch " +
          "keeps at most of its pages' requests and results, as the Engine's job setting maxStoredBytes sets, so it " +
          "was not kept",
        retryable: false,
        requestId: "request of https://site1.example/"
      })
      // How it ran, from the result that was not kept.
      assert.deepStrictEqual(second?.status === "failed" ? second.meta : undefined, {
        mode: "http",
        session: { id: "session-1", os: "windows" },
        attempts: 1,
        timingsMs: { total: 100 },
        cost: { bytes: 100_000, browserMs: 0, llmTokens: 0 }
      })
      assert.deepStrictEqual(third?.status === "failed" ? third.error : undefined, {
        type: "invalid_request",
        message: "The Batch reached the 150,000 bytes a Batch keeps at most of its pages' requests and results, as " +
          "the Engine's job setting maxStoredBytes sets, so this page was not fetched: submit it again in a new " +
          "Batch to fetch it",
        retryable: false
      })
      assert.deepStrictEqual((yield* batcher.get(batch)).pages, {
        total: 3,
        queued: 0,
        running: 0,
        succeeded: 1,
        failed: 2,
        cancelled: 0
      })
    }))

  it.live("refuses a Batch whose pages' requests alone take more, with InvalidRequest", () =>
    Effect.gen(function*() {
      const batcher = yield* loadingBatcher(1_000)
      const error = yield* Effect.flip(batcher.submit(Schema.decodeUnknownSync(BatchRequest)({ urls: urls(10) })))
      assert.strictEqual(error._tag, "InvalidRequest")
      assert.match(
        error.message,
        /^The Batch's pages' requests alone take [\d,]+ bytes, more than the 1,000 bytes a Batch keeps at most of its pages' requests and results, as the Engine's job setting maxStoredBytes sets$/
      )
    }))

  it.live("ends a page whose result takes more than one page's may with InvalidRequest, and goes on", () =>
    Effect.gen(function*() {
      const batcher = yield* loadingBatcher(Number.MAX_SAFE_INTEGER, Batcher.maxPageOutcomeBytes)
      const batch = yield* batcher.submit(Schema.decodeUnknownSync(BatchRequest)({ urls: urls(2), mode: "http" }))
      yield* Stream.runDrain(batcher.events(batch)).pipe(Effect.timeout("20 seconds"))
      const { pages } = yield* batcher.pages(batch)
      const [first, second] = pages
      assert.strictEqual(first?.status, "failed")
      assert.match(
        first?.status === "failed" ? first.error.message : "",
        /^This page was fetched, but its result took [\d,]+ bytes, more than the 110,728,832 bytes a Batch keeps of one page's result, so it was not kept$/
      )
      assert.strictEqual(first?.status === "failed" ? first.error.type : undefined, "invalid_request")
      // How it ran, from the result that was not kept.
      assert.strictEqual(first?.status === "failed" ? first.error.requestId : undefined, `request of ${urls(1)[0]}`)
      assert.deepStrictEqual(first?.status === "failed" ? first.meta : undefined, {
        mode: "http",
        session: { id: "session-1", os: "windows" },
        attempts: 1,
        timingsMs: { total: 100 },
        cost: { bytes: 100_000, browserMs: 0, llmTokens: 0 }
      })
      assert.strictEqual(second?.status, "succeeded")
    }))

  it("says a result too long to write as one string took more than one string holds", () => {
    const outcome = { _tag: "Succeeded" as const, result: loaded(urls(1)[0] ?? "", 10) }
    const error = Batcher.kind.overBoundError?.({
      bound: "item",
      maxOutcomeBytes: Batcher.maxPageOutcomeBytes,
      bytes: undefined,
      outcome
    })
    assert.strictEqual(
      error?.error.message,
      "This page was fetched, but its result took more than one string can hold, " +
        `${JobQueue.maxStringLength.toLocaleString("en-US")} characters, more than the 110,728,832 bytes a Batch ` +
        "keeps of one page's result, so it was not kept"
    )
    assert.strictEqual(error?.requestId, `request of ${urls(1)[0]}`)
  })
})
