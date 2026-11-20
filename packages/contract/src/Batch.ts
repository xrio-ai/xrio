// SPDX-License-Identifier: MIT
import { Schema } from "effect"
import { HttpUrl } from "./Common.ts"
import { EndedPage, fetchOptionFields } from "./Fetch.ts"
import { JobId, JobStatus } from "./Job.ts"

/** The most URLs one Batch takes. */
export const maxBatchUrls = 10_000

// Every field a page of a Fetch of several URLs shares, but its Screenshot.
const { screenshot: _screenshot, ...batchFields } = fetchOptionFields

/**
 * Fetch many URLs as a job. Each URL is fetched as a Fetch of that URL with
 * this request's other fields would be, in a Fresh Session of its own, and is a
 * request of its Site under the politeness limits, so the pages of one Site
 * wait for their turns while those of others go on. `timeoutMs` is each
 * page's own time, which its wait for a turn counts against. A Batch takes no
 * Screenshot for now: its results are kept in the Engine's database until
 * the Batch expires, which is no place for images, and keeping a job's
 * Screenshots as files is still to come.
 */
export class BatchRequest extends Schema.Class<BatchRequest>("BatchRequest")({
  /** The URLs, each a page of its own, in the order the results give them; up to 10,000. */
  urls: Schema.NonEmptyArray(HttpUrl).check(Schema.isMaxLength(maxBatchUrls)),
  ...batchFields
}) {}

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
    page: EndedPage
  }),
  Schema.Struct({
    type: Schema.Literal("batchEnded"),
    sequence: Count,
    status: JobStatus.pick(["completed", "cancelled"])
  })
])
export type BatchEvent = typeof BatchEvent.Type
