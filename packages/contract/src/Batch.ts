// SPDX-License-Identifier: MIT
import { Effect, Result, Schema } from "effect"
import { Base64Url } from "effect/encoding"
import { HttpUrl, httpUrlRule, requestMetaAlone } from "./Common.ts"
import { requestDecoder } from "./Decoding.ts"
import { InvalidRequest } from "./Errors.ts"
import { EndedPage, fetchOptionFields, maxFetchUrls, maxFormatsLength, maxScriptBytes, SucceededPage } from "./Fetch.ts"
import { described } from "./Field.ts"
import { JobId, JobKind, JobStatus } from "./Job.ts"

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
 * when it gives up on a page. A page the site refused counts as any page's
 * error does, with the refused page its error carries unless the Batch sets
 * `blockedPage: false`, which leaves it out: so a Batch near its bound keeps
 * fewer results with refused pages than without them. A block whose refused
 * page would take the Batch past its bound is kept without that page, its
 * message saying so where the Batch has room for those words, and as it
 * would be without the page where it has not, and the Batch goes on. One
 * page's result larger than the most one may take ends its page with
 * `InvalidRequest` too, and a Batch with a page whose request takes more
 * than `maxBatchPageRequestBytes` as kept is refused with `InvalidRequest`,
 * as is one with a page whose host's registrable domain takes more than a
 * DNS name's 253 bytes, since no such host can be fetched.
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
  urls: described(
    Schema.NonEmptyArray(HttpUrl).check(Schema.isMaxLength(maxBatchUrls)),
    `The URLs to fetch, up to ${
      maxBatchUrls.toLocaleString("en-US")
    }, each a page of its own and ${httpUrlRule}, in the order the results give them`
  ),
  ...fetchOptionFields,
  /**
   * Never given: a Batch takes no Screenshot. Declared in place of a
   * Fetch's so that the schema refuses one by name, where it would leave out
   * a field it does not know.
   */
  screenshot: Schema.optionalKey(
    Schema.Never.annotate({
      message: "A Batch takes no Screenshot",
      description: "Never given: a Batch takes no Screenshot"
    })
  )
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

/**
 * One page of a Batch: waiting for its turn, being fetched, ended with its
 * result or its error, or cancelled before it ended. A page whose Engine
 * stopped while fetching it is fetched again, from the start, by the next.
 */
export const BatchPage = Schema.Union([
  Schema.Struct({
    url: SucceededPage.fields.url,
    status: described(
      Schema.Literals(["queued", "running", "cancelled"]),
      "Where the page is: waiting for its turn, being fetched, or cancelled before it ended"
    )
  }),
  ...EndedPage.members
])
export type BatchPage = typeof BatchPage.Type

const Count = Schema.Natural

/** An event's sequence, from 1 within its Batch, which a stream gives as the event's id. */
const sequence = described(Count, "The event's place among the Batch's events, from 1, and its id in a stream")

/** A Batch, and how many of its pages are where. */
export const Batch = Schema.Struct({
  kind: described(JobKind.pick(["batch"]), "The job's kind: a Batch"),
  id: described(JobId, "The Batch's id"),
  status: described(JobStatus, "Where the Batch is"),
  submittedAt: described(Schema.DateTimeUtcFromString, "When the Batch was submitted"),
  /** When it completed or was cancelled. */
  endedAt: Schema.optionalKey(described(Schema.DateTimeUtcFromString, "When the Batch completed or was cancelled")),
  /**
   * When it is removed, with its results, once it has ended: by default 7
   * days after it ended (`defaultJobRetentionMs`). Its results must be read
   * before then.
   */
  expiresAt: Schema.optionalKey(
    described(Schema.DateTimeUtcFromString, "When the ended Batch is removed, with its results")
  ),
  pages: described(
    Schema.Struct({
      total: described(Count, "How many pages the Batch has"),
      queued: described(Count, "How many wait for their turn"),
      running: described(Count, "How many are being fetched"),
      succeeded: described(Count, "How many ended with a result"),
      failed: described(Count, "How many ended with an error"),
      cancelled: described(Count, "How many were cancelled before they ended")
    }),
    "How many of the Batch's pages are where"
  )
})
export type Batch = typeof Batch.Type

/**
 * The answer to a request about a Batch, its submission, a read of where it
 * is, or its cancel: the Batch as it then stands in `data`, and in `meta`
 * the request's id alone, since a request that only reports on a job
 * obtained nothing of its own. Its pages' results are read apart from it.
 */
export const BatchResponse = Schema.Struct({
  data: described(Batch, "The Batch and how many of its pages are where"),
  meta: requestMetaAlone
})
export type BatchResponse = typeof BatchResponse.Type

/**
 * The most bytes one page's result, or its error, takes as a Batch keeps
 * it, in UTF-8: its Formats, at most `maxFormatsLength` characters of JSON,
 * as Content bounds them, at most three bytes each; its scripts' values, at
 * most `maxScriptBytes`, and their entries; and its `meta` and the rest, a
 * few hundred bytes, within 64 KiB. A Batch keeps no larger one: the page
 * ends with `InvalidRequest` in its place.
 */
export const maxBatchPageResultBytes = 3 * maxFormatsLength + maxScriptBytes + 65_536

/** What a client does with a cursor, as the document says it beside each field that holds one. */
const cursorIsOpaque =
  "A client treats a cursor as opaque text: it sends one back as it came and holds it to no pattern, the one given here included, which is the form the Engine writes today and may change"

/**
 * Where a read of a Batch's pages goes on: a string the Engine gives as a
 * part's `next`, which names the Batch and the last page that part gave, for
 * the client to send back unchanged to read the part after it. Its form is
 * the Engine's and may change, so a client never makes one, and treats one as
 * opaque text, held to no pattern, this schema's own included. It is
 * base64url, without padding, of the last page's position, from 0, a `.`, and
 * the Batch's id (`batchCursor`), and a client's is read only for the Batch
 * it names (`readBatchCursor`).
 */
export const BatchCursor = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_-]+$/u, { message: "Expected a cursor, as a part of a Batch's pages gives one" })
).pipe(Schema.brand("BatchCursor"))
export type BatchCursor = typeof BatchCursor.Type

/** The cursor to the part of `batch`'s pages after the one at `position`. */
export const batchCursor = (batch: JobId, position: number): BatchCursor =>
  BatchCursor.make(Base64Url.encode(`${position}.${batch}`))

/**
 * A cursor's text: a position in decimal digits, a `.`, and a Batch's id.
 * The one form `batchCursor` writes, with no leading zero, is held by
 * writing the cursor again from what it reads (`readBatchCursor`).
 */
const cursorText = /^(?<position>[0-9]+)\.(?<batch>.+)$/su

/**
 * The last position a cursor can name: that of the next to last page of
 * the longest Batch, since no part follows a Batch's last page.
 */
const lastCursorPosition = maxBatchUrls - 2

/**
 * The position a client's `cursor` gives in `batch`, that of the last page
 * of the part before the one it asks for, for a cursor that `batchCursor`
 * wrote for `batch` at a position some Batch has a page after. Any other is
 * refused with `InvalidRequest`, so that a cursor is never read as a
 * position in a Batch it was not given for: one written for another Batch
 * with a message that says so, and every other, as one that does not read
 * as a cursor or is not in the one form `batchCursor` writes, with one that
 * says it is no cursor. This holds when `batch` and the id the cursor was
 * written for are both not empty and well-formed UTF-16, as the Engine's
 * ids are: the cursor holds its id as UTF-8, which writes every lone
 * surrogate as U+FFFD, so ids that differ only there give one cursor.
 * Whether `batch` has a page after the position is for the read of its
 * part to say (`BatchPartRequest`).
 */
export const readBatchCursor = Effect.fn("BatchCursor.read")(function*(cursor: BatchCursor, batch: JobId) {
  const decoded = Result.getOrUndefined(Base64Url.decodeString(cursor))
  const read = decoded === undefined ? undefined : cursorText.exec(decoded)?.groups
  const position = read?.["position"] === undefined ? undefined : Number(read["position"])
  const named = read?.["batch"]
  // Read back as written, so that each cursor has one form: base64url can
  // write the same bytes in more than one, and a decoder takes bytes that
  // are not UTF-8.
  const writtenFor = (id: string) =>
    position !== undefined && position <= lastCursorPosition && batchCursor(JobId.make(id), position) === cursor
  if (position !== undefined && writtenFor(batch)) return position
  return yield* new InvalidRequest({
    message: named !== undefined && named !== batch && writtenFor(named)
      ? "The cursor is one of another Batch's, so it names no part of this one"
      : "The cursor is not one a part of a Batch's pages gives"
  })
})

/**
 * A read of a part of a Batch's pages: the Batch's `id`, and the `cursor` a
 * part before gave as its `next`, to read the part after it, or none, to
 * read the first part. A cursor is taken only when it names a page of this
 * Batch with a page after it, as every `next` does: one that
 * `readBatchCursor` refuses, or that names this Batch's last page or a
 * position past it, after which no part follows, is refused with
 * `InvalidRequest`.
 *
 * Decoding this schema leaves out any other field a request names, so an
 * interface that decodes a request whole does so with
 * `decodeBatchPartRequest`, which refuses it, and the REST API's query
 * refuses a parameter it does not take: a client that misspelled `cursor`
 * would otherwise read the first part again each time.
 */
export const BatchPartRequest = Schema.Struct({
  id: described(JobId, "The Batch's id, as its submission gave it"),
  cursor: Schema.optionalKey(
    described(
      BatchCursor,
      `Where the part to read starts, as the part before it gave it; none for the first part. ${cursorIsOpaque}`
    )
  )
})
export type BatchPartRequest = typeof BatchPartRequest.Type

/**
 * Decodes a read of a part of a Batch's pages as an interface receives it,
 * refusing a field it does not take with `InvalidRequest`, as
 * `decodeBatchRequest` does.
 */
export const decodeBatchPartRequest = Effect.fn("BatchPartRequest.decode")(requestDecoder(BatchPartRequest))

/**
 * The most bytes the body of an answer to a read of a part of a Batch's
 * pages takes, as JSON, in UTF-8: 128 MiB. A part holds as many of the
 * Batch's pages, from the one after the page its cursor names, as fit
 * within it, up to `maxFetchUrls`, and always at least one, which always
 * fits: the largest page a Batch keeps, its result of at most
 * `maxBatchPageResultBytes`, 110,728,832 bytes, and its URL within its
 * request's `maxBatchPageRequestBytes`, 16,777,216, take 127,506,048 bytes
 * together, which leaves 6,711,680 for what the answer writes around them.
 * So a part of small pages holds ten, and one of large pages fewer, and
 * neither the Engine nor its client holds more than one part's pages for a
 * read. The one exception is a page kept before Batches bounded one page's
 * request or result, whose request or result may be longer: its part holds
 * it alone, and its answer takes what the page does.
 */
export const maxBatchPartBytes = 128 * 2 ** 20

/**
 * A part of a Batch's pages, its job's kind named, as every answer about a
 * job names it, in the order of its URLs, as they stood when
 * it was read: each `queued`, `running` or `cancelled`, with its URL alone,
 * or ended, with its result and its `meta`, or with its error and, when it
 * has one, its `meta` (`FailedPage`). Up to `maxFetchUrls` of them, and
 * only as many as keep the answer within `maxBatchPartBytes`; and, while
 * pages follow them, the `next` cursor, which reads the part after the
 * last page given. A page that had not ended may have ended when the part
 * after is read: a client that wants every page's outcome reads the parts
 * again once the Batch has ended, or follows its events.
 */
export const BatchPart = Schema.Struct({
  kind: Batch.fields.kind,
  pages: described(
    Schema.NonEmptyArray(BatchPage).check(Schema.isMaxLength(maxFetchUrls)),
    "The part's pages, in the order of the Batch's URLs, each where it is, an ended one with its result or its error"
  ),
  next: Schema.optionalKey(
    described(BatchCursor, `The cursor to the next part, while pages remain after this one. ${cursorIsOpaque}`)
  )
})
export type BatchPart = typeof BatchPart.Type

/**
 * The answer to a read of a part of a Batch's pages: the part in `data`,
 * and in `meta` the request's id alone.
 */
export const BatchPartResponse = Schema.Struct({
  data: described(BatchPart, "A part of the Batch's pages"),
  meta: requestMetaAlone
})
export type BatchPartResponse = typeof BatchPartResponse.Type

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
    type: described(Schema.Literal("pageEnded"), "A page ended, with its result or its error"),
    sequence,
    /** The page's place among the request's URLs, from 0. */
    position: described(Count, "The page's place among the request's URLs, from 0"),
    page: described(EndedPage, "The page, with its result or its error")
  }),
  Schema.Struct({
    type: described(Schema.Literal("batchEnded"), "The Batch ended; no event follows"),
    sequence,
    status: described(JobStatus.pick(["completed", "cancelled"]), "How it ended: every page ended, or it was cancelled")
  }),
  Schema.Struct({
    type: described(Schema.Literal("batchWaiting"), "The Batch's pages wait, and none starts until it resumes"),
    sequence,
    /** Why the Batch's pages wait; another reason may be added. */
    reason: described(Schema.Literal("storage"), "Why: the disk has too little room for their results")
  }),
  Schema.Struct({
    type: described(Schema.Literal("batchResumed"), "The Batch's pages start again after it waited"),
    sequence
  })
])
export type BatchEvent = typeof BatchEvent.Type
