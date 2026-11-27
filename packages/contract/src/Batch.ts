// SPDX-License-Identifier: MIT
import { Effect, Schema } from "effect"
import { HttpUrl, RequestMeta } from "./Common.ts"
import { requestDecoder } from "./Decoding.ts"
import { EndedPage, fetchOptionFields } from "./Fetch.ts"
import { JobId, JobStatus } from "./Job.ts"

/** The most URLs one Batch takes. */
export const maxBatchUrls = 10_000

/**
 * The most bytes one page's request takes as a Batch keeps it, in UTF-8:
 * 16 MiB, room for a script action's code and the rest. A Batch with a page
 * whose request would take more is refused with `InvalidRequest`. The
 * Engine's floor of free space keeps room to remove one page, its request
 * and its result, so their bounds are what it keeps it for.
 */
export const maxBatchPageRequestBytes = 16 * 2 ** 20

/**
 * Fetch many URLs as a job. Each URL is fetched as a Fetch of that URL with
 * this request's other fields would be, in a Fresh Session of its own, and is a
 * request of its Site under the politeness limits, so the pages of one Site
 * wait for their turns while those of others go on. `timeoutMs` is each
 * page's own time, which its wait for a turn counts against.
 *
 * Besides its `urls`, a Batch takes these fields of a `FetchRequest`, with
 * their defaults, for each of its pages: `formats`, `mode`, `httpInAuto`,
 * `country`, `persona`, `referer`, `fullPage`, `timeoutMs`, `waitFor`,
 * `actions`, `humanize`, `maxAgeMs`, `retryRules` and `blockedPage`, whose
 * refused page it keeps with its other results. It takes no `screenshot` for
 * now: its results are kept in the Engine's database until the Batch
 * expires, which is no place for images, and keeping a job's Screenshots as
 * files is still to come. A request that names one is refused, however it
 * is decoded.
 *
 * A Batch keeps its pages' requests and results until it expires, and at
 * most the bytes the Engine's settings give, `defaultJobMaxStoredBytes`
 * unless they say otherwise. The page whose result would take it past them
 * ends `failed` with `InvalidRequest`, its result not kept, and from then
 * each of its pages waiting ends with `InvalidRequest` too, so that the
 * Batch completes: one never started says it was not fetched, and one that
 * had started before, as one an Engine stopped while fetching it, says it
 * may have been, so that the caller can tell which to submit again. A Batch
 * submitted before Batches had this bound takes the Engine's. A Batch whose
 * pages' requests alone take more is refused with `InvalidRequest`. The
 * bound counts the pages' requests and the results and errors their Fetches
 * gave, not the short errors written in their place, nor those Xrio writes
 * when it gives up on a page. One page's result larger than the most one
 * may take ends its page with `InvalidRequest` too, and a Batch with a page
 * whose request takes more than `maxBatchPageRequestBytes` as kept is
 * refused with `InvalidRequest`, as is one with a page whose host's
 * registrable domain takes more than a DNS name's 253 bytes, since no such
 * host can be fetched.
 *
 * A Batch whose options every page would refuse, as `httpInAuto` with a Mode
 * other than `auto`, or a wait condition or actions in `http` Mode, is
 * refused with `InvalidRequest` as it is submitted, and nothing of it is
 * queued.
 *
 * Decoding this schema leaves out any other field a request names, so an
 * interface decodes a request with `decodeBatchRequest`, which refuses it.
 */
export class BatchRequest extends Schema.Class<BatchRequest>("BatchRequest")({
  /** The URLs, each a page of its own, in the order the results give them; up to 10,000. */
  urls: Schema.NonEmptyArray(HttpUrl).check(Schema.isMaxLength(maxBatchUrls)),
  ...fetchOptionFields,
  /**
   * Never given: a Batch takes no Screenshot. Declared in place of a
   * Fetch's so that the schema refuses one by name, where it would leave out
   * a field it does not know.
   */
  screenshot: Schema.optionalKey(Schema.Never.annotate({ message: "A Batch takes no Screenshot" }))
}) {}

/**
 * Decodes a Batch request as an interface receives it. A request that names
 * a field a Batch does not take, at its top or within one of its fields, as
 * a `screenshot` or a misspelled option, fails with `InvalidRequest` rather
 * than running without it: no caller waits on a Batch, so an option it went
 * without would show only in its results. The message names the first such
 * field, or the first other problem the request has.
 */
export const decodeBatchRequest = Effect.fn("BatchRequest.decode")(requestDecoder(BatchRequest))

/** The URL of a Batch's page, as its request gave it. */
const pageUrl = { url: HttpUrl }

/**
 * One page of a Batch: waiting for its turn, being fetched, ended with its
 * result or its error, or cancelled before it ended. A page whose Engine
 * stopped while fetching it is fetched again, from the start, by the next.
 */
export const BatchPage = Schema.Union([
  Schema.Struct({ ...pageUrl, status: Schema.Literals(["queued", "running", "cancelled"]) }),
  ...EndedPage.members
])
export type BatchPage = typeof BatchPage.Type

const Count = Schema.Natural

/** A Batch, and how many of its pages are where. */
export const Batch = Schema.Struct({
  id: JobId,
  status: JobStatus,
  submittedAt: Schema.DateTimeUtcFromString,
  /** When it completed or was cancelled. */
  endedAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
  /**
   * When it is removed, with its results, once it has ended: by default 7
   * days after it ended (`defaultJobRetentionMs`). Its results must be read
   * before then.
   */
  expiresAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
  pages: Schema.Struct({
    total: Count,
    queued: Count,
    running: Count,
    succeeded: Count,
    failed: Count,
    cancelled: Count
  })
})
export type Batch = typeof Batch.Type

/**
 * The answer to a request about a Batch, its submission, a read of where it
 * is, or its cancel: the Batch as it then stands in `data`, and in `meta`
 * the request's id alone, since a request that only reports on a job
 * obtained nothing of its own. Its pages' results are read apart from it.
 */
export const BatchResponse = Schema.Struct({ data: Batch, meta: RequestMeta })
export type BatchResponse = typeof BatchResponse.Type

/**
 * A step in a Batch's progress, numbered from 1 within the Batch, so that a
 * follower can go on after the last one it saw: one `pageEnded` for each
 * page as it ends, with its result or error, and then one `batchEnded`. A
 * page that a cancel stopped has no `pageEnded`.
 *
 * Between them, `batchWaiting` says that the Batch's pages wait in the queue
 * and why, as its next page would have started, and `batchResumed` that they
 * start again. Its one `reason` today is `storage`: the Engine keeps a floor
 * of free space on the disk that holds its results, and has too little room
 * above it, so it starts no page of any Batch until room returns, as Batches
 * expire or the disk is freed. A waiting Batch fails no page for it, and can
 * be cancelled. Its pages start again once the room is a margin above what
 * they need, so that a Batch does not wait and go on again and again, or as
 * soon as an Engine on the same state with no floor (`minFreeBytes` of 0)
 * runs them. While the Engine cannot read the room, a waiting Batch keeps
 * waiting, and the pages of the Batches that do not wait start as without a
 * floor. A Batch whose next pages' Sites are all held back, or whose pages
 * the room would hold but for the margin of the Batches that wait, waits
 * without `batchWaiting`, and starts once its Site or the room allows.
 */
export const BatchEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("pageEnded"),
    sequence: Count,
    /** The page's place among the request's URLs, from 0. */
    position: Count,
    page: EndedPage
  }),
  Schema.Struct({
    type: Schema.Literal("batchEnded"),
    sequence: Count,
    status: JobStatus.pick(["completed", "cancelled"])
  }),
  Schema.Struct({
    type: Schema.Literal("batchWaiting"),
    sequence: Count,
    /** Why the Batch's pages wait; another reason may be added. */
    reason: Schema.Literal("storage")
  }),
  Schema.Struct({ type: Schema.Literal("batchResumed"), sequence: Count })
])
export type BatchEvent = typeof BatchEvent.Type
