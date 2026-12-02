// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import {
  BatchCursor,
  BatchRequest,
  CrawlRequest,
  HttpUrl,
  type Internal,
  type InvalidRequest,
  JobId,
  type NotFound
} from "@xrio/contract"
import { Context, Effect, Layer, Option, Schema, Stream, Tracer } from "effect"
import * as Batcher from "../src/Batcher.ts"
import * as Crawler from "../src/Crawler.ts"
import * as JobQueue from "../src/JobQueue.ts"
import * as Jobs from "../src/Jobs.ts"
import * as Storage from "../src/Storage.ts"
import { crawlWebhooks } from "./CrawlWebhooks.ts"

const url = HttpUrl.make("https://example.com/")

/**
 * The job routes' reader, with the Batcher and the Crawler it asks and the
 * queue they share, on a database in memory, running no item: so that each
 * job stays as it was submitted until a test changes it.
 */
const services = Jobs.layer.pipe(
  Layer.provideMerge(Layer.merge(Batcher.layer, Crawler.layer)),
  Layer.provide(crawlWebhooks),
  Layer.provideMerge(JobQueue.layer({ handlers: [], concurrency: 0 })),
  Layer.provide(Storage.layerMemory),
  Layer.build,
  Effect.map((context) => ({
    jobs: Context.get(context, Jobs.Jobs),
    batcher: Context.get(context, Batcher.Batcher),
    crawler: Context.get(context, Crawler.Crawler),
    queue: Context.get(context, JobQueue.JobQueue)
  }))
)

/** A kind of job named `name`, which no reader of the job routes knows, as a newer Engine on the same database may write. */
const unknownKind = (name: string) =>
  JobQueue.makeKind(name, { item: Schema.String, result: Schema.String, error: Schema.String }, {})

/** A Tracer that keeps each span it makes, so that a test can read which spans each has above it. */
const recordingTracer = () => {
  const spans: Array<Tracer.Span> = []
  const tracer = Tracer.make({
    span(options) {
      const span = Tracer.nativeTracer.span(options)
      spans.push(span)
      return span
    }
  })
  return { spans, tracer }
}

/** The names of the spans above `span`, the nearest first. */
const spansAbove = (span: Tracer.Span) => {
  const names: Array<string> = []
  let parent = span.parent
  while (Option.isSome(parent) && parent.value._tag === "Span") {
    names.push(parent.value.name)
    parent = parent.value.parent
  }
  return names
}

describe("Jobs", () => {
  it.effect("reads, follows and cancels a Batch and a Crawl by their ids alone, each in its own kind's shape", () =>
    Effect.gen(function*() {
      const { batcher, crawler, jobs } = yield* services
      const batch = yield* batcher.submit(new BatchRequest({ urls: [url] }))
      const crawl = yield* crawler.submit(new CrawlRequest({ url, limit: 5 }))

      const [readBatch, readCrawl] = [yield* jobs.get(batch), yield* jobs.get(crawl)]
      assert.deepStrictEqual([readBatch.kind, readBatch.id, readCrawl.kind, readCrawl.id], [
        "batch",
        batch,
        "crawl",
        crawl
      ])
      // A Crawl's own fields, which no Batch has.
      assert.strictEqual(readCrawl.kind === "crawl" ? readCrawl.limit : undefined, 5)

      const [batchPart, crawlPart] = [yield* jobs.pages(batch), yield* jobs.pages(crawl)]
      assert.deepStrictEqual(batchPart, { kind: "batch", pages: [{ url, status: "queued" }] })
      assert.deepStrictEqual(crawlPart, { kind: "crawl", pages: [{ url, status: "queued", depth: 0 }] })

      // A cancel answers in the job's kind, and its stream then ends with that kind's end.
      const [cancelledBatch, cancelledCrawl] = [yield* jobs.cancel(batch), yield* jobs.cancel(crawl)]
      assert.deepStrictEqual(
        [cancelledBatch.kind, cancelledBatch.status, cancelledCrawl.kind, cancelledCrawl.status],
        ["batch", "cancelled", "crawl", "cancelled"]
      )
      assert.deepStrictEqual([...yield* Stream.runCollect(jobs.events(batch))], [
        { type: "batchEnded", sequence: 1, status: "cancelled" }
      ])
      assert.deepStrictEqual([...yield* Stream.runCollect(jobs.events(crawl))], [
        { type: "jobEnded", kind: "crawl", sequence: 1, status: "cancelled" }
      ])
    }).pipe(Effect.scoped))

  it.effect("finds no job the Engine does not have, naming no id, on each read and the cancel", () =>
    Effect.gen(function*() {
      const { jobs } = yield* services
      // An id that holds what a caller may send, which no message repeats.
      const missing = JobId.make("never-submitted?token=secret")
      const errors = [
        yield* Effect.flip(jobs.get(missing)),
        yield* Effect.flip(jobs.pages(missing)),
        yield* Effect.flip(jobs.cancel(missing)),
        yield* Effect.flip(Stream.runCollect(jobs.events(missing)))
      ]
      for (const error of errors) {
        assert.deepStrictEqual([error._tag, error.message], [
          "NotFound",
          "The Engine has no job of that id: it may have expired, or never existed"
        ])
        assert.notInclude(error.message, "never-submitted")
        assert.notInclude(error.message, "secret")
      }
    }).pipe(Effect.scoped))

  it.effect("finds no job of a kind it has no reader of, a kind named as an object's own member among them, and leaves it as it was", () =>
    Effect.gen(function*() {
      const { jobs, queue } = yield* services
      // Names a lookup on a plain object would find a member of Object's by.
      for (const name of ["survey", "constructor", "toString", "__proto__"]) {
        const job = yield* queue.submit(unknownKind(name), ["first"])
        const reads: ReadonlyArray<Effect.Effect<unknown, NotFound | InvalidRequest | Internal>> = [
          jobs.get(job),
          jobs.pages(job),
          jobs.cancel(job),
          Stream.runCollect(jobs.events(job))
        ]
        for (const read of reads) assert.strictEqual((yield* Effect.flip(read))._tag, "NotFound", name)
        // Nothing cancelled it: its one item still waits.
        assert.deepStrictEqual([(yield* queue.get(job)).status, (yield* queue.get(job)).items.queued], [
          "running",
          1
        ], name)
      }
    }).pipe(Effect.scoped))

  it.effect("refuses a cursor not in the Engine's form before it looks for the job, so a job that is gone refuses it too", () =>
    Effect.gen(function*() {
      const { batcher, jobs } = yield* services
      const batch = yield* batcher.submit(new BatchRequest({ urls: [url] }))
      for (const job of [batch, JobId.make("expired-or-never-submitted")]) {
        const refused = yield* Effect.flip(jobs.pages(job, { cursor: BatchCursor.make("a") }))
        assert.strictEqual(refused._tag, "InvalidRequest", job)
      }
    }).pipe(Effect.scoped))

  it.effect("follows a job's events in a span of its own, above its kind's", () =>
    Effect.gen(function*() {
      const { crawler, jobs } = yield* services
      const crawl = yield* crawler.submit(new CrawlRequest({ url }))
      yield* crawler.cancel(crawl)
      const { spans, tracer } = recordingTracer()
      yield* Stream.runDrain(jobs.events(crawl)).pipe(Effect.provideService(Tracer.Tracer, tracer))
      const kinds = spans.filter((span) => span.name === "Crawler.events")
      assert.lengthOf(kinds, 1)
      assert.include(spansAbove(kinds[0]!), "Jobs.events")
      // The kind's lookup, which each follow makes first, is within it too.
      const lookups = spans.filter((span) => span.name === "JobQueue.kindOf")
      assert.lengthOf(lookups, 1)
      assert.include(spansAbove(lookups[0]!), "Jobs.events")
    }).pipe(Effect.scoped))
})
