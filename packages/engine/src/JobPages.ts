// SPDX-License-Identifier: AGPL-3.0-only
import {
  errorInfo,
  type FailureMeta,
  failureMetaOf,
  type FetchResponse,
  InvalidRequest,
  XrioError
} from "@xrio/contract"
import { Schema } from "effect"
import * as JobQueue from "./JobQueue.ts"

/**
 * What the kinds of job whose items are pages, Batch and Crawl, share: a
 * page's error as the queue keeps it, and the errors a page and a submit end
 * with for the bounds the queue keeps, each naming the kind of job it is of.
 */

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
export const byteCount = (count: number) => `${count.toLocaleString("en-US")} bytes`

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
export const noRoomMessage = (error: JobQueue.JobNoRoom, requests: string) => {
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
export const boundPhrase = (maxStoredBytes: number, noun: JobNoun) =>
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
