// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import { assert, describe, it } from "@effect/vitest"
import { Context, Deferred, Effect, Fiber, Layer, Ref, Schema, Stream } from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import { randomUUID } from "node:crypto"
import {
  BatchCursor,
  batchCursor,
  BatchPage,
  type BatchPart,
  BatchRequest,
  Blocked,
  FetchRequest,
  type FetchResponse,
  JobId,
  maxBatchPageRequestBytes,
  maxBatchPageResultBytes,
  maxBatchPartBytes,
  maxBatchUrls,
  maxFetchUrls,
  Timeout,
  type XrioError
} from "xrio-contract"
import * as Batcher from "../src/Batcher.ts"
import * as JobPages from "../src/JobPages.ts"
import * as JobQueue from "../src/JobQueue.ts"
import * as Site from "../src/Site.ts"
import * as Storage from "../src/Storage.ts"
import { hidingEvents } from "./HiddenEvents.ts"
import { macosOnLinux } from "./OsRefusals.ts"
import { floorFor, setRoom } from "./SmallDisk.ts"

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
    cost: { bytes: 100_000, browserMs: 0 }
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

describe("The Batcher's errors", () => {
  it.effect("name no Batch's id, the caller's text, for a Batch it does not have or cannot read", () =>
    Effect.gen(function*() {
      const storage = yield* Storage.layerMemory.pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
      const batcher = yield* idleBatcherOn(Layer.succeed(Storage.Storage, storage))
      // A caller's id with a URL's query split over two lines, which a message would carry into its spans as given.
      const id = JobId.make("https://example.com/?token=secret-\nrest-2f9e")
      const missing = [
        yield* Effect.flip(batcher.get(id)),
        yield* Effect.flip(batcher.pages(id)),
        yield* Effect.flip(batcher.cancel(id)),
        yield* Effect.flip(Stream.runCollect(batcher.events(id)))
      ]
      // Its storage failing, as a read the queue cannot make.
      yield* storage.sql`DROP TABLE job_items`
      yield* storage.sql`DROP TABLE jobs`
      const failed = yield* Effect.flip(batcher.get(id))
      assert.deepStrictEqual(
        missing.map((error) => [error._tag, error.message]),
        Array.from({ length: 4 }, () => [
          "NotFound",
          "The Engine has no Batch of that id: it may have expired, or never existed"
        ])
      )
      assert.strictEqual(failed._tag, "Internal")
      assert.match(failed.message, /^The Batch could not be read or changed: /u)
      for (const error of [...missing, failed]) {
        assert.notInclude(error.message, "secret-")
        assert.notInclude(error.message, "rest-2f9e")
      }
    }))
})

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

  it.effect.skipIf(process.platform !== "linux")(
    "refuses macOS on Linux, with why, before anything is queued",
    () =>
      Effect.gen(function*() {
        const storage = yield* Storage.layerMemory.pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
        const batcher = yield* idleBatcherOn(Layer.succeed(Storage.Storage, storage))
        const error = yield* Effect.flip(
          batcher.submit(Schema.decodeUnknownSync(BatchRequest)({ urls: urls(2), persona: { os: "macos" } }))
        )
        assert.deepStrictEqual([error._tag, error.message], ["InvalidRequest", `Cannot present macos: ${macosOnLinux}`])
        const [counted] = yield* storage.sql<{ readonly jobs: number }>`SELECT COUNT(*) AS jobs FROM jobs`
        assert.strictEqual(counted?.jobs, 0)
      }).pipe(Effect.scoped)
  )
})

describe("Batcher.events", () => {
  it.live("gives a follower that was following as its Batch ended every event to its end, though it is kept for no time", () =>
    Effect.gen(function*() {
      // The last page ends once the follower has seen the first: so the Batch ends while it follows.
      const release = yield* Deferred.make<void>()
      const [, , last = ""] = urls(3)
      const batcher = yield* Batcher.layer.pipe(
        Layer.provide(JobQueue.layer({
          handlers: [
            JobQueue.handle(Batcher.kind, (request) =>
              request.url === last
                ? Effect.as(Deferred.await(release), loaded(request.url, 10))
                : Effect.succeed(loaded(request.url, 10)))
          ],
          concurrency: 1,
          keepEndedFor: 0
        })),
        Layer.provide(Storage.layerMemory),
        Layer.build,
        Effect.map(Context.get(Batcher.Batcher))
      )
      const batch = yield* batcher.submit(Schema.decodeUnknownSync(BatchRequest)({ urls: urls(3), mode: "http" }))
      const seen = yield* Deferred.make<void>()
      const following = yield* Stream.runCollect(
        Stream.tap(batcher.events(batch), () => Deferred.succeed(seen, undefined))
      ).pipe(Effect.forkScoped)
      yield* Deferred.await(seen)
      yield* Deferred.succeed(release, undefined)
      const events = yield* Fiber.join(following).pipe(Effect.timeout("10 seconds"))
      assert.deepStrictEqual(
        events.map((event) =>
          event.type === "pageEnded" ? [event.type, event.position, event.page.status] : [event.type]
        ),
        [
          ["pageEnded", 0, "succeeded"],
          ["pageEnded", 1, "succeeded"],
          ["pageEnded", 2, "succeeded"],
          ["batchEnded"]
        ]
      )
      // Ended, the Batch is gone at once: a read of it or of its pages finds nothing, as does a follower that comes
      // after it.
      assert.strictEqual((yield* Effect.flip(batcher.get(batch)))._tag, "NotFound")
      assert.strictEqual((yield* Effect.flip(batcher.pages(batch)))._tag, "NotFound")
      assert.strictEqual((yield* Effect.flip(Stream.runCollect(batcher.events(batch))))._tag, "NotFound")
    }).pipe(Effect.scoped))
})

describe("Batcher.events, what it reads", () => {
  it.live("reads each page's request alone for its URL, and returns nothing else of the requests, however large", () =>
    Effect.gen(function*() {
      const storage = yield* Storage.layerMemory.pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
      // While the follower reads: the bytes of every value its statements return, and how many rows each statement
      // that reads the pages' requests returns, which is how many requests SQLite parses for it at once.
      let following = false
      let bytes = 0
      const requestsPerRead: Array<number> = []
      // The plan SQLite makes for each statement that reads a page's URL, asked of it again.
      const plans: Array<ReadonlyArray<string>> = []
      // Counts what a statement returns: the bytes of its values, and its rows when it reads requests and finds any;
      // the queue's own look for an item to start reads requests too, and finds none once every page has ended.
      const countRows = (readsRequests: boolean) => (rows: unknown) =>
        Effect.sync(() => {
          const read: ReadonlyArray<unknown> = Array.isArray(rows) ? rows : []
          if (readsRequests && read.length > 0) requestsPerRead.push(read.length)
          for (const row of read) {
            for (const value of typeof row === "object" && row !== null ? Object.values(row) : []) {
              if (typeof value === "string") bytes += Buffer.byteLength(value)
            }
          }
        })
      const counting = new Proxy(storage.sql, {
        apply: (target, self, args: Parameters<typeof storage.sql>) => {
          const [strings, ...values] = args
          const statement: unknown = Reflect.apply(target, self, args)
          // A statement, not a fragment built into one.
          const isStatement = Array.isArray(strings) && /^(SELECT|WITH)\b/u.test(strings[0]?.trimStart() ?? "")
          if (!following || !isStatement || !Effect.isEffect(statement)) return statement
          // A statement that reads requests' content: one that only sizes them, as a read of events bounded in bytes
          // does with `octet_length`, which SQLite answers from beside each value, reads none.
          const text = strings.join(" ")
          const readsRequests = text.includes("job_item_inputs") &&
            text.replaceAll("octet_length(q.input)", "").includes("q.input")
          if (strings.join(" ").includes("q.input ->")) {
            const asked: Array<string> = Array.from(strings)
            asked[0] = `EXPLAIN QUERY PLAN ${asked[0] ?? ""}`
            const plan: unknown = Reflect.apply(target, self, [Object.assign(asked, { raw: [...asked] }), ...values])
            if (Effect.isEffect(plan)) {
              return Effect.tap(plan, (rows) =>
                Effect.sync(() => {
                  plans.push(
                    (Array.isArray(rows) ? rows : []).map((row: unknown) =>
                      typeof row === "object" && row !== null && "detail" in row ? String(row.detail) : ""
                    )
                  )
                })).pipe(Effect.andThen(Effect.tap(statement, countRows(true))))
            }
          }
          return Effect.tap(statement, countRows(readsRequests))
        }
      })
      const batcher = yield* Batcher.layer.pipe(
        Layer.provide(JobQueue.layer({
          handlers: [JobQueue.handle(Batcher.kind, (request) => Effect.succeed(loaded(request.url, 10)))],
          concurrency: 1
        })),
        Layer.provide(Layer.succeed(Storage.Storage, { ...storage, sql: counting })),
        Layer.build,
        Effect.map(Context.get(Batcher.Batcher))
      )
      // Twenty pages whose requests each carry a script of 200,000 characters: 4 MB of requests.
      const batch = yield* batcher.submit(
        Schema.decodeUnknownSync(BatchRequest)({
          urls: urls(20),
          actions: [{ type: "script", code: "x".repeat(200_000) }]
        })
      )
      // Once every page has ended, a follower from the first event.
      yield* Stream.runDrain(batcher.events(batch))
      following = true
      const events = yield* Stream.runCollect(batcher.events(batch))
      following = false
      // Each page's URL, its own, in order.
      assert.deepStrictEqual(
        events.flatMap((event) => event.type === "pageEnded" ? [[event.position, event.page.url]] : []),
        urls(20).map((url, position) => [position, url])
      )
      // One request at a time, each read for its URL alone: a statement whose whole plan is to find its one row by the
      // inputs' whole key, the unique index SQLite makes for it, and its job by the jobs' key, and nothing else, so
      // that SQLite parses no other request, whatever it returns. The rows are the wording of the SQLite Node bundles,
      // which SQLite may change between releases: after an update of Node, check the wording first when this fails.
      assert.deepStrictEqual(requestsPerRead, Array.from({ length: 20 }, () => 1))
      assert.deepStrictEqual(
        plans,
        Array.from({ length: 20 }, () => [
          "SEARCH q USING INDEX sqlite_autoindex_job_item_inputs_1 (job_id=? AND position=?)",
          "SEARCH j USING INDEX sqlite_autoindex_jobs_1 (id=?)"
        ])
      )
      // The pages' outcomes and their URLs, read: more than the twenty outcomes' Markdown, far less than one
      // page's request.
      assert.isAbove(bytes, 20 * 10)
      assert.isBelow(bytes, 200_000)
    }).pipe(Effect.scoped))

  it.live("gives each page's URL as it was submitted, a lone surrogate in it too", () =>
    Effect.gen(function*() {
      const batcher = yield* Batcher.layer.pipe(
        Layer.provide(JobQueue.layer({
          handlers: [JobQueue.handle(Batcher.kind, (request) => Effect.succeed(loaded(request.url, 10)))],
          concurrency: 1
        })),
        Layer.provide(Storage.layerMemory),
        Layer.build,
        Effect.map(Context.get(Batcher.Batcher))
      )
      // A URL whose path holds a lone surrogate, which UTF-8 cannot hold, and a character beyond ASCII.
      const url = "https://example.com/a\uD800b\u00e9"
      const batch = yield* batcher.submit(Schema.decodeUnknownSync(BatchRequest)({ urls: [url], mode: "http" }))
      const events = yield* Stream.runCollect(batcher.events(batch))
      assert.deepStrictEqual(
        events.flatMap((event) => event.type === "pageEnded" ? [event.page.url] : []),
        [url]
      )
    }).pipe(Effect.scoped))
})

/** Every part of `batch`'s pages, read from the first by each part's cursor to the next, until none follows. */
const everyPart = (batcher: Batcher.Batcher["Service"], batch: JobId) =>
  Effect.gen(function*() {
    const parts: Array<BatchPart> = []
    let cursor: BatchCursor | undefined
    while (true) {
      const part: BatchPart = yield* batcher.pages(batch, cursor === undefined ? {} : { cursor })
      parts.push(part)
      if (part.next === undefined) return parts
      cursor = part.next
    }
  })

/** The bytes a page takes as a part's answer writes it, as JSON in UTF-8. */
const answerBytesOf = (page: BatchPage) =>
  Buffer.byteLength(JSON.stringify(Schema.encodeSync(Schema.toCodecJson(BatchPage))(page)))

/** A hook for each read of a job's events that runs it inside `around`, its events delivered once read. */
const delivering = (around: <A, E>(read: Effect.Effect<A, E>) => Effect.Effect<A, E>): JobQueue.EachRead => (read) =>
  Effect.map(around(read), (value) => ({ value, delivered: Effect.void }))

describe("Batcher.events, its reads", () => {
  it.live("reads a follower's events within a part's bound, each read inside the follower's hook", () =>
    Effect.gen(function*() {
      // Pages of about 30 MB each: four keep within a part's bound, the fifth is read with the Batch's end.
      const batcher = yield* Batcher.layer.pipe(
        Layer.provide(JobQueue.layer({
          handlers: [JobQueue.handle(Batcher.kind, (request) => Effect.succeed(loaded(request.url, 30_000_000)))],
          concurrency: 1
        })),
        Layer.provide(Storage.layerMemory),
        Layer.build,
        Effect.map(Context.get(Batcher.Batcher))
      )
      const batch = yield* batcher.submit(Schema.decodeUnknownSync(BatchRequest)({ urls: urls(5), mode: "http" }))
      yield* Stream.runDrain(batcher.events(batch))
      // The events each read gives, as the hook sees them.
      const reads: Array<number> = []
      const eachRead = <A, E>(read: Effect.Effect<A, E>): Effect.Effect<A, E> =>
        Effect.tap(read, (events) =>
          Effect.sync(() => {
            reads.push(Array.isArray(events) ? events.length : -1)
          }))
      const events = yield* Stream.runCollect(batcher.events(batch, { eachRead: delivering(eachRead) }))
      assert.deepStrictEqual(events.map(({ type }) => type), [
        ...Array.from({ length: 5 }, () => "pageEnded"),
        "batchEnded"
      ])
      assert.deepStrictEqual(reads, [4, 2])
    }).pipe(Effect.scoped))
})

describe("Batcher.pages", () => {
  it.live("reads a page kept while a cost counted language model tokens, and gives its cost without the count", () =>
    Effect.gen(function*() {
      const storage = yield* Layer.build(Storage.layerMemory)
      const batcher = yield* Batcher.layer.pipe(
        Layer.provide(JobQueue.layer({
          handlers: [JobQueue.handle(Batcher.kind, (request) => Effect.succeed(loaded(request.url, 10)))],
          concurrency: 1
        })),
        Layer.provide(Layer.succeedContext(storage)),
        Layer.build,
        Effect.map(Context.get(Batcher.Batcher))
      )
      const batch = yield* batcher.submit(Schema.decodeUnknownSync(BatchRequest)({ urls: urls(1), mode: "http" }))
      yield* Stream.runDrain(batcher.events(batch))
      // The page's outcome as an Engine of then kept it, its cost counting tokens.
      const { sql } = Context.get(storage, Storage.Storage)
      yield* sql`UPDATE job_items SET outcome = replace(outcome, '"browserMs":0', '"browserMs":0,"llmTokens":0')`
      const kept = yield* sql<{ readonly outcome: string }>`SELECT outcome FROM job_items`
      assert.deepStrictEqual(kept.map(({ outcome }) => outcome.includes("\"llmTokens\":0")), [true])
      const [part] = yield* everyPart(batcher, batch)
      const [page] = part?.pages ?? []
      assert.deepStrictEqual(page?.status === "succeeded" ? page.meta.cost : undefined, {
        bytes: 100_000,
        browserMs: 0
      })
    }).pipe(Effect.scoped))

  it.live("reads a Batch's pages a part at a time, each of at most the pages one Fetch takes, in URL order", () =>
    Effect.gen(function*() {
      const batcher = yield* idleBatcher
      const batch = yield* batcher.submit(
        Schema.decodeUnknownSync(BatchRequest)({ urls: urls(2 * maxFetchUrls + 5) })
      )
      const parts = yield* everyPart(batcher, batch)
      assert.deepStrictEqual(parts.map((part) => part.pages.length), [maxFetchUrls, maxFetchUrls, 5])
      assert.deepStrictEqual(parts.map((part) => part.next), [
        batchCursor(batch, maxFetchUrls - 1),
        batchCursor(batch, 2 * maxFetchUrls - 1),
        undefined
      ])
      assert.deepStrictEqual(parts.flatMap((part) => part.pages.map((page) => page.url)), urls(2 * maxFetchUrls + 5))
    }))

  it.live("refuses a cursor past the Batch's last page, of another Batch, or not one a part gives", () =>
    Effect.gen(function*() {
      const batcher = yield* idleBatcher
      const batch = yield* batcher.submit(Schema.decodeUnknownSync(BatchRequest)({ urls: urls(maxFetchUrls) }))
      const other = yield* batcher.submit(Schema.decodeUnknownSync(BatchRequest)({ urls: urls(3 * maxFetchUrls) }))
      const whole = yield* batcher.pages(batch)
      assert.strictEqual(whole.pages.length, maxFetchUrls)
      assert.isUndefined(whole.next)
      const refusal = (cursor: BatchCursor) =>
        Effect.map(Effect.flip(batcher.pages(batch, { cursor })), (error) => [error._tag, error.message])
      const pastTheLast = "The cursor names this Batch's last page or a later one, after which no part follows"
      // Its last page, and a position past it that a longer Batch could have a page after.
      for (const position of [maxFetchUrls - 1, maxFetchUrls, maxBatchUrls - 2]) {
        assert.deepStrictEqual(yield* refusal(batchCursor(batch, position)), ["InvalidRequest", pastTheLast])
      }
      // The other Batch's cursor to its second part, a position this one has, is not read as one of this one's.
      const second = (yield* batcher.pages(other)).next
      assert.deepStrictEqual(second, batchCursor(other, maxFetchUrls - 1))
      if (second !== undefined) {
        assert.deepStrictEqual(yield* refusal(second), [
          "InvalidRequest",
          "The cursor is one of another Batch's, so it names no part of this one"
        ])
      }
      assert.deepStrictEqual(yield* refusal(BatchCursor.make("bm90LWEtY3Vyc29y")), [
        "InvalidRequest",
        "The cursor is not one a part of a Batch's pages gives"
      ])
      // A Batch that is not there is not found, with a cursor written for it.
      const missing = JobId.make("no-such-batch")
      assert.strictEqual(
        (yield* Effect.flip(batcher.pages(missing, { cursor: batchCursor(missing, 0) })))._tag,
        "NotFound"
      )
    }))

  it.live(
    "holds fewer pages to a part when their results are large, so that its answer stays within its bound",
    () =>
      Effect.gen(function*() {
        const storage = yield* Storage.layerMemory.pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
        // Pages of about 30 MB each keep four to a part; the small ones fill the rest.
        const large = new Set(urls(6).slice(0, 5))
        const batcher = yield* Batcher.layer.pipe(
          Layer.provide(JobQueue.layer({
            handlers: [
              JobQueue.handle(
                Batcher.kind,
                (request) => Effect.succeed(loaded(request.url, large.has(request.url) ? 30_000_000 : undefined))
              )
            ],
            concurrency: 1
          })),
          Layer.provide(Layer.succeed(Storage.Storage, storage)),
          Layer.build,
          Effect.map(Context.get(Batcher.Batcher))
        )
        const batch = yield* batcher.submit(Schema.decodeUnknownSync(BatchRequest)({ urls: urls(12), mode: "http" }))
        yield* Stream.runDrain(batcher.events(batch)).pipe(Effect.timeout("60 seconds"))
        const parts = yield* everyPart(batcher, batch)
        assert.deepStrictEqual(parts.map((part) => part.pages.length), [4, 8])
        assert.deepStrictEqual(parts.flatMap((part) => part.pages.map((page) => page.url)), urls(12))
        for (const part of parts) {
          const pages = part.pages.reduce((total, page) => total + answerBytesOf(page), 0)
          assert.isAtMost(pages + part.pages.length + JobPages.partFramingBytes, maxBatchPartBytes)
        }
      }),
    { timeout: 120_000 }
  )

  it.live("writes each page within what it keeps and its framing, whatever its outcome", () =>
    Effect.gen(function*() {
      const storage = yield* Storage.layerMemory.pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
      const [, cached = "", blocked = "", broken = "", tooLarge = ""] = urls(5)
      // A page of each outcome a Batch keeps: one running and then cancelled, a result, a failure with its meta and
      // an error's details, one Xrio gave up on, and one whose result would pass the Batch's bound.
      const outcomes: Record<
        string,
        Effect.Effect<FetchResponse, { readonly requestId: string; readonly error: XrioError }>
      > = {
        [cached]: Effect.succeed(cachedResult(cached)),
        [blocked]: Effect.fail({
          requestId: "request of the blocked page",
          error: new Blocked({
            message: "The site refused the page",
            verdict: "blocked",
            status: 403,
            attempts: 2,
            page: { url: blocked, markdown: "Access denied" },
            meta: {
              mode: "http",
              session: { id: "session-1", os: "windows" },
              attempts: 2,
              timingsMs: { total: 100 },
              cost: { bytes: 1_000, browserMs: 0 }
            }
          })
        }),
        [broken]: Effect.die(new Error("the handler broke")),
        [tooLarge]: Effect.succeed(loaded(tooLarge, 200_000))
      }
      const batcher = yield* Batcher.layer.pipe(
        Layer.provide(JobQueue.layer({
          handlers: [JobQueue.handle(Batcher.kind, (request) => outcomes[request.url] ?? Effect.never)],
          concurrency: 2,
          maxAttempts: 1,
          maxStoredBytes: 150_000
        })),
        Layer.provide(Layer.succeed(Storage.Storage, storage)),
        Layer.build,
        Effect.map(Context.get(Batcher.Batcher))
      )
      const batch = yield* batcher.submit(Schema.decodeUnknownSync(BatchRequest)({ urls: urls(5), mode: "http" }))
      yield* Stream.runDrain(Stream.take(batcher.events(batch), 4)).pipe(Effect.timeout("10 seconds"))
      const kept = storage.sql<{ readonly bytes: number }>`SELECT
          octet_length(q.input) + COALESCE(octet_length(i.outcome), 0) AS bytes
        FROM job_items i JOIN job_item_inputs q ON q.job_id = i.job_id AND q.position = i.position
        WHERE i.job_id = ${batch} ORDER BY i.position`
      const framings = Effect.gen(function*() {
        const { pages } = yield* batcher.pages(batch)
        const bytes = yield* kept
        return pages.map((page, position) => ({
          outcome: page.status === "failed" ? page.error.type : page.status,
          framing: answerBytesOf(page) - (bytes[position]?.bytes ?? 0)
        }))
      })
      const before = yield* framings
      yield* batcher.cancel(batch)
      const after = yield* framings
      const written = [before[0], ...after]
      assert.deepStrictEqual(written.map((page) => page?.outcome), [
        "running",
        "cancelled",
        "succeeded",
        "blocked",
        "internal",
        "invalid_request"
      ])
      for (const page of written) {
        assert.isAtMost(page?.framing ?? Infinity, 200, page?.outcome)
        assert.isAtMost(page?.framing ?? Infinity, JobPages.pageFramingBytes)
      }
    }).pipe(Effect.scoped))

  it("leaves room in a part for the largest page a Batch keeps, its request and result, with their framing", () => {
    assert.isAtMost(maxBatchPageResultBytes + maxBatchPageRequestBytes, JobPages.maxPartKeptBytes)
  })
})

describe("A Batch's bound on what it keeps", () => {
  it.live("keeps a refused page's block without the page when the page would take the Batch past its bound, and fetches the pages after it", () =>
    Effect.gen(function*() {
      const storage = yield* Storage.layerMemory.pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
      const [refusedUrl = "", ...laterUrls] = urls(3)
      // The page the site refused is kept with its block by default; with it, the block takes more than the
      // Batch keeps, and without it, a few hundred bytes.
      const refused = new Blocked({
        message: "The site refused the page",
        verdict: "blocked",
        status: 403,
        attempts: 1,
        page: { url: refusedUrl, markdown: "Members only. ".repeat(20_000) }
      })
      const batcher = yield* Batcher.layer.pipe(
        Layer.provide(JobQueue.layer({
          handlers: [
            JobQueue.handle(Batcher.kind, (request) =>
              request.url === refusedUrl
                ? Effect.fail({ requestId: "refused", error: refused })
                : Effect.succeed(loaded(request.url, 1_000)))
          ],
          concurrency: 1,
          maxStoredBytes: 150_000
        })),
        Layer.provide(Layer.succeed(Storage.Storage, storage)),
        Layer.build,
        Effect.map(Context.get(Batcher.Batcher))
      )
      const batch = yield* batcher.submit(
        Schema.decodeUnknownSync(BatchRequest)({ urls: [refusedUrl, ...laterUrls], mode: "http" })
      )
      yield* Stream.runDrain(batcher.events(batch)).pipe(Effect.timeout("10 seconds"))
      const { pages } = yield* batcher.pages(batch)
      assert.deepStrictEqual(pages.map((page) => page.status === "failed" ? page.error.type : page.status), [
        "blocked",
        "succeeded",
        "succeeded"
      ])
      const [first] = pages
      const details = first?.status === "failed" ? first.error.details : undefined
      assert.deepInclude(details, { verdict: "blocked", status: 403, attempts: 1 })
      assert.notProperty(details, "page")
      // Its message says why the page is not there, so that it is not read as a page that could not be read.
      assert.strictEqual(
        first?.status === "failed" ? first.error.message : undefined,
        "The site refused the page. The page the site refused is not kept with this error: it took more than the " +
          "Batch had room for"
      )
    }))

  it.live("keeps a refused page's block as it is without the page when the Batch has room for that alone, not for the words that say the page was left out", () =>
    Effect.gen(function*() {
      const [refusedUrl = ""] = urls(1)
      // A short refused page, whose block with it, or with the words that say it was left out, takes a little more
      // than without it.
      const block = { message: "The site refused the page", verdict: "blocked", status: 403, attempts: 1 } as const
      const refused = new Blocked({ ...block, page: { url: refusedUrl, markdown: "Forbidden" } })
      // A Batch of the refused page alone, under the Engine's bound `maxStoredBytes`, as `blockedPage` asks.
      const batchOf = (maxStoredBytes: number | undefined, blockedPage: boolean) =>
        Effect.gen(function*() {
          const storage = yield* Storage.layerMemory.pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
          const batcher = yield* Batcher.layer.pipe(
            Layer.provide(JobQueue.layer({
              handlers: [
                JobQueue.handle(Batcher.kind, (request) =>
                  Effect.fail({
                    requestId: "refused",
                    error: request.blockedPage ? refused : new Blocked(block)
                  }))
              ],
              concurrency: 1,
              ...(maxStoredBytes === undefined ? {} : { maxStoredBytes })
            })),
            Layer.provide(Layer.succeed(Storage.Storage, storage)),
            Layer.build,
            Effect.map(Context.get(Batcher.Batcher))
          )
          const batch = yield* batcher.submit(
            Schema.decodeUnknownSync(BatchRequest)({ urls: [refusedUrl], mode: "http", blockedPage })
          )
          yield* Stream.runDrain(batcher.events(batch)).pipe(Effect.timeout("10 seconds"))
          const [kept] = yield* storage.sql<{ readonly stored: number }>`SELECT stored_bytes AS stored FROM jobs`
          const { pages } = yield* batcher.pages(batch)
          return { pages, stored: kept?.stored ?? 0 }
        })
      // What the Batch keeps without the refused page; `true` takes a byte less than `false` in its request.
      const without = yield* batchOf(undefined, false)
      const [alone] = without.pages
      assert.strictEqual(alone?.status === "failed" ? alone.error.type : alone?.status, "blocked")
      const { pages } = yield* batchOf(without.stored + 10, true)
      const [first] = pages
      assert.strictEqual(first?.status === "failed" ? first.error.type : first?.status, "blocked")
      const details = first?.status === "failed" ? first.error.details : undefined
      assert.deepInclude(details, { verdict: "blocked", status: 403, attempts: 1 })
      assert.notProperty(details, "page")
      assert.strictEqual(first?.status === "failed" ? first.error.message : undefined, "The site refused the page")
    }))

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
      // since no attempt began. The two pages' requests, 812 bytes with their
      // default Retry Rules, and the first page's result, 100,334, leave 96
      // bytes, less than that error.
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
          maxStoredBytes: 101_242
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
        message: "This page's Fetch ended with timeout, and that error would have taken the Batch past the 101,242 " +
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
        cost: { bytes: 100_000, browserMs: 0 }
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

  it.live("refuses a Batch with a page whose Site takes more than a DNS name may, with InvalidRequest", () =>
    Effect.gen(function*() {
      const batcher = yield* loadingBatcher(Number.MAX_SAFE_INTEGER)
      // A host whose registrable domain, a label of 300 characters and its
      // suffix, takes 304 bytes, which the URL standard reads but no DNS
      // name can be.
      const long = `https://${"a".repeat(300)}.com/`
      const error = yield* Effect.flip(
        batcher.submit(Schema.decodeUnknownSync(BatchRequest)({ urls: [...urls(1), long], mode: "http" }))
      )
      assert.strictEqual(error._tag, "InvalidRequest")
      assert.match(
        error.message,
        /^The Batch's page 2's Site, its host's registrable domain, takes 304 bytes, more than the 253 bytes a DNS name takes at most, so no such host can be fetched and it was not queued$/
      )
    }).pipe(Effect.scoped))

  it.live("refuses a Batch with a page whose request takes more than a Batch keeps of one, with InvalidRequest", () =>
    Effect.gen(function*() {
      const batcher = yield* loadingBatcher(Number.MAX_SAFE_INTEGER)
      // A URL of 17 MiB, a page's request past the 16 MiB a Batch keeps of one.
      const long = `https://example.com/${"a".repeat(17 * 1_024 * 1_024)}`
      const error = yield* Effect.flip(
        batcher.submit(Schema.decodeUnknownSync(BatchRequest)({ urls: [...urls(1), long], mode: "http" }))
      )
      assert.strictEqual(error._tag, "InvalidRequest")
      assert.match(
        error.message,
        /^The Batch's page 2's request takes [\d,]+ bytes as kept, more than the 16,777,216 bytes a Batch keeps of one page's request, so it was not queued$/
      )
      assert.strictEqual(maxBatchPageRequestBytes, 16 * 1_024 * 1_024)
    }).pipe(Effect.scoped))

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
      const batcher = yield* loadingBatcher(Number.MAX_SAFE_INTEGER, maxBatchPageResultBytes)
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
        cost: { bytes: 100_000, browserMs: 0 }
      })
      assert.strictEqual(second?.status, "succeeded")
    }))

  it("says a result too long to write as one string took more than one string holds", () => {
    const outcome = { _tag: "Succeeded" as const, result: loaded(urls(1)[0] ?? "", 10) }
    const error = Batcher.kind.overBoundError?.({
      bound: "item",
      maxOutcomeBytes: maxBatchPageResultBytes,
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

/**
 * A Batcher on a job queue on `storage` that keeps `floorBytes` free, with
 * the room `room` reads, and whose pages each load `loaded`.
 */
const flooredBatcher = (storage: Storage.Storage["Service"], floorBytes: number, room: Storage.Floor["room"]) =>
  Effect.flatMap(floorFor(floorBytes, room, maxBatchPageResultBytes), (floor) =>
    Batcher.layer.pipe(
      Layer.provide(JobQueue.layer({
        handlers: [JobQueue.handle(Batcher.kind, (request) => Effect.succeed(loaded(request.url)))],
        concurrency: 1,
        floor
      })),
      Layer.provide(Layer.succeed(Storage.Storage, storage)),
      Layer.build,
      Effect.map(Context.get(Batcher.Batcher))
    ))

const memoryStorage = Storage.layerMemory.pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))

describe("A Batch under the Engine's floor of free space", () => {
  it.live("says it waits, for storage, and that it goes on, around the pages it fetches once there is room", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const floorBytes = 1_024 * 1_024
      // Room for the floor and the Batch's requests, not for a page's result as it may be.
      const { set, room } = yield* setRoom(storage, { fileSystem: floorBytes + 500_000, database: 0 })
      const batcher = yield* flooredBatcher(storage, floorBytes, room)
      const batch = yield* batcher.submit(Schema.decodeUnknownSync(BatchRequest)({ urls: urls(1), mode: "http" }))
      const waited = yield* batcher.events(batch).pipe(
        Stream.takeUntil((event) => event.type === "batchWaiting"),
        Stream.runCollect,
        Effect.timeout("4 seconds")
      )
      assert.deepStrictEqual(waited, [{ type: "batchWaiting", sequence: 1, reason: "storage" }])
      // Room for the most a page's result may write, twice, and the margin.
      yield* Ref.set(set, {
        fileSystem: floorBytes * 1.25 + 2 * Storage.writtenBytesOfValue(maxBatchPageResultBytes),
        database: 0
      })
      const events = yield* Stream.runCollect(batcher.events(batch)).pipe(Effect.timeout("4 seconds"))
      assert.deepStrictEqual(events.map((event) => event.type), [
        "batchWaiting",
        "batchResumed",
        "pageEnded",
        "batchEnded"
      ])
      assert.deepStrictEqual(events.map((event) => event.sequence), [1, 2, 3, 4])
    }).pipe(Effect.scoped))

  it.live("refuses a Batch whose requests do not fit above the floor, with Internal, and keeps nothing of it", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      // A floor of 256 MiB, of which the file system keeps about 197 MB
      // alone: its free space holds that and the requests, and the room left
      // would not hold the rest.
      const floorBytes = 256 * 1_024 * 1_024
      const { room } = yield* setRoom(storage, { fileSystem: floorBytes, database: 4_096 })
      const batcher = yield* flooredBatcher(storage, floorBytes, room)
      const error = yield* Effect.flip(batcher.submit(Schema.decodeUnknownSync(BatchRequest)({ urls: urls(10) })))
      assert.strictEqual(error._tag, "Internal")
      assert.match(
        error.message,
        /^The Engine's disk has 268,435,456 bytes free on its file system and 4,096 bytes in its database's free pages, against a floor of 268,435,456 bytes; this Batch's requests, of [\d,]+ bytes, with what the pages being fetched may still write, may take [\d,]+ bytes as written, which pass through the database's log, on the file system, before they reach its pages, and the room left would be less than the floor, so it was not queued$/
      )
    }).pipe(Effect.scoped))

  it.live("names what the database's log holds when it is what leaves the room under the floor", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const megabyte = 1_024 * 1_024
      // A floor of 256 MiB, of which the file system keeps about 197 MB
      // alone, and half a megabyte over it, which holds the Batch's requests
      // but not with the megabyte the log holds, which a checkpoint may still
      // copy into the database's pages.
      const floorBytes = 256 * megabyte
      const { room } = yield* setRoom(storage, {
        fileSystem: floorBytes + megabyte / 2,
        database: 0,
        checkpointBytes: megabyte
      })
      const batcher = yield* flooredBatcher(storage, floorBytes, room)
      const error = yield* Effect.flip(batcher.submit(Schema.decodeUnknownSync(BatchRequest)({ urls: urls(1) })))
      assert.strictEqual(error._tag, "Internal")
      assert.include(error.message, "and its log holds 1,048,576 bytes that may still be copied into those pages")
      assert.match(error.message, /and the room left would be less than the floor, so it was not queued$/)
    }).pipe(Effect.scoped))

  it.live("names the part of the floor the file system keeps alone when it is what the file system cannot hold", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      // The default floor, 2 GiB of the database's free pages, and 32 MiB on
      // the file system, which holds the requests' log copy but not the part
      // of the floor it keeps alone: 64 MiB and a page's removal, its
      // request, its Site and its result.
      const megabyte = 1_024 * 1_024
      const { room } = yield* setRoom(storage, { fileSystem: 32 * megabyte, database: 2_048 * megabyte })
      const batcher = yield* flooredBatcher(storage, 1_024 * megabyte, room)
      const error = yield* Effect.flip(batcher.submit(Schema.decodeUnknownSync(BatchRequest)({ urls: urls(1) })))
      assert.strictEqual(error._tag, "Internal")
      assert.match(
        error.message,
        /the file system's free space cannot hold the log's copy, what the free pages do not, and the 196,975,643 bytes of the floor it keeps alone for the Engine's own writes and a page's removal, so it was not queued$/
      )
    }).pipe(Effect.scoped))

  it.live("says when the file system's free space is what cannot hold a Batch's requests, though the room holds the floor", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      // A gibibyte of the database's free pages, two above the floor of
      // one, and a page free on the file system.
      const { room } = yield* setRoom(storage, { fileSystem: 4_096, database: 2 * 1_024 * 1_024 * 1_024 })
      const batcher = yield* flooredBatcher(storage, 1_024 * 1_024 * 1_024, room)
      const error = yield* Effect.flip(batcher.submit(Schema.decodeUnknownSync(BatchRequest)({ urls: urls(1) })))
      assert.strictEqual(error._tag, "Internal")
      assert.match(
        error.message,
        /, against a floor of 1,073,741,824 bytes; .* and the file system's free space cannot hold the log's copy, what the free pages do not, and the 196,975,643 bytes of the floor it keeps alone for the Engine's own writes and a page's removal, so it was not queued$/
      )
    }).pipe(Effect.scoped))
})

describe("A Batch queued before jobs could grow", () => {
  it.live("runs to its end after the step that lets jobs grow, keeping what ended and starting each page left once more", () =>
    Effect.gen(function*() {
      // A database at the version before the step, with a Batch of four
      // pages queued as an Engine of that version queued it: its first
      // fetched, with its result and its event; its second taken by an
      // Engine that stopped while it fetched it; the others queued.
      const storage = yield* Storage.connectMemory(Storage.migrations.slice(0, 13))
      const { sql } = storage
      const batch = JobId.make(randomUUID())
      const pages = urls(4)
      const encode = Schema.encodeSync(Batcher.kind.itemJson)
      const [first = ""] = pages
      const earlier = Schema.encodeSync(Batcher.kind.outcomeJson)({ _tag: "Succeeded", result: loaded(first, 3) })
      yield* sql`INSERT INTO jobs (id, kind, status, submitted_at) VALUES (${batch}, 'batch', 'running', 0)`
      for (const [position, url] of pages.entries()) {
        const request = Schema.decodeUnknownSync(FetchRequest)({ url, mode: "http" })
        const input = encode(request)
        const site = Site.of(request.url)
        yield* sql`INSERT INTO job_item_inputs (job_id, position, input) VALUES (${batch}, ${position}, ${input})`
        yield* position === 0
          ? sql`INSERT INTO job_items (job_id, position, status, attempts, outcome, ended_at, site, started)
            VALUES (${batch}, ${position}, 'succeeded', 1, ${earlier}, 0, ${site}, 1)`
          : position === 1
          ? sql`INSERT INTO job_items (job_id, position, status, attempts, lease, lease_expires_at, site, started)
            VALUES (${batch}, ${position}, 'running', 1, 'stopped', 0, ${site}, 1)`
          : sql`INSERT INTO job_items (job_id, position, status, site, started)
            VALUES (${batch}, ${position}, 'queued', ${site}, 0)`
        yield* sql`UPDATE jobs SET stored_bytes = stored_bytes + ${Buffer.byteLength(input)} WHERE id = ${batch}`
      }
      yield* sql`UPDATE jobs SET stored_bytes = stored_bytes + ${Buffer.byteLength(earlier)} WHERE id = ${batch}`
      yield* sql`INSERT INTO job_events (job_id, sequence, type, position) VALUES (${batch}, 1, 'ItemEnded', 0)`
      yield* Storage.migrate(Storage.migrations).pipe(Effect.provideService(SqlClient.SqlClient, sql))
      const fetches = new Map<string, number>()
      const batcher = yield* Batcher.layer.pipe(
        Layer.provide(JobQueue.layer({
          handlers: [
            JobQueue.handle(Batcher.kind, (request) =>
              Effect.sync(() => {
                fetches.set(request.url, (fetches.get(request.url) ?? 0) + 1)
                return loaded(request.url, 10)
              }))
          ],
          concurrency: 1
        })),
        Layer.provide(Layer.succeed(Storage.Storage, storage)),
        Layer.build,
        Effect.map(Context.get(Batcher.Batcher))
      )
      const events = yield* Stream.runCollect(batcher.events(batch)).pipe(Effect.timeout("10 seconds"))
      assert.deepStrictEqual(
        events.map((event) =>
          event.type === "pageEnded" ? [event.type, event.position, event.page.status] : [event.type]
        ),
        [
          ["pageEnded", 0, "succeeded"],
          ["pageEnded", 1, "succeeded"],
          ["pageEnded", 2, "succeeded"],
          ["pageEnded", 3, "succeeded"],
          ["batchEnded"]
        ]
      )
      // The page that had ended is not fetched again, and keeps its result.
      assert.deepStrictEqual(Object.fromEntries(fetches), Object.fromEntries(pages.slice(1).map((url) => [url, 1])))
      const items = yield* sql<{ readonly position: number; readonly attempts: number; readonly outcome: string }>`
        SELECT position, attempts, outcome FROM job_items ORDER BY position`
      assert.deepStrictEqual(items.map(({ attempts, position }) => [position, attempts]), [[0, 1], [1, 2], [2, 1], [
        3,
        1
      ]])
      assert.strictEqual(items[0]?.outcome, earlier)
      assert.strictEqual((yield* batcher.get(batch)).status, "completed")
    }).pipe(Effect.scoped))
})

describe("A Batch's summary", () => {
  it.effect("reads none of the Batch's events, since a Batch's pages are never labelled, on a get, a list and a cancel", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const queue = yield* JobQueue.layer({
        handlers: [JobQueue.handle(Batcher.kind, (request) => Effect.succeed(loaded(request.url, 10)))],
        concurrency: 1
      }).pipe(
        Layer.provide(Layer.succeed(Storage.Storage, storage)),
        Layer.build,
        Effect.map(Context.get(JobQueue.JobQueue))
      )
      const batcher = yield* Batcher.layer.pipe(
        Layer.provide(Layer.succeed(JobQueue.JobQueue, queue)),
        Layer.build,
        Effect.map(Context.get(Batcher.Batcher))
      )
      const batches = [
        yield* batcher.submit(Schema.decodeUnknownSync(BatchRequest)({ urls: urls(20) })),
        yield* batcher.submit(Schema.decodeUnknownSync(BatchRequest)({ urls: urls(5) }))
      ]
      for (const batch of batches) yield* Stream.runDrain(queue.events(Batcher.kind, batch))
      const [first, second] = batches
      assert.isDefined(first)
      assert.isDefined(second)
      // Any read of an event's row by the table's name alone, as the queue's, fails from here.
      yield* hidingEvents(storage).hide
      const summary = yield* queue.get(first)
      assert.deepStrictEqual([summary.kind, summary.items.succeeded, summary.labels], ["batch", 20, {}])
      const listed = yield* queue.list
      assert.deepStrictEqual(listed.map((job) => [job.id, job.labels]), [[first, {}], [second, {}]])
      assert.deepStrictEqual((yield* queue.cancel(second)).labels, {})
      assert.strictEqual((yield* batcher.get(first)).status, "completed")
      // The Engine's own handler of Batches, of the same kind, gives none either.
      assert.isFalse(Batcher.handler({ maxSiteWaitMs: 0 }).givesLabels)
    }).pipe(Effect.scoped))
})
