// SPDX-License-Identifier: AGPL-3.0-only
import {
  type BatchCursor,
  Internal,
  type InvalidRequest,
  type Job,
  type JobEvent,
  type JobId,
  type JobPart,
  NotFound,
  readBatchCursor
} from "@xrio/contract"
import { Context, Effect, Layer, Stream } from "effect"
import * as Batcher from "./Batcher.ts"
import * as Crawler from "./Crawler.ts"
import * as JobQueue from "./JobQueue.ts"

/**
 * A job of any kind, read, followed and cancelled by its id alone, as the job
 * routes take it: each call asks the queue for the job's kind first, then the
 * reader of that kind, the Batcher or the Crawler, which answers in its own
 * kind's shape.
 */
export class Jobs extends Context.Service<Jobs, {
  /** A job, of its kind, and how many of its pages are where. */
  readonly get: (job: JobId) => Effect.Effect<Job, NotFound | Internal>
  /** A part of a job's pages, of its kind, read as its kind reads them (`Batcher.pages`, `Crawler.pages`). */
  readonly pages: (
    job: JobId,
    options?: { readonly cursor?: BatchCursor }
  ) => Effect.Effect<JobPart, NotFound | InvalidRequest | Internal>
  /** A job's progress events, of its kind, read and followed as its kind does (`Batcher.events`, `Crawler.events`). */
  readonly events: (
    job: JobId,
    options?: { readonly after?: number; readonly eachRead?: JobQueue.EachRead }
  ) => Stream.Stream<JobEvent, NotFound | Internal>
  /** Cancels a job, of its kind, and gives it as it then stands. */
  readonly cancel: (job: JobId) => Effect.Effect<Job, NotFound | Internal>
}>()("xrio/engine/Jobs") {}

/**
 * The error for a job the Engine does not have. It names no id, the caller's
 * text, as a Batch's and a Crawl's do.
 */
const notFound = () =>
  new NotFound({ message: "The Engine has no job of that id: it may have expired, or never existed" })

/** Builds the job routes' reader on the job queue, the Batcher and the Crawler. */
export const make = Effect.fn("Jobs.make")(function*() {
  const queue = yield* JobQueue.JobQueue
  // Each kind's reader, the Batcher or the Crawler, giving its own kind's shape, by the kind's name. A map, so that a
  // kind read from the database is looked for among these alone, whatever its name.
  const readers = new Map<string, Jobs["Service"]>([
    [Batcher.kind.name, yield* Batcher.Batcher],
    [Crawler.kind.name, yield* Crawler.Crawler]
  ])

  // The reader of the job's kind. A kind this Engine has no reader of, as a
  // newer Engine on the same database may have written, is a job it cannot
  // give in any shape, so it is not found here, as a Batch's reader does not
  // find a job of another kind.
  const readerOf = (job: JobId) =>
    queue.kindOf(job).pipe(
      Effect.mapError((error) =>
        error._tag === "JobNotFound"
          ? notFound()
          : new Internal({ message: `The job could not be read: ${error.reason}` })
      ),
      Effect.flatMap((kind) => {
        const reader = readers.get(kind)
        return reader === undefined ? Effect.fail(notFound()) : Effect.succeed(reader)
      })
    )

  const get = Effect.fn("Jobs.get")(function*(job: JobId) {
    return yield* (yield* readerOf(job)).get(job)
  })

  const pages = Effect.fn("Jobs.pages")(function*(job: JobId, options: { readonly cursor?: BatchCursor } = {}) {
    // A cursor not in the Engine's form for this id is refused before the job is looked for, as each kind's reader
    // refuses it first, so that a malformed one is the request's own problem whether or not the job is still kept.
    if (options.cursor !== undefined) yield* readBatchCursor(options.cursor, job)
    return yield* (yield* readerOf(job)).pages(job, options)
  })

  const events = (
    job: JobId,
    options?: { readonly after?: number; readonly eachRead?: JobQueue.EachRead }
  ): Stream.Stream<JobEvent, NotFound | Internal> =>
    Stream.unwrap(Effect.map(readerOf(job), (reader) => reader.events(job, options))).pipe(
      Stream.withSpan("Jobs.events")
    )

  const cancel = Effect.fn("Jobs.cancel")(function*(job: JobId) {
    return yield* (yield* readerOf(job)).cancel(job)
  })

  return Jobs.of({ get, pages, events, cancel })
})

/** The job routes' reader as a Layer, on the job queue, the Batcher and the Crawler. */
export const layer = Layer.effect(Jobs, make())
