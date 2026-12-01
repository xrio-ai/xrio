// SPDX-License-Identifier: AGPL-3.0-only
import {
  type Batch,
  type BatchCursor,
  batchCursor,
  type BatchEvent,
  type BatchPage,
  type BatchPart,
  type BatchRequest,
  type EndedPage,
  errorInfo,
  type FailureMeta,
  failureMetaOf,
  FetchRequest,
  FetchResponse,
  HttpUrl,
  Internal,
  InvalidRequest,
  type JobId,
  maxBatchPageRequestBytes,
  maxBatchPageResultBytes,
  maxBatchPartBytes,
  maxFetchUrls,
  NotFound,
  readBatchCursor,
  toErrorBody,
  toErrorReport,
  XrioError
} from "@xrio/contract"
import { Array as Arr, Context, Effect, Layer, Schema, Stream } from "effect"
import { randomUUID } from "node:crypto"
import { checkPageOptions, Fetcher } from "./Fetcher.ts"
import * as JobQueue from "./JobQueue.ts"
import * as Site from "./Site.ts"

/**
 * A page's failed Fetch: its error, and the id of its request, which its logs
 * and spans carry; a page with no Fetch of its own, as one its Batch's bound
 * kept from starting, has no request.
 */
const PageFailure = Schema.Struct({ requestId: Schema.optionalKey(Schema.String), error: XrioError })

type PageOutcome = JobQueue.ItemOutcome<FetchResponse, typeof PageFailure.Type>

const byteCount = (count: number) => `${count.toLocaleString("en-US")} bytes`

// What a result too large took: its bytes, or, too long to write at all, more than one string holds.
const tookBytes = (bytes: number | undefined) =>
  bytes === undefined
    ? `more than one string can hold, ${JobQueue.maxStringLength.toLocaleString("en-US")} characters`
    : byteCount(bytes)

// Why a Batch was not queued for the room on the Engine's disk: the room it
// had, in its parts, what keeping the Batch's requests would have written,
// the floor, and which part fell short.
const noRoomMessage = (error: JobQueue.JobNoRoom) => {
  const held = error.pendingBytes === 0
    ? ""
    : `, ${byteCount(error.pendingBytes)} of it held for cache files being written,`
  const log = error.checkpointBytes === 0
    ? ""
    : `, and its log holds ${byteCount(error.checkpointBytes)} that may still be copied into those pages`
  const room = `The Engine's disk has ${byteCount(error.fileSystemBytes)} free on its file system${held} and ` +
    `${byteCount(error.databaseBytes)} in its database's free pages${log}`
  const written = `this Batch's requests, of ${byteCount(error.bytes)}, with what the pages being fetched may ` +
    `still write, may take ${byteCount(error.writtenBytes)} as written, which pass through the database's log, ` +
    "on the file system, before they reach its pages"
  const short = error.short === "fileSystem"
    ? "and the file system's free space cannot hold the log's copy, what the free pages do not, and the " +
      `${byteCount(error.keptBytes)} of the floor it keeps alone for the Engine's own writes and a page's removal`
    : "and the room left would be less than the floor"
  return `${room}, against a floor of ${byteCount(error.floorBytes)}; ${written}, ${short}, so it was not queued`
}

// Where the bound comes from, so that its caller can find what to change.
const batchBoundPhrase = (maxStoredBytes: number) =>
  `the ${byteCount(maxStoredBytes)} a Batch keeps at most of its pages' requests and results, as the Engine's job ` +
  "setting maxStoredBytes sets"

/**
 * How a page ran, from the outcome that was not kept, for its error: its
 * request's id, its `meta` as a failure carries it, and `got`, the opening
 * of the error's message, which names what was not kept. A result from the
 * cache, which this Fetch did not load, has its request's id alone, since
 * the attempts and the cost in its `meta` are those of the load it came
 * from; a failed Fetch may have ended before any attempt began, as one whose
 * Site was held too long does, so its error is named, not a fetch.
 */
const ranAs = (outcome: PageOutcome) => {
  if (outcome._tag === "Succeeded") {
    const { requestId, cached } = outcome.result.meta
    // A result from the cache was not fetched by this Fetch.
    const got = cached ? "This page's result came from the cache, and" : "This page was fetched, but its result"
    return { requestId, meta: failureMetaOf(outcome.result.meta), got }
  }
  if (outcome._tag === "Failed") {
    const { error } = outcome.error
    const meta = "meta" in error ? error.meta : undefined
    const got = `This page's Fetch ended with ${errorInfo[error._tag].type}, and that error`
    return { requestId: outcome.error.requestId, meta, got }
  }
  // Never: a handler's outcome is a result or an error, the queue's own
  // never refused for its size.
  return { requestId: undefined, meta: undefined, got: "This page's outcome" }
}

/** The page's error, with its request's id and `meta` when it has them. */
const failure = (
  message: string,
  ran: { readonly requestId: string | undefined; readonly meta: FailureMeta | undefined }
): typeof PageFailure.Type => ({
  ...(ran.requestId === undefined ? {} : { requestId: ran.requestId }),
  error: new InvalidRequest({ message, ...(ran.meta === undefined ? {} : { meta: ran.meta }) })
})

/**
 * The error of a page whose result is not kept for its size, each saying
 * what is known of whether the page was fetched, so that its caller can
 * submit again those that were not: one whose result would take its Batch
 * past its bound, or whose failed Fetch's error would, or a page of the
 * Batch waiting once the Batch reached it, never fetched, or started before
 * and not started again, which may have been; or one whose result was
 * larger than one page's may be.
 */
const overBoundError = (detail: JobQueue.OverBound<FetchResponse, typeof PageFailure.Type>) => {
  if (detail.bound === "item") {
    const ran = ranAs(detail.outcome)
    return failure(
      `${ran.got} took ${tookBytes(detail.bytes)}, more than the ${byteCount(detail.maxOutcomeBytes)} ` +
        "a Batch keeps of one page's result, so it was not kept",
      ran
    )
  }
  const bound = batchBoundPhrase(detail.maxStoredBytes)
  if (detail.outcome !== undefined) {
    const ran = ranAs(detail.outcome)
    return failure(`${ran.got} would have taken the Batch past ${bound}, so it was not kept`, ran)
  }
  // A page waiting, with no outcome to tell how it ran.
  return failure(
    detail.started
      ? `The Batch reached ${bound}, before this page ended, and it was not started again, so it has no result; ` +
        "it may have been fetched"
      : `The Batch reached ${bound}, so this page was not fetched: submit it again in a new Batch to fetch it`,
    { requestId: undefined, meta: undefined }
  )
}

/**
 * The most bytes a part's answer writes for one of its pages beyond what
 * the page keeps, its request and its outcome, as JSON: the keys of its
 * URL and status; an error's type, `retryable` and request id beside the
 * error kept; or the opening of an error's message for a page Xrio gave up
 * on. Each is less than 200 bytes; a test measures them.
 */
export const pageFramingBytes = 1_024

/** The most bytes a part's answer writes beside its pages: its envelope, its `next` cursor and its `meta`. */
export const partFramingBytes = 1_024

/**
 * The most bytes one part's pages keep, their requests and outcomes
 * together, as the job queue counts them: what keeps the part's answer
 * within `maxBatchPartBytes`, beside what the answer writes around them.
 */
export const maxPartKeptBytes = maxBatchPartBytes - maxFetchUrls * pageFramingBytes - partFramingBytes

/**
 * Batch as a kind of job: each item is one page's Fetch, of its URL's Site,
 * and a page whose result is not kept for its size ends with `InvalidRequest`.
 */
export const kind = JobQueue.makeKind(
  "batch",
  { item: FetchRequest, result: FetchResponse, error: PageFailure },
  {
    siteOf: (request) => Site.of(request.url),
    maxOutcomeBytes: maxBatchPageResultBytes,
    maxInputBytes: maxBatchPageRequestBytes,
    overBoundError
  }
)

/**
 * Runs Batches on the job queue: many URLs in one call, each fetched as a
 * Fetch of its own, in a Fresh Session of its own, under its Site's
 * politeness limits. A Batch survives the Engine stopping: a page its Engine
 * was fetching when it stopped is fetched again by the next, from the start.
 */
export class Batcher extends Context.Service<Batcher, {
  /**
   * Queues a Batch, one page for each of its URLs, and gives its id at once.
   * A Batch whose options every page would refuse (`checkPageOptions`),
   * whose pages' requests alone take more than the bytes a Batch keeps at
   * most, or with a page whose request takes more than
   * `maxBatchPageRequestBytes`, fails with `InvalidRequest`, and one whose
   * requests the Engine's disk has too little room for above the floor of
   * free space it keeps fails with `Internal`; neither is queued.
   */
  readonly submit: (request: BatchRequest) => Effect.Effect<JobId, InvalidRequest | Internal>
  /**
   * Queues a Batch as `submit` does, and gives it as it was queued, read as
   * it was queued: so that a caller has it even when the Batch ends, and an
   * Engine that keeps no ended job removes it, before the caller could read
   * it.
   */
  readonly submitAndRead: (request: BatchRequest) => Effect.Effect<Batch, InvalidRequest | Internal>
  /** A Batch, and how many of its pages are where. */
  readonly get: (batch: JobId) => Effect.Effect<Batch, NotFound | Internal>
  /**
   * A part of a Batch's pages, in the order of its URLs, with the result or
   * error of each that ended: from the first, or after the page the `cursor`
   * of the part before names, at most `maxFetchUrls`, and only as many as
   * keep the part's answer within `maxBatchPartBytes`, but always one, so
   * that one read holds no more of the Batch's results than that. Its
   * `next` cursor reads the part after it, while more remain. A cursor that
   * is not in the Engine's form for this Batch, or that names its last page
   * or a later one, after which no part follows, fails with
   * `InvalidRequest`.
   */
  readonly pages: (
    batch: JobId,
    options?: { readonly cursor?: BatchCursor }
  ) => Effect.Effect<BatchPart, NotFound | InvalidRequest | Internal>
  /**
   * A Batch's progress events after the one numbered `after` (from the
   * first without it): those already recorded, then each as it happens,
   * until the Batch ends. The stream of an ended Batch ends with its
   * `batchEnded`, given again under its own number to a follower whose
   * `after` is at it or past it, unless the stream fails: so a stream that
   * ends with neither was cut.
   * They are read at most ten at a time, and only as many as keep their
   * pages' requests and results within `maxPartKeptBytes`, as a part's pages
   * are, but always one, so that one read holds no more of the Batch than a
   * read of a part does, the URL each event gives within it. With `eachRead`, each read
   * runs inside it, and a wait for the Batch's next event does not, so that
   * a caller can take its turn with other large reads for each read alone;
   * the hook gives with each read `delivered`, which ends once the caller
   * has delivered it, and the Batch is held against removal until then, so
   * that a caller who sends a read slowly never loses a Batch kept for no
   * time.
   */
  readonly events: (
    batch: JobId,
    options?: {
      readonly after?: number
      readonly eachRead?: JobQueue.EachRead
    }
  ) => Stream.Stream<BatchEvent, NotFound | Internal>
  /**
   * Cancels a Batch: its pages that have not started never will, those
   * being fetched stop, and those that ended keep their results. A Batch
   * that already ended is left as it is. Gives the Batch as it then stands,
   * even one the Engine keeps for no time once it ends, which `get` finds no
   * more.
   */
  readonly cancel: (batch: JobId) => Effect.Effect<Batch, NotFound | Internal>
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

const decodeUrl = Schema.decodeUnknownEffect(HttpUrl)

/**
 * The error for a Batch the Engine does not have. It names no id: the caller
 * has the one it sent, and an id is the caller's text, which a message, and so
 * a span's status and a log line, would carry as given, a line break and a
 * URL's query in it included.
 */
const notFound = () =>
  new NotFound({ message: "The Engine has no Batch of that id: it may have expired, or never existed" })

/**
 * The contract's errors for the queue's, which name no Batch's id the caller
 * sent, as `notFound` says why: a queue's reason that names a job names the
 * Engine's own id of one it found, never the caller's text.
 */
const asContractError = (error: JobQueue.JobNotFound | JobQueue.JobQueueFailed) =>
  error._tag === "JobNotFound"
    ? notFound()
    : new Internal({ message: `The Batch could not be read or changed: ${error.reason}` })

/** A Batch's job's summary as the Batch. */
const batchFrom = (summary: JobQueue.JobSummary): Batch => {
  const { total, queued, running, succeeded, failed, abandoned, cancelled } = summary.items
  return {
    kind: "batch",
    id: summary.id,
    status: summary.status,
    submittedAt: summary.submittedAt,
    ...(summary.endedAt === undefined ? {} : { endedAt: summary.endedAt }),
    ...(summary.expiresAt === undefined ? {} : { expiresAt: summary.expiresAt }),
    // A page the queue gave up on failed, as its result says.
    pages: { total, queued, running, succeeded, failed: failed + abandoned, cancelled }
  }
}

/** A job's summary as a Batch: another kind's job is no Batch. */
const batchOf = (summary: JobQueue.JobSummary) =>
  summary.kind === kind.name ? Effect.succeed(batchFrom(summary)) : Effect.fail(notFound())

/** Each event of a Batch's job as the Batch's: a page's with the URL its event read. */
const toEvent = (
  event: JobQueue.JobEvent<FetchResponse, typeof PageFailure.Type>
): Effect.Effect<BatchEvent, JobQueue.JobQueueFailed> => {
  if (event._tag === "JobEnded") {
    return Effect.succeed({ type: "batchEnded", sequence: event.sequence, status: event.status })
  }
  if (event._tag === "JobWaiting") {
    return Effect.succeed({ type: "batchWaiting", sequence: event.sequence, reason: event.reason })
  }
  if (event._tag === "JobResumed") return Effect.succeed({ type: "batchResumed", sequence: event.sequence })
  return decodeUrl(event.inputValue).pipe(
    Effect.mapError(() =>
      new JobQueue.JobQueueFailed({ reason: `event ${event.sequence} names a page whose URL does not read as one` })
    ),
    Effect.map((url): BatchEvent => ({
      type: "pageEnded",
      sequence: event.sequence,
      position: event.position,
      page: endedPage(url, event.outcome)
    }))
  )
}

/** Builds the Batcher on the job queue. */
export const make = Effect.fn("Batcher.make")(function*() {
  const queue = yield* JobQueue.JobQueue

  const submitAndRead = Effect.fn("Batcher.submitAndRead")(function*(request: BatchRequest) {
    const { urls, ...options } = request
    // What every page would fail with is refused before anything is queued:
    // no caller waits on a Batch, so its pages' errors would be the first it heard.
    yield* checkPageOptions(options)
    const summary = yield* queue.submitAndRead(kind, urls.map((url) => new FetchRequest({ ...options, url }))).pipe(
      Effect.mapError((error) =>
        error._tag === "JobOverBound"
          ? new InvalidRequest({
            message: `The Batch's pages' requests alone take ${byteCount(error.bytes)}, more than ${
              batchBoundPhrase(error.maxStoredBytes)
            }`
          })
          : error._tag === "JobItemOverBound"
          ? new InvalidRequest({
            message: `The Batch's page ${error.position + 1}'s request takes ${byteCount(error.bytes)} as kept, more ` +
              `than the ${byteCount(error.maxInputBytes)} a Batch keeps of one page's request, so it was not queued`
          })
          : error._tag === "JobSiteOverBound"
          ? new InvalidRequest({
            message: `The Batch's page ${error.position + 1}'s Site, its host's registrable domain, takes ` +
              `${byteCount(error.bytes)}, more than the ${byteCount(error.maxSiteBytes)} a DNS name takes at most, ` +
              `so no such host can be fetched and it was not queued`
          })
          : error._tag === "JobNoRoom"
          ? new Internal({ message: noRoomMessage(error) })
          : new Internal({ message: `The Batch could not be queued: ${error.reason}` })
      )
    )
    yield* Effect.annotateCurrentSpan({ batch: summary.id, pages: urls.length })
    return batchFrom(summary)
  })

  const submit = Effect.fn("Batcher.submit")(function*(request: BatchRequest) {
    return (yield* submitAndRead(request)).id
  })

  const get = Effect.fn("Batcher.get")(function*(batch: JobId) {
    return yield* batchOf(yield* queue.get(batch).pipe(Effect.mapError(asContractError)))
  })

  const pages = Effect.fn("Batcher.pages")(function*(batch: JobId, options: { readonly cursor?: BatchCursor } = {}) {
    const after = options.cursor === undefined ? undefined : yield* readBatchCursor(options.cursor, batch)
    const { items, next } = yield* queue.items(kind, batch, { after, limit: maxFetchUrls, maxBytes: maxPartKeptBytes })
      .pipe(Effect.mapError(asContractError))
    const part = items.map(({ input, status, outcome }): BatchPage => {
      if (outcome !== undefined) return endedPage(input.url, outcome)
      // An item ends with an outcome unless a cancel stopped it.
      return {
        url: input.url,
        status: status === "cancelled" ? "cancelled" : status === "queued" ? "queued" : "running"
      }
    })
    if (!Arr.isReadonlyArrayNonEmpty(part)) {
      // A Batch's pages are its URLs, at least one, and stay at their
      // positions, so only a cursor past its last page reads none.
      return yield* new InvalidRequest({
        message: "The cursor names this Batch's last page or a later one, after which no part follows"
      })
    }
    const kindNamed = { kind: "batch" } as const
    return next === undefined
      ? { ...kindNamed, pages: part }
      : { ...kindNamed, pages: part, next: batchCursor(batch, next) }
  })

  const events = (
    batch: JobId,
    options?: {
      readonly after?: number
      readonly eachRead?: JobQueue.EachRead
    }
  ): Stream.Stream<BatchEvent, NotFound | Internal> =>
    // A page's event gives its position, and its URL, the one part of its
    // request a follower needs: no other part of the request, however long
    // its options, reaches JavaScript. SQLite parses each page's request to
    // find its URL, one page at a time, holding about twice that request
    // while it does, and the URL it gives once more: at most about 48 MiB
    // for a request at `maxBatchPageRequestBytes` whose URL is nearly all of
    // it, and about 32 MiB for one whose URL is short.
    queue.events(kind, batch, { ...options, inputPath: "$.url", maxBytes: maxPartKeptBytes }).pipe(
      Stream.mapEffect(toEvent),
      Stream.mapError(asContractError),
      Stream.withSpan("Batcher.events")
    )

  const cancel = Effect.fn("Batcher.cancel")(function*(batch: JobId) {
    yield* get(batch)
    return yield* batchOf(yield* queue.cancel(batch).pipe(Effect.mapError(asContractError)))
  })

  return Batcher.of({ submit, submitAndRead, get, pages, events, cancel })
})

/** The Batcher as a Layer, on the job queue, whose Engine runs a `handler`. */
export const layer = Layer.effect(Batcher, make())
