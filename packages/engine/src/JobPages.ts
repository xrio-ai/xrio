// SPDX-License-Identifier: AGPL-3.0-only
import { Schema } from "effect"
import {
  Blocked,
  errorInfo,
  type FailureMeta,
  failureMetaOf,
  type FetchResponse,
  Internal,
  InvalidRequest,
  maxBatchPartBytes,
  maxFetchUrls,
  NotFound,
  XrioError
} from "xrio-contract"
import * as JobQueue from "./JobQueue.ts"

/**
 * What the kinds of job whose items are pages, Batch and Crawl, share: how
 * many of a job's pages one read holds, a page's error as the queue keeps it,
 * the errors a page and a submit end with for the bounds the queue keeps, and
 * those of a read of a job the Engine does not have, each naming the kind of
 * job it is of.
 */

/**
 * The most bytes a part's answer writes for one of its pages beyond what
 * the page keeps, its request and its outcome, as JSON: the keys of its
 * URL and status; for a Crawl's page, the keys of its depth and a skip's
 * reason, and its `links` counts, which neither its request nor its outcome
 * holds; an error's type, `retryable` and request id beside the error kept;
 * or the opening of an error's message for a page Xrio gave up on. Each is
 * less than 200 bytes; the Batcher's tests and the Crawler's each measure
 * them, a page of each outcome.
 */
export const pageFramingBytes = 1_024

/** The most bytes a part's answer writes beside its pages: its envelope, its `next` cursor and its `meta`. */
export const partFramingBytes = 1_024

/**
 * The most bytes one part's pages keep, their requests and outcomes
 * together, as the job queue counts them: what keeps the part's answer
 * within `maxBatchPartBytes`, beside what the answer writes around them. A
 * job's events are read within it too, so that one read of them holds no
 * more of the job than a read of a part does.
 */
export const maxPartKeptBytes = maxBatchPartBytes - maxFetchUrls * pageFramingBytes - partFramingBytes

/**
 * A page's failed Fetch: its error, and the id of its request, which its logs
 * and spans carry; a page with no Fetch of its own, as one its job's bound
 * kept from starting, has no request.
 */
export const PageFailure = Schema.Struct({ requestId: Schema.optionalKey(Schema.String), error: XrioError })
export type PageFailure = typeof PageFailure.Type

/** The kind of job a message is of, as it names it. */
export type JobNoun = "Batch" | "Crawl"

/** `count` bytes, in words. */
const byteCount = (count: number) => `${count.toLocaleString("en-US")} bytes`

// What a result too large took: its bytes, or, too long to write at all, more than one string holds.
const tookBytes = (bytes: number | undefined) =>
  bytes === undefined
    ? `more than one string can hold, ${JobQueue.maxStringLength.toLocaleString("en-US")} characters`
    : byteCount(bytes)

/**
 * Why a job was not queued for the room on the Engine's disk: the room it
 * had, in its parts, what keeping `requests`, the job's requests as the
 * message names them, would have written, the floor, and which part fell
 * short.
 */
const noRoomMessage = (error: JobQueue.JobNoRoom, requests: string) => {
  const held = error.pendingBytes === 0
    ? ""
    : `, ${byteCount(error.pendingBytes)} of it held for cache files being written,`
  const log = error.checkpointBytes === 0
    ? ""
    : `, and its log holds ${byteCount(error.checkpointBytes)} that may still be copied into those pages`
  const room = `The Engine's disk has ${byteCount(error.fileSystemBytes)} free on its file system${held} and ` +
    `${byteCount(error.databaseBytes)} in its database's free pages${log}`
  const written = `${requests}, of ${byteCount(error.bytes)}, with what the pages being fetched may ` +
    `still write, may take ${byteCount(error.writtenBytes)} as written, which pass through the database's log, ` +
    "on the file system, before they reach its pages"
  const short = error.short === "fileSystem"
    ? "and the file system's free space cannot hold the log's copy, what the free pages do not, and the " +
      `${byteCount(error.keptBytes)} of the floor it keeps alone for the Engine's own writes and a page's removal`
    : "and the room left would be less than the floor"
  return `${room}, against a floor of ${byteCount(error.floorBytes)}; ${written}, ${short}, so it was not queued`
}

/** Where a job's bound comes from, so that its caller can find what to change. */
const boundPhrase = (maxStoredBytes: number, noun: JobNoun) =>
  `the ${byteCount(maxStoredBytes)} a ${noun} keeps at most of its pages' requests and results, as the Engine's job ` +
  "setting maxStoredBytes sets"

/**
 * How a page ran, from the outcome that was not kept, for its error: its
 * request's id, its `meta` as a failure carries it, and `got`, the opening
 * of the error's message, which names what was not kept.
 */
export interface Ran {
  readonly requestId: string | undefined
  readonly meta: FailureMeta | undefined
  readonly got: string
}

/**
 * How a page whose Fetch gave `response` ran. A result from the cache, which
 * this Fetch did not load, has its request's id alone, since the attempts
 * and the cost in its `meta` are those of the load it came from.
 */
export const ranAsFetched = (response: FetchResponse): Ran => {
  const { requestId, cached } = response.meta
  // A result from the cache was not fetched by this Fetch.
  const got = cached ? "This page's result came from the cache, and" : "This page was fetched, but its result"
  return { requestId, meta: failureMetaOf(response.meta), got }
}

/** How a page whose Fetch failed ran: a failed Fetch may have ended before any attempt began, so its error is named. */
const ranAsFailure = (failure: PageFailure): Ran => {
  const { error } = failure
  return {
    requestId: failure.requestId,
    meta: "meta" in error ? error.meta : undefined,
    got: `This page's Fetch ended with ${errorInfo[error._tag].type}, and that error`
  }
}

/** The page's error, with its request's id and `meta` when it has them. */
const failure = (message: string, ran: Pick<Ran, "requestId" | "meta">): PageFailure => ({
  ...(ran.requestId === undefined ? {} : { requestId: ran.requestId }),
  error: new InvalidRequest({ message, ...(ran.meta === undefined ? {} : { meta: ran.meta }) })
})

/**
 * A page's outcome without the page its site refused, for one whose Fetch
 * ended `Blocked` with it (`FetchRequest.blockedPage`, on by default): the
 * block, kept as it is but for that page, in place of an outcome too large
 * for its job's or one page's room (`JobQueue.JobKind.lighter`), a job of
 * the kind `noun` names. So a job keeps saying that the site refused the
 * page, as it did before a refused page was kept by default, rather than
 * ending it with `InvalidRequest` and its pages not yet fetched with it. The
 * first says the page was left out for its size, so that the block is not
 * read as one of a page that could not be read; the second, tried when the
 * job has no room for those words, is the block as it would be without the
 * refused page, so that a refused page never costs its page's block. Nothing
 * for any other outcome.
 */
export const withoutRefusedPage = (noun: JobNoun) =>
<Result, Failure extends PageFailure>(
  outcome: JobQueue.ItemOutcome<Result, Failure>
): ReadonlyArray<JobQueue.ItemOutcome<Result, Failure>> => {
  if (outcome._tag !== "Failed" || outcome.error.error._tag !== "Blocked") return []
  const { attempts, message, meta, page, status, verdict } = outcome.error.error
  if (page === undefined) return []
  const blocked = (text: string) => {
    const error = new Blocked({ message: text, verdict, status, attempts, ...(meta === undefined ? {} : { meta }) })
    return { ...outcome, error: { ...outcome.error, error } }
  }
  return [
    blocked(
      `${message}. The page the site refused is not kept with this error: it took more than the ${noun} had room for`
    ),
    blocked(message)
  ]
}

/**
 * The error of a page whose result is not kept for its size, for a kind of
 * job whose results `ranAsResult` reads, each saying what is known of whether
 * the page was fetched, so that its caller can fetch again those that were
 * not: one whose result would take its job past its bound, or whose failed
 * Fetch's error would, or a page of the job waiting once the job reached it,
 * never fetched, or started before and not started again, which may have
 * been; or one whose result was larger than one page's may be.
 */
export const overBoundError = <Result>(noun: JobNoun, ranAsResult: (result: Result) => Ran) =>
(
  detail: JobQueue.OverBound<Result, PageFailure>
): PageFailure => {
  const ranAs = (outcome: JobQueue.ItemOutcome<Result, PageFailure>): Ran =>
    outcome._tag === "Succeeded"
      ? ranAsResult(outcome.result)
      : outcome._tag === "Failed"
      ? ranAsFailure(outcome.error)
      // Never: a handler's outcome is a result or an error, the queue's own never refused for its size.
      : { requestId: undefined, meta: undefined, got: "This page's outcome" }
  if (detail.bound === "item") {
    const ran = ranAs(detail.outcome)
    return failure(
      `${ran.got} took ${tookBytes(detail.bytes)}, more than the ${byteCount(detail.maxOutcomeBytes)} ` +
        `a ${noun} keeps of one page's result, so it was not kept`,
      ran
    )
  }
  const bound = boundPhrase(detail.maxStoredBytes, noun)
  if (detail.outcome !== undefined) {
    const ran = ranAs(detail.outcome)
    return failure(`${ran.got} would have taken the ${noun} past ${bound}, so it was not kept`, ran)
  }
  // A page waiting, with no outcome to tell how it ran.
  const again = noun === "Batch" ? ": submit it again in a new Batch to fetch it" : ""
  return failure(
    detail.started
      ? `The ${noun} reached ${bound}, before this page ended, and it was not started again, so it has no result; ` +
        "it may have been fetched"
      : `The ${noun} reached ${bound}, so this page was not fetched${again}`,
    { requestId: undefined, meta: undefined }
  )
}

/**
 * What a submit's message names, by the kind of job: a Batch's pages are its
 * URLs, so a page is named by its position among them; a Crawl's one page at
 * submit is its start, which its request gives.
 */
const submitted: {
  readonly [Noun in JobNoun]: {
    /** The pages' requests together, and the verb that agrees with them. */
    readonly requests: string
    /** The request of the page at `position`. */
    readonly request: (position: number) => string
    /** The Site of the page at `position`, and what it is. */
    readonly site: (position: number) => string
    /** The pages' requests together, as a message on the disk's room names them. */
    readonly kept: string
  }
} = {
  Batch: {
    requests: "pages' requests alone take",
    request: (position) => `page ${position + 1}'s request`,
    site: (position) => `page ${position + 1}'s Site, its host's registrable domain`,
    kept: "this Batch's requests"
  },
  Crawl: {
    requests: "request takes",
    request: () => "request",
    site: () => "Site, its start URL's registrable domain",
    kept: "this Crawl's request"
  }
}

/**
 * The contract's error for the queue's on a submit of a job of `noun`'s
 * kind: a job past one of the queue's bounds is the request's, and refused
 * with `InvalidRequest`, which says which bound and by how much; one the
 * Engine's disk has too little room for, or that the queue could not keep,
 * is the Engine's, `Internal`. Neither is queued.
 */
export const submitError = (noun: JobNoun) =>
(
  error:
    | JobQueue.JobOverBound
    | JobQueue.JobItemOverBound
    | JobQueue.JobSiteOverBound
    | JobQueue.JobNoRoom
    | JobQueue.JobQueueFailed
): InvalidRequest | Internal => {
  const words = submitted[noun]
  if (error._tag === "JobOverBound") {
    return new InvalidRequest({
      message: `The ${noun}'s ${words.requests} ${byteCount(error.bytes)}, more than ${
        boundPhrase(error.maxStoredBytes, noun)
      }`
    })
  }
  if (error._tag === "JobItemOverBound") {
    return new InvalidRequest({
      message: `The ${noun}'s ${words.request(error.position)} takes ${byteCount(error.bytes)} as kept, more ` +
        `than the ${byteCount(error.maxInputBytes)} a ${noun} keeps of one page's request, so it was not queued`
    })
  }
  if (error._tag === "JobSiteOverBound") {
    return new InvalidRequest({
      message: `The ${noun}'s ${words.site(error.position)}, takes ${byteCount(error.bytes)}, more than the ` +
        `${byteCount(error.maxSiteBytes)} a DNS name takes at most, so no such host can be fetched and it was ` +
        "not queued"
    })
  }
  return error._tag === "JobNoRoom"
    ? new Internal({ message: noRoomMessage(error, words.kept) })
    : new Internal({ message: `The ${noun} could not be queued: ${error.reason}` })
}

/** What a message names a job by: its kind, or `job` while its kind is not known. */
export type JobName = JobNoun | "job"

/**
 * The error for a job the Engine does not have, named as `name`. It names no
 * id: the caller has the one it sent, and an id is the caller's text, which a
 * message, and so a span's status and a log line, would carry as given, a
 * line break and a URL's query in it included.
 */
export const notFound = (name: JobName) =>
  new NotFound({ message: `The Engine has no ${name} of that id: it may have expired, or never existed` })

/**
 * The contract's errors for the queue's on a read of a job named as `name`,
 * or a change to it, `doing` saying which the message names. Neither names
 * the id the caller sent, as `notFound` says why: a queue's reason that names
 * a job names the Engine's own id of one it found, never the caller's text.
 */
export const readError = (name: JobName, doing: "read" | "read or changed") =>
(
  error: JobQueue.JobNotFound | JobQueue.JobQueueFailed
): NotFound | Internal =>
  error._tag === "JobNotFound"
    ? notFound(name)
    : new Internal({ message: `The ${name} could not be ${doing}: ${error.reason}` })
