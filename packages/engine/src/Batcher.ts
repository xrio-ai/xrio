// SPDX-License-Identifier: AGPL-3.0-only
import {
  type Batch,
  type BatchEvent,
  type BatchPage,
  type BatchRequest,
  type EndedPage,
  FetchRequest,
  FetchResponse,
  type HttpUrl,
  Internal,
  type JobId,
  maxFetchUrls,
  NotFound,
  toErrorBody,
  toErrorReport,
  XrioError
} from "@xrio/contract"
import { Context, Effect, Layer, Schema, Stream } from "effect"
import { randomUUID } from "node:crypto"
import { Fetcher } from "./Fetcher.ts"
import * as JobQueue from "./JobQueue.ts"
import * as Site from "./Site.ts"

/** A page's failed Fetch: its error, and the id of its request, which its logs and spans carry. */
const PageFailure = Schema.Struct({ requestId: Schema.String, error: XrioError })

/** Batch as a kind of job: each item is one page's Fetch, of its URL's Site. */
export const kind = JobQueue.makeKind(
  "batch",
  { item: FetchRequest, result: FetchResponse, error: PageFailure },
  { siteOf: (request) => Site.of(request.url) }
)

type PageOutcome = JobQueue.ItemOutcome<FetchResponse, typeof PageFailure.Type>

/**
 * Runs Batches on the job queue: many URLs in one call, each fetched as a
 * Fetch of its own, in a Fresh Session of its own, under its Site's
 * politeness limits. A Batch survives the Engine stopping: a page its Engine
 * was fetching when it stopped is fetched again by the next, from the start.
 */
export class Batcher extends Context.Service<Batcher, {
  /** Queues a Batch, one page for each of its URLs, and gives its id at once. */
  readonly submit: (request: BatchRequest) => Effect.Effect<JobId, Internal>
  /** A Batch, and how many of its pages are where. */
  readonly get: (batch: JobId) => Effect.Effect<Batch, NotFound | Internal>
  /**
   * A part of a Batch's pages, in the order of its URLs, with the result or
   * error of each that ended: at most `maxFetchUrls`, after the position
   * `after`, from the first without it, so that one read holds at most as
   * many pages' results as one Fetch gives. `next` is the position of the
   * last page given, to read the part after it, while more remain. This is
   * the Engine's own interface: how an interface over HTTP pages a Batch's
   * results is for the contract to settle when that interface is built.
   */
  readonly pages: (
    batch: JobId,
    options?: { readonly after?: number }
  ) => Effect.Effect<BatchPages, NotFound | Internal>
  /**
   * A Batch's progress events after the one numbered `after` (from the
   * first without it): those already recorded, then each as it happens,
   * until the Batch ends.
   */
  readonly events: (
    batch: JobId,
    options?: { readonly after?: number }
  ) => Stream.Stream<BatchEvent, NotFound | Internal>
  /**
   * Cancels a Batch: its pages that have not started never will, those
   * being fetched stop, and those that ended keep their results. A Batch
   * that already ended is left as it is.
   */
  readonly cancel: (batch: JobId) => Effect.Effect<void, NotFound | Internal>
}>()("xrio/engine/Batcher") {}

/** How Batches fetch their pages. */
export interface HandlerOptions {
  /**
   * How long a hold of a page's Site, by its errors or its `Retry-After`,
   * that outlasts the page's own time may last, from when the page finds
   * it, for the page to wait for it: no caller waits for a page of a Batch,
   * so a page that only had to wait is not lost to it. A longer hold fails
   * the page with a timeout, as it does a Fetch. A page already running waits
   * out, in its place, a hold that ends within its own time, as a Fetch does.
   */
  readonly maxSiteWaitMs: number
}

/** A part of a Batch's pages, and the position to read the next part after, while more remain. */
export interface BatchPages {
  readonly pages: ReadonlyArray<BatchPage>
  readonly next?: number
}

/**
 * Fetches each page of a Batch, for the job queue to run. A page's Fetch
 * gets an id of its own, which a failure keeps. A page whose Site is held
 * past its time, but within `maxSiteWaitMs`, goes back to the queue, which
 * starts it once the hold ends and meanwhile starts other Sites' pages in
 * its place.
 */
export const handler = (options: HandlerOptions) =>
  JobQueue.handle(kind, (request) =>
    Effect.gen(function*() {
      const fetcher = yield* Fetcher
      const requestId = randomUUID()
      return yield* fetcher.fetchUnlessHeld(request, { requestId, maxSiteWaitMs: options.maxSiteWaitMs }).pipe(
        Effect.mapError((error) => error._tag === "SiteHeld" ? new JobQueue.HandBack() : { requestId, error })
      )
    }))

/** A page that ended, as the contract gives it: its result, its error, or the queue's reason for giving up on it. */
const endedPage = (url: HttpUrl, outcome: PageOutcome): EndedPage => {
  if (outcome._tag === "Succeeded") {
    return { url, status: "succeeded", data: outcome.result.data, meta: outcome.result.meta }
  }
  if (outcome._tag === "Failed") {
    return { url, status: "failed", ...toErrorBody(outcome.error.error, outcome.error.requestId) }
  }
  return {
    url,
    status: "failed",
    error: toErrorReport(new Internal({ message: `Xrio gave up on the page: ${outcome.reason}` }))
  }
}

const notFound = (batch: JobId) => new NotFound({ message: `No Batch has the id ${batch}` })

/** The contract's errors for the queue's. */
const asContractError = (batch: JobId) => (error: JobQueue.JobNotFound | JobQueue.JobQueueFailed) =>
  error._tag === "JobNotFound"
    ? notFound(batch)
    : new Internal({ message: `The Batch ${batch} could not be read or changed: ${error.reason}` })

/** Builds the Batcher on the job queue. */
export const make = Effect.fn("Batcher.make")(function*() {
  const queue = yield* JobQueue.JobQueue

  const submit = Effect.fn("Batcher.submit")(function*(request: BatchRequest) {
    const { urls, ...options } = request
    const batch = yield* queue.submit(kind, urls.map((url) => new FetchRequest({ ...options, url }))).pipe(
      Effect.mapError((error) => new Internal({ message: `The Batch could not be queued: ${error.reason}` }))
    )
    yield* Effect.annotateCurrentSpan({ batch, pages: urls.length })
    return batch
  })

  const get = Effect.fn("Batcher.get")(function*(batch: JobId) {
    const summary = yield* queue.get(batch).pipe(Effect.mapError(asContractError(batch)))
    // Another kind's job is no Batch.
    if (summary.kind !== kind.name) return yield* notFound(batch)
    const { total, queued, running, succeeded, failed, abandoned, cancelled } = summary.items
    return {
      id: summary.id,
      status: summary.status,
      submittedAt: summary.submittedAt,
      ...(summary.endedAt === undefined ? {} : { endedAt: summary.endedAt }),
      ...(summary.expiresAt === undefined ? {} : { expiresAt: summary.expiresAt }),
      // A page the queue gave up on failed, as its result says.
      pages: { total, queued, running, succeeded, failed: failed + abandoned, cancelled }
    } satisfies Batch
  })

  const pages = Effect.fn("Batcher.pages")(function*(batch: JobId, options: { readonly after?: number } = {}) {
    const { items, next } = yield* queue.items(kind, batch, { after: options.after, limit: maxFetchUrls }).pipe(
      Effect.mapError(asContractError(batch))
    )
    const part = items.map(({ input, status, outcome }): BatchPage => {
      if (outcome !== undefined) return endedPage(input.url, outcome)
      // An item ends with an outcome unless a cancel stopped it.
      return {
        url: input.url,
        status: status === "cancelled" ? "cancelled" : status === "queued" ? "queued" : "running"
      }
    })
    return next === undefined ? { pages: part } : { pages: part, next }
  })

  const events = (
    batch: JobId,
    options?: { readonly after?: number }
  ): Stream.Stream<BatchEvent, NotFound | Internal> =>
    Stream.unwrap(Effect.gen(function*() {
      // An event gives its page's position; its URL is the request's.
      const urls = (yield* queue.inputs(kind, batch)).map((page) => page.url)
      const toEvent = (event: JobQueue.JobEvent<FetchResponse, typeof PageFailure.Type>) => {
        if (event._tag === "JobEnded") {
          return Effect.succeed<BatchEvent>({ type: "batchEnded", sequence: event.sequence, status: event.status })
        }
        const url = urls[event.position]
        return url === undefined
          ? Effect.fail(
            new JobQueue.JobQueueFailed({ reason: `event ${event.sequence} names a page it does not have` })
          )
          : Effect.succeed<BatchEvent>({
            type: "pageEnded",
            sequence: event.sequence,
            position: event.position,
            page: endedPage(url, event.outcome)
          })
      }
      return Stream.mapEffect(queue.events(kind, batch, options), toEvent)
    })).pipe(Stream.mapError(asContractError(batch)), Stream.withSpan("Batcher.events"))

  const cancel = Effect.fn("Batcher.cancel")(function*(batch: JobId) {
    yield* get(batch)
    yield* queue.cancel(batch).pipe(Effect.mapError(asContractError(batch)))
  })

  return Batcher.of({ submit, get, pages, events, cancel })
})

/** The Batcher as a Layer, on the job queue, whose Engine runs a `handler`. */
export const layer = Layer.effect(Batcher, make())
