// SPDX-License-Identifier: MIT
import { Schema } from "effect"
import { HttpUrl } from "./Common.ts"
import { ErrorReport } from "./Errors.ts"
import { FetchData, FetchRequest, Meta } from "./Fetch.ts"
import { JobId, JobStatus } from "./Job.ts"

/** The most URLs one Batch takes. */
export const maxBatchUrls = 10_000

// Every field of a Fetch but its URL, with the same defaults.
const { url: _url, ...fetchOptions } = FetchRequest.fields

/**
 * Fetch many URLs as a job. Each URL is fetched as a Fetch of that URL with
 * this request's other fields would be, in a Fresh Session of its own, and is a
 * request of its Site under the politeness limits, so the pages of one Site
 * wait for their turns while those of others go on. `timeoutMs` is each
 * page's own time, which its wait for a turn counts against.
 */
export class BatchRequest extends Schema.Class<BatchRequest>("BatchRequest")({
  /** The URLs, each a page of its own, in the order the results give them; up to 10,000. */
  urls: Schema.NonEmptyArray(HttpUrl).check(Schema.isMaxLength(maxBatchUrls)),
  ...fetchOptions
}) {}

/** The URL of a Batch's page, as its request gave it. */
const pageUrl = { url: HttpUrl }

/** A Batch's page that succeeded: the response its Fetch gave. */
export const SucceededBatchPage = Schema.Struct({
  ...pageUrl,
  status: Schema.Literal("succeeded"),
  data: FetchData,
  meta: Meta
})

/** A Batch's page that failed: the error its Fetch ended with, or `internal` when the Engine gave up on it. */
export const FailedBatchPage = Schema.Struct({ ...pageUrl, status: Schema.Literal("failed"), error: ErrorReport })

/** A Batch's page that has ended, with its result or its error. */
export const EndedBatchPage = Schema.Union([SucceededBatchPage, FailedBatchPage])
export type EndedBatchPage = typeof EndedBatchPage.Type

/**
 * One page of a Batch: waiting for its turn, being fetched, ended with its
 * result or its error, or cancelled before it ended. A page whose Engine
 * stopped while fetching it is fetched again, from the start, by the next.
 */
export const BatchPage = Schema.Union([
  Schema.Struct({ ...pageUrl, status: Schema.Literals(["queued", "running", "cancelled"]) }),
  ...EndedBatchPage.members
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
 * A step in a Batch's progress, numbered from 1 within the Batch, so that a
 * follower can go on after the last one it saw: one `pageEnded` for each
 * page as it ends, with its result or error, and then one `batchEnded`. A
 * page that a cancel stopped has no `pageEnded`.
 */
export const BatchEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("pageEnded"),
    sequence: Count,
    /** The page's place among the request's URLs, from 0. */
    position: Count,
    page: EndedBatchPage
  }),
  Schema.Struct({
    type: Schema.Literal("batchEnded"),
    sequence: Count,
    status: JobStatus.pick(["completed", "cancelled"])
  })
])
export type BatchEvent = typeof BatchEvent.Type
