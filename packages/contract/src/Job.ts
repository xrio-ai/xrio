// SPDX-License-Identifier: MIT
import { Schema } from "effect"
import { described } from "./Field.ts"

/** A job's id, given when it is submitted. */
export const JobId = Schema.String.pipe(Schema.brand("JobId"))
export type JobId = typeof JobId.Type

/**
 * What a job does, which selects the shape of what the job routes answer
 * about it: a Batch, which fetches the URLs it was given, or a Crawl, which
 * fetches the pages it finds by following links from its start URL. Every
 * answer about a job names its kind, so that a client tells one kind from
 * another on the same routes, and a kind added later is told from those it
 * knows.
 */
export const JobKind = Schema.Literals(["batch", "crawl"])
export type JobKind = typeof JobKind.Type

/** Where a job is: running until each of its items has ended, then completed, or cancelled before that. */
export const JobStatus = Schema.Literals(["running", "completed", "cancelled"])
export type JobStatus = typeof JobStatus.Type

/**
 * The end of a job of any kind but a Batch, the last event a follow of it
 * gives: the job's kind, and how it ended, each of its items ended or it was
 * cancelled. A Batch ends with its `batchEnded`, as it did before jobs had
 * kinds, which says the same. Every kind added later ends with this one
 * event, so that a follower that does not know the kind still tells the end
 * of its stream from a cut connection, and stops there; and each of its other
 * events has a type of its own, so that an event's type, or this one's
 * `kind`, tells which kind of job it is of.
 */
export const JobEnded = Schema.Struct({
  type: described(Schema.Literal("jobEnded"), "The job ended; no event follows"),
  kind: described(
    Schema.String.check(
      Schema.makeFilter((kind: string) => kind === "batch" ? "Expected a kind other than batch" : undefined)
    ),
    "The job's kind, one other than batch: a Batch ends with batchEnded"
  ),
  sequence: described(Schema.Natural, "The event's place among the job's events, from 1, and its id in a stream"),
  status: described(
    JobStatus.pick(["completed", "cancelled"]),
    "How it ended: each of its items ended, or it was cancelled"
  )
})
export type JobEnded = typeof JobEnded.Type

/**
 * How long the Engine keeps a job once it has ended, with its results, unless
 * its settings say otherwise: 7 days. Then the job is removed, and asking for
 * it finds nothing.
 */
export const defaultJobRetentionMs = 7 * 24 * 60 * 60 * 1_000

/**
 * How many bytes one job keeps at most, unless the Engine's settings say
 * otherwise: its pages' requests and results, as the Engine's database keeps
 * them, in UTF-8, 32 GiB. Over about 8,900 saved pages of real sites, a page
 * kept about 1.6 MB with every Format, so 10,000 such pages, the most a Batch
 * takes, keep about 15 GiB: the bound is the least power of two at least
 * twice that. A Batch of pages made to be as long as one page's Formats may
 * be reaches it sooner.
 */
export const defaultJobMaxStoredBytes = 32 * 2 ** 30
